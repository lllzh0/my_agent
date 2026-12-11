import type {
	ApprovalMode,
	ChatSoul,
	CodeMode,
	CommandResult,
	GoalSnapshot,
	GuiCommand,
	GuiInteractionAnswer,
	GuiSnapshot,
	JobSummary,
	ModelSelection,
	ModelSummaryWire,
	PendingInteraction,
	ProjectApplyCommandWire,
	ProjectMemoryCommand,
	ProjectMemorySnapshot,
	PersonalMemoryKind,
	PersonalMemoryView,
	ProjectSnapshotWire,
	ResourceSummary,
	RuntimeScope,
	RuntimeSnapshot,
	RuntimeStatus,
	SessionKey,
	SessionOrganizationAction,
	SessionOutcome,
	SessionSearchPage,
	TranscriptMatch,
	SessionSummary,
	SideChatReplyWire,
	SideChatWorkWire,
	TraceCompareWire,
	TraceDetailWire,
	TraceSummaryWire,
	TranscriptPage,
	UiStateUpdateWire,
	WorkspaceScope,
	WorkspaceUiStateWire,
} from "@z9t/workflow-ui-protocol";

/** Workspace-level services the controller calls without owning their implementations. */
export interface WorkspacePort {
	cwd(): string;
	sessions(): Promise<SessionSummary[]>;
	presets(): GuiSnapshot["workspace"]["presets"];
	resources(): ResourceSummary[];
	tracesEnabled(): boolean;
	newSession(): Promise<SessionKey>;
	forkSession?(session: SessionKey, sourceId?: string): Promise<SessionKey>;
	activateSession(key: SessionKey): Promise<void>;
	organizeSession(key: SessionKey, action: SessionOrganizationAction): Promise<void>;
	readSession(key: SessionKey, cursor?: string, match?: TranscriptMatch, sourceId?: string): Promise<TranscriptPage>;
	searchSessions(query: string, cursor?: string, session?: SessionKey): Promise<SessionSearchPage>;
	selectPreset(presetId: string): Promise<void>;
	jobs(): JobSummary[];
	jobOutput(jobId: string, cursor?: number): { text: string; cursor: number; truncated: boolean };
	stopJob(jobId: string): Promise<void>;
	pending(): PendingInteraction[];
	answer(requestId: string, scope: RuntimeScope, answer: GuiInteractionAnswer): Promise<void>;
	revokeResource(kind: "tool" | "skill" | "mcp", key: string): Promise<void>;
	project(): Promise<ProjectSnapshotWire>;
	applyProject(command: ProjectApplyCommandWire, expectedRevision: number): Promise<ProjectSnapshotWire>;
	memory(): Promise<ProjectMemorySnapshot>;
	applyMemory(command: ProjectMemoryCommand, expectedRevision: number): Promise<ProjectMemorySnapshot>;
	ui(): Promise<WorkspaceUiStateWire>;
	saveUi(update: UiStateUpdateWire, expectedRevision: number): Promise<WorkspaceUiStateWire>;
	models(): ModelSummaryWire[];
	traces(): Promise<TraceSummaryWire[]>;
	traceRead(id: string): Promise<TraceDetailWire>;
	traceCompare(left: string, right: string): Promise<TraceCompareWire>;
}

/** Runtime-level services; absent until a runtime has been activated. */
export interface RuntimePort {
	scope(): RuntimeScope;
	status(): RuntimeStatus;
	chatWorkRunning?(): boolean;
	outcome?(): SessionOutcome | undefined;
	model(): ModelSelection | undefined;
	thinkingLevels?(): string[];
	plan(): boolean;
	codeMode?(): CodeMode | undefined;
	permissions(): ApprovalMode;
	goal(): GoalSnapshot | undefined;
	submit(text: string): Promise<{ admitted: boolean; error?: string }>;
	queuedMessages?(): NonNullable<RuntimeSnapshot["queuedMessages"]>;
	removeQueuedMessage?(id: string): boolean;
	stop(): Promise<void>;
	pauseGoal(): Promise<void>;
	dropGoal(): Promise<void>;
	setPlan(plan: boolean): void;
	setCodeMode?(mode: CodeMode): void;
	setPermissions(mode: ApprovalMode): Promise<string | undefined>;
	selectModel(model: ModelSelection): Promise<void>;
	setTracesEnabled(enabled: boolean): void;
	sidechatSubmit(channelId: string, prompt: string): Promise<SideChatReplyWire>;
	sidechatStop(channelId: string): Promise<void>;
	sidechatWork?(channelId: string): Promise<SideChatWorkWire[]>;
	sidechatSoul?(channelId: string): Promise<ChatSoul>;
	setSidechatSoul?(channelId: string, soul: ChatSoul): Promise<ChatSoul>;
	personalMemory?(): Promise<PersonalMemoryView>;
	savePersonalMemory?(document: PersonalMemoryKind, text: string, revision: string): Promise<PersonalMemoryView>;
	setPersonalMemoryAccess?(destination: string, allow: boolean): Promise<PersonalMemoryView>;
}

