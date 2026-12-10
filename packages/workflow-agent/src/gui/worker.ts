/**
 * GUI worker: the process that owns the product Host and the SDK.
 *
 * The server/supervisor parent never imports the SDK; it talks to this worker
 * over node-style IPC with a one-shot token. The browser reaches these commands
 * only through the server, which re-validates every message.
 */
import { realpath } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { codeMode, setCodeMode } from "../code-mode/control";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai";
import { prompt } from "@oh-my-pi/pi-utils";
import chatWorkRequest from "../prompts/chat-work-request.md" with { type: "text" };
import chatWorkDelivery from "../prompts/chat-work-delivery.md" with { type: "text" };
import { buildSkillPromptMessage } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { setSessionArchived, setSessionPinned } from "@oh-my-pi/pi-coding-agent/session/session-pins";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type {
	ChatSoul,
	CommandResult,
	FileApprovalPreview,
	GoalSnapshot,
	GuiEvent,
	GuiInteractionAnswer,
	ModelSelection,
	ModelSummaryWire,
	ProjectApplyCommandWire,
	ProjectMemoryCommand,
	PersonalMemoryKind,
	ProjectSnapshotWire,
	QueuedMessage,
	ResourceSummary,
	RuntimeScope,
	RuntimeSnapshot,
	CodeMode,
	RuntimeStatus,
	SessionKey,
	SessionOrganizationAction,
	SessionOutcome,
	TranscriptMatch,
	SessionSummary,
	SideChatReplyWire,
	TraceCompareWire,
	TraceDetailWire,
	TraceSummaryWire,
	TranscriptEntry,
	UiStateUpdateWire,
	WorkspaceUiStateWire,
} from "@z9t/workflow-ui-protocol";
import { ProjectStore } from "../project/store";
import { UiStateStore } from "../project/ui-state";
import type { ProjectCommand, ProjectSnapshot, UiStateUpdate, WorkspaceUiState } from "../project/types";
import { SideChatService, type SideChatSession } from "./sidechat";
import { chatReceipt, sameChatScope, type ChatWorkInput, type ChatWorkOutcome } from "./chat-work";
import { runChatPersona } from "./chat-persona";
import { savePersonalMemory } from "./personal-memory";
import { authorizedPersonalMemory, personalMemoryView, setPersonalMemoryAccess } from "./personal-memory-access";
import { runTeamHumanCommand } from "../collaboration/human-command";
import { TraceService } from "./trace";
import { listPresets } from "../presets/store";
import { presetId as validatePresetId } from "../presets/presets";
import { ProductActions } from "../control/actions";
import { assertSurfaceAccepting, classifyProductInput } from "../control/input";
import { applyApprovalMode } from "../control/permissions";
import type { Request } from "../policy/policy";
import { openHost, type Host } from "../runtime/host";
import type { ModelBinding } from "../models/controller";
import { redact } from "../storage";
import type { PreparedSkill } from "../skills/temporary";
import { GuiController, type RuntimePort, type WorkspacePort } from "./controller";
import {
	listSessions,
	readTaskFragment,
	readTranscriptPage,
	resolveSessionFile,
	workspaceSessionAgentDir,
	workspaceSessionRoot,
	type SessionRoot,
} from "./history";
import { SessionSearch } from "./search";
import { InteractionBroker, type InteractionRequest } from "./interaction-broker";
import { jobSummaries, transcriptEntriesFromMessages } from "./projection";
import { RuntimeActivityTracker } from "./runtime-activity";
import {
	GUI_WORKER_TOKEN_ENV,
	parseWorkerMessage,
	type WorkerMessage,
	type WorkerReplyPayload,
	type WorkerScopeInfo,
} from "./worker-protocol";

const chatWorkOrigin = new AsyncLocalStorage<string>();

export const GUI_WORKER_READY_TIMEOUT_MS = process.platform === "win32" ? 240_000 : 60_000;

export interface WorkerSettings {
	token: string;
	home: string;
	cwd: string;
	preset?: string;
	resume?: string;
	resumeSessionId?: string;
	light: boolean;
	demo: boolean;
	permissions?: "manual" | "auto" | "full";
	plan: boolean;
}

export function settingsFromEnvironment(): WorkerSettings {
	const token = process.env[GUI_WORKER_TOKEN_ENV]?.trim();
	if (!token) throw new Error(`缺少 ${GUI_WORKER_TOKEN_ENV}；GUI worker 只能由服务进程启动`);
	const home = process.env.Z9T_HOME ?? process.env.MY_AGENT_HOME;
	const cwd = process.env.Z9T_CWD ?? process.env.MY_AGENT_CWD;
	if (!home || !cwd) throw new Error("GUI worker 缺少数据目录或工作目录");
	const preset = process.env.MY_AGENT_GUI_PRESET?.trim() || undefined;
	const permissions = process.env.MY_AGENT_GUI_PERMISSIONS?.trim();
	const resumeSessionId = process.env.MY_AGENT_GUI_RESUME_SESSION_ID?.trim();
	return {
		token,
		home: path.resolve(home),
		cwd: path.resolve(cwd),
		...(preset ? { preset } : {}),
		...(process.env.MY_AGENT_GUI_RESUME?.trim() ? { resume: process.env.MY_AGENT_GUI_RESUME.trim() } : {}),
		...(resumeSessionId ? { resumeSessionId } : {}),
		light: process.env.MY_AGENT_GUI_LIGHT === "1",
		demo: process.env.MY_AGENT_GUI_DEMO === "1",
		...(permissions === "manual" || permissions === "auto" || permissions === "full" ? { permissions } : {}),
		plan: process.env.MY_AGENT_GUI_PLAN === "1",
	};
}

function projectWire(
	snapshot: ProjectSnapshot,
	titles: ReadonlyMap<string, ReadonlyMap<string, string>>,
): ProjectSnapshotWire {
	return {
		v: 1,
		projectId: snapshot.projectId,
		workspace: snapshot.workspace,
		revision: snapshot.revision,
		updatedAt: snapshot.updatedAt,
		tasks: snapshot.tasks.map(task => ({
			id: task.id,
			number: task.number,
			title: task.title,
			...(task.description === undefined ? {} : { description: task.description }),
			...(task.nextStep === undefined ? {} : { nextStep: task.nextStep }),
			stage: task.stage,
			focused: task.focus,
			acceptance: task.acceptance,
			evidence: task.evidence.map(item => ({ kind: item.kind, summary: item.summary, at: item.at })),
			sessions: task.sessions.map(({ presetId, sessionId }) => ({
				presetId,
				sessionId,
				title: titles.get(presetId)?.get(sessionId),
			})),
			fragments: task.fragments?.map(({ session, sourceId, role, snippet, at }) => ({
				session: { presetId: session.presetId, sessionId: session.sessionId },
				sourceId,
				role,
				snippet,
				at,
			})),
			...(task.waiting ? { waiting: { kind: task.waiting.kind, reason: task.waiting.reason } } : {}),
			updatedAt: task.updatedAt,
			revision: task.revision,
		})),
	};
}

