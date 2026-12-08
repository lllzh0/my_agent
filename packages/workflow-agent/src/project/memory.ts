import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	MAX_PROJECT_MEMORY_CHARS,
	PROJECT_MEMORY_MODES,
	type ProjectMemoryCommand,
	type ProjectMemoryEntry,
	type ProjectMemorySnapshot,
	type ProjectMemorySource,
} from "@z9t/workflow-ui-protocol";
import { gitInfo } from "@oh-my-pi/pi-natives/vcs";
import { withFileLock } from "@oh-my-pi/pi-utils";
import { digest, record, redact } from "../storage";
import { workspaceStorageKey } from "../workspace-moves";
import { readJsonDocument, writeJsonDocument } from "./files";
import { ProjectStorageError } from "./types";

const MAX_SAVED_ENTRIES = 120;
const MAX_PENDING_ENTRIES = 40;

const EMPTY_MEMORY = {
	mode: "review",
	revision: 0,
	entries: [],
	pending: [],
} satisfies ProjectMemorySnapshot;

function checkedText(text: string): string {
	const trimmed = text.trim();
	if (!trimmed || trimmed.length > MAX_PROJECT_MEMORY_CHARS)
		throw new Error(`项目记忆需要 1–${MAX_PROJECT_MEMORY_CHARS} 个字符`);
	return redact(trimmed) as string;
}

function parseEntries(value: unknown): ProjectMemoryEntry[] {
	if (!Array.isArray(value)) throw new Error("项目记忆列表格式不正确");
	return value.map(input => {
		const entry = record(input, "项目记忆条目");
		if (typeof entry.id !== "string" || typeof entry.text !== "string" || typeof entry.createdAt !== "number")
			throw new Error("项目记忆条目格式不正确");
		let source: ProjectMemorySource | undefined;
		if (entry.source !== undefined) {
			const origin = record(entry.source, "项目记忆来源");
			if (typeof origin.sessionId !== "string" || typeof origin.presetId !== "string")
				throw new Error("项目记忆来源格式不正确");
			source = { sessionId: origin.sessionId, presetId: origin.presetId };
		}
		return { id: entry.id, text: entry.text, createdAt: entry.createdAt, source };
	});
}

function parseMemory(input: unknown): ProjectMemorySnapshot {
	const data = record(input, "项目记忆");
	const mode = PROJECT_MEMORY_MODES.find(value => value === data.mode);
	if (!mode || typeof data.revision !== "number" || !Number.isSafeInteger(data.revision) || data.revision < 0)
		throw new Error("项目记忆设置格式不正确");
	return { mode, revision: data.revision, entries: parseEntries(data.entries), pending: parseEntries(data.pending) };
}

async function trustedGitDirectory(cwd: string): Promise<string | undefined> {
	try {
		const git = gitInfo(cwd);
		if (!git) return undefined;
		const entry = path.join(await fs.realpath(git.repoRoot), ".git");
		const entryType = await fs.lstat(entry);
		const commonDir = await fs.realpath(git.commonDir);
		const gitDir = await fs.realpath(git.gitDir);
		if (entryType.isDirectory() && !path.relative(entry, commonDir) && !path.relative(gitDir, commonDir))
			return commonDir;
		if (!entryType.isFile() || path.relative(path.join(commonDir, "worktrees"), path.dirname(gitDir)))
			return undefined;
		// A .git pointer can claim to belong to any repository. Git also records
		// the checkout path in its worktree registration, which must agree.
		const linkedEntry = (await fs.readFile(path.join(gitDir, "gitdir"), "utf8")).trimEnd();
		if (linkedEntry && !path.relative(await fs.realpath(path.resolve(gitDir, linkedEntry)), entry)) return commonDir;
	} catch {
		// Missing or unsupported Git metadata keeps the workspace isolated.
	}
	return undefined;
}

export class ProjectMemoryStore {
	constructor(readonly file: string) {}

