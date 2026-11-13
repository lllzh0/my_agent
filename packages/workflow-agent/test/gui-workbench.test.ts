import { beforeAll, expect, test } from "bun:test";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import type { CommandResult, GuiCommand, GuiEvent, GuiSnapshot, JobSummary } from "@my-agent/workflow-ui-protocol";
import {
	parseHTML,
	type HTMLButtonElement,
	type HTMLElement,
	type HTMLInputElement,
	type HTMLTextAreaElement,
} from "linkedom";

const session = { presetId: "fixture", sessionId: "session" };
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
beforeAll(async () => {
	const build = await Bun.build({
		entrypoints: [resolve(import.meta.dir, "../../workflow-web/src/main.ts")],
		target: "browser",
		format: "iife",
	});
	script = await build.outputs[0]!.text();
});

function workbench() {
	const { window, document } = parseHTML('<html><body><div id="app"></div></body></html>');
	const commands: GuiCommand[] = [];
	const timers = new Map<() => void, number>();
	let socket: TestSocket;
	let seq = 0;
	class TestSocket {
		static OPEN = 1;
		readyState = 1;
		onclose?: (event: { code: number }) => void;
		onmessage?: (event: { data: string }) => void;

		constructor() {
			socket = this;
		}

		send(data: string) {
			const frame = JSON.parse(data) as { command?: GuiCommand };
			if (frame.command) commands.push(frame.command);
		}

		receive(frame: unknown) {
			this.onmessage?.({ data: JSON.stringify(frame) });
		}
	}

	runInNewContext(script, {
		window,
		document,
		HTMLInputElement: window.HTMLInputElement,
		HTMLTextAreaElement: window.HTMLTextAreaElement,
		WebSocket: TestSocket,
		location: { host: "127.0.0.1" },
		sessionStorage: { getItem: () => "fixture-token" },
		crypto,
		CSS: { escape: (value: string) => value },
		setTimeout: (callback: () => void, delay: number) => {
			timers.set(callback, delay);
			return callback;
		},
		clearTimeout: (callback: () => void) => timers.delete(callback),
	});

	function emit<T extends GuiEvent["type"]>(type: T, payload: Extract<GuiEvent, { type: T }>["payload"]) {
		socket.receive({
			type: "event",
			event: { v: 1, serverEpoch: "epoch", seq: ++seq, target: scope, type, payload },
		});
	}

	function select<T = HTMLElement>(selector: string): T {
		const element = document.querySelector(selector) as T | null;
		if (!element) throw new Error(`找不到 ${selector}`);
		return element;
	}

	emit("snapshot", snapshot);
	return {
		commands,
		document,
		emit,
		select,
		control: (control: boolean) => socket.receive({ type: "hello", control }),
		reply: (result: CommandResult) => socket.receive({ type: "result", result }),
		reject: (commandId: string) =>
			socket.receive({ type: "error", commandId, code: "read_only", message: "只读窗口" }),
		disconnect: () => {
			socket.readyState = 3;
			socket.onclose?.({ code: 1006 });
		},
		reconnect: () => {
			const timer = [...timers].find(([, delay]) => delay === 800)?.[0];
			if (!timer) throw new Error("找不到重连计时器");
			timers.delete(timer);
			timer();
			emit("snapshot", { ...snapshot, cursor: seq + 1 });
		},
		dispatch: (element: HTMLElement, event: string) =>
			element.dispatchEvent(new window.Event(event, { bubbles: true, cancelable: true })),
	};
}

test("streaming updates leave input elements intact and full renders retain unsent drafts", () => {
	const gui = workbench();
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
	expect(gui.select(".transcript .entry-text").textContent).toBe("完整回复");

	gui.dispatch(answer, "compositionstart");
	gui.emit("notice", { level: "info", message: "其他状态更新" });
	expect(gui.select<HTMLInputElement>(".interaction input.free-answer")).toBe(answer);
	gui.dispatch(answer, "compositionend");
	expect(gui.select<HTMLTextAreaElement>("#side-input").value).toBe("\n未发送的旁问");
	expect(gui.select<HTMLInputElement>(".interaction input.free-answer").value).toBe("未发送的回答");
});

test("sending waits for control, retains an unconfirmed draft, and permits retry after rejection", () => {
	const gui = workbench();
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
	gui.reconnect();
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

test("job controls load log text and reflect the stopped or completed job state", async () => {
	const gui = workbench();
	gui.control(true);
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
	expect(gui.select(".job-cancelled").textContent).toContain("已停止");
	expect(gui.select(".job-succeeded").textContent).toContain("已完成");
	expect(gui.document.querySelector("[data-job-stop]")).toBeNull();
	expect(gui.commands.at(-1)).toMatchObject({ type: "jobs.output", jobId: job.id });
});
