import * as fs from "node:fs/promises";
import * as path from "node:path";
import { listSessionsReadOnly } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadSessionMessagesReadOnly } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SessionKey, SessionSummary, TranscriptPage } from "@my-agent/workflow-ui-protocol";
import { sessionSummaries, transcriptEntriesFromMessages } from "./projection";

export const DEFAULT_PAGE_SIZE = 40;
export const MAX_PAGE_SIZE = 200;

/**
 * Roots resolved by the launching preset. History reads stay read-only: they
 * never open a session writer, never take the exclusive lock and never activate
 * the preset. `blobRoots` is preserved for the preset-scoped image slice; the
 * current loader resolves blobs through the process blob directory.
 */
export interface SessionRoot {
	sessionDir: string;
	blobRoots: string[];
}

export interface TranscriptRequest {
	root: SessionRoot;
	key: SessionKey;
	cursor?: string;
	limit?: number;
}

interface ParsedCursor {
	revision: string;
	before: number;
}

function parseCursor(cursor: string | undefined): ParsedCursor | undefined {
	if (!cursor) return undefined;
	const separator = cursor.lastIndexOf("|");
	if (separator <= 0) throw new Error("历史游标格式无效");
	const revision = cursor.slice(0, separator);
	const before = Number(cursor.slice(separator + 1));
	if (!Number.isSafeInteger(before) || before < 0) throw new Error("历史游标格式无效");
	return { revision, before };
}

function pageLimit(limit: number | undefined): number {
	if (limit === undefined) return DEFAULT_PAGE_SIZE;
	if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("分页大小必须是正整数");
	return Math.min(limit, MAX_PAGE_SIZE);
}

function insideDir(root: string, target: string): boolean {
	const normalizedRoot = process.platform === "win32" ? root.toLowerCase() : root;
	const normalizedTarget = process.platform === "win32" ? target.toLowerCase() : target;
	return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(normalizedRoot + path.sep);
}

/** Read-only session list for one preset's session directory. */
export async function listSessions(
	root: SessionRoot,
	presetId: string,
	activeSessionId?: string,
): Promise<SessionSummary[]> {
	const sessionDir = await fs.realpath(root.sessionDir);
	const infos = await listSessionsReadOnly(sessionDir, new FileSessionStorage());
	return sessionSummaries(
		infos.filter(info => insideDir(sessionDir, info.path)),
		presetId,
		activeSessionId,
	);
}

/** Resolves one session file inside the preset root; activation never trusts a browser path. */
export async function resolveSessionFile(root: SessionRoot, sessionId: string): Promise<string> {
	const sessionDir = await fs.realpath(root.sessionDir);
	const infos = await listSessionsReadOnly(sessionDir, new FileSessionStorage());
	const info = infos.find(candidate => candidate.id === sessionId);
	if (!info) throw new Error("会话不存在或不属于当前预设");
	const file = await fs.realpath(info.path);
	if (!insideDir(sessionDir, file)) throw new Error("只能读取当前预设的会话");
	return file;
}

/**
 * Reads one page of a session transcript along the persisted leaf path.
 * The cursor binds to the file size and mtime: once the file changes any older
 * cursor is rejected so the browser cannot stitch two revisions together.
 */
export async function readTranscriptPage(request: TranscriptRequest): Promise<TranscriptPage> {
	const file = await resolveSessionFile(request.root, request.key.sessionId);
	const stat = await fs.stat(file);
	const revision = `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
	const parsed = parseCursor(request.cursor);
	if (parsed && parsed.revision !== revision) throw new Error("会话已变化，请重新读取最新历史");
	const messages = await loadSessionMessagesReadOnly(file);
	const entries = transcriptEntriesFromMessages(messages);
	const limit = pageLimit(request.limit);
	const end = parsed ? Math.min(parsed.before, entries.length) : entries.length;
	const start = Math.max(0, end - limit);
	return {
		v: 1,
		session: request.key,
		cursor: start > 0 ? `${revision}|${start}` : null,
		entries: entries.slice(start, end),
	};
}
