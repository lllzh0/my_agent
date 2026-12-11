import { beforeAll, expect, test } from "bun:test";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import {
	type CommandResult,
	type GuiCommand,
	type GuiEvent,
	type GuiSnapshot,
	type JobSummary,
	type ProjectSnapshotWire,
	type TranscriptEntry,
	parseGuiCommand,
} from "@z9t/workflow-ui-protocol";
import {
	parseHTML,
	type HTMLButtonElement,
	type HTMLElement,
	type HTMLInputElement,
	type HTMLSelectElement,
	type HTMLTextAreaElement,
} from "linkedom";

const session = { presetId: "fixture", sessionId: "session" };
type TestKey = { key: string; ctrlKey?: boolean; metaKey?: boolean; isComposing?: boolean; repeat?: boolean };
const scope = { kind: "runtime", projectId: "project", generation: 1, ...session } as const;
const job: JobSummary = { id: "job", command: "fixture job", status: "running", startedAt: 1 };
const snapshot: GuiSnapshot = {
	v: 1,
	serverEpoch: "epoch",
	cursor: 1,
	workspace: {
		projectId: scope.projectId,
		cwd: "/fixture",
		sessions: [],
		presets: [],
		resources: [],
		tracesEnabled: false,
	},
	runtime: { scope, session, status: "running", permissions: "manual", plan: false, jobs: [job] },
	pending: [{ requestId: "question", kind: "question", title: "问题", scope, createdAt: 1 }],
};

let script: string;
let html: string;
beforeAll(async () => {
	html = await Bun.file(resolve(import.meta.dir, "../../workflow-web/index.html")).text();
	const build = await Bun.build({
		entrypoints: [resolve(import.meta.dir, "../../workflow-web/src/main.ts")],
		target: "browser",
		format: "iife",
	});
	script = await build.outputs[0]!.text();
});

async function workbench(storage = new Map<string, string>()) {
	const { window, document } = parseHTML(html);
	const commands: GuiCommand[] = [];
	const answers: unknown[] = [];
	const resumes: { cursor: number; epoch?: string }[] = [];
	const timers = new Map<() => void, number>();
	let socket: TestSocket;
	let connected = Promise.withResolvers<void>();
	let seq = 0;
	class TestSocket {
		static OPEN = 1;
		readyState = 1;
		onclose?: (event: { code: number }) => void;
		onmessage?: (event: { data: string }) => void;

		constructor() {
			socket = this;
			connected.resolve();
		}

		send(data: string) {
			const frame = JSON.parse(data) as { command?: GuiCommand; type?: string; cursor: number; epoch?: string };
			if (frame.command) commands.push(frame.command);
			if (frame.type === "answer") answers.push(frame);
			if (frame.type === "resume") resumes.push({ cursor: frame.cursor, epoch: frame.epoch });
		}

		receive(frame: unknown) {
			this.onmessage?.({ data: JSON.stringify(frame) });
		}
	}

	runInNewContext(script, {
		window,
		document,
		Element: window.Element,
		HTMLInputElement: window.HTMLInputElement,
		HTMLTextAreaElement: window.HTMLTextAreaElement,
		WebSocket: TestSocket,
		location: { host: "127.0.0.1" },
		fetch: (url: string) => {
			if (url !== "/api/session") throw new Error(`Unexpected test request: ${url}`);
			return Promise.resolve(Response.json({ token: "fixture-token" }));
		},
		sessionStorage: {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => storage.set(key, value),
			removeItem: (key: string) => storage.delete(key),
		},
		crypto,
		URL,
		CSS: { escape: (value: string) => value },
		setTimeout: (callback: () => void, delay: number) => {
			timers.set(callback, delay);
			return callback;
		},
		clearTimeout: (callback: () => void) => timers.delete(callback),
	});

	function emit<T extends GuiEvent["type"]>(
		type: T,
		payload: Extract<GuiEvent, { type: T }>["payload"],
		cursor = ++seq,
	) {
		socket.receive({
			type: "event",
			event: { v: 1, serverEpoch: "epoch", seq: cursor, target: scope, type, payload },
		});
	}

	function select<T = HTMLElement>(selector: string): T {
		const element = document.querySelector(selector) as T | null;
		if (!element) throw new Error(`找不到 ${selector}`);
		return element;
	}

	await connected.promise;
	emit("snapshot", snapshot);
	return {
		commands,
		answers,
		resumes,
		document,
		emit,
		select,
		control: (control: boolean) => socket.receive({ type: "hello", control }),
		reply: (result: CommandResult) => socket.receive({ type: "result", result }),
		reject: (commandId: string) =>
			socket.receive({ type: "error", commandId, code: "read_only", message: "只读窗口" }),
		runTimer: (delay: number) => {
			const timer = [...timers].find(([, scheduled]) => scheduled === delay)?.[0];
			if (!timer) throw new Error(`找不到计时器 ${delay}`);
			timers.delete(timer);
			timer();
		},
		disconnect: () => {
			socket.readyState = 3;
			socket.onclose?.({ code: 1006 });
		},
		reconnect: async () => {
			const timer = [...timers].find(([, delay]) => delay === 800)?.[0];
			if (!timer) throw new Error("找不到重连计时器");
			timers.delete(timer);
			connected = Promise.withResolvers<void>();
			timer();
			await connected.promise;
			emit("snapshot", { ...snapshot, cursor: seq + 1 });
		},
		dispatch: (element: HTMLElement, event: string) =>
			element.dispatchEvent(new window.Event(event, { bubbles: true, cancelable: true })),
		keydown: (element: HTMLElement, options: TestKey) => {
			const event = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), options);
			element.dispatchEvent(event);
			return event;
		},
	};
}

