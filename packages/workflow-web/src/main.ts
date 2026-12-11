import {
	CHAT_SOULS,
	isChatSoul,
	MAX_PERSONAL_MEMORY_CHARS,
	MAX_PROJECT_MEMORY_CHARS,
	MAX_SESSION_TITLE_CHARS,
	MAX_TASK_NEXT_STEP_CHARS,
	PERSONAL_MEMORY_KINDS,
	PROJECT_MEMORY_MODES,
} from "@z9t/workflow-ui-protocol";
import type {
	ChatSoul,
	CommandResult,
	DraftKeyWire,
	FileApprovalPreview,
	GuiCommand,
	GuiInteractionAnswer,
	JobSummary,
	ModelSelection,
	ModelSummaryWire,
	PersonalMemoryKind,
	PersonalMemoryView,
	ProjectApplyCommandWire,
	ProjectFragmentWire,
	ProjectMemoryCommand,
	ProjectMemoryEntry,
	ProjectMemoryMode,
	ProjectMemorySnapshot,
	ProjectTaskWire,
	RuntimeScope,
	SessionKey,
	SessionOrganizationAction,
	SessionSearchHit,
	SessionSearchPage,
	TranscriptMatch,
	SideChatReplyWire,
	SideChatWorkWire,
	TraceCompareWire,
	TraceDetailWire,
	TraceSummaryWire,
	TranscriptEntry,
	TranscriptPage,
	WorkbenchSettingsValues,
	WorkbenchSettingsWire,
	WorkspaceBrowseWire,
} from "@z9t/workflow-ui-protocol";
import {
	activateSessionCommand,
	applyEvent,
	answerFor,
	draftFor,
	initialState,
	isRunning,
	mainDraftKey,
	newSessionCommand,
	organizeSessionCommand,
	orderedProjectTasks,
	presetSelectCommand,
	projectApplyCommand,
	projectProgress,
	projectReadCommand,
	readSessionCommand,
	removeQueuedCommand,
	runtimePending,
	sameSession,
	selectModelCommand,
	setPermissionsCommand,
	setCodeModeCommand,
	setPlanCommand,
	stopCommand,
	submitCommand,
	taskNeedsAttention,
	uiReadCommand,
	uiSaveCommand,
	type WorkbenchState,
} from "./state";
import { sessionBadge, skillOptions, tasksForSession } from "./navigation";
import { escapeHtml as esc, renderMarkdown } from "./markdown";
import { ModelPicker, modelSelectionKey, shortModelName, thinkingLabel } from "./model-picker";
import {
	folderName,
	renderWorkspaceGroups,
	renderWorkspaceSwitcher,
	type WorkspaceSessionGroup,
} from "./workspace-switcher";
import { renderWorkspaceFiles, type WorkspaceFilesView } from "./workspace-files";
import { parseWorkbenchSlash, slashSuggestions, WORKBENCH_COMMANDS, type WorkbenchCommand } from "./slash-commands";
import { renderTranscript } from "./transcript-tools";

type PanelId = "project" | "memory" | "sidechat" | "trace" | "runtime" | "jobs" | "workspaces" | "files";

interface TaskReadingPosition {
	filter: string | undefined;
	scrollTop: number;
	buttonId: string;
}

type TaskForm =
	| {
			type: "create" | "update";
			taskId?: string;
			title: string;
			description: string;
			nextStep: string;
			acceptance: string;
	  }
	| { type: "accept"; taskId: string; summary: string }
	| { type: "waiting"; taskId: string; kind: NonNullable<ProjectTaskWire["waiting"]>["kind"]; reason: string };

type SideChatItem = { role: "user" | "assistant"; text: string } | { role: "work"; work: SideChatWorkWire };

interface SideChatView {
	draft: string;
	items: SideChatItem[];
	error?: string;
	soul?: ChatSoul;
	soulWrite?: { pending: boolean };
	soulError?: string;
}

interface SideChatPoll {
	key: string;
	scope: RuntimeScope;
	channelId: string;
	view: SideChatView;
	timer?: Timer;
	reading?: boolean;
}

const root = document.getElementById("app");
if (!root) throw new Error("缺少 #app 容器");
const controllerId = crypto.randomUUID();
const appRoot: HTMLElement = root;
const permissionNotice = document.getElementById("permission-notice")!;
let permissionNoticeTimer: number | undefined;

let state: WorkbenchState = initialState();
let socket: WebSocket | undefined;
let draft = "";
let showArchivedSessions = false;
let sessionMenu: SessionKey | undefined;
let sessionForm: { kind: "rename"; title: string } | { kind: "delete" } | undefined;
let sessionOrganizationPending = false;
let slashHelpOpen = false;
let slashHidden = false;
let slashIndex = 0;
let submitPending: { commandId: string; text: string; key: DraftKeyWire | undefined } | undefined;
let modelChangePending = false;
let workspaceDirectoryView: WorkspaceBrowseWire | undefined;
let workspacePathInput = "";
let workspaceLoading = false;
let workspaceFeedback: string | undefined;
const openWorkspaceGroups = new Set<string>();
const workspaceSessionGroups = new Map<string, WorkspaceSessionGroup>();
let settings: WorkbenchSettingsWire | undefined;
let settingsDraft: WorkbenchSettingsValues | undefined;
let settingsBusy = false;
let settingsFeedback: { text: string; error?: boolean } | undefined;
let filesView: WorkspaceFilesView = {};
let fileRequest = 0;
let unconfirmedSession: SessionKey | undefined;
let readerCommand: string | undefined;
let reconnectAttempts = 0;
let commandSeq = 0;
let control: boolean | undefined;
let activePanel: PanelId | undefined;
let sidebarOpen = false;
let panelOpener: string | undefined;
let previewOpener: string | undefined;
let sideChannelId = "main";
const sideChats = new Map<string, SideChatView>();
let sideRequest: { scope: RuntimeScope; channelId: string; view: SideChatView; stopping: boolean } | undefined;
let sidePoll: SideChatPoll | undefined;
let mainSelection: readonly [number, number] | undefined;
const answerDrafts = new Map<string, string>();
let jobLog: { id: string; text?: string; truncated?: boolean; loading: boolean; error?: string } | undefined;
const stoppingJobs = new Set<string>();
let hasNewMessages = false;
let replyClock: Timer | undefined;
let traceList: TraceSummaryWire[] = [];
let traceDetail: TraceDetailWire | undefined;
let traceCompareResult: TraceCompareWire | undefined;
let compareSelection: string[] = [];
let draftKey: DraftKeyWire | undefined;
let draftDirty = false;
let draftStatus: "idle" | "saving" | "saved" | "failed" = "idle";
let draftTimer: Timer | undefined;
let draftSave: Promise<boolean> | undefined;
const unsavedDrafts = new Map<string, string>();
let projectReader: string | undefined;
let uiReader: string | undefined;
let workspaceRefreshNeeded = false;
let composing = false;
let renderPending = false;
let previewSession: SessionKey | undefined;
let previewPage: TranscriptPage | undefined;
let previewTitle: string | undefined;
let navigationVersion = 0;
let switchingSession = false;
let taskStartPending = false;
const unlinkedTaskSessions = new Map<string, SessionKey>();
const unclearTaskStarts = new Set<string>();
let selectedTask: string | undefined;
const projectScroll = new Map<string, number>();
const expandedTaskGroups = new Set<string>();
let taskForm: TaskForm | undefined;
let projectSaving = false;
let projectFeedback: { text: string; error?: boolean } | undefined;
let memory: ProjectMemorySnapshot | undefined;
let memoryPending = false;
let memoryFeedback: { text: string; error?: boolean } | undefined;
let memoryDraft = "";
let memoryEditingId: string | undefined;
let memoryView: "project" | "personal" = "project";
let personalMemory: PersonalMemoryView | undefined;
let personalRequestId: string | undefined;
let personalFeedback: { text: string; error?: boolean } | undefined;
let personalConsentId: string | undefined;
const personalDrafts: Partial<Record<PersonalMemoryKind, { text: string; revision: string }>> = {};
let searchQuery = "";
let searchOpen = false;
let searchSession: SessionKey | undefined;
let searchResult: SessionSearchPage | undefined;
let searchError: string | undefined;
let searchLoading = false;
let searchVersion = 0;
let searchTimer: Timer | undefined;
let searchRequest: { id: string; more: boolean } | undefined;
let skillIndex = 0;
let skillCursor = 0;
let skillHidden = false;
let skillExpanded = false;
let previewCommand:
	| {
			id: string;
			direction?: "older" | "newer";
			title?: string;
			returnToTask?: TaskReadingPosition;
	  }
	| undefined;
let taskReadingPosition: TaskReadingPosition | undefined;
let fragmentSelection: { sourceId: string; taskId: string } | undefined;
let fragmentBusy = false;
let fragmentFeedback: { text: string; error?: boolean } | undefined;
const pendingResults = new Map<string, (result: CommandResult | undefined) => void>();
const WORKBENCH_TITLE = "z9t · 本地工作台";
const modelPicker = new ModelPicker(model => void chooseModel(model));

function nextCommandId(): string {
	return `web-${++commandSeq}`;
}

function context(): { controllerId: string; commandId: string } {
	return { controllerId, commandId: nextCommandId() };
}

function fatal(message: string): void {
	appRoot.innerHTML = `<div class="fatal"><h1>无法打开工作台</h1><p>${esc(message)}</p><p class="hint">确认 <code>bun run z9t --gui</code> 正在运行，并刷新此页面。</p></div>`;
}

let replay: { through: number; timer: ReturnType<typeof setTimeout> } | undefined;

function finishReplay(): void {
	if (!replay) return;
	clearTimeout(replay.timer);
	replay = undefined;
}

function requestReplay(seq: number): void {
	const current = socket;
	if (!current || current.readyState !== WebSocket.OPEN) return;
	if (replay) {
		replay.through = Math.max(replay.through, seq);
		return;
	}
	replay = { through: seq, timer: setTimeout(() => current.close(4000, "事件恢复超时"), 5_000) };
	try {
		current.send(JSON.stringify({ type: "resume", epoch: state.epoch ?? "", cursor: state.cursor }));
	} catch {
		current.close(4000, "事件恢复失败");
	}
	render();
}

async function connect(): Promise<void> {
	state = { ...state, status: "connecting" };
	render();
	let token: string;
	try {
		const response = await fetch("/api/session", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ mode: "local" }),
		});
		if (!response.ok) throw new Error(`无法建立本地连接（HTTP ${response.status}）`);
		({ token } = (await response.json()) as { token: string });
	} catch (error) {
		if (!reconnectAttempts) {
			fatal(error instanceof Error ? error.message : String(error));
			return;
		}
		state = { ...state, status: "closed" };
		render();
		scheduleReconnect();
		return;
	}
	const resume = state.epoch ? `?epoch=${encodeURIComponent(state.epoch)}&cursor=${state.cursor}` : "";
	const current = new WebSocket(`ws://${location.host}/ws${resume}`, ["gui.v1", token]);
	socket = current;
	current.onopen = () => {
		reconnectAttempts = 0;
	};
	current.onmessage = message => {
		if (socket === current) receive(message.data);
	};
	current.onerror = () => {
		// onclose handles reconnect; an error before that has no extra state.
	};
	current.onclose = () => {
		if (socket !== current) return;
		finishReplay();
		clearPermissionNotice();
		control = undefined;
		delete appRoot.dataset.readonly;
		for (const resolve of pendingResults.values()) resolve(undefined);
		pendingResults.clear();
		state = { ...state, status: "closed" };
		const lostSubmitReceipt = submitPending !== undefined;
		if (submitPending?.key) unconfirmedSession = submitPending.key;
		submitPending = undefined;
		previewCommand = undefined;
		searchRequest = undefined;
		if (searchLoading) searchError = "连接已断开，请重新搜索";
		searchLoading = false;
		if (lostSubmitReceipt)
			pushNotice("warning", "发送结果未确认，草稿已保留。请先查看会话历史，再决定是否重新发送。");
		else render();
		scheduleReconnect();
	};
}

function scheduleReconnect(): void {
	reconnectAttempts++;
	const delay = Math.min(5_000, 400 * 2 ** Math.min(reconnectAttempts, 5));
	setTimeout(() => void connect(), delay);
}

function receive(raw: unknown): void {
	let frame: Record<string, unknown>;
	try {
		frame = JSON.parse(typeof raw === "string" ? raw : String(raw)) as Record<string, unknown>;
	} catch {
		return;
	}
	if (frame.type === "event") {
		const event = frame.event as Parameters<typeof applyEvent>[1];
		if (event.type !== "snapshot" && (event.serverEpoch !== state.epoch || event.seq > state.cursor + 1)) {
			requestReplay(event.seq);
			return;
		}
		const eventType = event.type;
		const next = applyEvent(state, event);
		const changed = next !== state;
		const becameIdle = state.runtime?.status !== "idle" && next.runtime?.status === "idle";
		const modelChanged = modelSelectionKey(next.runtime?.model) !== modelSelectionKey(state.runtime?.model);
		const memoryContextChanged =
			next.runtime?.scope.generation !== state.runtime?.scope.generation ||
			next.projectId !== state.projectId ||
			next.runtime?.scope.presetId !== state.runtime?.scope.presetId ||
			next.epoch !== state.epoch;
		const recovered = !!replay && changed && (event.type === "snapshot" || next.cursor >= replay.through);
		if (recovered) finishReplay();
		const transcriptChanged = next.transcript !== state.transcript;
		if (next.runtime?.scope.generation !== state.runtime?.scope.generation || next.epoch !== state.epoch) {
			clearPermissionNotice();
			if (searchSession && !sameSession(searchSession, next.session)) closeSearch();
			jobLog = undefined;
			stoppingJobs.clear();
			hasNewMessages = false;
			if (activePanel === "jobs") activePanel = undefined;
		}
		if (next.projectId !== state.projectId) {
			if (state.projectId) {
				closePreview();
				closeSearch();
				activePanel = undefined;
				sidebarOpen = false;
				selectedTask = undefined;
				sessionMenu = undefined;
				sessionForm = undefined;
				traceList = [];
				traceDetail = undefined;
				traceCompareResult = undefined;
				compareSelection = [];
				projectReader = undefined;
				uiReader = undefined;
				filesView = {};
				fileRequest++;
				openWorkspaceGroups.clear();
				workspaceSessionGroups.clear();
			}
			memory = undefined;
			memoryPending = false;
			memoryFeedback = undefined;
			memoryDraft = "";
			memoryEditingId = undefined;
		}
		if (memoryContextChanged) {
			personalMemory = undefined;
			personalRequestId = undefined;
			personalFeedback = undefined;
			personalConsentId = undefined;
			if (next.runtime?.scope.presetId !== state.runtime?.scope.presetId && personalDrafts.soul)
				delete personalDrafts.soul;
		}
		state = next;
		if (!changed) return;
		if (recovered && draftDirty && canSend()) scheduleDraftSave();
		if (event.type === "interaction.settled") answerDrafts.delete(event.payload.requestId);
		if (event.type === "snapshot") {
			const pendingIds = new Set(state.pending.map(item => item.requestId));
			for (const id of answerDrafts.keys()) if (!pendingIds.has(id)) answerDrafts.delete(id);
		}
		if (eventType === "snapshot") {
			workspaceRefreshNeeded = true;
			if (canSend()) hydrateSnapshot();
			if (activePanel === "memory" && canSend()) refreshMemoryPanel();
			syncDraftFromServer();
		}
		if (eventType === "runtime") {
			syncDraftFromServer();
			if (activePanel === "memory" && canSend()) {
				if (memoryView === "personal" && (memoryContextChanged || modelChanged)) void requestPersonalMemory();
				else if (becameIdle) void requestMemory();
			}
		}
		if (eventType === "ui" && !draftDirty) syncDraftFromServer();
		if (!recovered && (event.type === "transcript.delta" || event.type === "transcript.append")) {
			if (!transcriptChanged) return;
			if (renderLiveEntries(event.payload.entries)) return;
		}
		render();
		return;
	}
	if (frame.type === "hello") {
		state = { ...state, status: "open" };
		control = frame.control !== false;
		if (!control) {
			previewCommand = undefined;
			appRoot.dataset.readonly = "1";
		} else {
			delete appRoot.dataset.readonly;
			if (workspaceRefreshNeeded) hydrateSnapshot();
			if (activePanel === "memory" && state.projectId) refreshMemoryPanel();
			if (activePanel === "runtime" && !settings) void readOrSaveSettings();
			if (draftDirty) scheduleDraftSave();
		}
		render();
		return;
	}
	if (frame.type === "result") {
		handleResult(frame.result as CommandResult);
		return;
	}
	if (frame.type === "error") {
		if (frame.code === "read_only") {
			control = false;
			previewCommand = undefined;
			appRoot.dataset.readonly = "1";
			render();
		}
		if (typeof frame.commandId === "string") {
			handleResult({
				commandId: frame.commandId,
				ok: false,
				code: String(frame.code ?? "error"),
				message: String(frame.message ?? "未知错误"),
			});
			return;
		}
		pushNotice("error", String(frame.message ?? "未知错误"));
	}
}

function pushNotice(level: "info" | "warning" | "error" | "success", message: string): void {
	state =
		state === undefined
			? state
			: { ...state, notices: [...state.notices, { level, message, at: Date.now() }].slice(-50) };
	render();
}

function canSend(): boolean {
	return !replay && state.status === "open" && control === true && socket?.readyState === WebSocket.OPEN;
}

function send(command: unknown): boolean {
	if (replay) {
		pushNotice("warning", "正在恢复消息，请稍后再操作。");
		return false;
	}
	if (!socket || socket.readyState !== WebSocket.OPEN) {
		pushNotice("error", "连接尚未就绪，命令未发送。");
		return false;
	}
	try {
		socket.send(JSON.stringify({ type: "command", command }));
		return true;
	} catch {
		pushNotice("error", "连接已断开，命令未发送。");
		return false;
	}
}

function clearPermissionNotice(): void {
	window.clearTimeout(permissionNoticeTimer);
	permissionNoticeTimer = undefined;
	permissionNotice.textContent = "";
}

function handleResult(result: CommandResult): void {
	pendingResults.get(result.commandId)?.(result);
	pendingResults.delete(result.commandId);
	const approvalModeNotice = result.data?.approvalModeNotice;
	if (result.ok && typeof approvalModeNotice === "string") {
		window.clearTimeout(permissionNoticeTimer);
		permissionNotice.textContent = approvalModeNotice;
		permissionNoticeTimer = window.setTimeout(clearPermissionNotice, 6_000);
	}
	if (result.commandId.startsWith("memory-") || result.commandId.startsWith("personal-")) return;
	if (/^(?:workspaces|settings|files|fork)-/.test(result.commandId)) return;
	if (projectReader && result.commandId === projectReader) {
		projectReader = undefined;
		if (result.ok) {
			const project = (result.data as { project?: WorkbenchState["project"] } | undefined)?.project;
			if (project && project.revision >= (state.project?.revision ?? 0))
				state = { ...state, project, projectError: undefined };
		} else {
			state = {
				...state,
				projectError: { code: result.code ?? "error", message: result.message ?? "读取项目失败" },
			};
		}
		render();
		return;
	}
	if (result.commandId.startsWith("project-apply-")) return;
	if (uiReader && result.commandId === uiReader) {
		uiReader = undefined;
		if (result.ok) {
			const ui = (result.data as { ui?: WorkbenchState["ui"] } | undefined)?.ui;
			if (ui && ui.revision >= (state.ui?.revision ?? 0)) {
				state = { ...state, ui };
				syncDraftFromServer();
			}
		}
		render();
		return;
	}
	if (searchRequest && result.commandId === searchRequest.id) {
		const { more } = searchRequest;
		searchRequest = undefined;
		searchLoading = false;
		const page = result.ok ? (result.data as { search?: SessionSearchPage } | undefined)?.search : undefined;
		if (page) searchResult = { ...page, hits: more ? [...(searchResult?.hits ?? []), ...page.hits] : page.hits };
		else searchError = result.message ?? "搜索失败，请重试";
		render();
		return;
	}
	if (readerCommand && result.commandId === readerCommand) {
		readerCommand = undefined;
		if (result.ok) {
			const page = (result.data as { page?: TranscriptPage } | undefined)?.page;
			if (page && sameSession(state.session, page.session) && !state.transcript.length)
				state = { ...state, transcript: page.entries };
		} else {
			pushNotice("error", result.message ?? "读取历史失败");
		}
		render();
		return;
	}
	if (previewCommand && result.commandId === previewCommand.id) {
		const { direction, returnToTask, title } = previewCommand;
		previewCommand = undefined;
		const page = result.ok ? (result.data as { page?: TranscriptPage } | undefined)?.page : undefined;
		if (page) {
			const current = previewPage;
			const oldTop = appRoot.querySelector(".preview-transcript")?.scrollTop ?? 0;
			const anchor = appRoot.querySelector(".preview-transcript")?.scrollHeight ?? 0;
			if (direction && current && sameSession(page.session, current.session)) {
				previewPage =
					direction === "older"
						? { ...current, cursor: page.cursor, entries: [...page.entries, ...current.entries] }
						: { ...current, newerCursor: page.newerCursor, entries: [...current.entries, ...page.entries] };
			} else {
				previewSession = page.session;
				previewPage = page;
				previewTitle = title;
				fragmentSelection = undefined;
				fragmentFeedback = undefined;
				taskReadingPosition = returnToTask;
				if (returnToTask) activePanel = undefined;
				closeSearch();
			}
			render();
			const scroller = appRoot.querySelector(".preview-transcript");
			if (direction === "older" && scroller) scroller.scrollTop = oldTop + scroller.scrollHeight - anchor;
			if (page.focus)
				appRoot
					.querySelector(".preview-transcript mark, .preview-transcript .entry-focused")
					?.scrollIntoView({ block: "center" });
			if (!direction) appRoot.querySelector<HTMLButtonElement>("#close-preview")?.focus({ preventScroll: true });
		} else {
			if (returnToTask) fragmentFeedback = { text: result.message ?? "找不到片段原文", error: true };
			else if (searchOpen) searchError = result.message ?? "读取会话预览失败";
			else pushNotice("error", result.message ?? "读取会话预览失败");
			render();
		}
		return;
	}
	// A superseded read must not reopen a preview or replace current errors.
	if (result.commandId.startsWith("navigation-")) return;
	if (result.commandId.startsWith("sidechat-")) return;
	if (submitPending && result.commandId === submitPending.commandId) {
		const { text, key } = submitPending;
		submitPending = undefined;
		if (!sameSession(key, draftKey)) {
			render();
			return;
		}
		if (result.ok) {
			// Only clear the box when the user has not typed something newer while
			// the turn was being admitted.
			if (draft === text) {
				draft = "";
				draftDirty = true;
				void flushDraft();
			}
			unconfirmedSession = undefined;
		} else {
			if (result.code === "unconfirmed") {
				unconfirmedSession = key;
				pushNotice("warning", "发送结果未确认，草稿已保留。请先查看会话历史，再决定是否重新发送。");
			} else pushNotice("error", result.message ?? "消息未被接纳，草稿已保留");
			return;
		}
		render();
		return;
	}
	if (!result.ok) {
		if (result.code === "conflict" || result.code === "corrupt") refreshWorkspace();
		else if (result.code === "invalid") pushNotice("error", result.message ?? "操作被拒绝");
		else pushNotice("error", result.message ?? "命令失败");
	}
}

