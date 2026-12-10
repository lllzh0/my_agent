import type {
	ApprovalMode,
	CodeMode,
	DraftKeyWire,
	GuiCommand,
	GuiEvent,
	GuiInteractionAnswer,
	GuiSnapshot,
	JobSummary,
	ModelSelection,
	ModelSummaryWire,
	PresetSummary,
	ProjectApplyCommandWire,
	ProjectSnapshotWire,
	ProjectTaskWire,
	ResourceSummary,
	RuntimeScope,
	RuntimeSnapshot,
	SessionKey,
	SessionOrganizationAction,
	SessionSummary,
	TranscriptEntry,
	UiStateUpdateWire,
	WorkspaceFolderWire,
	WorkspaceUiStateWire,
} from "@z9t/workflow-ui-protocol";
import { parseWorkbenchSlash } from "./slash-commands";

/** Mirrors GUI_PROTOCOL_VERSION; the client only builds commands it understands. */
const PROTOCOL_VERSION = 1 as const;
const MAX_NOTICES = 50;

export interface Notice {
	message: string;
	level: "info" | "warning" | "error" | "success";
	at: number;
}

export interface WorkbenchState {
	status: "connecting" | "open" | "closed";
	epoch?: string;
	cursor: number;
	projectId?: string;
	cwd?: string;
	recentWorkspaces: WorkspaceFolderWire[];
	sessions: SessionSummary[];
	presets: PresetSummary[];
	resources: ResourceSummary[];
	resourcesEnabled: boolean;
	models: ModelSummaryWire[];
	session?: SessionKey;
	runtime?: RuntimeSnapshot;
	transcript: TranscriptEntry[];
	pending: NonNullable<GuiSnapshot["pending"]>;
	notices: Notice[];
	/** Project record is workspace state; a conflict keeps it visible for reload. */
	project?: ProjectSnapshotWire;
	ui?: WorkspaceUiStateWire;
	projectError?: { code: string; message: string };
	/** Command awaiting a result, used to keep or clear the composer. */
	fanout: string[];
}

export function initialState(): WorkbenchState {
	return {
		status: "connecting",
		cursor: 0,
		sessions: [],
		recentWorkspaces: [],
		presets: [],
		resources: [],
		resourcesEnabled: false,
		models: [],
		transcript: [],
		pending: [],
		notices: [],
		fanout: [],
	};
}

function notice(state: WorkbenchState, level: Notice["level"], message: string): WorkbenchState {
	return { ...state, notices: [...state.notices, { level, message, at: Date.now() }].slice(-MAX_NOTICES) };
}

function fromSnapshot(previous: WorkbenchState, snapshot: GuiSnapshot): WorkbenchState {
	const runtime = snapshot.runtime;
	const sessionChanged =
		previous.session !== undefined && (runtime === undefined || !sameSession(previous.session, runtime.session));
	return {
		...previous,
		status: "open",
		epoch: snapshot.serverEpoch,
		cursor: snapshot.cursor,
		projectId: snapshot.workspace.projectId,
		cwd: snapshot.workspace.cwd,
		recentWorkspaces: snapshot.workspace.recentWorkspaces ?? [],
		sessions: snapshot.workspace.sessions,
		presets: snapshot.workspace.presets,
		resources: snapshot.workspace.resources,
		resourcesEnabled: snapshot.workspace.tracesEnabled,
		models: snapshot.workspace.models ?? [],
		runtime,
		session: runtime?.session,
		transcript: snapshot.transcript ?? (sessionChanged ? [] : previous.transcript),
		project: snapshot.project,
		ui: snapshot.ui,
		pending: snapshot.pending,
	};
}

function mergeEntries(entries: TranscriptEntry[], updates: TranscriptEntry[]): TranscriptEntry[] {
	const merged = new Map(entries.map(entry => [entry.id, entry]));
	for (const update of updates) {
		const previous = merged.get(update.id);
		merged.set(update.id, previous ? { ...previous, ...update } : update);
	}
	return [...merged.values()];
}