test("the memory panel changes the project mode and reviews pending entries by id", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.select("#open-panel-memory").click();
	const load = gui.commands.findLast(command => command.type === "memory.read")!;
	expect(load.target).toEqual({ kind: "workspace", projectId: scope.projectId });
	const note = { id: "candidate", text: "Use the sample before validating an upgrade.", createdAt: 1 };
	gui.reply({
		commandId: load.commandId,
		ok: true,
		data: { memory: { mode: "review", revision: 2, entries: [], pending: [note] } },
	});
	await Bun.sleep(0);
	const draft = gui.select<HTMLTextAreaElement>("#memory-draft");
	gui.dispatch(draft, "compositionstart");
	draft.value = "本机项目记忆草稿";
	gui.emit("runtime", { ...snapshot.runtime!, status: "idle" });
	expect(gui.select("#memory-draft") === draft).toBe(true);
	gui.dispatch(draft, "compositionend");
	expect(gui.select<HTMLTextAreaElement>("#memory-draft").value).toBe("本机项目记忆草稿");
	const refresh = gui.commands.findLast(command => command.type === "memory.read")!;
	gui.reply({
		commandId: refresh.commandId,
		ok: true,
		data: {
			memory: { mode: "review", revision: 2, entries: [], pending: [note] },
		},
	});
	await Bun.sleep(0);
	const mode = gui.select<HTMLSelectElement>("#memory-mode");
	mode.querySelector('[value="review"]')!.removeAttribute("selected");
	mode.querySelector('[value="auto"]')!.setAttribute("selected", "");
	gui.dispatch(mode, "change");
	const change = gui.commands.at(-1)!;
	expect(change).toMatchObject({
		type: "memory.apply",
		expectedRevision: 2,
		command: { type: "setMode", mode: "auto" },
	});
	gui.reply({
		commandId: change.commandId,
		ok: true,
		data: { memory: { mode: "auto", revision: 3, entries: [], pending: [note] } },
	});
	await Bun.sleep(0);
	gui.select('[data-memory-action="approve"]').click();
	expect(gui.commands.at(-1)).toMatchObject({
		type: "memory.apply",
		expectedRevision: 3,
		command: { type: "approve", id: "candidate" },
	});
});

test("personal memory requires a separate confirmation for the exact displayed model service", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.select("#open-panel-memory").click();
	gui.select('[data-memory-view="personal"]').click();
	const read = gui.commands.findLast(command => command.type === "personal.read")!;
	const revision = "a".repeat(64);
	const id = "b".repeat(64);
	const personal = {
		user: { text: "中文回答", revision },
		soul: { text: "", revision },
		destination: { id, label: "Fixture", modelId: "fixture", endpoint: "https://model.example/v1", allowed: false },
	};
	gui.reply({ commandId: read.commandId, ok: true, data: { personal } });
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#personal-user").value).toBe("中文回答");
	expect(gui.select(".project-panel").textContent).toContain("https://model.example");
	gui.select("#personal-confirm").click();
	expect(gui.commands.some(command => command.type === "personal.access")).toBe(false);
	gui.select("#personal-enable").click();
	expect(gui.commands.at(-1)).toMatchObject({
		type: "personal.access",
		target: scope,
		destinationId: id,
		allow: true,
	});
});

test("Escape closes overlays and leaves composition and approvals alone before stopping the active chat", async () => {
	const gui = await workbench();
	gui.control(true);
	const escape = (selector: string, options: Omit<TestKey, "key"> = {}) =>
		gui.keydown(gui.select(selector), { key: "Escape", ...options });
	const stops = () => gui.commands.filter(command => command.type === "chat.stop");
	gui.select("[data-panel=sidechat]").click();
	escape("#side-input");
	expect(gui.document.querySelector(".project-panel")).toBeNull();
	escape("#draft", { isComposing: true });
	escape(".interaction input.free-answer");
	expect(stops()).toHaveLength(0);
	escape("#draft", { repeat: true });
	expect(stops()).toHaveLength(0);
	escape("#draft");
	expect(stops()).toHaveLength(1);
});

test("file approval shows readable changes, labels incomplete previews, and keeps expanded details open", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("interaction", {
		requestId: "edit-approval",
		scope,
		kind: "approval",
		title: "允许 edit？",
		createdAt: 2,
		filePreview: {
			target: "/fixture/hello.ts",
			operation: "replace",
			diff: [
				"--- 修改前",
				"+++ 修改后",
				"@@ -1,9 +1,9 @@",
				"-const oldValue = 1;",
				"+const newValue = '<b>原样显示</b>';",
				...Array.from({ length: 8 }, (_, index) => ` unchanged ${index}`),
				"+最后可见的一行",
			].join("\n"),
			addedLines: 2,
			removedLines: 1,
			replaceAll: true,
			truncated: true,
			hiddenControls: true,
		},
	});
	const card = gui.select(".file-approval");
	expect(card.textContent).toContain("/fixture/hello.ts");
	expect(card.textContent).toContain("每个匹配片段");
	expect(card.textContent).toContain("新增 2 行");
	expect(card.textContent).toContain("行号相对于匹配片段");
	expect(card.textContent).toContain("未展示");
	expect(card.textContent).toContain("不可见字符");
	expect(card.querySelector('[data-decision="session"]')?.textContent).toContain("完全相同");
	expect(card.textContent).toContain("下一条消息");
	expect(card.querySelector(".approval-diff-remove")?.textContent).toBe("-const oldValue = 1;");
	expect(card.querySelector(".approval-diff-add")?.textContent).toBe("+const newValue = '<b>原样显示</b>';");
	expect(card.querySelector("b")).toBeNull();
	const details = gui.select(".approval-details");
	expect(details.hasAttribute("open")).toBe(false);
	expect(details.textContent).toContain("最后可见的一行");
	details.setAttribute("open", "");
	const scrollable = (selector: string) => gui.select<HTMLElement & { scrollTop: number }>(selector);
	scrollable(".approval-details .approval-diff").scrollTop = 72;
	scrollable(".interactions").scrollTop = 48;
	gui.emit("notice", { level: "info", message: "后台任务继续" });
	expect(gui.select(".approval-details").hasAttribute("open")).toBe(true);
	expect(scrollable(".approval-details .approval-diff").scrollTop).toBe(72);
	expect(scrollable(".interactions").scrollTop).toBe(48);
});