	static async open(home: string, workspace: string): Promise<ProjectMemoryStore> {
		const cwd = await fs.realpath(workspace);
		const gitDir = await trustedGitDirectory(cwd);
		let scope: string;
		if (gitDir) {
			const gitName = path.basename(gitDir);
			const storageGitDir =
				gitName.toLowerCase() === ".git"
					? path.join(await workspaceStorageKey(home, path.dirname(gitDir)), gitName)
					: gitDir;
			scope = `git:${storageGitDir}`;
		} else {
			scope = `directory:${await workspaceStorageKey(home, cwd)}`;
		}
		return new ProjectMemoryStore(path.join(home, "memory", "projects", digest(scope), "memory.json"));
	}

	async read(): Promise<ProjectMemorySnapshot> {
		const document = await readJsonDocument(this.file);
		return document.missing ? structuredClone(EMPTY_MEMORY) : parseMemory(document.value);
	}

	async recall(query: string): Promise<ProjectMemoryEntry[]> {
		const needles = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
		const { entries } = await this.read();
		return entries.filter(entry => needles.some(needle => entry.text.toLowerCase().includes(needle))).slice(0, 6);
	}

	async apply(command: ProjectMemoryCommand, expectedRevision?: number): Promise<ProjectMemorySnapshot> {
		await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
		return withFileLock(this.file, async () => {
			const state = await this.read();
			if (command.type !== "setMode" && expectedRevision !== undefined && expectedRevision !== state.revision)
				throw new ProjectStorageError("conflict", "项目记忆已变化，请重新读取并核对后再保存。");

			switch (command.type) {
				case "setMode":
					if (!PROJECT_MEMORY_MODES.includes(command.mode)) throw new Error("未知的项目记忆模式");
					if (state.mode === command.mode) return state;
					state.mode = command.mode;
					break;
				case "save": {
					const text = checkedText(command.text);
					if (state.entries.some(entry => entry.text === text)) return state;
					if (state.entries.length >= MAX_SAVED_ENTRIES) throw new Error("已保存记忆已满，请先移除过时条目。");
					state.pending = state.pending.filter(entry => entry.text !== text);
					state.entries.unshift({ id: Bun.randomUUIDv7(), text, createdAt: Date.now() });
					break;
				}
				case "edit": {
					const entry = state.entries.find(entry => entry.id === command.id);
					if (!entry) throw new Error("找不到要修改的项目记忆");
					const text = checkedText(command.text);
					if (entry.text === text) return state;
					if (state.entries.some(item => item.text === text)) throw new Error("已有相同的项目记忆");
					entry.text = text;
					break;
				}
				case "approve":
				case "reject": {
					const index = state.pending.findIndex(entry => entry.id === command.id);
					if (index < 0) throw new Error("这条建议已处理或不存在");
					const [entry] = state.pending.splice(index, 1);
					if (command.type === "approve" && !state.entries.some(item => item.text === entry!.text)) {
						if (state.entries.length >= MAX_SAVED_ENTRIES) throw new Error("已保存记忆已满，请先移除过时条目。");
						state.entries.unshift(entry!);
					}
					break;
				}
				case "forget": {
					const index = state.entries.findIndex(entry => entry.id === command.id);
					if (index < 0) throw new Error("找不到要删除的项目记忆");
					state.entries.splice(index, 1);
					break;
				}
			}
			state.revision++;
			await writeJsonDocument(this.file, state);
			return state;
		});
	}

	async suggest(
		input: string,
		source: ProjectMemorySource,
		beforeWrite?: () => void,
		signal?: AbortSignal,
	): Promise<"skipped" | "duplicate" | "pending" | "saved" | "full"> {
		const text = checkedText(input);
		await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
		return withFileLock(
			this.file,
			async () => {
				const state = await this.read();
				if (state.mode === "manual") return "skipped";
				if ([...state.entries, ...state.pending].some(entry => entry.text === text)) return "duplicate";
				const pending = state.mode === "review";
				const destination = pending ? state.pending : state.entries;
				if (destination.length >= (pending ? MAX_PENDING_ENTRIES : MAX_SAVED_ENTRIES)) return "full";
				beforeWrite?.();
				destination.unshift({
					id: Bun.randomUUIDv7(),
					text,
					createdAt: Date.now(),
					source,
				});
				await writeJsonDocument(this.file, { ...state, revision: state.revision + 1 });
				return pending ? "pending" : "saved";
			},
			{ signal },
		);
	}
}