/**
 * Applies one server event to the workbench. The reducer is the single place
 * that enforces ordering: a new epoch only resets state through a snapshot,
 * older or duplicate cursors are ignored, and transcripts of another session
 * never leak into the active one.
 */
export function applyEvent(state: WorkbenchState, event: GuiEvent): WorkbenchState {
	if (event.serverEpoch !== state.epoch) {
		if (event.type !== "snapshot") return state;
	}
	if (event.type !== "snapshot" && event.seq !== state.cursor + 1) return state;
	if (event.type === "snapshot" && event.serverEpoch === state.epoch && event.payload.cursor < state.cursor)
		return state;
	const next: WorkbenchState = { ...state, epoch: event.serverEpoch, cursor: event.seq };
	switch (event.type) {
		case "snapshot":
			return fromSnapshot(state, event.payload);
		case "sessions":
			return { ...next, sessions: event.payload.sessions };
		case "resources":
			return { ...next, resources: event.payload.resources };
		case "transcript.append": {
			if (state.session && !sameSession(state.session, event.payload.session)) return next;
			// A finalized message updates the streamed entry with the same id.
			return {
				...next,
				transcript: mergeEntries(
					state.transcript,
					event.payload.entries.map(entry => ({ ...entry, streaming: false })),
				),
			};
		}
		case "transcript.delta": {
			if (state.session && !sameSession(state.session, event.payload.session)) return next;
			return {
				...next,
				transcript: mergeEntries(
					state.transcript,
					event.payload.entries.map(entry => ({ ...entry, streaming: entry.role === "assistant" })),
				),
			};
		}
		case "transcript.replace":
			if (state.runtime && !sameSession(state.runtime.session, event.payload.session)) return next;
			return {
				...next,
				session: event.payload.session,
				transcript: event.payload.entries,
			};
		case "runtime": {
			const changed = state.session !== undefined && !sameSession(state.session, event.payload.session);
			return {
				...next,
				runtime: event.payload,
				session: event.payload.session,
				...(changed ? { transcript: [] } : {}),
			};
		}
		case "jobs": {
			const runtime = state.runtime;
			if (!runtime || event.target.projectId !== runtime.scope.projectId) return next;
			if (
				event.target.kind === "runtime" &&
				(event.target.generation !== runtime.scope.generation || !sameSession(event.target, runtime.session))
			)
				return next;
			return { ...next, runtime: { ...runtime, jobs: event.payload.jobs } };
		}
		case "interaction": {
			const pending = state.pending.some(entry => entry.requestId === event.payload.requestId)
				? state.pending
				: [...state.pending, event.payload];
			return { ...next, pending };
		}
		case "interaction.settled":
			return {
				...next,
				pending: state.pending.filter(entry => entry.requestId !== event.payload.requestId),
			};
		case "project":
			if (state.project && event.payload.revision < state.project.revision) return next;
			return { ...next, project: event.payload, projectError: undefined };
		case "ui":
			return { ...next, ui: event.payload };
		case "notice":
			return notice(next, event.payload.level, event.payload.message);
		case "error":
			return notice(next, "error", event.payload.message);
	}
}

export function sameSession(left: SessionKey | undefined, right: SessionKey | undefined): boolean {
	return !!left && !!right && left.presetId === right.presetId && left.sessionId === right.sessionId;
}

export interface CommandContext {
	controllerId: string;
	commandId: string;
}

function meta(context: CommandContext): { v: typeof PROTOCOL_VERSION; controllerId: string; commandId: string } {
	return { v: PROTOCOL_VERSION, controllerId: context.controllerId, commandId: context.commandId };
}

/** The active runtime scope, or undefined when no session is bound yet. */
export function runtimeScope(state: WorkbenchState): RuntimeScope | undefined {
	return state.runtime?.scope;
}

export function submitCommand(state: WorkbenchState, text: string, context: CommandContext): GuiCommand | undefined {
	const scope = runtimeScope(state);
	const slash = parseWorkbenchSlash(text);
	if (!scope || !text.trim() || (slash && slash.name !== "team")) return undefined;
	return { ...meta(context), type: "chat.submit", target: scope, text };
}

