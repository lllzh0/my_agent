import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { expect, test } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { Message } from "@oh-my-pi/pi-ai";
import { listSessions, readTaskFragment, readTranscriptPage } from "../src/gui/history";
import { SessionSearch } from "../src/gui/search";

interface SeededSession {
	rootDir: string;
	sessionDir: string;
	sessionId: string;
	file: string;
}

function userMessage(text: string, timestamp: number): Message {
	return { role: "user", content: text, timestamp };
}

function assistantMessage(text: string, timestamp: number): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "deepseek-v4.1-flash",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp,
	};
}

async function seedSession(messages: () => Message[]): Promise<SeededSession> {
	const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "gui-history-"));
	const cwd = path.join(rootDir, "workspace");
	const sessionDir = path.join(rootDir, "sessions");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(sessionDir, { recursive: true });
	const manager = SessionManager.create(cwd, sessionDir);
	for (const message of messages()) manager.appendMessage(message);
	await manager.ensureOnDisk();
	const file = manager.getSessionFile();
	const sessionId = manager.getSessionId();
	if (!file) throw new Error("fixture session file was not created");
	await manager.close();
	return { rootDir, sessionDir, sessionId, file };
}

async function cleanup(seeded: SeededSession | undefined): Promise<void> {
	if (!seeded) return;
	await fs.rm(seeded.rootDir, { recursive: true, force: true });
}

test("read-only history lists seeded sessions and marks the active one", async () => {
	const seeded = await seedSession(() => [userMessage("你好", 1), assistantMessage("你好，有什么可以帮你？", 2)]);
	try {
		const sessions = await listSessions(
			{ sessionDir: seeded.sessionDir, blobRoots: [] },
			"default",
			seeded.sessionId,
		);
		expect(sessions).toHaveLength(1);
		expect(sessions[0]?.key).toEqual({ presetId: "default", sessionId: seeded.sessionId });
		expect(sessions[0]?.active).toBe(true);
	} finally {
		await cleanup(seeded);
	}
});

test("a transcript page follows the persisted leaf and matches the pure projection", async () => {
	const seeded = await seedSession(() => [userMessage("第一个问题", 10), assistantMessage("第一个回答", 20)]);
	try {
		const page = await readTranscriptPage({
			root: { sessionDir: seeded.sessionDir, blobRoots: [] },
			key: { presetId: "default", sessionId: seeded.sessionId },
		});
		expect(page.v).toBe(1);
		expect(page.cursor).toBeNull();
		expect(page.entries.map(entry => [entry.role, entry.text])).toEqual([
			["user", "第一个问题"],
			["assistant", "第一个回答"],
		]);
	} finally {
		await cleanup(seeded);
	}
});

test("older pages are requested with an opaque cursor and reject a changed file", async () => {
	const seeded = await seedSession(() => [
		userMessage("问题一", 1),
		assistantMessage("回答一", 2),
		userMessage("问题二", 3),
		assistantMessage("回答二", 4),
		userMessage("问题三", 5),
	]);
	const root = { sessionDir: seeded.sessionDir, blobRoots: [] };
	const key = { presetId: "default", sessionId: seeded.sessionId };
	try {
		const newest = await readTranscriptPage({ root, key, limit: 2 });
		expect(newest.entries.map(entry => entry.text)).toEqual(["回答二", "问题三"]);
		expect(newest.cursor).not.toBeNull();
		const older = await readTranscriptPage({ root, key, limit: 2, cursor: newest.cursor ?? undefined });
		expect(older.entries.map(entry => entry.text)).toEqual(["回答一", "问题二"]);

		// A changed revision must invalidate the old cursor instead of stitching pages.
		await fs.appendFile(seeded.file, " ");
		await expect(readTranscriptPage({ root, key, limit: 2, cursor: newest.cursor ?? undefined })).rejects.toThrow(
			"会话已变化",
		);
	} finally {
		await cleanup(seeded);
	}
});

