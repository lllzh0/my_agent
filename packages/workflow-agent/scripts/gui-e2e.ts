#!/usr/bin/env bun
/**
 * Local GUI end-to-end check.
 *
 * Starts a fresh `--gui` instance with a local fixture model, then drives the
 * browser-facing protocol over the real WebSocket: snapshot, sessions, chat
 * roundtrip, stop, reconnect, project records, drafts, side chat, traces and
 * the control lease. When `MY_AGENT_TEST_BROWSER` points at a Chromium-based
 * browser, the built workbench is additionally driven through the DevTools
 * protocol (no reuse of an existing profile).
 *
 * Usage:
 *   bun packages/workflow-agent/scripts/gui-e2e.ts [--report <path>] [--keep] [--session-controls]
 * Environment:
 *   MY_AGENT_TEST_BROWSER  optional browser executable for the UI leg
 *   MY_AGENT_E2E_TIMEOUT   optional overall step timeout in ms (default 240000)
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	GUI_PROTOCOL_VERSION,
	type CommandResult,
	type GuiCommand,
	type GuiEvent,
	type GuiSnapshot,
	type TranscriptPage,
} from "@z9t/workflow-ui-protocol";

import { saveConfig, type Config } from "../src/config/config";
import { fixture } from "../test/helpers";
import deepseekStreamShape from "../test/fixtures/deepseek-stream-shape.json";

const repo = path.resolve(import.meta.dir, "../../..");
const launcher = path.join(repo, "packages/workflow-agent/src/launcher.ts");
const stepTimeout = Number(process.env.MY_AGENT_E2E_TIMEOUT ?? 240_000);
const keep = process.argv.includes("--keep");
const sessionControlsOnly = process.argv.includes("--session-controls");
const reportIndex = process.argv.indexOf("--report");
const reportPath = reportIndex >= 0 ? nativePath(process.argv[reportIndex + 1] ?? "") : undefined;
const browserPath = process.env.MY_AGENT_TEST_BROWSER ? nativePath(process.env.MY_AGENT_TEST_BROWSER) : undefined;

interface StepResult {
	name: string;
	ok: boolean;
	detail?: string;
}

const results: StepResult[] = [];
const startedAt = Date.now();

function pass(name: string, detail?: string): void {
	results.push({ name, ok: true, ...(detail ? { detail } : {}) });
	console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
}

function fail(name: string, detail: string): void {
	results.push({ name, ok: false, detail });
	console.log(`FAIL  ${name} — ${detail}`);
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	const { promise, resolve } = Promise.withResolvers<T>();
	return { promise, resolve };
}

/** Accepts MSYS-style `/e/...` paths from Git Bash and returns a native path. */
function nativePath(value: string): string {
	const match = /^\/([a-zA-Z])\/(.*)$/.exec(value);
	return process.platform === "win32" && match ? `${match[1]!.toUpperCase()}:/${match[2]}` : value;
}

/** Windows signals do not reach grandchildren; the whole tree must be killed explicitly. */
function killTree(pid: number): void {
	if (process.platform !== "win32") return;
	Bun.spawnSync(["taskkill", "/T", "/F", "/PID", String(pid)], { stdout: "ignore", stderr: "ignore" });
}

const toPosix = (value: string) => value.replaceAll("\\", "/");

class ProtoClient {
	readonly #socket: WebSocket;
	#events: GuiEvent[] = [];
	#frames: Record<string, unknown>[] = [];
	#results = new Map<string, CommandResult>();
	readonly #waiters = new Set<() => void>();
	readonly #token: string;
	readonly #url: string;
	private constructor(url: string, token: string) {
		this.#url = url;
		this.#token = token;
		this.#socket = new WebSocket(url, ["gui.v1", token]);
		this.#socket.onmessage = event => {
			const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
			this.#frames.push(frame);
			if (frame.type === "event") this.#events.push(frame.event as GuiEvent);
			else if (frame.type === "result") {
				const result = frame.result as CommandResult;
				this.#results.set(result.commandId, result);
			}
			for (const waiter of this.#waiters) waiter();
		};
	}

	static async connect(url: string, token: string, timeout = 15_000): Promise<ProtoClient> {
		const client = new ProtoClient(url, token);
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("WebSocket 连接超时")), timeout);
			client.#socket.onopen = () => {
				clearTimeout(timer);
				resolve();
			};
			client.#socket.onerror = () => {
				clearTimeout(timer);
				reject(new Error("WebSocket 连接失败"));
			};
		});
		return client;
	}

	get token(): string {
		return this.#token;
	}

	get url(): string {
		return this.#url;
	}

	get events(): readonly GuiEvent[] {
		return this.#events;
	}

	get frames(): readonly Record<string, unknown>[] {
		return this.#frames;
	}

	send(message: unknown): void {
		this.#socket.send(JSON.stringify(message));
	}

	async waitWhere<T>(read: () => T | undefined, timeout = stepTimeout, label = "等待协议事件"): Promise<T> {
		const deadline = Date.now() + timeout;
		for (;;) {
			const value = read();
			if (value !== undefined) return value;
			if (Date.now() > deadline) throw new Error(`${label} 超时（${timeout}ms）`);
			const signal = deferred<void>();
			this.#waiters.add(signal.resolve);
			try {
				await Promise.race([signal.promise, Bun.sleep(50).then(() => undefined)]);
			} finally {
				this.#waiters.delete(signal.resolve);
			}
		}
	}

	waitEvent(predicate: (event: GuiEvent) => boolean, timeout = stepTimeout, label?: string): Promise<GuiEvent> {
		let cursor = 0;
		const read = (): GuiEvent | undefined => {
			for (; cursor < this.#events.length; cursor++) {
				const event = this.#events[cursor]!;
				if (predicate(event)) return event;
			}
			return undefined;
		};
		return this.waitWhere(read, timeout, label);
	}

	waitResult(commandId: string, timeout = stepTimeout): Promise<CommandResult> {
		return this.waitWhere(() => this.#results.get(commandId), timeout, `等待命令结果 ${commandId}`);
	}

	waitFrame(type: string, timeout = stepTimeout): Promise<Record<string, unknown>> {
		let cursor = 0;
		const read = (): Record<string, unknown> | undefined => {
			for (; cursor < this.#frames.length; cursor++) {
				const frame = this.#frames[cursor]!;
				if (frame.type === type) return frame;
			}
			return undefined;
		};
		return this.waitWhere(read, timeout, `等待帧 ${type}`);
	}

	close(): void {
		this.#socket.close();
	}
}

