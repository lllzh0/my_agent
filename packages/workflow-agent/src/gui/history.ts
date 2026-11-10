import * as fs from "node:fs/promises";
import * as path from "node:path";
import { listSessionsReadOnly } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadSessionMessagesReadOnly } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SessionKey, SessionSummary, TranscriptMatch, TranscriptPage } from "@my-agent/workflow-ui-protocol";
import { sessionStateDirectory } from "../runtime/session-state";
import { digest, readJson, record } from "../storage";
import { MAX_ENTRY_CHARS, sessionSummaries, transcriptEntriesFromMessages } from "./projection";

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
	scope?: { home: string; cwd: string; presetId: string };
}

export interface TranscriptRequest {
	root: SessionRoot;
	key: SessionKey;
	cursor?: string;
	limit?: number;
	match?: TranscriptMatch;
}

interface ParsedCursor {
	revision: string;
	index: number;
	mode: "older" | "newer" | "full-older" | "full-newer";
}

function parseCursor(cursor: string | undefined): ParsedCursor | undefined {
	if (!cursor) return undefined;
	const [revision, raw, mode = "older", extra] = cursor.split("|");
	const index = Number(raw);
	if (
		!revision ||
		!raw ||
		!Number.isSafeInteger(index) ||
		index < 0 ||
		extra !== undefined ||
		(mode !== "older" && mode !== "newer" && mode !== "full-older" && mode !== "full-newer")
	)
		throw new Error("历史游标格式无效");
	return { revision, index, mode };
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

/** Discover files once per root and keep both list and read inside the product workspace. */
export async function listSessionFiles(
	root: SessionRoot,
	presetId: string,
	activeSessionId?: string,
): Promise<{ summary: SessionSummary; file: string }[]> {
	let directory: string;
	try {
		directory = await fs.realpath(root.sessionDir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const scope = root.scope;
	if (scope && (scope.presetId !== presetId || !insideDir(await fs.realpath(scope.home), directory)))
		throw new Error("会话目录超出应用范围");
	const infos = await listSessionsReadOnly(directory, new FileSessionStorage());
	const summaries = sessionSummaries(infos, presetId, activeSessionId);
	const results = await Promise.all(
		infos.map(async (info, index) => {
			try {
				const file = await fs.realpath(info.path);
				if (!insideDir(directory, file)) return;
				if (scope && (await fs.realpath(info.cwd)) !== scope.cwd) return;
				if (scope && info.id !== activeSessionId) {
					const manifest = record(
						await readJson(path.join(sessionStateDirectory(scope.home, info.id), "manifest.json")),
						"会话记录",
					);
					const preset = manifest.preset === undefined ? "legacy" : record(manifest.preset, "预设").id;
					if (manifest.sessionId !== info.id || manifest.cwd !== scope.cwd || preset !== presetId) return;
				}
				return { file, summary: summaries[index]! };
			} catch {
				return;
			}
		}),
	);
	return results.filter(item => item !== undefined);
}

export async function listSessions(
	root: SessionRoot,
	presetId: string,
	activeSessionId?: string,
): Promise<SessionSummary[]> {
	return (await listSessionFiles(root, presetId, activeSessionId)).map(item => item.summary);
}

/** Activation never trusts a browser path. */
export async function resolveSessionFile(root: SessionRoot, sessionId: string): Promise<string> {
	const found = (await listSessionFiles(root, root.scope?.presetId ?? "legacy")).find(
		item => item.summary.key.sessionId === sessionId,
	);
	if (!found) throw new Error("会话不存在或不属于当前预设");
	return found.file;
}

export async function sessionFileRevision(file: string): Promise<string> {
	const stat = await fs.stat(file);
	return digest(`${file}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`);
}

export async function readSearchEntries(file: string, revision: string) {
	const messages = await loadSessionMessagesReadOnly(file, { hydrateImages: false, collapseCompactedHistory: false });
	if ((await sessionFileRevision(file)) !== revision) throw new Error("会话已变化，请重新搜索");
	return transcriptEntriesFromMessages(messages, true);
}

/**
 * Reads one page of a session transcript along the persisted leaf path.
 * The cursor binds to the file size and mtime: once the file changes any older
 * cursor is rejected so the browser cannot stitch two revisions together.
 */
export async function readTranscriptPage(request: TranscriptRequest): Promise<TranscriptPage> {
	const file = await resolveSessionFile(request.root, request.key.sessionId);
	const revision = await sessionFileRevision(file);
	const parsed = parseCursor(request.cursor);
	if (parsed && parsed.revision !== revision) throw new Error("会话已变化，请重新读取最新历史");
	const match = request.match;
	if (match && match.revision !== revision) throw new Error("会话已变化，请重新搜索");
	const full = !!match?.entryId || parsed?.mode.startsWith("full-") === true;
	const entries = full
		? await readSearchEntries(file, revision)
		: transcriptEntriesFromMessages(await loadSessionMessagesReadOnly(file, { hydrateImages: false }));
	const limit = pageLimit(request.limit);
	const found = match ? entries.findIndex(entry => entry.id === match.entryId) : -1;
	const hit =
		match && found >= 0 ? new RegExp(RegExp.escape(match.query.trim()), "iu").exec(entries[found]!.text) : null;
	if (match?.entryId && !hit) throw new Error("命中消息已变化，请重新搜索");

	const forward = parsed?.mode.endsWith("newer");
	let end = parsed && !forward ? Math.min(parsed.index, entries.length) : entries.length;
	const start = hit
		? Math.max(0, found - Math.floor(limit / 2))
		: forward && parsed
			? Math.min(parsed.index, entries.length)
			: Math.max(0, end - limit);
	if (hit || forward) end = Math.min(start + limit, entries.length);
	const focusStart = hit && entries[found]!.text.length > MAX_ENTRY_CHARS ? Math.max(0, hit.index - 500) : 0;
	const prefix = full ? "full-" : "";
	return {
		v: 1,
		session: request.key,
		cursor: start > 0 ? `${revision}|${start}|${prefix}older` : null,
		...(end < entries.length ? { newerCursor: `${revision}|${end}|${prefix}newer` } : {}),
		...(hit
			? {
					focus: {
						entryId: entries[found]!.id,
						start: hit.index - focusStart,
						end: hit.index - focusStart + hit[0].length,
					},
				}
			: {}),
		entries: entries.slice(start, end).map((entry, index) => {
			if (!full || entry.text.length <= MAX_ENTRY_CHARS) return entry;
			const offset = start + index === found ? focusStart : 0;
			return { ...entry, text: entry.text.slice(offset, offset + MAX_ENTRY_CHARS), truncated: true };
		}),
	};
}