function hydrateSnapshot(): void {
	workspaceRefreshNeeded = false;
	hydrateTranscript();
	hydrateWorkspace();
}

function hydrateWorkspace(): void {
	if (!state.project) reloadProject();
	const uiCommand = state.ui ? undefined : uiReadCommand(state, context());
	if (uiCommand) {
		uiReader = uiCommand.commandId;
		send(uiCommand);
	}
}

function reloadProject(): void {
	if (projectReader) return;
	const command = projectReadCommand(state, context());
	if (!command) return;
	projectReader = command.commandId;
	void awaitCommand(command).then(result => {
		if (!result && projectReader === command.commandId)
			handleResult({ commandId: command.commandId, ok: false, message: "未收到项目记录，请重新读取" });
	});
}

function refreshWorkspace(): void {
	state = { ...state, project: undefined, ui: undefined };
	const projectCommand = projectReadCommand(state, context());
	if (projectCommand) {
		projectReader = projectCommand.commandId;
		send(projectCommand);
	}
	const uiCommand = uiReadCommand(state, context());
	if (uiCommand) {
		uiReader = uiCommand.commandId;
		send(uiCommand);
	}
}

function syncDraftFromServer(): void {
	const session = state.session;
	if (!session) return;
	const key = mainDraftKey(session);
	const changedKey = draftKey?.presetId !== key.presetId || draftKey?.sessionId !== key.sessionId;
	if (changedKey) {
		mainSelection = undefined;
		const unsaved = localDraft(key);
		draftKey = key;
		draftDirty = unsaved !== undefined;
		draftStatus = draftDirty ? "failed" : "idle";
		draft = unsaved ?? draftFor(state, key) ?? "";
		skillHidden = true;
		return;
	}
	if (!draftDirty) {
		const stored = draftFor(state, key);
		draft = stored ?? "";
	}
}

function draftStorageKey(key: DraftKeyWire): string {
	// Existing tabs may have unsent drafts under the pre-rename prefix.
	return `my-agent-draft:${JSON.stringify([state.projectId, key.presetId, key.sessionId, key.channelId])}`;
}

function localDraft(key: DraftKeyWire): string | undefined {
	const storageKey = draftStorageKey(key);
	try {
		return unsavedDrafts.get(storageKey) ?? sessionStorage.getItem(storageKey) ?? undefined;
	} catch {
		return unsavedDrafts.get(storageKey);
	}
}

function cacheDraft(key: DraftKeyWire, text?: string): void {
	const storageKey = draftStorageKey(key);
	if (text === undefined) unsavedDrafts.delete(storageKey);
	else unsavedDrafts.set(storageKey, text);
	try {
		if (text === undefined) sessionStorage.removeItem(storageKey);
		else sessionStorage.setItem(storageKey, text);
	} catch {
		// The current page still retains the draft if browser storage is blocked or full.
	}
}

function scheduleDraftSave(): void {
	if (draftDirty && draftKey) cacheDraft(draftKey, draft);
	draftStatus = "idle";
	if (draftTimer) clearTimeout(draftTimer);
	draftTimer = setTimeout(() => void flushDraft(), 500);
}

async function flushDraft(): Promise<boolean> {
	if (draftTimer) clearTimeout(draftTimer);
	draftTimer = undefined;
	while (draftSave) if (!(await draftSave)) return false;
	if (!draftDirty) return true;
	const key = draftKey;
	const text = draft;
	if (key) cacheDraft(key, text);
	const command =
		key && canSend() ? uiSaveCommand(state, { drafts: [{ key, text: text || null }] }, context()) : undefined;
	if (!command) {
		draftStatus = "failed";
		render();
		return false;
	}
	draftStatus = "saving";
	render();
	draftSave = awaitCommand(command, 4_000).then(reply => {
		draftSave = undefined;
		if (draftKey !== key) return false;
		if (reply?.ok) {
			const ui = reply.data?.ui as WorkbenchState["ui"];
			if (ui && ui.revision >= (state.ui?.revision ?? 0)) state = { ...state, ui };
			if (draft === text) {
				draftDirty = false;
				if (key) cacheDraft(key);
			}
		}
		draftStatus = reply?.ok ? (draftDirty ? "idle" : "saved") : "failed";
		if (reply?.code === "conflict") {
			state = { ...state, ui: undefined };
			hydrateWorkspace();
		}
		render();
		return reply?.ok === true;
	});
	return (await draftSave) && !draftDirty;
}

function hydrateTranscript(): void {
	const session = state.session;
	if (!session || state.transcript.length) return;
	const command = readSessionCommand(state, session, context());
	if (!command) return;
	readerCommand = command.commandId;
	send(command);
}

function submit(): void {
	const text = draft;
	const slash = parseWorkbenchSlash(text);
	if (slash) {
		runWorkbenchCommand(slash.name || "help", slash.args, true);
		return;
	}
	if (submitPending || switchingSession || modelChangePending || state.runtime?.chatWorkRunning || !canSend()) return;
	const command = submitCommand(state, text, context());
	if (!command) {
		if (!text.trim()) pushNotice("warning", "草稿为空。");
		return;
	}
	if (send(command)) {
		submitPending = { commandId: command.commandId, text, key: draftKey };
		render();
	}
}

function answer(requestId: string, answer: GuiInteractionAnswer): void {
	const scope = state.runtime?.scope;
	if (!scope) {
		pushNotice("error", "当前没有可答复的运行时；请刷新或重新打开工作台。");
		return;
	}
	if (canSend()) socket?.send(JSON.stringify(answerFor(scope, requestId, answer)));
}

interface ToolReadingPosition {
	open: Set<string | undefined>;
	focusedSummary?: string | null;
}

function toolReadingPosition(transcript: HTMLElement): ToolReadingPosition {
	const focused = document.activeElement;
	return {
		open: new Set(
			[...transcript.querySelectorAll<HTMLElement>("[data-tool-disclosure][open]")].map(
				details => details.dataset.toolDisclosure,
			),
		),
		focusedSummary:
			transcript.contains(focused) && focused?.matches("summary")
				? focused.parentElement?.getAttribute("data-tool-disclosure")
				: undefined,
	};
}

function restoreToolReadingPosition(transcript: HTMLElement, position: ToolReadingPosition): void {
	for (const details of transcript.querySelectorAll<HTMLElement>("[data-tool-disclosure]")) {
		const key = details.dataset.toolDisclosure;
		if (position.open.has(key)) details.setAttribute("open", "");
		if (key && position.focusedSummary === key)
			details.querySelector<HTMLElement>("summary")?.focus({ preventScroll: true });
	}
}

function liveTranscriptContent(): string {
	return (
		renderTranscript(state.transcript, renderEntry, {
			jobs: state.runtime?.jobs,
			canOpenLogs: canSend(),
			showTrailingChanges: !isRunning(state),
			fileActions: canSend(),
			workspacePath: state.cwd,
		}) || '<p class="empty">发送第一条消息开始。</p>'
	);
}

function renderLiveEntries(updates: TranscriptEntry[]): boolean {
	const transcript = appRoot.querySelector<HTMLElement>(".chat > .transcript");
	if (!transcript || renderPending) return false;
	if (!updates.length) return true;
	const follow = atTranscriptEnd(transcript);
	if (
		updates.some(entry => entry.role === "tool" || entry.role === "user") ||
		transcript.lastElementChild?.matches(".turn-changes")
	) {
		const position = toolReadingPosition(transcript);
		const top = transcript.scrollTop;
		const active = document.activeElement;
		const focused = transcript.contains(active) ? active?.getAttribute("data-entry-id") : undefined;
		const id = transcript.contains(active) ? active?.id : undefined;
		transcript.innerHTML = liveTranscriptContent();
		restoreToolReadingPosition(transcript, position);
		if (id) document.getElementById(id)?.focus({ preventScroll: true });
		else if (focused)
			transcript
				.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(focused)}"]`)
				?.focus({ preventScroll: true });
		if (!follow) transcript.scrollTop = top;
	} else {
		const changedIds = new Set(updates.map(entry => entry.id));
		transcript.querySelector(":scope > .empty")?.remove();
		for (const entry of state.transcript) {
			if (!changedIds.has(entry.id)) continue;
			const selector = `[data-entry-id="${CSS.escape(entry.id)}"]`;
			const current = transcript.querySelector(selector);
			if (current) {
				const focused = current === document.activeElement;
				current.outerHTML = renderEntry(entry);
				if (focused) transcript.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
			} else transcript.insertAdjacentHTML("beforeend", renderEntry(entry));
		}
	}
	if (follow) transcript.scrollTop = transcript.scrollHeight;
	updateNewMessages(!follow);
	updateReplyStatus();
	return true;
}

function atTranscriptEnd(transcript: HTMLElement): boolean {
	return transcript.scrollTop + transcript.clientHeight >= transcript.scrollHeight - 24;
}

function updateNewMessages(visible: boolean): void {
	hasNewMessages = visible;
	const button = appRoot.querySelector<HTMLButtonElement>("#latest-message");
	if (button) button.hidden = !visible;
}

interface ReplyStatus {
	label: string;
	since?: number;
	note?: string;
	jump?: { label: string; requestId: string } | { label: string; entryId: string };
}

function replyStatus(): ReplyStatus | undefined {
	const runtime = state.runtime;
	const pending = runtimePending(state);
	const request = pending.find(item => item.kind !== "question") ?? pending[0];
	const activity = runtime?.activity;
	if (state.status !== "open" || replay)
		return runtime && (runtime.status !== "idle" || request || runtime.jobs.some(job => job.status === "running"))
			? { label: "正在确认运行状态" }
			: undefined;
	if (request)
		return {
			label: request.kind === "question" ? "等待你回答" : "等待你批准",
			since: request.createdAt,
			jump: { label: request.kind === "question" ? "查看问题" : "查看审批", requestId: request.requestId },
		};
	if (runtime?.status === "stopping") return { label: "正在停止" };
	if (activity?.kind === "retry") return { label: "正在重试模型请求", since: activity.since };
	if (!isRunning(state)) return;
	if (activity?.kind === "tool") {
		const entry = state.transcript.findLast(item => item.tool?.callId === activity.toolCallId);
		return {
			label: activity.toolName === "bash" ? "正在处理命令" : `正在执行工具 · ${activity.toolName}`,
			since: activity.since,
			...(entry ? { jump: { label: "查看工具调用", entryId: entry.id } } : {}),
		};
	}
	if (activity?.kind === "thinking") return { label: "模型正在思考", since: activity.since };
	const streaming = state.transcript.findLast(entry => entry.streaming);
	if (activity?.kind === "reply" || (!activity && streaming))
		return {
			label: "正在输出正文",
			since: activity?.since,
			...(streaming ? { jump: { label: "查看当前回复", entryId: streaming.id } } : {}),
		};
	const lastTool = activity?.kind === "model" || activity?.kind === "preparing" ? activity.lastTool : undefined;
	return {
		label: activity?.kind === "model" ? "等待模型响应" : "正在准备下一步",
		since: activity?.since,
		...(lastTool
			? {
					note: `上一步 · ${lastTool.name === "bash" ? "命令" : lastTool.name}${lastTool.failed ? "失败" : "已结束"}`,
				}
			: {}),
	};
}

function updateReplyStatus(): void {
	const bar = appRoot.querySelector<HTMLElement>("#run-status");
	if (!bar) return;
	const progress = replyStatus();
	const jobs = state.status === "open" && !replay ? runningJobs() : [];
	const label = bar.querySelector("#reply-status");
	if (label && label.textContent !== (progress?.label ?? "")) label.textContent = progress?.label ?? "";
	const note = bar.querySelector<HTMLElement>("#reply-note");
	if (note) {
		note.hidden = !progress?.note;
		if (note.textContent !== (progress?.note ?? "")) note.textContent = progress?.note ?? "";
	}
	const jump = bar.querySelector<HTMLButtonElement>("#reply-jump");
	if (jump) {
		jump.hidden = !progress?.jump;
		if (jump.textContent !== (progress?.jump?.label ?? "")) jump.textContent = progress?.jump?.label ?? "";
	}
	const commands = bar.querySelector<HTMLButtonElement>("#running-jobs");
	if (commands) {
		commands.hidden = !jobs.length;
		commands.disabled = !canSend();
		const text = jobs.length ? `${jobs.length} 条命令运行中 · ${jobs.length > 1 ? "查看最新日志" : "查看日志"}` : "";
		if (commands.textContent !== text) commands.textContent = text;
	}
	bar.hidden = !progress && !jobs.length;
	const job = progress ? undefined : jobs.at(-1);
	updateReplyClock(
		progress?.since ?? (job?.startedAt || undefined),
		job ? (jobs.length > 1 ? "最新命令已运行" : "命令已运行") : "本阶段",
	);
}

function runningJobs(): JobSummary[] {
	return state.runtime?.jobs.filter(job => job.status === "running") ?? [];
}

function updateReplyClock(since: number | undefined, labelPrefix: string): void {
	const label = appRoot.querySelector<HTMLElement>("#reply-elapsed");
	if (!label) return;
	label.hidden = since === undefined;
	if (since === undefined) {
		if (replyClock) clearTimeout(replyClock);
		replyClock = undefined;
		return;
	}
	const seconds = Math.max(0, Math.floor((Date.now() - since) / 1000));
	const minutes = Math.floor(seconds / 60);
	const text = `${labelPrefix} ${minutes ? `${minutes} 分 ` : ""}${seconds % 60} 秒`;
	if (label.textContent !== text) label.textContent = text;
	replyClock ??= setTimeout(() => {
		replyClock = undefined;
		updateReplyStatus();
	}, 1000);
}

function jumpToReplyActivity(): void {
	const jump = replyStatus()?.jump;
	if (!jump) return;
	const target =
		"requestId" in jump
			? document.getElementById(`interaction-${jump.requestId}`)
			: appRoot.querySelector<HTMLElement>(`.chat > .transcript [data-entry-id="${CSS.escape(jump.entryId)}"]`);
	if (!target) return;
	target.closest(".tool-row")?.querySelector("details")?.setAttribute("open", "");
	target.focus({ preventScroll: true });
	target.scrollIntoView?.({ block: "nearest" });
}

function render(): void {
	// Rebuilding the shell while an IME composition is open would discard the
	// candidate window; batch those updates until composition ends.
	if (composing) {
		renderPending = true;
		return;
	}
	const transcriptBefore = appRoot.querySelector<HTMLElement>(".transcript");
	const wasAtBottom = transcriptBefore ? atTranscriptEnd(transcriptBefore) : true;
	const scrollTop = transcriptBefore?.scrollTop ?? 0;
	const focused = document.activeElement;
	const focusedId = appRoot.contains(focused) ? focused?.id : undefined;
	const focusedEntry = transcriptBefore?.contains(focused) ? focused?.getAttribute("data-entry-id") : undefined;
	const selection =
		focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement
			? ([focused.selectionStart, focused.selectionEnd] as const)
			: undefined;
	const previewTop = appRoot.querySelector(".preview-transcript")?.scrollTop;
	const toolPositions = new Map(
		[...appRoot.querySelectorAll<HTMLElement>(".transcript[data-scope]")].map(
			transcript => [transcript.dataset.scope, toolReadingPosition(transcript)] as const,
		),
	);
	const expandedApprovals = [...appRoot.querySelectorAll(".approval-details[open]")].map(details => details.id);
	const approvalScroll = [...appRoot.querySelectorAll<HTMLElement>(".approval-diff, #interactions")]
		.filter(element => element.scrollTop > 0)
		.map(element => [element.id, element.scrollTop] as const);
	const previousPanel = appRoot.querySelector<HTMLElement>(".project-panel");
	if (previousPanel?.dataset.panelView === "project")
		projectScroll.set(previousPanel.dataset.taskFilter ?? "", previousPanel.scrollTop);
	const panelTop =
		activePanel === "project"
			? projectScroll.get(selectedTask ?? "")
			: previousPanel?.dataset.panelView === activePanel
				? previousPanel?.scrollTop
				: undefined;
	const previousSideMessages = appRoot.querySelector<HTMLElement>(".side-messages");
	const sideMessagesTop = previousSideMessages?.scrollTop ?? 0;
	const followSideMessages = !previousSideMessages || atTranscriptEnd(previousSideMessages);
	const searchTop = appRoot.querySelector(".session-search-panel")?.scrollTop;
	const skillTop = appRoot.querySelector("#skill-list")?.scrollTop;
	const jobsTop = appRoot.querySelector(".sidebar")?.scrollTop;
	appRoot.innerHTML = shell();
	for (const transcript of appRoot.querySelectorAll<HTMLElement>(".transcript[data-scope]")) {
		const position = toolPositions.get(transcript.dataset.scope);
		if (position) restoreToolReadingPosition(transcript, position);
	}
	for (const id of expandedApprovals) document.getElementById(id)?.setAttribute("open", "");
	for (const [id, top] of approvalScroll) {
		const element = document.getElementById(id);
		if (element) element.scrollTop = top;
	}
	bind();
	updateReplyStatus();
	const transcriptAfter = appRoot.querySelector<HTMLElement>(".transcript");
	if (transcriptAfter) {
		transcriptAfter.scrollTop = wasAtBottom ? transcriptAfter.scrollHeight : scrollTop;
	}
	const projectPanel = appRoot.querySelector(".project-panel");
	if (projectPanel && panelTop !== undefined) projectPanel.scrollTop = panelTop;
	const sideMessages = appRoot.querySelector<HTMLElement>(".side-messages");
	if (sideMessages) {
		const sameView = previousSideMessages?.dataset.scope === sideMessages.dataset.scope;
		sideMessages.scrollTop = followSideMessages || !sameView ? sideMessages.scrollHeight : sideMessagesTop;
	}
	const preview = appRoot.querySelector(".preview-transcript");
	if (preview && previewTop !== undefined) preview.scrollTop = previewTop;
	const searchPanel = appRoot.querySelector(".session-search-panel");
	if (searchPanel && searchTop !== undefined) searchPanel.scrollTop = searchTop;
	const skillList = appRoot.querySelector("#skill-list");
	if (skillList && skillTop !== undefined) skillList.scrollTop = skillTop;
	const sidebar = appRoot.querySelector(".sidebar");
	if (sidebar && jobsTop !== undefined) sidebar.scrollTop = jobsTop;
	const pendingCount = runtimePending(state).length;
	document.title =
		state.status === "open" && pendingCount ? `(${pendingCount} 等待处理) ${WORKBENCH_TITLE}` : WORKBENCH_TITLE;
	const draftElement = appRoot.querySelector<HTMLTextAreaElement>("#draft");
	if (draftElement) draftElement.value = draft;
	if (focusedId) {
		const element = document.getElementById(focusedId);
		element?.focus({ preventScroll: true });
		if (
			selection &&
			typeof selection[0] === "number" &&
			typeof selection[1] === "number" &&
			(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)
		)
			element.setSelectionRange(...selection);
	} else if (focusedEntry && transcriptAfter?.dataset.scope === transcriptBefore?.dataset.scope) {
		transcriptAfter
			?.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(focusedEntry)}"]`)
			?.focus({ preventScroll: true });
	}
	syncDrawerFocus();
	syncSideWorkPoll();
	if (modelPicker.visible && !canChangeModel()) modelPicker.close();
}

const narrowLayout = typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 48rem)") : undefined;

function activeDrawer(): HTMLElement | undefined {
	if (!narrowLayout?.matches) return;
	const selector = activePanel
		? ".project-panel"
		: previewSession
			? ".preview-overlay"
			: sidebarOpen
				? ".sidebar"
				: "";
	return selector ? (appRoot.querySelector<HTMLElement>(selector) ?? undefined) : undefined;
}

function syncDrawerFocus(): void {
	const drawer = activeDrawer();
	for (const element of appRoot.querySelectorAll<HTMLElement>(
		".topbar, .chat, .sidebar, .preview-overlay, .project-panel",
	)) {
		element.inert = !!drawer && element !== drawer;
		if (element.matches(".sidebar, .preview-overlay, .project-panel")) {
			if (element === drawer) {
				element.setAttribute("role", "dialog");
				element.setAttribute("aria-modal", "true");
			} else {
				element.removeAttribute("role");
				element.removeAttribute("aria-modal");
			}
		}
	}
	if (drawer && !drawer.contains(document.activeElement))
		drawer.querySelector<HTMLElement>("button:not(:disabled), input:not(:disabled)")?.focus({ preventScroll: true });
}

function closeSidebar(): void {
	sidebarOpen = false;
	sessionMenu = undefined;
	sessionForm = undefined;
	closeSearch();
	render();
	appRoot.querySelector<HTMLElement>("#toggle-sidebar")?.focus({ preventScroll: true });
}

