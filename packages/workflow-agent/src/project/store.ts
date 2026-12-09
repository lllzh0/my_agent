import { mkdir } from "node:fs/promises";
import * as path from "node:path";
import { withFileLock } from "@oh-my-pi/pi-utils";
import {
	MAX_TASK_FRAGMENTS,
	MAX_TASK_FRAGMENT_SNIPPET,
	MAX_TASK_NEXT_STEP_CHARS,
	type ProjectFragmentRef,
	type ProjectFragmentWire,
} from "@z9t/workflow-ui-protocol";
import { canonicalPath } from "../policy/policy";
import { digest } from "../storage";
import { workspaceStorageKey } from "../workspace-moves";
import { ProjectCorruptFileError, readJsonDocument, writeJsonDocument } from "./files";
import {
	MAX_FOCUSED_TASKS,
	PROJECT_SCHEMA_VERSION,
	ProjectStorageError,
	type ProjectCommand,
	type ProjectSnapshot,
	type ProjectSummary,
	type ProjectTask,
	type SessionLink,
} from "./types";

export const PROJECT_FILE = "project.json";

export function emptyProject(projectId: string, workspace: string): ProjectSnapshot {
	return {
		schemaVersion: PROJECT_SCHEMA_VERSION,
		projectId,
		workspace,
		revision: 0,
		tasks: [],
		updatedAt: 0,
	};
}

export function projectSummary(snapshot: ProjectSnapshot): ProjectSummary {
	const done = snapshot.tasks.filter(task => task.stage === "done").length;
	const waiting = snapshot.tasks.filter(task => task.waiting);
	const kinds = [...new Set(waiting.map(task => task.waiting!.kind))];
	return {
		total: snapshot.tasks.length,
		done,
		focused: snapshot.tasks.filter(task => task.focus).length,
		waiting: waiting.length,
		waitingKinds: kinds,
	};
}

function sameSession(left: { presetId: string; sessionId: string }, right: { presetId: string; sessionId: string }) {
	return left.presetId === right.presetId && left.sessionId === right.sessionId;
}

function sameFragment(left: ProjectFragmentRef, right: ProjectFragmentRef): boolean {
	return left.sourceId === right.sourceId && sameSession(left.session, right.session);
}

function isFragment(value: unknown): value is ProjectFragmentWire {
	if (!value || typeof value !== "object") return false;
	const fragment = value as Partial<ProjectFragmentWire>;
	return (
		typeof fragment.sourceId === "string" &&
		fragment.sourceId.length > 0 &&
		fragment.sourceId.length <= 200 &&
		typeof fragment.session?.presetId === "string" &&
		!!fragment.session.presetId &&
		typeof fragment.session?.sessionId === "string" &&
		!!fragment.session.sessionId &&
		(fragment.role === "user" || fragment.role === "assistant") &&
		typeof fragment.at === "number" &&
		Number.isFinite(fragment.at) &&
		typeof fragment.snippet === "string" &&
		fragment.snippet.length > 0 &&
		fragment.snippet.length <= MAX_TASK_FRAGMENT_SNIPPET
	);
}

function requireText(value: string | undefined, label: string): string {
	const trimmed = value?.trim();
	if (!trimmed) throw new ProjectStorageError("invalid", `${label}不能为空`);
	return trimmed;
}

function parseNextStep(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.length > MAX_TASK_NEXT_STEP_CHARS)
		throw new ProjectStorageError("invalid", `下一步必须是最多 ${MAX_TASK_NEXT_STEP_CHARS} 字符的文本`);
	return value.trim() || undefined;
}

function findTask(snapshot: ProjectSnapshot, taskId: string): ProjectTask {
	const task = snapshot.tasks.find(candidate => candidate.id === taskId);
	if (!task) throw new ProjectStorageError("invalid", "项目任务不存在");
	return task;
}