export interface GuiControllerDeps {
	projectId: string;
	/** Monotonic per server lifetime; the browser discards older events. */
	serverEpoch(): string;
	/** Cursor of the last event the snapshot reflects. */
	cursor(): number;
	/** Control lease check; the server owns lease transitions. */
	allowsController(controllerId: string): boolean;
	workspace: WorkspacePort;
	/** Undefined before any runtime is activated. */
	runtime(): RuntimePort | undefined;
}

export type CommandFailureCode = "lease_lost" | "stale_scope" | "unsupported" | "refused" | "internal";

class CommandFailure extends Error {
	readonly code: CommandFailureCode;

	constructor(code: CommandFailureCode, message: string) {
		super(message);
		this.name = "CommandFailure";
		this.code = code;
	}
}

function fail(code: CommandFailureCode, message: string): never {
	throw new CommandFailure(code, message);
}

/**
 * Dispatches browser commands against the live product. Every command is
 * re-authorized here: the server never trusts the browser's scope, lease or
 * buttons. Unsupported methods fail explicitly instead of falling through.
 */
export class GuiController {
	#deps: GuiControllerDeps;

	constructor(deps: GuiControllerDeps) {
		this.#deps = deps;
	}

	async snapshot(): Promise<GuiSnapshot> {
		const workspace = this.#deps.workspace;
		const runtime = this.#deps.runtime();
		return {
			v: 1,
			serverEpoch: this.#deps.serverEpoch(),
			cursor: this.#deps.cursor(),
			workspace: {
				projectId: this.#deps.projectId,
				cwd: workspace.cwd(),
				sessions: await workspace.sessions(),
				presets: workspace.presets(),
				resources: workspace.resources(),
				tracesEnabled: workspace.tracesEnabled(),
				models: workspace.models(),
			},
			...(runtime
				? {
						runtime: {
							scope: runtime.scope(),
							session: { presetId: runtime.scope().presetId, sessionId: runtime.scope().sessionId },
							status: runtime.status(),
							chatWorkRunning: runtime.chatWorkRunning?.(),
							outcome: runtime.outcome?.(),
							...(runtime.model() ? { model: runtime.model() } : {}),
							...(runtime.thinkingLevels ? { thinkingLevels: runtime.thinkingLevels() } : {}),
							plan: runtime.plan(),
							codeMode: runtime.codeMode?.(),
							permissions: runtime.permissions(),
							jobs: workspace.jobs(),
							...(runtime.queuedMessages ? { queuedMessages: runtime.queuedMessages() } : {}),
							...(runtime.goal() ? { goal: runtime.goal() } : {}),
						},
					}
				: {}),
			pending: workspace.pending(),
		};
	}

	async execute(command: GuiCommand): Promise<CommandResult> {
		const base = { commandId: command.commandId };
		try {
			if (!this.#deps.allowsController(command.controllerId)) fail("lease_lost", "控制租约已失效；请先接管界面控制");
			const data = await this.#dispatch(command);
			return { ...base, ok: true, ...(data === undefined ? {} : { data }) };
		} catch (error) {
			if (error instanceof CommandFailure) return { ...base, ok: false, code: error.code, message: error.message };
			const external = (error as { code?: unknown } | null)?.code;
			if (typeof external === "string" && ["conflict", "corrupt", "invalid", "restart_required"].includes(external))
				return {
					...base,
					ok: false,
					code: external,
					message: error instanceof Error ? error.message : String(error),
				};
			return {
				...base,
				ok: false,
				code: "internal",
				message: error instanceof Error ? error.message : String(error),
			};
		}
	}

	async #dispatch(command: GuiCommand): Promise<Record<string, unknown> | undefined> {
		if (command.target.kind === "workspace") {
			this.#assertWorkspaceScope(command.target);
			return this.#dispatchWorkspace(command);
		}
		const runtime = this.#deps.runtime() ?? fail("stale_scope", "当前没有已激活的运行会话");
		this.#assertRuntimeScope(command.target, runtime.scope());
		return this.#dispatchRuntime(command, runtime);
	}

	#assertWorkspaceScope(target: WorkspaceScope): void {
		if (target.projectId !== this.#deps.projectId) fail("stale_scope", "工作区已变化；请重新读取快照");
	}