function closePanel(): void {
	cancelTaskFragmentRead();
	if (activePanel === "jobs") jobLog = undefined;
	activePanel = undefined;
	render();
	if (panelOpener) document.getElementById(panelOpener)?.focus({ preventScroll: true });
}

function openWorkbenchPanel(panel: PanelId, opener?: string): void {
	cancelTaskFragmentRead();
	if (opener) panelOpener = opener;
	activePanel = panel;
	if (panel === "jobs") jobLog = undefined;
	if (panel === "trace" && !traceList.length) void loadTraces();
	if (panel === "memory") refreshMemoryPanel();
	if (panel === "runtime" && !settings) void readOrSaveSettings();
	if (panel === "files" && !filesView.listing && !filesView.loading) void fileAction("files.list");
	render();
	appRoot.querySelector<HTMLElement>("#close-panel")?.focus({ preventScroll: true });
}

async function browseWorkspace(path?: string): Promise<void> {
	const projectId = state.projectId;
	if (!projectId || !canSend() || workspaceLoading) return;
	workspaceLoading = true;
	workspaceFeedback = undefined;
	render();
	const result = await awaitCommand(
		manualCommand(
			{ type: "workspaces.browse", target: { kind: "workspace", projectId }, ...(path && { path }) },
			"workspaces-",
		),
	);
	workspaceLoading = false;
	if (state.projectId !== projectId) return;
	if (result?.ok) {
		workspaceDirectoryView = result.data?.directory as WorkspaceBrowseWire | undefined;
		if (workspaceDirectoryView) workspacePathInput = workspaceDirectoryView.path;
	} else workspaceFeedback = result?.message ?? "未能读取该目录。";
	render();
}

async function switchWorkspace(path: string, session?: SessionKey): Promise<void> {
	const projectId = state.projectId;
	if (!projectId || !canSend() || switchingSession || workspaceLoading || composing) return;
	if (presetSwitchBlocked()) {
		pushNotice("warning", "会话空闲后可切换工作区。");
		return;
	}
	switchingSession = true;
	workspaceFeedback = undefined;
	render();
	try {
		if (!(await flushDraft())) {
			pushNotice("warning", "草稿尚未保存，仍在原工作区。请保存后重试。");
			return;
		}
		if (state.projectId !== projectId || !canSend()) return;
		const result = await awaitCommand(
			manualCommand(
				{ type: "workspaces.select", target: { kind: "workspace", projectId }, path, ...(session && { session }) },
				"workspaces-",
			),
			260_000,
		);
		if (result?.ok) {
			activePanel = undefined;
			sidebarOpen = false;
			showArchivedSessions = false;
			workspaceDirectoryView = undefined;
		} else if (activePanel === "workspaces")
			workspaceFeedback = result?.message ?? "切换结果未确认，请检查当前工作区。";
		else pushNotice("warning", result?.message ?? "切换结果未确认，请检查当前工作区。");
	} finally {
		switchingSession = false;
		render();
		if (!activePanel) document.getElementById("draft")?.focus({ preventScroll: true });
	}
}

async function toggleWorkspaceGroup(path: string): Promise<void> {
	if (openWorkspaceGroups.delete(path)) {
		render();
		return;
	}
	openWorkspaceGroups.add(path);
	const projectId = state.projectId;
	if (!projectId || !canSend() || workspaceSessionGroups.get(path)?.loading) {
		render();
		return;
	}
	workspaceSessionGroups.set(path, { loading: true });
	render();
	const result = await awaitCommand(
		manualCommand({ type: "workspaces.sessions", target: { kind: "workspace", projectId }, path }, "workspaces-"),
	);
	if (state.projectId !== projectId) return;
	workspaceSessionGroups.set(
		path,
		result?.ok
			? { loading: false, sessions: (result.data?.sessions ?? []) as WorkbenchState["sessions"] }
			: { loading: false, error: result?.message ?? "未能读取会话。" },
	);
	render();
}

async function readOrSaveSettings(values?: WorkbenchSettingsValues): Promise<void> {
	const projectId = state.projectId;
	if (!projectId || !canSend() || settingsBusy || (values && !settings)) return;
	const target = { kind: "workspace", projectId };
	settingsBusy = true;
	settingsFeedback = undefined;
	render();
	const result = await awaitCommand(
		manualCommand(
			values
				? { type: "settings.save", target, revision: settings?.revision, values }
				: { type: "settings.read", target },
			"settings-",
		),
	);
	settingsBusy = false;
	const next = result?.data?.settings as WorkbenchSettingsWire | undefined;
	if (result?.ok && next) {
		settings = next;
		settingsDraft = { approval: next.approval, searchLimit: next.searchLimit };
		if (values) settingsFeedback = { text: "默认值已保存。" };
	} else settingsFeedback = { text: result?.message ?? "未收到设置结果，请重新读取。", error: true };
	render();
}

async function fileAction(type: "files.list" | "files.preview" | "files.open", path?: string): Promise<void> {
	const projectId = state.projectId;
	if (!projectId || !canSend() || switchingSession) return;
	const request = ++fileRequest;
	filesView = { ...filesView, loading: true, error: undefined, opened: false };
	render();
	const result = await awaitCommand(
		manualCommand({ type, target: { kind: "workspace", projectId }, ...(path && { path }) }, "files-"),
	);
	if (request !== fileRequest || projectId !== state.projectId) return;
	filesView = { ...filesView, loading: false };
	if (!result?.ok) filesView.error = result?.message ?? "未收到文件操作结果。";
	else if (type === "files.list") filesView.listing = result.data?.listing as WorkspaceFilesView["listing"];
	else if (type === "files.preview") filesView.preview = result.data?.preview as WorkspaceFilesView["preview"];
	else filesView.opened = true;
	render();
}

async function forkSession(session: SessionKey, sourceId?: string): Promise<void> {
	const projectId = state.projectId;
	if (!projectId || !canSend() || switchingSession || presetSwitchBlocked()) return;
	switchingSession = true;
	render();
	try {
		if (!(await flushDraft())) {
			pushNotice("warning", "草稿尚未保存，请保存后重新创建分支。");
			return;
		}
		if (state.projectId !== projectId || !canSend()) return;
		const result = await awaitCommand(
			manualCommand(
				{ type: "sessions.fork", target: { kind: "workspace", projectId }, session, ...(sourceId && { sourceId }) },
				"fork-",
			),
			120_000,
		);
		if (result?.ok) {
			closePreview();
			closeSearch();
			sessionMenu = undefined;
			sessionForm = undefined;
			showArchivedSessions = false;
			sidebarOpen = false;
			pushNotice("success", "已打开分支会话。");
		} else pushNotice("warning", result?.message ?? "分支创建结果未确认，请检查会话列表。");
	} finally {
		switchingSession = false;
		render();
	}
}

function openCurrentHistory(opener: string): void {
	if (!state.session) return;
	activePanel = undefined;
	previewOpener = opener;
	openPreview(state.session);
	render();
}

function closeHistory(): void {
	const position = taskReadingPosition;
	closePreview();
	if (position) {
		activePanel = "project";
		selectedTask = position.filter;
	}
	render();
	if (position) {
		const panel = appRoot.querySelector(".project-panel");
		if (panel) panel.scrollTop = position.scrollTop;
		const button = document.getElementById(position.buttonId) ?? appRoot.querySelector<HTMLElement>("#close-panel");
		button?.focus({ preventScroll: true });
	} else if (previewOpener) document.getElementById(previewOpener)?.focus({ preventScroll: true });
}

function taskPosition(button: HTMLButtonElement): TaskReadingPosition {
	return {
		filter: selectedTask,
		scrollTop: appRoot.querySelector(".project-panel")?.scrollTop ?? 0,
		buttonId: button.id,
	};
}

function shell(): string {
	const runtime = state.runtime;
	const running = isRunning(state);
	const progress = projectProgress(state.project);
	const sessions: WorkbenchState["sessions"] =
		runtime && !state.sessions.some(item => sameSession(item.key, runtime.session))
			? [{ key: runtime.session, title: "新会话", updatedAt: 0, active: true }, ...state.sessions]
			: state.sessions;
	const visibleSessions = sessions
		.filter(item => !!item.archived === showArchivedSessions)
		.sort((left, right) => Number(!!right.pinned) - Number(!!left.pinned));
	const interactions = runtimePending(state)
		.filter(item => activePanel !== "sidechat" || item.sideChannelId !== sideChannelId)
		.map(renderInteraction)
		.join("");
	const notices = state.notices
		.slice(-6)
		.map(item => `<div class="notice notice-${item.level}">${esc(item.message)}</div>`)
		.join("");
	return `
<div class="workbench">
	<header class="topbar">
		<button type="button" id="toggle-sidebar" aria-controls="session-sidebar" aria-expanded="${sidebarOpen}">会话</button>
		<div class="brand">z9t<span class="tag">本地工作台</span></div>
		<div class="status status-${state.status}">${replay ? "正在恢复消息" : state.status === "open" ? "已连接" : state.status === "connecting" ? "连接中" : "已断开"}</div>
		<button type="button" id="choose-workspace" class="workspace-trigger" aria-label="切换工作区" title="${esc(state.cwd ?? "切换工作区")}" aria-expanded="${activePanel === "workspaces"}" ${canSend() && !switchingSession ? "" : "disabled"}>${esc(state.cwd ? folderName(state.cwd) : "切换工作区")} <span aria-hidden="true">▾</span></button>
		${state.project ? `<button id="project-capsule" class="project-capsule ${activePanel === "project" ? "active" : ""}">项目 · 已完成 ${progress.done}/${progress.total} · 关注 ${progress.focused} · 等你 ${progress.waiting}</button>` : ""}
		<div class="panel-tabs top-tabs">${panelTabs()}</div>
		${control === false ? `<span class="badge readonly-badge">只读</span><button id="take-control">接管控制</button>` : ""}
		<div class="controls">
			<label class="toggle"><input type="checkbox" id="plan-toggle" ${runtime?.plan ? "checked" : ""} ${runtime && canSend() && !switchingSession && runtime.goal?.status !== "active" ? "" : "disabled"}/> 计划模式</label>
			<select id="permissions" aria-label="授权方式" ${runtime && canSend() && !running && !switchingSession ? "" : "disabled"}>
				${(["manual", "auto", "full"] as const)
					.map(
						mode =>
							`<option value="${mode}" ${runtime?.permissions === mode ? "selected" : ""}>${mode === "manual" ? "手动批准" : mode === "auto" ? "自动批准" : "完全访问"}</option>`,
					)
					.join("")}
			</select>
		</div>
	</header>
	<div class="body">
		<aside id="session-sidebar" class="sidebar${sidebarOpen ? " sidebar-open" : ""}" aria-label="会话">
			<button type="button" id="close-sidebar">关闭会话栏</button>
			<button id="new-session" class="primary" ${switchingSession || modelChangePending || !canSend() ? "disabled" : ""}>＋ 新会话</button>
			<h2>会话</h2>
			<div class="session-filters" aria-label="会话筛选">
				<button type="button" id="show-recent-sessions" aria-pressed="${!showArchivedSessions}">未归档</button>
				<button type="button" id="show-archived-sessions" aria-pressed="${showArchivedSessions}">已归档</button>
			</div>
			<label class="session-search-label" for="session-search">搜索会话</label>
			<input id="session-search" type="search" maxlength="200" value="${esc(searchQuery)}" placeholder="标题或正文" ${control ? "" : "disabled"} />
			${searchOpen && !searchSession && narrowLayout?.matches ? renderSearch() : ""}
			<ul class="sessions">${visibleSessions.map(renderSession).join("") || `<li class="empty">${showArchivedSessions ? "还没有归档会话" : "还没有会话"}</li>`}</ul>
			${renderWorkspaceGroups(state.recentWorkspaces, state.cwd, openWorkspaceGroups, workspaceSessionGroups, !canSend() || switchingSession || presetSwitchBlocked())}
		</aside>
		<main class="chat" aria-label="工作区">
			${previewSession ? "" : renderSessionTasks(state.session)}
			${searchOpen && searchSession ? renderSearch() : ""}
			<section class="transcript" data-scope="${esc(JSON.stringify([state.epoch, runtime?.scope.generation, state.session]))}" aria-label="当前会话">
				${liveTranscriptContent()}
			</section>
			<button type="button" id="latest-message" ${hasNewMessages ? "" : "hidden"}>有新消息 · 回到最新</button>
			${interactions ? `<section class="interactions" id="interactions" tabindex="-1">${interactions}</section>` : ""}
			${notices ? `<section class="notices">${notices}</section>` : ""}
			${
				runtime?.queuedMessages?.length
					? `<section class="message-queue" aria-label="待发送消息">
				<strong>待发送 · ${runtime.queuedMessages.length}</strong>
				<ul>${runtime.queuedMessages.map(item => `<li><span>${esc(item.text)}</span><button type="button" data-remove-queued="${esc(item.id)}" ${canSend() ? "" : "disabled"}>撤回</button></li>`).join("")}</ul>
			</section>`
					: ""
			}
			<div class="run-status" id="run-status" hidden>
				<span id="reply-status" role="status"></span>
				<span id="reply-elapsed" hidden></span>
				<span id="reply-note" hidden></span>
				<button type="button" id="reply-jump" hidden></button>
				<button type="button" id="running-jobs" hidden></button>
			</div>
			<form class="composer" id="composer">
				${renderWorkbenchCommands()}
				${renderSkills()}
				<textarea id="draft" rows="2" aria-label="输入任务" aria-autocomplete="list" ${switchingSession ? "readonly" : ""}
					aria-controls="${visibleWorkbenchCommands().length ? "slash-list" : "skill-list"}"
					placeholder="输入任务，/ 命令，$ 技能，Shift+Enter 换行"></textarea>
				<div class="composer-toolbar">
					${renderModelControls()}
					<div class="composer-actions">
						<button type="button" id="open-commands" aria-expanded="${visibleWorkbenchCommands().length > 0}" ${canSend() ? "" : "disabled"}>命令</button>
						<button type="button" id="open-history" ${state.session && control && !previewCommand ? "" : "disabled"}>历史消息</button>
						<button type="button" id="find-in-session" aria-keyshortcuts="Control+F Meta+F" ${state.session && canSend() ? "" : "disabled"}>查找本会话</button>
						${runtime?.jobs.length ? `<button type="button" id="open-job-logs" data-panel="jobs" aria-expanded="${activePanel === "jobs"}">命令日志</button>` : ""}
						${unconfirmedSession ? `<button type="button" id="check-submit-history" ${canSend() ? "" : "disabled"}>查看最近消息</button>` : ""}
						${draftStatus === "failed" && canSend() ? '<button type="button" id="retry-draft-save">重试保存</button>' : ""}
					</div>
					<div class="composer-send">
						<span class="draft-status">${draftStatus === "saved" ? "草稿已保存" : draftStatus === "saving" ? "保存中…" : draftStatus === "failed" ? "草稿尚未保存" : ""}</span>
						${running ? `<button type="button" id="stop" aria-keyshortcuts="Escape" ${canSend() ? "" : "disabled"}>停止</button>` : ""}
						<button type="submit" class="primary" ${runtime && canSend() && !submitPending && !switchingSession && !modelChangePending && !runtime.chatWorkRunning ? "" : "disabled"}>${submitPending ? "发送中…" : runtime?.chatWorkRunning ? "正在处理聊天派单" : running ? "排队发送" : "发送"}</button>
					</div>
				</div>
			</form>
		</main>
	</div>
	${sidebarOpen || activePanel || previewSession || (searchOpen && !searchSession) ? '<div class="drawer-backdrop" aria-hidden="true"></div>' : ""}
	${
		state.projectError
			? `<div class="project-error">项目文件错误：${esc(state.projectError.message)} <button id="retry-project" ${!canSend() || projectReader ? "disabled" : ""}>重新读取</button></div>`
			: ""
	}
	${previewSession ? renderPreview() : ""}
	${searchOpen && !searchSession && !narrowLayout?.matches ? renderSearch() : ""}
	${activePanel ? renderPanel() : ""}
</div>`;
}

function renderSession(item: WorkbenchState["sessions"][number]): string {
	const badge = sessionBadge(item, state);
	const active = sameSession(item.key, state.runtime?.session);
	const menuOpen = sameSession(item.key, sessionMenu);
	const id = `session-${encodeURIComponent(item.key.presetId)}-${encodeURIComponent(item.key.sessionId)}`;
	return `<li class="session-item"><div class="session-row"><button id="${esc(id)}" class="session ${active ? "active" : ""}" data-preset="${esc(item.key.presetId)}" data-session="${esc(item.key.sessionId)}" ${active ? 'aria-current="true"' : ""}>
		<span class="title">${esc(item.title)}</span>
		<span class="session-badge status-${badge.kind}"><span aria-hidden="true"></span>${badge.label}</span>
		${item.pinned ? '<span class="when">已置顶</span>' : ""}
		${item.updatedAt ? `<span class="when">${new Date(item.updatedAt).toLocaleString()}</span>` : ""}
	</button><button type="button" class="session-menu-button" id="${esc(id)}-menu" data-manage-preset="${esc(item.key.presetId)}" data-manage-session="${esc(item.key.sessionId)}" aria-label="管理会话 ${esc(item.title)}" aria-expanded="${menuOpen}" ${canSend() ? "" : "disabled"}>⋯</button></div>
	${menuOpen ? renderSessionActions(item, active) : ""}</li>`;
}

function renderSessionActions(item: WorkbenchState["sessions"][number], active: boolean): string {
	const disabled = sessionOrganizationPending || !canSend() ? "disabled" : "";
	if (sessionForm?.kind === "rename")
		return `<form id="rename-session-form" class="session-actions" aria-label="重命名会话">
			<input id="session-title-input" aria-label="会话标题" maxlength="${MAX_SESSION_TITLE_CHARS}" value="${esc(sessionForm.title)}" required ${disabled}/>
			<button type="submit" ${disabled}>保存</button>
			<button type="button" data-session-action="cancel" ${disabled}>取消</button>
		</form>`;
	if (sessionForm?.kind === "delete")
		return `<div class="session-actions" role="group" aria-label="确认删除会话">
			<p>永久删除「${esc(item.title)}」的聊天和附件？${active ? "工作台会先新建会话。" : ""}</p>
			<button type="button" class="danger" data-session-action="confirm-delete" ${disabled}>永久删除</button>
			<button type="button" data-session-action="cancel" ${disabled}>取消</button>
		</div>`;
	return `<div class="session-actions" role="group" aria-label="会话操作">
		${active ? "" : `<button type="button" data-session-action="continue" ${disabled}>继续会话</button>`}
		<button type="button" data-session-action="rename" ${disabled}>重命名</button>
		${item.updatedAt ? `<button type="button" data-session-action="fork" ${disabled}>从最近回复分支</button>` : ""}
		<button type="button" data-session-action="pin" ${disabled}>${item.pinned ? "取消置顶" : "置顶"}</button>
		<button type="button" data-session-action="archive" ${disabled}>${item.archived ? "移出归档" : "归档"}</button>
		<button type="button" class="danger" data-session-action="delete" ${disabled}>删除…</button>
	</div>`;
}

function renameSession(key: SessionKey): void {
	const item = state.sessions.find(session => sameSession(session.key, key));
	activePanel = undefined;
	sidebarOpen = true;
	showArchivedSessions = !!item?.archived;
	sessionMenu = key;
	sessionForm = { kind: "rename", title: item?.title ?? "" };
	render();
	const input = appRoot.querySelector<HTMLInputElement>("#session-title-input");
	input?.focus();
	input?.select();
}

async function organizeSession(key: SessionKey, action: SessionOrganizationAction): Promise<void> {
	if (!canSend() || sessionOrganizationPending || switchingSession) return;
	const command = organizeSessionCommand(state, key, action, context());
	if (!command) return;
	const deletingActive = action.kind === "delete" && sameSession(state.session, key);
	sessionOrganizationPending = true;
	if (deletingActive) switchingSession = true;
	render();
	try {
		if (deletingActive && !(await flushDraft())) {
			pushNotice("warning", "草稿尚未保存，未发出删除命令。");
			return;
		}
		const result = await awaitCommand(command, deletingActive ? 120_000 : 20_000);
		if (result?.ok) {
			sessionMenu = undefined;
			sessionForm = undefined;
			if (action.kind === "delete") {
				if (sameSession(previewSession, key)) closePreview();
				closeSearch();
				pushNotice("success", "会话已删除。");
			} else if (action.kind === "archive") {
				pushNotice("success", action.archived ? "会话已归档。" : "会话已移出归档。");
			}
		} else if (!result) pushNotice("warning", "会话操作结果未确认，请检查会话列表。");
	} finally {
		sessionOrganizationPending = false;
		if (deletingActive) switchingSession = false;
		render();
	}
}

function taskLabel(task: ProjectTaskWire): string {
	return task.number ? `T${task.number} · ${task.title}` : task.title;
}

function renderSessionTasks(session: SessionKey | undefined): string {
	if (!session || !state.project) return "";
	const tasks = tasksForSession(state.project.tasks, session);
	return `<div class="session-tasks" aria-label="会话关联任务">
		${tasks.map(task => `<button data-task-view="${esc(task.id)}" title="${esc(task.waiting?.reason ?? stageLabel(task.stage))}">${esc(taskLabel(task))}</button>`).join("")}
		${control && !tasks.length ? '<button data-task-view="">关联项目任务</button>' : ""}
	</div>`;
}