function touch(task: ProjectTask, now: number): void {
	task.updatedAt = now;
	task.revision++;
}

/**
 * Applies one user command to a project snapshot. The reducer never derives a
 * task id from array position, never completes a task from agent output alone
 * and never lets the fourth focus entry in: each of those would make the
 * project record disagree with what the user actually accepted.
 */
export function applyProjectCommand(
	snapshot: ProjectSnapshot,
	command: ProjectCommand,
	now = Date.now(),
): ProjectSnapshot {
	const next = structuredClone(snapshot);
	switch (command.type) {
		case "create": {
			const nextStep = parseNextStep(command.nextStep);
			const task: ProjectTask = {
				number: snapshot.tasks.reduce((max, item) => Math.max(max, item.number ?? 0), 0) + 1,
				id: `task-${Bun.randomUUIDv7()}`,
				title: requireText(command.title, "任务标题"),
				...(command.description?.trim() ? { description: command.description.trim() } : {}),
				...(nextStep === undefined ? {} : { nextStep }),
				stage: "queued",
				focus: false,
				acceptance: (command.acceptance ?? []).map(item => item.trim()).filter(Boolean),
				evidence: [],
				sessions: [],
				createdAt: now,
				updatedAt: now,
				revision: 1,
			};
			next.tasks.push(task);
			break;
		}
		case "update": {
			const task = findTask(next, command.taskId);
			if (command.title !== undefined) task.title = requireText(command.title, "任务标题");
			if (command.description !== undefined) task.description = command.description.trim() || undefined;
			if (command.nextStep !== undefined) {
				const nextStep = parseNextStep(command.nextStep);
				if (nextStep === undefined) delete task.nextStep;
				else task.nextStep = nextStep;
			}
			if (command.acceptance !== undefined)
				task.acceptance = command.acceptance.map(item => item.trim()).filter(Boolean);
			touch(task, now);
			break;
		}
		case "stage": {
			const task = findTask(next, command.taskId);
			task.stage = command.stage;
			touch(task, now);
			break;
		}
		case "focus": {
			const task = findTask(next, command.taskId);
			if (command.focus) {
				if (task.stage === "done") throw new ProjectStorageError("invalid", "已完成的任务无需关注");
				const focused = next.tasks.filter(candidate => candidate.focus && candidate.id !== task.id).length;
				if (focused >= MAX_FOCUSED_TASKS) throw new ProjectStorageError("invalid", "最多只能关注三项任务");
			}
			task.focus = command.focus;
			touch(task, now);
			break;
		}
		case "waiting": {
			const task = findTask(next, command.taskId);
			if (command.waiting)
				task.waiting = {
					kind: command.waiting.kind,
					reason: requireText(command.waiting.reason, "等待原因"),
				};
			else task.waiting = undefined;
			touch(task, now);
			break;
		}
		case "startSession": {
			const task = findTask(next, command.taskId);
			if (task.waiting || task.sessions.length || (task.stage !== "queued" && task.stage !== "active"))
				throw new ProjectStorageError("invalid", "任务已关联会话、正在等待或不处于可开始阶段");
			requireText(command.session.presetId, "预设 ID");
			requireText(command.session.sessionId, "会话 ID");
			task.sessions.push({
				presetId: command.session.presetId,
				sessionId: command.session.sessionId,
				linkedAt: now,
			});
			task.stage = "active";
			touch(task, now);
			break;
		}
		case "linkSession": {
			const task = findTask(next, command.taskId);
			requireText(command.session.presetId, "预设 ID");
			requireText(command.session.sessionId, "会话 ID");
			if (!task.sessions.some(link => sameSession(link, command.session))) {
				const link: SessionLink = { ...command.session, linkedAt: now };
				task.sessions.push(link);
			}
			touch(task, now);
			break;
		}
		case "unlinkSession": {
			const task = findTask(next, command.taskId);
			task.sessions = task.sessions.filter(link => !sameSession(link, command.session));
			touch(task, now);
			break;
		}
		case "attachFragment": {
			const task = findTask(next, command.taskId);
			const fragment = command.fragment;
			if (!isFragment(fragment)) throw new ProjectStorageError("invalid", "任务片段无效");
			const fragments = (task.fragments ??= []);
			if (fragments.some(item => sameFragment(item, fragment))) return snapshot;
			if (fragments.length >= MAX_TASK_FRAGMENTS)
				throw new ProjectStorageError("invalid", `每个任务最多保存 ${MAX_TASK_FRAGMENTS} 条片段`);
			fragments.push(fragment);
			fragments.sort((left, right) => left.at - right.at);
			touch(task, now);
			break;
		}
		case "detachFragment": {
			const task = findTask(next, command.taskId);
			const remaining = task.fragments?.filter(item => !sameFragment(item, command.fragment));
			if (remaining?.length === task.fragments?.length) return snapshot;
			task.fragments = remaining;
			touch(task, now);
			break;
		}
		case "accept": {
			const task = findTask(next, command.taskId);
			const summary = requireText(command.evidence.summary, "验收依据");
			if (command.evidence.kind !== "user") throw new ProjectStorageError("invalid", "只有用户验收才能完成任务");
			if (task.stage === "done") throw new ProjectStorageError("invalid", "任务已经完成");
			task.stage = "done";
			task.focus = false;
			task.evidence.push({ kind: "user", summary, at: now });
			task.waiting = undefined;
			touch(task, now);
			break;
		}
	}
	next.revision = snapshot.revision + 1;
	next.updatedAt = now;
	return next;
}