function uiWire(state: WorkspaceUiState): WorkspaceUiStateWire {
	return {
		v: 1,
		revision: state.revision,
		view: state.view,
		drafts: state.drafts.map(entry => ({ key: entry.key, text: entry.text, updatedAt: entry.updatedAt })),
		updatedAt: state.updatedAt,
	};
}

function uiUpdateOf(update: UiStateUpdateWire): UiStateUpdate {
	return structuredClone(update) as UiStateUpdate;
}

/** Sends validated envelopes to the supervising parent and assigns event seqs. */
class WorkerChannel {
	readonly #token: string;
	readonly #epoch = Bun.randomUUIDv7();
	#seq = 0;

	constructor(token: string) {
		this.#token = token;
	}

	get epoch(): string {
		return this.#epoch;
	}

	get seq(): number {
		return this.#seq;
	}

	send(reply: WorkerReplyPayload): void {
		process.send?.({ ...reply, v: 1, token: this.#token });
	}

	event<T extends string, P>(target: GuiEvent["target"], type: T, payload: P): void {
		this.#seq++;
		const event = { v: 1, serverEpoch: this.#epoch, seq: this.#seq, target, type, payload } as unknown as GuiEvent;
		this.send({ type: "event", event });
	}
}

/**
 * Turns headless product surfaces (approvals, ask_user, notices) into pending
 * browser interactions. It waits for the host's runtime scope before accepting
 * the first request.
 */
class WorkerInteractions {
	readonly #channel: WorkerChannel;
	readonly #waiting: Promise<void>;
	#resolveReady!: () => void;
	#broker?: InteractionBroker;
	#lastPending = new Set<string>();

	constructor(channel: WorkerChannel) {
		this.#channel = channel;
		this.#waiting = new Promise(resolve => {
			this.#resolveReady = resolve;
		});
	}

	attach(scope: RuntimeScope): InteractionBroker {
		if (this.#broker) this.#broker.close("stale");
		const broker = new InteractionBroker(scope);
		this.#broker = broker;
		broker.subscribe(() => this.#emitPending(scope));
		this.#resolveReady();
		this.#emitPending(scope);
		return broker;
	}

	get broker(): InteractionBroker | undefined {
		return this.#broker;
	}

	async request(input: InteractionRequest, signal?: AbortSignal): Promise<GuiInteractionAnswer | undefined> {
		await this.#waiting;
		const broker = this.#broker;
		if (!broker) return undefined;
		const outcome = await broker.request(input, signal);
		return outcome.status === "answered" ? outcome.answer : undefined;
	}

	#emitPending(scope: RuntimeScope): void {
		const pending = this.#broker?.pending() ?? [];
		const now = new Set(pending.map(item => item.requestId));
		for (const requestId of this.#lastPending) {
			if (!now.has(requestId)) this.#channel.event(scope, "interaction.settled", { requestId });
		}
		for (const item of pending) {
			if (!this.#lastPending.has(item.requestId)) this.#channel.event(item.scope, "interaction", item);
		}
		this.#lastPending = now;
	}
}

class WorkerRuntime implements RuntimePort {
	readonly #host: Host;
	readonly #scope: () => RuntimeScope;
	readonly #actions: ProductActions;
	readonly #queued = new WeakMap<AgentMessage, { view: QueuedMessage; messages: readonly AgentMessage[] }>();
	#skillPreparation?: AbortController;
	#chatWorkRunning = false;
	readonly #sidechat: SideChatService;
	readonly #channel: WorkerChannel;
	#changed: () => void = () => {};

	constructor(
		host: Host,
		scope: () => RuntimeScope,
		actions: ProductActions,
		sidechat: SideChatService,
		channel: WorkerChannel,
	) {
		this.#host = host;
		this.#scope = scope;
		this.#actions = actions;
		this.#sidechat = sidechat;
		this.#channel = channel;
	}

	/** Lets the worker owner refresh runtime/workspace projections after mutations. */
	set onChanged(listener: () => void) {
		this.#changed = listener;
	}

	scope(): RuntimeScope {
		return this.#scope();
	}

	status(): RuntimeStatus {
		return this.#chatWorkRunning || this.#host.session.isStreaming ? "running" : "idle";
	}

	chatWorkRunning(): boolean {
		return this.#chatWorkRunning;
	}

	outcome(): SessionOutcome | undefined {
		const message = this.#host.session.messages.findLast(item => item.role === "assistant");
		if (message?.role !== "assistant") return;
		switch (message.stopReason) {
			case "error":
				return "error";
			case "aborted":
				return "aborted";
			case "length":
				return "interrupted";
			default:
				return "complete";
		}
	}

	model(): ModelSelection | undefined {
		const choice = this.#host.state.models?.current();
		const thinkingLevel = this.#host.session.configuredThinkingLevel();
		return choice ? { provider: choice.provider, id: choice.id, key: choice.key, thinkingLevel } : undefined;
	}

	thinkingLevels(): string[] {
		return this.#host.session.getAvailableEffortSelectors();
	}

	plan(): boolean {
		return this.#host.state.policy.mode === "plan";
	}

	codeMode(): CodeMode | undefined {
		return codeMode(this.#host.state);
	}

	permissions(): "manual" | "auto" | "full" {
		return this.#host.state.policy.approvalMode;
	}

	goal(): GoalSnapshot | undefined {
		const state = this.#host.session.getGoalModeState();
		if (!state?.enabled || !state.goal) return undefined;
		const raw = String(state.goal.status);
		const status: GoalSnapshot["status"] =
			raw === "complete" ? "completed" : raw === "paused" ? "paused" : raw === "dropped" ? "dropped" : "active";
		return {
			objective: state.goal.objective,
			status,
			tokensUsed: state.goal.tokensUsed,
			...(state.goal.tokenBudget === undefined ? {} : { tokenBudget: state.goal.tokenBudget }),
		};
	}

	async submit(text: string): Promise<{ admitted: boolean; error?: string }> {
		const teamCommand = /^\/team(?:\s+([\s\S]*))?$/u.exec(text.trim());
		if (teamCommand) {
			try {
				this.#host.state.sessions?.assertSubmissionAllowed();
				const message = runTeamHumanCommand(this.#host.state, teamCommand[1] ?? "");
				this.#host.state.ui?.notify({ level: "info", message: String(redact(message)) });
				return { admitted: true };
			} catch (error) {
				return { admitted: false, error: String(redact(error instanceof Error ? error.message : error)) };
			}
		}
		if (this.#chatWorkRunning) return { admitted: false, error: "正在处理聊天窗派来的任务；这个输入已保留。" };
		if (this.#skillPreparation) return { admitted: false, error: "正在准备技能，请等本次操作完成。" };
		const decision = classifyProductInput(
			{ text, source: "interactive" },
			{
				commands: new Set<string>(),
				selectedSkills: this.#host.state.resources.skills.map(item => item.name),
				availableSkills: (this.#host.state.skillAccess?.list() ?? [])
					.filter(item => !item.error)
					.map(item => item.name),
			},
		);
		switch (decision.kind) {
			case "handled":
				return { admitted: false, error: decision.notice?.message ?? "该命令只在终端可用；输入已保留" };
			case "menu":
				return { admitted: false, error: "终端菜单只能在终端界面打开；输入已保留" };
			case "command":
				return {
					admitted: false,
					error: `命令 /${decision.command.name} 只在终端可用；输入已保留，未发送模型请求。`,
				};
			case "skill": {
				const state = this.#host.state;
				const origin = this.scope();
				const preparation = new AbortController();
				this.#skillPreparation = preparation;
				let prepared: PreparedSkill | undefined;
				let accepted = false;
				try {
					assertSurfaceAccepting(state);
					state.sessions?.assertIdle();
					const access = state.skillAccess;
					const { name, args } = decision.skill;
					const selected = state.resources.skills.find(item => item.name === name);
					if (!selected)
						prepared = await access?.prepareInvocation(name, args, "用户手动调用已登记技能", preparation.signal);
					const skill = selected ?? prepared?.skill;
					if (!skill) throw new Error("技能未启用");
					const built = await buildSkillPromptMessage(skill, { args, prompt: decision.text }, "user");
					preparation.signal.throwIfAborted();
					if (this.scope().generation !== origin.generation) throw new Error("会话已切换，请重新调用技能");
					assertSurfaceAccepting(state);
					state.sessions?.assertIdle();
					if (!selected && !access?.effectiveSkills().some(item => item.filePath === skill.filePath))
						throw new Error("技能授权已失效，请重新调用");
					if (decision.userTask) state.policy.setUserTask(decision.userTask);
					const receipt = await this.#actions.submitPrompt(decision.text, onPromptDispatched =>
						this.#host.session.promptCustomMessage(
							{
								customType: SKILL_PROMPT_MESSAGE_TYPE,
								content: built.message,
								display: true,
								details: built.details,
								attribution: "user",
							},
							{ queueChipText: decision.text, onPromptDispatched },
						),
					);
					accepted = receipt.admitted;
					return receipt;
				} catch (error) {
					return { admitted: false, error: error instanceof Error ? error.message : String(error) };
				} finally {
					if (!accepted) prepared?.releaseOnce?.();
					if (this.#skillPreparation === preparation) this.#skillPreparation = undefined;
				}
			}
			case "prompt":
				return this.#actions.submit({
					text: decision.text,
					source: "gui",
					onQueued: messages => {
						const user = messages.findLast(message => message.role === "user");
						if (user)
							this.#queued.set(user, {
								view: { id: crypto.randomUUID(), text: String(redact(decision.text)).slice(0, 1_000) },
								messages,
							});
					},
				});
		}
	}

	async runChatWork({ scope, channelId, task, original, onStarted }: ChatWorkInput): Promise<ChatWorkOutcome> {
		const { state, session } = this.#host;
		const current = () =>
			sameChatScope(scope, this.scope()) && !state.sessions?.closed && !state.sessions?.busy && !state.handoff?.busy;
		while (
			current() &&
			(this.#skillPreparation ||
				session.isStreaming ||
				session.isRetrying ||
				session.isCompacting ||
				session.isSessionTransitioning ||
				session.hasPendingAsyncWork() ||
				session.hasAdmittedSubmission ||
				session.hasPostPromptWork ||
				session.queuedMessageCount)
		)
			await Bun.sleep(150);
		if (!current()) return { status: "interrupted" };
		if (state.policy.approvalMode === "full" || session.getGoalModeState()?.enabled) return { status: "failed" };
		assertSurfaceAccepting(state);
		state.sessions?.assertSubmissionAllowed();
		this.#chatWorkRunning = true;
		this.#changed();
		let started = false;
		let answer: AssistantMessage | undefined;
		const unsubscribe = session.subscribe(event => {
			if (started && event.type === "agent_end" && event.isTerminal !== false)
				answer = event.messages.findLast((message): message is AssistantMessage => message.role === "assistant");
		});
		try {
			state.policy.setUserTask(original);
			const accepted = await chatWorkOrigin.run(channelId, () =>
				session.promptCustomMessage(
					{
						customType: "my-agent.chat-work",
						content: prompt.render(chatWorkRequest, { task }),
						display: true,
						attribution: "user",
					},
					{
						onPromptDispatched: () => {
							started = true;
							onStarted();
						},
					},
				),
			);
			await session.waitForIdle();
			if (!accepted || !started || !current() || answer?.stopReason === "aborted") return { status: "interrupted" };
			if (answer?.stopReason !== "stop") return { status: "failed" };
			const text = answer.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
			return { status: "completed", receipt: chatReceipt(text) };
		} finally {
			unsubscribe();
			this.#chatWorkRunning = false;
			this.#changed();
		}
	}

	queuedMessages(): QueuedMessage[] {
		return this.#host.session.agent.peekFollowUpQueue().flatMap(message => {
			const queued = this.#queued.get(message);
			return queued ? [queued.view] : [];
		});
	}

	removeQueuedMessage(id: string): boolean {
		const agent = this.#host.session.agent;
		for (const message of agent.peekFollowUpQueue()) {
			const queued = this.#queued.get(message);
			if (queued?.view.id !== id) continue;
			agent.removeQueuedFollowUp(queued.messages);
			return true;
		}
		return false;
	}

	async stop(): Promise<void> {
		this.#skillPreparation?.abort(new Error("技能调用已取消"));
		await this.#actions.stop();
	}

	async pauseGoal(): Promise<void> {
		await this.#host.session.goalRuntime.pauseGoal();
	}

	async dropGoal(): Promise<void> {
		await this.#host.session.goalRuntime.dropGoal();
	}

	setPlan(plan: boolean): void {
		// A goal owns the objective across turns; switching the plan boundary
		// mid-goal would let it silently bypass the read-only contract.
		const goal = this.#host.session.getGoalModeState();
		if (goal?.enabled) throw new Error("目标仍启用；先暂停或完成目标再切换计划模式");
		this.#host.state.policy.mode = plan ? "plan" : "execute";
		this.#host.state.policy.clearGrants();
		this.#changed();
	}

	setCodeMode(mode: CodeMode): void {
		setCodeMode(this.#host.state, mode);
		this.#changed();
	}

	async setPermissions(mode: "manual" | "auto" | "full"): Promise<void> {
		await applyApprovalMode(this.#host.state, mode, {
			ensureIdle: () => {
				if (this.status() !== "idle") throw new Error("回答仍在运行；先停止或等待完成再切换授权方式");
			},
			notify: message =>
				this.#channel.event({ kind: "workspace", projectId: this.scope().projectId }, "notice", {
					message,
					level: "info",
				}),
		});
		this.#changed();
	}

	async selectModel(model: ModelSelection): Promise<void> {
		const models = this.#host.state.models;
		if (!models) throw new Error("当前运行没有模型控制器");
		const key = model.key ?? `${model.provider}/${model.id}`;
		if (model.thinkingLevel !== undefined) {
			if (key !== models.current().key) throw new Error("模型已切换，请重新选择思考强度");
			const session = this.#host.session;
			const level = session.getAvailableEffortSelectors().find(value => value === model.thinkingLevel);
			if (!level) throw new Error("当前模型不支持该思考强度");
			this.#host.state.sessions?.assertIdle();
			session.setThinkingLevel(level, false);
		} else {
			const choice = models.list().find(item => item.key === key);
			if (!choice || choice.provider !== model.provider || choice.id !== model.id)
				throw new Error("模型连接已变化，请重新选择");
			try {
				await models.select(key, undefined, { remember: true });
			} finally {
				this.#changed();
			}
			return;
		}
		this.#changed();
	}

	setTracesEnabled(enabled: boolean): void {
		this.#host.state.traces?.setEnabled(enabled);
		this.#changed();
	}

	sidechatSubmit(channelId: string, prompt: string): Promise<SideChatReplyWire> {
		return this.#sidechat.submit(this.#scope(), channelId, prompt);
	}

	sidechatWork(channelId: string) {
		return this.#sidechat.work(this.#scope(), channelId);
	}

	sidechatSoul(channelId: string) {
		return this.#sidechat.soul(this.#scope(), channelId);
	}

	setSidechatSoul(channelId: string, soul: ChatSoul) {
		return this.#sidechat.setSoul(this.#scope(), channelId, soul);
	}

	sidechatStop(channelId: string): Promise<void> {
		return this.#sidechat.stop(this.scope(), channelId);
	}

	personalMemory() {
		const { home, models } = this.#host.state;
		return personalMemoryView(home, this.scope().presetId, models?.rootBinding());
	}

	async savePersonalMemory(document: PersonalMemoryKind, text: string, revision: string) {
		await savePersonalMemory(this.#host.state.home, this.scope().presetId, document, text, revision);
		return this.personalMemory();
	}

	async setPersonalMemoryAccess(destination: string, allow: boolean) {
		const { home, models } = this.#host.state;
		await setPersonalMemoryAccess(home, models?.rootBinding(), destination, allow);
		return this.personalMemory();
	}
}

