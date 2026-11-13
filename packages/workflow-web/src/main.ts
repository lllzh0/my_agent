import type {
	CommandResult,
	DraftKeyWire,
	GuiCommand,
	GuiInteractionAnswer,
	JobSummary,
	ProjectApplyCommandWire,
	ProjectFragmentWire,
	ProjectTaskWire,
	SessionKey,
	SessionSearchHit,
	SessionSearchPage,
	TranscriptMatch,
	SideChatReplyWire,
	TraceCompareWire,
	TraceDetailWire,
	TraceSummaryWire,
	TranscriptEntry,
	TranscriptPage,
} from "@my-agent/workflow-ui-protocol";
import {
	activateSessionCommand,
	applyEvent,
	answerFor,
	draftFor,
	initialState,
	isRunning,
	mainDraftKey,
	newSessionCommand,
	orderedProjectTasks,
	projectApplyCommand,
	projectProgress,
	projectReadCommand,
	readSessionCommand,
	sameSession,
	selectModelCommand,
	setPermissionsCommand,
	setPlanCommand,
	stopCommand,
	submitCommand,
	uiReadCommand,
	uiSaveCommand,
	type WorkbenchState,
} from "./state";
import { sessionBadge, skillOptions, tasksForSession } from "./navigation";

type PanelId = "project" | "sidechat" | "trace" | "runtime" | "jobs";

interface TaskReadingPosition {
	filter: string | undefined;
	scrollTop: number;
	buttonId: string;
}

interface SideChatMessage {
	role: "user" | "assistant";
	text: string;
	at: number;
}

const root = document.getElementById("app");
if (!root) throw new Error("缺少 #app 容器");
const controllerId = crypto.randomUUID();
const appRoot: HTMLElement = root;

let state: WorkbenchState = initialState();
let socket: WebSocket | undefined;
let token = "";
let draft = "";
let submitPending: { commandId: string; text: string; key: DraftKeyWire | undefined } | undefined;
let readerCommand: string | undefined;
let reconnectAttempts = 0;
let commandSeq = 0;
let control: boolean | undefined;
let activePanel: PanelId | undefined;
let sideChannelId = "main";
let sideChatMessages: SideChatMessage[] = [];
let sideChatBusy = false;
let sideDraft = "";
const answerDrafts = new Map<string, string>();
let jobLog: { id: string; text?: string; truncated?: boolean; loading: boolean; error?: string } | undefined;
const stoppingJobs = new Set<string>();
let traceList: TraceSummaryWire[] = [];
let traceDetail: TraceDetailWire | undefined;
let traceCompareResult: TraceCompareWire | undefined;
let compareSelection: string[] = [];
let draftKey: DraftKeyWire | undefined;
let draftDirty = false;
let draftStatus: "idle" | "saving" | "saved" = "idle";
let draftTimer: Timer | undefined;
let projectReader: string | undefined;
let uiReader: string | undefined;
let composing = false;
let renderPending = false;
let previewSession: SessionKey | undefined;
let previewPage: TranscriptPage | undefined;
let previewTitle: string | undefined;
let navigationVersion = 0;
let selectedTask: string | undefined;
let searchQuery = "";
let searchOpen = false;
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

function nextCommandId(): string {
	return `web-${++commandSeq}`;
}

function context(): { controllerId: string; commandId: string } {
	return { controllerId, commandId: nextCommandId() };
}

function esc(text: string): string {
	return text.replace(/[&<>"']/g, character => {
		switch (character) {
			case "&":
				return "&amp;";
			case "<":
				return "&lt;";
			case ">":
				return "&gt;";
			case '"':
				return "&quot;";
			default:
				return "&#39;";
		}
	});
}

function fatal(message: string): void {
	appRoot.innerHTML = `<div class="fatal"><h1>无法打开工作台</h1><p>${esc(message)}</p><p class="hint">请重新运行 <code>my-agent --gui</code> 并使用终端打印的地址。</p></div>`;
}

async function bootstrap(): Promise<void> {
	// The one-shot ticket is consumed once; keep the derived session credential in
	// sessionStorage so an F5 reload can reconnect without re-reading the URL.
	const cached = sessionStorage.getItem("my-agent-gui-token");
	if (cached) {
		token = cached;
		connect();
		return;
	}
	const ticket = new URLSearchParams(location.hash.slice(1)).get("ticket");
	if (!ticket) {
		fatal("缺少启动票据，浏览器也没有可复用的临时凭证。请重新运行终端里的 --gui 地址。");
		return;
	}
	try {
		const response = await fetch("/api/session", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ticket }),
		});
		if (!response.ok) throw new Error(`票据交换失败（${response.status}）`);
		const session = (await response.json()) as { token: string };
		token = session.token;
		sessionStorage.setItem("my-agent-gui-token", token);
		history.replaceState(null, "", location.pathname);
		connect();
	} catch (error) {
		fatal(error instanceof Error ? error.message : String(error));
	}
}