function parseTask(value: unknown, index: number): ProjectTask {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new ProjectStorageError("invalid", `项目文件第 ${index + 1} 个任务结构无效`);
	const task = value as Partial<ProjectTask>;
	if (typeof task.id !== "string" || !task.id || typeof task.title !== "string" || !task.title)
		throw new ProjectStorageError("invalid", `项目文件第 ${index + 1} 个任务缺少 id 或标题`);
	if (task.stage !== "queued" && task.stage !== "active" && task.stage !== "review" && task.stage !== "done")
		throw new ProjectStorageError("invalid", `项目文件第 ${index + 1} 个任务阶段无效`);
	if (!Array.isArray(task.acceptance) || !task.acceptance.every(item => typeof item === "string"))
		throw new ProjectStorageError("invalid", `项目文件第 ${index + 1} 个任务验收条件无效`);
	if (!Array.isArray(task.evidence) || !Array.isArray(task.sessions))
		throw new ProjectStorageError("invalid", `项目文件第 ${index + 1} 个任务记录无效`);
	if (typeof task.focus !== "boolean" || typeof task.createdAt !== "number" || typeof task.updatedAt !== "number")
		throw new ProjectStorageError("invalid", `项目文件第 ${index + 1} 个任务字段无效`);
	if (task.number !== undefined && (!Number.isSafeInteger(task.number) || task.number < 1))
		throw new ProjectStorageError("corrupt", `任务 ${index + 1} 的编号无效`);
	if (
		task.fragments !== undefined &&
		(!Array.isArray(task.fragments) ||
			task.fragments.length > MAX_TASK_FRAGMENTS ||
			!task.fragments.every(isFragment))
	)
		throw new ProjectStorageError("invalid", `项目文件第 ${index + 1} 个任务片段无效`);
	if (task.nextStep !== undefined) parseNextStep(task.nextStep);
	return { ...(task as ProjectTask), focus: task.stage !== "done" && task.focus };
}

