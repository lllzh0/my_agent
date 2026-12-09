import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, isEnoent, logger } from "@oh-my-pi/pi-utils";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { replaceFileAtomically } from "../utils/atomic-file";
import type { SessionInfo } from "./session-listing";

const PINS_FILENAME = "session-pins.json";
const ARCHIVES_FILENAME = "session-archives.json";

/**
 * Read the global set of pinned session ids (`~/.omp/session-pins.json`). Pins
 * are keyed by session id, not file path, so they survive `/move` renames.
 * A missing file yields an empty set; a corrupt one degrades to empty with a
 * warning rather than breaking the resume picker.
 */
export async function loadPinnedSessionIds(agentDir: string = getAgentDir()): Promise<Set<string>> {
	return readSessionIds(path.join(agentDir, PINS_FILENAME)).catch(error => {
		logger.warn("Failed to read session pins", { error });
		return new Set<string>();
	});
}

export function loadArchivedSessionIds(agentDir: string): Promise<Set<string>> {
	return readSessionIds(path.join(agentDir, ARCHIVES_FILENAME)).catch(error => {
		logger.warn("Failed to read session archives", { error });
		return new Set<string>();
	});
}

async function readSessionIds(file: string): Promise<Set<string>> {
	try {
		const ids: unknown = JSON.parse(await Bun.file(file).text());
		if (!Array.isArray(ids) || !ids.every(id => typeof id === "string"))
			throw new Error(`会话标记文件格式无效：${path.basename(file)}`);
		return new Set(ids);
	} catch (error) {
		if (isEnoent(error)) return new Set();
		throw error;
	}
}

/**
 * Toggle one session's pin and persist the set; returns the new pinned state.
 *
 * The read-modify-write runs under the shared cross-process file lock and
 * commits via write-temp-then-atomic-replace, mirroring the MCP config
 * writer: two omp instances toggling pins concurrently can no longer lose
 * each other's update (load-load-write-write), and a crash mid-write leaves
 * the previous pins file intact instead of a truncated one that degrades to
 * an empty set. The replace preserves the destination across Windows
 * EPERM/EEXIST rename failures (`replaceFileAtomically`).
 */
export function toggleSessionPin(sessionId: string, agentDir: string = getAgentDir()): Promise<boolean> {
	return updateSessionIds(path.join(agentDir, PINS_FILENAME), sessionId, pinned => !pinned);
}

export function setSessionPinned(sessionId: string, pinned: boolean, agentDir: string): Promise<boolean> {
	return updateSessionIds(path.join(agentDir, PINS_FILENAME), sessionId, () => pinned);
}

export function setSessionArchived(sessionId: string, archived: boolean, agentDir: string): Promise<boolean> {
	return updateSessionIds(path.join(agentDir, ARCHIVES_FILENAME), sessionId, () => archived);
}

async function updateSessionIds(
	filePath: string,
	sessionId: string,
	update: (current: boolean) => boolean,
): Promise<boolean> {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	return withFileLock(filePath, async () => {
		const ids = await readSessionIds(filePath);
		const current = ids.has(sessionId);
		const next = update(current);
		if (next === current) return next;
		if (next) ids.add(sessionId);
		else ids.delete(sessionId);
		const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
		try {
			await Bun.write(tmpPath, JSON.stringify([...ids], null, "\t"), { mode: 0o600 });
			await replaceFileAtomically(tmpPath, filePath);
		} catch (error) {
			await fs.rm(tmpPath, { force: true }).catch(() => {});
			throw error;
		}
		return next;
	});
}

/**
 * Stable partition putting pinned sessions on top: within each group the
 * caller's order (recency) is preserved. Unknown ids are a no-op so stale
 * pins for deleted sessions never disturb the listing.
 */
export function sortPinnedFirst(sessions: SessionInfo[], pinnedIds: ReadonlySet<string>): SessionInfo[] {
	if (pinnedIds.size === 0) return sessions;
	const top: SessionInfo[] = [];
	const rest: SessionInfo[] = [];
	for (const session of sessions) (pinnedIds.has(session.id) ? top : rest).push(session);
	return top.length > 0 ? [...top, ...rest] : sessions;
}