test("unknown sessions are rejected before any read", async () => {
	const seeded = await seedSession(() => [userMessage("你好", 1)]);
	try {
		await expect(
			readTranscriptPage({
				root: { sessionDir: seeded.sessionDir, blobRoots: [] },
				key: { presetId: "default", sessionId: "missing-session" },
			}),
		).rejects.toThrow("会话不存在");
	} finally {
		await cleanup(seeded);
	}
});

test("history search does not match the generated title of a session that was never used", async () => {
	const seeded = await seedSession(() => []);
	try {
		const root = { sessionDir: seeded.sessionDir, blobRoots: [] };
		const search = new SessionSearch();
		expect((await search.search([{ root, presetId: "default" }], "no messages")).hits).toEqual([]);
	} finally {
		await cleanup(seeded);
	}
});

test("literal body search opens the saved hit without clipping a match near the end of a long message", async () => {
	const seeded = await seedSession(() => [
		userMessage("标题中没有关键词", 1),
		assistantMessage(`${"前文".repeat(4_500)} [needle.*] 结尾`, 2),
	]);
	try {
		const root = { sessionDir: seeded.sessionDir, blobRoots: [] };
		const query = "[NEEDLE.*]";
		const results = await new SessionSearch().search([{ root, presetId: "default" }], query);
		expect(results.hits).toHaveLength(1);
		const hit = results.hits[0]!;
		expect(hit.snippet.slice(hit.matchStart, hit.matchEnd)).toBe("[needle.*]");
		const page = await readTranscriptPage({
			root,
			key: hit.session,
			match: { entryId: hit.entryId!, revision: hit.revision, query },
		});
		expect(page.entries.find(entry => entry.id === hit.entryId)?.text).toContain("[needle.*]");
		await fs.appendFile(seeded.file, "\n");
		await expect(
			readTranscriptPage({
				root,
				key: hit.session,
				match: { entryId: hit.entryId!, revision: hit.revision, query },
			}),
		).rejects.toThrow("重新搜索");
	} finally {
		await cleanup(seeded);
	}
});

test("search across presets requires both workspace and manifest ownership", async () => {
	const seeded = await seedSession(() => [userMessage("共享标题", 1), assistantMessage("私有正文", 2)]);
	try {
		const cwd = await fs.realpath(path.join(seeded.rootDir, "workspace"));
		const scope = { home: seeded.rootDir, cwd, presetId: "chat" };
		const root = { sessionDir: seeded.sessionDir, blobRoots: [], scope };
		const sessionState = path.join(seeded.rootDir, "state", seeded.sessionId);
		await fs.mkdir(sessionState, { recursive: true });
		const manifest = path.join(sessionState, "manifest.json");
		const search = new SessionSearch();
		const searchBody = () => search.search([{ root, presetId: "chat" }], "私有正文");
		await fs.writeFile(manifest, JSON.stringify({ cwd, sessionId: seeded.sessionId, preset: { id: "bare" } }));
		expect((await searchBody()).hits).toEqual([]);
		await fs.writeFile(manifest, JSON.stringify({ cwd, sessionId: seeded.sessionId, preset: { id: "chat" } }));
		const result = await searchBody();
		expect(result.hits[0]?.session).toEqual({ presetId: "chat", sessionId: seeded.sessionId });
		await fs.writeFile(
			manifest,
			JSON.stringify({ cwd: seeded.rootDir, sessionId: seeded.sessionId, preset: { id: "chat" } }),
		);
		expect((await searchBody()).hits).toEqual([]);
	} finally {
		await cleanup(seeded);
	}
});

test("scoped search finds saved body matches only in the selected session", async () => {
	const first = await seedSession(() => [userMessage("交叉命中 第一份", 1)]);
	const other = await seedSession(() => [userMessage("交叉命中 另一份", 2)]);
	try {
		await fs.copyFile(other.file, path.join(first.sessionDir, path.basename(other.file)));
		const root = { sessionDir: first.sessionDir, blobRoots: [] };
		const search = new SessionSearch();
		const roots = [{ root, presetId: "default" }];
		const key = { presetId: "default", sessionId: first.sessionId };
		expect((await search.search(roots, "交叉命中")).hits).toHaveLength(2);
		const result = await search.search(roots, "交叉命中", undefined, key);
		expect(result.hits).toHaveLength(1);
		expect(result.hits[0]).toMatchObject({ session: key, snippet: "交叉命中 第一份" });
		expect((await search.search(roots, "另一份", undefined, key)).hits).toEqual([]);
	} finally {
		await Promise.all([cleanup(first), cleanup(other)]);
	}
});