test("the run status separates the model from live commands and links to the current decision", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("snapshot", {
		...snapshot,
		cursor: 2,
		pending: [],
		runtime: { ...snapshot.runtime!, activity: { kind: "model", since: Date.now() - 5_000 } },
	});
	expect(gui.select("#reply-status").textContent).toBe("等待模型响应");
	expect(gui.select("#reply-elapsed").textContent).toContain("5 秒");
	expect(gui.select("#running-jobs").textContent).toContain("1 条命令运行中");
	gui.select("#running-jobs").click();
	expect(gui.commands.at(-1)).toMatchObject({ type: "jobs.output", jobId: job.id });
	gui.select("#close-panel").click();

	gui.emit("interaction", { requestId: "ask", scope, kind: "question", title: "请选择目标", createdAt: 2 });
	gui.emit("interaction", { requestId: "allow", scope, kind: "approval", title: "允许修改？", createdAt: 3 });
	expect(gui.select("#reply-status").textContent).toBe("等待你批准");
	const approval = [...gui.document.querySelectorAll(".interaction")].find(item =>
		item.textContent?.includes("允许修改？"),
	)!;
	let reachedApproval = false;
	Object.assign(approval, { scrollIntoView: () => (reachedApproval = true) });
	gui.select("#reply-jump").click();
	expect(reachedApproval).toBe(true);
	gui.emit("interaction.settled", { requestId: "allow" });
	expect(gui.select("#reply-status").textContent).toBe("等待你回答");
	gui.emit("interaction.settled", { requestId: "ask" });
	gui.emit("runtime", { ...snapshot.runtime!, status: "idle" });
	expect(gui.select("#reply-status").textContent).toBe("");
	expect(gui.select("#running-jobs").textContent).toContain("1 条命令运行中");
	expect(gui.select("#reply-elapsed").textContent).toContain("命令已运行");
});

test("Ctrl or Cmd+F searches only the active session and locates saved matches", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.keydown(gui.select("#draft"), { key: "f", ctrlKey: true });
	const input = gui.select<HTMLInputElement>("#conversation-search");
	input.value = "旧正文";
	gui.dispatch(input, "input");
	gui.keydown(gui.select("#conversation-search"), { key: "Enter" });
	const command = gui.commands.findLast(command => command.type === "sessions.search")!;
	expect(command).toMatchObject({ type: "sessions.search", query: "旧正文", session });
	const hit = {
		session,
		title: "旧会话",
		entryId: "e",
		role: "assistant",
		revision: "revision",
		snippet: "旧正文",
		matchStart: 0,
		matchEnd: 3,
	};
	gui.reply({ commandId: command.commandId, ok: true, data: { search: { hits: [hit], unreadable: 0 } } });
	gui.select("[data-search-hit]").click();
	expect(gui.commands.at(-1)).toMatchObject({
		type: "sessions.read",
		session,
		match: { entryId: "e", query: "旧正文" },
	});
	expect(gui.commands.some(command => command.type === "sessions.activate")).toBe(false);
});

test("a gap requests replay from the last applied event and waits for the missing frame", async () => {
	const gui = await workbench();
	gui.control(true);
	const frame = (id: string) => ({ session, entries: [{ id, role: "assistant" as const, at: 1, text: id }] });
	gui.emit("transcript.append", frame("six"), 3);
	gui.emit("transcript.append", frame("six"), 3);
	expect(gui.resumes).toEqual([{ epoch: "epoch", cursor: 1 }]);
	expect(gui.document.querySelectorAll(".transcript article")).toHaveLength(0);
	gui.emit("transcript.append", frame("five"), 2);
	gui.emit("transcript.append", frame("six"), 3);
	gui.emit("transcript.append", frame("five"), 2);
	expect(
		[...gui.document.querySelectorAll(".transcript .entry-text")].map(entry => entry.textContent?.trim()),
	).toEqual(["five", "six"]);
	gui.emit("transcript.append", frame("gap again"), 5);
	expect(gui.resumes).toEqual([
		{ epoch: "epoch", cursor: 1 },
		{ epoch: "epoch", cursor: 3 },
	]);
	gui.emit("snapshot", { ...snapshot, cursor: 5, transcript: frame("snapshot").entries }, 5);
	expect(gui.select(".transcript .entry-text").textContent?.trim()).toBe("snapshot");
});

test("streaming updates leave input elements intact and full renders retain unsent drafts", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.select("[data-panel=sidechat]").click();
	const side = gui.select<HTMLTextAreaElement>("#side-input");
	const answer = gui.select<HTMLInputElement>(".interaction input.free-answer");
	side.value = "\n未发送的旁问";
	answer.value = "未发送的回答";
	gui.dispatch(side, "input");
	gui.dispatch(answer, "input");
	const entry = { id: "message", role: "assistant", at: 1, text: "第一段" } as const;
	gui.emit("transcript.delta", { session, entries: [entry] });
	gui.emit("transcript.append", { session, entries: [{ ...entry, text: "完整回复" }] });
	expect(gui.select<HTMLTextAreaElement>("#side-input")).toBe(side);
	expect(gui.select<HTMLInputElement>(".interaction input.free-answer")).toBe(answer);
	expect(gui.document.querySelectorAll(".transcript article")).toHaveLength(1);
	expect(gui.select(".transcript .entry-text").textContent?.trim()).toBe("完整回复");

	gui.dispatch(answer, "compositionstart");
	gui.emit("notice", { level: "info", message: "其他状态更新" });
	expect(gui.select<HTMLInputElement>(".interaction input.free-answer")).toBe(answer);
	gui.dispatch(answer, "compositionend");
	expect(gui.select<HTMLTextAreaElement>("#side-input").value).toBe("\n未发送的旁问");
	expect(gui.select<HTMLInputElement>(".interaction input.free-answer").value).toBe("未发送的回答");
});

test("failed draft save keeps the draft and prevents creating another session", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("runtime", { ...snapshot.runtime!, status: "idle" });
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "还没有保存";
	gui.dispatch(draft, "input");
	gui.select("#new-session").click();
	const save = gui.commands.findLast(command => command.type === "ui.save")!;
	gui.reply({ commandId: save.commandId, ok: false, code: "conflict", message: "草稿版本已变化" });
	await Bun.sleep(0);
	expect(gui.commands.some(command => command.type === "sessions.new")).toBe(false);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("还没有保存");
});