class WorkerWorkspace implements WorkspacePort {
	readonly #host: Host;
	readonly #channel: WorkerChannel;
	readonly #projectId: string;
	readonly #presetId: () => string;
	readonly #interactions: WorkerInteractions;
	readonly #onActivated: () => void;
	readonly #traceService: TraceService;
	readonly #sidechat: () => SideChatService;
	readonly #search = new SessionSearch();
	#storesReady?: Promise<{ project: ProjectStore; ui: UiStateStore }>;
	#generation = 0;
	#changed: () => void = () => {};

	constructor(
		host: Host,
		channel: WorkerChannel,
		projectId: string,
		presetId: () => string,
		interactions: WorkerInteractions,
		onActivated: () => void,
		traceService: TraceService,
		sidechat: () => SideChatService,
	) {
		this.#host = host;
		this.#channel = channel;
		this.#projectId = projectId;
		this.#presetId = presetId;
		this.#interactions = interactions;
		this.#onActivated = onActivated;
		this.#traceService = traceService;
		this.#sidechat = sidechat;
	}

	get generation(): number {
		return this.#generation;
	}

	set onChanged(listener: () => void) {
		this.#changed = listener;
	}

	workspaceScope(): { kind: "workspace"; projectId: string } {
		return { kind: "workspace", projectId: this.#projectId };
	}

	scope(): RuntimeScope {
		return {
			kind: "runtime",
			projectId: this.#projectId,
			presetId: this.#presetId(),
			sessionId: this.#host.state.sessionId,
			generation: this.#generation,
		};
	}

	#root(presetId = this.#presetId()): SessionRoot {
		const { home, cwd, sessionDirectory } = this.#host.state;
		return workspaceSessionRoot(home, cwd, presetId, presetId === this.#presetId() ? sessionDirectory : undefined);
	}

	#activateGeneration(): void {
		this.#generation++;
		this.#interactions.attach(this.scope());
		this.#onActivated();
	}