test("task fragments distinguish timestamps and survive transcript appends and compaction", async () => {
	const seeded = await seedSession(() => [
		userMessage("需求", 100),
		assistantMessage("无关消息", 101),
		userMessage("验收依据", 100),
	]);
	try {
		const key = { presetId: "default", sessionId: seeded.sessionId };
		const root = { sessionDir: seeded.sessionDir, blobRoots: [] };
		const page = await readTranscriptPage({ root, key });
		const sourceId = page.entries[0]?.sourceId;
		expect(sourceId).toBeTruthy();
		expect(page.entries[2]?.sourceId).not.toBe(sourceId);
		const manager = await SessionManager.open(seeded.file);
		try {
			const retained = manager.appendMessage(assistantMessage("后来追加的回复", 102));
			manager.appendCompaction("更早的对话摘要", undefined, retained, 200);
			await manager.ensureOnDisk();
		} finally {
			await manager.close();
		}
		const latest = await readTranscriptPage({ root, key });
		expect(latest.entries.some(entry => entry.sourceId === sourceId)).toBe(false);
		const original = await readTranscriptPage({ root, key, sourceId, limit: 1 });
		expect(original.entries.map(entry => entry.text)).toEqual(["需求"]);
		expect(original.focus?.entryId).toBe(original.entries[0]?.id);
		await expect(readTranscriptPage({ root, key, sourceId: "missing" })).rejects.toThrow("找不到片段原文");
	} finally {
		await cleanup(seeded);
	}
});

test("legacy read-only history does not offer temporary IDs as permanent fragment links", async () => {
	const seeded = await seedSession(() => [userMessage("早期会话", 1)]);
	try {
		const timestamp = new Date().toISOString();
		const header = {
			type: "session",
			version: 1,
			id: seeded.sessionId,
			cwd: path.join(seeded.rootDir, "workspace"),
			timestamp,
		};
		const message = { type: "message", timestamp, message: userMessage("早期会话", 1) };
		await fs.writeFile(seeded.file, [header, message].map(entry => JSON.stringify(entry)).join("\n") + "\n");
		const page = await readTranscriptPage({
			root: { sessionDir: seeded.sessionDir, blobRoots: [] },
			key: { presetId: "default", sessionId: seeded.sessionId },
		});
		expect(page.entries[0]?.text).toBe("早期会话");
		expect(page.entries[0]?.sourceId).toBeUndefined();
	} finally {
		await cleanup(seeded);
	}
});

test("a fragment captures every text block in the saved assistant message", async () => {
	const base = assistantMessage("第一段", 2);
	if (base.role !== "assistant") throw new Error("assistant fixture required");
	base.content.push({ type: "text", text: "第二段" });
	const seeded = await seedSession(() => [userMessage("请回答", 1), base]);
	try {
		const key = { presetId: "default", sessionId: seeded.sessionId };
		const root = { sessionDir: seeded.sessionDir, blobRoots: [] };
		const page = await readTranscriptPage({ root, key });
		const sourceId = page.entries[1]?.sourceId;
		expect(page.entries[2]?.sourceId).toBe(sourceId);
		expect(await readTaskFragment(root, key, sourceId!)).toMatchObject({ snippet: "第一段 第二段" });
		const original = await readTranscriptPage({ root, key, sourceId });
		expect(original.focus?.sourceId).toBe(sourceId);
		expect(original.entries.filter(entry => entry.sourceId === sourceId).map(entry => entry.text)).toEqual([
			"第一段",
			"第二段",
		]);
	} finally {
		await cleanup(seeded);
	}
});
