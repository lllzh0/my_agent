import { mkdir } from "node:fs/promises";
import * as path from "node:path";
import { withFileLock } from "@oh-my-pi/pi-utils";
import { canonicalPath } from "../policy/policy";
import { digest } from "../storage";
import { ProjectCorruptFileError, readJsonDocument, writeJsonDocument } from "./files";
import {
	ProjectStorageError,
	UI_STATE_SCHEMA_VERSION,
	type DraftEntry,
	type DraftKey,
	type UiStateUpdate,
	type WorkspaceUiState,
} from "./types";

export const UI_STATE_FILE = "ui.json";
export const MAX_DRAFT_CHARS = 100_000;

export function emptyUiState(): WorkspaceUiState {
	return { schemaVersion: UI_STATE_SCHEMA_VERSION, revision: 0, view: {}, drafts: [], updatedAt: 0 };
}

export function sameDraftKey(left: DraftKey, right: DraftKey): boolean {
	return left.presetId === right.presetId && left.sessionId === right.sessionId && left.channelId === right.channelId;
}

export function draftOf(state: WorkspaceUiState, key: DraftKey): DraftEntry | undefined {
	return state.drafts.find(entry => sameDraftKey(entry.key, key));
}

/**
 * Applies one patch to the workspace UI state. Drafts are keyed by
 * preset/session/channel, so saving a draft for a session that was never
 * activated in this process is a normal operation and cannot leak into
 * another preset or channel.
 */
export function applyUiUpdate(state: WorkspaceUiState, update: UiStateUpdate, now = Date.now()): WorkspaceUiState {
	const next: WorkspaceUiState = structuredClone(state);
	if (update.view !== undefined) {
		next.view = {
			...next.view,
			...update.view,
			...(update.view.scrollAnchors
				? { scrollAnchors: { ...next.view.scrollAnchors, ...update.view.scrollAnchors } }
				: {}),
		};
	}
	for (const change of update.drafts ?? []) {
		const key: DraftKey = {
			presetId: change.key.presetId?.trim() ?? "",
			sessionId: change.key.sessionId?.trim() ?? "",
			channelId: change.key.channelId?.trim() ?? "",
		};
		if (!key.presetId || !key.sessionId || !key.channelId)
			throw new ProjectStorageError("invalid", "草稿 key 必须包含预设、会话和 channel");
		next.drafts = next.drafts.filter(entry => !sameDraftKey(entry.key, key));
		if (change.text !== null) {
			if (change.text.length > MAX_DRAFT_CHARS) throw new ProjectStorageError("invalid", "草稿过长");
			next.drafts.push({ key, text: change.text, updatedAt: now });
		}
	}
	next.revision = state.revision + 1;
	next.updatedAt = now;
	return next;
}

function parseUiState(value: unknown): WorkspaceUiState {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new ProjectStorageError("invalid", "界面状态文件结构无效");
	const record = value as Partial<WorkspaceUiState>;
	if (record.schemaVersion !== UI_STATE_SCHEMA_VERSION)
		throw new ProjectStorageError("invalid", "界面状态 schemaVersion 不受支持");
	if (typeof record.revision !== "number" || !Array.isArray(record.drafts))
		throw new ProjectStorageError("invalid", "界面状态缺少 revision 或 drafts");
	return { ...emptyUiState(), ...record, view: record.view ?? {} } as WorkspaceUiState;
}

export class UiStateStore {
	readonly #file: string;
	readonly #dir: string;

	private constructor(dir: string) {
		this.#dir = dir;
		this.#file = path.join(dir, UI_STATE_FILE);
	}

	/** Same project directory as `ProjectStore`, so project and UI state travel together. */
	static async open(home: string, workspace: string): Promise<UiStateStore> {
		const canonical = await canonicalPath(path.resolve(workspace)).catch(() => path.resolve(workspace));
		return new UiStateStore(path.join(home, "projects", digest(canonical)));
	}

	get dir(): string {
		return this.#dir;
	}

	async #readFile(): Promise<WorkspaceUiState> {
		try {
			const read = await readJsonDocument(this.#file);
			if (read.missing) return emptyUiState();
			return parseUiState(read.value);
		} catch (error) {
			if (error instanceof ProjectCorruptFileError)
				throw new ProjectStorageError("corrupt", error.message, { preservedPath: error.preservedPath });
			throw error;
		}
	}

	async read(): Promise<WorkspaceUiState> {
		return this.#readFile();
	}

	async save(update: UiStateUpdate, expectedRevision: number): Promise<WorkspaceUiState> {
		await mkdir(this.#dir, { recursive: true });
		return withFileLock(this.#file, async () => {
			const current = await this.#readFile();
			if (current.revision !== expectedRevision)
				throw new ProjectStorageError("conflict", "界面状态已被其他窗口修改", { current });
			const next = applyUiUpdate(current, update);
			await writeJsonDocument(this.#file, next);
			return next;
		});
	}
}