test("refreshing before the draft reaches the server restores local text for the same session", async () => {
	const storage = new Map([["my-agent-gui-token", "fixture-token"]]);
	const gui = await workbench(storage);
	gui.control(true);
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "尚未发到服务端";
	gui.dispatch(draft, "input");
	expect(gui.commands.some(command => command.type === "ui.save")).toBe(false);
	const reloaded = await workbench(storage);
	reloaded.control(true);
	expect(reloaded.select<HTMLTextAreaElement>("#draft").value).toBe("尚未发到服务端");
});

test("an idle session list selection reads history before activation", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("runtime", { ...snapshot.runtime!, status: "idle" });
	const other = { ...session, sessionId: "other" };
	gui.emit("sessions", { sessions: [{ key: other, title: "另一个会话", updatedAt: 1, active: false }] });
	gui.select('[data-session="other"]').click();
	const read = gui.commands.at(-1)!;
	expect(read).toMatchObject({ type: "sessions.read", session: other });
	gui.reply({
		commandId: read.commandId,
		ok: true,
		data: { page: { session: other, entries: [], cursor: null, v: 1 } },
	});
	expect(gui.commands.some(command => command.type === "sessions.activate")).toBe(false);
	gui.select("#preview-activate").click();
	await Bun.sleep(0);
	expect(gui.commands.at(-1)).toMatchObject({ type: "sessions.activate", session: other });
});

test("a failed side question can be retried and a successful reply preserves the main draft", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.select("[data-panel=sidechat]").click();
	const side = gui.select<HTMLTextAreaElement>("#side-input");
	side.value = "保留这个问题";
	gui.dispatch(side, "input");
	const submit = () => gui.dispatch(gui.select("#side-form"), "submit");
	submit();
	gui.reply({ commandId: gui.commands.at(-1)!.commandId, ok: false, message: "模型暂时不可用" });
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#side-input").value).toBe("保留这个问题");
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "原有内容";
	gui.dispatch(draft, "input");
	submit();
	gui.reply({
		commandId: gui.commands.at(-1)!.commandId,
		ok: true,
		data: { sidechat: { replyText: "旁问回复", at: 1 } },
	});
	await Bun.sleep(0);
	gui.select("#side-insert").click();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("原有内容\n\n旁问回复");
});

test("chat window keeps accepting messages during work and reconciles one escaped result in its own channel", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.select("#open-panel-sidechat").click();
	const work = { id: "work-1", channelId: "main", status: "queued", at: 1 } as const;
	const sendSide = (text: string) => {
		const input = gui.select<HTMLTextAreaElement>("#side-input");
		input.value = text;
		gui.dispatch(input, "input");
		gui.dispatch(gui.select("#side-form"), "submit");
		return gui.commands.findLast(command => command.type === "sidechat.submit")!.commandId;
	};
	const reply = (commandId: string, replyText: string, submitted?: typeof work) =>
		gui.reply({
			commandId,
			ok: true,
			data: { sidechat: { channelId: "main", replyText, at: 1, scope, work: submitted } },
		});
	reply(sendSide("请整理计划"), "这件事交给工作区。", work);
	await Bun.sleep(0);
	expect(gui.select(".side-messages").textContent).toContain("排队中");
	reply(sendSide("另外想聊聊"), "可以继续聊。");
	await Bun.sleep(0);
	expect(gui.select(".side-messages").textContent).toContain("可以继续聊。");

	gui.runTimer(0);
	let poll = gui.commands.at(-1);
	expect(poll).toMatchObject({ type: "sidechat.work", target: scope, channelId: "main" });
	gui.reply({ commandId: poll!.commandId, ok: true, data: { sidechatWork: [{ ...work, status: "running" }] } });
	await Bun.sleep(0);
	expect(gui.select(".side-messages").textContent).toContain("进行中");

	gui.runTimer(1_200);
	poll = gui.commands.at(-1);
	expect(poll).toMatchObject({ target: scope, channelId: "main" });
	const final = { ...work, status: "completed", replyText: "<b>工作结果</b>" };
	gui.reply({
		commandId: poll!.commandId,
		ok: true,
		data: { sidechatWork: [final, final, { ...final, channelId: "other", id: "work-2", replyText: "别组结果" }] },
	});
	await Bun.sleep(0);
	const log = gui.select(".side-messages");
	expect(log.textContent?.match(/工作结果/g)).toHaveLength(1);
	expect(log.textContent).toContain("<b>工作结果</b>");
	expect(log.textContent).not.toContain("别组结果");
	expect(log.querySelector("b")).toBeNull();

	const channel = gui.select<HTMLInputElement>("#side-channel");
	channel.value = "independent";
	gui.dispatch(channel, "change");
	expect(gui.select(".side-messages").textContent).not.toContain("工作结果");
});

test("the Soul selector saves changes in the active group and restores each group's server value", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.select("#open-panel-sidechat").click();
	const readSoul = async (channelId: string, sidechatSoul: string) => {
		gui.runTimer(0);
		const poll = gui.commands.at(-1)!;
		expect(poll).toMatchObject({ type: "sidechat.work", channelId });
		gui.reply({ commandId: poll.commandId, ok: true, data: { sidechatWork: [], sidechatSoul } });
		await Bun.sleep(0);
	};
	const switchGroup = (channelId: string) => {
		const channel = gui.select<HTMLInputElement>("#side-channel");
		channel.value = channelId;
		gui.dispatch(channel, "change");
	};
	await readSoul("main", "default");
	const select = gui.select<HTMLSelectElement>("#side-soul");
	expect(select.value).toBe("default");
	select.querySelector("option[selected]")?.removeAttribute("selected");
	select.querySelector('option[value="dry-humor"]')?.setAttribute("selected", "");
	gui.dispatch(select, "change");
	const save = gui.commands.at(-1)!;
	expect(save).toMatchObject({ type: "sidechat.soul.set", target: scope, channelId: "main", soul: "dry-humor" });
	switchGroup("other");
	await readSoul("other", "radio");
	gui.reply({ commandId: save.commandId, ok: true, data: { sidechatSoul: "dry-humor" } });
	await Bun.sleep(0);
	expect(gui.select<HTMLSelectElement>("#side-soul").value).toBe("radio");
	switchGroup("main");
	await readSoul("main", "dry-humor");
	expect(gui.select<HTMLSelectElement>("#side-soul").value).toBe("dry-humor");
});