function command(body: Record<string, unknown>, controllerId = "e2e-controller"): GuiCommand {
	return {
		v: GUI_PROTOCOL_VERSION,
		commandId: `e2e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
		controllerId,
		...body,
	} as GuiCommand;
}

async function request(
	client: ProtoClient,
	body: Record<string, unknown>,
	timeout = stepTimeout,
	controllerId = "e2e-controller",
): Promise<CommandResult> {
	const built = command(body, controllerId);
	client.send({ type: "command", command: built });
	return client.waitResult(built.commandId, timeout);
}

function runtimeScopeOf(snapshot: GuiSnapshot) {
	const scope = snapshot.runtime?.scope;
	if (!scope) throw new Error("快照没有运行时作用域");
	return scope;
}
interface CdpResult<T> {
	result?: { value?: T };
	exceptionDetails?: { text: string; exception?: { description?: string } };
}

class CdpSession {
	readonly #socket: WebSocket;
	#id = 0;
	#pending = new Map<number, (message: Record<string, unknown>) => void>();

	private constructor(socket: WebSocket) {
		this.#socket = socket;
		socket.onmessage = event => {
			const message = JSON.parse(String(event.data)) as Record<string, unknown>;
			const id = message.id;
			if (typeof id !== "number") return;
			this.#pending.get(id)?.(message);
			this.#pending.delete(id);
		};
	}

	static async connect(webSocketUrl: string): Promise<CdpSession> {
		const socket = new WebSocket(webSocketUrl);
		await new Promise<void>((resolve, reject) => {
			socket.onopen = () => resolve();
			socket.onerror = () => reject(new Error("CDP 连接失败"));
		});
		return new CdpSession(socket);
	}

	async call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
		const id = ++this.#id;
		const response = await new Promise<Record<string, unknown>>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new Error(`CDP ${method} 超时`));
			}, 30_000);
			this.#pending.set(id, message => {
				clearTimeout(timer);
				resolve(message);
			});
			this.#socket.send(JSON.stringify({ id, method, params }));
		});
		if (response.error) throw new Error(`CDP ${method} 失败：${JSON.stringify(response.error)}`);
		return response.result as T;
	}

	async evaluate<T>(expression: string, awaitPromise = true): Promise<T | undefined> {
		const result = await this.call<CdpResult<T>>("Runtime.evaluate", {
			expression,
			returnByValue: true,
			awaitPromise,
		});
		if (result.exceptionDetails)
			throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
		return result.result?.value;
	}

	async waitFor<T>(expression: string, timeoutMs: number, label: string): Promise<T> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const value = await this.evaluate<T>(expression);
			if (value) return value;
			if (Date.now() > deadline) throw new Error(`浏览器等待超时：${label}`);
			await Bun.sleep(250);
		}
	}

	close(): void {
		this.#socket.close();
	}
}

interface BrowserEvidence {
	steps: StepResult[];
	screenshot?: string;
	widths: Record<string, boolean>;
	darkMode: boolean;
}

/** Drives the built workbench in a throwaway headless browser profile via CDP. */
async function browserLeg(url: string, token: string, outDir: string, workspace: string): Promise<BrowserEvidence> {
	if (!browserPath) throw new Error("MY_AGENT_TEST_BROWSER 未设置");
	const base = url.split("/#")[0]!;
	const minted = await fetch(`${base}/api/ticket`, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, origin: base },
	});
	if (!minted.ok) throw new Error(`浏览器票据补发失败（${minted.status}）`);
	const ticket = ((await minted.json()) as { ticket: string }).ticket;
	const browserUrl = `${base}/#ticket=${ticket}`;
	const evidence: BrowserEvidence = { steps: [], widths: {}, darkMode: false };
	const profile = await fs.mkdtemp(path.join(os.tmpdir(), "gui-e2e-profile-"));
	const browser = Bun.spawn(
		[
			browserPath,
			"--headless=new",
			"--disable-gpu",
			"--no-first-run",
			"--no-default-browser-check",
			"--remote-debugging-port=0",
			`--user-data-dir=${profile}`,
			"--window-size=1440,900",
			"about:blank",
		],
		{ stdin: "ignore", stdout: "ignore", stderr: "ignore" },
	);
	let cdp: CdpSession | undefined;
	try {
		const deadline = Date.now() + 20_000;
		let targets: { type: string; webSocketDebuggerUrl: string }[] = [];
		while (Date.now() < deadline) {
			const devToolsPort = await Bun.file(path.join(profile, "DevToolsActivePort"))
				.text()
				.catch(() => "");
			const port = Number(devToolsPort.split("\n", 1)[0]);
			if (port > 0) {
				const found = await fetch(`http://127.0.0.1:${port}/json/list`)
					.then(response => response.json() as Promise<typeof targets | null>)
					.catch(() => null);
				if (Array.isArray(found)) targets = found;
				if (targets.some(target => target.type === "page")) break;
			}
			await Bun.sleep(250);
		}
		const page = targets.find(target => target.type === "page");
		if (!page) throw new Error("浏览器没有可用的 page target");
		cdp = await CdpSession.connect(page.webSocketDebuggerUrl);
		await cdp.call("Page.enable");
		await cdp.call("Runtime.enable");
		await cdp.call("Page.navigate", { url: browserUrl });
		await cdp.waitFor(
			`document.querySelector(".status-open") !== null && !location.hash.includes("ticket")`,
			90_000,
			"工作台完成认证并移除地址栏中的一次性票据",
		);
		evidence.steps.push({ name: "浏览器: 页面认证与连接", ok: true });
		pass("浏览器: 页面认证与连接");
		if (sessionControlsOnly) {
			await verifySessionCommands(cdp);
			return evidence;
		}

		await cdp.evaluate(`(() => {
			const original = WebSocket.prototype.send;
			const watched = new WeakSet();
			window.gapResumes = 0;
			WebSocket.prototype.send = function(data) {
				if (!watched.has(this)) {
					watched.add(this);
					const receive = this.onmessage;
					this.onmessage = function(event) {
						const frame = JSON.parse(event.data);
						if (!window.gapDropped && frame.event?.type === "transcript.append"
							&& frame.event.payload.entries.some(entry => entry.role === "user"
								&& entry.text === "请用一句话确认收到。")) {
							window.gapDropped = true;
							return;
						}
						return receive.call(this, event);
					};
				}
				if (JSON.parse(data).type === "resume") window.gapResumes++;
				return original.call(this, data);
			};
		})()`);
		const baseline =
			(await cdp.evaluate<number>(`document.querySelectorAll(".entry.role-assistant .entry-text").length`)) ?? 0;
		await cdp.evaluate(`(() => {
			const original = WebSocket.prototype.send;
			window.chatSubmits = 0;
			WebSocket.prototype.send = function(data) {
				if (JSON.parse(data).command?.type === "chat.submit") window.chatSubmits++;
				return original.call(this, data);
			};
			window.restoreChatSend = () => { WebSocket.prototype.send = original; };
			const draft = document.querySelector("#draft");
			draft.focus();
			draft.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
			draft.value = "请用一句话确认收到。";
			draft.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
			draft.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true }));
			document.querySelector("#composer").requestSubmit();
		})()`);
		if ((await cdp.evaluate<number>(`window.chatSubmits`)) !== 0) throw new Error("输入法选词阶段发送了聊天命令");
		await cdp.evaluate(`(() => {
			const draft = document.querySelector("#draft");
			draft.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
			const currentDraft = document.querySelector("#draft");
			currentDraft.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
		})()`);
		if ((await cdp.evaluate<number>(`window.chatSubmits`)) !== 0) throw new Error("Shift+Enter 发送了聊天命令");
		await cdp.evaluate(`document.querySelector("#draft").dispatchEvent(new KeyboardEvent("keydown", {
			key: "Enter", bubbles: true, cancelable: true,
		}))`);
		if ((await cdp.evaluate<number>(`window.chatSubmits`)) !== 1)
			throw new Error("输入法确认后的 Enter 没有恰好发送一次");
		await cdp.evaluate(`window.restoreChatSend()`);
		pass("浏览器: 中文输入法合成、Shift+Enter 和确认后发送");
		await cdp.waitFor(
			`(() => {
				const entries = [...document.querySelectorAll(".entry.role-assistant .entry-text")];
				return entries.length > ${baseline} && entries.at(-1).textContent.trim() === "LOCAL_GUI_OK";
			})()`,
			180_000,
			"浏览器内收到助手回复",
		);
		evidence.steps.push({ name: "浏览器: 发送消息并收到回复", ok: true });
		pass("浏览器: 发送消息并收到回复", "LOCAL_GUI_OK");
		if (
			!(await cdp.evaluate(`window.gapDropped && window.gapResumes === 1
			&& [...document.querySelectorAll(".chat .role-user .entry-text")]
				.filter(entry => entry.textContent.trim() === "请用一句话确认收到。").length === 1`))
		)
			throw new Error("缺号后未通过服务端重放补齐用户消息，或发生重复");
		pass("浏览器: 丢弃一帧后主动重放，用户消息恢复且无重复");

		await cdp.waitFor(
			`document.querySelector(".session.active .session-badge.status-idle") !== null`,
			15_000,
			"活动会话状态徽标",
		);
		pass("浏览器: 会话状态徽标");

		await cdp.evaluate(`document.querySelector("[data-task-view='']")?.click()`);
		await cdp.evaluate(`document.querySelector('#task-group-done[aria-expanded="false"]')?.click()`);
		await cdp.waitFor(`document.querySelector("[data-action=link]") !== null`, 15_000, "打开关联任务面板");
		await cdp.evaluate(`document.querySelector("[data-action=link]")?.click()`);
		await cdp.waitFor(
			`document.querySelector(".chat [data-task-view]")?.textContent.includes("T1")`,
			15_000,
			"聊天顶部显示关联任务 T1",
		);
		await cdp.evaluate(
			`document.querySelector("#close-panel")?.click(); document.querySelector(".chat [data-task-view]")?.click();`,
		);
		await cdp.waitFor(
			`document.querySelector(".project-panel [data-task-session]") !== null`,
			15_000,
			"打开关联任务",
		);
		await cdp.evaluate(`document.querySelector(".project-panel [data-task-session]")?.click()`);
		await cdp.waitFor(
			`document.querySelector(".preview-overlay .session-tasks button")?.textContent.includes("T1")`,
			15_000,
			"从任务返回只读会话",
		);
		await cdp.evaluate(`document.querySelector("#close-preview")?.click()`);
		await cdp.waitFor(
			`document.querySelector(".project-panel [data-task-session]") !== null`,
			15_000,
			"关闭会话预览后返回原任务",
		);
		await cdp.evaluate(`document.querySelector("#close-panel")?.click()`);
		pass("浏览器: 任务与会话双向导航");

		await cdp.evaluate(`(() => {
			const search = document.querySelector("#session-search");
			search.focus();
			search.value = "确认收到";
			search.dispatchEvent(new Event("input", { bubbles: true }));
		})()`);
		await cdp.waitFor(
			`document.querySelector("[data-search-hit] mark")?.textContent === "确认收到"`,
			15_000,
			"搜索已保存会话正文",
		);
		await cdp.evaluate(`window.activeBeforeLocate = document.querySelector(".session.active")?.dataset.session;
			document.querySelector("[data-search-hit]")?.click()`);
		await cdp.waitFor(
			`(() => {
			const mark = document.querySelector(".preview-transcript mark");
			const view = document.querySelector(".preview-transcript")?.getBoundingClientRect();
			const rect = mark?.getBoundingClientRect();
			return mark?.textContent === "确认收到" && view && rect && rect.top >= view.top && rect.bottom <= view.bottom
				&& window.activeBeforeLocate === document.querySelector(".session.active")?.dataset.session;
		})()`,
			15_000,
			"搜索滚到正文命中词并保留执行会话",
		);
		await cdp.evaluate(`document.querySelector("#close-preview")?.click()`);
		pass("浏览器: 正文搜索定位且不激活会话");

		await cdp.evaluate(`document.querySelector("#draft").dispatchEvent(new KeyboardEvent("keydown", {
			key: "f", metaKey: true, bubbles: true, cancelable: true,
		}))`);
		await cdp.waitFor(`document.activeElement?.id === "conversation-search"`, 15_000, "Cmd+F 聚焦本会话查找");
		await cdp.evaluate(`(() => {
			const search = document.querySelector("#conversation-search");
			search.value = "确认收到";
			search.dispatchEvent(new Event("input", { bubbles: true }));
		})()`);
		await cdp.waitFor(
			`document.querySelector(".conversation-search-panel [data-search-hit] mark")?.textContent === "确认收到"`,
			15_000,
			"本会话查找显示命中的正文",
		);
		await cdp.evaluate(`document.querySelector(".conversation-search-panel [data-search-hit]").click()`);
		await cdp.waitFor(
			`document.querySelector(".preview-transcript mark")?.textContent === "确认收到"
				&& window.activeBeforeLocate === document.querySelector(".session.active")?.dataset.session`,
			15_000,
			"本会话查找定位到保存的消息并保持当前会话",
		);
		await cdp.evaluate(`document.querySelector("#close-preview").click()`);
		pass("浏览器: Cmd+F 查询本会话并高亮定位正文");

		await cdp.evaluate(`(() => {
			const original = WebSocket.prototype.send;
			let release;
			window.navActivationSent = false;
			WebSocket.prototype.send = function(data) {
				const frame = JSON.parse(data);
				if (frame.command?.type === "sessions.activate") window.navActivationSent = true;
				if (frame.command?.type === "ui.save" && !release) {
					release = () => original.call(this, data);
					window.releaseNavDraft = release;
					return;
				}
				return original.call(this, data);
			};
			window.restoreNavSend = () => { WebSocket.prototype.send = original; };
			const draft = document.querySelector("#draft");
			draft.value = "搜索时保留这份草稿";
			draft.dispatchEvent(new Event("input", { bubbles: true }));
			document.querySelector(".session:not(.active)")?.click();
		})()`);
		await cdp.waitFor(`document.querySelector("#preview-activate:not(:disabled)")`, 15_000, "查看目标会话");
		await cdp.evaluate(`document.querySelector("#preview-activate").click()`);
		await cdp.waitFor(`typeof window.releaseNavDraft === "function"`, 15_000, "暂缓会话切换前的草稿保存");
		await cdp.evaluate(`(() => {
			const search = document.querySelector("#session-search");
			search.value = "确认收到";
			search.dispatchEvent(new Event("input", { bubbles: true }));
			window.releaseNavDraft();
		})()`);
		await cdp.waitFor(
			`document.querySelector("[data-search-hit] mark")?.textContent === "确认收到"`,
			15_000,
			"新搜索没有被迟到的会话切换覆盖",
		);
		if (await cdp.evaluate<boolean>(`window.navActivationSent`)) throw new Error("旧会话切换仍被发送");
		await cdp.evaluate(`window.restoreNavSend(); document.querySelector("#close-search")?.click()`);
		pass("浏览器: 草稿保存期间的新搜索取消旧会话切换");

		await cdp.evaluate(`(() => {
			const draft = document.querySelector("#draft");
			draft.focus();
			draft.value = "$bro";
			draft.setSelectionRange(4, 4);
			draft.dispatchEvent(new Event("input", { bubbles: true }));
		})()`);
		await cdp.waitFor(
			`(() => {
			const description = document.querySelector("#skill-list button > span");
			return description && getComputedStyle(description).webkitLineClamp === "2"
				&& description.scrollHeight > description.clientHeight;
		})()`,
			15_000,
			"技能简介两行截断",
		);
		await cdp.evaluate(`document.querySelector("#skill-summary")?.click()`);
		await cdp.waitFor(
			`document.querySelector("#skill-description[open] p")?.textContent.length >= 1000`,
			15_000,
			"完整技能说明",
		);
		const beforeSkill = await cdp.evaluate<number>(`document.querySelectorAll(".entry.role-assistant").length`);
		await cdp.evaluate(`document.querySelector("#draft")?.dispatchEvent(new KeyboardEvent("keydown", {
			key: "Enter", bubbles: true, cancelable: true,
		}))`);
		await cdp.waitFor(
			`document.querySelector("#draft")?.value === "$browser-skill "
			&& document.querySelectorAll(".entry.role-assistant").length === ${beforeSkill}`,
			15_000,
			"Enter 只补全",
		);
		await cdp.evaluate(`document.querySelector("#composer")?.requestSubmit()`);
		await cdp.waitFor(
			`document.querySelectorAll(".entry.role-assistant").length > ${beforeSkill}`,
			15_000,
			"第二次提交执行技能",
		);
		pass("浏览器: 技能摘要、完整说明、键盘补全和实际调用");

		const beforeGated = await cdp.evaluate<number>(`document.querySelectorAll(".entry.role-assistant").length`);
		await cdp.evaluate(`(() => {
			const draft = document.querySelector("#draft");
			draft.value = "$browser-gated 审批用例";
			draft.setSelectionRange(draft.value.length, draft.value.length);
			draft.dispatchEvent(new Event("input", { bubbles: true }));
			document.querySelector("#composer")?.requestSubmit();
		})()`);
		const waitingSkill = `document.querySelector(".interaction h3")?.textContent.includes("browser-gated")
			&& document.querySelector(".session.active .status-approval") !== null && document.title.includes("1 等待处理")`;
		await cdp.waitFor(waitingSkill, 15_000, "技能临时审批、会话徽标和标签页计数");
		await cdp.evaluate(`document.querySelector("#reply-jump").click()`);
		await cdp.waitFor(
			`document.querySelector("#reply-status")?.textContent === "等待你批准" &&
				document.activeElement?.matches(".interaction") &&
				document.activeElement?.textContent.includes("browser-gated")`,
			15_000,
			"运行状态可定位到当前审批",
		);
		await cdp.evaluate(`document.querySelector(".interaction [data-decision=deny]")?.click()`);
		await cdp.waitFor(
			`!document.title.includes("等待处理") && document.querySelector(".notice-error") !== null
			&& document.querySelector("#draft")?.value === "$browser-gated 审批用例"
			&& document.querySelectorAll(".entry.role-assistant").length === ${beforeGated}`,
			15_000,
			"拒绝保留草稿",
		);
		await cdp.evaluate(`document.querySelector("#composer")?.requestSubmit()`);
		await cdp.waitFor(waitingSkill, 15_000, "重新请求一次性技能授权");
		await cdp.evaluate(`document.querySelector(".interaction [data-decision=once]")?.click()`);
		await cdp.waitFor(
			`!document.title.includes("等待处理")
			&& document.querySelectorAll(".entry.role-assistant").length > ${beforeGated}
			&& Array.from(document.querySelectorAll(".entry.role-user")).some(entry => entry.textContent.includes("$browser-gated 审批用例"))`,
			15_000,
			"单次授权后执行并显示用户调用文字",
		);
		pass("浏览器: 真实技能审批、运行状态定位、徽标和标签页计数");

		await cdp.waitFor(
			`document.querySelector(".session.active .status-idle") !== null && document.querySelector("#draft")?.value === ""`,
			15_000,
			"等待保存最后一条回复",
		);
		await cdp.evaluate(`window.fragmentSession = document.querySelector(".session.active").dataset.session;
			document.querySelector("#open-history")?.click()`);
		await cdp.waitFor(
			`document.querySelectorAll(".preview-transcript .role-user [data-attach-fragment]").length >= 3`,
			15_000,
			"历史显示不同轮次的已保存消息",
		);
		// Add in reverse order to test chronological grouping across intervening messages.
		for (const body of ["$browser-gated 审批用例", "请用一句话确认收到。"]) {
			const source = `Array.from(document.querySelectorAll(".preview-transcript .role-user"))
				.find(entry => entry.querySelector(".entry-text")?.textContent.trim() === ${JSON.stringify(body)})
				?.querySelector("[data-attach-fragment]:not(:disabled)")`;
			await cdp.waitFor(`Boolean(${source})`, 15_000, `片段原文可选择（${body}）`);
			await cdp.evaluate(`(${source})?.click()`);
			await cdp.waitFor(
				`document.querySelector("#fragment-task")?.selectedOptions[0]?.textContent.includes("T1")`,
				15_000,
				`选择任务 T1（${body}）`,
			);
			await cdp.evaluate(`document.querySelector("#fragment-form")?.requestSubmit()`);
			await cdp.waitFor(
				`!document.querySelector("#fragment-form") && document.querySelector(".preview-overlay [role=status]")?.textContent.includes("已添加到任务")`,
				15_000,
				"保存任务片段",
			);
		}
		await cdp.evaluate(
			`document.querySelector("#close-preview")?.click(); document.querySelector("#new-session")?.click()`,
		);
		await cdp.waitFor(
			`document.querySelector(".session.active")?.dataset.session !== undefined
				&& document.querySelector(".session.active")?.dataset.session !== window.fragmentSession`,
			15_000,
			"切到另一条执行会话",
		);
		await cdp.evaluate(`window.fragmentExecution = document.querySelector(".session.active").dataset.session;
			document.querySelector("[data-panel=project]")?.click()`);
		await cdp.waitFor(
			`(() => {
			const fragments = Array.from(document.querySelectorAll(".task-fragments .fragment-open span:last-child"));
			return fragments.length === 2 && fragments[0].textContent === "请用一句话确认收到。"
				&& fragments[1].textContent === "$browser-gated 审批用例";
		})()`,
			15_000,
			"任务卡只汇集两个选中的片段并按原文时间排序",
		);
		await cdp.evaluate(`(() => {
			const original = WebSocket.prototype.send;
			WebSocket.prototype.send = function(data) {
				const command = JSON.parse(data).command;
				if (command?.type !== "sessions.read" || !command.sourceId) return original.call(this, data);
				WebSocket.prototype.send = original;
				const listener = event => {
					if (JSON.parse(event.data).result?.commandId !== command.commandId) return;
					window.fragmentReadFinished = true;
					this.removeEventListener("message", listener);
				};
				this.addEventListener("message", listener);
				window.releaseFragmentRead = () => original.call(this, data);
			};
			document.querySelector(".task-fragments .fragment-open")?.click();
			document.querySelector("#close-panel")?.click();
			window.releaseFragmentRead?.();
		})()`);
		await cdp.waitFor(
			`window.fragmentReadFinished && !document.querySelector(".preview-overlay")`,
			15_000,
			"关闭任务面板后迟到的原文读取不会抢回界面",
		);
		await cdp.evaluate(`document.querySelector("[data-panel=project]")?.click()`);
		await cdp.evaluate(`document.querySelector(".task-fragments .fragment-open")?.click()`);
		await cdp.waitFor(
			`document.querySelector(".preview-transcript .entry-focused .entry-text")?.textContent === "请用一句话确认收到。"
				&& document.querySelector(".session.active")?.dataset.session === window.fragmentExecution`,
			15_000,
			"从任务定位旧会话且保留执行会话",
		);
		await cdp.evaluate(`document.querySelector("#close-preview")?.click()`);
		await cdp.waitFor(
			`document.activeElement === document.querySelector(".task-fragments .fragment-open")`,
			15_000,
			"返回任务卡恢复阅读焦点",
		);
		await cdp.evaluate(`document.querySelector("[data-remove-fragment]")?.click()`);
		await cdp.waitFor(
			`document.querySelectorAll(".task-fragments .fragment-open").length === 1
				&& document.querySelector(".task-fragments .fragment-open")?.textContent.includes("$browser-gated 审批用例")`,
			15_000,
			"移除关联后保留另一条片段",
		);
		await cdp.evaluate(`document.querySelector("#close-panel")?.click()`);
		pass("浏览器: 添加非连续任务片段、跨会话跳转、返回及移除");

		await verifyDraftRecovery(cdp);
		await verifySideChat(cdp);
		await verifyTracePanel(cdp);
		await verifyCodeMode(cdp);
		await verifyInterruptedReply(cdp);
		await verifyProjectAcceptance(cdp, workspace);
		await verifySessionCommands(cdp);

		for (const width of [1440, 1024, 768, 390]) {
			await cdp.call("Emulation.setDeviceMetricsOverride", {
				width,
				height: 900,
				deviceScaleFactor: 1,
				mobile: width < 800,
			});
			await Bun.sleep(150);
			const overflow = await cdp.evaluate<string>(
				`document.documentElement.scrollWidth > window.innerWidth + 1 ? String(document.documentElement.scrollWidth) : ""`,
			);
			evidence.widths[String(width)] = !overflow;
			if (overflow) fail(`浏览器: ${width}px 无横向溢出`, `scrollWidth=${overflow}`);
			else pass(`浏览器: ${width}px 无横向溢出`);
		}
		await cdp.evaluate(`document.querySelector("#toggle-sidebar").click()`);
		await cdp.waitFor(
			`document.querySelector(".sidebar.sidebar-open")?.contains(document.activeElement)
			&& document.querySelector(".chat").inert`,
			5_000,
			"窄窗打开会话抽屉后焦点移入",
		);
		await cdp.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {
			key: "Escape", bubbles: true, cancelable: true,
		}))`);
		await cdp.waitFor(
			`document.activeElement?.id === "toggle-sidebar" && !document.querySelector(".chat").inert`,
			5_000,
			"Esc 关闭抽屉并把焦点还给会话按钮",
		);
		pass("浏览器: 窄窗会话抽屉键盘及焦点返回");

		await cdp.call("Emulation.setEmulatedMedia", {
			features: [{ name: "prefers-color-scheme", value: "light" }],
		});
		const lightBackground = await cdp.evaluate<string>(`getComputedStyle(document.body).backgroundColor`);
		await cdp.call("Emulation.setEmulatedMedia", {
			features: [{ name: "prefers-color-scheme", value: "dark" }],
		});
		await Bun.sleep(200);
		const darkBackground = await cdp.evaluate<string>(`getComputedStyle(document.body).backgroundColor`);
		evidence.darkMode = Boolean(lightBackground && darkBackground && lightBackground !== darkBackground);
		if (evidence.darkMode) pass("浏览器: 明暗模式切换", `${lightBackground} → ${darkBackground}`);
		else fail("浏览器: 明暗模式切换", `${lightBackground} 未变化`);

		await cdp.call("Emulation.clearDeviceMetricsOverride");
		await cdp.call("Emulation.setEmulatedMedia", { features: [] });
		await Bun.sleep(200);
		const screenshot = await cdp.call<{ data: string }>("Page.captureScreenshot", { format: "png" });
		const screenshotPath = path.join(outDir, `gui-e2e-${Date.now()}.png`);
		await Bun.write(screenshotPath, Buffer.from(screenshot.data, "base64"));
		evidence.screenshot = screenshotPath;
		pass("浏览器: 工作台截图", screenshotPath);
	} finally {
		cdp?.close();
		killTree(browser.pid);
		browser.kill("SIGKILL");
		await browser.exited.catch(() => {});
		await fs.rm(profile, { recursive: true, force: true }).catch(() => {});
	}
	return evidence;
}

async function enterDraft(cdp: CdpSession, text: string): Promise<void> {
	await cdp.evaluate(`(() => {
		const draft = document.querySelector("#draft");
		draft.value = ${JSON.stringify(text)};
		draft.dispatchEvent(new Event("input", { bubbles: true }));
	})()`);
	await cdp.waitFor(`document.querySelector(".draft-status")?.textContent === "草稿已保存"`, 15_000, "等待草稿写入");
}

async function verifySessionCommands(cdp: CdpSession): Promise<void> {
	await cdp.evaluate(
		`document.querySelector("#close-panel")?.click(); document.querySelector("#close-preview")?.click()`,
	);
	const active = 'document.querySelector(".session.active")?.dataset.session';
	const submit = async (text: string) => {
		await enterDraft(cdp, text);
		await cdp.evaluate(`document.querySelector("#draft").dispatchEvent(new KeyboardEvent("keydown", {
			key: "Enter", bubbles: true, cancelable: true,
		}))`);
	};
	const original = await cdp.evaluate<string>(active);
	await enterDraft(cdp, "/");
	await cdp.waitFor(`document.querySelector('#slash-list [data-slash="new"]')`, 5_000, "斜杠命令菜单");
	await cdp.evaluate(`document.querySelector("#draft").dispatchEvent(new KeyboardEvent("keydown", {
		key: "ArrowDown", bubbles: true, cancelable: true,
	}))`);
	await cdp.waitFor(
		`document.querySelector('#slash-list [aria-selected="true"] [data-slash="new"]')`,
		5_000,
		"方向键切换命令",
	);
	await cdp.evaluate(`document.querySelector("#draft").dispatchEvent(new KeyboardEvent("keydown", {
		key: "Enter", bubbles: true, cancelable: true,
	}))`);
	await cdp.waitFor(`${active} && ${active} !== ${JSON.stringify(original)}`, 30_000, "从命令菜单新建会话");
	await submit("/plan on");
	await cdp.waitFor('document.querySelector("#plan-toggle").checked', 15_000, "斜杠命令设置计划模式");
	await submit("/plan off");
	await cdp.waitFor('!document.querySelector("#plan-toggle").checked', 15_000, "退出计划模式");
	const session = await cdp.evaluate<string>(active);
	const row = `document.querySelector('.session[data-session="${session}"]')`;
	const menu = `document.querySelector('[data-manage-session="${session}"]')`;
	await submit("/rename GUI 会话管理验收");
	await cdp.waitFor(`${row}?.textContent.includes("GUI 会话管理验收")`, 15_000, "斜杠命令重命名当前会话");
	await cdp.waitFor(
		'!document.querySelector(".transcript .role-user") && document.querySelector("#draft")?.value === ""',
		10_000,
		"斜杠命令未进入聊天记录",
	);
	pass("浏览器: 斜杠菜单、键盘导航与命令派发");

	const action = async (name: string) => {
		await cdp.evaluate(`${menu}.click(); document.querySelector('[data-session-action="${name}"]').click()`);
	};
	await action("pin");
	await cdp.waitFor(`${row}?.textContent.includes("已置顶")`, 15_000, "置顶状态");
	await action("archive");
	await cdp.waitFor(`!${row}`, 15_000, "归档项移出未归档列表");
	await cdp.evaluate('document.querySelector("#show-archived-sessions").click()');
	await cdp.waitFor(row, 5_000, "归档列表仍包含会话");
	await action("archive");
	await cdp.waitFor(`!${row}`, 15_000, "会话移出归档列表");
	await cdp.evaluate('document.querySelector("#show-recent-sessions").click()');
	await cdp.waitFor(row, 5_000, "恢复到未归档列表");
	await action("delete");
	await cdp.evaluate(`document.querySelector('[data-session-action="cancel"]').click()`);
	await cdp.waitFor(row, 5_000, "取消删除保留会话");
	await cdp.evaluate(`document.querySelector('[data-session-action="delete"]').click();
		document.querySelector('[data-session-action="confirm-delete"]').click()`);
	await cdp.waitFor(
		`!${row} && ${active} && ${active} !== ${JSON.stringify(session)}`,
		30_000,
		"删除当前会话并切到新会话",
	);
	pass("浏览器: 会话置顶、归档、恢复、取消与永久删除");
}

async function verifyDraftRecovery(cdp: CdpSession): Promise<void> {
	const active = `document.querySelector(".session.active")?.dataset.session`;
	const current = await cdp.evaluate<string>(active);
	const previous = await cdp.evaluate<string>(`window.fragmentSession`);
	if (!current || !previous || current === previous) throw new Error("草稿验收需要两个不同会话");
	const originalDraft = "GUI 验收：旧会话未发送草稿";
	const currentDraft = "GUI 验收：当前会话待发送草稿";
	const activate = async (session: string, text: string): Promise<void> => {
		await cdp.evaluate(`Array.from(document.querySelectorAll(".session"))
			.find(button => button.dataset.session === ${JSON.stringify(session)}).click()`);
		await cdp.waitFor(`document.querySelector("#preview-activate:not(:disabled)")`, 15_000, "等待只读预览");
		await cdp.evaluate(`document.querySelector("#preview-activate").click()`);
		await cdp.waitFor(
			`${active} === ${JSON.stringify(session)} && document.querySelector("#draft")?.value === ${JSON.stringify(text)}`,
			15_000,
			"等待目标会话恢复自己的草稿",
		);
	};
	const reload = async (expectedDraft: string, submittedCount: number): Promise<void> => {
		await cdp.evaluate(`window.beforeDraftReload = true`);
		await cdp.call("Page.reload");
		await cdp.waitFor(
			`!window.beforeDraftReload && document.querySelector(".status-open") && !location.hash.includes("ticket")
			&& ${active} === ${JSON.stringify(current)} && document.querySelector("#draft")?.value === ${JSON.stringify(expectedDraft)}
			&& Array.from(document.querySelectorAll(".entry.role-user .entry-text")).filter(entry => entry.textContent === ${JSON.stringify(currentDraft)}).length === ${submittedCount}`,
			20_000,
			"刷新后检查会话、草稿和已发送消息数",
		);
	};

	await enterDraft(cdp, currentDraft);
	await activate(previous, "");
	await enterDraft(cdp, originalDraft);
	await activate(current, currentDraft);
	await reload(currentDraft, 0);
	await cdp.evaluate(`document.querySelector("[data-panel=project]").click();
		document.querySelector('#task-group-done[aria-expanded="false"]')?.click();`);
	await cdp.waitFor(
		`document.querySelector(".project-panel .task-fragments .fragment-open")?.textContent.includes("$browser-gated 审批用例")`,
		15_000,
		"刷新后任务片段仍在任务卡上",
	);
	await cdp.evaluate(`document.querySelector("#close-panel").click()`);
	pass("浏览器: 刷新恢复任务卡与已保存片段");
	await cdp.evaluate(`document.querySelector("#composer").requestSubmit()`);
	await cdp.waitFor(
		`document.querySelector("#draft")?.value === ""
		&& document.querySelector(".session.active .status-idle")
		&& Array.from(document.querySelectorAll(".entry.role-user .entry-text")).some(entry => entry.textContent === ${JSON.stringify(currentDraft)})`,
		20_000,
		"发送成功后清空当前草稿",
	);
	await reload("", 1);
	await activate(previous, originalDraft);
	pass("浏览器: 两个会话的草稿隔离、刷新恢复及已发消息去重");
}

async function verifySideChat(cdp: CdpSession): Promise<void> {
	const prompt = "GUI fixture: side chat only";
	const before = (await cdp.evaluate<string>(`document.querySelector("#draft").value`)) ?? "";
	const combined = [before, "LOCAL_GUI_SIDE_REPLY"].filter(Boolean).join("\n\n");
	await cdp.evaluate(`(() => {
		document.querySelector("[data-panel=sidechat]").click();
		const side = document.querySelector("#side-input");
		side.value = ${JSON.stringify(prompt)};
		side.dispatchEvent(new Event("input", { bubbles: true }));
		document.querySelector("#side-form").requestSubmit();
	})()`);
	await cdp.waitFor(
		`document.querySelector(".side-assistant")?.textContent === "LOCAL_GUI_SIDE_REPLY"`,
		15_000,
		"旁问回复显示在侧聊",
	);
	await cdp.evaluate(`document.querySelector("#side-insert").click()`);
	await cdp.waitFor(
		`document.querySelector("#draft")?.value === ${JSON.stringify(combined)}
		&& !Array.from(document.querySelectorAll(".chat .entry-text")).some(entry =>
			entry.textContent === ${JSON.stringify(prompt)} || entry.textContent.trim() === "LOCAL_GUI_SIDE_REPLY")`,
		15_000,
		"插入侧聊回复后只更新草稿",
	);
	pass("浏览器: 旁问隔离，插入回复只更新主草稿");

	await cdp.evaluate(`(() => {
		document.querySelector("[data-panel=sidechat]").click();
		const side = document.querySelector("#side-input");
		side.value = "GUI fixture: dispatch from chat";
		side.dispatchEvent(new Event("input", { bubbles: true }));
		document.querySelector("#side-form").requestSubmit();
	})()`);
	await cdp.waitFor(
		`[...document.querySelectorAll(".project-panel .file-approval")].some(node =>
			node.querySelector(".approval-target")?.textContent.includes("dual-window-fixture.txt") &&
			node.querySelector(".approval-diff")?.textContent.includes("+approved")
		)`,
		15_000,
		"聊天窗显示自己派出的文件审批",
	);
	await cdp.evaluate(`(() => {
		const side = document.querySelector("#side-input");
		side.value = "GUI fixture: continue chat while waiting";
		side.dispatchEvent(new Event("input", { bubbles: true }));
		document.querySelector("#side-form").requestSubmit();
	})()`);
	await cdp.waitFor(
		`[...document.querySelectorAll(".side-assistant")].some(node => node.textContent === "CHAT_DURING_WORK")`,
		15_000,
		"后台等待期间可以继续聊天",
	);
	await cdp.evaluate(`document.querySelector(".project-panel .interaction [data-decision=once]").click()`);
	await cdp.waitFor(
		`[...document.querySelectorAll(".side-work")].some(node => node.textContent.includes("CHAT_WORK_DELIVERED"))`,
		15_000,
		"批准后在聊天窗收到简短回执",
	);
	pass("浏览器: 聊天派单、同窗审批、继续聊天和回执");

	const switchGroup = async (group: string) =>
		cdp.evaluate(`(() => {
			const channel = document.querySelector("#side-channel");
			channel.value = ${JSON.stringify(group)};
			channel.dispatchEvent(new Event("change", { bubbles: true }));
		})()`);
	const expectStyle = (style: string, label: string) =>
		cdp.waitFor(
			`document.querySelector("#side-soul:not(:disabled)")?.value === ${JSON.stringify(style)}`,
			15_000,
			label,
		);
	await switchGroup("soul-e2e");
	await expectStyle("default", "新聊天分组使用默认风格");
	await cdp.evaluate(`(() => {
		const style = document.querySelector("#side-soul");
		style.value = "radio";
		style.dispatchEvent(new Event("change", { bubbles: true }));
	})()`);
	await expectStyle("radio", "切换为电台口语");
	await switchGroup("main");
	await expectStyle("default", "原聊天分组继续使用默认风格");
	await switchGroup("soul-e2e");
	await expectStyle("radio", "重开分组后恢复电台口语");
	await cdp.evaluate(`document.querySelector("#close-panel")?.click()`);
	pass("浏览器: Soul 可手动切换，聊天分组分别保留选择");
}

async function verifyTracePanel(cdp: CdpSession): Promise<void> {
	const first = "GUI fixture: trace first";
	const second = "GUI fixture: trace second";
	await cdp.evaluate(`document.querySelector("[data-panel=runtime]").click()`);
	await cdp.waitFor(`document.querySelector("#traces-toggle:not(:disabled)")`, 15_000, "轨迹开关可用");
	if ((await cdp.evaluate<boolean>(`document.querySelector("#traces-toggle").checked`)) !== false)
		throw new Error("新实例默认开启了轨迹记录");
	await cdp.evaluate(`document.querySelector("#traces-toggle").click()`);
	await cdp.waitFor(`document.querySelector("#traces-toggle")?.checked`, 15_000, "开启轨迹记录");
	await cdp.evaluate(`document.querySelector("#close-panel").click()`);
	for (const prompt of [first, second]) {
		await enterDraft(cdp, prompt);
		await cdp.evaluate(`document.querySelector("#composer").requestSubmit()`);
		await cdp.waitFor(
			`document.querySelector("#draft")?.value === ""
			&& document.querySelector(".session.active .status-idle")
			&& Array.from(document.querySelectorAll(".entry.role-user .entry-text")).at(-1)?.textContent === ${JSON.stringify(prompt)}`,
			15_000,
			"等待待对比的对话结束",
		);
	}
	await cdp.evaluate(`document.querySelector("[data-panel=trace]").click()`);
	await cdp.evaluate(`document.querySelector("#load-traces").click()`);
	await cdp.waitFor(`document.querySelectorAll("[data-trace]").length === 2`, 15_000, "读取两次请求轨迹");
	const list = await cdp.evaluate<string>(`document.querySelector(".trace-list").textContent`);
	if (list?.includes(first) || list?.includes(second)) throw new Error("轨迹列表显示了请求正文");
	await cdp.evaluate(`document.querySelector("[data-trace]").click()`);
	await cdp.waitFor(
		`document.querySelector(".trace-detail")?.textContent.includes(${JSON.stringify(second)})`,
		15_000,
		"点开较新的轨迹后显示请求正文",
	);
	for (const index of [0, 1]) {
		await cdp.evaluate(`document.querySelectorAll("[data-compare]")[${index}].click()`);
	}
	await cdp.evaluate(`document.querySelector("#compare-traces").click()`);
	await cdp.waitFor(
		`Array.from(document.querySelectorAll(".trace-detail")).some(entry =>
			entry.textContent.includes("request-A") && entry.textContent.includes("request-B")
			&& entry.textContent.includes(${JSON.stringify(second)}))`,
		15_000,
		"对比两次请求并显示差异",
	);
	await cdp.evaluate(`document.querySelector("#close-panel").click()`);
	pass("浏览器: 轨迹默认关闭、列表无正文、详情和两条请求对比");
}

const codePrompt = "GUI fixture: combine selected files";

async function verifyCodeMode(cdp: CdpSession): Promise<void> {
	await cdp.evaluate(`document.querySelector("[data-panel=runtime]").click()`);
	await cdp.waitFor(`document.querySelector("#code-mode-select")?.value === "off"`, 15_000, "Code Mode 默认关闭");
	const setMode = async (mode: "auto" | "off") => {
		await cdp.evaluate(`(() => {
			const input = document.querySelector("#code-mode-select");
			input.value = ${JSON.stringify(mode)};
			input.dispatchEvent(new Event("change", { bubbles: true }));
		})()`);
		await cdp.waitFor(
			`document.querySelector("#code-mode-select")?.value === ${JSON.stringify(mode)}`,
			15_000,
			"会话 Code Mode 开关已同步",
		);
	};
	await setMode("auto");
	await cdp.evaluate(`document.querySelector("#close-panel").click()`);
	await enterDraft(cdp, codePrompt);
	await cdp.evaluate(`document.querySelector("#composer").requestSubmit()`);
	await cdp.waitFor(
		`(() => {
		const card = [...document.querySelectorAll(".tool-row > details")].find(item => item.querySelector("summary")?.textContent.includes("2 次调用"));
		if (!card || card.open || !document.querySelector(".session.active .status-idle")) return false;
		card.querySelector("summary").click();
		return card.open && card.innerText.includes("find · 完成") && card.innerText.includes("read · 完成")
			&& card.innerText.includes("GUI_CODE_FIXTURE");
	})()`,
		20_000,
		"Code Mode 卡片有调用明细和实际文件结果",
	);
	await cdp.evaluate(`document.querySelector("[data-panel=runtime]").click()`);
	await setMode("off");
	await cdp.evaluate(`document.querySelector("#close-panel").click()`);
	pass("浏览器: Code Mode 默认关闭、按会话打开和展示实际子调用");
}

async function verifyInterruptedReply(cdp: CdpSession): Promise<void> {
	const bodyCount = `Array.from(document.querySelectorAll(".chat .role-assistant .entry-text"))
		.filter(entry => entry.textContent.trim() === ${JSON.stringify(stoppedText)}).length`;
	const stoppedCount = `Array.from(document.querySelectorAll(".chat .role-notice .entry-text"))
		.filter(entry => entry.textContent === "回答已停止").length`;
	const initialBodyCount = (await cdp.evaluate<number>(bodyCount)) ?? 0;
	const initialStoppedCount = (await cdp.evaluate<number>(stoppedCount)) ?? 0;
	await enterDraft(cdp, `${stopPrompt} (browser)`);
	await cdp.evaluate(`document.querySelector("#composer").requestSubmit()`);
	await cdp.waitFor(
		`document.querySelector("#stop:not([disabled])") && ${bodyCount} === ${initialBodyCount + 1}
			&& document.querySelector("#reply-status")?.textContent === "正在输出正文"
			&& document.querySelector("#draft")?.value === ""`,
		15_000,
		"长回答输出时已清除发送草稿，正文可见且可以停止",
	);
	await cdp.evaluate(`document.querySelector("#reply-jump").click()`);
	await cdp.waitFor(
		`document.activeElement?.matches(".chat > .transcript > .role-assistant")
			&& document.activeElement.querySelector(".entry-text")?.textContent === ${JSON.stringify(stoppedText)}`,
		15_000,
		"从运行状态跳到正在输出的回复",
	);
	await enterDraft(cdp, "浏览器待撤回的消息");
	await cdp.evaluate(`document.querySelector("#composer").requestSubmit()`);
	await cdp.waitFor(
		`document.querySelector(".message-queue")?.textContent.includes("浏览器待撤回的消息")
			&& document.querySelector("#draft")?.value === ""`,
		15_000,
		"消息收到服务端入队确认后清空草稿",
	);
	await cdp.evaluate(`document.querySelector("[data-remove-queued]").click()`);
	await cdp.waitFor(`!document.querySelector(".message-queue")`, 15_000, "撤回后从服务端列表消失");
	pass("浏览器: 运行中排队，收到回执后清空草稿并可撤回");
	await cdp.evaluate(`document.querySelector("[data-panel=sidechat]").click();
		document.querySelector("#side-input").dispatchEvent(new KeyboardEvent("keydown", {
			key: "Escape", bubbles: true, cancelable: true,
		}))`);
	await cdp.waitFor(
		`!document.querySelector(".project-panel") && document.querySelector("#stop:not([disabled])")`,
		15_000,
		"Esc 关闭旁问面板，主回答继续",
	);
	await cdp.evaluate(`document.querySelector("#draft").dispatchEvent(new KeyboardEvent("keydown", {
		key: "Escape", bubbles: true, cancelable: true,
	}))`);
	const expected = `${bodyCount} === ${initialBodyCount + 1} && ${stoppedCount} === ${initialStoppedCount + 1}`;
	await cdp.waitFor(
		`document.querySelector("#stop[disabled]") && ${expected}`,
		15_000,
		"停止后保留正文并显示中文提示",
	);
	await cdp.evaluate(`window.beforeStopReload = true`);
	await cdp.call("Page.reload");
	await cdp.waitFor(
		`!window.beforeStopReload && document.querySelector(".status-open") && ${expected}`,
		15_000,
		"刷新后恢复已停止的正文和提示",
	);
	pass("浏览器: 正文开始后停止，刷新后仍保留正文和中文提示");
	pass("浏览器: Esc 优先关闭面板，并在聊天中停止回答");
}

const taskApproval = {
	prompt: "GUI fixture: write from a project task",
	file: "workbench-output.txt",
	content: "verified task output",
};

async function verifyProjectAcceptance(cdp: CdpSession, workspace: string): Promise<void> {
	const title = "验收 GUI 任务回路";
	const criterion = "确认返回任务后可以验收";
	const setField = (name: string, value: string) =>
		`const field = document.querySelector('#task-form [name="${name}"]');
		field.value = ${JSON.stringify(value)};
		field.dispatchEvent(new Event("input", { bubbles: true }));`;
	const submit = `document.querySelector("#task-form").requestSubmit();`;
	await cdp.evaluate(`document.querySelector("#project-capsule").click()`);
	await cdp.waitFor(`document.querySelector("#create-task:not(:disabled)")`, 15_000, "项目任务可编辑");
	await cdp.evaluate(`document.querySelector("#create-task").click()`);
	await cdp.evaluate(`(() => { ${setField("title", title)} })()`);
	await cdp.evaluate(`(() => { ${setField("acceptance", criterion)} ${submit} })()`);
	const card = `Array.from(document.querySelectorAll(".project-task")).find(task => task.textContent.includes(${JSON.stringify(title)}))`;
	await cdp.waitFor(
		`(${card})?.textContent.includes(${JSON.stringify(criterion)}) && !document.querySelector("#task-form")`,
		15_000,
		"保存验收条件",
	);
	const active = 'document.querySelector(".session.active")?.dataset.session';
	const original = await cdp.evaluate<string>(active);
	const taskId = await cdp.evaluate<string>(`(${card})?.dataset.projectTask`);
	const taskLink = `document.querySelector('.chat [data-task-view="${taskId}"]')`;
	const taskPrimary = `(${card})?.querySelector("[data-task-primary]")`;
	await cdp.evaluate(`${taskPrimary}.click()`);
	await cdp.waitFor(
		`${active} && ${active} !== ${JSON.stringify(original)} && ${taskLink}
			&& !document.querySelector(".project-panel") && document.querySelector("#draft")?.value === ""
			&& !document.querySelector(".chat .role-user")`,
		30_000,
		"开始任务创建并关联空白会话",
	);
	const taskSession = await cdp.evaluate<string>(active);
	await enterDraft(cdp, taskApproval.prompt);
	await cdp.evaluate(`document.querySelector("#composer").requestSubmit()`);
	const preview = `document.querySelector("#interactions .file-approval")`;
	await cdp.waitFor(
		`${preview}?.querySelector(".approval-target")?.textContent.includes(${JSON.stringify(taskApproval.file)})
			&& ${preview}?.querySelector(".approval-diff")?.textContent.includes(${JSON.stringify(`+${taskApproval.content}`)})`,
		15_000,
		"任务会话显示待批准的文件和实际差异",
	);
	const output = path.join(workspace, taskApproval.file);
	if (await Bun.file(output).exists()) throw new Error("批准前已经写入任务文件");
	await cdp.evaluate(`${preview}.querySelector("[data-decision=once]").click()`);
	const taskReply = `Array.from(document.querySelectorAll(".chat .role-assistant .entry-text"))
		.some(entry => entry.textContent.trim() === "TASK_CLOSEOUT_OK")`;
	await cdp.waitFor(
		`document.querySelector(".session.active .status-idle") && ${taskReply}`,
		15_000,
		"批准后任务会话完成写入",
	);
	if ((await fs.readFile(output, "utf8")) !== taskApproval.content) throw new Error("任务写入内容与审批差异不一致");
	await cdp.evaluate(`document.querySelector("#new-session").click()`);
	await cdp.waitFor(`${active} && ${active} !== ${JSON.stringify(taskSession)}`, 15_000, "离开任务会话");
	await cdp.evaluate(`document.querySelector("#project-capsule").click()`);
	await cdp.waitFor(`${taskPrimary}?.textContent.includes("继续任务")`, 15_000, "任务卡保留已关联会话");
	await cdp.evaluate(`${taskPrimary}.click()`);
	await cdp.waitFor(
		`${active} === ${JSON.stringify(taskSession)} && ${taskLink} && !document.querySelector(".project-panel")
			&& ${taskReply}`,
		30_000,
		"从任务卡恢复原会话和审批后的历史",
	);
	pass("浏览器: 从任务卡开会话、审批文件差异并恢复原会话");
	await cdp.evaluate(`${taskLink}.click()`);
	await cdp.evaluate(`document.querySelector("#all-tasks").click()`);
	const review = `(${card})?.querySelector('[data-action="review"]:not(:disabled)')`;
	await cdp.waitFor(review, 15_000, "任务可以送审");
	await cdp.evaluate(`${review}.click()`);
	await cdp.waitFor(
		`document.querySelector('[data-task-group="waiting"] .project-task')?.textContent.includes(${JSON.stringify(title)})
		&& document.querySelector("#project-capsule")?.textContent.includes("等你 1")`,
		15_000,
		"任务送审后进入待我处理",
	);
	await cdp.evaluate(`(${card})?.querySelector('[data-action="accept"]')?.click()`);
	await cdp.evaluate(`(() => { ${setField("summary", "回归用例通过")} ${submit} })()`);
	await cdp.waitFor(
		`!document.querySelector("#task-form") && document.querySelector("#project-capsule")?.textContent.includes("等你 0")
		&& document.querySelector("#task-group-done")?.getAttribute("aria-expanded") === "false"`,
		15_000,
		"人工验收后收起完成项",
	);
	await cdp.evaluate(`document.querySelector("#task-group-done").click()`);
	await cdp.waitFor(`(${card})?.textContent.includes("回归用例通过")`, 15_000, "已保存人工验收依据");
	await cdp.evaluate(`document.querySelector("#close-panel").click()`);
	pass("浏览器: 保存验收条件、送审、人工验收并回看证据");
}

async function startInstance(modelConfig: Config): Promise<{
	url: string;
	base: string;
	ticket: string;
	home: string;
	workspace: string;
	log: string;
	stop: () => Promise<void>;
}> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gui-e2e-"));
	const home = path.join(root, "home");
	const workspace = path.join(root, "workspace");
	const log = path.join(root, "gui.log");
	await fs.mkdir(workspace, { recursive: true });
	const skill = path.join(workspace, "browser-skill", "SKILL.md");
	await fs.mkdir(path.dirname(skill), { recursive: true });
	await Bun.write(
		skill,
		`---\nname: browser-skill\ndescription: "${"ThisSkillDescriptionMustWrapInTheBrowser".repeat(30)}"\n---\nConfirm the request in one sentence.\n`,
	);
	const gated = path.join(workspace, "browser-gated", "SKILL.md");
	await fs.mkdir(path.dirname(gated), { recursive: true });
	await Bun.write(gated, "---\nname: browser-gated\ndescription: Requires approval.\n---\nConfirm the request.\n");
	await Bun.write(path.join(workspace, "code-mode-fixture.txt"), "GUI_CODE_FIXTURE");
	const config = modelConfig;
	config.resources.skills = [skill, gated];
	config.resources.disabled = ["skill:browser-gated"];
	await saveConfig(home, config);
	await Bun.write(log, "");
	const bun = toPosix(process.execPath);
	const script = `exec '${bun}' --no-env-file '${toPosix(launcher)}' --gui --home '${toPosix(home)}' --cwd '${toPosix(workspace)}' > '${toPosix(log)}' 2>&1`;
	const env = { ...process.env, PRODUCT_TEST_KEY: "local-fixture-key" };
	const child =
		process.platform === "win32"
			? Bun.spawn(["C:/Program Files/Git/bin/bash.exe", "-c", script], {
					cwd: repo,
					env,
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
				})
			: Bun.spawn(["bash", "-c", script], { cwd: repo, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
	const stop = async (): Promise<void> => {
		if (child.exitCode === null) {
			// Windows needs taskkill for grandchildren. On Unix the launcher forwards SIGTERM.
			if (process.platform === "win32") killTree(child.pid);
			else child.kill("SIGTERM");
			await Promise.race([child.exited, Bun.sleep(3_000)]);
			if (child.exitCode === null) child.kill("SIGKILL");
		}
		await child.exited.catch(() => {});
		if (!keep) await fs.rm(root, { recursive: true, force: true }).catch(() => {});
	};
	const deadline = Date.now() + stepTimeout;
	let url = "";
	try {
		while (Date.now() < deadline) {
			const text = await Bun.file(log)
				.text()
				.catch(() => "");
			const match = text.match(/http:\/\/127\.0\.0\.1:\d+\/#ticket=[A-Za-z0-9_-]+/);
			if (match) {
				url = match[0];
				break;
			}
			if (child.exitCode !== null) throw new Error(`launcher 提前退出：${text.slice(-800)}`);
			await Bun.sleep(250);
		}
		if (!url) throw new Error(`等待 GUI URL 超时：${(await Bun.file(log).text()).slice(-800)}`);
	} catch (error) {
		await stop();
		throw error;
	}
	const base = url.split("/#")[0]!;
	const ticket = new URLSearchParams(url.split("#")[1]).get("ticket")!;
	return {
		url,
		base,
		ticket,
		home,
		workspace,
		log,
		stop,
	};
}

const approvedFileContent = "gui fixture output\n";
const stopPrompt = "GUI fixture: stop a pending reply";
const stoppedText = "已经显示的正文。第二段也应保留。";
const replayPrompt = "GUI fixture: replay observed OpenCode Go stream";
// Keep observed timing and fragment lengths, but substitute synthetic text and omit provider metadata.
function replayParts(entries: number[][], start: number): { delayMs: number; text: string }[] {
	let offset = start;
	return entries.map(([delayMs = 0, size = 0]) => ({
		delayMs,
		text: Array.from({ length: size }, () => String.fromCharCode(0x4e00 + offset++)).join(""),
	}));
}
const replayReasoningParts = replayParts(deepseekStreamShape.reasoning, 0);
const replayTextParts = replayParts(deepseekStreamShape.text, 1_000);
const replayText = replayTextParts.map(part => part.text).join("");

async function verifyStreamReplay(client: ProtoClient, runtime: ReturnType<typeof runtimeScopeOf>): Promise<void> {
	const cursor = client.events.at(-1)?.seq ?? 0;
	const submitted = await request(client, { type: "chat.submit", target: runtime, text: replayPrompt });
	if (!submitted.ok) throw new Error(submitted.message ?? "流式回放请求未接纳");
	const partial = await client.waitEvent(
		event =>
			event.seq > cursor &&
			event.type === "transcript.delta" &&
			event.payload.entries.some(
				entry =>
					entry.role === "assistant" &&
					entry.text.length > 0 &&
					entry.text.length < replayText.length &&
					replayText.startsWith(entry.text),
			),
		10_000,
		"等待回放中的部分正文",
	);
	const final = await client.waitEvent(
		event =>
			event.seq > partial.seq &&
			event.type === "transcript.append" &&
			event.payload.entries.some(entry => entry.role === "assistant" && entry.text === replayText),
		10_000,
		"等待回放结束后的完整正文",
	);
	await client.waitEvent(
		event => event.seq > final.seq && event.type === "runtime" && event.payload.status === "idle",
	);
	const stages = client.events.flatMap(event =>
		event.seq > cursor && event.type === "runtime" && event.payload.activity ? [event.payload.activity.kind] : [],
	);
	let stageIndex = -1;
	for (const stage of ["model", "thinking", "reply"] as const) {
		stageIndex = stages.indexOf(stage, stageIndex + 1);
		if (stageIndex === -1) throw new Error(`流式回放缺少按顺序到达的运行阶段：${stage}`);
	}
	pass("按真实响应间隔回放思考、正文和结束事件");
}
const jobCases = [
	{ prompt: "GUI fixture: finish background job", marker: "GUI_JOB_DONE", seconds: 1, status: "succeeded" },
	{ prompt: "GUI fixture: stop background job", marker: "GUI_JOB_STOP", seconds: 30, status: "cancelled" },
] as const;
const jobCommand = (example: (typeof jobCases)[number]) =>
	process.platform === "win32"
		? `Write-Output '${example.marker}'; Start-Sleep -Seconds ${example.seconds}`
		: `echo ${example.marker}; exec sleep ${example.seconds}`;
const approvalCases = [
	{ prompt: "GUI fixture: approve one write", file: "approved.txt", decision: "once" },
	{ prompt: "GUI fixture: deny one write", file: "denied.txt", decision: "deny" },
] as const;

async function verifyToolApprovals(
	client: ProtoClient,
	runtime: ReturnType<typeof runtimeScopeOf>,
	workspace: string,
): Promise<void> {
	for (const example of approvalCases) {
		const cursor = client.events.at(-1)?.seq ?? 0;
		const submission = command({ type: "chat.submit", target: runtime, text: example.prompt });
		client.send({ type: "command", command: submission });
		const event = await client.waitEvent(
			entry => entry.seq > cursor && entry.type === "interaction" && entry.payload.kind === "approval",
			stepTimeout,
			"等待本地文件工具审批",
		);
		if (event.type !== "interaction") throw new Error("未收到审批请求");
		const preview = event.payload.filePreview;
		if (
			!preview ||
			preview.operation !== "create" ||
			!preview.target.endsWith(example.file) ||
			!preview.diff.includes("+gui fixture output") ||
			preview.addedLines !== 1 ||
			preview.removedLines !== 0 ||
			preview.truncated
		)
			throw new Error("新建文件的审批没有携带可核对的差异");
		const followUps = example.decision === "once" ? ["排队第一条", "排队第二条"] : [];
		for (const text of followUps) {
			const queued = await request(client, { type: "chat.submit", target: runtime, text });
			if (!queued.ok) throw new Error(queued.message ?? "运行中无法接纳后续消息");
		}
		const output = path.join(workspace, example.file);
		const readOutput = () =>
			fs.readFile(output, "utf8").catch(error => {
				if (error.code === "ENOENT") return null;
				throw error;
			});
		if ((await readOutput()) !== null) throw new Error("文件在审批前已被写入");
		client.send({
			type: "answer",
			requestId: event.payload.requestId,
			scope: event.payload.scope,
			answer: { kind: "approval", decision: example.decision },
		});
		const submitted = await client.waitResult(submission.commandId);
		if (!submitted.ok) throw new Error(submitted.message ?? "审批用例未接纳");
		const result = await client.waitEvent(
			entry =>
				entry.seq > event.seq &&
				entry.type === "transcript.append" &&
				entry.payload.entries.some(
					item =>
						item.tool?.name === "write" &&
						item.tool.status === (example.decision === "once" ? "succeeded" : "failed"),
				),
			stepTimeout,
			"等待文件工具结果",
		);
		await client.waitEvent(
			entry => entry.seq > result.seq && entry.type === "runtime" && entry.payload.status === "idle",
		);
		if (followUps.length) {
			const posted = client.events.flatMap(entry =>
				entry.seq > result.seq && entry.type === "transcript.append"
					? entry.payload.entries
							.filter(item => item.role === "user" && followUps.includes(item.text))
							.map(item => item.text)
					: [],
			);
			if (posted.join("\n") !== followUps.join("\n")) throw new Error("排队消息未在原回合后按顺序发送一次");
			pass("后续消息按顺序发送且不重复");
		}
		const actual = await readOutput();
		const expected = example.decision === "once" ? approvedFileContent : null;
		if (actual !== expected)
			throw new Error(`${example.file}: 审批决定 ${example.decision} 后的文件内容为 ${JSON.stringify(actual)}`);
		pass(example.decision === "once" ? "文件工具仅本次审批后写入" : "拒绝文件工具后保持未写入");
	}
}

async function verifyBackgroundJobs(client: ProtoClient, runtime: ReturnType<typeof runtimeScopeOf>): Promise<void> {
	const target = { kind: "workspace", projectId: runtime.projectId };
	// Exercise job management with fixed local commands in the disposable fixture.
	// Isolation and tool approvals have their own checks and may be unavailable on the test host.
	const full = await request(client, { type: "permissions.set", target: runtime, mode: "full" });
	if (!full.ok) throw new Error(full.message ?? "无法准备后台任务测试");
	for (const example of jobCases) {
		const cursor = client.events.at(-1)?.seq ?? 0;
		const submitted = await request(client, { type: "chat.submit", target: runtime, text: example.prompt });
		if (!submitted.ok) throw new Error(submitted.message ?? "后台命令请求未接纳");
		const started = await client.waitEvent(
			event =>
				event.seq > cursor &&
				event.type === "jobs" &&
				event.payload.jobs.some(job => job.command.includes(example.marker) && job.status === "running"),
			stepTimeout,
			"等待后台任务启动",
		);
		const job = started.type === "jobs" && started.payload.jobs.find(job => job.command.includes(example.marker));
		if (!job) throw new Error("未收到后台任务");
		const output = { type: "jobs.output", target, jobId: job.id };
		if (example.status === "cancelled") {
			await client.waitEvent(
				event => event.seq > started.seq && event.type === "runtime" && event.payload.status === "idle",
			);
			const liveLog = await request(client, output);
			if (!liveLog.ok || !String(liveLog.data?.text).includes(example.marker))
				throw new Error(liveLog.message ?? "后台任务日志缺少运行中的输出");
			const stopped = await request(client, { type: "jobs.stop", target, jobId: job.id });
			if (!stopped.ok) throw new Error(stopped.message ?? "停止后台任务失败");
		}
		await client.waitEvent(
			event =>
				event.seq > started.seq &&
				event.type === "jobs" &&
				event.payload.jobs.some(entry => entry.id === job.id && entry.status !== "running"),
			stepTimeout,
			"等待后台任务结束状态",
		);
		await client.waitEvent(
			event => event.seq > started.seq && event.type === "runtime" && event.payload.status === "idle",
		);
		const log = await request(client, output);
		const lastJobs = client.events.findLast(event => event.type === "jobs");
		const status = lastJobs?.payload.jobs.find(entry => entry.id === job.id)?.status;
		if (status !== example.status)
			throw new Error(
				`后台任务状态为 ${status}，预期 ${example.status}。日志：${String(log.data?.text ?? log.message)}`,
			);
		if (!log.ok || !String(log.data?.text).includes(example.marker))
			throw new Error(log.message ?? "后台任务结束后无法读取日志");
		pass(example.status === "succeeded" ? "后台任务自然完成并推送状态" : "主回复结束后读取并停止后台任务");
	}
	const manual = await request(client, { type: "permissions.set", target: runtime, mode: "manual" });
	if (!manual.ok) throw new Error(manual.message ?? "后台任务测试后未恢复手动授权");
}

async function runWorkbench(modelConfig: Config): Promise<void> {
	let instance: Awaited<ReturnType<typeof startInstance>> | undefined;
	let client: ProtoClient | undefined;
	try {
		instance = await startInstance(modelConfig);
		pass("启动 --gui 实例", instance.url.replace(/#.*$/, ""));

		const page = await (await fetch(`${instance.base}/`)).text();
		if (page.includes("index-") && page.includes(".js")) pass("托管构建后的工作台页面");
		else fail("托管构建后的工作台页面", "页面没有引用打包资源");

		const exchange = await fetch(`${instance.base}/api/session`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: instance.base },
			body: JSON.stringify({ ticket: instance.ticket }),
		});
		if (exchange.status !== 200) throw new Error(`票据交换失败（${exchange.status}）`);
		const { token } = (await exchange.json()) as { token: string };
		pass("一次性票据兑换会话令牌");
		if (sessionControlsOnly) {
			const browser = await browserLeg(instance.url, token, os.tmpdir(), instance.workspace);
			const report = { ok: results.every(result => result.ok), results, browser };
			console.log(JSON.stringify(report, null, 2));
			if (reportPath) await Bun.write(reportPath, `${JSON.stringify(report, null, 2)}\n`);
			if (!report.ok) process.exitCode = 1;
			return;
		}

		const socketUrl = `ws://127.0.0.1:${new URL(instance.base).port}/ws`;
		client = await ProtoClient.connect(socketUrl, token);
		const snapshotEvent = await client.waitEvent(event => event.type === "snapshot");
		const snapshot = snapshotEvent.payload as GuiSnapshot;
		if (!snapshot.workspace.projectId || !snapshot.runtime?.session.sessionId)
			throw new Error("snapshot 缺少工作区/运行时身份");
		pass(
			"WebSocket 快照",
			`epoch=${snapshot.serverEpoch.slice(0, 8)} cursor=${snapshot.cursor} project=${snapshot.workspace.projectId} models=${snapshot.workspace.models?.length ?? 0}`,
		);

		let runtime = runtimeScopeOf(snapshot);

		const created = await request(client, {
			type: "sessions.new",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
		});
		if (!created.ok) throw new Error(created.message ?? "sessions.new 失败");
		const newRuntime = await client.waitEvent(
			event =>
				event.type === "runtime" &&
				(event.payload as { scope: { sessionId: string } }).scope.sessionId !== runtime.sessionId,
			stepTimeout,
			"等待新会话运行时",
		);
		runtime = (newRuntime.payload as { scope: typeof runtime }).scope;
		pass("新建会话", runtime.sessionId);

		const submitted = await request(client, {
			type: "chat.submit",
			target: runtime,
			text: "用一句话确认你收到了这条消息。",
		});
		if (!submitted.ok) throw new Error(submitted.message ?? "chat.submit 被拒绝");
		const reply = await client.waitEvent(
			event =>
				event.type === "transcript.append" &&
				event.payload.entries.some(entry => entry.role === "assistant" && entry.text === "LOCAL_GUI_OK"),
			240_000,
			"等待助手回复",
		);
		pass("本地模拟模型对话回合", "LOCAL_GUI_OK");
		await client.waitEvent(
			event => event.seq > reply.seq && event.type === "runtime" && event.payload.status === "idle",
		);

		const beforeStop = client.events.at(-1)?.seq ?? 0;
		const stopSubmit = command({
			type: "chat.submit",
			target: runtime,
			text: stopPrompt,
		});
		client.send({ type: "command", command: stopSubmit });
		const running = await client.waitEvent(
			event => event.seq > beforeStop && event.type === "runtime" && event.payload.status === "running",
			stepTimeout,
			"等待进入运行中再停止",
		);
		const visible = await client.waitEvent(
			event =>
				event.seq > running.seq &&
				event.type === "transcript.delta" &&
				event.payload.entries.some(entry => entry.role === "assistant" && entry.text === stoppedText),
			stepTimeout,
			"等待思考结束、正文已流出再停止",
		);
		if (visible.type !== "transcript.delta") throw new Error("缺少流式正文");
		const stopSubmission = await client.waitResult(stopSubmit.commandId, 5_000);
		if (!stopSubmission.ok) throw new Error(stopSubmission.message ?? "长回答提交失败");
		pass("长回答仍在输出时已确认发送");
		const visibleId = visible.payload.entries.find(entry => entry.text === stoppedText)?.id;
		const reconnect = await ProtoClient.connect(socketUrl, token);
		const partialSnapshot = await reconnect
			.waitEvent(event => event.type === "snapshot")
			.finally(() => reconnect.close());
		if (
			partialSnapshot.type !== "snapshot" ||
			!partialSnapshot.payload.transcript?.some(
				entry => entry.id === visibleId && entry.text === stoppedText && entry.streaming,
			)
		)
			throw new Error(
				`重连快照没有恢复正在输出的正文（${partialSnapshot.type === "snapshot" ? JSON.stringify({ status: partialSnapshot.payload.runtime?.status, expectedId: visibleId, entries: partialSnapshot.payload.transcript?.map(entry => [entry.id, entry.role, entry.streaming, entry.text.length]) }) : partialSnapshot.type}）`,
			);
		pass("重连快照保留正在输出的正文");
		const queuedText = "这条排队消息将被撤回";
		const queued = await request(client, { type: "chat.submit", target: runtime, text: queuedText });
		if (!queued.ok) throw new Error(queued.message ?? "运行中无法排队");
		const queueEvent = await client.waitEvent(
			event =>
				event.seq > running.seq &&
				event.type === "runtime" &&
				event.payload.queuedMessages?.some(item => item.text === queuedText) === true,
			5_000,
			"等待服务端队列状态",
		);
		if (queueEvent.type !== "runtime") throw new Error("缺少队列状态");
		const queueId = queueEvent.payload.queuedMessages?.find(item => item.text === queuedText)?.id;
		const queueObserver = await ProtoClient.connect(socketUrl, token);
		const queuedSnapshot = await queueObserver
			.waitEvent(event => event.type === "snapshot")
			.finally(() => queueObserver.close());
		if (
			queuedSnapshot.type !== "snapshot" ||
			!queuedSnapshot.payload.runtime?.queuedMessages?.some(item => item.id === queueId)
		)
			throw new Error("重连快照未保留待发送消息");
		const removed = await request(client, { type: "chat.queue.remove", target: runtime, queueId });
		if (!removed.ok) throw new Error(removed.message ?? "撤回排队消息失败");
		await client.waitEvent(
			event => event.seq > queueEvent.seq && event.type === "runtime" && event.payload.queuedMessages?.length === 0,
			5_000,
			"等待排队消息撤回",
		);
		const stopping = await request(client, { type: "chat.stop", target: runtime });
		if (!stopping.ok) throw new Error(stopping.message ?? "chat.stop 失败");
		await client.waitEvent(
			event =>
				event.seq > running.seq &&
				event.type === "runtime" &&
				event.payload.status === "idle" &&
				event.payload.outcome === "aborted",
			stepTimeout,
			"等待停止后空闲",
		);
		const afterReplay = await ProtoClient.connect(
			`${socketUrl}?epoch=${encodeURIComponent(partialSnapshot.serverEpoch)}&cursor=${reply.seq - 1}`,
			token,
		);
		try {
			const replayed = await afterReplay.waitEvent(event => event.seq === reply.seq);
			if (replayed.type !== reply.type || afterReplay.events.some(event => event.type === "snapshot"))
				throw new Error("有效游标重连没有优先使用事件重放");
		} finally {
			afterReplay.close();
		}
		const stoppedEntries = client.events.flatMap(event =>
			event.seq > visible.seq && event.type === "transcript.append" ? event.payload.entries : [],
		);
		if (!stoppedEntries.some(entry => entry.id === visibleId && entry.text === stoppedText))
			throw new Error("停止事件没有保留已流出的正文");
		if (stoppedEntries.some(entry => entry.role === "user" && entry.text === queuedText))
			throw new Error("已撤回的消息进入了会话");
		pass("服务端接收并撤回排队消息");
		pass("停止主回答后保留已流出的正文");
		await verifyStreamReplay(client, runtime);

		client.close();
		client = await ProtoClient.connect(socketUrl, token);
		const replaySnapshot = await client.waitEvent(event => event.type === "snapshot");
		pass("重连获取新快照", `cursor=${(replaySnapshot.payload as GuiSnapshot).cursor}`);
		runtime = runtimeScopeOf(replaySnapshot.payload as GuiSnapshot);
		client.send({ type: "resume", cursor: reply.seq - 1 });
		await client.waitEvent(
			event => event.type === reply.type && event.seq === reply.seq && event.serverEpoch === reply.serverEpoch,
			stepTimeout,
			"按游标重放上一轮回复",
		);
		const history = await request(client, {
			type: "sessions.read",
			target: { kind: "workspace", projectId: runtime.projectId },
			session: { presetId: runtime.presetId, sessionId: runtime.sessionId },
		});
		const pageAfterReplay = (history.data as { page?: TranscriptPage } | undefined)?.page;
		if (
			!history.ok ||
			pageAfterReplay?.entries.filter(
				entry => entry.role === "user" && entry.text === "用一句话确认你收到了这条消息。",
			).length !== 1
		)
			throw new Error("重连重放后原消息缺失或重复写入");
		if (
			pageAfterReplay.entries.filter(entry => entry.role === "assistant" && entry.text === stoppedText).length !== 1
		)
			throw new Error("停止的正文没有恰好保存一次");
		if (!pageAfterReplay.entries.some(entry => entry.role === "notice" && entry.text === "回答已停止"))
			throw new Error("历史记录中缺少中文停止提示");
		pass("重连按游标重放并保留唯一已发消息");

		const sessions = await request(client, {
			type: "sessions.list",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
		});
		const sessionList = (sessions.data as { sessions: { key: { sessionId: string } }[] }).sessions;
		if (!sessions.ok || !Array.isArray(sessionList)) throw new Error(sessions.message ?? "sessions.list 失败");
		pass("会话列表", `${sessionList.length} 个`);

		const other = sessionList.find(session => session.key.sessionId !== runtime.sessionId);
		if (!other) throw new Error("会话列表缺少切换前的会话");
		const switchCursor = client.events.at(-1)?.seq ?? 0;
		const activated = await request(client, {
			type: "sessions.activate",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
			session: other.key,
		});
		if (!activated.ok) throw new Error(activated.message ?? "sessions.activate 失败");
		const switched = await client.waitEvent(
			event =>
				event.seq > switchCursor &&
				event.type === "runtime" &&
				event.payload.scope.sessionId === other.key.sessionId,
			stepTimeout,
			"等待会话切换",
		);
		runtime = (switched.payload as { scope: typeof runtime }).scope;
		pass("切换会话", other.key.sessionId);

		const projectRead = await request(client, {
			type: "project.read",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
		});
		const project = (projectRead.data as { project?: { revision: number } }).project;
		if (!projectRead.ok || !project) throw new Error(projectRead.message ?? "project.read 失败");
		const createdTask = await request(client, {
			type: "project.apply",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
			expectedRevision: project.revision,
			command: { type: "create", title: "E2E 任务" },
		});
		const afterCreate = (createdTask.data as { project?: { revision: number; tasks: { id: string }[] } }).project;
		if (!createdTask.ok || !afterCreate?.tasks[0])
			throw new Error(createdTask.message ?? "project.apply create 失败");
		const accepted = await request(client, {
			type: "project.apply",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
			expectedRevision: afterCreate.revision,
			command: {
				type: "accept",
				taskId: afterCreate.tasks[0].id,
				evidence: { kind: "user", summary: "E2E 人工验收" },
			},
		});
		const doneProject = (accepted.data as { project?: { tasks: { stage: string; evidence: unknown[] }[] } }).project;
		if (!accepted.ok || doneProject?.tasks[0]?.stage !== "done")
			throw new Error(accepted.message ?? "project accept 未完成任务");
		pass("项目任务创建与人工验收", "revision +2");

		const uiState = await request(client, {
			type: "ui.read",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
		});
		const uiRevision = (uiState.data as { ui?: { revision: number } }).ui?.revision ?? 0;
		const draftKey = { presetId: runtime.presetId, sessionId: runtime.sessionId, channelId: "main" };
		const savedDraft = await request(client, {
			type: "ui.save",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
			expectedRevision: uiRevision,
			update: { drafts: [{ key: draftKey, text: "E2E 草稿" }] },
		});
		const savedRevision = (savedDraft.data as { ui?: { revision: number } }).ui?.revision ?? -1;
		if (!savedDraft.ok) throw new Error(savedDraft.message ?? "ui.save 失败");
		const readBack = await request(client, {
			type: "ui.read",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
		});
		const drafts =
			(readBack.data as { ui?: { drafts: { key: { channelId: string }; text: string }[] } }).ui?.drafts ?? [];
		if (drafts.find(entry => entry.key.channelId === "main")?.text !== "E2E 草稿") throw new Error("草稿没有读回");
		await request(client, {
			type: "ui.save",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
			expectedRevision: savedRevision,
			update: { drafts: [{ key: draftKey, text: null }] },
		});
		pass("草稿保存与删除", `revision=${savedRevision}`);

		const traces = await request(client, {
			type: "traces.list",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
		});
		if (!traces.ok || (traces.data as { traces?: unknown[] } | undefined)?.traces?.length !== 0)
			throw new Error(traces.message ?? "默认关闭时不应有请求轨迹");
		pass("默认关闭时轨迹列表为空");

		const sidechat = await request(client, {
			type: "sidechat.submit",
			target: runtime,
			channelId: "e2e",
			prompt: "用一句话回答：你好",
		});
		const sideReply = (sidechat.data as { sidechat?: { replyText: string } } | undefined)?.sidechat?.replyText;
		if (!sidechat.ok || sideReply !== "LOCAL_GUI_OK") throw new Error(sidechat.message ?? "侧聊回复不符合预期");
		pass("侧聊回合", sideReply);

		await verifyToolApprovals(client, runtime, instance.workspace);
		await verifyBackgroundJobs(client, runtime);

		const second = await ProtoClient.connect(socketUrl, token);
		try {
			const secondHello = await second.waitFrame("hello");
			if (secondHello.control !== false) throw new Error("第二个连接不应直接获得控制权");
			const deniedCommand = command({
				type: "sessions.list",
				target: { kind: "workspace", projectId: snapshot.workspace.projectId },
			});
			second.send({ type: "command", command: deniedCommand });
			await second.waitWhere(
				() => second.frames.some(frame => frame.type === "error" && frame.code === "read_only"),
				15_000,
				"等待只读拒绝",
			);
			second.send({ type: "takeControl" });
			await second.waitWhere(
				() => second.frames.some(frame => frame.type === "hello" && frame.control === true),
				15_000,
				"等待接管确认",
			);
			pass("控制租约", "第二窗口只读 → 显式接管");
		} finally {
			second.close();
		}

		let browserEvidence: BrowserEvidence | undefined;
		if (browserPath) {
			// The browser must be the only control window; release the protocol socket first.
			client.close();
			client = undefined;
			await Bun.sleep(300);
			const outDir = reportPath ? path.dirname(reportPath) : os.tmpdir();
			try {
				browserEvidence = await browserLeg(instance.url, token, outDir, instance.workspace);
			} catch (error) {
				fail("浏览器: 走查", error instanceof Error ? error.message : String(error));
			}
		}
		const report = {
			ok: results.every(result => result.ok) && (!browserPath || Boolean(browserEvidence)),
			startedAt: new Date(startedAt).toISOString(),
			durationMs: Date.now() - startedAt,
			platform: process.platform,
			results,
			browser: browserEvidence ?? (browserPath ? "failed" : "not-configured"),
		};
		console.log(JSON.stringify(report, null, 2));
		if (reportPath) await Bun.write(reportPath, `${JSON.stringify(report, null, 2)}\n`);
		if (!report.ok) process.exitCode = 1;
	} catch (error) {
		fail("E2E", error instanceof Error ? error.message : String(error));
		console.log(JSON.stringify({ ok: false, results }, null, 2));
		if (reportPath) await Bun.write(reportPath, `${JSON.stringify({ ok: false, results }, null, 2)}\n`);
		process.exitCode = 1;
	} finally {
		client?.close();
		await instance?.stop();
	}
}

