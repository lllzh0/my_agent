import { expect, test } from "bun:test";
import type { RuntimeScope } from "@my-agent/workflow-ui-protocol";
import { InteractionBroker } from "../src/gui/interaction-broker";

const scope: RuntimeScope = {
	kind: "runtime",
	projectId: "project-1",
	presetId: "default",
	sessionId: "session-1",
	generation: 1,
};

test("a pending request is frozen and listed with its runtime scope", async () => {
	const broker = new InteractionBroker(scope);
	const outcome = broker.request(
		{ kind: "approval", title: "允许写入？", detail: "write a.txt", options: [{ value: "once", label: "仅本次" }] },
		new AbortController().signal,
	);
	const pending = broker.pending();
	expect(pending).toHaveLength(1);
	expect(pending[0]).toMatchObject({
		scope,
		kind: "approval",
		title: "允许写入？",
		detail: "write a.txt",
		options: [{ value: "once", label: "仅本次" }],
	});
	broker.answer(pending[0]!.requestId, scope, { kind: "approval", decision: "deny" });
	expect(await outcome).toEqual({ status: "answered", answer: { kind: "approval", decision: "deny" } });
	expect(broker.pending()).toEqual([]);
});

test("answers must match the frozen request kind", async () => {
	const broker = new InteractionBroker(scope);
	const outcome = broker.request({ kind: "approval", title: "写入？" });
	const requestId = broker.pending()[0]!.requestId;
	expect(() => broker.answer(requestId, scope, { kind: "tool-access", decision: "once" })).toThrow("不匹配");
	expect(broker.pending()).toHaveLength(1);
	broker.answer(requestId, scope, { kind: "approval", decision: "once" });
	expect((await outcome).status).toBe("answered");
});

test("an answer from another runtime scope cannot settle the request", async () => {
	const broker = new InteractionBroker(scope);
	const outcome = broker.request({ kind: "approval", title: "写入？" });
	const requestId = broker.pending()[0]!.requestId;
	expect(() => broker.answer(requestId, { ...scope, generation: 2 }, { kind: "approval", decision: "once" })).toThrow(
		"其它会话",
	);
	expect(broker.pending()).toHaveLength(1);
	broker.answer(requestId, scope, { kind: "approval", decision: "deny" });
	await outcome;
});

test("cancelling the caller signal settles the prompt as cancelled", async () => {
	const broker = new InteractionBroker(scope);
	const controller = new AbortController();
	const outcome = broker.request({ kind: "question", title: "继续？" }, controller.signal);
	controller.abort();
	expect(await outcome).toEqual({ status: "cancelled", reason: "cancelled" });
	expect(broker.pending()).toEqual([]);
});

test("an already-aborted signal never opens a prompt", async () => {
	const broker = new InteractionBroker(scope);
	const controller = new AbortController();
	controller.abort();
	const outcome = await broker.request({ kind: "question", title: "继续？" }, controller.signal);
	expect(outcome).toEqual({ status: "cancelled", reason: "cancelled" });
	expect(broker.pending()).toEqual([]);
});

test("closing cancels every pending prompt and rejects late answers", async () => {
	const broker = new InteractionBroker(scope);
	const first = broker.request({ kind: "approval", title: "A" });
	const second = broker.request({ kind: "question", title: "B" });
	const requestId = broker.pending()[0]!.requestId;
	broker.close();
	expect(await first).toEqual({ status: "cancelled", reason: "closed" });
	expect(await second).toEqual({ status: "cancelled", reason: "closed" });
	expect(() => broker.answer(requestId, scope, { kind: "approval", decision: "once" })).toThrow("失效");
});

test("unknown or already-settled request ids are rejected", async () => {
	const broker = new InteractionBroker(scope);
	expect(() => broker.answer("missing", scope, { kind: "approval", decision: "deny" })).toThrow("失效");
	const outcome = broker.request({ kind: "approval", title: "写入？" });
	const requestId = broker.pending()[0]!.requestId;
	broker.answer(requestId, scope, { kind: "approval", decision: "deny" });
	await outcome;
	expect(() => broker.answer(requestId, scope, { kind: "approval", decision: "allow" } as never)).toThrow("失效");
});

test("question cancellation is a normal outcome while empty answers are rejected", async () => {
	const broker = new InteractionBroker(scope);
	const empty = broker.request({ kind: "question", title: "名字？" });
	const requestId = broker.pending()[0]!.requestId;
	expect(() => broker.answer(requestId, scope, { kind: "question", status: "answered", value: "  " })).toThrow("为空");
	broker.answer(requestId, scope, { kind: "question", status: "cancelled" });
	expect(await empty).toEqual({ status: "cancelled", reason: "cancelled" });
});

test("listeners observe pending additions and removals", async () => {
	const broker = new InteractionBroker(scope);
	let changes = 0;
	const unsubscribe = broker.subscribe(() => changes++);
	const outcome = broker.request({ kind: "approval", title: "写入？" });
	const requestId = broker.pending()[0]!.requestId;
	broker.answer(requestId, scope, { kind: "approval", decision: "deny" });
	await outcome;
	expect(changes).toBe(2);
	unsubscribe();
	broker.request({ kind: "approval", title: "again" });
	expect(changes).toBe(2);
});
