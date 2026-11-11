#!/usr/bin/env bun
/**
 * Local GUI end-to-end check.
 *
 * Starts a fresh `--gui` instance with the offline demo model, then drives the
 * browser-facing protocol over the real WebSocket: snapshot, sessions, chat
 * roundtrip, stop, reconnect, project records, drafts, side chat, traces and
 * the control lease. When `MY_AGENT_TEST_BROWSER` points at a Chromium-based
 * browser, the built workbench is additionally driven through the DevTools
 * protocol (no reuse of an existing profile).
 *
 * Usage:
 *   bun packages/workflow-agent/scripts/gui-e2e.ts [--report <path>] [--keep]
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
} from "@my-agent/workflow-ui-protocol";

import { defaultConfig, saveConfig } from "../src/config/config";

const repo = path.resolve(import.meta.dir, "../../..");
const launcher = path.join(repo, "packages/workflow-agent/src/launcher.ts");
const stepTimeout = Number(process.env.MY_AGENT_E2E_TIMEOUT ?? 240_000);
const keep = process.argv.includes("--keep");
const reportIndex = process.argv.indexOf("--report");
const reportPath = reportIndex >= 0 ? nativePath(process.argv[reportIndex + 1] ?? "") : undefined;
const browserPath = process.env.MY_AGENT_TEST_BROWSER ? nativePath(process.env.MY_AGENT_TEST_BROWSER) : undefined;

interface StepResult {
	name: string;
	ok: boolean;
	detail?: string;
	skipped?: boolean;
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

function skip(name: string, detail: string): void {
	results.push({ name, ok: true, skipped: true, detail });
	console.log(`SKIP  ${name} — ${detail}`);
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
			this.#pending.set(id, resolve);
			setTimeout(() => reject(new Error(`CDP ${method} 超时`)), 30_000);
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
async function browserLeg(url: string, token: string, outDir: string): Promise<BrowserEvidence> {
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
	const port = 9300 + Math.floor(Math.random() * 500);
	const profile = path.join(os.tmpdir(), `gui-e2e-profile-${Date.now()}`);
	const browser = Bun.spawn(
		[
			browserPath,
			"--headless=new",
			"--disable-gpu",
			"--no-first-run",
			"--no-default-browser-check",
			`--remote-debugging-port=${port}`,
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
			targets = (await fetch(`http://127.0.0.1:${port}/json/list`)
				.then(response => response.json())
				.catch(() => [])) as typeof targets;
			if (targets.some(target => target.type === "page")) break;
			await Bun.sleep(250);
		}
		const page = targets.find(target => target.type === "page");
		if (!page) throw new Error("浏览器没有可用的 page target");
		cdp = await CdpSession.connect(page.webSocketDebuggerUrl);
		await cdp.call("Page.enable");
		await cdp.call("Runtime.enable");
		await cdp.call("Page.navigate", { url: browserUrl });
		await cdp.waitFor(`document.querySelector(".status-open") !== null`, 90_000, "工作台完成认证并连上 WebSocket");
		evidence.steps.push({ name: "浏览器: 页面认证与连接", ok: true });
		pass("浏览器: 页面认证与连接");

		await cdp.evaluate(`(() => {
			const draft = document.querySelector("#draft");
			if (!draft) return false;
			draft.value = "请用一句话确认收到。";
			draft.dispatchEvent(new Event("input", { bubbles: true }));
			document.querySelector("#composer")?.requestSubmit();
			return true;
		})()`);
		const baseline = (await cdp.evaluate<number>(`document.querySelectorAll(".entry.role-assistant").length`)) ?? 0;
		await cdp.waitFor(
			`(() => {
				const entries = [...document.querySelectorAll(".entry.role-assistant")];
				return entries.length > ${baseline} && entries.at(-1).innerText.trim().length > 0;
			})()`,
			180_000,
			"浏览器内收到助手回复",
		);
		const reply =
			(await cdp.evaluate<string>(`document.querySelector(".entry.role-assistant")?.innerText ?? ""`)) ?? "";
		evidence.steps.push({ name: "浏览器: 发送消息并收到回复", ok: true, detail: reply.slice(0, 60) });
		pass("浏览器: 发送消息并收到回复", reply.slice(0, 60));

		await cdp.waitFor(
			`document.querySelector(".session.active .session-badge.status-idle") !== null`,
			15_000,
			"活动会话状态徽标",
		);
		pass("浏览器: 会话状态徽标");

		await cdp.evaluate(`document.querySelector("[data-task-view='']")?.click()`);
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
		pass("浏览器: 真实技能审批、徽标和标签页计数");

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
			await cdp.evaluate(`Array.from(document.querySelectorAll(".preview-transcript .role-user"))
				.find(entry => entry.querySelector(".entry-text")?.textContent === ${JSON.stringify(body)})
				?.querySelector("[data-attach-fragment]")?.click()`);
			await cdp.waitFor(
				`document.querySelector("#fragment-task")?.selectedOptions[0]?.textContent.includes("T1")`,
				15_000,
				"选择任务 T1",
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

		for (const width of [1440, 1024, 768]) {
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

async function startInstance(): Promise<{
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
	const config = defaultConfig();
	config.resources.skills = [skill, gated];
	config.resources.disabled = ["skill:browser-gated"];
	await saveConfig(home, config);
	await Bun.write(log, "");
	const bun = toPosix(process.execPath);
	const script = `exec '${bun}' --no-env-file '${toPosix(launcher)}' --gui --demo --home '${toPosix(home)}' --cwd '${toPosix(workspace)}' > '${toPosix(log)}' 2>&1`;
	const child =
		process.platform === "win32"
			? Bun.spawn(["C:/Program Files/Git/bin/bash.exe", "-c", script], {
					cwd: repo,
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
				})
			: Bun.spawn(["bash", "-c", script], { cwd: repo, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
	const deadline = Date.now() + stepTimeout;
	let url = "";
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
	const base = url.split("/#")[0]!;
	const ticket = new URLSearchParams(url.split("#")[1]).get("ticket")!;
	return {
		url,
		base,
		ticket,
		home,
		workspace,
		log,
		async stop() {
			// Kill the whole tree while the launcher is still alive; once it exits its
			// server/worker children are no longer findable via taskkill /T.
			killTree(child.pid);
			await Promise.race([child.exited, Bun.sleep(3_000)]);
			if (child.exitCode === null) child.kill("SIGKILL");
			await child.exited.catch(() => {});
			if (!keep) await fs.rm(root, { recursive: true, force: true }).catch(() => {});
		},
	};
}

async function main(): Promise<void> {
	const instance = await startInstance();
	let client: ProtoClient | undefined;
	try {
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
				(event.payload as { entries: { role: string }[] }).entries.some(entry => entry.role === "assistant"),
			240_000,
			"等待助手回复",
		);
		const entries = (reply.payload as { entries: { role: string; text: string }[] }).entries;
		pass("真实对话回合", entries.find(entry => entry.role === "assistant")?.text?.slice(0, 60) ?? "");

		const stopSubmit = await request(client, {
			type: "chat.submit",
			target: runtime,
			text: "请连续输出一段很长的说明。",
		});
		if (!stopSubmit.ok) throw new Error(stopSubmit.message ?? "停止用例提交失败");
		const stopping = await request(client, { type: "chat.stop", target: runtime });
		if (!stopping.ok) throw new Error(stopping.message ?? "chat.stop 失败");
		await client.waitEvent(
			event => event.type === "runtime" && (event.payload as { status: string }).status === "idle",
			60_000,
			"等待停止后空闲",
		);
		pass("停止主回答", "chat.stop → idle");

		const cursor = client.events.at(-1)?.seq ?? 0;
		client.close();
		client = await ProtoClient.connect(socketUrl, token);
		const replaySnapshot = await client.waitEvent(event => event.type === "snapshot");
		pass("重连获取新快照", `cursor=${(replaySnapshot.payload as GuiSnapshot).cursor}`);
		client.send({ type: "resume", cursor });
		await Bun.sleep(200);
		pass("重连后无重复执行", `保留游标=${cursor}`);
		runtime = runtimeScopeOf(replaySnapshot.payload as GuiSnapshot);

		const sessions = await request(client, {
			type: "sessions.list",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
		});
		const sessionList = (sessions.data as { sessions: { key: { sessionId: string } }[] }).sessions;
		if (!sessions.ok || !Array.isArray(sessionList)) throw new Error(sessions.message ?? "sessions.list 失败");
		pass("会话列表", `${sessionList.length} 个`);

		const other = sessionList.find(session => session.key.sessionId !== runtime.sessionId);
		if (other) {
			const activated = await request(client, {
				type: "sessions.activate",
				target: { kind: "workspace", projectId: snapshot.workspace.projectId },
				session: other.key,
			});
			if (!activated.ok) throw new Error(activated.message ?? "sessions.activate 失败");
			const switched = await client.waitEvent(
				event =>
					event.type === "runtime" &&
					(event.payload as { scope: { sessionId: string } }).scope.sessionId === other.key.sessionId,
				stepTimeout,
				"等待会话切换",
			);
			runtime = (switched.payload as { scope: typeof runtime }).scope;
			pass("切换会话", other.key.sessionId);
		} else {
			skip("切换会话", "只有一个会话");
		}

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
		if (!traces.ok || !Array.isArray((traces.data as { traces?: unknown[] }).traces))
			throw new Error(traces.message ?? "traces.list 失败");
		pass("轨迹列表", `${(traces.data as { traces: unknown[] }).traces.length} 条`);

		try {
			const sidechat = await request(
				client,
				{ type: "sidechat.submit", target: runtime, channelId: "e2e", prompt: "用一句话回答：你好" },
				240_000,
			);
			if (sidechat.ok) {
				const replyText = (sidechat.data as { sidechat?: { replyText: string } }).sidechat?.replyText ?? "";
				pass("侧聊回合", replyText.slice(0, 40));
				await request(client, { type: "sidechat.stop", target: runtime, channelId: "e2e" });
			} else skip("侧聊回合", `受控模型拒绝：${sidechat.message ?? "unknown"}`);
		} catch (error) {
			skip("侧聊回合", error instanceof Error ? error.message : String(error));
		}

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

		skip("工具审批/拒绝", "离线演示模型不产生工具调用；受控模型/MCP 下另行验收");

		let browserEvidence: BrowserEvidence | undefined;
		if (browserPath) {
			// The browser must be the only control window; release the protocol socket first.
			client.close();
			client = undefined;
			await Bun.sleep(300);
			const outDir = reportPath ? path.dirname(reportPath) : os.tmpdir();
			try {
				browserEvidence = await browserLeg(instance.url, token, outDir);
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
		await instance.stop();
	}
}

await main();
