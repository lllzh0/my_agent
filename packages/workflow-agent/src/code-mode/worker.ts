import { getQuickJS, type QuickJSDeferredPromise } from "quickjs-emscripten";
import { truncateHeadBytes } from "@oh-my-pi/pi-tui/tools/streaming-output";
import { MAX_CALL_INPUT, MAX_CALLS, MAX_CODE_OUTPUT, type CodeWorkerInput, type CodeWorkerOutput } from "./runner";

/** Trusted worker entrypoint. Only QuickJS values and bounded JSON cross into the guest. */
export async function serveCodeWorker(): Promise<void> {
	if (!process.connected || !process.send) throw new Error("Code Mode 执行器需要本地 IPC 通道");
	process.channel?.ref();
	const input = Promise.withResolvers<CodeWorkerInput>();
	process.once("message", message => input.resolve(message as CodeWorkerInput));
	process.once("disconnect", () => process.exit(0));
	const request = await input.promise;
	if (request.type !== "run") return;
	const send = (message: CodeWorkerOutput) => {
		process.send?.(message);
	};
	try {
		await execute(request, send);
	} catch (error) {
		send({
			type: "done",
			error: truncateHeadBytes(error instanceof Error ? error.message : String(error), 512).text,
		});
	}
	// Stay available until the parent consumes the final message and reaps us.
	await Promise.withResolvers<void>().promise;
}

async function execute(input: Extract<CodeWorkerInput, { type: "run" }>, send: (message: CodeWorkerOutput) => void) {
	const module = await getQuickJS();
	using runtime = module.newRuntime();
	runtime.setMemoryLimit(16 * 1024 * 1024);
	runtime.setMaxStackSize(512 * 1024);
	runtime.setInterruptHandler(() => Date.now() >= input.deadline);
	using vm = runtime.newContext();
	let id = 0;
	let emittedBytes = 0;
	let emits = 0;
	const notice = new Set<"calls" | "output">();
	const limited = (reason: "calls" | "output") => {
		if (notice.has(reason)) return;
		notice.add(reason);
		send({ type: "limit", reason });
	};
	const pending = new Map<number, QuickJSDeferredPromise>();
	const resume = () => vm.unwrapResult(runtime.executePendingJobs());
	const receive = (message: CodeWorkerInput) => {
		if (message.type !== "reply") return;
		const deferred = pending.get(message.id);
		if (!deferred) return;
		pending.delete(message.id);
		try {
			using body = vm.newString(message.body);
			deferred.resolve(body);
			resume();
		} catch (error) {
			send({
				type: "done",
				error: truncateHeadBytes(error instanceof Error ? error.message : String(error), 512).text,
			});
		}
	};
	process.on("message", receive);
	try {
		for (const tool of input.tools) {
			using fn = vm.newFunction(`__${tool}`, args => {
				if (id >= MAX_CALLS) {
					limited("calls");
					return { error: vm.newError("达到 16 次工具调用上限") };
				}
				const deferred = vm.newPromise();
				const callId = ++id;
				pending.set(callId, deferred);
				send({
					type: "call",
					id: callId,
					tool,
					args: truncateHeadBytes(vm.getString(args), MAX_CALL_INPUT + 4).text,
				});
				return deferred.handle;
			});
			vm.setProp(vm.global, `__${tool}`, fn);
		}
		using emit = vm.newFunction("__emit", value => {
			if (emittedBytes >= MAX_CODE_OUTPUT || emits >= 128) return limited("output");
			const text = truncateHeadBytes(vm.getString(value), MAX_CODE_OUTPUT + 4 - emittedBytes).text;
			emittedBytes += Buffer.byteLength(text) + 1;
			if (text) {
				emits++;
				send({ type: "emit", text });
			}
		});
		vm.setProp(vm.global, "__emit", emit);
		vm.unwrapResult(
			vm.evalCode(`(() => {
			const {parse, stringify} = JSON;
			const stringifyResult = value => value === undefined ? "" : typeof value === "string" ? value : stringify(value);
			const methods = Object.create(null);
			for (const name of ${JSON.stringify(input.tools)}) {
				const fn = globalThis["__" + name];
				delete globalThis["__" + name];
				methods[name] = async (args = {}) => {
					const result = parse(await fn(stringify(args)));
					if (Object.hasOwn(result, "error")) throw new Error(result.error);
					return result.value;
				};
			}
			const output = globalThis.__emit;
			delete globalThis.__emit;
			Object.defineProperties(globalThis, {
				tool: {value: Object.freeze(methods)},
				emit: {value: value => output(stringifyResult(value))},
				__stringifyResult: {value: stringifyResult},
			});
		})()`),
		).dispose();
		using promise = vm.unwrapResult(
			vm.evalCode(
				`(async () => {
			const value = await (async () => {\n${input.script}\n})();
			return __stringifyResult(value);
		})()`,
				"code-mode.js",
			),
		);
		const settled = vm.resolvePromise(promise);
		resume();
		using value = vm.unwrapResult(await settled);
		send({ type: "done", text: truncateHeadBytes(vm.getString(value), MAX_CODE_OUTPUT + 4).text });
	} finally {
		process.off("message", receive);
		for (const deferred of pending.values()) deferred.dispose();
	}
}