test("a chat window reloads the visible channel after reconnect and can jump to work approvals", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.select("#open-panel-sidechat").click();
	gui.runTimer(0);
	const originalPoll = gui.commands.at(-1)!;
	gui.disconnect();
	await gui.reconnect();
	gui.control(true);
	gui.runTimer(0);
	const reconnectPoll = gui.commands.at(-1)!;
	expect(reconnectPoll.commandId).not.toBe(originalPoll.commandId);
	expect(reconnectPoll).toMatchObject({ type: "sidechat.work", target: scope, channelId: "main" });
	gui.reply({
		commandId: reconnectPoll.commandId,
		ok: true,
		data: {
			sidechatWork: [{ id: "work-1", channelId: "main", status: "completed", replyText: "恢复的结果", at: 1 }],
		},
	});
	await Bun.sleep(0);
	expect(gui.select(".side-messages").textContent).toContain("恢复的结果");
	const input = gui.select<HTMLTextAreaElement>("#side-input");
	input.value = "稍后继续";
	gui.dispatch(input, "input");
	gui.emit("interaction.settled", { requestId: "question" });
	gui.emit("interaction", { requestId: "approval", scope, kind: "approval", title: "允许修改？", createdAt: 3 });
	gui.select("#side-check-interactions").click();
	expect(gui.document.querySelector(".project-panel")).toBeNull();
	gui.select("#interaction-approval [data-decision=once]").click();
	expect(gui.answers).toEqual([
		{ type: "answer", requestId: "approval", scope, answer: { kind: "approval", decision: "once" } },
	]);
	gui.select("#open-panel-sidechat").click();
	expect(gui.select<HTMLTextAreaElement>("#side-input").value).toBe("稍后继续");
});

test("related reads collapse into one line and keep expansion across live updates", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("interaction.settled", { requestId: "question" });
	const tool = (id: string, name: string, callId: string, outcome?: string): TranscriptEntry => ({
		id,
		role: "tool",
		text: outcome ?? `调用 ${name}`,
		at: 1,
		tool: { name, callId, ...(outcome ? { status: "succeeded" } : {}) },
	});
	const append = (...entries: TranscriptEntry[]) => gui.emit("transcript.append", { session, entries });
	append(tool("m1:call:0", "read", "one"), tool("m1:call:1", "grep", "two"));
	const groups = () => [...gui.document.querySelectorAll(".chat .tool-row > details")];
	expect(groups()).toHaveLength(1);
	expect(groups()[0]?.hasAttribute("open")).toBe(false);
	expect(groups()[0]?.querySelector("summary")?.textContent).toContain("读取 1 次 · 搜索 1 次");
	gui.emit("runtime", {
		...snapshot.runtime!,
		activity: { kind: "tool", toolName: "grep", toolCallId: "two", since: 1 },
	});
	let reachedTool = false;
	Object.assign(gui.select('[data-entry-id="m1:call:1"]'), { scrollIntoView: () => (reachedTool = true) });
	gui.select("#reply-jump").click();
	expect(reachedTool).toBe(true);
	expect(groups()[0]?.hasAttribute("open")).toBe(true);
	append(tool("m2:result", "grep", "two", "搜索结果"), tool("m3:result", "read", "one", "文件内容"));
	const matchingItems = groups()[0]?.querySelectorAll(".tool-item");
	expect(matchingItems).toHaveLength(2);
	expect(matchingItems?.[0]?.textContent).toContain("文件内容");
	expect(matchingItems?.[1]?.textContent).toContain("搜索结果");
	expect(groups()[0]?.hasAttribute("open")).toBe(true);
	append({ id: "reply", role: "assistant", text: "继续查看另一个位置。", at: 2 }, tool("m4:call:0", "read", "three"));
	gui.emit("notice", { level: "info", message: "刷新工作台" });
	expect(groups().map(group => group.hasAttribute("open"))).toEqual([true, false]);
});

test("a background command shows its exit code and reason after it fails and links to its log", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("transcript.append", {
		session,
		entries: [
			{ id: "m1:call:0", at: 1, role: "tool", text: "调用 bash", tool: { name: "bash", callId: "run" } },
			{
				id: "m2:result",
				at: 2,
				role: "tool",
				text: "原始命令输出",
				tool: { name: "bash", callId: "run", status: "succeeded", job },
			},
		],
	});
	expect(gui.select(".chat .tool-row summary").textContent).toContain("运行中");
	gui.emit("jobs", { jobs: [{ ...job, status: "failed", exitCode: 1, failureSummary: "断言失败" }] });
	const row = gui.select(".chat .tool-row");
	expect(row.querySelector("details")?.hasAttribute("open")).toBe(false);
	expect(row.querySelector("summary")?.textContent).toContain("失败 · 退出码 1 · 断言失败");
	gui.select(".chat .tool-row button").click();
	expect(gui.commands.at(-1)).toMatchObject({ type: "jobs.output", jobId: job.id });
});

test("streamed markup stays plain until completion, then shows headings and copyable code", async () => {
	const gui = await workbench();
	gui.control(true);
	const entry = {
		id: "markdown",
		role: "assistant",
		at: 1,
		text: "## 说明\n\n```ts\nconst answer = 42;\n```",
	} as const;
	gui.emit("transcript.delta", { session, entries: [entry] });
	expect(gui.document.querySelector(".entry-text h2")).toBeNull();
	gui.emit("transcript.append", { session, entries: [entry] });
	expect(gui.select(".entry-text h2").textContent).toBe("说明");
	expect(gui.select(".entry-text [data-copy-code]").textContent).toBe("复制代码");
	expect(gui.select(".entry-text code").textContent).toContain("const answer = 42;");
});