function connect(): void {
	state = { ...state, status: "connecting" };
	render();
	const current = new WebSocket(`ws://${location.host}/ws`, ["gui.v1", token]);
	socket = current;
	current.onopen = () => {
		reconnectAttempts = 0;
		if (state.cursor > 0) current.send(JSON.stringify({ type: "resume", cursor: state.cursor }));
	};
	current.onmessage = message => receive(message.data);
	current.onerror = () => {
		// onclose handles reconnect; an error before that has no extra state.
	};
	current.onclose = event => {
		if (socket !== current) return;
		control = undefined;
		delete appRoot.dataset.readonly;
		for (const resolve of pendingResults.values()) resolve(undefined);
		pendingResults.clear();
		if (event.code === 4401) {
			sessionStorage.removeItem("my-agent-gui-token");
			fatal("会话凭证已过期。请重新打开终端打印的 --gui 地址。");
			return;
		}
		state = { ...state, status: "closed" };
		const lostSubmitReceipt = submitPending !== undefined;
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
	setTimeout(() => {
		connect();
	}, delay);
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
		const eventType = event.type;
		const next = applyEvent(state, event);
		const changed = next !== state;
		if (next.runtime?.scope.generation !== state.runtime?.scope.generation || next.epoch !== state.epoch) {
			jobLog = undefined;
			stoppingJobs.clear();
			if (activePanel === "jobs") activePanel = undefined;
		}
		state = next;
		if (!changed) return;
		if (event.type === "interaction.settled") answerDrafts.delete(event.payload.requestId);
		if (event.type === "snapshot") {
			const pendingIds = new Set(state.pending.map(item => item.requestId));
			for (const id of answerDrafts.keys()) if (!pendingIds.has(id)) answerDrafts.delete(id);
		}
		if (eventType === "snapshot") {
			void hydrateTranscript();
			hydrateWorkspace();
			syncDraftFromServer();
		}
		if (eventType === "runtime") syncDraftFromServer();
		if (eventType === "ui" && !draftDirty) syncDraftFromServer();
		if (event.type === "transcript.delta" || event.type === "transcript.append") {
			if (renderLiveEntries(event.payload.entries)) return;
		}
		render();
		return;
	}
	if (frame.type === "hello") {
		control = frame.control !== false;
		if (!control) {
			previewCommand = undefined;
			appRoot.dataset.readonly = "1";
		} else delete appRoot.dataset.readonly;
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
	return state.status === "open" && control === true && socket?.readyState === WebSocket.OPEN;
}

function send(command: unknown): boolean {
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

function handleResult(result: CommandResult): void {
	pendingResults.get(result.commandId)?.(result);
	pendingResults.delete(result.commandId);
	if (projectReader && result.commandId === projectReader) {
		projectReader = undefined;
		if (result.ok) {
			const project = (result.data as { project?: WorkbenchState["project"] } | undefined)?.project;
			if (project) state = { ...state, project, projectError: undefined };
		} else {
			state = {
				...state,
				projectError: { code: result.code ?? "error", message: result.message ?? "读取项目失败" },
			};
		}
		render();
		return;
	}
	if (uiReader && result.commandId === uiReader) {
		uiReader = undefined;
		if (result.ok) {
			const ui = (result.data as { ui?: WorkbenchState["ui"] } | undefined)?.ui;
			if (ui) {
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
				draftDirty = false;
			}
			// The accepted message is no longer a draft: delete the stored copy.
			if (draftKey && draft === "") {
				const clear = uiSaveCommand(state, { drafts: [{ key: draftKey, text: null }] }, context());
				if (clear) send(clear);
			}
		} else {
			if (result.code === "unconfirmed")
				pushNotice("warning", "发送结果未确认，草稿已保留。请先查看会话历史，再决定是否重新发送。");
			else pushNotice("error", result.message ?? "消息未被接纳，草稿已保留");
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

function hydrateWorkspace(): void {
	const projectCommand = state.project ? undefined : projectReadCommand(state, context());
	if (projectCommand) {
		projectReader = projectCommand.commandId;
		send(projectCommand);
	}
	const uiCommand = state.ui ? undefined : uiReadCommand(state, context());
	if (uiCommand) {
		uiReader = uiCommand.commandId;
		send(uiCommand);
	}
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
		const stored = draftFor(state, key);
		draftKey = key;
		draftDirty = false;
		draftStatus = "idle";
		draft = stored ?? "";
		skillHidden = true;
		return;
	}
	if (!draftDirty) {
		const stored = draftFor(state, key);
		draft = stored ?? "";
	}
}

function scheduleDraftSave(): void {
	draftStatus = "idle";
	if (draftTimer) clearTimeout(draftTimer);
	draftTimer = setTimeout(() => void flushDraft(), 500);
}

function saveDraftNow(): Promise<CommandResult | undefined> {
	if (!draftDirty || !draftKey) return Promise.resolve(undefined);
	const text = draft;
	const command = uiSaveCommand(state, { drafts: [{ key: draftKey, text }] }, context());
	if (!command) return Promise.resolve(undefined);
	draftStatus = "saving";
	render();
	const result = new Promise<CommandResult | undefined>(resolve => {
		pendingResults.set(command.commandId, issue => resolve(issue));
		setTimeout(() => {
			pendingResults.delete(command.commandId);
			resolve(undefined);
		}, 4_000);
	});
	send(command);
	return result.then(reply => {
		if (reply?.ok) {
			// A newer keystroke may have arrived while the save was in flight.
			if (draft === text) draftDirty = false;
			draftStatus = draftDirty ? "idle" : "saved";
		} else {
			draftDirty = true;
			draftStatus = "idle";
			pushNotice(reply ? "error" : "warning", reply?.message ?? "草稿保存超时，稍后会重试");
		}
		render();
		return reply;
	});
}

async function flushDraft(): Promise<void> {
	if (draftTimer) clearTimeout(draftTimer);
	draftTimer = undefined;
	await saveDraftNow();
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
	if (submitPending || !canSend()) return;
	const text = draft;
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

function renderLiveEntries(updates: TranscriptEntry[]): boolean {
	const transcript = appRoot.querySelector<HTMLElement>(".chat > .transcript");
	if (!transcript || renderPending) return false;
	if (!updates.length) return true;
	const follow = transcript.scrollTop + transcript.clientHeight >= transcript.scrollHeight - 24;
	const changedIds = new Set(updates.map(entry => entry.id));
	transcript.querySelector(":scope > .empty")?.remove();
	for (const entry of state.transcript) {
		if (!changedIds.has(entry.id)) continue;
		const current = transcript.querySelector(`[data-entry-id="${CSS.escape(entry.id)}"]`);
		if (current) current.outerHTML = renderEntry(entry);
		else transcript.insertAdjacentHTML("beforeend", renderEntry(entry));
	}
	if (follow) transcript.scrollTop = transcript.scrollHeight;
	return true;
}

function render(): void {
	// Rebuilding the shell while an IME composition is open would discard the
	// candidate window; batch those updates until composition ends.
	if (composing) {
		renderPending = true;
		return;
	}
	const transcriptBefore = appRoot.querySelector<HTMLElement>(".transcript");
	const wasAtBottom = transcriptBefore
		? transcriptBefore.scrollTop + transcriptBefore.clientHeight >= transcriptBefore.scrollHeight - 24
		: true;
	const scrollTop = transcriptBefore?.scrollTop ?? 0;
	const focused = document.activeElement;
	const focusedId = appRoot.contains(focused) ? focused?.id : undefined;
	const selection =
		focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement
			? ([focused.selectionStart, focused.selectionEnd] as const)
			: undefined;
	const previewTop = appRoot.querySelector(".preview-transcript")?.scrollTop;
	const previousPanel = appRoot.querySelector<HTMLElement>(".project-panel");
	const panelTop =
		previousPanel?.dataset.panelView === activePanel && previousPanel?.dataset.taskFilter === (selectedTask ?? "")
			? previousPanel?.scrollTop
			: undefined;
	const searchTop = appRoot.querySelector(".session-search-panel")?.scrollTop;
	const skillTop = appRoot.querySelector("#skill-list")?.scrollTop;
	const jobsTop = appRoot.querySelector(".sidebar")?.scrollTop;
	appRoot.innerHTML = shell();
	bind();
	const transcriptAfter = appRoot.querySelector<HTMLElement>(".transcript");
	if (transcriptAfter) {
		transcriptAfter.scrollTop = wasAtBottom ? transcriptAfter.scrollHeight : scrollTop;
	}
	const projectPanel = appRoot.querySelector(".project-panel");
	if (projectPanel && panelTop !== undefined) projectPanel.scrollTop = panelTop;
	const preview = appRoot.querySelector(".preview-transcript");
	if (preview && previewTop !== undefined) preview.scrollTop = previewTop;
	const searchPanel = appRoot.querySelector(".session-search-panel");
	if (searchPanel && searchTop !== undefined) searchPanel.scrollTop = searchTop;
	const skillList = appRoot.querySelector("#skill-list");
	if (skillList && skillTop !== undefined) skillList.scrollTop = skillTop;
	const sidebar = appRoot.querySelector(".sidebar");
	if (sidebar && jobsTop !== undefined) sidebar.scrollTop = jobsTop;
	document.title =
		state.status === "open" && state.pending.length ? `(${state.pending.length} 等待处理) My Agent` : "My Agent";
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
	}
}

function shell(): string {
	const runtime = state.runtime;
	const running = isRunning(state);
	const progress = projectProgress(state.project);
	const sessions =
		runtime && !state.sessions.some(item => sameSession(item.key, runtime.session))
			? [{ key: runtime.session, title: "新会话", updatedAt: 0, active: true }, ...state.sessions]
			: state.sessions;
	const interactions = state.pending.map(renderInteraction).join("");
	const notices = state.notices
		.slice(-6)
		.map(item => `<div class="notice notice-${item.level}">${esc(item.message)}</div>`)
		.join("");
	const jobs = (runtime?.jobs ?? []).map(renderJob).join("");
	return `
<div class="workbench">
	<header class="topbar">
		<div class="brand">My Agent<span class="tag">本地工作台</span></div>
		<div class="status status-${state.status}">${state.status === "open" ? "已连接" : state.status === "connecting" ? "连接中" : "已断开"}</div>
		${state.project ? `<button id="project-capsule" class="project-capsule ${activePanel === "project" ? "active" : ""}">项目 · 已完成 ${progress.done}/${progress.total} · 关注 ${progress.focused} · 等你 ${progress.waiting}</button>` : ""}
		<div class="panel-tabs top-tabs">${panelTabs()}</div>
		${control === false ? `<span class="badge readonly-badge">只读</span><button id="take-control">接管控制</button>` : ""}
		<div class="controls">
			${runtime?.model ? `<span class="meta">${esc(runtime.model.provider)} / ${esc(runtime.model.id)}</span>` : '<span class="meta">无活动会话</span>'}
			<label class="toggle"><input type="checkbox" id="plan-toggle" ${runtime?.plan ? "checked" : ""} ${runtime ? "" : "disabled"}/> 计划模式</label>
			<select id="permissions" ${runtime ? "" : "disabled"}>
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
		<aside class="sidebar">
			<button id="new-session" class="primary">＋ 新会话</button>
			<h2>会话</h2>
			<label class="session-search-label" for="session-search">搜索会话</label>
			<input id="session-search" type="search" maxlength="200" value="${esc(searchQuery)}" placeholder="标题或正文" ${control ? "" : "disabled"} />
			<ul class="sessions">${sessions.map(renderSession).join("") || '<li class="empty">还没有会话</li>'}</ul>
			<div class="jobs">${jobs}</div>
		</aside>
		<main class="chat">
			${previewSession ? "" : renderSessionTasks(state.session)}
			<section class="transcript">
				${state.transcript.map(entry => renderEntry(entry)).join("") || '<p class="empty">发送第一条消息开始。</p>'}
			</section>
			${interactions ? `<section class="interactions" tabindex="-1">${interactions}</section>` : ""}
			${notices ? `<section class="notices">${notices}</section>` : ""}
			<form class="composer" id="composer">
				${renderSkills()}
				<textarea id="draft" rows="3" aria-label="消息" aria-autocomplete="list"
					aria-controls="skill-list" placeholder="输入消息，$ 选择技能，Shift+Enter 换行"></textarea>
				<div class="composer-actions">
					<button type="submit" class="primary" ${runtime && canSend() && !submitPending ? "" : "disabled"}>${submitPending ? "发送中…" : running ? "排队发送" : "发送"}</button>
					<button type="button" id="stop" ${running ? "" : "disabled"}>停止</button>
					<button type="button" id="open-history" ${state.session && control && !previewCommand ? "" : "disabled"}>历史消息</button>
					<span class="draft-status">${draftStatus === "saved" ? "草稿已保存" : draftStatus === "saving" ? "保存中…" : ""}</span>
				</div>
			</form>
		</main>
	</div>
	${
		state.projectError
			? `<div class="project-error">项目文件错误：${esc(state.projectError.message)} <button id="reload-project">重新读取</button></div>`
			: ""
	}
	${previewSession ? renderPreview() : ""}
	${searchOpen ? renderSearch() : ""}
	${activePanel ? renderPanel() : ""}
</div>`;
}

function renderSession(item: WorkbenchState["sessions"][number]): string {
	const badge = sessionBadge(item, state);
	const active = sameSession(item.key, state.runtime?.session);
	return `<li><button class="session ${active ? "active" : ""}" data-preset="${esc(item.key.presetId)}" data-session="${esc(item.key.sessionId)}">
		<span class="title">${esc(item.title)}</span>
		<span class="session-badge status-${badge.kind}"><span aria-hidden="true"></span>${badge.label}</span>
		${item.updatedAt ? `<span class="when">${new Date(item.updatedAt).toLocaleString()}</span>` : ""}
	</button></li>`;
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
	const displayedSources = new Set<string>();
	const entries =
		previewPage?.entries
			.map(entry => {
				const firstPart = entry.sourceId !== undefined && !displayedSources.has(entry.sourceId);
				if (entry.sourceId !== undefined) displayedSources.add(entry.sourceId);
				return renderEntry(entry, previewPage?.focus, firstPart);
			})
			.join("") || '<p class="empty">这个会话还没有可显示的记录。</p>';
	return `<section class="preview-overlay" aria-label="只读预览">
		<header class="preview-head">
			<strong>只读预览${title ? `：${esc(title)}` : ""}</strong>
			${
				control &&
				!sameSession(previewSession, state.session) &&
				previewSession?.presetId === state.session?.presetId
					? `<button id="preview-activate" ${isRunning(state) ? "disabled" : ""}>切换到该会话</button>`
					: ""
			}
			<button id="close-preview">${taskReadingPosition ? "返回任务" : "关闭预览"}</button>
		</header>
		${renderSessionTasks(previewSession)}
		${renderFragmentForm()}
		${renderFragmentFeedback()}
		<div class="preview-transcript transcript">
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
	return `<section class="session-search-panel" aria-label="会话搜索结果">
		<header><strong>会话搜索</strong><button id="close-search">关闭</button></header>
		${searchLoading ? '<p role="status">搜索中…</p>' : ""}
		${searchError ? `<p role="alert">${esc(searchError)}</p>` : ""}
		${searchResult?.unreadable ? `<p>${searchResult.unreadable} 个会话暂时无法读取</p>` : ""}
		${!searchLoading && !searchError && !hits.length ? "<p>没有匹配的会话</p>" : ""}
		<ul>${hits
			.map(
				(hit, index) => `<li><button data-search-hit="${index}">
			<strong>${esc(hit.title)}</strong><small>${hit.role === "user" ? "你" : hit.role === "assistant" ? "助手" : "标题"} · ${esc(hit.session.presetId)}</small>
			<span>${highlighted(hit.snippet, hit.matchStart, hit.matchEnd)}</span>
		</button></li>`,
			)
			.join("")}</ul>
		${searchResult?.cursor && !searchError ? `<button id="search-more" ${searchLoading ? "disabled" : ""}>更多结果</button>` : ""}
	</section>`;
}

function currentSkills() {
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

function panelTabs(): string {
	const tabs: [PanelId, string][] = [
		["project", "项目"],
		["sidechat", "侧聊"],
		["runtime", "运行时"],
		["trace", "轨迹"],
	];
	return tabs
		.map(
			([id, label]) =>
				`<button class="panel-tab ${activePanel === id ? "active" : ""}" data-panel="${id}">${label}</button>`,
		)
		.join("");
}

function renderPanel(): string {
	return `<aside class="project-panel" data-panel-view="${activePanel}" data-task-filter="${esc(selectedTask ?? "")}">
		<header><div class="panel-tabs">${panelTabs()}</div><button id="close-panel">关闭</button></header>
		${panelContent()}
	</aside>`;
}

function panelContent(): string {
	switch (activePanel) {
		case "jobs":
			return renderJobLog();
		case "sidechat":
			return renderSideChatPanel();
		case "runtime":
			return renderRuntimePanel();
		case "trace":
			return renderTracePanel();
		default:
			return renderProjectPanel();
	}
}

function renderProjectPanel(): string {
	const progress = projectProgress(state.project);
	const tasks = orderedProjectTasks(state.project);
	return `<p class="project-summary">已完成 ${progress.done}/${progress.total} · 关注 ${progress.focused} · 等你处理 ${progress.waiting}</p>
		<div class="project-actions">
			<button id="create-task">＋ 新任务</button>
			${selectedTask ? '<button id="all-tasks">全部任务</button>' : ""}
			<button id="reload-project">重新读取</button>
		</div>
		${renderFragmentFeedback()}
		<ul class="project-tasks">
			${(selectedTask ? tasks.filter(task => task.id === selectedTask) : tasks).map(renderProjectTask).join("") || `<li class="empty">还没有项目任务；用“新任务”记录。</li>`}
		</ul>`;
}

function renderSideChatPanel(): string {
	const messages =
		sideChatMessages
			.map(message => `<div class="side-msg side-${message.role}">${esc(message.text)}</div>`)
			.join("") || `<p class="empty">旁问使用 tools:false 的临时回合，不写入主会话历史。</p>`;
	const hasReply = sideChatMessages.some(message => message.role === "assistant");
	return `<p class="project-summary">来源：${state.session ? esc(`${state.session.presetId} / ${state.session.sessionId}`) : "无活动会话"}</p>
		<label class="runtime-row">channel <input class="free-answer" id="side-channel" value="${esc(sideChannelId)}" /></label>
		<div class="side-messages">${messages}</div>
		<form class="side-form" id="side-form">
			<textarea id="side-input" rows="2" placeholder="旁问内容（不执行工具）"></textarea>
			<div class="task-actions">
				<button type="submit" class="primary" ${state.runtime && canSend() && !sideChatBusy ? "" : "disabled"}>发送旁问</button>
				<button type="button" id="side-stop" ${sideChatBusy ? "" : "disabled"}>停止</button>
				<button type="button" id="side-insert" ${hasReply ? "" : "disabled"}>插入主草稿</button>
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
	const enabled = canSend();
	const stopping = stoppingJobs.has(job.id);
	return `<div class="job job-${job.status}">
		<span class="job-command" title="${esc(job.command)}">${esc(job.command)}</span>
		<span>${stopping ? "停止中…" : jobStatusLabels[job.status]}</span>
		<div class="task-actions">
			<button id="job-log-${esc(job.id)}" data-job-output="${esc(job.id)}" ${enabled ? "" : "disabled"}>看日志</button>
			${job.status === "running" ? `<button data-job-stop="${esc(job.id)}" ${enabled && !stopping ? "" : "disabled"}>停止任务</button>` : ""}
		</div>
	</div>`;
}

function renderJobLog(): string {
	const job = state.runtime?.jobs.find(item => item.id === jobLog?.id);
	if (!jobLog || !job) return '<p class="empty">后台任务已不在当前会话。</p>';
	return `<h2>后台任务日志</h2>
		<p class="job-log-command">${esc(job.command)} · ${jobStatusLabels[job.status]}${job.exitCode === undefined ? "" : ` · 退出码 ${job.exitCode}`}</p>
		<button id="refresh-job-log" ${jobLog.loading || !canSend() ? "disabled" : ""}>刷新日志</button>
		${jobLog.loading ? '<p role="status">正在读取…</p>' : ""}
		${jobLog.error ? `<p role="alert">${esc(jobLog.error)}</p>` : ""}
		${jobLog.truncated ? '<p class="hint">较早的日志已截断。</p>' : ""}
		<pre class="job-log">${esc(jobLog.text || "暂无输出")}</pre>`;
}

function renderRuntimePanel(): string {
	const runtime = state.runtime;
	const modelKey = runtime?.model ? `${runtime.model.provider}/${runtime.model.id}` : "";
	const models = state.models
		.map(
			model =>
				`<option value="${esc(model.key)}" ${model.key === modelKey ? "selected" : ""}>${esc(model.label)}${model.configured ? "" : "（未配置）"}</option>`,
		)
		.join("");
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
	return `<label class="runtime-row">模型
			<select id="model-select" ${runtime ? "" : "disabled"}>
				<option value="">（当前不可选）</option>
				${models}
			</select>
		</label>
		<label class="runtime-row"><input type="checkbox" id="traces-toggle" ${state.resourcesEnabled ? "checked" : ""}/> 记录请求轨迹</label>
		<div class="runtime-row">计划模式：${runtime?.plan ? "开" : "关"} · 权限：${runtime?.permissions ?? "-"}（可在顶栏切换）</div>
		<div class="runtime-row">当前预设：${esc(state.presets[0]?.id ?? "-")}（切换预设需终端交接）</div>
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
			${control ? `<button data-remove-fragment="${esc(task.id)}" data-fragment-index="${index}" aria-label="移除片段 ${index + 1}" ${fragmentBusy ? "disabled" : ""}>移除</button>` : ""}
		</li>`,
			)
			.join("")}</ol>
	</div>`;
}

function renderProjectTask(task: ProjectTaskWire): string {
	const evidence = task.evidence.at(-1);
	return `<li class="project-task stage-${esc(projectStageClass(task.stage))}">
		<div class="task-head">
			<strong>${esc(taskLabel(task))}</strong>
			<span class="badge">${stageLabel(task.stage)}</span>
			${task.focused ? `<span class="badge focus">关注</span>` : ""}
		</div>
		${task.waiting ? `<div class="task-waiting">等你：${esc(task.waiting.reason)}</div>` : ""}
		${
			task.sessions.length
				? `<div class="task-meta">关联会话 ${task.sessions.length}</div>
			<div class="task-actions">${task.sessions.map(key => `<button data-task-session="${esc(key.sessionId)}" data-task-preset="${esc(key.presetId)}">${esc(state.sessions.find(item => sameSession(item.key, key))?.title ?? key.sessionId)}</button>`).join("")}</div>`
				: ""
		}
		${renderTaskFragments(task)}
		${evidence ? `<div class="task-meta">依据（${evidence.kind}）：${esc(evidence.summary)}</div>` : ""}
		<div class="task-actions">
			${
				control &&
				(previewSession ?? state.session) &&
				!task.sessions.some(link => sameSession(link, previewSession ?? state.session))
					? `<button data-task="${esc(task.id)}" data-action="link">关联正在查看的会话</button>`
					: ""
			}
			<button data-task="${esc(task.id)}" data-action="focus">${task.focused ? "取消关注" : "关注"}</button>
			${
				task.stage === "done"
					? ""
					: `<button data-task="${esc(task.id)}" data-action="active">开始</button>
					   <button data-task="${esc(task.id)}" data-action="review">送审</button>
					   <button data-task="${esc(task.id)}" data-action="accept">验收</button>`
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

function applyProject(command: ProjectApplyCommandWire): void {
	const built = projectApplyCommand(state, command, context());
	if (built) send(built);
	else pushNotice("warning", "项目记录尚未加载，请稍后重试。");
}

function renderEntry(entry: TranscriptEntry, focus?: TranscriptPage["focus"], offerFragment = false): string {
	const focused = focus?.entryId === entry.id;
	const fragmentFocused = focus?.sourceId !== undefined && focus.sourceId === entry.sourceId;
	const attach =
		offerFragment && control && entry.sourceId && state.project?.tasks.length
			? `<button class="fragment-attach" data-attach-fragment="${esc(entry.sourceId)}" ${fragmentBusy ? "disabled" : ""}>添加到任务</button>`
			: "";
	const truncated = entry.truncated ? `<span class="badge">已截断</span>` : "";
	const tool = entry.tool
		? `<span class="badge tool-${entry.tool.status}">${esc(entry.tool.name)} · ${entry.tool.status}</span>`
		: "";
	return `<article data-entry-id="${esc(entry.id)}" class="entry role-${entry.role}${entry.error ? " is-error" : ""}${fragmentFocused ? " entry-focused" : ""}">
		<div class="entry-head"><span class="role">${roleLabel(entry.role)}</span>${tool}${truncated}<time>${new Date(entry.at || Date.now()).toLocaleTimeString()}</time>${attach}</div>
		<pre class="entry-text">${focus && focused && focus.start < focus.end ? highlighted(entry.text, focus.start, focus.end) : esc(entry.text)}</pre>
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

function renderInteraction(pending: WorkbenchState["pending"][number]): string {
	const title = `<h3>${esc(pending.title)}</h3>${pending.detail ? `<pre>${esc(pending.detail)}</pre>` : ""}`;
	const request = `data-request="${esc(pending.requestId)}"`;
	if (pending.kind === "question") {
		const options = (pending.options ?? [])
			.map(
				option =>
					`<button data-answer="option" data-value="${esc(option.value)}" ${request}>${esc(option.label)}</button>`,
			)
			.join("");
		return `<div class="interaction">${title}<div class="interaction-actions">${options}
			<input id="answer-${esc(pending.requestId)}" class="free-answer" ${request} value="${esc(answerDrafts.get(pending.requestId) ?? "")}" placeholder="或输入自己的回答" />
			<button data-answer="free" ${request}>回答</button>
			<button data-answer="cancel" ${request}>取消</button></div></div>`;
	}
	const decisions =
		pending.kind === "approval"
			? [
					{ value: "once", label: "仅本次" },
					{ value: "session", label: "本会话" },
					{ value: "deny", label: "拒绝" },
				]
			: [
					{ value: "once", label: "仅本次" },
					{ value: "run", label: "本次运行" },
					{ value: "deny", label: "拒绝" },
				];
	return `<div class="interaction">${title}<div class="interaction-actions">${decisions
		.map(decision => `<button data-decision="${decision.value}" ${request}>${decision.label}</button>`)
		.join("")}</div></div>`;
}

function manualCommand(partial: Record<string, unknown>): GuiCommand {
	return { v: 1, commandId: nextCommandId(), controllerId, ...partial } as GuiCommand;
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

async function readJobLog(id: string): Promise<void> {
	const projectId = state.projectId;
	if (!projectId || !canSend()) return;
	const previous = jobLog?.id === id ? jobLog : undefined;
	const reading = { id, text: previous?.text, truncated: previous?.truncated, loading: true };
	jobLog = reading;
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

async function sendSideChat(text: string): Promise<void> {
	if (!state.runtime || !canSend() || !text.trim() || sideChatBusy) return;
	sideDraft = "";
	sideChatBusy = true;
	sideChatMessages = [...sideChatMessages, { role: "user", text, at: Date.now() }];
	render();
	const result = await awaitCommand(
		manualCommand({
			type: "sidechat.submit",
			target: state.runtime.scope,
			channelId: sideChannelId,
			prompt: text,
		}),
		120_000,
	);
	sideChatBusy = false;
	if (result?.ok) {
		const reply = (result.data as { sidechat?: SideChatReplyWire }).sidechat;
		if (reply) sideChatMessages = [...sideChatMessages, { role: "assistant", text: reply.replyText, at: reply.at }];
	} else if (result) pushNotice("error", result.message ?? "旁问失败");
	render();
}

async function stopSideChat(): Promise<void> {
	if (!state.runtime) return;
	await awaitCommand(manualCommand({ type: "sidechat.stop", target: state.runtime.scope, channelId: sideChannelId }));
	sideChatBusy = false;
	render();
}

function insertSideChatReply(): void {
	const last = [...sideChatMessages].reverse().find(message => message.role === "assistant");
	if (!last) return;
	draft = last.text;
	draftDirty = true;
	scheduleDraftSave();
	activePanel = undefined;
	render();
}

function closeSearch(): void {
	searchOpen = false;
	searchVersion++;
	searchRequest = undefined;
	searchLoading = false;
	if (searchTimer) clearTimeout(searchTimer);
}

function requestSearch(cursor?: string): void {
	if (!searchOpen || !state.projectId || state.status !== "open" || !control) return;
	const commandId = `navigation-${nextCommandId()}`;
	searchRequest = { id: commandId, more: cursor !== undefined };
	searchLoading = true;
	searchError = undefined;
	send({
		v: 1,
		commandId,
		controllerId,
		type: "sessions.search",
		target: { kind: "workspace", projectId: state.projectId },
		query: searchQuery.trim(),
		cursor,
	} satisfies GuiCommand);
	render();
}

function updateSearch(value: string): void {
	navigationVersion++;
	searchQuery = value;
	closeSearch();
	previewCommand = undefined;
	searchResult = undefined;
	searchError = undefined;
	if (value.trim()) {
		searchOpen = true;
		searchLoading = true;
		const version = searchVersion;
		searchTimer = setTimeout(() => {
			if (version !== searchVersion) return;
			if (state.status !== "open") {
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
	if (!control || fragmentBusy || state.status !== "open") return;
	const command = projectApplyCommand(state, { type, taskId, fragment: { session, sourceId } }, context());
	if (!command) return;
	const selection = fragmentSelection;
	fragmentBusy = true;
	fragmentFeedback = undefined;
	render();
	const result = await awaitCommand(command);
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

function activateViewedSession(key: SessionKey): void {
	const version = ++navigationVersion;
	void flushDraft().then(() => {
		if (version !== navigationVersion) return;
		const command = activateSessionCommand(state, key, context());
		if (command) {
			closePreview();
			closeSearch();
			send(command);
			render();
		}
	});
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

function bind(): void {
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-job-output]"))
		button.addEventListener("click", () => void readJobLog(button.dataset.jobOutput!));
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-job-stop]"))
		button.addEventListener("click", () => void stopJob(button.dataset.jobStop!));
	appRoot.querySelector("#refresh-job-log")?.addEventListener("click", () => {
		if (jobLog) void readJobLog(jobLog.id);
	});
	const sideInput = appRoot.querySelector<HTMLTextAreaElement>("#side-input");
	if (sideInput) sideInput.value = sideDraft;
	for (const field of appRoot.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
		"#side-input, .interaction input.free-answer",
	)) {
		const save = () => {
			if (field.dataset.request) answerDrafts.set(field.dataset.request, field.value);
			else sideDraft = field.value;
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
	const search = appRoot.querySelector<HTMLInputElement>("#session-search");
	search?.addEventListener("input", event => {
		if (!(event as InputEvent).isComposing) updateSearch(search.value);
	});
	search?.addEventListener("compositionstart", () => {
		composing = true;
	});
	search?.addEventListener("compositionend", () => {
		composing = false;
		renderPending = false;
		updateSearch(search.value);
	});
	search?.addEventListener("keydown", event => {
		if (event.isComposing || event.keyCode === 229) return;
		if (event.key === "Enter") {
			event.preventDefault();
			if (searchTimer) clearTimeout(searchTimer);
			navigationVersion++;
			searchOpen = !!searchQuery.trim();
			requestSearch();
		} else if (event.key === "Escape") {
			closeSearch();
			previewCommand = undefined;
			render();
		}
	});
	appRoot.querySelector("#close-search")?.addEventListener("click", () => {
		closeSearch();
		previewCommand = undefined;
		render();
		appRoot.querySelector<HTMLInputElement>("#session-search")?.focus();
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
				returnToTask: {
					filter: selectedTask,
					scrollTop: appRoot.querySelector(".project-panel")?.scrollTop ?? 0,
					buttonId: button.id,
				},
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
			const { taskSession, taskPreset } = button.dataset;
			if (!taskSession || !taskPreset) return;
			activePanel = undefined;
			openPreview({ sessionId: taskSession, presetId: taskPreset });
			render();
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
			cancelTaskFragmentRead();
			const panel = button.dataset.panel as PanelId;
			activePanel = activePanel === panel ? undefined : panel;
			if (activePanel === "trace" && !traceList.length) void loadTraces();
			render();
		});
	}
	appRoot.querySelector("#close-panel")?.addEventListener("click", () => {
		cancelTaskFragmentRead();
		if (activePanel === "jobs") jobLog = undefined;
		activePanel = undefined;
		render();
	});
	appRoot.querySelector("#project-capsule")?.addEventListener("click", () => {
		cancelTaskFragmentRead();
		activePanel = activePanel === "project" ? undefined : "project";
		selectedTask = undefined;
		render();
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
	appRoot.querySelector("#model-select")?.addEventListener("change", event => {
		const key = (event.target as HTMLSelectElement).value;
		const model = state.models.find(candidate => candidate.key === key);
		if (!model || !state.runtime) return;
		const command = selectModelCommand(state, { provider: model.provider, id: model.id }, context());
		if (command) send(command);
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
	appRoot.querySelector("#side-channel")?.addEventListener("change", event => {
		sideChannelId = (event.target as HTMLInputElement).value.trim() || "main";
	});
	appRoot.querySelector("#create-task")?.addEventListener("click", () => {
		const title = prompt("新任务标题");
		if (title?.trim()) applyProject({ type: "create", title: title.trim() });
	});
	appRoot.querySelector("#reload-project")?.addEventListener("click", () => refreshWorkspace());
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-task]")) {
		button.addEventListener("click", () => {
			const taskId = button.dataset.task ?? "";
			const action = button.dataset.action;
			const task = state.project?.tasks.find(item => item.id === taskId);
			if (!task) return;
			const viewed = previewSession ?? state.session;
			if (action === "link" && viewed) applyProject({ type: "linkSession", taskId, session: viewed });
			else if (action === "focus") applyProject({ type: "focus", taskId, focus: !task.focused });
			else if (action === "active") applyProject({ type: "stage", taskId, stage: "active" });
			else if (action === "review") applyProject({ type: "stage", taskId, stage: "review" });
			else if (action === "accept") {
				const summary = prompt("验收依据（人工确认，必填）");
				if (summary?.trim())
					applyProject({ type: "accept", taskId, evidence: { kind: "user", summary: summary.trim() } });
			}
		});
	}
	appRoot.querySelector("#new-session")?.addEventListener("click", () => {
		closePreview();
		closeSearch();
		const version = navigationVersion;
		void flushDraft().then(() => {
			if (version !== navigationVersion) return;
			const command = newSessionCommand(state, context());
			if (command) send(command);
		});
	});
	appRoot.querySelector("#take-control")?.addEventListener("click", () => {
		if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "takeControl" }));
	});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>(".session")) {
		button.addEventListener("click", () => {
			const key = { presetId: button.dataset.preset ?? "", sessionId: button.dataset.session ?? "" };
			closeSearch();
			closePreview();
			const active = sameSession(state.session, key);
			if (!active) {
				if (isRunning(state)) openPreview(key);
				else activateViewedSession(key);
			}
			render();
			if (active) {
				const pending = appRoot.querySelector<HTMLElement>(".interactions");
				pending?.focus({ preventScroll: true });
				pending?.scrollIntoView({ block: "nearest" });
			}
		});
	}
	appRoot.querySelector("#open-history")?.addEventListener("click", () => {
		if (!state.session) return;
		activePanel = undefined;
		openPreview(state.session);
		render();
	});
	appRoot.querySelector("#close-preview")?.addEventListener("click", () => {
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
			const button =
				document.getElementById(position.buttonId) ?? appRoot.querySelector<HTMLElement>("#close-panel");
			button?.focus({ preventScroll: true });
		}
	});
	appRoot.querySelector("#preview-activate")?.addEventListener("click", () => {
		if (previewSession) activateViewedSession(previewSession);
	});
	for (const direction of ["older", "newer"] as const)
		appRoot.querySelector(`#preview-${direction}`)?.addEventListener("click", () => {
			if (previewSession) openPreview(previewSession, { direction });
		});
	appRoot.querySelector("#plan-toggle")?.addEventListener("change", event => {
		const command = setPlanCommand(state, (event.target as HTMLInputElement).checked, context());
		if (command) send(command);
	});
	appRoot.querySelector("#permissions")?.addEventListener("change", event => {
		const mode = (event.target as HTMLSelectElement).value;
		const command = setPermissionsCommand(state, mode as "manual" | "auto" | "full", context());
		if (command) send(command);
	});
	const textarea = appRoot.querySelector<HTMLTextAreaElement>("#draft");
	textarea?.addEventListener("input", () => {
		draft = textarea.value;
		updateSkillCursor(textarea);
		draftDirty = true;
		scheduleDraftSave();
		if (currentSkills().length || appRoot.querySelector(".skill-menu")) render();
	});
	textarea?.addEventListener("click", () => {
		updateSkillCursor(textarea);
		if (currentSkills().length || appRoot.querySelector(".skill-menu")) render();
	});
	textarea?.addEventListener("keydown", event => {
		if (event.isComposing || composing || event.keyCode === 229) return;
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
		if (renderPending || currentSkills().length || appRoot.querySelector(".skill-menu")) {
			renderPending = false;
			render();
		}
	});
	appRoot.querySelector("#composer")?.addEventListener("submit", event => {
		event.preventDefault();
		if (!composing) submit();
	});
	appRoot.querySelector("#stop")?.addEventListener("click", () => {
		const command = stopCommand(state, context());
		if (command) send(command);
	});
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

void bootstrap();

window.addEventListener("beforeunload", () => {
	if (draftDirty) void flushDraft();
});
