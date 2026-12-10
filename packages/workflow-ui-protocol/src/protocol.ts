/**
 * Browser-safe protocol contract for the local GUI.
 *
 * Nothing here may import the SDK, the filesystem, the process environment or
 * any node module: the same file is loaded by the Bun server and by the browser
 * bundle. Runtime state stays in opaque ids; payloads never carry credentials.
 */

import type { ProjectMemoryCommand } from "./project-memory";
import type { PersonalMemoryKind } from "./personal-memory";
import type { ChatSoul } from "./chat-soul";

export const GUI_PROTOCOL_VERSION = 1;
export const GUI_LOOPBACK_HOST = "127.0.0.1";
/** The browser never receives an API key or a model credential object. */
export const GUI_FORBIDDEN_PAYLOAD_KEYS = ["apiKey", "auth", "credentials", "env", "token"] as const;

export type ApprovalMode = "manual" | "auto" | "full";
export type InteractionKind = "approval" | "tool-access" | "resource-access" | "question";
export type NoticeLevel = "info" | "warning" | "error";
export type RuntimeStatus = "idle" | "running" | "stopping";
export type ProjectStage = "queued" | "active" | "review" | "done";

export interface WorkspaceScope {
	kind: "workspace";
	projectId: string;
}

/** An executing runtime. Bumped whenever a preset/session activation hands control to a new worker. */
export interface RuntimeScope {
	kind: "runtime";
	projectId: string;
	presetId: string;
	sessionId: string;
	generation: number;
}

export type GuiTarget = WorkspaceScope | RuntimeScope;

export interface SessionKey {
	presetId: string;
	sessionId: string;
}

export interface ModelSelection {
	provider: string;
	id: string;
	key?: string;
	thinkingLevel?: string;
}

export const MAX_SESSION_TITLE_CHARS = 120;

export type SessionOrganizationAction =
	| { kind: "rename"; title: string }
	| { kind: "pin"; pinned: boolean }
	| { kind: "archive"; archived: boolean }
	| { kind: "delete"; confirmed: true };

export interface SessionSummary {
	key: SessionKey;
	title: string;
	updatedAt: number;
	active: boolean;
	pinned?: boolean;
	archived?: boolean;
	outcome?: SessionOutcome;
}

export type SessionOutcome = "complete" | "interrupted" | "aborted" | "error" | "pending" | "unknown";

export interface PresetSummary {
	id: string;
	label: string;
	light: boolean;
}

export interface WorkspaceFolderWire {
	name: string;
	path: string;
}

export interface WorkspaceBrowseWire {
	path: string;
	parent?: string;
	directories: WorkspaceFolderWire[];
	recent: WorkspaceFolderWire[];
	truncated: boolean;
}

export interface WorkbenchSettingsValues {
	approval: "manual" | "auto";
	searchLimit: number;
}

export interface WorkbenchSettingsWire extends WorkbenchSettingsValues {
	revision: string;
}

export interface ResourceSummary {
	kind: "tool" | "skill" | "mcp";
	key: string;
	enabled: boolean;
	temporary: boolean;
	label: string;
	description?: string;
}

export interface JobSummary {
	id: string;
	command: string;
	status: "running" | "succeeded" | "failed" | "cancelled" | "timed_out" | "interrupted";
	startedAt: number;
	exitCode?: number;
	failureSummary?: string;
}

export interface GoalSnapshot {
	objective: string;
	status: "active" | "paused" | "completed" | "dropped";
	tokensUsed: number;
	tokenBudget?: number;
}

export interface TranscriptEntry {
	/** True only for a model reply that is still receiving text. */
	streaming?: boolean;
	/** Persisted message ID, present only for linkable history. */
	sourceId?: string;
	id: string;
	role: "user" | "assistant" | "tool" | "notice" | "custom";
	text: string;
	at: number;
	tool?: {
		name: string;
		callId?: string;
		status?: "running" | "succeeded" | "failed";
		summary?: string;
		path?: string;
		fileChange?: { kind: "added" | "modified"; path: string; relativePath?: string; diff?: string };
		job?: Pick<JobSummary, "id" | "command" | "status" | "exitCode">;
	};
	truncated?: boolean;
	error?: boolean;
	forkable?: true;
}

export interface TranscriptPage {
	v: 1;
	session: SessionKey;
	cursor: string | null;
	entries: TranscriptEntry[];
	newerCursor?: string;
	focus?: { entryId: string; start: number; end: number; sourceId?: string };
}

export interface TranscriptMatch {
	entryId?: string;
	revision: string;
	query: string;
}

export interface SessionSearchHit {
	session: SessionKey;
	role?: "user" | "assistant";
	title: string;
	entryId?: string;
	revision: string;
	snippet: string;
	matchStart: number;
	matchEnd: number;
}