test("completed Markdown keeps raw markup and unsafe URLs inert", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("transcript.append", {
		session,
		entries: [
			{
				id: "markup",
				role: "assistant",
				at: 1,
				text: "<script>fixture</script>\n\n[local](file:///tmp/example) [web](https://example.com) ![image](https://example.com/img)",
			},
		],
	});
	expect(gui.document.querySelector(".entry script, .entry img")).toBeNull();
	expect(gui.document.querySelectorAll(".entry a")).toHaveLength(1);
	expect(gui.select(".entry a").getAttribute("href")).toBe("https://example.com/");
	expect(gui.select(".entry-text").textContent).toContain("<script>fixture</script>");
});

test("sending waits for control, retains an unconfirmed draft, and permits retry after rejection", async () => {
	const gui = await workbench();
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "本轮草稿";
	gui.dispatch(draft, "input");
	const send = () => gui.dispatch(gui.select("#composer"), "submit");
	const submits = () => gui.commands.filter(command => command.type === "chat.submit");
	const sendButton = () => gui.select<HTMLButtonElement>("#composer button[type=submit]");
	expect(sendButton().disabled).toBe(true);
	send();
	expect(submits()).toHaveLength(0);
	gui.control(true);
	send();
	send();
	expect(submits()).toHaveLength(1);
	expect(sendButton().disabled).toBe(true);

	gui.disconnect();
	expect(gui.select(".notices").textContent).toContain("发送结果未确认");
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("本轮草稿");
	await gui.reconnect();
	gui.control(true);
	expect(sendButton().disabled).toBe(false);
	expect(submits()).toHaveLength(1);
	send();
	gui.reject(submits()[1]!.commandId);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("本轮草稿");
	expect(gui.select("#take-control")).toBeDefined();
	gui.control(true);
	send();
	gui.reply({ commandId: submits()[2]!.commandId, ok: true });
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("");
});

test("the command log panel keeps job controls out of the session sidebar", async () => {
	const gui = await workbench();
	gui.control(true);
	expect(gui.document.querySelector("#session-sidebar [data-job-output]")).toBeNull();
	gui.select("#open-job-logs").click();
	gui.select("[data-job-output]").click();
	const output = gui.commands.at(-1)!;
	expect(output).toMatchObject({ type: "jobs.output", jobId: job.id });
	gui.reply({ commandId: output.commandId, ok: true, data: { text: "<fixture log>", truncated: true } });
	await Promise.resolve();
	expect(gui.select(".job-log").textContent).toBe("<fixture log>");
	expect(gui.select(".project-panel").textContent).toContain("较早的日志已截断");

	gui.select("[data-job-stop]").click();
	const stop = gui.commands.at(-1)!;
	expect(stop).toMatchObject({ type: "jobs.stop", jobId: job.id });
	expect(gui.select<HTMLButtonElement>("[data-job-stop]").disabled).toBe(true);
	gui.emit("jobs", {
		jobs: [
			{ ...job, status: "cancelled" },
			{ ...job, id: "other", status: "succeeded", exitCode: 0 },
		],
	});
	gui.reply({ commandId: stop.commandId, ok: true });
	await Promise.resolve();
	expect(gui.select(".job-log-command").textContent).toContain("已停止");
	expect(gui.document.querySelector("[data-job-stop]")).toBeNull();
	expect(gui.commands.at(-1)).toMatchObject({ type: "jobs.output", jobId: job.id });

	gui.select("#back-to-job-logs").click();
	expect(gui.select(".job-cancelled").textContent).toContain("已停止");
	expect(gui.select(".job-succeeded").textContent).toContain("已完成");
	expect(gui.document.querySelector("#session-sidebar [data-job-output]")).toBeNull();
});

test("transcript updates during IME composition stay deferred until compositionend flushes once", async () => {
	const gui = await workbench();
	gui.control(true);
	const entry = { id: "stream", role: "assistant", at: 1, text: "v1" } as const;
	gui.emit("transcript.append", { session, entries: [entry] });
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	gui.dispatch(draft, "compositionstart");
	// A shell rebuild lands while composing, so later incremental transcript
	// updates must also hold: the candidate window must not be discarded and
	// the DOM must not show a mix of intermediate states.
	gui.emit("notice", { level: "info", message: "合成期间的广播" });
	gui.emit("transcript.append", { session, entries: [{ ...entry, text: "v2" }] });
	gui.emit("transcript.append", { session, entries: [{ ...entry, text: "v3" }] });
	expect(gui.select(".transcript .entry-text").textContent?.trim()).toBe("v1");
	expect(gui.document.querySelectorAll(".transcript article")).toHaveLength(1);
	gui.dispatch(draft, "compositionend");
	expect(gui.select(".transcript .entry-text").textContent?.trim()).toBe("v3");
	expect(gui.document.querySelectorAll(".transcript article")).toHaveLength(1);
});

test("a fresh snapshot during streaming replaces the transcript and keeps the unsent draft", async () => {
	const gui = await workbench();
	gui.control(true);
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "未发送的草稿";
	gui.dispatch(draft, "input");
	gui.emit("transcript.delta", {
		session,
		entries: [{ id: "m1", role: "assistant", at: 1, text: "部分正文" }],
	});
	expect(gui.select(".transcript .entry-text").textContent?.trim()).toBe("部分正文");
	gui.emit(
		"snapshot",
		{ ...snapshot, cursor: 9, transcript: [{ id: "m1", role: "assistant", at: 1, text: "最终正文" }] },
		9,
	);
	expect(gui.document.querySelectorAll(".transcript article")).toHaveLength(1);
	expect(gui.select(".transcript .entry-text").textContent?.trim()).toBe("最终正文");
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("未发送的草稿");
});

test("a runtime generation switch during streaming drops the previous session's entries", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("transcript.append", {
		session,
		entries: [{ id: "a1", role: "assistant", at: 1, text: "旧会话正文" }],
	});
	const otherSession = { presetId: session.presetId, sessionId: "session-b" };
	gui.emit("runtime", {
		...snapshot.runtime!,
		scope: { ...scope, sessionId: "session-b", generation: 2 },
		session: otherSession,
	});
	gui.emit("transcript.delta", {
		session: otherSession,
		entries: [{ id: "b1", role: "assistant", at: 1, text: "新会话流式" }],
	});
	expect(gui.document.querySelectorAll(".transcript article")).toHaveLength(1);
	expect(gui.select(".transcript .entry-text").textContent?.trim()).toBe("新会话流式");
	expect(gui.document.body.textContent).not.toContain("旧会话正文");
});