function renderPreview(): string {
	const title = previewTitle ?? state.sessions.find(item => sameSession(item.key, previewSession))?.title;
	const resume = previewSession && !sameSession(previewSession, state.session) ? previewSession : undefined;
	const crossPreset = resume && resume.presetId !== state.session?.presetId;
	const displayedSources = new Set<string>();
	const entries =
		renderTranscript(
			previewPage?.entries ?? [],
			entry => {
				const firstPart = entry.sourceId !== undefined && !displayedSources.has(entry.sourceId);
				if (entry.sourceId !== undefined) displayedSources.add(entry.sourceId);
				return renderEntry(entry, previewPage?.focus, firstPart);
			},
			{ showTrailingChanges: !previewPage?.newerCursor },
		) || '<p class="empty">这个会话还没有可显示的记录。</p>';
	return `<section class="preview-overlay" aria-label="只读预览">
		<header class="preview-head">
			<strong>只读预览${title ? `：${esc(title)}` : ""}</strong>
			${
				control && resume
					? `<button id="preview-activate" ${switchingSession || !canSend() || (crossPreset ? presetSwitchBlocked() : isRunning(state)) ? "disabled" : ""}>
						${crossPreset ? `切换到 ${esc(presetLabel(resume.presetId))} 并继续` : "在此继续"}
					</button>`
					: ""
			}
			<button id="close-preview">${taskReadingPosition ? "返回任务" : "关闭预览"}</button>
		</header>
		${renderSessionTasks(previewSession)}
		${renderFragmentForm()}
		${renderFragmentFeedback()}
		<div class="preview-transcript transcript" data-scope="${esc(JSON.stringify(["preview", previewSession]))}">
			${previewPage?.cursor ? `<button id="preview-older" ${previewCommand ? "disabled" : ""}>更早消息</button>` : ""}
			${entries}
			${previewPage?.newerCursor ? `<button id="preview-newer" ${previewCommand ? "disabled" : ""}>更新消息</button>` : ""}
		</div>
	</section>`;
}

function renderFragmentForm(): string {
	if (!fragmentSelection || !previewSession || !control) return "";
	const tasks = orderedProjectTasks(state.project);
	return `<form id="fragment-form" class="fragment-form">
		<label for="fragment-task">添加到任务</label>
		<select id="fragment-task" ${fragmentBusy ? "disabled" : ""}>
			${tasks.map(task => `<option value="${esc(task.id)}" ${task.id === fragmentSelection?.taskId ? "selected" : ""}>${esc(taskLabel(task))}</option>`).join("")}
		</select>
		<button type="submit" ${fragmentBusy ? "disabled" : ""}>保存片段</button>
		<button type="button" id="cancel-fragment" ${fragmentBusy ? "disabled" : ""}>取消</button>
	</form>`;
}

function renderFragmentFeedback(): string {
	if (!fragmentFeedback) return "";
	return `<p class="notice ${fragmentFeedback.error ? "notice-error" : "notice-success"}" role="status">${esc(fragmentFeedback.text)}</p>`;
}

function highlighted(text: string, start: number, end: number): string {
	return `${esc(text.slice(0, start))}<mark>${esc(text.slice(start, end))}</mark>${esc(text.slice(end))}`;
}

function renderSearch(): string {
	const hits = searchResult?.hits ?? [];
	const scoped = searchSession !== undefined;
	return `<section class="session-search-panel${scoped ? " conversation-search-panel" : ""}" aria-label="${scoped ? "查找当前会话" : "会话搜索结果"}">
		<header>${
			scoped
				? `<input id="conversation-search" type="text" aria-label="查找当前会话" maxlength="200" value="${esc(searchQuery)}" placeholder="查找当前会话正文">`
				: "<strong>会话搜索</strong>"
		}<button id="close-search">关闭</button></header>
		${searchLoading ? '<p role="status">搜索中…</p>' : ""}
		${searchError ? `<p role="alert">${esc(searchError)}</p>` : ""}
		${searchResult?.unreadable ? `<p>${searchResult.unreadable} 个会话暂时无法读取</p>` : ""}
		${searchQuery.trim() && !searchLoading && !searchError && !hits.length ? `<p>${scoped ? "没有匹配的正文" : "没有匹配的会话"}</p>` : ""}
		<ul>${hits
			.map(
				(hit, index) => `<li><button data-search-hit="${index}">
			${scoped ? "" : `<strong>${esc(hit.title)}</strong>`}<small>${hit.role === "user" ? "你" : hit.role === "assistant" ? "助手" : "标题"}${scoped ? "" : ` · ${esc(hit.session.presetId)}`}</small>
			<span>${highlighted(hit.snippet, hit.matchStart, hit.matchEnd)}</span>
		</button></li>`,
			)
			.join("")}</ul>
		${searchResult?.cursor && !searchError ? `<button id="search-more" ${searchLoading ? "disabled" : ""}>更多结果</button>` : ""}
	</section>`;
}

function currentSkills() {
	if (slashHelpOpen || parseWorkbenchSlash(draft)) return [];
	return skillHidden ? [] : skillOptions(state.resources, draft, skillCursor);
}

function renderSkills(): string {
	const items = currentSkills();
	if (!items.length) return "";
	const selected = items[Math.min(items.length - 1, skillIndex)]!;
	return `<div class="skill-menu">
		<ul id="skill-list" role="listbox" aria-label="技能" aria-activedescendant="skill-${items.indexOf(selected)}">
			${items
				.map(
					(item, index) => `<li role="option" aria-selected="${item === selected}" id="skill-${index}">
				<button type="button" data-skill="${index}"><strong>$${esc(item.key)}</strong>
				<span>${esc((item.description ?? "").replace(/\s+/g, " ").trim())}</span></button></li>`,
				)
				.join("")}
		</ul>
		<details id="skill-description" ${skillExpanded ? "open" : ""}>
			<summary id="skill-summary">完整说明 · $${esc(selected.key)}</summary><p>${esc(selected.description ?? "")}</p>
		</details>
	</div>`;
}

function visibleWorkbenchCommands(): readonly WorkbenchCommand[] {
	if (!canSend() || slashHidden || switchingSession) return [];
	return slashHelpOpen ? WORKBENCH_COMMANDS : slashSuggestions(draft);
}

function renderWorkbenchCommands(): string {
	const items = visibleWorkbenchCommands();
	if (!items.length) return "";
	const selected = Math.min(slashIndex, items.length - 1);
	return `<div class="skill-menu slash-menu">
		<ul id="slash-list" role="listbox" aria-label="工作台命令" aria-activedescendant="slash-${selected}">
			${items
				.map(
					(item, index) => `<li id="slash-${index}" role="option" aria-selected="${index === selected}">
					<button type="button" data-slash="${item.name}"><strong>/${item.name}${"argument" in item ? ` ${esc(item.argument)}` : ""}</strong>
					<span>${esc(item.description)}</span></button>
				</li>`,
				)
				.join("")}
		</ul>
	</div>`;
}

function runWorkbenchCommand(name: string, args = "", consume = false): void {
	if (!canSend() || switchingSession) return;
	const item = WORKBENCH_COMMANDS.find(command => command.name === name);
	if (!item) {
		pushNotice("warning", `工作台没有 /${name} 命令。输入 /help 查看可用命令。`);
		return;
	}
	const usage = () => pushNotice("warning", `用法 /${item.name}${"argument" in item ? ` ${item.argument}` : ""}`);
	if (args && !("argument" in item)) return usage();
	const finish = () => {
		if (consume) {
			draft = "";
			draftDirty = true;
			scheduleDraftSave();
		}
		slashHelpOpen = false;
		slashHidden = false;
		slashIndex = 0;
	};
	const dispatch = (command: GuiCommand | undefined) => {
		if (!command) {
			pushNotice("warning", "当前会话无法使用这条命令。");
			return;
		}
		if (send(command)) finish();
		render();
	};
	switch (item.name) {
		case "help":
			finish();
			slashHelpOpen = true;
			render();
			appRoot.querySelector<HTMLElement>("#draft")?.focus();
			break;
		case "new":
			finish();
			showArchivedSessions = false;
			void switchSession();
			break;
		case "resume":
			finish();
			activePanel = undefined;
			showArchivedSessions = false;
			sidebarOpen = true;
			closePreview();
			closeSearch();
			if (args) updateSearch(args);
			else render();
			appRoot.querySelector<HTMLElement>("#session-search")?.focus();
			break;
		case "rename":
			if (!state.session || args.length > MAX_SESSION_TITLE_CHARS) return usage();
			finish();
			if (args) void organizeSession(state.session, { kind: "rename", title: args });
			else renameSession(state.session);
			break;
		case "pin":
		case "archive": {
			if (!state.session) return;
			const current = state.sessions.find(session => sameSession(session.key, state.session));
			finish();
			void organizeSession(
				state.session,
				item.name === "pin" ? { kind: "pin", pinned: !current?.pinned } : { kind: "archive", archived: true },
			);
			break;
		}
		case "history":
			finish();
			openCurrentHistory("draft");
			break;
		case "find":
			finish();
			findInSession();
			break;
		case "model": {
			if (!canChangeModel()) {
				pushNotice("warning", "会话空闲后可切换模型。");
				break;
			}
			if (!args) {
				finish();
				render();
				openModelPicker("draft");
				break;
			}
			const available = state.models.filter(candidate => candidate.configured);
			const model = available.find(candidate => candidate.key === args);
			const matching = model ? [model] : available.filter(candidate => candidate.id === args);
			if (matching.length !== 1) {
				pushNotice("warning", "未找到唯一模型。使用 /model 打开列表，或输入完整连接 key。");
				break;
			}
			finish();
			void chooseModel(matching[0]!);
			render();
			break;
		}
		case "effort": {
			const levels = state.runtime?.thinkingLevels ?? [];
			if (!canChangeModel() || levels.length <= 1) {
				pushNotice("warning", levels.length <= 1 ? "当前模型没有可切换的思考档位。" : "会话空闲后可切换思考强度。");
				break;
			}
			const level = args.toLowerCase();
			if (level && !levels.includes(level)) {
				pushNotice("warning", `用法 /effort [${levels.join("|")}]`);
				break;
			}
			finish();
			render();
			if (level) void chooseEffort(level);
			else document.getElementById("thinking-level")?.focus();
			break;
		}
		case "plan":
			if (args && args !== "on" && args !== "off") return usage();
			dispatch(setPlanCommand(state, args ? args === "on" : !state.runtime?.plan, context()));
			break;
		case "code-mode":
		case "permissions":
			if (!args) {
				finish();
				openWorkbenchPanel("runtime", "draft");
				appRoot
					.querySelector<HTMLElement>(item.name === "code-mode" ? "#code-mode-select" : "#permissions")
					?.focus();
			} else if (item.name === "code-mode") {
				if (args !== "off" && args !== "on" && args !== "auto") return usage();
				dispatch(setCodeModeCommand(state, args, context()));
			} else {
				if (args !== "manual" && args !== "auto" && args !== "full") return usage();
				dispatch(setPermissionsCommand(state, args, context()));
			}
			break;
		case "stop":
			dispatch(isRunning(state) ? stopCommand(state, context()) : undefined);
			break;
		case "trace":
			finish();
			openWorkbenchPanel("trace", "draft");
			break;
		case "team": {
			if (submitPending) return;
			const command = submitCommand(state, `/team ${args || "list"}`, context());
			if (command && send(command)) {
				if (consume) submitPending = { commandId: command.commandId, text: draft, key: draftKey };
				slashHelpOpen = false;
				slashHidden = true;
				render();
			}
			break;
		}
	}
}

function panelTabs(inPanel = false): string {
	const tabs: [PanelId, string][] = [
		["project", "项目"],
		["memory", "记忆"],
		["sidechat", "聊天窗"],
		["files", "文件"],
		["runtime", "设置"],
		["trace", "轨迹"],
	];
	return tabs
		.map(
			([id, label]) =>
				`<button id="${inPanel ? "panel-tab" : "open-panel"}-${id}" class="panel-tab ${activePanel === id ? "active" : ""}" data-panel="${id}" aria-expanded="${activePanel === id}">${label}</button>`,
		)
		.join("");
}

function renderPanel(): string {
	const label = activePanel === "sidechat" ? "聊天窗" : activePanel === "jobs" ? "命令日志" : "工作台面板";
	return `<aside class="project-panel" aria-label="${label}" data-panel-view="${activePanel}" data-task-filter="${esc(selectedTask ?? "")}">
		<header><div class="panel-tabs">${panelTabs(true)}</div><button id="close-panel">关闭</button></header>
		${panelContent()}
	</aside>`;
}

function panelContent(): string {
	switch (activePanel) {
		case "memory":
			return renderMemoryPanel();
		case "jobs":
			return jobLog ? renderJobLog() : renderJobs();
		case "sidechat":
			return renderSideChatPanel();
		case "runtime":
			return renderRuntimePanel();
		case "workspaces":
			return renderWorkspaceSwitcher(
				workspacePathInput,
				workspaceDirectoryView,
				workspaceDirectoryView?.recent ?? state.recentWorkspaces,
				!canSend(),
				workspaceLoading || switchingSession,
				workspaceFeedback,
			);
		case "files":
			return renderWorkspaceFiles(filesView);
		case "trace":
			return renderTracePanel();
		default:
			return renderProjectPanel();
	}
}

const memoryModes: Record<ProjectMemoryMode, [label: string, description: string]> = {
	manual: ["仅手动", "只有你手动保存的内容才会进入项目记忆。"],
	review: ["先审后存", "Agent 的建议进入待审列表，由你决定是否保存。"],
	auto: ["自动保存", "Agent 的新建议直接保存，你可以查看、修改或移除。"],
};

function renderMemoryEntries(entries: ProjectMemoryEntry[], pending: boolean, disabled: string): string {
	if (!entries.length) return `<p class="empty">${pending ? "没有待审的建议。" : "还没有已保存的项目记忆。"}</p>`;
	return `<ul class="project-tasks">${entries
		.map(entry => {
			const id = esc(entry.id);
			const actions = pending
				? `<button data-memory-action="approve" data-memory-id="${id}" ${disabled}>保存建议</button>
				<button data-memory-action="reject" data-memory-id="${id}" ${disabled}>忽略建议</button>`
				: `<button data-memory-action="edit" data-memory-id="${id}" ${disabled}>编辑</button>
				<button data-memory-action="forget" data-memory-id="${id}" ${disabled}>移除</button>`;
			const source = entry.source ? `Agent 建议 · 会话 ${esc(entry.source.sessionId.slice(0, 12))}` : "手动保存";
			return `<li class="project-task"><p class="task-description">${esc(entry.text)}</p><p class="task-meta">${source}</p>
				<div class="project-actions">${actions}</div></li>`;
		})
		.join("")}</ul>`;
}

function renderMemoryPanel(): string {
	const tabs = `<div class="project-actions" aria-label="记忆范围">
		<button data-memory-view="project" aria-pressed="${memoryView === "project"}">项目记忆</button>
		<button data-memory-view="personal" aria-pressed="${memoryView === "personal"}">个人与人设</button>
	</div>`;
	return tabs + (memoryView === "project" ? renderProjectMemory() : renderPersonalMemory());
}

function renderProjectMemory(): string {
	const disabled = !canSend() || memoryPending ? "disabled" : "";
	const feedback = memoryFeedback
		? `<p role="${memoryFeedback.error ? "alert" : "status"}" class="task-meta">${esc(memoryFeedback.text)}</p>`
		: "";
	const controls = `<div class="project-actions">
		<button id="reload-memory" ${disabled}>重新读取</button>
		${memory?.entries.length ? `<button id="export-project-memory" ${disabled}>下载 MEMORY.md</button>` : ""}
		${memoryPending ? '<span role="status" class="task-meta">正在读取或保存…</span>' : ""}
	</div>${feedback}`;
	if (!memory) return controls;
	const options = PROJECT_MEMORY_MODES.map(
		mode => `<option value="${mode}" ${memory?.mode === mode ? "selected" : ""}>${memoryModes[mode][0]}</option>`,
	).join("");
	return `${controls}
		<label for="memory-mode">写入模式</label>
		<select id="memory-mode" ${disabled}>${options}</select>
		<p class="task-meta">${memoryModes[memory.mode][1]} 项目记忆保存在本机。</p>
		<form id="memory-form" class="task-form">
			<fieldset ${disabled}>
				<label for="memory-draft">${memoryEditingId ? "编辑记忆" : "手动添加记忆"}</label>
				<textarea id="memory-draft" rows="3" maxlength="${MAX_PROJECT_MEMORY_CHARS}" required>${esc(memoryDraft)}</textarea>
			</fieldset>
			<div class="project-actions"><button type="submit" ${disabled}>保存记忆</button>
				${memoryEditingId ? `<button type="button" id="cancel-memory-edit" ${disabled}>取消编辑</button>` : ""}</div>
		</form>
		<h3>待审建议</h3>
		${renderMemoryEntries(memory.pending, true, disabled)}
		<h3>已保存</h3>
		${renderMemoryEntries(memory.entries, false, disabled)}`;
}

function renderPersonalMemory(): string {
	const disabled = !canSend() || personalRequestId ? "disabled" : "";
	const feedback = personalFeedback
		? `<p role="${personalFeedback.error ? "alert" : "status"}" class="task-meta">${esc(personalFeedback.text)}</p>`
		: "";
	const controls = `<div class="project-actions"><button id="reload-personal" ${disabled}>重新读取</button></div>${feedback}`;
	if (!personalMemory) return controls;
	const destination = personalMemory.destination;
	const access = destination
		? `<p class="task-meta">当前模型服务 · ${esc(destination.label)} · ${esc(destination.modelId)} · ${esc(destination.endpoint)}</p>
			${
				personalConsentId === destination.id
					? `<p>允许向这个模型服务发送 USER.md 和当前预设的 SOUL.md，用于接下来的聊天？这会替换之前对其他服务的授权。</p>
					<div class="project-actions"><button id="personal-enable" ${disabled}>确认允许</button><button id="personal-cancel">取消</button></div>`
					: `<div class="project-actions">${
							destination.allowed
								? `<button id="personal-revoke" ${disabled}>撤回当前模型授权</button>`
								: `<button id="personal-confirm" ${disabled}>允许当前模型使用</button>`
						}</div>`
			}`
		: '<p class="task-meta">这个模型连接暂不支持个人记忆授权。</p>';
	return `${controls}<p class="task-meta">文件保存在本机。你确认模型服务后，聊天窗才会发送这两份设置。</p>
		${access}
		${PERSONAL_MEMORY_KINDS.map(kind => {
			const label = kind === "user" ? "USER.md · 跨项目的用户偏好" : "SOUL.md · 当前预设的人设";
			const value = personalDrafts[kind]?.text ?? personalMemory?.[kind].text ?? "";
			return `<form class="task-form" data-personal-form="${kind}">
				<fieldset ${disabled}><label for="personal-${kind}">${label}</label>
				<textarea id="personal-${kind}" data-personal-draft="${kind}" rows="4" maxlength="${MAX_PERSONAL_MEMORY_CHARS}">${esc(value)}</textarea></fieldset>
				<div class="project-actions"><button type="submit" ${disabled}>保存 ${kind === "user" ? "用户偏好" : "人设"}</button>
					${personalDrafts[kind] ? `<button type="button" data-personal-reset="${kind}" ${disabled}>放弃草稿</button>` : ""}</div>
			</form>`;
		}).join("")}`;
}

function renderProjectPanel(): string {
	const progress = projectProgress(state.project);
	const tasks = orderedProjectTasks(state.project);
	const selected = tasks.find(task => task.id === selectedTask);
	const busy = projectSaving ? '<p role="status" class="task-meta">正在保存任务…</p>' : "";
	const feedback = projectFeedback
		? `<p role="${projectFeedback.error ? "alert" : "status"}" class="task-meta">${esc(projectFeedback.text)}</p>`
		: "";
	return `<p class="project-summary">已完成 ${progress.done}/${progress.total} · 关注 ${progress.focused} · 等你处理 ${progress.waiting}</p>
		<div class="project-actions">
			<button id="create-task" ${projectWriteDisabled()}>＋ 新任务</button>
			${selectedTask ? '<button id="all-tasks">全部任务</button>' : ""}
			<button id="reload-project" ${!canSend() || projectReader || projectSaving ? "disabled" : ""}>重新读取</button>
		</div>
		${renderFragmentFeedback()}
		${busy}${feedback}${renderTaskForm()}
		${
			selected
				? taskList([selected])
				: tasks.length
					? renderTaskGroups(tasks)
					: '<p class="empty">还没有项目任务。</p>'
		}`;
}

function taskList(tasks: ProjectTaskWire[]): string {
	return `<ul class="project-tasks">${tasks.map(renderProjectTask).join("")}</ul>`;
}

function renderTaskGroups(tasks: ProjectTaskWire[]): string {
	const groups: Record<string, ProjectTaskWire[]> = { waiting: [], focused: [], active: [], queued: [], done: [] };
	for (const task of tasks) {
		const group =
			task.stage === "done" ? "done" : taskNeedsAttention(task) ? "waiting" : task.focused ? "focused" : task.stage;
		groups[group]!.push(task);
	}
	const labels: [string, string][] = [
		["waiting", "待我处理"],
		["focused", "关注中"],
		["active", "进行中"],
		["queued", "排队"],
		["done", "已完成"],
	];
	return labels
		.map(([id, label]) => {
			const group = groups[id]!;
			if (group.length === 0) return "";
			const collapsible = id === "queued" || id === "done";
			const open = !collapsible || expandedTaskGroups.has(id);
			return `<section data-task-group="${id}" class="task-group">
			<h3>${
				collapsible
					? `<button id="task-group-${id}" data-toggle-task-group="${id}" aria-controls="task-list-${id}" aria-expanded="${open}">${open ? "▾" : "▸"} ${label} ${group.length}</button>`
					: `${label} ${group.length}`
			}</h3>
			<div id="task-list-${id}" ${open ? "" : "hidden"}>${open ? taskList(group) : ""}</div>
		</section>`;
		})
		.join("");
}

const waitingLabels = {
	user: "待你决定",
	approval: "待审批",
	answer: "待回答",
	dependency: "等待外部依赖",
};

function projectWriteDisabled(): string {
	return canSend() && state.project && !projectSaving && !projectReader && !state.projectError ? "" : "disabled";
}