function parseSnapshot(value: unknown): ProjectSnapshot {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new ProjectStorageError("invalid", "项目文件结构无效");
	const record = value as Partial<ProjectSnapshot>;
	if (record.schemaVersion !== PROJECT_SCHEMA_VERSION)
		throw new ProjectStorageError("invalid", "项目文件 schemaVersion 不受支持");
	if (typeof record.projectId !== "string" || typeof record.workspace !== "string")
		throw new ProjectStorageError("invalid", "项目文件缺少工作区身份");
	if (typeof record.revision !== "number" || !Array.isArray(record.tasks))
		throw new ProjectStorageError("invalid", "项目文件缺少 revision 或 tasks");
	const tasks = record.tasks.map((task, index) => parseTask(task, index));
	const numbers = new Set<number>();
	for (const { number } of tasks) {
		if (number === undefined) continue;
		if (numbers.has(number)) throw new ProjectStorageError("corrupt", "项目任务编号重复");
		numbers.add(number);
	}
	let next = 1;
	for (const task of tasks) {
		if (task.number !== undefined) continue;
		while (numbers.has(next)) next++;
		task.number = next++;
	}
	return { ...(record as ProjectSnapshot), tasks };
}

export class ProjectStore {
	readonly #dir: string;
	readonly #projectId: string;
	readonly #workspace: string;
	readonly #storageWorkspace: string;

	private constructor(home: string, workspace: string, storageKey: string) {
		this.#projectId = digest(storageKey);
		this.#dir = path.join(home, "projects", this.#projectId);
		this.#workspace = workspace;
		this.#storageWorkspace = path.isAbsolute(storageKey) ? storageKey : workspace;
	}

	/** Canonicalizes the workspace first so symlinks, `..` and separators share one project id. */
	static async open(home: string, workspace: string): Promise<ProjectStore> {
		const canonical = await canonicalPath(path.resolve(workspace)).catch(() => path.resolve(workspace));
		return new ProjectStore(home, canonical, await workspaceStorageKey(home, canonical));
	}

	get projectId(): string {
		return this.#projectId;
	}

	get dir(): string {
		return this.#dir;
	}

	#file(): string {
		return path.join(this.#dir, PROJECT_FILE);
	}

	async #readFile(): Promise<ProjectSnapshot> {
		let value: unknown;
		try {
			const read = await readJsonDocument(this.#file());
			if (read.missing) return emptyProject(this.#projectId, this.#workspace);
			value = read.value;
		} catch (error) {
			if (error instanceof ProjectCorruptFileError)
				throw new ProjectStorageError("corrupt", error.message, { preservedPath: error.preservedPath });
			throw error;
		}
		const snapshot = parseSnapshot(value);
		if (this.#workspace === this.#storageWorkspace) return snapshot;
		if (snapshot.projectId !== this.#projectId || snapshot.workspace !== this.#storageWorkspace)
			throw new ProjectStorageError("invalid", "搬移记录与项目文件中的工作区身份不匹配");
		return { ...snapshot, workspace: this.#workspace };
	}

	async read(): Promise<ProjectSnapshot> {
		return this.#readFile();
	}

	/** Keep decisions based on session references atomic with concurrent task edits. */
	async withLockedSnapshot<T>(use: (snapshot: ProjectSnapshot) => Promise<T>): Promise<T> {
		await mkdir(this.#dir, { recursive: true });
		return withFileLock(this.#file(), async () => use(await this.#readFile()));
	}

	/** Applies a user command under the file lock; a stale revision never overwrites another page. */
	async apply(
		command: ProjectCommand | (() => Promise<ProjectCommand>),
		expectedRevision: number,
	): Promise<ProjectSnapshot> {
		return this.withLockedSnapshot(async current => {
			if (current.revision !== expectedRevision)
				throw new ProjectStorageError("conflict", "项目已被其他窗口修改", { current });
			const next = applyProjectCommand(current, typeof command === "function" ? await command() : command);
			if (next !== current)
				await writeJsonDocument(
					this.#file(),
					this.#workspace === this.#storageWorkspace ? next : { ...next, workspace: this.#storageWorkspace },
				);
			return next;
		});
	}
}