export interface SessionSearchPage {
	hits: SessionSearchHit[];
	cursor?: string;
	unreadable: number;
}

export interface InteractionOption {
	value: string;
	label: string;
	description?: string;
}

/**
 * Browser-side answer. Only the request id and a whitelisted choice cross the
 * wire; the server re-validates against its frozen request before executing.
 */
export type GuiInteractionAnswer =
	| { kind: "approval"; decision: "once" | "session" | "deny" }
	| { kind: "tool-access"; decision: "once" | "run" | "deny" }
	| { kind: "resource-access"; decision: "once" | "run" | "deny" }
	| { kind: "question"; status: "answered"; value: string }
	| { kind: "question"; status: "cancelled" };

export interface FileApprovalPreview {
	target: string;
	operation: "create" | "overwrite" | "replace";
	diff: string;
	addedLines?: number;
	removedLines?: number;
	replaceAll?: boolean;
	truncated: boolean;
	redacted?: boolean;
	hiddenControls?: boolean;
}

export interface PendingInteraction {
	requestId: string;
	scope: RuntimeScope;
	kind: InteractionKind;
	title: string;
	sideChannelId?: string;
	detail?: string;
	filePreview?: FileApprovalPreview;
	options?: InteractionOption[];
	createdAt: number;
}

export interface WorkspaceSnapshot {
	projectId: string;
	cwd: string;
	sessions: SessionSummary[];
	presets: PresetSummary[];
	resources: ResourceSummary[];
	tracesEnabled: boolean;
	recentWorkspaces?: WorkspaceFolderWire[];
	/** Configured model connections; selecting one is still a runtime command. */
	models?: ModelSummaryWire[];
}

export interface QueuedMessage {
	id: string;
	text: string;
}

export type CodeMode = "off" | "on" | "auto";

export type RuntimeActivity =
	| { kind: "preparing" | "model"; since: number; lastTool?: { name: string; failed: boolean } }
	| { kind: "thinking" | "reply" | "retry"; since: number }
	| { kind: "tool"; since: number; toolName: string; toolCallId: string };

export interface RuntimeSnapshot {
	scope: RuntimeScope;
	session: SessionKey;
	status: RuntimeStatus;
	chatWorkRunning?: boolean;
	activity?: RuntimeActivity;
	model?: ModelSelection;
	thinkingLevels?: string[];
	plan: boolean;
	codeMode?: CodeMode;
	permissions: ApprovalMode;
	jobs: JobSummary[];
	queuedMessages?: QueuedMessage[];
	goal?: GoalSnapshot;
	outcome?: SessionOutcome;
}

export interface ProjectTaskSnapshot {
	id: string;
	title: string;
	stage: ProjectStage;
	focused: boolean;
	revision: number;
}

export interface ProjectEvidenceWire {
	kind: "agent" | "check" | "user";
	summary: string;
	at: number;
}

export interface ProjectWaitingWire {
	kind: "user" | "approval" | "answer" | "dependency";
	reason: string;
}

export interface ProjectFragmentRef {
	session: SessionKey;
	sourceId: string;
}

export interface ProjectFragmentWire extends ProjectFragmentRef {
	role: "user" | "assistant";
	snippet: string;
	at: number;
}

export const MAX_TASK_FRAGMENTS = 100;
export const MAX_TASK_FRAGMENT_SNIPPET = 240;
export const MAX_TASK_NEXT_STEP_CHARS = 240;

export interface ProjectTaskWire extends ProjectTaskSnapshot {
	number?: number;
	description?: string;
	nextStep?: string;
	acceptance: string[];
	evidence: ProjectEvidenceWire[];
	sessions: (SessionKey & { title?: string })[];
	fragments?: ProjectFragmentWire[];
	waiting?: ProjectWaitingWire;
	updatedAt: number;
}

export interface ProjectSnapshotWire {
	v: 1;
	projectId: string;
	workspace: string;
	revision: number;
	tasks: ProjectTaskWire[];
	updatedAt: number;
}

export type ProjectApplyCommandWire =
	| { type: "create"; title: string; description?: string; nextStep?: string; acceptance?: string[] }
	| { type: "update"; taskId: string; title?: string; description?: string; nextStep?: string; acceptance?: string[] }
	| { type: "stage"; taskId: string; stage: Exclude<ProjectStage, "done"> }
	| { type: "focus"; taskId: string; focus: boolean }
	| { type: "waiting"; taskId: string; waiting?: ProjectWaitingWire }
	| { type: "startSession"; taskId: string; session: SessionKey }
	| { type: "linkSession"; taskId: string; session: SessionKey }
	| { type: "unlinkSession"; taskId: string; session: SessionKey }
	| { type: "attachFragment"; taskId: string; fragment: ProjectFragmentRef }
	| { type: "detachFragment"; taskId: string; fragment: ProjectFragmentRef }
	| { type: "accept"; taskId: string; evidence: { kind: "user"; summary: string } };