function renderTaskForm(): string {
	const form = taskForm;
	if (!form) return "";
	let fields: string;
	let title: string;
	switch (form.type) {
		case "create":
		case "update":
			title = form.type === "create" ? "新任务" : "编辑任务";
			fields = `<label>标题<input id="task-form-title" name="title" value="${esc(form.title)}" required></label>
				<label>下一步<textarea id="task-form-next-step" name="nextStep" rows="2" maxlength="${MAX_TASK_NEXT_STEP_CHARS}">${esc(form.nextStep)}</textarea></label>
				<label>描述<textarea id="task-form-description" name="description" rows="2">${esc(form.description)}</textarea></label>
				<label>验收条件（每行一条）<textarea id="task-form-acceptance" name="acceptance" rows="2">${esc(form.acceptance)}</textarea></label>`;
			break;
		case "waiting":
			title = "设置等待原因";
			fields = `<label>等待类型<select id="task-form-kind" name="kind">${Object.entries(waitingLabels)
				.map(([id, label]) => `<option value="${id}" ${id === form.kind ? "selected" : ""}>${label}</option>`)
				.join("")}</select></label>
				<label>等待原因<textarea id="task-form-reason" name="reason" required rows="2">${esc(form.reason)}</textarea></label>`;
			break;
		case "accept":
			title = "验收任务";
			fields = `<label>验收依据（必填）<textarea id="task-form-summary" name="summary" required rows="2">${esc(form.summary)}</textarea></label>`;
			break;
	}
	const task = state.project?.tasks.find(item => item.id === form.taskId);
	return `<form id="task-form" class="task-form">
		<strong>${title}${task ? ` · ${esc(taskLabel(task))}` : ""}</strong>
		${form.type === "accept" && task?.acceptance.length ? renderAcceptance(task) : ""}
		<fieldset ${projectSaving ? "disabled" : ""}>${fields}</fieldset>
		<div class="task-actions">
			<button type="submit" class="primary" ${projectWriteDisabled()}>${form.type === "accept" ? "确认验收" : "保存"}</button>
			<button type="button" id="cancel-task-form" ${projectSaving ? "disabled" : ""}>取消</button>
		</div>
	</form>`;
}

const sideWorkLabels: Record<SideChatWorkWire["status"], string> = {
	queued: "排队中",
	running: "进行中",
	completed: "已返回",
	failed: "失败",
	interrupted: "已中断",
};

const sideSoulLabels: Record<ChatSoul, string> = {
	default: "默认",
	radio: "电台口语",
	"dry-humor": "冷面幽默",
	direct: "短句直说",
	"light-metaphor": "轻比喻",
};

function renderSideChatItem(item: SideChatItem): string {
	if (item.role !== "work") return `<div class="side-msg side-${item.role}">${esc(item.text)}</div>`;
	const { status, replyText } = item.work;
	return `<div class="side-msg side-work"><strong>工作区 · ${sideWorkLabels[status]}</strong>${
		replyText ? `<div>${esc(replyText)}</div>` : ""
	}</div>`;
}

function renderSideChatPanel(): string {
	const view = sideChatView();
	const current = state.sessions.find(item => sameSession(item.key, state.session));
	const pending = runtimePending(state);
	const chatApprovals = pending.filter(item => item.sideChannelId === sideChannelId);
	const workApprovals = pending.length - chatApprovals.length;
	const messages = view?.items.map(renderSideChatItem).join("") || '<p class="empty">发送一条消息开始聊天。</p>';
	const busy = sideRequest?.view === view && !!sideRequest;
	const hasReply = view?.items.some(item => item.role === "assistant");
	const soulOptions = CHAT_SOULS.map(
		soul =>
			`<option value="${soul}" ${soul === (view?.soul ?? "default") ? "selected" : ""}>${sideSoulLabels[soul]}</option>`,
	).join("");
	const soulDisabled = !view?.soul || view.soulWrite?.pending || !canSend() || !!sideRequest || switchingSession;
	return `<p class="project-summary">来源会话 · ${state.session ? esc(current?.title ?? state.session.sessionId) : "无活动会话"}</p>
		<div class="side-chat-settings">
			<label class="runtime-row">聊天分组 <input class="free-answer" id="side-channel" value="${esc(sideChannelId)}" ${sideRequest ? "disabled" : ""}/></label>
			<label class="runtime-row">说话风格 <select id="side-soul" ${soulDisabled ? "disabled" : ""}>${soulOptions}</select></label>
		</div>
		${view?.soulError ? `<p role="alert">${esc(view.soulError)}</p>` : ""}
		${workApprovals ? `<button type="button" id="side-check-interactions">工作区有 ${workApprovals} 项待处理 · 前往查看</button>` : ""}
		${chatApprovals.map(renderInteraction).join("")}
		<div class="side-messages" data-scope="${esc(sideChatKey() ?? "")}" role="region" aria-label="聊天窗消息">${messages}</div>
		${view?.error ? `<p role="alert">${esc(view.error)}</p>` : ""}
		<form class="side-form" id="side-form">
			<textarea id="side-input" rows="2" aria-label="聊天消息" placeholder="输入聊天消息"></textarea>
			<div class="task-actions">
				<button type="submit" class="primary" ${view && canSend() && !sideRequest && !switchingSession && !view.soulWrite?.pending ? "" : "disabled"}>${busy ? "等回复…" : "发送"}</button>
				<button type="button" id="side-stop" ${busy && !sideRequest?.stopping && canSend() ? "" : "disabled"}>停止回复</button>
				<button type="button" id="side-insert" ${hasReply && !switchingSession ? "" : "disabled"}>插入工作区草稿</button>
			</div>
		</form>`;
}

const jobStatusLabels: Record<JobSummary["status"], string> = {
	running: "运行中",
	succeeded: "已完成",
	failed: "失败",
	cancelled: "已停止",
	timed_out: "超时",
	interrupted: "已中断",
};

function renderJob(job: JobSummary): string {
	return `<div class="job job-${job.status}">
		<span class="job-command" title="${esc(job.command)}">${esc(job.command)}</span>
		<span>${stoppingJobs.has(job.id) ? "停止中…" : jobStatusLabels[job.status]}</span>
		<div class="task-actions">
			<button id="job-log-${esc(job.id)}" data-job-output="${esc(job.id)}" ${canSend() ? "" : "disabled"}>查看日志</button>
			${renderStopJob(job)}
		</div>
	</div>`;
}

function renderStopJob(job: JobSummary): string {
	return job.status === "running"
		? `<button data-job-stop="${esc(job.id)}" ${canSend() && !stoppingJobs.has(job.id) ? "" : "disabled"}>停止任务</button>`
		: "";
}

function renderJobs(): string {
	const jobs = state.runtime?.jobs ?? [];
	return `<h2>命令日志</h2>
		${jobs.length ? `<div class="jobs">${jobs.toReversed().map(renderJob).join("")}</div>` : '<p class="empty">暂无命令记录。</p>'}`;
}

function renderJobLog(): string {
	const job = state.runtime?.jobs.find(item => item.id === jobLog?.id);
	if (!jobLog || !job) return renderJobs();
	return `<h2>命令日志</h2>
		<p class="job-log-command">${esc(job.command)} · ${jobStatusLabels[job.status]}${job.exitCode === undefined ? "" : ` · 退出码 ${job.exitCode}`}</p>
		<div class="task-actions">
			<button type="button" id="back-to-job-logs">返回列表</button>
			<button type="button" id="refresh-job-log" ${jobLog.loading || !canSend() ? "disabled" : ""}>刷新日志</button>
			${renderStopJob(job)}
		</div>
		${jobLog.loading ? '<p role="status">正在读取…</p>' : ""}
		${jobLog.error ? `<p role="alert">${esc(jobLog.error)}</p>` : ""}
		${jobLog.truncated ? '<p class="hint">较早的日志已截断。</p>' : ""}
		<pre class="job-log">${esc(jobLog.text || "暂无输出")}</pre>`;
}

function canChangeModel(): boolean {
	return Boolean(state.runtime) && canSend() && !switchingSession && !presetSwitchBlocked();
}

function openModelPicker(opener: string): void {
	if (canChangeModel()) modelPicker.show(state.models, modelSelectionKey(state.runtime?.model), opener);
}

async function applyModelSelection(model: ModelSelection, focusId: string): Promise<void> {
	if (!canChangeModel()) return;
	const command = selectModelCommand(state, model, context());
	if (!command) return;
	modelChangePending = true;
	render();
	try {
		if (!(await awaitCommand(command))) pushNotice("warning", "设置结果未确认，请检查输入框旁显示的模型和思考强度。");
	} finally {
		modelChangePending = false;
		render();
		if (document.activeElement === document.body) document.getElementById(focusId)?.focus({ preventScroll: true });
	}
}

async function chooseModel(model: ModelSummaryWire): Promise<void> {
	const { provider, id, key } = model;
	if (key !== modelSelectionKey(state.runtime?.model))
		await applyModelSelection({ provider, id, key }, "choose-model");
}

async function chooseEffort(level: string): Promise<void> {
	const model = state.runtime?.model;
	if (model && level !== model.thinkingLevel && state.runtime?.thinkingLevels?.includes(level))
		await applyModelSelection({ ...model, thinkingLevel: level }, "thinking-level");
}

function renderModelControls(): string {
	const runtime = state.runtime;
	const modelKey = modelSelectionKey(runtime?.model);
	const catalog = state.models.find(model => model.key === modelKey);
	const title = catalog ? shortModelName(catalog) : (runtime?.model?.id ?? "选择模型");
	const levels = runtime?.thinkingLevels ?? [];
	const currentLevel = runtime?.model?.thinkingLevel;
	const editable = canChangeModel();
	return `<div class="composer-model-controls" aria-label="模型设置">
		<button type="button" id="choose-model" aria-haspopup="dialog" aria-controls="model-picker" aria-label="切换模型，当前 ${esc(title)}" title="${esc(catalog?.label ?? modelKey ?? title)}" ${editable ? "" : "disabled"}>${esc(title)} <span aria-hidden="true">▾</span></button>
		<label class="composer-effort">思考强度
			<select id="thinking-level" ${editable && levels.length > 1 ? "" : "disabled"}>
				${!currentLevel || !levels.includes(currentLevel) ? `<option value="" selected disabled>${esc(currentLevel ? thinkingLabel(currentLevel) : levels.length ? "默认" : "不可调")}</option>` : ""}
				${levels.map(level => `<option value="${esc(level)}" ${level === currentLevel ? "selected" : ""}>${esc(thinkingLabel(level))}</option>`).join("")}
			</select>
		</label>
		${modelChangePending ? '<span role="status" class="model-setting-status">正在更新…</span>' : ""}
	</div>`;
}

function renderRuntimePanel(): string {
	const runtime = state.runtime;
	const resources =
		state.resources
			.map(
				resource =>
					`<li>${esc(resource.label)} <span class="badge">${resource.kind}${resource.temporary ? " · 临时" : ""}</span>${
						resource.temporary
							? ` <button data-revoke-kind="${resource.kind}" data-revoke-key="${esc(resource.key)}">撤销</button>`
							: ""
					}</li>`,
			)
			.join("") || `<li class="empty">无临时资源</li>`;
	return `<h2>设置</h2>
		<section class="settings-section" aria-label="启动默认值">
			<h3>启动默认值</h3>
			${
				settingsDraft
					? `<form id="workbench-settings-form">
				<label class="runtime-row">默认审批方式 <select id="settings-approval" ${settingsBusy || !canSend() ? "disabled" : ""}><option value="manual" ${settingsDraft.approval === "manual" ? "selected" : ""}>手动批准</option><option value="auto" ${settingsDraft.approval === "auto" ? "selected" : ""}>自动批准</option></select></label>
				<label class="runtime-row">每次搜索的结果上限 <input id="settings-search-limit" type="number" min="1" max="10" required value="${settingsDraft.searchLimit || ""}" ${settingsBusy || !canSend() ? "disabled" : ""} /></label>
				<p class="hint">保存到共享配置，下次启动或切换工作区时应用。预设可覆盖默认值。</p>
				<button type="submit" class="primary" ${settingsBusy || !canSend() ? "disabled" : ""}>保存默认值</button>
			</form>`
					: ""
			}
			<button type="button" id="reload-settings" ${settingsBusy || !canSend() ? "disabled" : ""}>重新读取</button>
			${settingsBusy ? '<p role="status">正在处理设置…</p>' : ""}
			${settingsFeedback ? `<p role="${settingsFeedback.error ? "alert" : "status"}">${esc(settingsFeedback.text)}</p>` : ""}
		</section>
		<section class="settings-section" aria-label="模型">
			<h3>模型</h3>
			<button type="button" id="settings-model" aria-haspopup="dialog" ${canChangeModel() ? "" : "disabled"}>切换模型</button>
			<p class="hint">切换的模型会作为当前预设下次启动时的默认模型。供应商登录使用 <code>z9t login</code>。</p>
		</section>
		<h3>当前运行</h3>
		${
			runtime?.codeMode === undefined
				? ""
				: `<label class="runtime-row">Code Mode
			<select id="code-mode-select" ${canSend() && !isRunning(state) && !switchingSession && runtime.goal?.status !== "active" ? "" : "disabled"}>
				${Object.entries({ off: "关闭", on: "手动开启", auto: "自动使用" })
					.map(
						([mode, label]) =>
							`<option value="${mode}" ${mode === runtime.codeMode ? "selected" : ""}>${label}</option>`,
					)
					.join("")}
			</select>
		</label>`
		}
		<label class="runtime-row"><input type="checkbox" id="traces-toggle" ${state.resourcesEnabled ? "checked" : ""}/> 记录请求轨迹</label>
		<div class="runtime-row">计划模式：${runtime?.plan ? "开" : "关"} · 权限：${runtime?.permissions ?? "-"}（可在顶栏切换）</div>
		<div class="runtime-row">预设：<select id="preset-select" ${canSend() && !switchingSession && !presetSwitchBlocked() ? "" : "disabled"}>${state.presets
			.map(
				item =>
					`<option value="${esc(item.id)}" ${item.id === runtime?.scope.presetId ? "selected" : ""}>${esc(item.label || item.id)}</option>`,
			)
			.join(
				"",
			)}</select>（${presetSwitchBlocked() ? "当前会话忙，结束后可切换" : "切换会重启工作进程并载入新预设"}）</div>
		<h3>资源</h3>
		<ul class="resource-list">${resources}</ul>`;
}

function renderTracePanel(): string {
	const list =
		traceList
			.map(
				trace =>
					`<li class="trace-row ${traceDetail?.id === trace.id ? "active" : ""}">
						<input type="checkbox" data-compare="${esc(trace.id)}" ${compareSelection.includes(trace.id) ? "checked" : ""}/>
						<button class="trace-open" data-trace="${esc(trace.id)}">${esc(trace.id.slice(0, 12))} · ${esc(trace.status)} · ${new Date(trace.startedAt).toLocaleTimeString()} · ${trace.requestCount} request(s)</button>
					</li>`,
			)
			.join("") ||
		`<li class="empty">暂无轨迹${state.resourcesEnabled ? "" : "（轨迹未开启，可在运行时面板开启）"}</li>`;
	return `<p class="project-summary">仅显示本会话、最新 20 条；列表不含请求体</p>
		<div class="task-actions">
			<button id="load-traces">刷新列表</button>
			<button id="compare-traces" ${compareSelection.length === 2 ? "" : "disabled"}>对比选中两条</button>
		</div>
		<ul class="trace-list">${list}</ul>
		${traceDetail ? `<pre class="trace-detail">${esc(JSON.stringify(traceDetail.requests, null, 2)).slice(0, 20_000)}\n\n${esc(traceDetail.notes.join("\n"))}</pre>` : ""}
		${traceCompareResult ? `<pre class="trace-detail">${esc(traceCompareResult.diff)}${traceCompareResult.truncated ? "\n（存在截断：比较仅覆盖保留部分）" : ""}</pre>` : ""}`;
}

function renderTaskFragments(task: ProjectTaskWire): string {
	if (!task.fragments?.length) return "";
	return `<div class="task-fragments">
		<strong>任务片段</strong>
		<ol>${task.fragments
			.map(
				(fragment, index) => `<li>
			<button id="fragment-${esc(JSON.stringify([task.id, fragment.session.presetId, fragment.session.sessionId, fragment.sourceId]))}" class="fragment-open" data-open-fragment="${esc(task.id)}" data-fragment-index="${index}" ${control ? "" : "disabled"}>
				<span>${roleLabel(fragment.role)} · ${esc(new Date(fragment.at).toLocaleString())}</span>
				<span>${esc(fragment.snippet)}</span>
			</button>
			${control ? `<button data-remove-fragment="${esc(task.id)}" data-fragment-index="${index}" aria-label="移除片段 ${index + 1}" ${projectWriteDisabled()}>移除</button>` : ""}
		</li>`,
			)
			.join("")}</ol>
	</div>`;
}

function presetLabel(presetId: string): string {
	return state.presets.find(preset => preset.id === presetId)?.label || presetId;
}

function renderAcceptance(task: ProjectTaskWire): string {
	return `<div class="task-criteria"><strong>验收条件</strong>
		<ul>${task.acceptance.map(item => `<li>${esc(item)}</li>`).join("")}</ul>
	</div>`;
}

function taskSessionTitle(key: ProjectTaskWire["sessions"][number]): string {
	return state.sessions.find(item => sameSession(item.key, key))?.title || key.title || "关联会话";
}

function renderTaskSessions(task: ProjectTaskWire): string {
	if (!task.sessions.length) return "";
	return `<div class="task-meta">关联会话 ${task.sessions.length}</div>
		${task.sessions
			.map(
				(key, index) => `<div class="task-actions">
			<button id="task-session-${esc(task.id)}-${index}" data-task-session="${esc(key.sessionId)}" data-linked-task="${esc(task.id)}" data-link-index="${index}" ${canSend() ? "" : "disabled"}>
				${esc(taskSessionTitle(key))} · ${esc(presetLabel(key.presetId))}
			</button>
			${control ? `<button data-task="${esc(task.id)}" data-action="unlink" data-link-index="${index}" ${projectWriteDisabled()} aria-label="解除关联：${esc(taskSessionTitle(key))}">解除关联</button>` : ""}
		</div>`,
			)
			.join("")}`;
}

function taskStartKey(task: ProjectTaskWire): string {
	return JSON.stringify([state.projectId, task.id]);
}

function renderTaskPrimary(task: ProjectTaskWire): string {
	if (task.stage === "done") return "";
	const key = taskStartKey(task);
	const linked = task.sessions.at(-1);
	const retry = unlinkedTaskSessions.has(key);
	const unclear = unclearTaskStarts.has(key);
	if (!linked && (task.waiting || task.stage === "review")) return "";
	const blocked = linked && linked.presetId === state.session?.presetId ? isRunning(state) : presetSwitchBlocked();
	const disabled =
		!canSend() || switchingSession || taskStartPending || blocked || (!linked && projectWriteDisabled());
	const label = linked ? "继续任务" : retry ? "重试关联会话" : unclear ? "请检查新会话是否已创建" : "开始任务";
	return `<div class="task-primary"><button class="primary" data-task-primary="${esc(task.id)}" ${disabled || (unclear && !linked) ? "disabled" : ""}>${label}</button></div>`;
}

function renderProjectTask(task: ProjectTaskWire): string {
	const evidence = task.evidence.at(-1);
	const disabled = projectWriteDisabled();
	const done = task.stage === "done";
	return `<li class="project-task stage-${esc(projectStageClass(task.stage))}" data-project-task="${esc(task.id)}">
		<div class="task-head">
			<strong>${esc(taskLabel(task))}</strong>
			<span class="badge">${stageLabel(task.stage)}</span>
			${task.focused && !done ? `<span class="badge focus">关注</span>` : ""}
		</div>
		${task.waiting && !done ? `<div class="task-waiting">${esc(waitingLabels[task.waiting.kind])} · ${esc(task.waiting.reason)}</div>` : ""}
		${!done && task.nextStep ? `<p class="task-next-step"><strong>下一步</strong> ${esc(task.nextStep)}</p>` : ""}
		${renderTaskPrimary(task)}
		${task.description ? `<p class="task-description">${esc(task.description)}</p>` : ""}
		${task.acceptance.length ? renderAcceptance(task) : ""}
		${renderTaskSessions(task)}
		${renderTaskFragments(task)}
		${evidence ? `<div class="task-meta">依据（${evidence.kind}）：${esc(evidence.summary)}</div>` : ""}
		<div class="task-actions">
			${
				control &&
				(previewSession ?? state.session) &&
				!task.sessions.some(link => sameSession(link, previewSession ?? state.session))
					? `<button data-task="${esc(task.id)}" data-action="link" ${disabled}>关联正在查看的会话</button>`
					: ""
			}
			<button data-task="${esc(task.id)}" data-action="edit" ${disabled}>编辑</button>
			${
				done
					? ""
					: `
				<button data-task="${esc(task.id)}" data-action="focus" ${disabled}>${task.focused ? "取消关注" : "关注"}</button>
				<button data-task="${esc(task.id)}" data-action="waiting" ${disabled}>${task.waiting ? "修改等待原因" : "设置等待"}</button>
				${task.waiting ? `<button data-task="${esc(task.id)}" data-action="clear-waiting" ${disabled}>结束等待</button>` : ""}
				${task.stage !== "active" ? `<button data-task="${esc(task.id)}" data-action="active" ${disabled}>${task.stage === "review" ? "退回修改" : "仅标为进行中"}</button>` : ""}
				${task.stage === "active" ? `<button data-task="${esc(task.id)}" data-action="queued" ${disabled}>放回排队</button>` : ""}
				${task.stage !== "review" ? `<button data-task="${esc(task.id)}" data-action="review" ${disabled}>送审</button>` : ""}
				<button data-task="${esc(task.id)}" data-action="accept" ${disabled}>验收</button>`
			}
		</div>
	</li>`;
}

function projectStageClass(stage: ProjectTaskWire["stage"]): string {
	// A corrupt/forward-compatible record must not smuggle markup into a class name.
	return stage === "queued" || stage === "active" || stage === "review" || stage === "done" ? stage : "queued";
}

function stageLabel(stage: ProjectTaskWire["stage"]): string {
	switch (stage) {
		case "queued":
			return "排队";
		case "active":
			return "进行中";
		case "review":
			return "待评审";
		default:
			return "已完成";
	}
}