function choose(gui: ReturnType<typeof workbench>, value: string): void {
	// linkedom exposes select.value only through the selected option attribute.
	const select = gui.select<HTMLSelectElement>("#preset-select");
	for (const option of select.querySelectorAll("option")) {
		if (option.getAttribute("value") === value) option.setAttribute("selected", "");
		else option.removeAttribute("selected");
	}
	gui.dispatch(select, "change");
}

test("the runtime panel offers preset switching and a failed select reverts the choice", async () => {
	const gui = await workbench();
	gui.control(true);
	const alphaSession = { presetId: "alpha", sessionId: "a1" };
	gui.emit(
		"snapshot",
		{
			...snapshot,
			cursor: 9,
			workspace: {
				...snapshot.workspace,
				presets: [
					{ id: "alpha", label: "Alpha", light: false },
					{ id: "legacy", label: "legacy", light: false },
				],
			},
			runtime: {
				...snapshot.runtime!,
				status: "idle",
				jobs: [],
				scope: { ...scope, presetId: "alpha", sessionId: "a1", generation: 2 },
				session: alphaSession,
			},
			pending: [],
		},
		9,
	);
	gui.select("[data-panel=runtime]").click();
	const select = gui.select<HTMLSelectElement>("#preset-select");
	expect(select.querySelectorAll("option")).toHaveLength(2);
	expect(select.value).toBe("alpha");
	choose(gui, "legacy");
	await Bun.sleep(0);
	const command = gui.commands.at(-1)!;
	expect(command).toMatchObject({ type: "presets.select", presetId: "legacy" });
	gui.reply({ commandId: command.commandId, ok: false, message: "预设不可用" });
	await Bun.sleep(0);
	expect(gui.select(".notices").textContent).toContain("预设不可用");
	expect(gui.select<HTMLSelectElement>("#preset-select").value).toBe("alpha");
	// A successful switch re-renders from the fresh scope once the server
	// confirms and the replacement worker's snapshot lands.
	choose(gui, "legacy");
	await Bun.sleep(0);
	const retry = gui.commands.at(-1)!;
	gui.reply({ commandId: retry.commandId, ok: true, data: { preset: "legacy" } });
	gui.emit(
		"runtime",
		{
			...snapshot.runtime!,
			scope: { ...scope, presetId: "legacy", sessionId: "a1", generation: 3 },
			session: { presetId: "legacy", sessionId: "a1" },
		},
		10,
	);
	expect(gui.select<HTMLSelectElement>("#preset-select").value).toBe("legacy");
});

const linkedSession = { presetId: "other", sessionId: "old-session", title: "联调会话" };
const projectTask = {
	id: "task-1",
	number: 1,
	title: "联调验收",
	stage: "review" as const,
	focused: true,
	description: "重新连接后保留会话",
	acceptance: ["重新连接后重放消息"],
	sessions: [linkedSession],
	waiting: { kind: "user" as const, reason: "确认回归结果" },
	evidence: [],
	updatedAt: 1,
	revision: 1,
};
const projectFixture: ProjectSnapshotWire = {
	v: 1,
	projectId: scope.projectId,
	workspace: "/fixture",
	revision: 1,
	updatedAt: 1,
	tasks: [
		projectTask,
		{
			...projectTask,
			id: "task-2",
			title: "等外部服务",
			stage: "active",
			focused: false,
			waiting: { kind: "dependency", reason: "服务维护" },
			sessions: [],
		},
	],
};

test("the project view groups decisions once and returns from a linked session to the same task", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("project", projectFixture);
	const capsule = gui.select("#project-capsule");
	expect(capsule.textContent).toContain("等你 1");
	capsule.click();
	expect(gui.document.querySelectorAll('[data-task-group="waiting"] [data-project-task]')).toHaveLength(1);
	expect(gui.select('[data-project-task="task-1"]').textContent).toContain(projectTask.acceptance[0]!);
	gui.select('[data-task-session="old-session"]').click();
	const command = gui.commands.at(-1)!;
	expect(command).toMatchObject({ type: "sessions.read", session: { presetId: "other", sessionId: "old-session" } });
	gui.reply({ commandId: command.commandId, ok: true, data: { page: { session: linkedSession, entries: [] } } });
	expect(gui.select("#close-preview").textContent).toContain("返回任务");
	gui.select("#close-preview").click();
	expect(gui.document.querySelector('[data-project-task="task-1"] [data-task-session="old-session"]')).not.toBeNull();
});

test("continuing a linked conversation requests its exact preset and session", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("snapshot", {
		...snapshot,
		cursor: 2,
		pending: [],
		project: projectFixture,
		workspace: { ...snapshot.workspace, presets: [{ id: "other", label: "联调预设", light: false }] },
		runtime: { ...snapshot.runtime!, status: "idle", jobs: [] },
	});
	gui.select("#project-capsule").click();
	gui.select('[data-task-session="old-session"]').click();
	const read = gui.commands.at(-1)!;
	gui.reply({ commandId: read.commandId, ok: true, data: { page: { session: linkedSession, entries: [] } } });
	expect(gui.select("#preview-activate").textContent).toContain("联调预设");
	expect(gui.commands.some(command => command.type === "presets.select")).toBe(false);
	gui.select("#preview-activate").click();
	await Bun.sleep(0);
	expect(gui.commands.at(-1)).toMatchObject({ type: "presets.select", presetId: "other", sessionId: "old-session" });
});