export interface DraftKeyWire extends SessionKey {
	channelId: string;
}

export interface UiViewWire {
	session?: SessionKey;
	panel?: "project" | "sidechat" | "trace" | "runtime";
	taskId?: string;
	scrollAnchors?: Record<string, number>;
}

export interface DraftEntryWire {
	key: DraftKeyWire;
	text: string;
	updatedAt: number;
}

export interface WorkspaceUiStateWire {
	v: 1;
	revision: number;
	view: UiViewWire;
	drafts: DraftEntryWire[];
	updatedAt: number;
}

/** Patch semantics: omitted fields stay untouched; `text: null` deletes a draft. */
export interface UiStateUpdateWire {
	view?: UiViewWire;
	drafts?: { key: DraftKeyWire; text: string | null }[];
}

export interface ModelSummaryWire {
	key: string;
	provider: string;
	id: string;
	label: string;
	configured: boolean;
}

export interface TraceTimingsWire {
	payloadReadyMs?: number;
	responseHeadersMs?: number;
	firstSseEventMs?: number;
}

export interface TraceSummaryWire {
	id: string;
	startedAt: number;
	endedAt?: number;
	durationMs?: number;
	status: string;
	model: { provider: string; id: string };
	requestCount: number;
	httpStatuses: number[];
	truncated: boolean;
	timings?: TraceTimingsWire;
	transportAttempts: number;
}

export interface TraceDetailWire extends TraceSummaryWire {
	requests: { body: unknown; truncated: boolean }[];
	notes: string[];
}

export interface TraceCompareWire {
	left: string;
	right: string;
	diff: string;
	truncated: boolean;
}

export interface SideChatWorkWire {
	id: string;
	channelId: string;
	status: "queued" | "running" | "completed" | "failed" | "interrupted";
	replyText?: string;
	at: number;
}

export interface SideChatReplyWire {
	channelId: string;
	conversationKey: string;
	replyText: string;
	at: number;
	scope: RuntimeScope;
	work?: SideChatWorkWire;
}

export interface GuiSnapshot {
	v: 1;
	serverEpoch: string;
	/** Monotonic within one server epoch; events at or below it are already reflected. */
	cursor: number;
	workspace: WorkspaceSnapshot;
	runtime?: RuntimeSnapshot;
	/** Recent entries in the active session, including any current partial reply. */
	transcript?: TranscriptEntry[];
	pending: PendingInteraction[];
	/** Bootstrap copies so a first paint does not wait for a second round trip. */
	project?: ProjectSnapshotWire;
	ui?: WorkspaceUiStateWire;
}

export interface GuiCommandMeta {
	v: typeof GUI_PROTOCOL_VERSION;
	commandId: string;
	/** Control lease holder; stale controllers cannot mutate anything. */
	controllerId: string;
}