	#assertRuntimeScope(target: RuntimeScope, current: RuntimeScope): void {
		if (
			target.projectId !== current.projectId ||
			target.presetId !== current.presetId ||
			target.sessionId !== current.sessionId ||
			target.generation !== current.generation
		)
			fail("stale_scope", "运行会话已变化；旧作用域不能继续操作");
	}

	async #dispatchWorkspace(command: GuiCommand): Promise<Record<string, unknown> | undefined> {
		const workspace = this.#deps.workspace;
		switch (command.type) {
			case "sessions.list":
				return { sessions: await workspace.sessions() };
			case "sessions.read":
				return {
					page: await workspace.readSession(command.session, command.cursor, command.match, command.sourceId),
				};
			case "sessions.search":
				return { search: await workspace.searchSessions(command.query, command.cursor, command.session) };
			case "sessions.new":
				return { session: await workspace.newSession() };
			case "sessions.fork":
				if (!workspace.forkSession) fail("unsupported", "当前运行不支持会话分支");
				return { session: await workspace.forkSession(command.session, command.sourceId) };
			case "sessions.activate":
				await workspace.activateSession(command.session);
				return undefined;
			case "sessions.organize":
				await workspace.organizeSession(command.session, command.action);
				return undefined;
			case "presets.select":
				await workspace.selectPreset(command.presetId);
				return undefined;
			case "resources.read":
				return { resources: workspace.resources() };
			case "resources.revoke":
				await workspace.revokeResource(command.kind, command.key);
				return undefined;
			case "jobs.list":
				return { jobs: workspace.jobs() };
			case "jobs.output": {
				const page = workspace.jobOutput(command.jobId, command.cursor);
				return { text: page.text, cursor: page.cursor, truncated: page.truncated };
			}
			case "jobs.stop":
				await workspace.stopJob(command.jobId);
				return undefined;
			case "project.read":
				return { project: await workspace.project() };
			case "project.apply":
				return {
					project: await workspace.applyProject(command.command, command.expectedRevision),
				};
			case "memory.read":
				return { memory: await workspace.memory() };
			case "memory.apply":
				return { memory: await workspace.applyMemory(command.command, command.expectedRevision) };
			case "ui.read":
				return { ui: await workspace.ui() };
			case "ui.save":
				return { ui: await workspace.saveUi(command.update, command.expectedRevision) };
			case "traces.list":
				return { traces: await workspace.traces() };
			case "traces.read":
				return { trace: await workspace.traceRead(command.traceId) };
			case "traces.compare":
				return { comparison: await workspace.traceCompare(command.left, command.right) };
		}
	}

	async #dispatchRuntime(command: GuiCommand, runtime: RuntimePort): Promise<Record<string, unknown> | undefined> {
		switch (command.type) {
			case "chat.submit": {
				const receipt = await runtime.submit(command.text);
				if (!receipt.admitted) fail("refused", receipt.error ?? "消息未被接纳；草稿已保留");
				return { admitted: true };
			}
			case "chat.stop":
				await runtime.stop();
				return undefined;
			case "chat.queue.remove":
				if (!runtime.removeQueuedMessage) fail("unsupported", "当前运行不支持撤回排队消息");
				if (!runtime.removeQueuedMessage(command.queueId)) fail("refused", "这条消息已开始发送或已撤回。");
				return undefined;
			case "goal.read": {
				const goal = runtime.goal();
				return goal ? { goal } : {};
			}
			case "goal.pause":
				await runtime.pauseGoal();
				return undefined;
			case "goal.drop":
				await runtime.dropGoal();
				return undefined;
			case "interaction.answer":
				fail("unsupported", "交互答复由服务器交互代理处理，不走控制器命令");
			case "model.select":
				await runtime.selectModel(command.model);
				return undefined;
			case "mode.setPlan":
				runtime.setPlan(command.plan);
				return undefined;
			case "mode.setCode":
				if (!runtime.setCodeMode) fail("unsupported", "当前运行不支持 Code Mode");
				runtime.setCodeMode(command.mode);
				return undefined;
			case "permissions.set": {
				const approvalModeNotice = await runtime.setPermissions(command.mode);
				return approvalModeNotice ? { approvalModeNotice } : undefined;
			}
			case "traces.setEnabled":
				runtime.setTracesEnabled(command.enabled);
				return undefined;
			case "sidechat.submit":
				return { sidechat: await runtime.sidechatSubmit(command.channelId, command.prompt) };
			case "sidechat.work": {
				const [sidechatWork, sidechatSoul] = await Promise.all([
					runtime.sidechatWork?.(command.channelId),
					runtime.sidechatSoul?.(command.channelId),
				]);
				return { sidechatWork: sidechatWork ?? [], ...(sidechatSoul ? { sidechatSoul } : {}) };
			}
			case "sidechat.soul.set":
				if (!runtime.setSidechatSoul) fail("unsupported", "当前运行不支持聊天风格切换");
				return { sidechatSoul: await runtime.setSidechatSoul(command.channelId, command.soul) };
			case "sidechat.stop":
				await runtime.sidechatStop(command.channelId);
				return undefined;
			case "personal.read":
				if (!runtime.personalMemory) fail("unsupported", "当前运行不支持个人记忆");
				return { personal: await runtime.personalMemory() };
			case "personal.save":
				if (!runtime.savePersonalMemory) fail("unsupported", "当前运行不支持个人记忆");
				return { personal: await runtime.savePersonalMemory(command.document, command.text, command.revision) };
			case "personal.access":
				if (!runtime.setPersonalMemoryAccess) fail("unsupported", "当前运行不支持个人记忆授权");
				return { personal: await runtime.setPersonalMemoryAccess(command.destinationId, command.allow) };
		}
	}
}