export function removeQueuedCommand(
	state: WorkbenchState,
	queueId: string,
	context: CommandContext,
): GuiCommand | undefined {
	const scope = runtimeScope(state);
	if (!scope || !state.runtime?.queuedMessages?.some(item => item.id === queueId)) return;
	return { ...meta(context), type: "chat.queue.remove", target: scope, queueId };
}

export function stopCommand(state: WorkbenchState, context: CommandContext): GuiCommand | undefined {
	const scope = runtimeScope(state);
	if (!scope) return undefined;
	return { ...meta(context), type: "chat.stop", target: scope };
}

export function newSessionCommand(state: WorkbenchState, context: CommandContext): GuiCommand | undefined {
	if (!state.projectId) return undefined;
	return { ...meta(context), type: "sessions.new", target: { kind: "workspace", projectId: state.projectId } };
}

export function presetSelectCommand(
	state: WorkbenchState,
	presetId: string,
	context: CommandContext,
	sessionId?: string,
): GuiCommand | undefined {
	if (!state.projectId || !presetId) return undefined;
	return {
		...meta(context),
		type: "presets.select",
		target: { kind: "workspace", projectId: state.projectId },
		presetId,
		...(sessionId ? { sessionId } : {}),
	};
}

export function activateSessionCommand(
	state: WorkbenchState,
	key: SessionKey,
	context: CommandContext,
): GuiCommand | undefined {
	if (!state.projectId) return undefined;
	return {
		...meta(context),
		type: "sessions.activate",
		target: { kind: "workspace", projectId: state.projectId },
		session: { presetId: key.presetId, sessionId: key.sessionId },
	};
}

export function organizeSessionCommand(
	state: WorkbenchState,
	session: SessionKey,
	action: SessionOrganizationAction,
	context: CommandContext,
): GuiCommand | undefined {
	if (!state.projectId) return undefined;
	return {
		...meta(context),
		type: "sessions.organize",
		target: { kind: "workspace", projectId: state.projectId },
		session,
		action,
	};
}

export function readSessionCommand(
	state: WorkbenchState,
	key: SessionKey,
	context: CommandContext,
): GuiCommand | undefined {
	if (!state.projectId) return undefined;
	return {
		...meta(context),
		type: "sessions.read",
		target: { kind: "workspace", projectId: state.projectId },
		session: key,
	};
}

export function setPlanCommand(state: WorkbenchState, plan: boolean, context: CommandContext): GuiCommand | undefined {
	const scope = runtimeScope(state);
	if (!scope) return undefined;
	return { ...meta(context), type: "mode.setPlan", target: scope, plan };
}

export function setCodeModeCommand(
	state: WorkbenchState,
	mode: CodeMode,
	context: CommandContext,
): GuiCommand | undefined {
	const scope = runtimeScope(state);
	if (!scope || state.runtime?.codeMode === undefined) return undefined;
	return { ...meta(context), type: "mode.setCode", target: scope, mode };
}

export function setPermissionsCommand(
	state: WorkbenchState,
	mode: ApprovalMode,
	context: CommandContext,
): GuiCommand | undefined {
	const scope = runtimeScope(state);
	if (!scope) return undefined;
	return { ...meta(context), type: "permissions.set", target: scope, mode };
}

export function selectModelCommand(
	state: WorkbenchState,
	model: ModelSelection,
	context: CommandContext,
): GuiCommand | undefined {
	const scope = runtimeScope(state);
	if (!scope) return undefined;
	return { ...meta(context), type: "model.select", target: scope, model };
}

export function jobsOf(state: WorkbenchState): JobSummary[] {
	return state.runtime?.jobs ?? [];
}

export function runtimePending(state: WorkbenchState): WorkbenchState["pending"] {
	const scope = state.runtime?.scope;
	if (!scope) return [];
	return state.pending.filter(
		item =>
			item.scope.generation === scope.generation &&
			item.scope.projectId === scope.projectId &&
			sameSession(item.scope, scope),
	);
}

export function isRunning(state: WorkbenchState): boolean {
	return state.runtime?.status === "running";
}