export type GuiCommand = GuiCommandMeta &
	(
		| { type: "sessions.list"; target: WorkspaceScope }
		| {
				type: "sessions.read";
				target: WorkspaceScope;
				session: SessionKey;
				cursor?: string;
				match?: TranscriptMatch;
				sourceId?: string;
		  }
		| { type: "sessions.search"; target: WorkspaceScope; query: string; cursor?: string; session?: SessionKey }
		| { type: "sessions.new"; target: WorkspaceScope }
		| { type: "sessions.fork"; target: WorkspaceScope; session: SessionKey; sourceId?: string }
		| { type: "sessions.activate"; target: WorkspaceScope; session: SessionKey }
		| { type: "sessions.organize"; target: WorkspaceScope; session: SessionKey; action: SessionOrganizationAction }
		| { type: "resources.read"; target: WorkspaceScope }
		| { type: "resources.revoke"; target: WorkspaceScope; kind: "tool" | "skill" | "mcp"; key: string }
		| { type: "traces.list"; target: WorkspaceScope }
		| { type: "traces.read"; target: WorkspaceScope; traceId: string }
		| { type: "traces.compare"; target: WorkspaceScope; left: string; right: string }
		| { type: "project.read"; target: WorkspaceScope }
		| { type: "project.apply"; target: WorkspaceScope; expectedRevision: number; command: ProjectApplyCommandWire }
		| { type: "memory.read"; target: WorkspaceScope }
		| { type: "memory.apply"; target: WorkspaceScope; expectedRevision: number; command: ProjectMemoryCommand }
		| { type: "ui.read"; target: WorkspaceScope }
		| { type: "ui.save"; target: WorkspaceScope; expectedRevision: number; update: UiStateUpdateWire }
		| { type: "jobs.list"; target: WorkspaceScope }
		| { type: "jobs.output"; target: WorkspaceScope; jobId: string; cursor?: number }
		| { type: "jobs.stop"; target: WorkspaceScope; jobId: string }
		| { type: "presets.select"; target: WorkspaceScope; presetId: string; sessionId?: string }
		| { type: "workspaces.browse"; target: WorkspaceScope; path?: string }
		| { type: "workspaces.select"; target: WorkspaceScope; path: string; session?: SessionKey }
		| { type: "workspaces.sessions"; target: WorkspaceScope; path: string }
		| { type: "settings.read"; target: WorkspaceScope }
		| { type: "settings.save"; target: WorkspaceScope; revision: string; values: WorkbenchSettingsValues }
		| { type: "files.list"; target: WorkspaceScope; path?: string }
		| { type: "files.preview" | "files.open"; target: WorkspaceScope; path: string }
		| { type: "chat.submit"; target: RuntimeScope; text: string }
		| { type: "chat.queue.remove"; target: RuntimeScope; queueId: string }
		| { type: "chat.stop"; target: RuntimeScope }
		| { type: "goal.read"; target: RuntimeScope }
		| { type: "goal.pause"; target: RuntimeScope }
		| { type: "goal.drop"; target: RuntimeScope }
		| { type: "interaction.answer"; target: RuntimeScope; requestId: string; answer: GuiInteractionAnswer }
		| { type: "model.select"; target: RuntimeScope; model: ModelSelection }
		| { type: "mode.setPlan"; target: RuntimeScope; plan: boolean }
		| { type: "mode.setCode"; target: RuntimeScope; mode: CodeMode }
		| { type: "permissions.set"; target: RuntimeScope; mode: ApprovalMode }
		| { type: "traces.setEnabled"; target: RuntimeScope; enabled: boolean }
		| { type: "sidechat.submit"; target: RuntimeScope; channelId: string; prompt: string }
		| { type: "sidechat.stop"; target: RuntimeScope; channelId: string }
		| { type: "sidechat.work"; target: RuntimeScope; channelId: string }
		| { type: "sidechat.soul.set"; target: RuntimeScope; channelId: string; soul: ChatSoul }
		| { type: "personal.read"; target: RuntimeScope }
		| { type: "personal.save"; target: RuntimeScope; document: PersonalMemoryKind; text: string; revision: string }
		| { type: "personal.access"; target: RuntimeScope; destinationId: string; allow: boolean }
	);

export type GuiCommandType = GuiCommand["type"];

export type WorkspaceCommand = Extract<GuiCommand, { target: WorkspaceScope }>;
export type RuntimeCommand = Extract<GuiCommand, { target: RuntimeScope }>;

export interface CommandResult {
	commandId: string;
	ok: boolean;
	code?: string;
	message?: string;
	/** Values that only the issuing command needs; never a whole runtime snapshot. */
	data?: Record<string, unknown>;
}

export interface GuiEventEnvelope<T extends string = string, P = unknown> {
	v: typeof GUI_PROTOCOL_VERSION;
	serverEpoch: string;
	seq: number;
	target: GuiTarget;
	type: T;
	payload: P;
}

export type GuiEvent =
	| GuiEventEnvelope<"snapshot", GuiSnapshot>
	| GuiEventEnvelope<"sessions", { sessions: SessionSummary[] }>
	| GuiEventEnvelope<"resources", { resources: ResourceSummary[] }>
	| GuiEventEnvelope<"transcript.replace", TranscriptPage>
	| GuiEventEnvelope<"transcript.delta", { session: SessionKey; entries: TranscriptEntry[] }>
	| GuiEventEnvelope<"transcript.append", { session: SessionKey; entries: TranscriptEntry[] }>
	| GuiEventEnvelope<"runtime", RuntimeSnapshot>
	| GuiEventEnvelope<"jobs", { jobs: JobSummary[] }>
	| GuiEventEnvelope<"interaction", PendingInteraction>
	| GuiEventEnvelope<"interaction.settled", { requestId: string }>
	| GuiEventEnvelope<"project", ProjectSnapshotWire>
	| GuiEventEnvelope<"ui", WorkspaceUiStateWire>
	| GuiEventEnvelope<"notice", { message: string; level: NoticeLevel }>
	| GuiEventEnvelope<"error", { code: string; message: string }>;

export interface GuiBootstrap {
	/** One-shot ticket exchanged for the session credential before the socket opens. */
	ticket: string;
	url: string;
	serverEpoch: string;
}
