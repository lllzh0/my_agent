import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { RuntimeScope } from "@my-agent/workflow-ui-protocol";
import { SideChatService, type SideChatSession } from "../src/gui/sidechat";

const scope: RuntimeScope = {
	kind: "runtime",
	projectId: "project-1",
	presetId: "default",
	sessionId: "session-1",
	generation: 2,
};

interface Call {
	promptText: string;
	tools?: false;
	history: readonly unknown[];
	conversationKey?: string;
	signal?: AbortSignal;
}

class FakeSession implements SideChatSession {
	calls: Call[] = [];
	reply = "侧聊回答";
	fail?: Error;
	hold = false;
	async runEphemeralTurn(options: Call): Promise<{ replyText: string; assistantMessage: unknown }> {
		this.calls.push({ ...options, history: [...(options.history ?? [])] });
		if (this.fail) throw this.fail;
		options.signal?.throwIfAborted();
		if (this.hold) {
			await new Promise((_, reject) => {
				options.signal?.addEventListener("abort", () => reject(new Error("aborted by side chat")), { once: true });
			});
		}
		return { replyText: this.reply, assistantMessage: { role: "assistant", side: true } };
	}
}

async function fixture(overrides: { scope?: RuntimeScope; scopeRef?: { current: RuntimeScope } } = {}) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gui-sidechat-"));
	const session = new FakeSession();
	const ref = overrides.scopeRef ?? { current: overrides.scope ?? scope };
	const service = new SideChatService({ session, scope: () => ref.current, dir });
	return { dir, session, service, ref, cleanup: () => fs.rm(dir, { recursive: true, force: true }) };
}

test("side chat runs without tools and keeps one conversation key per channel", async () => {
	const { service, session, cleanup } = await fixture();
	try {
		const first = await service.submit(scope, "main", "解释一下", new AbortController().signal);
		expect(first).toMatchObject({ channelId: "main", replyText: "侧聊回答", scope });
		expect(session.calls[0]).toMatchObject({ promptText: "解释一下", tools: false });
		const firstKey = session.calls[0]?.conversationKey;
		expect(firstKey).toBeString();
		expect(session.calls[0]?.history).toEqual([]);

		await service.submit(scope, "main", "继续", new AbortController().signal);
		expect(session.calls[1]?.conversationKey).toBe(firstKey);
		expect(session.calls[1]?.history).toHaveLength(2);
		expect(session.calls[1]?.history[0]).toMatchObject({ role: "user", content: "解释一下" });
	} finally {
		await cleanup();
	}
});

test("another channel and stale scopes never share context", async () => {
	const { service, session, cleanup } = await fixture();
	try {
		await service.submit(scope, "channel-a", "A 的问题", new AbortController().signal);
		await service.submit(scope, "channel-b", "B 的问题", new AbortController().signal);
		expect(session.calls[0]?.conversationKey).not.toBe(session.calls[1]?.conversationKey);
		expect(session.calls[1]?.history).toEqual([]);
		const stale = { ...scope, generation: scope.generation - 1 };
		await expect(service.submit(stale, "channel-a", "旧会话", new AbortController().signal)).rejects.toMatchObject({
			code: "stale_scope",
		});
		expect(session.calls).toHaveLength(2);
	} finally {
		await cleanup();
	}
});

test("a Soul choice survives reopening the same chat group and stays out of other groups", async () => {
	const { dir, session, service, cleanup } = await fixture();
	try {
		await service.setSoul(scope, "channel-a", "radio");
		await service.setSoul(scope, "channel-b", "direct");
		const reopened = { ...scope, generation: scope.generation + 1 };
		const restored = new SideChatService({ session, scope: () => reopened, dir });
		expect(await restored.soul(reopened, "channel-a")).toBe("radio");
		expect(await restored.soul(reopened, "channel-b")).toBe("direct");
		expect(await restored.soul(reopened, "main")).toBe("default");
		await expect(restored.setSoul(scope, "channel-a", "dry-humor")).rejects.toMatchObject({ code: "stale_scope" });
		await restored.setSoul(reopened, "channel-a", "default");
		expect(await restored.soul(reopened, "channel-a")).toBe("default");
	} finally {
		await cleanup();
	}
});

test("stop aborts the in-flight turn and rotates the conversation key", async () => {
	const { service, session, cleanup } = await fixture();
	try {
		session.hold = true;
		const pending = service.submit(scope, "main", "慢问题", new AbortController().signal);
		await Bun.sleep(10);
		await service.stop(scope, "main");
		await expect(pending).rejects.toThrow();
		session.hold = false;
		const keyBefore = session.calls[0]?.conversationKey;
		await service.submit(scope, "main", "重试", new AbortController().signal);
		expect(session.calls[1]?.conversationKey).not.toBe(keyBefore);
	} finally {
		await cleanup();
	}
});

