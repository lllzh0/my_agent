import * as path from "node:path";
import type { Subprocess } from "bun";
import { truncateHeadBytes } from "@oh-my-pi/pi-tui/tools/streaming-output";

export const CODE_WORKER_ARG = "__my_agent_code_worker";
export const CODE_TOOLS = ["find", "grep", "read"] as const;
export type CodeTool = (typeof CODE_TOOLS)[number];
export const MAX_CODE_OUTPUT = 16 * 1024;
export const MAX_AUTO_CODE_OUTPUT = 4 * 1024;
export const MAX_CALLS = 16;
const MAX_PENDING = 3;
export const MAX_CALL_INPUT = 8 * 1024;
const MAX_TOOL_OUTPUT = 64 * 1024;
const DEADLINE_MS = 15_000;

export interface CodeCall {
	tool: CodeTool;
	status: "running" | "succeeded" | "failed" | "cancelled";
	durationMs: number;
}

export interface CodeRun {
	status: "succeeded" | "failed" | "limited" | "cancelled" | "timed-out";
	calls: CodeCall[];
	durationMs: number;
	output?: string;
	error?: string;
}

export type CodeWorkerInput =
	| { type: "run"; script: string; tools: readonly CodeTool[]; deadline: number; outputLimit: number }
	| { type: "reply"; id: number; body: string };

export type CodeWorkerOutput =
	| { type: "call"; id: number; tool: CodeTool; args: string }
	| { type: "emit"; text: string }
	| { type: "limit"; reason: "calls" | "output" }
	| { type: "done"; text?: string; error?: string };

type CodeRequest = Extract<CodeWorkerOutput, { type: "call" }>;

