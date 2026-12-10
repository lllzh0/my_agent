import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEmptySession, listSessionsReadOnly } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadSessionMessagesReadOnly } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { loadArchivedSessionIds, loadPinnedSessionIds } from "@oh-my-pi/pi-coding-agent/session/session-pins";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	MAX_TASK_FRAGMENT_SNIPPET,
	type ProjectFragmentWire,
	type SessionKey,
	type SessionSummary,
	type TranscriptMatch,
	type TranscriptPage,
} from "@z9t/workflow-ui-protocol";
import { sessionStateDirectory } from "../runtime/session-state";
import { productAgentDir } from "../config/paths";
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

export function workspaceSessionRoot(home: string, cwd: string, presetId: string, sessionDir?: string): SessionRoot {
	return {
		sessionDir:
			sessionDir ??
			(presetId === "legacy" ? path.join(home, "sessions") : path.join(home, "presets", presetId, "sessions")),
		blobRoots: [],
		scope: { home, cwd, presetId },
	};
}

export function workspaceSessionAgentDir(home: string, presetId: string): string {
	return presetId === "legacy" ? productAgentDir(home) : path.join(home, "omp", "presets", presetId, "agent");
}

export interface TranscriptRequest {
	root: SessionRoot;
	key: SessionKey;
	cursor?: string;
	limit?: number;
	match?: TranscriptMatch;
	sourceId?: string;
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
): Promise<{ summary: SessionSummary; file: string; empty: boolean }[]> {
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
				return { file, summary: summaries[index]!, empty: info.messageCount === 0 && isEmptySession(info) };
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
	retained?: ReadonlySet<string>,
): Promise<SessionSummary[]> {
	const files = await listSessionFiles(root, presetId, activeSessionId);
	const agentDir = root.scope && workspaceSessionAgentDir(root.scope.home, presetId);
	const [pinned, archived] =
		agentDir && files.length
			? await Promise.all([loadPinnedSessionIds(agentDir), loadArchivedSessionIds(agentDir)])
			: [];
	const visible: SessionSummary[] = [];
	for (const { summary, empty } of files) {
		const id = summary.key.sessionId;
		const isPinned = pinned?.has(id);
		const isArchived = archived?.has(id);
		if (empty && !isPinned && !isArchived && !retained?.has(id)) continue;
		visible.push({ ...summary, ...(isPinned && { pinned: true }), ...(isArchived && { archived: true }) });
	}
	return visible;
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

async function readHistoryEntries(file: string, full: boolean) {
	const sources = new Map<number, string>();
	const messages = await loadSessionMessagesReadOnly(file, {
		hydrateImages: false,
		collapseCompactedHistory: !full,
		onTranscriptSource: (index, id) => sources.set(index, id),
	});
	return transcriptEntriesFromMessages(messages, full, sources);
}

export async function readSearchEntries(file: string, revision: string) {
	const entries = await readHistoryEntries(file, true);
	if ((await sessionFileRevision(file)) !== revision) throw new Error("会话已变化，请重新读取历史");
	return entries;
}

export async function readTaskFragment(
	root: SessionRoot,
	session: SessionKey,
	sourceId: string,
): Promise<ProjectFragmentWire> {
	const file = await resolveSessionFile(root, session.sessionId);
	const entries = await readSearchEntries(file, await sessionFileRevision(file));
	const parts = entries.filter(entry => entry.sourceId === sourceId);
	const original = parts[0];
	if (original?.role !== "user" && original?.role !== "assistant") throw new Error("找不到片段原文");
	return {
		session,
		sourceId,
		role: original.role,
		at: original.at,
		snippet: parts
			.map(entry => entry.text)
			.join(" ")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, MAX_TASK_FRAGMENT_SNIPPET),
	};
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
	const full = !!request.sourceId || !!match?.entryId || parsed?.mode.startsWith("full-") === true;
	const entries = full ? await readSearchEntries(file, revision) : await readHistoryEntries(file, false);
	const limit = pageLimit(request.limit);
	const found = request.sourceId
		? entries.findIndex(entry => entry.sourceId === request.sourceId)
		: match
			? entries.findIndex(entry => entry.id === match.entryId)
			: -1;
	if (request.sourceId && found < 0) throw new Error("找不到片段原文，消息可能已删除或不在当前分支");
	const hit =
		match && found >= 0 ? new RegExp(RegExp.escape(match.query.trim()), "iu").exec(entries[found]!.text) : null;
	if (match?.entryId && !hit) throw new Error("命中消息已变化，请重新搜索");

	const forward = parsed?.mode.endsWith("newer");
	let end = parsed && !forward ? Math.min(parsed.index, entries.length) : entries.length;
	const start =
		found >= 0
			? Math.max(0, found - Math.floor(limit / 2))
			: forward && parsed
				? Math.min(parsed.index, entries.length)
				: Math.max(0, end - limit);
	if (found >= 0 || forward) end = Math.min(start + limit, entries.length);
	const focusStart = hit && entries[found]!.text.length > MAX_ENTRY_CHARS ? Math.max(0, hit.index - 500) : 0;
	const prefix = full ? "full-" : "";
	return {
		v: 1,
		session: request.key,
		cursor: start > 0 ? `${revision}|${start}|${prefix}older` : null,
		...(end < entries.length ? { newerCursor: `${revision}|${end}|${prefix}newer` } : {}),
		...(found >= 0
			? {
					focus: {
						entryId: entries[found]!.id,
						sourceId: request.sourceId,
						start: hit ? hit.index - focusStart : 0,
						end: hit ? hit.index - focusStart + hit[0].length : 0,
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