test("a failed turn is not persisted and rotates the conversation key", async () => {
	const { service, session, cleanup } = await fixture();
	try {
		session.fail = new Error("该模型不支持 tools:false");
		await expect(service.submit(scope, "main", "会失败", new AbortController().signal)).rejects.toThrow(
			"tools:false",
		);
		session.fail = undefined;
		await service.submit(scope, "main", "重试", new AbortController().signal);
		expect(await service.list("main")).toHaveLength(1);
		expect((await service.list("main"))[0]?.prompt).toBe("重试");
	} finally {
		await cleanup();
	}
});

test("a channel label reused after activation starts a new conversation", async () => {
	const ref = { current: scope };
	const { service, session, cleanup } = await fixture({ scopeRef: ref });
	try {
		await service.submit(scope, "main", "A 的问题", new AbortController().signal);
		const aKey = session.calls[0]?.conversationKey;
		const bScope = { ...scope, sessionId: "session-2", generation: 3 };
		ref.current = bScope;
		await service.submit(bScope, "main", "B 的问题", new AbortController().signal);
		expect(session.calls[1]?.conversationKey).not.toBe(aKey);
		expect(session.calls[1]?.history).toEqual([]);
		ref.current = scope;
		await service.submit(scope, "main", "A 继续", new AbortController().signal);
		expect(session.calls[2]?.history).toHaveLength(2);
	} finally {
		await cleanup();
	}
});

test("only one side-chat request runs at a time across channels", async () => {
	const { service, session, cleanup } = await fixture();
	try {
		session.hold = true;
		const pending = service.submit(scope, "channel-a", "慢问题", new AbortController().signal);
		await Bun.sleep(10);
		await expect(service.submit(scope, "channel-b", "另一个", new AbortController().signal)).rejects.toMatchObject({
			code: "invalid",
		});
		await service.stop(scope, "channel-a");
		await expect(pending).rejects.toThrow();
	} finally {
		await cleanup();
	}
});

test("completed replies persist and reload for a restarted service", async () => {
	const { dir, service, session, cleanup } = await fixture();
	try {
		await service.submit(scope, "main", "第一问", new AbortController().signal);
		const restarted = new SideChatService({ session, scope: () => scope, dir });
		const records = await restarted.list("main");
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({ channelId: "main", prompt: "第一问", replyText: "侧聊回答" });
		await expect(
			restarted.submit({ ...scope, sessionId: "session-2" }, "main", "x", new AbortController().signal),
		).rejects.toMatchObject({ code: "stale_scope" });
	} finally {
		await cleanup();
	}
});

test("an empty prompt and concurrent submits are rejected before inference", async () => {
	const { service, session, cleanup } = await fixture();
	try {
		session.hold = true;
		await expect(service.submit(scope, "main", "  ", new AbortController().signal)).rejects.toMatchObject({
			code: "invalid",
		});
		const first = service.submit(scope, "main", "进行中", new AbortController().signal);
		await expect(service.submit(scope, "main", "又一个", new AbortController().signal)).rejects.toMatchObject({
			code: "invalid",
		});
		await service.stop(scope, "main");
		await expect(first).rejects.toThrow();
		expect(session.calls).toHaveLength(1);
	} finally {
		await cleanup();
	}
});

test("chat can keep talking while dispatched work runs and its result stays in the originating channel", async () => {
	const { dir, session, cleanup } = await fixture();
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<{ status: "completed"; receipt: string }>();
	const delivered = Promise.withResolvers<void>();
	const service = new SideChatService({
		session,
		scope: () => scope,
		dir,
		persona: async ({ text }) => ({
			replyText: text === "帮我查构建" ? "我让后台看看。" : "继续聊。",
			assistantMessage: { role: "assistant" },
			...(text === "帮我查构建" ? { task: "查构建" } : {}),
		}),
		runWork: async ({ task, original, onStarted }) => {
			expect([task, original]).toEqual(["查构建", "帮我查构建"]);
			onStarted();
			started.resolve();
			return finish.promise;
		},
		formatWork: async ({ receipt }) => {
			expect(receipt).toBe("依赖下载失败");
			delivered.resolve();
			return "查到了，依赖下载失败。";
		},
	});
	try {
		const first = await service.submit(scope, "personal", "帮我查构建");
		expect(first.work?.status).toBe("queued");
		await started.promise;
		await expect(service.submit(scope, "personal", "说点别的")).resolves.toMatchObject({ replyText: "继续聊。" });
		expect(await service.work(scope, "another")).toEqual([]);
		finish.resolve({ status: "completed", receipt: "依赖下载失败" });
		await delivered.promise;
		for (
			let attempt = 0;
			attempt < 40 && (await service.work(scope, "personal"))[0]?.status !== "completed";
			attempt++
		)
			await Bun.sleep(5);
		expect(await service.work(scope, "personal")).toEqual([
			expect.objectContaining({ id: first.work!.id, status: "completed", replyText: "查到了，依赖下载失败。" }),
		]);
		const reopened = new SideChatService({ session, scope: () => scope, dir });
		expect(await reopened.work(scope, "personal")).toMatchObject([{ id: first.work!.id, status: "completed" }]);
	} finally {
		await cleanup();
	}
});
