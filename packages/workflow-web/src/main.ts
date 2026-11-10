import type {
	CommandResult,
	DraftKeyWire,
	GuiCommand,
	GuiInteractionAnswer,
	ProjectApplyCommandWire,
	ProjectTaskWire,
	SessionKey,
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
	selectModelCommand,
	setPermissionsCommand,
	setPlanCommand,
	stopCommand,
	submitCommand,
	uiReadCommand,
	uiSaveCommand,
	type WorkbenchState,
} from "./state";

type PanelId = "project" | "sidechat" | "trace" | "runtime";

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
let submitPending: { commandId: string; text: string } | undefined;
let readerCommand: string | undefined;
let reconnectAttempts = 0;
let commandSeq = 0;
let control = true;
let activePanel: PanelId | undefined;
let sideChannelId = "main";
let sideChatMessages: SideChatMessage[] = [];
let sideChatBusy = false;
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
let previewEntries: TranscriptEntry[] = [];
let previewCommand: string | undefined;
const pendingResults = new Map<string, (result: CommandResult) => void>();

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
		if (event.code === 4401) {
			sessionStorage.removeItem("my-agent-gui-token");
			fatal("会话凭证已过期。请重新打开终端打印的 --gui 地址。");
			return;
		}
		state = { ...state, status: "closed" };
		render();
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
		const eventType = (frame.event as { type?: string }).type;
		const next = applyEvent(state, frame.event as never);
		const changed = next !== state;
		state = next;
		if (changed && eventType === "snapshot") {
			void hydrateTranscript();
			hydrateWorkspace();
			syncDraftFromServer();
		}
		if (changed && eventType === "runtime") syncDraftFromServer();
		if (changed && eventType === "ui" && !draftDirty) syncDraftFromServer();
		if (changed) render();
		return;
	}
	if (frame.type === "hello") {
		control = frame.control !== false;
		if (!control) appRoot.dataset.readonly = "1";
		else delete appRoot.dataset.readonly;
		render();
		return;
	}
	if (frame.type === "result") {
		handleResult(frame.result as CommandResult);
		return;
	}
	if (frame.type === "error") {
		if (frame.code === "read_only") control = false;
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

function send(command: unknown): void {
	if (!socket || socket.readyState !== WebSocket.OPEN) {
		pushNotice("error", "连接尚未就绪，命令未发送。");
		return;
	}
	socket.send(JSON.stringify({ type: "command", command }));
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
	if (readerCommand && result.commandId === readerCommand) {
		readerCommand = undefined;
		if (result.ok) {
			const page = (result.data as { page?: TranscriptPage } | undefined)?.page;
			if (page) state = { ...state, session: page.session, transcript: page.entries };
		} else {
			pushNotice("error", result.message ?? "读取历史失败");
		}
		render();
		return;
	}
	if (previewCommand && result.commandId === previewCommand) {
		previewCommand = undefined;
		if (result.ok) {
			const page = (result.data as { page?: TranscriptPage } | undefined)?.page;
			if (page) {
				// Read-only: the running session keeps the composer and scope.
				previewSession = page.session;
				previewEntries = page.entries;
			}
		} else {
			pushNotice("error", result.message ?? "读取会话预览失败");
		}
		render();
		return;
	}
	if (submitPending && result.commandId === submitPending.commandId) {
		const text = submitPending.text;
		submitPending = undefined;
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
			if (draft !== text) pushNotice("error", result.message ?? "消息未被接纳；当前输入已保留");
			draft = text;
			pushNotice("error", result.message ?? "消息未被接纳，草稿已保留");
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
	const text = draft;
	const command = submitCommand(state, text, context());
	if (!command) {
		if (!text.trim()) pushNotice("warning", "草稿为空。");
		return;
	}
	submitPending = { commandId: command.commandId, text };
	send(command);
}

function answer(requestId: string, answer: GuiInteractionAnswer): void {
	const scope = state.runtime?.scope;
	if (!scope) {
		pushNotice("error", "当前没有可答复的运行时；请刷新或重新打开工作台。");
		return;
	}
	socket?.send(JSON.stringify(answerFor(scope, requestId, answer)));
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
	const focused = document.activeElement === appRoot.querySelector("#draft");
	const selection = focused
		? {
				start: (document.activeElement as HTMLTextAreaElement).selectionStart,
				end: (document.activeElement as HTMLTextAreaElement).selectionEnd,
			}
		: undefined;
	appRoot.innerHTML = shell();
	bind();
	const transcriptAfter = appRoot.querySelector<HTMLElement>(".transcript");
	if (transcriptAfter) {
		transcriptAfter.scrollTop = wasAtBottom ? transcriptAfter.scrollHeight : scrollTop;
	}
	const draftElement = appRoot.querySelector<HTMLTextAreaElement>("#draft");
	if (draftElement) {
		draftElement.value = draft;
		if (focused) {
			draftElement.focus();
			if (selection?.start !== null && selection?.start !== undefined)
				draftElement.setSelectionRange(selection.start, selection.end);
		}
	}
}

function shell(): string {
	const runtime = state.runtime;
	const running = isRunning(state);
	const progress = projectProgress(state.project);
	const interactions = state.pending.map(renderInteraction).join("");
	const notices = state.notices
		.slice(-6)
		.map(item => `<div class="notice notice-${item.level}">${esc(item.message)}</div>`)
		.join("");
	const jobs = (runtime?.jobs ?? [])
		.map(job => `<span class="job job-${job.status}">${esc(job.command)} · ${job.status}</span>`)
		.join("");
	return `
<div class="workbench">
	<header class="topbar">
		<div class="brand">My Agent<span class="tag">本地工作台</span></div>
		<div class="status status-${state.status}">${state.status === "open" ? "已连接" : state.status === "connecting" ? "连接中" : "已断开"}</div>
		${state.project ? `<button id="project-capsule" class="project-capsule ${activePanel === "project" ? "active" : ""}">项目 · 已完成 ${progress.done}/${progress.total} · 关注 ${progress.focused} · 等你 ${progress.waiting}</button>` : ""}
		<div class="panel-tabs top-tabs">${panelTabs()}</div>
		${control ? "" : `<span class="badge readonly-badge">只读</span><button id="take-control">接管控制</button>`}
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
			<ul class="sessions">
				${
					state.sessions
						.map(
							item =>
								`<li><button class="session ${item.active ? "active" : ""}" data-preset="${esc(item.key.presetId)}" data-session="${esc(item.key.sessionId)}">
								<span class="title">${esc(item.title)}</span>
								<span class="when">${new Date(item.updatedAt).toLocaleString()}</span>
							</button></li>`,
						)
						.join("") || '<li class="empty">还没有会话</li>'
				}
			</ul>
			<div class="jobs">${jobs}</div>
		</aside>
		<main class="chat">
			<section class="transcript">
				${state.transcript.map(renderEntry).join("") || '<p class="empty">发送第一条消息开始。</p>'}
			</section>
			${interactions ? `<section class="interactions">${interactions}</section>` : ""}
			${notices ? `<section class="notices">${notices}</section>` : ""}
			<form class="composer" id="composer">
				<textarea id="draft" rows="3" placeholder="输入消息，Enter 发送，Shift+Enter 换行"></textarea>
				<div class="composer-actions">
					<button type="submit" class="primary" ${runtime ? "" : "disabled"}>${running ? "排队发送" : "发送"}</button>
					<button type="button" id="stop" ${running ? "" : "disabled"}>停止</button>
					<span class="draft-status">${draftStatus === "saved" ? "草稿已保存" : draftStatus === "saving" ? "保存中…" : ""}</span>
				</div>
			</form>
		</main>
	</div>
	${state.projectError ? `<div class="project-error">项目文件错误：${esc(state.projectError.message)} <button id="reload-project">重新读取</button></div>` : ""}
	${previewSession ? renderPreview() : ""}
	${activePanel ? renderPanel() : ""}
</div>`;
}

function renderPreview(): string {
	const title = state.sessions.find(
		item => item.key.presetId === previewSession?.presetId && item.key.sessionId === previewSession.sessionId,
	)?.title;
	const entries = previewEntries.map(renderEntry).join("") || '<p class="empty">这个会话还没有可显示的记录。</p>';
	return `<section class="preview-overlay">
		<header class="preview-head">
			<strong>只读预览${title ? `：${esc(title)}` : ""}</strong>
			<span class="meta">切换会话会中断当前回答；正在运行的会话不受影响。</span>
			<button id="preview-activate">切换到该会话</button>
			<button id="close-preview">关闭预览</button>
		</header>
		<div class="preview-transcript transcript">${entries}</div>
	</section>`;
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
	return `<aside class="project-panel">
		<header><div class="panel-tabs">${panelTabs()}</div><button id="close-panel">关闭</button></header>
		${panelContent()}
	</aside>`;
}

function panelContent(): string {
	switch (activePanel) {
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
			<button id="reload-project">重新读取</button>
		</div>
		<ul class="project-tasks">
			${tasks.map(renderProjectTask).join("") || `<li class="empty">还没有项目任务；用“新任务”记录。</li>`}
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
				<button type="submit" class="primary" ${state.runtime ? "" : "disabled"}>发送旁问</button>
				<button type="button" id="side-stop" ${sideChatBusy ? "" : "disabled"}>停止</button>
				<button type="button" id="side-insert" ${hasReply ? "" : "disabled"}>插入主草稿</button>
			</div>
		</form>`;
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

function renderProjectTask(task: ProjectTaskWire): string {
	const evidence = task.evidence.at(-1);
	return `<li class="project-task stage-${esc(projectStageClass(task.stage))}">
		<div class="task-head">
			<strong>${esc(task.title)}</strong>
			<span class="badge">${stageLabel(task.stage)}</span>
			${task.focused ? `<span class="badge focus">关注</span>` : ""}
		</div>
		${task.waiting ? `<div class="task-waiting">等你：${esc(task.waiting.reason)}</div>` : ""}
		${task.sessions.length ? `<div class="task-meta">关联会话 ${task.sessions.length}</div>` : ""}
		${evidence ? `<div class="task-meta">依据（${evidence.kind}）：${esc(evidence.summary)}</div>` : ""}
		<div class="task-actions">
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

function renderEntry(entry: TranscriptEntry): string {
	const truncated = entry.truncated ? `<span class="badge">已截断</span>` : "";
	const tool = entry.tool
		? `<span class="badge tool-${entry.tool.status}">${esc(entry.tool.name)} · ${entry.tool.status}</span>`
		: "";
	return `<article class="entry role-${entry.role}${entry.error ? " is-error" : ""}">
		<div class="entry-head"><span class="role">${roleLabel(entry.role)}</span>${tool}${truncated}<time>${new Date(entry.at || Date.now()).toLocaleTimeString()}</time></div>
		<pre class="entry-text">${esc(entry.text)}</pre>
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
			<input class="free-answer" data-request="${esc(pending.requestId)}" placeholder="或输入自己的回答" />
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
		pendingResults.set(command.commandId, resolve);
		setTimeout(() => {
			pendingResults.delete(command.commandId);
			resolve(undefined);
		}, timeoutMs);
	});
	send(command);
	return result;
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
	if (!state.runtime || !text.trim() || sideChatBusy) return;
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

function bind(): void {
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-panel]")) {
		button.addEventListener("click", () => {
			const panel = button.dataset.panel as PanelId;
			activePanel = activePanel === panel ? undefined : panel;
			if (activePanel === "trace" && !traceList.length) void loadTraces();
			render();
		});
	}
	appRoot.querySelector("#close-panel")?.addEventListener("click", () => {
		activePanel = undefined;
		render();
	});
	appRoot.querySelector("#project-capsule")?.addEventListener("click", () => {
		activePanel = activePanel === "project" ? undefined : "project";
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
			if (action === "focus") applyProject({ type: "focus", taskId, focus: !task.focused });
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
		void flushDraft().then(() => {
			const command = newSessionCommand(state, context());
			if (command) send(command);
		});
	});
	appRoot.querySelector("#take-control")?.addEventListener("click", () => {
		socket?.send(JSON.stringify({ type: "takeControl" }));
	});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>(".session")) {
		button.addEventListener("click", () => {
			const key = { presetId: button.dataset.preset ?? "", sessionId: button.dataset.session ?? "" };
			const active = state.session?.presetId === key.presetId && state.session.sessionId === key.sessionId;
			if (isRunning(state) && !active) {
				// Spec §2.2: preview another session read-only instead of disturbing the run.
				const command = readSessionCommand(state, key, context());
				if (command) {
					previewCommand = command.commandId;
					send(command);
				}
				return;
			}
			void flushDraft().then(() => {
				const command = activateSessionCommand(state, key, context());
				if (command) send(command);
			});
		});
	}
	appRoot.querySelector("#close-preview")?.addEventListener("click", () => {
		previewSession = undefined;
		previewEntries = [];
		render();
	});
	appRoot.querySelector("#preview-activate")?.addEventListener("click", () => {
		if (!previewSession) return;
		void flushDraft().then(() => {
			const command = activateSessionCommand(state, previewSession!, context());
			if (command) send(command);
		});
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
		if (textarea) draft = textarea.value;
		draftDirty = true;
		scheduleDraftSave();
	});
	textarea?.addEventListener("keydown", event => {
		// Enter while an IME composition is open selects a candidate; it must not send.
		if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
			event.preventDefault();
			submit();
		}
	});
	textarea?.addEventListener("compositionstart", () => {
		composing = true;
	});
	textarea?.addEventListener("compositionend", () => {
		composing = false;
		if (renderPending) {
			renderPending = false;
			render();
		}
	});
	appRoot.querySelector("#composer")?.addEventListener("submit", event => {
		event.preventDefault();
		submit();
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