test("a rejected acceptance keeps the evidence and can retry after refreshing the task", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("snapshot", { ...snapshot, cursor: 2, project: projectFixture });
	const initialRead = gui.commands.findLast(item => item.type === "project.read")!;
	gui.reply({ commandId: initialRead.commandId, ok: true, data: { project: projectFixture } });
	gui.select("#project-capsule").click();
	gui.select('[data-action="accept"]').click();
	const evidence = gui.select<HTMLTextAreaElement>('#task-form [name="summary"]');
	evidence.value = "回归用例通过";
	gui.dispatch(evidence, "input");
	gui.dispatch(gui.select("#task-form"), "submit");
	const command = gui.commands.at(-1)!;
	expect(command).toMatchObject({ type: "project.apply", expectedRevision: 1, command: { type: "accept" } });
	gui.reply({ commandId: command.commandId, ok: false, code: "conflict" });
	await Bun.sleep(0);
	const read = gui.commands.findLast(item => item.type === "project.read")!;
	gui.reply({ commandId: read.commandId, ok: true, data: { project: { ...projectFixture, revision: 2 } } });
	expect(gui.select<HTMLTextAreaElement>('#task-form [name="summary"]').value).toBe("回归用例通过");
	gui.dispatch(gui.select("#task-form"), "submit");
	expect(gui.commands.at(-1)).toMatchObject({
		type: "project.apply",
		expectedRevision: 2,
		command: { type: "accept", evidence: { kind: "user", summary: "回归用例通过" } },
	});
});

async function openTaskBoardForTest(task: ProjectSnapshotWire["tasks"][number]) {
	const gui = await workbench();
	gui.control(true);
	const project = { ...projectFixture, tasks: [task] };
	gui.emit("snapshot", {
		...snapshot,
		cursor: 2,
		pending: [],
		project,
		runtime: { ...snapshot.runtime!, status: "idle", jobs: [] },
	});
	const initial = gui.commands.findLast(item => item.type === "project.read");
	if (initial) gui.reply({ commandId: initial.commandId, ok: true, data: { project } });
	gui.select("#project-capsule").click();
	gui.document.querySelector<HTMLButtonElement>("#task-group-queued")?.click();
	return { gui, project };
}

test("starts a task from its card, links the exact new session, and never submits a message", async () => {
	const task = {
		...projectTask,
		stage: "queued" as const,
		waiting: undefined,
		sessions: [],
		nextStep: "先核对 768K 原文",
	};
	const { gui, project } = await openTaskBoardForTest(task);
	expect(gui.select(".task-next-step").textContent).toContain("先核对 768K 原文");
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	const create = gui.commands.at(-1)!;
	expect(create.type).toBe("sessions.new");
	expect(gui.select<HTMLButtonElement>("[data-task-primary]").disabled).toBe(true);
	const newSession = { presetId: session.presetId, sessionId: "minted-by-server" };
	gui.reply({ ok: true, commandId: create.commandId, data: { session: newSession } });
	await Bun.sleep(0);
	const apply = gui.commands.at(-1)!;
	expect(apply).toMatchObject({
		type: "project.apply",
		expectedRevision: 1,
		command: { type: "startSession", taskId: task.id, session: newSession },
	});
	gui.reply({
		ok: true,
		commandId: apply.commandId,
		data: { project: { ...project, revision: 2, tasks: [{ ...task, stage: "active", sessions: [newSession] }] } },
	});
	await Bun.sleep(0);
	expect(gui.document.querySelector(".project-panel")).toBeNull();
	expect(gui.commands.filter(c => c.type === "sessions.new")).toHaveLength(1);
	expect(gui.commands.some(c => c.type === "chat.submit")).toBe(false);
});

test("an association conflict retries the existing session instead of creating a duplicate", async () => {
	const task = { ...projectTask, stage: "active" as const, waiting: undefined, sessions: [] };
	const { gui, project } = await openTaskBoardForTest(task);
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	const created = gui.commands.at(-1)!;
	const newSession = { presetId: session.presetId, sessionId: "orphan-retry" };
	gui.reply({ ok: true, commandId: created.commandId, data: { session: newSession } });
	await Bun.sleep(0);
	const write = gui.commands.at(-1)!;
	gui.reply({ ok: false, commandId: write.commandId, code: "conflict" });
	await Bun.sleep(0);
	const reload = gui.commands.findLast(item => item.type === "project.read")!;
	gui.reply({ ok: true, commandId: reload.commandId, data: { project: { ...project, revision: 2 } } });
	expect(gui.select("[data-task-primary]").textContent).toBe("重试关联会话");
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	expect(gui.commands.at(-1)).toMatchObject({
		type: "project.apply",
		expectedRevision: 2,
		command: { type: "startSession", taskId: task.id, session: newSession },
	});
	expect(gui.commands.filter(item => item.type === "sessions.new")).toHaveLength(1);
});

test("continues a titled linked session with a valid activation command and keeps separate preview links", async () => {
	const other = { presetId: session.presetId, sessionId: "previous" };
	const latest = { presetId: session.presetId, sessionId: "most-recent" };
	const { gui } = await openTaskBoardForTest({
		...projectTask,
		stage: "active",
		waiting: undefined,
		sessions: [other, { ...latest, title: "已保存的会话标题" }],
		nextStep: "标注边界题",
	});
	expect(gui.document.querySelectorAll("[data-task-session]")).toHaveLength(2);
	expect(gui.select("[data-task-primary]").textContent).toBe("继续任务");
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	expect(parseGuiCommand(gui.commands.at(-1))).toMatchObject({ type: "sessions.activate", session: latest });
	expect(gui.commands.some(item => item.type === "sessions.read" && item.session.sessionId === latest.sessionId)).toBe(
		false,
	);
});

test("edits and clears a task next step without replacing its description", async () => {
	const task = { ...projectTask, nextStep: "旧的下一步", description: "保留背景" };
	const { gui } = await openTaskBoardForTest(task);
	gui.select('[data-action="edit"]').click();
	const next = gui.select<HTMLTextAreaElement>('[name="nextStep"]');
	expect(next.value).toBe(task.nextStep);
	next.value = "";
	gui.dispatch(next, "input");
	gui.dispatch(gui.select("#task-form"), "submit");
	expect(gui.commands.at(-1)).toMatchObject({
		type: "project.apply",
		command: { type: "update", taskId: task.id, nextStep: "", description: task.description },
	});
});