const model = await fixture();
try {
	model.respond(request => {
		const text = JSON.stringify(request.messages.findLast(message => message.role === "user")?.content);
		if (text?.includes(stopPrompt))
			return {
				pendingStream: [
					{ reasoning_content: "先整理一段思考，再开始输出正文。" },
					{ content: "已经显示的正文。" },
					{ content: "第二段也应保留。" },
				],
			};
		if (text?.includes(replayPrompt))
			return {
				timedStream: [
					...replayReasoningParts.map(({ delayMs, text }) => ({
						delayMs,
						delta: { reasoning_content: text },
					})),
					...replayTextParts.map(({ delayMs, text }) => ({
						delayMs,
						delta: { content: text },
					})),
				],
				finishDelayMs: deepseekStreamShape.finishDelayMs,
			};
		if (
			text?.includes(codePrompt) &&
			request.tools?.some(tool => tool.function.name === "code_run") &&
			request.messages.at(-1)?.role !== "tool"
		)
			return {
				call: {
					name: "code_run",
					arguments: {
						script: `const p = await tool.find({pattern: "code-mode-fixture.txt"}); return tool.read({path: p.matches[0].path});`,
					},
				},
			};
		if (text?.includes("GUI fixture: side chat only")) return { text: "LOCAL_GUI_SIDE_REPLY" };
		if (text?.includes("GUI fixture: continue chat while waiting")) return { text: "CHAT_DURING_WORK" };
		if (text?.includes(taskApproval.prompt))
			return request.messages.at(-1)?.role === "tool"
				? { text: "TASK_CLOSEOUT_OK" }
				: { call: { name: "write", arguments: { path: taskApproval.file, content: taskApproval.content } } };
		if (text?.includes("GUI fixture: dispatch from chat"))
			return { call: { name: "dispatch_to_main", arguments: { task: "Write dual-window-fixture.txt" } } };
		if (text?.includes("Write dual-window-fixture.txt"))
			return request.messages.at(-1)?.role === "tool"
				? { text: "聊天回执：文件已写入。\n工作记录只留在工作区。" }
				: { call: { name: "write", arguments: { path: "dual-window-fixture.txt", content: "approved" } } };
		if (text?.includes("这是一条已完成的后台任务回执")) return { text: "CHAT_WORK_DELIVERED" };
		const job = jobCases.find(item => text?.includes(item.prompt));
		if (job && request.tools?.some(tool => tool.function.name === "bash") && request.messages.at(-1)?.role !== "tool")
			return { call: { name: "bash", arguments: { command: jobCommand(job), background: true } } };
		const example = approvalCases.find(item => text?.includes(item.prompt));
		if (
			!example ||
			!request.tools?.some(tool => tool.function.name === "write") ||
			request.messages.at(-1)?.role === "tool"
		)
			return { text: "LOCAL_GUI_OK" };
		return { call: { name: "write", arguments: { path: example.file, content: approvedFileContent } } };
	});
	await runWorkbench(model.config);
} finally {
	await model.close();
}