async function saveProject(command: ProjectApplyCommandWire): Promise<CommandResult | undefined> {
	if (projectWriteDisabled()) return;
	const built = projectApplyCommand(state, command, { controllerId, commandId: `project-apply-${nextCommandId()}` });
	if (!built) return;
	projectSaving = true;
	render();
	try {
		const result = await awaitCommand(built);
		const project = result?.ok ? (result.data?.project as WorkbenchState["project"]) : undefined;
		if (project && project.revision >= (state.project?.revision ?? 0)) state = { ...state, project };
		if (result?.code === "conflict") reloadProject();
		return result;
	} finally {
		projectSaving = false;
	}
}

async function applyProject(command: ProjectApplyCommandWire, form?: TaskForm): Promise<void> {
	if (projectWriteDisabled()) return;
	projectFeedback = undefined;
	const result = await saveProject(command);
	if (result?.ok) {
		if (form === taskForm) taskForm = undefined;
		projectFeedback = { text: command.type === "accept" ? "已验收，依据已保存" : "任务已更新" };
		if (command.type === "create") {
			selectedTask = undefined;
			expandedTaskGroups.add("queued");
		}
	} else {
		projectFeedback = {
			error: true,
			text:
				result?.code === "conflict"
					? "项目记录已变化，正在重新读取。请核对后重试，已填内容会保留。"
					: (result?.message ?? "未收到保存结果，请重新读取任务后核对。"),
		};
	}
	render();
}

function showTaskForm(form: TaskForm): void {
	taskForm = form;
	projectFeedback = undefined;
	render();
	appRoot.querySelector<HTMLElement>("#task-form input, #task-form textarea, #task-form select")?.focus();
}

function submitTaskForm(form: TaskForm): void {
	if (form.type === "accept") {
		if (form.summary.trim())
			void applyProject(
				{ type: "accept", taskId: form.taskId, evidence: { kind: "user", summary: form.summary.trim() } },
				form,
			);
	} else if (form.type === "waiting") {
		if (form.reason.trim())
			void applyProject(
				{ type: "waiting", taskId: form.taskId, waiting: { kind: form.kind, reason: form.reason.trim() } },
				form,
			);
	} else if (form.title.trim()) {
		const fields = {
			title: form.title.trim(),
			description: form.description.trim(),
			nextStep: form.nextStep.trim(),
			acceptance: form.acceptance
				.split("\n")
				.map(line => line.trim())
				.filter(Boolean),
		};
		if (form.type === "create")
			void applyProject({ type: "create", ...fields, description: fields.description || undefined }, form);
		else if (form.taskId) void applyProject({ type: "update", taskId: form.taskId, ...fields }, form);
	}
}

function renderEntry(entry: TranscriptEntry, focus?: TranscriptPage["focus"], offerFragment = false): string {
	const focused = focus?.entryId === entry.id;
	const fragmentFocused = focus?.sourceId !== undefined && focus.sourceId === entry.sourceId;
	const attach =
		offerFragment && control && entry.sourceId && state.project?.tasks.length
			? `<button class="fragment-attach" data-attach-fragment="${esc(entry.sourceId)}" ${fragmentBusy ? "disabled" : ""}>添加到任务</button>`
			: "";
	const fork =
		offerFragment && entry.forkable && entry.sourceId && canSend()
			? `<button type="button" data-fork-source="${esc(entry.sourceId)}" ${switchingSession || presetSwitchBlocked() ? "disabled" : ""}>从此回复分支</button>`
			: "";
	const truncated = entry.truncated ? `<span class="badge">已截断</span>` : "";
	const matched = focus && focused && focus.start < focus.end;
	const plain = `<pre class="entry-text">${matched ? highlighted(entry.text, focus.start, focus.end) : esc(entry.text)}</pre>`;
	let body = plain;
	if (entry.role === "assistant" && !entry.streaming && !matched)
		body = `<div class="entry-text markdown">${renderMarkdown(entry.text)}</div>`;
	return `<article data-entry-id="${esc(entry.id)}" tabindex="-1" class="entry role-${entry.role}${entry.error ? " is-error" : ""}${fragmentFocused ? " entry-focused" : ""}">
		<div class="entry-head"><span class="role">${roleLabel(entry.role)}</span>${truncated}<time>${new Date(entry.at || Date.now()).toLocaleTimeString()}</time>${attach}${fork}</div>
		${body}
	</article>`;
}

function roleLabel(role: TranscriptEntry["role"]): string {
	switch (role) {
		case "user":
			return "你";
		case "assistant":
			return "助手";
		case "tool":
			return "工具";
		case "notice":
			return "提示";
		default:
			// Unknown roles come from newer servers; render the value as text.
			return esc(typeof role === "string" ? role : "未知");
	}
}

const APPROVAL_INLINE_DIFF_LINES = 8;

function renderApprovalDiff(lines: string[], id: string): string {
	const text = lines
		.map(line => {
			const style = line.startsWith("+")
				? "approval-diff-add"
				: line.startsWith("-")
					? "approval-diff-remove"
					: line.startsWith("@@ ")
						? "approval-diff-range"
						: "";
			return style ? `<span class="${style}">${esc(line)}</span>` : esc(line);
		})
		.join("\n");
	return `<pre class="approval-diff" id="${esc(id)}">${text}</pre>`;
}

function renderFileApproval(preview: FileApprovalPreview, id: string): string {
	const operation = {
		create: "创建文件",
		overwrite: "覆盖文件",
		replace: preview.replaceAll ? "替换全部匹配片段" : "替换一个匹配片段",
	}[preview.operation];
	const counts =
		preview.addedLines !== undefined && preview.removedLines !== undefined
			? `<p class="approval-counts">${preview.replaceAll ? "每个匹配片段 · " : ""}新增 ${preview.addedLines} 行 · 删除 ${preview.removedLines} 行</p>`
			: "";
	const lines = preview.diff.replace(/\n$/, "").split("\n");
	const firstHunk = lines.findIndex(line => line.startsWith("@@ "));
	const diff = lines.slice(Math.max(0, firstHunk));
	const rest = diff.slice(APPROVAL_INLINE_DIFF_LINES);
	return `<h3>允许${operation}？</h3>
		<p class="approval-target"><code>${esc(preview.target)}</code></p>
		${counts}
		${preview.operation === "replace" && firstHunk >= 0 ? '<p class="approval-counts">差异行号相对于匹配片段。</p>' : ""}
		${preview.truncated ? '<p class="approval-warning">差异预览不完整，未展示的内容也属于本次操作。</p>' : ""}
		${preview.redacted ? '<p class="approval-warning">预览中的敏感内容已遮盖。</p>' : ""}
		${preview.hiddenControls ? '<p class="approval-warning">预览中有不可见字符已省略。</p>' : ""}
		${preview.diff ? renderApprovalDiff(diff.slice(0, APPROVAL_INLINE_DIFF_LINES), `${id}-preview`) : ""}
		${
			rest.length
				? `<details class="approval-details" id="${esc(id)}">
					<summary id="${esc(id)}-toggle">查看其余 ${rest.length} 行</summary>
					${renderApprovalDiff(rest, `${id}-more`)}
				</details>`
				: ""
		}`;
}

function renderInteraction(pending: WorkbenchState["pending"][number]): string {
	const filePreview = pending.kind === "approval" ? pending.filePreview : undefined;
	const title = filePreview
		? renderFileApproval(filePreview, `approval-details-${pending.scope.generation}-${pending.requestId}`)
		: `<h3>${esc(pending.title)}</h3>${pending.detail ? `<pre>${esc(pending.detail)}</pre>` : ""}`;
	const request = `data-request="${esc(pending.requestId)}"`;
	const target = `id="interaction-${esc(pending.requestId)}" tabindex="-1"`;
	if (pending.kind === "question") {
		const options = (pending.options ?? [])
			.map(
				option =>
					`<button data-answer="option" data-value="${esc(option.value)}" ${request}>${esc(option.label)}</button>`,
			)
			.join("");
		return `<div class="interaction" ${target}>${title}<div class="interaction-actions">${options}
			<input id="answer-${esc(pending.requestId)}" class="free-answer" ${request} value="${esc(answerDrafts.get(pending.requestId) ?? "")}" placeholder="或输入自己的回答" />
			<button data-answer="free" ${request}>回答</button>
			<button data-answer="cancel" ${request}>取消</button></div></div>`;
	}
	const decisions =
		pending.kind === "approval"
			? [
					{ value: "once", label: "仅本次" },
					{ value: "session", label: filePreview ? "本会话允许完全相同的请求" : "本会话" },
					{ value: "deny", label: "拒绝" },
				]
			: [
					{ value: "once", label: "仅本次" },
					{ value: "run", label: "本次运行" },
					{ value: "deny", label: "拒绝" },
				];
	return `<div class="interaction${filePreview ? " file-approval" : ""}" ${target}>${title}<div class="interaction-actions">${decisions
		.map(decision => `<button data-decision="${decision.value}" ${request}>${decision.label}</button>`)
		.join("")}</div>${
		filePreview ? '<p class="approval-scope">开始处理你的下一条消息时，本会话许可会失效。</p>' : ""
	}</div>`;
}

function manualCommand(partial: Record<string, unknown>, prefix = ""): GuiCommand {
	return { v: 1, commandId: prefix + nextCommandId(), controllerId, ...partial } as GuiCommand;
}

function awaitCommand(command: GuiCommand, timeoutMs = 20_000): Promise<CommandResult | undefined> {
	const result = new Promise<CommandResult | undefined>(resolve => {
		const timeout = setTimeout(() => {
			pendingResults.delete(command.commandId);
			resolve(undefined);
		}, timeoutMs);
		pendingResults.set(command.commandId, reply => {
			clearTimeout(timeout);
			resolve(reply);
		});
		if (!send(command)) {
			clearTimeout(timeout);
			pendingResults.delete(command.commandId);
			resolve(undefined);
		}
	});
	return result;
}

async function requestMemory(command?: ProjectMemoryCommand): Promise<void> {
	const projectId = state.projectId;
	const revision = memory?.revision;
	if (!projectId || !canSend() || memoryPending || (command && revision === undefined)) return;
	const target = { kind: "workspace", projectId };
	memoryPending = true;
	memoryFeedback = undefined;
	render();
	const reply = await awaitCommand(
		manualCommand(
			command
				? { type: "memory.apply", target, command, expectedRevision: revision }
				: { type: "memory.read", target },
			"memory-",
		),
	);
	if (projectId !== state.projectId) return;
	memoryPending = false;
	if (!reply?.ok || !reply.data?.memory) {
		memoryFeedback = { error: true, text: reply?.message ?? "未收到项目记忆结果，请重新读取。" };
		render();
		return;
	}
	memory = reply.data.memory as ProjectMemorySnapshot;
	if (command?.type === "save" || command?.type === "edit") {
		memoryDraft = "";
		memoryEditingId = undefined;
	}
	if (memoryEditingId && !memory.entries.some(entry => entry.id === memoryEditingId)) {
		memoryEditingId = undefined;
		memoryDraft = "";
	}
	if (command?.type === "setMode") memoryFeedback = { text: `已切换为${memoryModes[memory.mode][0]}。` };
	render();
}

function refreshMemoryPanel(): void {
	if (memoryView === "personal") void requestPersonalMemory();
	else void requestMemory();
}

type PersonalChange =
	| { type: "personal.save"; document: PersonalMemoryKind; text: string; revision: string }
	| { type: "personal.access"; destinationId: string; allow: boolean };

async function requestPersonalMemory(change?: PersonalChange): Promise<void> {
	const target = state.runtime?.scope;
	if (!target || !canSend() || personalRequestId) return;
	const request = manualCommand({ type: "personal.read", ...change, target }, "personal-");
	personalRequestId = request.commandId;
	if (change) personalFeedback = undefined;
	render();
	const reply = await awaitCommand(request);
	if (personalRequestId !== request.commandId) return;
	personalRequestId = undefined;
	if (!reply?.ok || !reply.data?.personal) {
		personalFeedback = { error: true, text: reply?.message ?? "未收到个人记忆结果，请重新读取。" };
	} else {
		personalMemory = reply.data.personal as PersonalMemoryView;
		if (change?.type === "personal.save") {
			delete personalDrafts[change.document];
			personalFeedback = { text: "已保存到本机。" };
		} else if (change?.type === "personal.access") {
			personalConsentId = undefined;
			personalFeedback = { text: change.allow ? "已允许当前模型服务使用。" : "已撤回当前模型服务的使用授权。" };
		}
	}
	render();
}

function bindPersonalMemoryPanel(): void {
	appRoot.querySelector("#reload-personal")?.addEventListener("click", () => void requestPersonalMemory());
	appRoot.querySelector("#personal-confirm")?.addEventListener("click", () => {
		personalConsentId = personalMemory?.destination?.id;
		render();
	});
	appRoot.querySelector("#personal-cancel")?.addEventListener("click", () => {
		personalConsentId = undefined;
		render();
	});
	appRoot.querySelector("#personal-enable")?.addEventListener("click", () => {
		if (personalConsentId)
			void requestPersonalMemory({ type: "personal.access", destinationId: personalConsentId, allow: true });
	});
	appRoot.querySelector("#personal-revoke")?.addEventListener("click", () => {
		const destinationId = personalMemory?.destination?.id;
		if (destinationId) void requestPersonalMemory({ type: "personal.access", destinationId, allow: false });
	});
	for (const kind of PERSONAL_MEMORY_KINDS) {
		appRoot.querySelector(`[data-personal-form="${kind}"]`)?.addEventListener("submit", event => {
			event.preventDefault();
			const draft = personalDrafts[kind];
			if (!composing && draft) void requestPersonalMemory({ type: "personal.save", document: kind, ...draft });
		});
		appRoot.querySelector(`[data-personal-reset="${kind}"]`)?.addEventListener("click", () => {
			delete personalDrafts[kind];
			render();
		});
	}
}

function bindMemoryPanel(): void {
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-memory-view]")) {
		button.addEventListener("click", () => {
			memoryView = button.dataset.memoryView === "personal" ? "personal" : "project";
			personalConsentId = undefined;
			refreshMemoryPanel();
			render();
		});
	}
	if (memoryView === "personal") {
		bindPersonalMemoryPanel();
		return;
	}
	appRoot.querySelector("#reload-memory")?.addEventListener("click", () => void requestMemory());
	appRoot.querySelector("#export-project-memory")?.addEventListener("click", () => {
		if (!memory?.entries.length) return;
		const markdown =
			["# 项目记忆", ...memory.entries.map(entry => `- ${entry.text.replace(/\r?\n/g, "\n  ")}`)].join("\n\n") +
			"\n";
		const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
		const link = document.createElement("a");
		link.href = url;
		link.download = "MEMORY.md";
		link.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	});
	const modeSelect = appRoot.querySelector<HTMLSelectElement>("#memory-mode");
	modeSelect?.addEventListener("change", () => {
		const mode = PROJECT_MEMORY_MODES.find(value => value === modeSelect.value);
		if (mode) void requestMemory({ type: "setMode", mode });
	});
	appRoot.querySelector("#memory-form")?.addEventListener("submit", event => {
		event.preventDefault();
		if (composing) return;
		const text = memoryDraft.trim();
		if (text)
			void requestMemory(memoryEditingId ? { type: "edit", id: memoryEditingId, text } : { type: "save", text });
	});
	appRoot.querySelector("#cancel-memory-edit")?.addEventListener("click", () => {
		memoryDraft = "";
		memoryEditingId = undefined;
		render();
	});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-memory-action]")) {
		button.addEventListener("click", () => {
			const { memoryId: id, memoryAction: action } = button.dataset;
			if (!id) return;
			if (action === "edit") {
				const entry = memory?.entries.find(item => item.id === id);
				if (!entry) return;
				memoryDraft = entry.text;
				memoryEditingId = id;
				render();
				appRoot.querySelector<HTMLElement>("#memory-draft")?.focus();
			} else if (action === "approve" || action === "reject" || action === "forget") {
				if (action === "forget" && !window.confirm("移除这条项目记忆？")) return;
				void requestMemory({ type: action, id });
			}
		});
	}
}

async function readJobLog(id: string, opener = `job-log-${id}`): Promise<void> {
	const projectId = state.projectId;
	if (!projectId || !canSend()) return;
	const previous = jobLog?.id === id ? jobLog : undefined;
	const reading = { id, text: previous?.text, truncated: previous?.truncated, loading: true };
	jobLog = reading;
	if (activePanel !== "jobs") panelOpener = opener;
	activePanel = "jobs";
	render();
	const result = await awaitCommand(
		manualCommand({ type: "jobs.output", target: { kind: "workspace", projectId }, jobId: id }),
	);
	if (jobLog !== reading || activePanel !== "jobs") return;
	jobLog = result?.ok
		? { id, loading: false, text: String(result.data?.text ?? ""), truncated: result.data?.truncated === true }
		: { ...reading, loading: false, error: result?.message ?? "日志读取未完成，请重试。" };
	render();
}

async function stopJob(id: string): Promise<void> {
	const projectId = state.projectId;
	if (!projectId || !canSend() || stoppingJobs.has(id)) return;
	stoppingJobs.add(id);
	render();
	const result = await awaitCommand(
		manualCommand({ type: "jobs.stop", target: { kind: "workspace", projectId }, jobId: id }),
	);
	if (!stoppingJobs.delete(id)) return;
	if (!result?.ok) {
		if (!result) pushNotice("warning", "停止结果未确认，请检查后台任务状态。");
		else render();
		return;
	}
	if (activePanel === "jobs" && jobLog?.id === id) await readJobLog(id);
	else render();
}

async function loadTraces(): Promise<void> {
	if (!state.projectId) return;
	const result = await awaitCommand(
		manualCommand({ type: "traces.list", target: { kind: "workspace", projectId: state.projectId } }),
	);
	if (result?.ok) traceList = (result.data as { traces?: TraceSummaryWire[] }).traces ?? [];
	else if (result) pushNotice("error", result.message ?? "轨迹读取失败");
	render();
}

async function openTrace(id: string): Promise<void> {
	if (!state.projectId) return;
	const result = await awaitCommand(
		manualCommand({ type: "traces.read", target: { kind: "workspace", projectId: state.projectId }, traceId: id }),
	);
	if (result?.ok) traceDetail = (result.data as { trace?: TraceDetailWire }).trace;
	else if (result) pushNotice("error", result.message ?? "轨迹读取失败");
	render();
}

async function compareTraces(): Promise<void> {
	if (!state.projectId || compareSelection.length !== 2) return;
	const [left, right] = compareSelection;
	const result = await awaitCommand(
		manualCommand({
			type: "traces.compare",
			target: { kind: "workspace", projectId: state.projectId },
			left: left ?? "",
			right: right ?? "",
		}),
	);
	if (result?.ok) traceCompareResult = (result.data as { comparison?: TraceCompareWire }).comparison;
	else if (result) pushNotice("error", result.message ?? "轨迹对比失败");
	render();
}

function sideChatKey(): string | undefined {
	if (!state.session) return;
	return JSON.stringify([state.projectId, state.session.presetId, state.session.sessionId, sideChannelId]);
}

function sideChatView(): SideChatView | undefined {
	const key = sideChatKey();
	if (!key) return;
	let view = sideChats.get(key);
	if (!view) {
		view = { draft: "", items: [] };
		sideChats.set(key, view);
	}
	return view;
}

function updateSideWork(view: SideChatView, channelId: string, work: SideChatWorkWire): boolean {
	if (work.channelId !== channelId || !Object.hasOwn(sideWorkLabels, work.status)) return false;
	const entry = view.items.find(item => item.role === "work" && item.work.id === work.id);
	if (!entry) {
		view.items.push({ role: "work", work });
		return true;
	}
	if (entry.role !== "work") return false;
	const previous = entry.work;
	if (previous.status !== "queued" && previous.status !== "running") return false;
	if (previous.status === "running" && work.status === "queued") return false;
	if (previous.status === work.status && previous.replyText === work.replyText) return false;
	entry.work = work;
	return true;
}

function resetSideWorkPoll(): void {
	if (sidePoll?.timer !== undefined) clearTimeout(sidePoll.timer);
	sidePoll = undefined;
}

function syncSideWorkPoll(): void {
	const scope = state.runtime?.scope;
	if (activePanel !== "sidechat" || !scope || !canSend() || switchingSession) {
		resetSideWorkPoll();
		return;
	}
	const view = sideChatView();
	if (!view) return;
	const key = JSON.stringify([state.epoch, scope.generation, sideChatKey()]);
	const firstRead = sidePoll?.key !== key;
	if (firstRead) {
		resetSideWorkPoll();
		sidePoll = { key, scope, channelId: sideChannelId, view };
	}
	const poll = sidePoll;
	if (!poll || poll.reading || poll.timer !== undefined) return;
	const pending = view.items.some(
		item => item.role === "work" && (item.work.status === "queued" || item.work.status === "running"),
	);
	if (firstRead || pending) {
		poll.timer = setTimeout(() => void readSideWork(poll), firstRead ? 0 : 1_200);
	}
}

async function readSideWork(poll: SideChatPoll): Promise<void> {
	poll.timer = undefined;
	if (sidePoll !== poll || !canSend()) return;
	poll.reading = true;
	const soulWrite = poll.view.soulWrite;
	const savingSoul = soulWrite?.pending;
	const result = await awaitCommand(
		manualCommand({ type: "sidechat.work", target: poll.scope, channelId: poll.channelId }, "sidechat-"),
	);
	if (sidePoll !== poll) return;
	poll.reading = false;
	const works = result?.ok
		? (result.data as { sidechatWork?: SideChatWorkWire[] } | undefined)?.sidechatWork
		: undefined;
	let changed = false;
	const soul = result?.ok ? result.data?.sidechatSoul : undefined;
	if (!savingSoul && poll.view.soulWrite === soulWrite && isChatSoul(soul) && poll.view.soul !== soul) {
		poll.view.soul = soul;
		changed = true;
	}
	for (const work of works ?? []) {
		if (updateSideWork(poll.view, poll.channelId, work)) changed = true;
	}
	if (changed) render();
	else syncSideWorkPoll();
}

