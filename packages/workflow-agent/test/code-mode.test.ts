import { expect, test } from "bun:test";
import { runCode } from "../src/code-mode/runner";

test("JavaScript combines read-only calls and returns only the selected result", async () => {
	const result = await runCode({
		script: `const files = await tool.find({ pattern: "*.ts" });
		return (await tool.read({ path: files[0] })).toUpperCase();`,
		tools: ["find", "read"],
		call: async (name, input) => (name === "find" ? ["a.ts"] : input.path === "a.ts" ? "answer" : "unexpected"),
	});
	expect(result.status).toBe("succeeded");
	expect(result.output).toBe("ANSWER");
	expect(result.calls.map(call => [call.tool, call.status])).toEqual([
		["find", "succeeded"],
		["read", "succeeded"],
	]);
});

test("the guest has no host APIs and only receives the selected capabilities", async () => {
	const result = await runCode({
		script: `return [typeof Bun, typeof process, typeof fetch, typeof require, Object.keys(tool)];`,
		tools: ["read"],
		call: async () => "unexpected",
	});
	expect(JSON.parse(result.output!)).toEqual(["undefined", "undefined", "undefined", "undefined", ["read"]]);
	expect(result.calls).toEqual([]);
});

test("infinite JavaScript is stopped without blocking the host or poisoning the next run", async () => {
	const run = (script: string) => runCode({ script, tools: [], call: async () => undefined, timeoutMs: 400 });
	expect((await run("while (true) {};")).status).toBe("timed-out");
	expect((await run("return 42;")).output).toBe("42");
});

test("cancel aborts a pending child tool and retains its cancellation status", async () => {
	const controller = new AbortController();
	const started = Promise.withResolvers<AbortSignal>();
	const pending = runCode({
		script: `await tool.read({ path: "pending.ts" });`,
		tools: ["read"],
		signal: controller.signal,
		call: async (_name, _input, signal) => {
			const stopped = Promise.withResolvers<void>();
			signal.addEventListener("abort", () => stopped.resolve(), { once: true });
			started.resolve(signal);
			await stopped.promise;
			signal.throwIfAborted();
		},
	});
	const childSignal = await started.promise;
	controller.abort();
	const result = await pending;
	expect(childSignal.aborted).toBe(true);
	expect(result.status).toBe("cancelled");
	expect(result.calls.map(call => call.status)).toEqual(["cancelled"]);
});

test("a caught quota error cannot dispatch a seventeenth child and keeps emitted output", async () => {
	let dispatched = 0;
	const result = await runCode({
		script: `emit("first chunk"); for (let i = 0; i < 20; i++) { try { await tool.find({}); } catch {} }`,
		tools: ["find"],
		call: async () => ++dispatched,
	});
	expect(dispatched).toBe(16);
	expect(result.status).toBe("limited");
	expect(result.output).toBe("first chunk");
});

test("a parallel batch queues its extra reads, preserving results in order", async () => {
	let active = 0;
	let peak = 0;
	const result = await runCode({
		script: `return Promise.all([1, 2, 3, 4, 5].map(i => tool.read({ offset: i })));`,
		tools: ["read"],
		call: async (_name, args) => {
			peak = Math.max(peak, ++active);
			await Bun.sleep(15);
			active--;
			return args.offset;
		},
	});
	expect(peak).toBe(3);
	expect(result.status).toBe("succeeded");
	expect(JSON.parse(result.output!)).toEqual([1, 2, 3, 4, 5]);
});
