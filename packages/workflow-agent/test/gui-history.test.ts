import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { expect, test } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { Message } from "@oh-my-pi/pi-ai";
import { listSessions, readTranscriptPage } from "../src/gui/history";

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