	cwd(): string {
		return this.#host.state.cwd;
	}

	async sessions(): Promise<SessionSummary[]> {
		const presetId = this.#presetId();
		const root = this.#root(presetId);
		const active = this.#host.state.sessionId;
		const { project, ui } = await this.#stores();
		const [projectState, uiState, sideChats] = await Promise.all([
			project.read().catch(() => undefined),
			ui.read().catch(() => undefined),
			this.#sidechat().list(),
		]);
		const retained = new Set<string>();
		const retain = (session: SessionKey | undefined) => {
			if (session?.presetId === presetId) retained.add(session.sessionId);
		};
		for (const task of projectState?.tasks ?? []) {
			for (const session of task.sessions) retain(session);
			for (const fragment of task.fragments ?? []) retain(fragment.session);
			for (const evidence of task.evidence) retain(evidence.session);
		}
		for (const draft of uiState?.drafts ?? []) if (draft.text.trim()) retain(draft.key);
		for (const chat of sideChats) retain(chat.scope);
		return listSessions(root, presetId, active, retained);
	}

	presets(): { id: string; label: string; light: boolean }[] {
		const current = this.#presetId();
		return [{ id: current, label: current, light: this.#host.state.light }];
	}

	resources(): ResourceSummary[] {
		const summaries: ResourceSummary[] = [];
		for (const tool of this.#host.state.toolAccess?.list() ?? [])
			summaries.push({
				kind: "tool",
				key: tool.name,
				enabled: tool.enabled,
				temporary: tool.temporary,
				label: tool.label,
			});
		for (const entry of this.#host.state.resources.entries) {
			if (entry.kind !== "skill") continue;
			const name = entry.name ?? path.basename(entry.path, path.extname(entry.path));
			summaries.push({ kind: "skill", key: name, enabled: entry.selected, temporary: false, label: name });
		}
		const state = this.#host.state;
		const skills = new Map(
			(state.skillAccess?.list() ?? [])
				.filter(item => !item.error && !item.hidden)
				.map(item => [item.name, { description: item.description, temporary: item.temporary }]),
		);
		for (const skill of state.resources.skills) {
			if (!skill.hide) skills.set(skill.name, { description: skill.description, temporary: false });
		}
		for (const [name, skill] of skills) {
			const previous = summaries.find(item => item.kind === "skill" && item.key === name);
			if (previous) {
				previous.description = String(redact(skill.description)).slice(0, 12_000);
				previous.temporary = skill.temporary;
			} else {
				summaries.push({
					kind: "skill",
					key: name,
					label: name,
					enabled: false,
					temporary: skill.temporary,
					description: String(redact(skill.description)).slice(0, 12_000),
				});
			}
		}
		return summaries;
	}

	tracesEnabled(): boolean {
		return this.#host.state.traces?.enabled ?? false;
	}

	async newSession(): Promise<SessionKey> {
		const sessions = this.#host.state.sessions;
		if (!sessions) throw new Error("当前运行没有会话控制器");
		await this.#sidechat().cancelActive();
		await sessions.startNew();
		this.#activateGeneration();
		this.#changed();
		return { presetId: this.#presetId(), sessionId: this.#host.state.sessionId };
	}

	async forkSession(key: SessionKey, sourceId?: string): Promise<SessionKey> {
		if (key.presetId !== this.#presetId()) throw new Error("请先切换到该会话的预设。");
		const sessions = this.#host.state.sessions;
		if (!sessions) throw new Error("当前运行没有会话控制器");
		const source = await resolveSessionFile(this.#root(), key.sessionId);
		await this.#sidechat().cancelActive();
		await sessions.fork(source, key.sessionId, sourceId);
		this.#activateGeneration();
		this.#changed();
		return { presetId: this.#presetId(), sessionId: this.#host.state.sessionId };
	}

	async activateSession(key: SessionKey): Promise<void> {
		if (key.presetId !== this.#presetId()) throw new Error("会话不属于当前预设；请使用终端交接切换预设");
		const states = this.#host.state.sessions;
		if (!states) throw new Error("当前运行没有会话控制器");
		const target = this.#root();
		const file = await resolveSessionFile(target, key.sessionId);
		await this.#sidechat().cancelActive();
		await states.resume(file);
		this.#activateGeneration();
		this.#changed();
	}

	async #readableSessionRoot(presetId: string): Promise<SessionRoot> {
		if (
			presetId !== this.#presetId() &&
			!(await listPresets(this.#host.state.home)).some(
				preset => preset.id === presetId && preset.status !== "invalid",
			)
		)
			throw new Error("会话不属于有效预设");
		return this.#root(presetId);
	}

	async organizeSession(key: SessionKey, action: SessionOrganizationAction): Promise<void> {
		if (
			action.kind === "rename" &&
			key.presetId === this.#presetId() &&
			key.sessionId === this.#host.state.sessionId
		) {
			if (!(await this.#host.session.setSessionName(action.title, "user"))) throw new Error("无法重命名当前会话");
			return;
		}
		const root = await this.#readableSessionRoot(key.presetId);
		const file = await resolveSessionFile(root, key.sessionId);
		const agentDir = workspaceSessionAgentDir(this.#host.state.home, key.presetId);
		switch (action.kind) {
			case "rename": {
				const storage = new FileSessionStorage(path.dirname(agentDir));
				const manager = await SessionManager.open(file, root.sessionDir, storage, {
					throwIfMissing: true,
					suppressBreadcrumb: true,
				});
				try {
					if (
						manager.getSessionId() !== key.sessionId ||
						(await realpath(manager.getCwd())) !== this.#host.state.cwd
					)
						throw new Error("会话已发生变化，请重新打开会话列表");
					manager.requireExclusiveWriter();
					if (!(await manager.setSessionName(action.title, "user"))) throw new Error("无法重命名会话");
				} finally {
					await manager.close();
				}
				break;
			}
			case "pin":
				await setSessionPinned(key.sessionId, action.pinned, agentDir);
				break;
			case "archive":
				await setSessionArchived(key.sessionId, action.archived, agentDir);
				break;
			case "delete":
				await this.#deleteSession(key, file, path.dirname(agentDir));
				break;
		}
	}

	async #deleteSession(key: SessionKey, file: string, configRoot: string): Promise<void> {
		const matches = (session: SessionKey | undefined) =>
			session?.presetId === key.presetId && session.sessionId === key.sessionId;
		const { project } = await this.#stores();
		await project.withLockedSnapshot(async snapshot => {
			if (
				snapshot.tasks.some(
					task =>
						task.sessions.some(matches) ||
						task.fragments?.some(fragment => matches(fragment.session)) ||
						task.evidence.some(evidence => matches(evidence.session)),
				)
			)
				throw new Error("会话仍关联项目任务或验收证据。可以先归档，或移除关联后删除。");
			if (matches(this.scope())) {
				this.#host.state.sessions?.assertIdle();
				await this.newSession();
			}
			const storage = new FileSessionStorage(configRoot);
			const release = storage.claimSession(key.sessionId, file);
			if (!release) throw new Error("会话正在其他窗口中使用，或已经变化。关闭该会话后可重试。");
			try {
				await storage.deleteSessionWithArtifacts(file);
			} finally {
				release();
			}
		});
	}

	async readSession(key: SessionKey, cursor?: string, match?: TranscriptMatch, sourceId?: string) {
		return readTranscriptPage({ root: await this.#readableSessionRoot(key.presetId), key, cursor, match, sourceId });
	}

	async searchSessions(query: string, cursor?: string, session?: SessionKey) {
		const activePreset = this.#presetId();
		if (session) {
			const root = await this.#readableSessionRoot(session.presetId);
			return this.#search.search(
				[
					{
						root,
						presetId: session.presetId,
						activeSessionId: session.presetId === activePreset ? this.#host.state.sessionId : undefined,
					},
				],
				query,
				cursor,
				session,
			);
		}
		const presets = (await listPresets(this.#host.state.home)).filter(preset => preset.status !== "invalid");
		const ids = new Set([activePreset, ...presets.map(preset => preset.id)]);
		return this.#search.search(
			[...ids].map(presetId => ({
				presetId,
				root: this.#root(presetId),
				activeSessionId: presetId === activePreset ? this.#host.state.sessionId : undefined,
			})),
			query,
			cursor,
		);
	}

	async selectPreset(): Promise<void> {
		throw Object.assign(new Error("预设切换需要终端交接；请用终端或重新启动 --gui 切换预设"), {
			code: "restart_required",
		});
	}

	models(): ModelSummaryWire[] {
		return (
			this.#host.state.models?.list().map(choice => ({
				key: choice.key,
				provider: choice.provider,
				id: choice.id,
				label: choice.label,
				configured: choice.configured,
			})) ?? []
		);
	}

	traces(): Promise<TraceSummaryWire[]> {
		return this.#traceService.list();
	}

	traceRead(id: string): Promise<TraceDetailWire> {
		return this.#traceService.read(id);
	}

	traceCompare(left: string, right: string): Promise<TraceCompareWire> {
		return this.#traceService.compare(left, right);
	}

	jobs() {
		return jobSummaries(this.#host.state.jobs.list());
	}

	jobOutput(jobId: string, cursor?: number) {
		return this.#host.state.jobs.output(jobId, cursor);
	}

	async stopJob(jobId: string): Promise<void> {
		await this.#host.state.jobs.stop(jobId);
		this.#changed();
	}
	pending() {
		return this.#interactions.broker?.pending() ?? [];
	}

	async answer(requestId: string, scope: RuntimeScope, answer: GuiInteractionAnswer): Promise<void> {
		const broker = this.#interactions.broker;
		if (!broker) throw new Error("当前没有待处理的交互请求");
		broker.answer(requestId, scope, answer);
	}

	async cancelInteraction(requestId: string): Promise<void> {
		const broker = this.#interactions.broker;
		if (!broker) return;
		broker.cancel(requestId);
	}

	async revokeResource(kind: "tool" | "skill" | "mcp", key: string): Promise<void> {
		if (kind === "tool") this.#host.state.toolAccess?.revoke(key);
		else if (kind === "skill") this.#host.state.skillAccess?.revoke(key);
		else throw new Error("MCP 临时授权撤销尚未接入本地 GUI");
		this.#changed();
	}

	async #stores(): Promise<{
		project: ProjectStore;
		ui: UiStateStore;
	}> {
		this.#storesReady ??= Promise.all([
			ProjectStore.open(this.#host.state.home, this.#host.state.cwd),
			UiStateStore.open(this.#host.state.home, this.#host.state.cwd),
		]).then(([project, ui]) => ({ project, ui }));
		return this.#storesReady;
	}

	async project(): Promise<ProjectSnapshotWire> {
		return this.#projectWithSessionTitles(await (await this.#stores()).project.read());
	}

	async #projectWithSessionTitles(project: ProjectSnapshot): Promise<ProjectSnapshotWire> {
		const links = project.tasks.flatMap(task => task.sessions);
		const presetIds = new Set(links.map(link => link.presetId));
		const titles = await Promise.all(
			[...presetIds].map(async id => {
				const retained = new Set(links.filter(link => link.presetId === id).map(link => link.sessionId));
				const sessions = await this.#readableSessionRoot(id)
					.then(root =>
						listSessions(root, id, id === this.#presetId() ? this.#host.state.sessionId : undefined, retained),
					)
					.catch(() => []);
				return [id, new Map(sessions.map(item => [item.key.sessionId, item.title]))] as const;
			}),
		);
		return projectWire(project, new Map(titles));
	}

	async applyProject(command: ProjectApplyCommandWire, expectedRevision: number): Promise<ProjectSnapshotWire> {
		const prepare = async (): Promise<ProjectCommand> => {
			if (command.type === "attachFragment") {
				const { session, sourceId } = command.fragment;
				const root = await this.#readableSessionRoot(session.presetId);
				return { ...command, fragment: await readTaskFragment(root, session, sourceId) };
			}
			if (command.type === "linkSession" || command.type === "startSession")
				await resolveSessionFile(
					await this.#readableSessionRoot(command.session.presetId),
					command.session.sessionId,
				);
			return command;
		};
		const snapshot = await this.#projectWithSessionTitles(
			await (await this.#stores()).project.apply(prepare, expectedRevision),
		);
		this.#channel.event(this.workspaceScope(), "project", snapshot);
		return snapshot;
	}

	async memory() {
		return this.#host.state.projectMemory.read();
	}

	async applyMemory(command: ProjectMemoryCommand, expectedRevision: number) {
		return this.#host.state.projectMemory.apply(command, expectedRevision);
	}

	async ui(): Promise<WorkspaceUiStateWire> {
		return uiWire(await (await this.#stores()).ui.read());
	}

	async saveUi(update: UiStateUpdateWire, expectedRevision: number): Promise<WorkspaceUiStateWire> {
		const state = uiWire(await (await this.#stores()).ui.save(uiUpdateOf(update), expectedRevision));
		this.#channel.event(this.workspaceScope(), "ui", state);
		return state;
	}

	async presetsAvailable(): Promise<{ id: string; label: string; light: boolean }[]> {
		const items = await listPresets(this.#host.state.home);
		return items.map(item => ({ id: item.id, label: item.name ?? item.id, light: false }));
	}
}

function truncateJson(value: unknown): string {
	const text = JSON.stringify(value);
	return text.length > 2000 ? `${text.slice(0, 2000)}…` : text;
}

function fileApprovalPreview(request: Request): FileApprovalPreview | undefined {
	if (request.kind !== "write" || !["write", "edit", "write_report"].includes(request.tool)) return;
	const fields = request.parameters;
	const operation = fields?.previewKind;
	if (!fields || typeof fields.diff !== "string") return;
	if (operation !== "create" && operation !== "overwrite" && operation !== "replace") return;
	const cleanTarget = sanitizeText(request.target);
	const cleanDiff = sanitizeText(fields.diff);
	const target = String(redact(cleanTarget));
	const diff = String(redact(cleanDiff));
	return {
		target,
		operation,
		diff,
		...(typeof fields.addedLines === "number" ? { addedLines: fields.addedLines } : {}),
		...(typeof fields.removedLines === "number" ? { removedLines: fields.removedLines } : {}),
		...(operation === "replace" ? { replaceAll: fields.replaceAll === true } : {}),
		truncated: fields.previewTruncated === true,
		...(target !== cleanTarget || diff !== cleanDiff ? { redacted: true } : {}),
		...(cleanTarget !== request.target || cleanDiff !== fields.diff ? { hiddenControls: true } : {}),
	};
}

export async function startGuiWorker(settings: WorkerSettings = settingsFromEnvironment()): Promise<void> {
	const channel = new WorkerChannel(settings.token);
	const interactions = new WorkerInteractions(channel);

	const approve = async (request: Request, signal?: AbortSignal) => {
		const filePreview = fileApprovalPreview(request);
		const answer = await interactions.request(
			{
				kind: "approval",
				sideChannelId: chatWorkOrigin.getStore(),
				title: `允许 ${request.tool}？`,
				...(filePreview
					? { filePreview, detail: filePreview.target }
					: {
							detail: `${request.kind} · ${request.target}${request.parameters ? `\n${truncateJson(request.parameters)}` : ""}`,
						}),
			},
			signal,
		);
		return answer?.kind === "approval" ? answer.decision : "deny";
	};
	const approveTool = async (
		request: { tool: string; reason: string; arguments: Record<string, unknown> },
		signal?: AbortSignal,
	) => {
		const answer = await interactions.request(
			{
				kind: "tool-access",
				sideChannelId: chatWorkOrigin.getStore(),
				title: `临时使用工具 ${request.tool}？`,
				detail: request.reason || truncateJson(request.arguments),
			},
			signal,
		);
		return answer?.kind === "tool-access" ? answer.decision : "deny";
	};
	const approveResource = async (request: { label: string; kind: string; reason: string }, signal?: AbortSignal) => {
		const answer = await interactions.request(
			{
				kind: "resource-access",
				sideChannelId: chatWorkOrigin.getStore(),
				title: `临时授权 ${request.label}？`,
				detail: request.reason || request.kind,
			},
			signal,
		);
		return answer?.kind === "resource-access" ? answer.decision : "deny";
	};

	let emitRuntime: () => void = () => {};
	let emitSessions: () => Promise<void> = async () => {};
	let emitResources: () => void = () => {};
	let workspaceProjectId = "";

	const resume = settings.resumeSessionId
		? await resolveSessionFile(
				workspaceSessionRoot(
					settings.home,
					await realpath(settings.cwd),
					validatePresetId(settings.preset ?? "legacy"),
				),
				settings.resumeSessionId,
			)
		: settings.resume;
	const host = await openHost({
		home: settings.home,
		cwd: settings.cwd,
		collaboration: true,
		...(settings.preset ? { preset: settings.preset } : {}),
		...(resume ? { resume } : {}),
		...(settings.light ? { light: true } : {}),
		...(settings.demo ? { demo: true } : {}),
		...(settings.permissions ? { permissions: settings.permissions } : {}),
		...(settings.plan ? { plan: true } : {}),
		ui: {
			async askQuestion(input, signal) {
				const answer = await interactions.request(
					{
						kind: "question",
						sideChannelId: chatWorkOrigin.getStore(),
						title: input.question,
						...(input.options ? { options: input.options.map(value => ({ value, label: value })) } : {}),
					},
					signal,
				);
				if (answer?.kind === "question" && answer.status === "answered")
					return { status: "answered", value: answer.value };
				return { status: "cancelled", reason: "cancelled" };
			},
			notify(notice) {
				channel.event({ kind: "workspace", projectId: workspaceProjectId }, "notice", {
					message: notice.message,
					level: notice.level,
				});
			},
		},
		approve,
		approveTool,
		approveResource,
	});

	const actions = new ProductActions(host.state, host.session);
	const projectStore = await ProjectStore.open(host.state.home, host.state.cwd);
	const projectId = projectStore.projectId;
	workspaceProjectId = projectId;
	const traceService = new TraceService(
		host.state.traces ?? {
			list: async () => [],
			get: async () => {
				throw new Error("轨迹未启用");
			},
		},
	);
	const presetId = () => host.state.preset?.id ?? "legacy";
	const watchJobs = (): void => {
		const supervisor = host.state.jobs;
		supervisor.onJobsChanged = () => {
			if (!process.connected || host.state.jobs !== supervisor) return;
			channel.event(workspace.scope(), "jobs", { jobs: workspace.jobs() });
		};
	};
	const workspace = new WorkerWorkspace(
		host,
		channel,
		projectId,
		presetId,
		interactions,
		() => {
			watchJobs();
			emitRuntime();
			const scope = workspace.scope();
			channel.event(scope, "transcript.replace", {
				v: 1,
				session: { presetId: scope.presetId, sessionId: scope.sessionId },
				cursor: null,
				entries: liveTranscript(),
			});
			void emitSessions();
		},
		traceService,
		() => sidechat,
	);
	watchJobs();
	const chatModel = () => {
		const models = host.state.models;
		if (!models) throw new Error("聊天模型不可用");
		models.assertSubmissionAllowed();
		return models.rootBinding();
	};
	const chatPersonalMemory = (preset: string, binding: ModelBinding, soul: ChatSoul) =>
		authorizedPersonalMemory(host.state.home, preset, binding, soul === "default").catch(() => {
			channel.event(workspace.workspaceScope(), "notice", {
				level: "warning",
				message: "个人记忆读取失败。聊天仍可继续，可在「记忆 → 个人与人设」查看。",
			});
			return undefined;
		});
	const sidechat = new SideChatService({
		session: host.session as unknown as SideChatSession,
		scope: () => workspace.scope(),
		dir: projectStore.dir,
		persona: async ({ scope, text, history, signal, soul }) => {
			const binding = chatModel();
			const { assistant, replyText, task } = await runChatPersona(binding, {
				text,
				history: history as readonly Message[],
				soul,
				authorizedPersonal: await chatPersonalMemory(scope.presetId, binding, soul),
				dispatch:
					!host.state.light &&
					host.state.policy.approvalMode !== "full" &&
					!host.session.getGoalModeState()?.enabled,
				signal,
			});
			return { replyText, assistantMessage: assistant, task };
		},
		runWork: input => runtime.runChatWork(input),
		formatWork: async ({ scope, channelId, receipt }) => {
			if (!sameChatScope(scope, workspace.scope())) return receipt;
			const binding = chatModel();
			const soul = await sidechat.soul(scope, channelId);
			return (
				await runChatPersona(binding, {
					text: prompt.render(chatWorkDelivery, { receipt }),
					history: [],
					soul,
					authorizedPersonal: await chatPersonalMemory(scope.presetId, binding, soul),
					signal: AbortSignal.timeout(15_000),
				})
			).replyText;
		},
	});
	const runtime = new WorkerRuntime(host, () => workspace.scope(), actions, sidechat, channel);
	const activity = new RuntimeActivityTracker();
	const runtimeSnapshot = (): RuntimeSnapshot => ({
		scope: workspace.scope(),
		session: { presetId: presetId(), sessionId: host.state.sessionId },
		status: runtime.status(),
		chatWorkRunning: runtime.chatWorkRunning(),
		activity: activity.get(workspace.generation),
		outcome: runtime.outcome(),
		...(runtime.model() ? { model: runtime.model() } : {}),
		thinkingLevels: runtime.thinkingLevels(),
		plan: runtime.plan(),
		codeMode: runtime.codeMode(),
		permissions: runtime.permissions(),
		jobs: workspace.jobs(),
		queuedMessages: runtime.queuedMessages(),
		...(runtime.goal() ? { goal: runtime.goal() } : {}),
	});
	emitRuntime = () => channel.event(workspace.scope(), "runtime", runtimeSnapshot());
	emitSessions = async () =>
		channel.event(workspace.workspaceScope(), "sessions", { sessions: await workspace.sessions() });
	emitResources = () => channel.event(workspace.workspaceScope(), "resources", { resources: workspace.resources() });
	const emitAll = () => {
		emitRuntime();
		emitResources();
		void emitSessions();
	};
	runtime.onChanged = emitAll;
	workspace.onChanged = emitAll;

	interactions.attach(workspace.scope());

	const controller = new GuiController({
		projectId,
		serverEpoch: () => channel.epoch,
		cursor: () => channel.seq,
		allowsController: () => true,
		workspace,
		runtime: () => runtime,
	});

	/**
	 * One message may be streamed as many partial updates and then finalized.
	 * Entry ids must stay unique across the whole transcript while the partial and
	 * final frames keep the same id, otherwise the browser would dedupe a later
	 * assistant message as if it were an earlier one.
	 */
	const messageKeys = new WeakMap<AgentMessage, string>();
	let nextMessageKey = 0;
	const messageKey = (message: AgentMessage): string => {
		let key = messageKeys.get(message);
		if (!key) {
			key = `m${++nextMessageKey}`;
			messageKeys.set(message, key);
		}
		return key;
	};
	const remapEntries = (entries: TranscriptEntry[], key: string): TranscriptEntry[] =>
		entries.map(entry => ({ ...entry, id: entry.id.replace(/^\d+:/, `${key}:`) }));
	let partial: { generation: number; key: string; entries: TranscriptEntry[] } | undefined;
	let completedEntries: TranscriptEntry[] = [];
	let transcriptGeneration = -1;
	const ensureTranscript = () => {
		if (transcriptGeneration === workspace.generation) return;
		transcriptGeneration = workspace.generation;
		const messages = host.session
			.buildTranscriptSessionContext({ collapseCompactedHistory: true })
			.messages.slice(-100);
		completedEntries = transcriptEntriesFromMessages(messages)
			.slice(-100)
			.map(entry => ({
				...entry,
				id: `history:${entry.id}`,
			}));
	};
	const liveTranscript = (): TranscriptEntry[] => {
		ensureTranscript();
		const current = partial?.generation === workspace.generation ? partial.entries : [];
		return [...completedEntries, ...current].slice(-100);
	};
	let pendingDelta: { session: { presetId: string; sessionId: string }; entries: TranscriptEntry[] } | undefined;
	let deltaTimer: Timer | undefined;
	const flushDelta = (): void => {
		if (deltaTimer) clearTimeout(deltaTimer);
		deltaTimer = undefined;
		if (!pendingDelta) return;
		channel.event(workspace.scope(), "transcript.delta", pendingDelta);
		pendingDelta = undefined;
	};

	const unsubscribe = host.session.subscribe(event => {
		const activityChanged = activity.observe(event, workspace.generation, Date.now());
		if (activityChanged || event.type === "agent_end" || event.type === "tool_execution_end") emitRuntime();
		switch (event.type) {
			case "agent_end":
				flushDelta();
				void emitSessions();
				break;
			case "message_update": {
				const delta = event.assistantMessageEvent;
				// The partial message already contains the accumulated text. text_start
				// and text_end also carry it, so all three update the same entry id.
				if (delta?.type !== "text_start" && delta?.type !== "text_delta" && delta?.type !== "text_end") break;
				ensureTranscript();
				const message = event.message;
				const key = partial?.generation === workspace.generation ? partial.key : messageKey(message);
				const entries = remapEntries(transcriptEntriesFromMessages([message]), key);
				if (!entries.length) break;
				const streaming = entries.map(entry => ({ ...entry, streaming: entry.role === "assistant" }));
				partial = { generation: workspace.generation, key, entries: streaming };
				pendingDelta = {
					session: { presetId: presetId(), sessionId: host.state.sessionId },
					entries: streaming,
				};
				deltaTimer ??= setTimeout(flushDelta, 60);
				break;
			}
			case "message_end": {
				flushDelta();
				ensureTranscript();
				const message = event.message;
				if (message.role === "user") emitRuntime();
				const key =
					message.role === "assistant" && partial?.generation === workspace.generation
						? partial.key
						: messageKey(message);
				if (message.role === "assistant") partial = undefined;
				const entries = remapEntries(transcriptEntriesFromMessages([message]), key);
				if (!entries.length) break;
				completedEntries = [...completedEntries, ...entries].slice(-100);
				channel.event(workspace.scope(), "transcript.append", {
					session: { presetId: presetId(), sessionId: host.state.sessionId },
					entries,
				});
				break;
			}
		}
	});
	const unsubscribeQueue = host.session.agent.onQueueChange(() =>
		queueMicrotask(() => {
			if (!closing) emitRuntime();
		}),
	);

	let closing = false;
	const shutdown = async (code = 0): Promise<void> => {
		if (closing) return;
		closing = true;
		unsubscribe();
		unsubscribeQueue();
		interactions.broker?.close("closed");
		try {
			await host.dispose();
		} finally {
			await host.closed.catch(() => {});
			process.exit(code);
		}
	};

	const handle = async (message: WorkerMessage): Promise<void> => {
		switch (message.type) {
			case "command": {
				const result: CommandResult = await controller.execute(message.command);
				channel.send({ type: "result", id: message.id, result });
				if (
					message.command.type === "permissions.set" ||
					message.command.type === "mode.setPlan" ||
					message.command.type === "chat.stop" ||
					message.command.type === "chat.submit"
				)
					emitRuntime();
				if (
					message.command.type === "sessions.new" ||
					message.command.type === "sessions.activate" ||
					message.command.type === "sessions.list" ||
					message.command.type === "sessions.organize" ||
					(result.ok && (message.command.type === "project.apply" || message.command.type === "sidechat.submit"))
				)
					await emitSessions();
				break;
			}
			case "snapshot": {
				const [snapshot, project, ui, availablePresets] = await Promise.all([
					controller.snapshot(),
					workspace.project().catch(() => undefined),
					workspace.ui().catch(() => undefined),
					workspace.presetsAvailable().catch(() => []),
				]);
				// The selector must offer every preset, including the active one:
				// listPresets skips the built-in legacy workspace, so merge it in.
				const current = workspace.presets()[0];
				const presets = availablePresets.some(item => item.id === current.id)
					? availablePresets
					: [current, ...availablePresets];
				channel.send({
					type: "snapshot",
					id: message.id,
					snapshot: {
						...snapshot,
						workspace: { ...snapshot.workspace, presets },
						runtime: runtimeSnapshot(),
						pending: workspace.pending(),
						transcript: liveTranscript(),
						project,
						ui,
					},
				});
				break;
			}
			case "interaction.answer":
				try {
					await workspace.answer(message.requestId, message.scope, message.answer);
				} catch (error) {
					channel.event(workspace.workspaceScope(), "notice", {
						message: error instanceof Error ? error.message : String(error),
						level: "error",
					});
				}
				break;
			case "interaction.cancel":
				try {
					await workspace.cancelInteraction(message.requestId);
				} catch {
					// The prompt may already be settled; cancellation is best effort.
				}
				break;
			case "shutdown":
				await shutdown(0);
				break;
		}
	};

	process.on("message", value => {
		try {
			const message = parseWorkerMessage(value, settings.token);
			void handle(message).catch((error: unknown) => {
				channel.send({ type: "fatal", message: error instanceof Error ? error.message : String(error) });
			});
		} catch (error) {
			channel.send({ type: "fatal", message: error instanceof Error ? error.message : String(error) });
		}
	});
	process.on("SIGTERM", () => void shutdown(0));
	process.on("SIGINT", () => void shutdown(0));

	const scope: WorkerScopeInfo = { workspace: workspace.workspaceScope(), runtime: workspace.scope() };
	ensureTranscript();
	channel.send({ type: "ready", scope });
	emitRuntime();
	await emitSessions();

	// Keep the process alive while the parent holds the IPC channel.
	await new Promise<void>(() => {});
}

export { GUI_WORKER_READY_TIMEOUT_MS as WORKER_READY_TIMEOUT };

if (import.meta.main) {
	void startGuiWorker().catch(error => {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	});
}