async function setSideSoul(soul: string): Promise<void> {
	const view = sideChatView();
	const scope = state.runtime?.scope;
	if (!isChatSoul(soul) || !view?.soul || !scope || !canSend() || switchingSession || sideRequest) return;
	if (view.soul === soul || view.soulWrite?.pending) return;
	const write = { pending: true };
	view.soulWrite = write;
	view.soulError = undefined;
	render();
	const result = await awaitCommand(
		manualCommand({ type: "sidechat.soul.set", target: scope, channelId: sideChannelId, soul }, "sidechat-"),
	);
	write.pending = false;
	const saved = result?.ok ? result.data?.sidechatSoul : undefined;
	if (isChatSoul(saved)) view.soul = saved;
	else {
		view.soulError = result?.message ?? "说话风格未确认，请重试。";
		if (sidePoll?.view === view) resetSideWorkPoll();
	}
	render();
}

async function sendSideChat(text: string): Promise<void> {
	const view = sideChatView();
	const scope = state.runtime?.scope;
	if (!view || !scope || !canSend() || switchingSession || !text.trim() || sideRequest || view.soulWrite?.pending)
		return;
	const original = view.draft;
	const request = { scope, channelId: sideChannelId, view, stopping: false };
	sideRequest = request;
	view.error = undefined;
	render();
	const result = await awaitCommand(
		manualCommand(
			{ type: "sidechat.submit", target: scope, channelId: request.channelId, prompt: text },
			"sidechat-",
		),
		120_000,
	);
	if (sideRequest !== request) return;
	sideRequest = undefined;
	const reply = result?.ok ? (result.data as { sidechat?: SideChatReplyWire } | undefined)?.sidechat : undefined;
	if (reply) {
		view.items.push({ role: "user", text }, { role: "assistant", text: reply.replyText });
		if (reply.work) updateSideWork(view, request.channelId, reply.work);
		if (view.draft === original) view.draft = "";
	} else {
		view.error = result?.message ?? "聊天结果未确认，原文已保留。";
		if (!result && sidePoll?.view === view) resetSideWorkPoll();
	}
	render();
}

async function stopSideChat(): Promise<void> {
	const request = sideRequest;
	if (!request || request.stopping || !canSend()) return;
	request.stopping = true;
	render();
	const result = await awaitCommand(
		manualCommand({ type: "sidechat.stop", target: request.scope, channelId: request.channelId }, "sidechat-"),
	);
	if (sideRequest === request && !result?.ok) {
		request.stopping = false;
		request.view.error = result?.message ?? "停止结果未确认。";
	}
	render();
}

function insertSideChatReply(): void {
	if (switchingSession) return;
	const last = sideChatView()?.items.findLast(item => item.role === "assistant");
	if (!last || last.role === "work") return;
	const start = Math.min(mainSelection?.[0] ?? draft.length, draft.length);
	const before = draft.slice(0, start);
	const insert = `${before && !/\s$/.test(before) ? "\n\n" : ""}${last.text}`;
	const after = draft.slice(start);
	draft = before + insert + (after && !/^\s/.test(after) ? "\n\n" : "") + after;
	draftDirty = true;
	scheduleDraftSave();
	activePanel = undefined;
	render();
	const textarea = appRoot.querySelector<HTMLTextAreaElement>("#draft");
	textarea?.focus();
	textarea?.setSelectionRange?.(start + insert.length, start + insert.length);
}

function closeSearch(): void {
	searchOpen = false;
	if (searchSession) searchQuery = "";
	searchSession = undefined;
	searchVersion++;
	searchRequest = undefined;
	searchLoading = false;
	if (searchTimer) clearTimeout(searchTimer);
}

function findInSession(): void {
	if (!state.session || !canSend() || previewSession || activePanel || activeDrawer()) return;
	if (!sameSession(searchSession, state.session)) updateSearch("", state.session);
	appRoot.querySelector<HTMLInputElement>("#conversation-search")?.focus();
}

function requestSearch(cursor?: string): void {
	if (!searchOpen || !state.projectId || !canSend()) return;
	const commandId = `navigation-${nextCommandId()}`;
	searchRequest = { id: commandId, more: cursor !== undefined };
	searchLoading = true;
	searchError = undefined;
	const command = {
		v: 1,
		commandId,
		controllerId,
		type: "sessions.search",
		target: { kind: "workspace", projectId: state.projectId },
		query: searchQuery.trim(),
		cursor,
		session: searchSession,
	} satisfies GuiCommand;
	void awaitCommand(command, 120_000).then(result => {
		if (!result && searchRequest?.id === commandId)
			handleResult({ commandId, ok: false, code: "timeout", message: "未收到搜索结果，请重试" });
	});
	render();
}

function updateSearch(value: string, session?: SessionKey): void {
	navigationVersion++;
	closeSearch();
	searchQuery = value;
	searchSession = session;
	previewCommand = undefined;
	searchResult = undefined;
	searchError = undefined;
	searchOpen = session !== undefined;
	if (value.trim()) {
		searchOpen = true;
		searchLoading = true;
		const version = searchVersion;
		searchTimer = setTimeout(() => {
			if (version !== searchVersion) return;
			if (!canSend()) {
				searchLoading = false;
				searchError = "连接尚未就绪，请重试";
				render();
			} else requestSearch();
		}, 250);
	}
	render();
}

function cancelTaskFragmentRead(): void {
	if (previewCommand?.returnToTask) previewCommand = undefined;
}

function closePreview(): void {
	navigationVersion++;
	previewCommand = undefined;
	previewSession = undefined;
	previewPage = undefined;
	previewTitle = undefined;
	taskReadingPosition = undefined;
	fragmentSelection = undefined;
	fragmentFeedback = undefined;
}

function openPreview(
	session: SessionKey,
	options: {
		match?: TranscriptMatch;
		sourceId?: string;
		title?: string;
		direction?: "older" | "newer";
		returnToTask?: TaskReadingPosition;
	} = {},
): void {
	if (!state.projectId || state.status !== "open" || !control) return;
	if (!options.direction)
		previewOpener = searchOpen && searchSession ? "find-in-session" : document.activeElement?.id || previewOpener;
	navigationVersion++;
	const commandId = `navigation-${nextCommandId()}`;
	const cursor =
		options.direction === "older"
			? previewPage?.cursor
			: options.direction === "newer"
				? previewPage?.newerCursor
				: undefined;
	if (options.direction && (!cursor || previewCommand)) return;
	previewCommand = {
		id: commandId,
		direction: options.direction,
		title: options.title,
		returnToTask: options.returnToTask,
	};
	const command: GuiCommand = {
		v: 1,
		controllerId,
		commandId,
		type: "sessions.read",
		session,
		target: { kind: "workspace", projectId: state.projectId },
		cursor: cursor ?? undefined,
		match: options.match,
		sourceId: options.sourceId,
	};
	void awaitCommand(command, 120_000).then(result => {
		if (!result && previewCommand?.id === commandId)
			handleResult({ commandId, ok: false, code: "timeout", message: "读取原文超时，请重试" });
	});
	if (options.direction) render();
}

async function changeFragment(
	type: "attachFragment" | "detachFragment",
	taskId: string,
	session: SessionKey,
	sourceId: string,
): Promise<void> {
	if (projectWriteDisabled()) return;
	const selection = fragmentSelection;
	fragmentBusy = true;
	fragmentFeedback = undefined;
	render();
	const result = await saveProject({ type, taskId, fragment: { session, sourceId } });
	fragmentBusy = false;
	if (result?.ok) {
		if (fragmentSelection === selection) fragmentSelection = undefined;
		fragmentFeedback = { text: type === "attachFragment" ? "已添加到任务" : "已移除片段" };
	} else {
		fragmentFeedback = { text: result?.message ?? "未收到保存结果，请重新读取任务后再试", error: true };
	}
	render();
}

function taskFragment(button: HTMLButtonElement, taskId: string | undefined): ProjectFragmentWire | undefined {
	return state.project?.tasks.find(task => task.id === taskId)?.fragments?.[Number(button.dataset.fragmentIndex)];
}

function presetSwitchBlocked(): boolean {
	const runtime = state.runtime;
	return !!(
		submitPending ||
		modelChangePending ||
		sideRequest ||
		state.pending.length ||
		(runtime &&
			(runtime.status !== "idle" ||
				runtime.queuedMessages?.length ||
				runtime.goal?.status === "active" ||
				runtime.jobs.some(job => job.status === "running")))
	);
}

async function switchSession(
	key?: SessionKey,
	preset?: string,
	afterSwitch?: (result: CommandResult | undefined) => Promise<void>,
): Promise<boolean | undefined> {
	if (switchingSession || !canSend() || submitPending || modelChangePending || composing) return;
	const presetId = preset ?? (key && key.presetId !== state.session?.presetId ? key.presetId : undefined);
	const blocked = () => (presetId ? presetSwitchBlocked() : isRunning(state));
	if (blocked()) {
		pushNotice("warning", "当前会话仍在运行。可先查看历史，回答结束后再切换。");
		return;
	}
	const version = ++navigationVersion;
	switchingSession = true;
	render();
	try {
		const saved = await flushDraft();
		if (version !== navigationVersion) return;
		if (!saved || !canSend()) {
			pushNotice("warning", "草稿尚未保存，仍在原会话。请保存后重试。");
			return;
		}
		if (blocked()) {
			pushNotice("warning", "当前会话仍在运行或等待处理，请结束后再切换。");
			return;
		}
		const command = presetId
			? presetSelectCommand(state, presetId, context(), key?.sessionId)
			: key
				? activateSessionCommand(state, key, context())
				: newSessionCommand(state, context());
		if (!command) return;
		const result = await awaitCommand(command, presetId ? 260_000 : 120_000);
		if (afterSwitch) await afterSwitch(result);
		if (version !== navigationVersion && !presetId && !afterSwitch) return;
		if (result?.ok) {
			closePreview();
			closeSearch();
			sessionMenu = undefined;
			sessionForm = undefined;
			sidebarOpen = false;
		} else if (!result && !afterSwitch) pushNotice("warning", "切换结果未确认，请检查当前会话。");
		return result?.ok;
	} finally {
		switchingSession = false;
		render();
	}
}

function enterTaskChat(): void {
	closePreview();
	activePanel = undefined;
	render();
	appRoot.querySelector<HTMLTextAreaElement>("#draft")?.focus({ preventScroll: true });
}

async function openTaskSession(task: ProjectTaskWire): Promise<void> {
	if (!canSend() || switchingSession || taskStartPending || composing || task.stage === "done") return;
	const linked = task.sessions.at(-1);
	if (linked) {
		if (sameSession(linked, state.session) || (await switchSession(linked))) enterTaskChat();
		return;
	}
	const projectId = state.projectId;
	const key = taskStartKey(task);
	const retry = unlinkedTaskSessions.get(key);
	if (!projectId || task.waiting || task.stage === "review" || unclearTaskStarts.has(key)) return;
	if (projectWriteDisabled() || presetSwitchBlocked()) return;
	taskStartPending = true;
	projectFeedback = undefined;
	render();
	const link = async (session: SessionKey): Promise<boolean> => {
		unlinkedTaskSessions.set(key, session);
		if (state.projectId !== projectId) return false;
		const result = await saveProject({ type: "startSession", taskId: task.id, session });
		if (result?.ok) {
			unlinkedTaskSessions.delete(key);
			return true;
		}
		projectFeedback = {
			error: true,
			text: `会话已创建，但还没有关联任务。${result?.message ? " " + result.message : ""} 可以重试关联，不会另开一条。`,
		};
		return false;
	};
	try {
		if (retry) {
			if ((await link(retry)) && (sameSession(retry, state.session) || (await switchSession(retry))))
				enterTaskChat();
			return;
		}
		let linkedNew = false;
		await switchSession(undefined, undefined, async result => {
			if (!result) {
				unclearTaskStarts.add(key);
				projectFeedback = {
					error: true,
					text: "创建结果未确认。请先检查会话列表，找到新会话后手动关联，避免重复创建。",
				};
				return;
			}
			if (!result.ok) {
				projectFeedback = { error: true, text: result.message ?? "未能创建会话，任务未变更。" };
				return;
			}
			const session = result.data?.session as SessionKey | undefined;
			if (!session?.presetId || !session.sessionId) {
				unclearTaskStarts.add(key);
				projectFeedback = { error: true, text: "未获得新会话编号。请在会话列表核对，再手动关联任务。" };
				return;
			}
			linkedNew = await link(session);
		});
		if (linkedNew) enterTaskChat();
	} finally {
		taskStartPending = false;
		render();
	}
}

function openHit(hit: SessionSearchHit): void {
	openPreview(hit.session, {
		title: hit.title,
		match: { entryId: hit.entryId, revision: hit.revision, query: searchQuery.trim() },
	});
}

function selectSkill(index: number): void {
	const option = currentSkills()[index];
	if (!option) return;
	const prefix = draft.slice(0, skillCursor);
	const rest = draft.slice(skillCursor).replace(/^\S*[ \t]*/, "");
	const completed = `${prefix.slice(0, prefix.indexOf("$"))}$${option.key} `;
	draft = completed + rest;
	skillHidden = true;
	skillExpanded = false;
	draftDirty = true;
	scheduleDraftSave();
	render();
	const textarea = appRoot.querySelector<HTMLTextAreaElement>("#draft");
	textarea?.focus();
	textarea?.setSelectionRange(completed.length, completed.length);
}

function updateSkillCursor(textarea: HTMLTextAreaElement): void {
	skillCursor = textarea.selectionStart;
	skillIndex = 0;
	skillHidden = false;
}

function bindSessionOrganization(): void {
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-manage-session]")) {
		button.addEventListener("click", () => {
			const key = { presetId: button.dataset.managePreset!, sessionId: button.dataset.manageSession! };
			sessionMenu = sameSession(sessionMenu, key) ? undefined : key;
			sessionForm = undefined;
			render();
		});
	}
	for (const [selector, archived] of [
		["#show-recent-sessions", false],
		["#show-archived-sessions", true],
	] as const) {
		appRoot.querySelector(selector)?.addEventListener("click", () => {
			showArchivedSessions = archived;
			sessionMenu = undefined;
			sessionForm = undefined;
			render();
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-session-action]")) {
		button.addEventListener("click", () => {
			const key = sessionMenu;
			if (!key || sessionOrganizationPending || !canSend()) return;
			const item = state.sessions.find(session => sameSession(session.key, key));
			switch (button.dataset.sessionAction) {
				case "continue":
					void switchSession(key);
					break;
				case "rename":
					renameSession(key);
					break;
				case "fork":
					void forkSession(key);
					break;
				case "pin":
					void organizeSession(key, { kind: "pin", pinned: !item?.pinned });
					break;
				case "archive":
					void organizeSession(key, { kind: "archive", archived: !item?.archived });
					break;
				case "delete":
					sessionForm = { kind: "delete" };
					render();
					appRoot.querySelector<HTMLElement>('[data-session-action="cancel"]')?.focus();
					break;
				case "confirm-delete":
					if (sessionForm?.kind === "delete") void organizeSession(key, { kind: "delete", confirmed: true });
					break;
				case "cancel":
					sessionForm = undefined;
					render();
					break;
			}
		});
	}
	const input = appRoot.querySelector<HTMLInputElement>("#session-title-input");
	const updateTitle = () => {
		if (input && sessionForm?.kind === "rename") sessionForm.title = input.value;
	};
	input?.addEventListener("input", updateTitle);
	input?.addEventListener("compositionstart", () => {
		composing = true;
	});
	input?.addEventListener("compositionend", () => {
		composing = false;
		updateTitle();
		if (renderPending) {
			renderPending = false;
			render();
		}
	});
	appRoot.querySelector("#rename-session-form")?.addEventListener("submit", event => {
		event.preventDefault();
		if (composing || !sessionMenu || sessionForm?.kind !== "rename") return;
		const title = sessionForm.title.trim();
		if (title) void organizeSession(sessionMenu, { kind: "rename", title });
	});
}