interface RunnerOptions {
	script: string;
	tools: readonly CodeTool[];
	call: (tool: CodeTool, args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
	signal?: AbortSignal;
	timeoutMs?: number;
	outputLimit?: number;
	onProgress?: (run: Pick<CodeRun, "calls" | "durationMs">) => void;
}

/** The worker runs QuickJS only. File access stays on the host via this closed bridge. */
export async function runCode(options: RunnerOptions): Promise<CodeRun> {
	const started = performance.now();
	const elapsed = (from = started) => Math.round(performance.now() - from);
	const calls: CodeCall[] = [];
	if (options.signal?.aborted) return { status: "cancelled", calls, durationMs: 0 };
	if (Buffer.byteLength(options.script) > MAX_CODE_OUTPUT)
		return { status: "limited", calls, durationMs: 0, error: "脚本超过 16 KiB" };
	const outputLimit = options.outputLimit ?? MAX_CODE_OUTPUT;
	const outputLimitMessage = `脚本输出达到 ${outputLimit / 1024} KiB 上限`;
	const deadline = Date.now() + (options.timeoutMs ?? DEADLINE_MS);
	const lifetime = new AbortController();
	const result = Promise.withResolvers<CodeRun>();
	const pending = new Map<CodeCall, number>();
	const waiting: CodeRequest[] = [];
	const output: string[] = [];
	let outputBytes = 0;
	let limited: string | undefined;
	let finished = false;
	let worker: Subprocess<"ignore", "ignore", "ignore">;
	const append = (text: string) => {
		if (!text) return;
		const remaining = outputLimit - outputBytes - Number(output.length > 0);
		if (remaining <= 0) {
			limited ??= outputLimitMessage;
			return;
		}
		const size = Buffer.byteLength(text);
		const clipped = size > remaining ? truncateHeadBytes(text, remaining).text : text;
		if (size > remaining) limited ??= outputLimitMessage;
		outputBytes += Buffer.byteLength(clipped) + Number(output.length > 0);
		output.push(clipped);
	};
	const finish = (status: CodeRun["status"], error?: string) => {
		if (finished) return;
		finished = true;
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", cancel);
		for (const [call, from] of pending) {
			call.status = "cancelled";
			call.durationMs = elapsed(from);
		}
		waiting.length = 0;
		lifetime.abort();
		if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
		const summary = { status, calls, durationMs: elapsed(), output: output.join("\n") || undefined, error };
		void worker.exited.then(() => result.resolve(summary));
	};
	const cancel = () => finish("cancelled", "脚本已停止");
	const timeout = () => finish("timed-out", "脚本运行达到时间上限");
	const reply = (id: number, value: { value: unknown } | { error: string }) => {
		if (!finished) worker.send({ type: "reply", id, body: JSON.stringify(value) } satisfies CodeWorkerInput);
	};
	const progress = () => options.onProgress?.({ calls: calls.map(call => ({ ...call })), durationMs: elapsed() });
	const dispatch = async ({ id, tool, args }: CodeRequest) => {
		const call: CodeCall = { tool, status: "running", durationMs: 0 };
		calls.push(call);
		const from = performance.now();
		pending.set(call, from);
		progress();
		let response: { value: unknown } | { error: string };
		try {
			if (Buffer.byteLength(args) > MAX_CALL_INPUT) throw new Error("脚本工具参数超过 8 KiB");
			const input: unknown = JSON.parse(args);
			if (typeof input !== "object" || !input || Array.isArray(input)) throw new Error("工具参数须为 JSON 对象");
			const value = (await options.call(tool, input as Record<string, unknown>, lifetime.signal)) ?? null;
			if (Buffer.byteLength(JSON.stringify(value)) > MAX_TOOL_OUTPUT)
				throw new Error("单次工具输出超过 64 KiB，请减小 limit");
			response = { value };
		} catch (error) {
			response = { error: truncateHeadBytes(error instanceof Error ? error.message : String(error), 512).text };
		}
		if (finished) return;
		pending.delete(call);
		call.status = "error" in response ? "failed" : "succeeded";
		call.durationMs = elapsed(from);
		progress();
		reply(id, response);
		const next = waiting.shift();
		if (next) start(next);
	};
	const start = (request: CodeRequest) => {
		if (Date.now() >= deadline) return timeout();
		void dispatch(request).catch(() => finish("failed", "脚本工具桥接中断"));
	};
	const receive = (message: CodeWorkerOutput) => {
		if (finished) return;
		if (Date.now() >= deadline) return timeout();
		if (message.type === "call") {
			if (!(CODE_TOOLS as readonly string[]).includes(message.tool) || !options.tools.includes(message.tool)) {
				reply(message.id, { error: "当前会话没有启用这个脚本工具" });
			} else if (calls.length + waiting.length >= MAX_CALLS) {
				limited ??= "脚本达到 16 次工具调用上限";
				reply(message.id, { error: limited });
			} else if (pending.size >= MAX_PENDING) waiting.push(message);
			else start(message);
		} else if (message.type === "emit") append(message.text);
		else if (message.type === "limit") {
			limited ??= {
				calls: "脚本达到 16 次工具调用上限",
				output: "脚本输出达到上限",
			}[message.reason];
		} else {
			if (message.text) append(message.text);
			if (limited) finish("limited", limited);
			else if (message.error) finish("failed", message.error);
			else finish("succeeded");
		}
	};
	try {
		const env: Record<string, string> = {};
		if (process.platform === "win32" && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
		worker = Bun.spawn(
			[
				process.execPath,
				"--no-env-file",
				"--no-install",
				path.join(import.meta.dir, "../launcher.ts"),
				CODE_WORKER_ARG,
			],
			{
				cwd: import.meta.dir,
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
				windowsHide: true,
				env,
				serialization: "json",
				ipc: receive,
				onExit: () => (Date.now() >= deadline ? timeout() : finish("failed", "Code Mode 执行器意外退出")),
			},
		);
	} catch {
		return { status: "failed", calls, durationMs: elapsed(), error: "无法启动 Code Mode 执行器" };
	}
	const timer = setTimeout(timeout, Math.max(0, deadline - Date.now()));
	options.signal?.addEventListener("abort", cancel, { once: true });
	if (options.signal?.aborted) cancel();
	else
		worker.send({
			type: "run",
			script: options.script,
			tools: options.tools,
			deadline,
			outputLimit,
		} satisfies CodeWorkerInput);
	return result.promise;
}