export function activeSession(state: WorkbenchState): SessionSummary | undefined {
	return state.sessions.find(session => state.session && sameSession(session.key, state.session) && session.active);
}

/** Browser answers travel as `answer` frames bound to the runtime scope they answer. */
export function answerFor(
	scope: RuntimeScope,
	requestId: string,
	answer: GuiInteractionAnswer,
): Record<string, unknown> {
	return { type: "answer", requestId, scope, answer };
}

export function projectReadCommand(state: WorkbenchState, context: CommandContext): GuiCommand | undefined {
	if (!state.projectId) return undefined;
	return { ...meta(context), type: "project.read", target: { kind: "workspace", projectId: state.projectId } };
}

export function uiReadCommand(state: WorkbenchState, context: CommandContext): GuiCommand | undefined {
	if (!state.projectId) return undefined;
	return { ...meta(context), type: "ui.read", target: { kind: "workspace", projectId: state.projectId } };
}

export function projectApplyCommand(
	state: WorkbenchState,
	command: ProjectApplyCommandWire,
	context: CommandContext,
): GuiCommand | undefined {
	if (!state.projectId || !state.project) return undefined;
	return {
		...meta(context),
		type: "project.apply",
		target: { kind: "workspace", projectId: state.projectId },
		expectedRevision: state.project.revision,
		command,
	};
}

export function uiSaveCommand(
	state: WorkbenchState,
	update: UiStateUpdateWire,
	context: CommandContext,
): GuiCommand | undefined {
	if (!state.projectId) return undefined;
	return {
		...meta(context),
		type: "ui.save",
		target: { kind: "workspace", projectId: state.projectId },
		expectedRevision: state.ui?.revision ?? 0,
		update,
	};
}

export interface ProjectProgress {
	total: number;
	done: number;
	focused: number;
	waiting: number;
	waitingKinds: string[];
}

export function taskNeedsAttention(task: ProjectTaskWire): boolean {
	return (
		task.stage !== "done" &&
		(task.stage === "review" || (task.waiting !== undefined && task.waiting.kind !== "dependency"))
	);
}

/** Counts match the project capsule contract: waiting is by item, not by agent or model. */
export function projectProgress(project: ProjectSnapshotWire | undefined): ProjectProgress {
	if (!project) return { total: 0, done: 0, focused: 0, waiting: 0, waitingKinds: [] };
	const waiting = project.tasks.filter(taskNeedsAttention);
	return {
		total: project.tasks.length,
		done: project.tasks.filter(task => task.stage === "done").length,
		focused: project.tasks.filter(task => task.focused && task.stage !== "done").length,
		waiting: waiting.length,
		waitingKinds: [...new Set(waiting.flatMap(task => (task.waiting ? [task.waiting.kind] : [])))],
	};
}

/** Focused tasks come first; done work is folded after active/review/queued work. */
export function orderedProjectTasks(project: ProjectSnapshotWire | undefined): ProjectTaskWire[] {
	if (!project) return [];
	const rank: Record<ProjectTaskWire["stage"], number> = { active: 0, review: 1, queued: 2, done: 3 };
	return [...project.tasks].sort((left, right) => {
		if ((left.stage === "done") !== (right.stage === "done")) return left.stage === "done" ? 1 : -1;
		if (left.focused !== right.focused) return left.focused ? -1 : 1;
		if (rank[left.stage] !== rank[right.stage]) return rank[left.stage] - rank[right.stage];
		return right.updatedAt - left.updatedAt;
	});
}

export function mainDraftKey(session: SessionKey, channelId = "main"): DraftKeyWire {
	return { presetId: session.presetId, sessionId: session.sessionId, channelId };
}

export function draftFor(state: WorkbenchState, key: DraftKeyWire | undefined): string | undefined {
	if (!key || !state.ui) return undefined;
	return state.ui.drafts.find(
		entry =>
			entry.key.presetId === key.presetId &&
			entry.key.sessionId === key.sessionId &&
			entry.key.channelId === key.channelId,
	)?.text;
}