function bind(): void {
	bindSessionOrganization();
	appRoot.querySelector("#choose-workspace")?.addEventListener("click", () => {
		workspaceDirectoryView = undefined;
		workspaceFeedback = undefined;
		workspacePathInput = state.cwd ?? "";
		openWorkbenchPanel("workspaces", "choose-workspace");
		void browseWorkspace();
	});
	appRoot.querySelector<HTMLInputElement>("#workspace-path")?.addEventListener("input", event => {
		workspacePathInput = (event.currentTarget as HTMLInputElement).value;
	});
	appRoot.querySelector("#workspace-form")?.addEventListener("submit", event => {
		event.preventDefault();
		const path = workspacePathInput.trim();
		if (!path) return;
		const action = (event as SubmitEvent).submitter?.getAttribute("value");
		if (action === "browse") void browseWorkspace(path);
		else void switchWorkspace(path);
	});
	appRoot.querySelector("#settings-model")?.addEventListener("click", () => openModelPicker("settings-model"));
	appRoot.querySelector("#reload-settings")?.addEventListener("click", () => void readOrSaveSettings());
	appRoot.querySelector("#settings-approval")?.addEventListener("change", event => {
		if (settingsDraft)
			settingsDraft.approval = (event.currentTarget as HTMLSelectElement).value === "auto" ? "auto" : "manual";
	});
	appRoot.querySelector("#settings-search-limit")?.addEventListener("input", event => {
		if (settingsDraft) settingsDraft.searchLimit = Number((event.currentTarget as HTMLInputElement).value);
	});
	appRoot.querySelector("#workbench-settings-form")?.addEventListener("submit", event => {
		event.preventDefault();
		if (settingsDraft) void readOrSaveSettings({ ...settingsDraft });
	});
	appRoot.querySelector("#reply-jump")?.addEventListener("click", jumpToReplyActivity);
	appRoot.querySelector("#running-jobs")?.addEventListener("click", () => {
		const job = runningJobs().at(-1);
		if (!job) return;
		void readJobLog(job.id, "running-jobs");
		appRoot.querySelector<HTMLElement>("#close-panel")?.focus({ preventScroll: true });
	});
	appRoot.querySelector("#find-in-session")?.addEventListener("click", findInSession);
	appRoot.querySelector("#toggle-sidebar")?.addEventListener("click", () => {
		sidebarOpen = true;
		render();
	});
	appRoot.querySelector("#close-sidebar")?.addEventListener("click", closeSidebar);
	const transcript = appRoot.querySelector<HTMLElement>(".chat > .transcript");
	transcript?.addEventListener("scroll", () => {
		if (atTranscriptEnd(transcript)) updateNewMessages(false);
	});
	appRoot.querySelector("#latest-message")?.addEventListener("click", () => {
		if (transcript) transcript.scrollTop = transcript.scrollHeight;
		updateNewMessages(false);
	});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-job-output]"))
		button.addEventListener("click", () => {
			void readJobLog(button.dataset.jobOutput!);
			appRoot.querySelector<HTMLElement>("#back-to-job-logs")?.focus({ preventScroll: true });
		});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-job-stop]"))
		button.addEventListener("click", () => void stopJob(button.dataset.jobStop!));
	appRoot.querySelector("#refresh-job-log")?.addEventListener("click", () => {
		if (jobLog) void readJobLog(jobLog.id);
	});
	appRoot.querySelector("#back-to-job-logs")?.addEventListener("click", () => {
		const jobId = jobLog?.id;
		jobLog = undefined;
		render();
		document.getElementById(`job-log-${jobId}`)?.focus({ preventScroll: true });
	});
	const sideInput = appRoot.querySelector<HTMLTextAreaElement>("#side-input");
	const sideView = sideInput ? sideChatView() : undefined;
	if (sideInput) sideInput.value = sideView?.draft ?? "";
	for (const field of appRoot.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
		"#side-input, #memory-draft, [data-personal-draft], .interaction input.free-answer",
	)) {
		const save = () => {
			const kind = PERSONAL_MEMORY_KINDS.find(value => value === field.dataset.personalDraft);
			if (field.id === "memory-draft") memoryDraft = field.value;
			else if (kind && personalMemory)
				personalDrafts[kind] = {
					text: field.value,
					revision: personalDrafts[kind]?.revision ?? personalMemory[kind].revision,
				};
			else if (field.dataset.request) answerDrafts.set(field.dataset.request, field.value);
			else if (sideView) sideView.draft = field.value;
		};
		field.addEventListener("input", save);
		field.addEventListener("compositionstart", () => {
			composing = true;
		});
		field.addEventListener("compositionend", () => {
			composing = false;
			save();
			if (renderPending) {
				renderPending = false;
				render();
			}
		});
	}
	for (const search of appRoot.querySelectorAll<HTMLInputElement>("#session-search, #conversation-search")) {
		const session = search.id === "conversation-search" ? searchSession : undefined;
		const update = () => updateSearch(search.value, session);
		search.addEventListener("input", event => {
			if (!composing && !(event as InputEvent).isComposing) update();
		});
		search.addEventListener("compositionstart", () => {
			composing = true;
		});
		search.addEventListener("compositionend", () => {
			composing = false;
			renderPending = false;
			update();
		});
		search.addEventListener("keydown", event => {
			if (event.isComposing || composing || event.keyCode === 229 || event.key !== "Enter") return;
			event.preventDefault();
			if (!searchQuery.trim()) return;
			if (searchTimer) clearTimeout(searchTimer);
			navigationVersion++;
			searchOpen = true;
			requestSearch();
		});
	}
	appRoot.querySelector("#close-search")?.addEventListener("click", () => {
		const restore = searchSession ? "#draft" : "#session-search";
		closeSearch();
		previewCommand = undefined;
		render();
		appRoot.querySelector<HTMLElement>(restore)?.focus();
	});
	appRoot.querySelector("#search-more")?.addEventListener("click", () => requestSearch(searchResult?.cursor));
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-search-hit]")) {
		button.addEventListener("click", () => {
			const hit = searchResult?.hits[Number(button.dataset.searchHit)];
			if (hit) openHit(hit);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-task-view]")) {
		button.addEventListener("click", () => {
			navigationVersion++;
			cancelTaskFragmentRead();
			selectedTask = button.dataset.taskView || undefined;
			activePanel = "project";
			render();
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-attach-fragment]")) {
		button.addEventListener("click", () => {
			const sourceId = button.dataset.attachFragment;
			const tasks = orderedProjectTasks(state.project);
			const task = tasks.find(item => item.id === selectedTask) ?? tasks[0];
			if (!sourceId || !task) return;
			fragmentSelection = { sourceId, taskId: task.id };
			fragmentFeedback = undefined;
			render();
			appRoot.querySelector<HTMLSelectElement>("#fragment-task")?.focus();
		});
	}
	appRoot.querySelector("#fragment-task")?.addEventListener("change", event => {
		if (fragmentSelection) fragmentSelection.taskId = (event.target as HTMLSelectElement).value;
	});
	appRoot.querySelector("#fragment-form")?.addEventListener("submit", event => {
		event.preventDefault();
		if (fragmentSelection && previewSession)
			void changeFragment("attachFragment", fragmentSelection.taskId, previewSession, fragmentSelection.sourceId);
	});
	appRoot.querySelector("#cancel-fragment")?.addEventListener("click", () => {
		fragmentSelection = undefined;
		render();
	});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-open-fragment]")) {
		button.addEventListener("click", () => {
			const fragment = taskFragment(button, button.dataset.openFragment);
			if (!fragment) return;
			fragmentFeedback = undefined;
			openPreview(fragment.session, {
				sourceId: fragment.sourceId,
				returnToTask: taskPosition(button),
			});
			render();
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-remove-fragment]")) {
		button.addEventListener("click", () => {
			const taskId = button.dataset.removeFragment;
			const fragment = taskFragment(button, taskId);
			if (taskId && fragment) void changeFragment("detachFragment", taskId, fragment.session, fragment.sourceId);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-task-session]")) {
		button.addEventListener("click", () => {
			const task = state.project?.tasks.find(item => item.id === button.dataset.linkedTask);
			const link = task?.sessions[Number(button.dataset.linkIndex)];
			if (!link || !canSend()) return;
			openPreview(
				{ sessionId: link.sessionId, presetId: link.presetId },
				{
					title: taskSessionTitle(link),
					returnToTask: taskPosition(button),
				},
			);
		});
	}
	appRoot.querySelector("#all-tasks")?.addEventListener("click", () => {
		cancelTaskFragmentRead();
		selectedTask = undefined;
		render();
	});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-skill]")) {
		button.addEventListener("click", () => selectSkill(Number(button.dataset.skill)));
	}
	const description = appRoot.querySelector<HTMLDetailsElement>("#skill-description");
	description?.addEventListener("toggle", () => {
		if (description.isConnected) skillExpanded = description.open;
	});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-panel]")) {
		button.addEventListener("click", () => {
			const panel = button.dataset.panel as PanelId;
			if (activePanel === panel) {
				closePanel();
				return;
			}
			openWorkbenchPanel(panel, button.closest(".project-panel") ? undefined : button.id);
		});
	}
	if (activePanel === "memory") bindMemoryPanel();
	appRoot.querySelector("#close-panel")?.addEventListener("click", closePanel);
	appRoot.querySelector("#project-capsule")?.addEventListener("click", () => {
		cancelTaskFragmentRead();
		if (activePanel === "project") {
			closePanel();
			return;
		}
		panelOpener = "project-capsule";
		activePanel = "project";
		render();
		appRoot.querySelector<HTMLElement>("#close-panel")?.focus({ preventScroll: true });
	});
	appRoot.querySelector("#load-traces")?.addEventListener("click", () => void loadTraces());
	appRoot.querySelector("#compare-traces")?.addEventListener("click", () => void compareTraces());
	for (const checkbox of appRoot.querySelectorAll<HTMLInputElement>("[data-compare]")) {
		checkbox.addEventListener("change", () => {
			const id = checkbox.dataset.compare ?? "";
			compareSelection = checkbox.checked
				? [...compareSelection.filter(item => item !== id), id].slice(-2)
				: compareSelection.filter(item => item !== id);
			if (compareSelection.length < 2) traceCompareResult = undefined;
			render();
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-trace]")) {
		button.addEventListener("click", () => void openTrace(button.dataset.trace ?? ""));
	}
	appRoot.querySelector("#choose-model")?.addEventListener("click", () => openModelPicker("choose-model"));
	appRoot.querySelector("#thinking-level")?.addEventListener("change", event => {
		void chooseEffort((event.currentTarget as HTMLSelectElement).value);
	});
	appRoot.querySelector("#traces-toggle")?.addEventListener("change", event => {
		if (!state.runtime) return;
		const enabled = (event.target as HTMLInputElement).checked;
		send(
			manualCommand({
				type: "traces.setEnabled",
				target: state.runtime.scope,
				enabled,
			}),
		);
	});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-revoke-kind]")) {
		button.addEventListener("click", () => {
			if (!state.projectId) return;
			send(
				manualCommand({
					type: "resources.revoke",
					target: { kind: "workspace", projectId: state.projectId },
					kind: button.dataset.revokeKind,
					key: button.dataset.revokeKey,
				}),
			);
		});
	}
	appRoot.querySelector("#side-form")?.addEventListener("submit", event => {
		event.preventDefault();
		if (composing) return;
		const input = appRoot.querySelector<HTMLTextAreaElement>("#side-input");
		const text = input?.value.trim() ?? "";
		if (text) void sendSideChat(text);
	});
	appRoot.querySelector("#side-stop")?.addEventListener("click", () => void stopSideChat());
	appRoot.querySelector("#side-insert")?.addEventListener("click", () => insertSideChatReply());
	appRoot.querySelector("#side-check-interactions")?.addEventListener("click", () => {
		const pending = runtimePending(state).find(item => item.sideChannelId !== sideChannelId);
		if (!pending) return;
		if (previewSession) closePreview();
		if (sidebarOpen) {
			sidebarOpen = false;
			closeSearch();
		}
		closePanel();
		const target = document.getElementById(`interaction-${pending.requestId}`);
		target?.focus({ preventScroll: true });
		target?.scrollIntoView?.({ block: "nearest" });
	});
	appRoot.querySelector("#side-channel")?.addEventListener("change", event => {
		sideChannelId = (event.target as HTMLInputElement).value.trim() || "main";
		render();
	});
	appRoot.querySelector("#side-soul")?.addEventListener("change", event => {
		void setSideSoul((event.target as HTMLSelectElement).value);
	});
	appRoot.querySelector("#create-task")?.addEventListener("click", () => {
		if (!projectWriteDisabled())
			showTaskForm({ type: "create", title: "", description: "", nextStep: "", acceptance: "" });
	});
	for (const button of appRoot.querySelectorAll("#reload-project, #retry-project")) {
		button.addEventListener("click", () => {
			reloadProject();
			render();
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-toggle-task-group]")) {
		button.addEventListener("click", () => {
			const group = button.dataset.toggleTaskGroup!;
			if (!expandedTaskGroups.delete(group)) expandedTaskGroups.add(group);
			render();
		});
	}
	appRoot.querySelector("#cancel-task-form")?.addEventListener("click", () => {
		taskForm = undefined;
		projectFeedback = undefined;
		render();
		appRoot.querySelector<HTMLElement>("#create-task")?.focus();
	});
	const taskFormElement = appRoot.querySelector("#task-form");
	taskFormElement?.addEventListener("input", event => {
		const { name, value } = event.target as HTMLInputElement | HTMLTextAreaElement;
		if (taskForm?.type === "accept" && name === "summary") taskForm.summary = value;
		if (taskForm?.type === "waiting" && name === "reason") taskForm.reason = value;
		if (taskForm?.type === "create" || taskForm?.type === "update") {
			if (name === "title" || name === "description" || name === "nextStep" || name === "acceptance")
				taskForm[name] = value;
		}
	});
	taskFormElement?.querySelector("#task-form-kind")?.addEventListener("change", event => {
		const kind = (event.target as HTMLSelectElement).value as keyof typeof waitingLabels;
		if (taskForm?.type === "waiting" && Object.hasOwn(waitingLabels, kind)) taskForm.kind = kind;
	});
	taskFormElement?.addEventListener("submit", event => {
		event.preventDefault();
		if (taskForm) submitTaskForm(taskForm);
	});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-task-primary]")) {
		button.addEventListener("click", () => {
			const task = state.project?.tasks.find(item => item.id === button.dataset.taskPrimary);
			if (task) void openTaskSession(task);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-task]")) {
		button.addEventListener("click", () => {
			if (projectWriteDisabled()) return;
			const taskId = button.dataset.task ?? "";
			const action = button.dataset.action;
			const task = state.project?.tasks.find(item => item.id === taskId);
			if (!task) return;
			const viewed = previewSession ?? state.session;
			if (action === "link" && viewed) void applyProject({ type: "linkSession", taskId, session: viewed });
			else if (action === "unlink") {
				const link = task.sessions[Number(button.dataset.linkIndex)];
				if (link)
					void applyProject({
						type: "unlinkSession",
						taskId,
						session: { presetId: link.presetId, sessionId: link.sessionId },
					});
			} else if (action === "focus") void applyProject({ type: "focus", taskId, focus: !task.focused });
			else if (action === "active" || action === "review" || action === "queued")
				void applyProject({ type: "stage", taskId, stage: action });
			else if (action === "accept") showTaskForm({ type: "accept", taskId, summary: "" });
			else if (action === "edit")
				showTaskForm({
					type: "update",
					taskId,
					title: task.title,
					description: task.description ?? "",
					nextStep: task.nextStep ?? "",
					acceptance: task.acceptance.join("\n"),
				});
			else if (action === "waiting")
				showTaskForm({
					type: "waiting",
					taskId,
					kind: task.waiting?.kind ?? "user",
					reason: task.waiting?.reason ?? "",
				});
			else if (action === "clear-waiting") void applyProject({ type: "waiting", taskId });
		});
	}
	appRoot.querySelector("#new-session")?.addEventListener("click", () => {
		showArchivedSessions = false;
		void switchSession();
	});
	appRoot.querySelector("#take-control")?.addEventListener("click", () => {
		if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "takeControl" }));
	});
	appRoot.querySelector("#check-submit-history")?.addEventListener("click", () => {
		if (unconfirmedSession) openPreview(unconfirmedSession);
	});
	appRoot.querySelector("#retry-draft-save")?.addEventListener("click", () => void flushDraft());
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>(".session")) {
		button.addEventListener("click", () => {
			const key = { presetId: button.dataset.preset ?? "", sessionId: button.dataset.session ?? "" };
			closeSearch();
			closePreview();
			const active = sameSession(state.session, key);
			if (!active) {
				previewOpener = button.id;
				openPreview(key);
			} else sidebarOpen = false;
			render();
			if (active) {
				const pending = appRoot.querySelector<HTMLElement>(".interactions");
				pending?.focus({ preventScroll: true });
				pending?.scrollIntoView({ block: "nearest" });
			}
		});
	}
	appRoot.querySelector("#open-history")?.addEventListener("click", () => {
		openCurrentHistory("open-history");
	});
	appRoot.querySelector("#close-preview")?.addEventListener("click", closeHistory);
	appRoot.querySelector("#preview-activate")?.addEventListener("click", () => {
		if (previewSession) void switchSession(previewSession);
	});
	for (const direction of ["older", "newer"] as const)
		appRoot.querySelector(`#preview-${direction}`)?.addEventListener("click", () => {
			if (previewSession) openPreview(previewSession, { direction });
		});
	appRoot.querySelector("#code-mode-select")?.addEventListener("change", event => {
		const select = event.currentTarget as HTMLSelectElement;
		const mode = select.value;
		select.value = state.runtime?.codeMode ?? "off";
		if (mode !== "on" && mode !== "auto" && mode !== "off") return;
		const command = setCodeModeCommand(state, mode, context());
		if (command) send(command);
	});
	appRoot.querySelector("#plan-toggle")?.addEventListener("change", event => {
		const command = setPlanCommand(state, (event.target as HTMLInputElement).checked, context());
		if (command) send(command);
	});
	appRoot.querySelector("#preset-select")?.addEventListener("change", event => {
		const select = event.currentTarget as HTMLSelectElement;
		if (select.value && select.value !== state.session?.presetId) void switchSession(undefined, select.value);
	});
	appRoot.querySelector("#permissions")?.addEventListener("change", event => {
		const mode = (event.target as HTMLSelectElement).value;
		const command = setPermissionsCommand(state, mode as "manual" | "auto" | "full", context());
		if (command) send(command);
	});
	const textarea = appRoot.querySelector<HTMLTextAreaElement>("#draft");
	appRoot.querySelector("#open-commands")?.addEventListener("click", () => {
		const open = visibleWorkbenchCommands().length !== 0;
		slashHelpOpen = !open;
		slashHidden = open;
		slashIndex = 0;
		render();
		appRoot.querySelector<HTMLElement>("#draft")?.focus();
	});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-slash]")) {
		button.addEventListener("click", () =>
			runWorkbenchCommand(button.dataset.slash!, "", !!parseWorkbenchSlash(draft)),
		);
	}
	const rememberSelection = () => {
		if (textarea && typeof textarea.selectionStart === "number")
			mainSelection = [textarea.selectionStart, textarea.selectionEnd];
	};
	textarea?.addEventListener("select", rememberSelection);
	textarea?.addEventListener("blur", rememberSelection);
	textarea?.addEventListener("input", () => {
		draft = textarea.value;
		updateSkillCursor(textarea);
		slashHelpOpen = false;
		slashHidden = false;
		slashIndex = 0;
		draftDirty = true;
		scheduleDraftSave();
		if (visibleWorkbenchCommands().length || currentSkills().length || appRoot.querySelector(".skill-menu")) render();
	});
	textarea?.addEventListener("click", () => {
		updateSkillCursor(textarea);
		if (currentSkills().length || appRoot.querySelector(".skill-menu")) render();
	});
	textarea?.addEventListener("keydown", event => {
		if (event.isComposing || composing || event.keyCode === 229) return;
		const commands = visibleWorkbenchCommands();
		if (commands.length && !event.shiftKey) {
			switch (event.key) {
				case "Escape":
					event.preventDefault();
					slashHidden = true;
					slashHelpOpen = false;
					render();
					return;
				case "ArrowDown":
				case "ArrowUp":
					event.preventDefault();
					slashIndex = (slashIndex + commands.length + (event.key === "ArrowDown" ? 1 : -1)) % commands.length;
					render();
					document.getElementById(`slash-${slashIndex}`)?.scrollIntoView({ block: "nearest" });
					return;
				case "Enter":
					event.preventDefault();
					runWorkbenchCommand(
						commands[Math.min(slashIndex, commands.length - 1)]!.name,
						"",
						!!parseWorkbenchSlash(draft),
					);
					return;
			}
		}
		const skills = currentSkills();
		if (skills.length && event.key === "Escape") {
			event.preventDefault();
			skillHidden = true;
			render();
		} else if (skills.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
			event.preventDefault();
			skillIndex = (skillIndex + skills.length + (event.key === "ArrowDown" ? 1 : -1)) % skills.length;
			render();
			document.getElementById(`skill-${skillIndex}`)?.scrollIntoView({ block: "nearest" });
		} else if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
			if (skills.length) selectSkill(Math.min(skillIndex, skills.length - 1));
			else submit();
		}
	});
	textarea?.addEventListener("compositionstart", () => {
		composing = true;
	});
	textarea?.addEventListener("compositionend", () => {
		composing = false;
		draft = textarea.value;
		draftDirty = true;
		scheduleDraftSave();
		updateSkillCursor(textarea);
		if (
			renderPending ||
			visibleWorkbenchCommands().length ||
			currentSkills().length ||
			appRoot.querySelector(".skill-menu")
		) {
			renderPending = false;
			render();
		}
	});
	appRoot.querySelector("#composer")?.addEventListener("submit", event => {
		event.preventDefault();
		if (!composing) submit();
	});
	appRoot.querySelector("#stop")?.addEventListener("click", () => {
		if (!isRunning(state) || !canSend()) return;
		const command = stopCommand(state, context());
		if (command) send(command);
	});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-remove-queued]")) {
		button.addEventListener("click", () => {
			const queueId = button.dataset.removeQueued;
			if (!queueId || !canSend()) return;
			const command = removeQueuedCommand(state, queueId, context());
			if (command) send(command);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-decision]")) {
		button.addEventListener("click", () => {
			const requestId = button.dataset.request ?? "";
			const decision = (button.dataset.decision ?? "deny") as "once" | "session" | "run" | "deny";
			const kind = state.pending.find(item => item.requestId === requestId)?.kind;
			if (kind === "approval")
				answer(requestId, { kind: "approval", decision: decision as "once" | "session" | "deny" });
			else if (kind === "tool-access")
				answer(requestId, { kind: "tool-access", decision: decision as "once" | "run" | "deny" });
			else if (kind === "resource-access")
				answer(requestId, { kind: "resource-access", decision: decision as "once" | "run" | "deny" });
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-answer]")) {
		button.addEventListener("click", () => {
			const requestId = button.dataset.request ?? "";
			const mode = button.dataset.answer;
			if (mode === "option")
				answer(requestId, { kind: "question", status: "answered", value: button.dataset.value ?? "" });
			else if (mode === "free") {
				const input = appRoot.querySelector<HTMLInputElement>(
					`input.free-answer[data-request="${CSS.escape(requestId)}"]`,
				);
				const value = input?.value.trim() ?? "";
				if (value) answer(requestId, { kind: "question", status: "answered", value });
			} else answer(requestId, { kind: "question", status: "cancelled" });
		});
	}
}

// Transcript deltas replace their own elements without rebuilding the whole shell.
appRoot.addEventListener("click", event => {
	const target = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button") : null;
	if (!target || target.disabled) return;
	const data = target.dataset;
	if (data.browseWorkspace !== undefined) void browseWorkspace(data.browseWorkspace);
	else if (data.workspaceGroup !== undefined) void toggleWorkspaceGroup(data.workspaceGroup);
	else if (data.workspaceOpen !== undefined) {
		const session =
			data.workspacePreset && data.workspaceSession
				? { presetId: data.workspacePreset, sessionId: data.workspaceSession }
				: undefined;
		void switchWorkspace(data.workspaceOpen, session);
	} else if (data.forkSource && previewSession) void forkSession(previewSession, data.forkSource);
	else if (data.filesDir !== undefined) void fileAction("files.list", data.filesDir);
	else if (data.filesPreview !== undefined) {
		void fileAction("files.preview", data.filesPreview);
		if (activePanel !== "files") openWorkbenchPanel("files", target.id);
	} else if (data.filesOpen !== undefined) void fileAction("files.open", data.filesOpen);
	else if (target.id === "files-refresh") void fileAction("files.list", filesView.listing?.path);
});

void connect();
narrowLayout?.addEventListener("change", render);

const shortcuts = {
	find: (event: KeyboardEvent) =>
		event.key.toLowerCase() === "f" &&
		event.ctrlKey !== event.metaKey &&
		(event.ctrlKey || event.metaKey) &&
		!event.shiftKey &&
		!event.altKey,
	escape: (event: KeyboardEvent) =>
		event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey,
};

window.addEventListener("keydown", event => {
	if (modelPicker.visible || event.defaultPrevented || event.isComposing || composing || event.keyCode === 229) return;
	if (
		shortcuts.find(event) &&
		!event.repeat &&
		!activePanel &&
		!previewSession &&
		!activeDrawer() &&
		state.session &&
		canSend()
	) {
		event.preventDefault();
		findInSession();
		return;
	}
	if (shortcuts.escape(event) && !event.repeat) {
		if (sessionMenu && !sessionOrganizationPending) {
			event.preventDefault();
			sessionMenu = undefined;
			sessionForm = undefined;
			render();
			return;
		}
		const selector = searchOpen
			? "#close-search"
			: activePanel
				? "#close-panel"
				: previewSession
					? "#close-preview"
					: sidebarOpen
						? "#close-sidebar"
						: "";
		if (selector) {
			event.preventDefault();
			appRoot.querySelector<HTMLElement>(selector)?.click();
			return;
		}
		const target = event.target;
		if (target instanceof Element && target.closest(".skill-menu")) {
			event.preventDefault();
			skillHidden = true;
			render();
			appRoot.querySelector<HTMLElement>("#draft")?.focus();
			return;
		}
		if (
			target instanceof Element &&
			target.closest(".chat") &&
			!target.closest(".interactions, [role=dialog], dialog, select, [contenteditable=true]") &&
			isRunning(state) &&
			canSend()
		) {
			event.preventDefault();
			appRoot.querySelector<HTMLElement>("#stop")?.click();
		}
	}
	const drawer = activeDrawer();
	if (event.key !== "Tab" || !drawer) return;
	const focusable = [
		...drawer.querySelectorAll<HTMLElement>("button, a[href], input, select, textarea, summary"),
	].filter(item => !item.matches(":disabled") && item.getClientRects().length > 0);
	const first = focusable[0];
	const last = focusable.at(-1);
	if (event.shiftKey && document.activeElement === first) {
		event.preventDefault();
		last?.focus();
	} else if (!event.shiftKey && document.activeElement === last) {
		event.preventDefault();
		first?.focus();
	}
});

appRoot.addEventListener("click", event => {
	const target = event.target;
	if (!(target instanceof Element)) return;
	const log = target.closest<HTMLButtonElement>("[data-transcript-log]");
	if (log?.dataset.transcriptLog) {
		void readJobLog(log.dataset.transcriptLog, log.id);
		appRoot.querySelector<HTMLElement>("#close-panel")?.focus({ preventScroll: true });
		return;
	}
	const button = target.closest<HTMLButtonElement>("[data-copy-code]");
	const code = button?.closest(".code-block")?.querySelector("code");
	if (button && code) {
		if (!navigator.clipboard) {
			button.textContent = "请选中代码复制";
			return;
		}
		void navigator.clipboard.writeText(code.textContent ?? "").then(
			() => {
				button.textContent = "已复制";
			},
			() => {
				button.textContent = "复制失败";
			},
		);
	}
});

window.addEventListener("beforeunload", () => {
	if (draftDirty) void flushDraft();
});
