import * as fs from "node:fs/promises";
import * as path from "node:path";
import { normalizePathForComparison, withFileLock } from "@oh-my-pi/pi-utils";
import { isFullyQualifiedPath } from "@oh-my-pi/pi-utils/path";
import type { SessionSummary, WorkspaceBrowseWire, WorkspaceFolderWire } from "@z9t/workflow-ui-protocol";
import { listPresets } from "../presets/store";
import { ProjectStore } from "../project/store";
import { UiStateStore } from "../project/ui-state";
import { atomicJson, readJson } from "../storage";
import { listSessions, workspaceSessionRoot } from "./history";

const MAX_RECENT = 12;
const MAX_DIRECTORIES = 200;

function folder(pathname: string): WorkspaceFolderWire {
	return { name: path.basename(pathname) || pathname, path: pathname };
}

export async function workspaceDirectory(value: string): Promise<string> {
	const pathname = value.trim();
	if (!isFullyQualifiedPath(pathname) || (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(pathname)))
		throw new Error("请输入本机目录的绝对路径，例如 E:\\Projects\\example 或 /home/me/project。");
	try {
		const canonical = await fs.realpath(pathname);
		if (!(await fs.stat(canonical)).isDirectory()) throw new Error();
		return canonical;
	} catch {
		throw new Error("目录不存在或无法访问，请检查路径。");
	}
}

async function readRecent(file: string): Promise<string[]> {
	const value = await readJson(file).catch(() => undefined);
	return Array.isArray(value)
		? value
				.filter((item): item is string => typeof item === "string" && isFullyQualifiedPath(item))
				.slice(0, MAX_RECENT)
		: [];
}

export async function rememberWorkspace(home: string, cwd: string): Promise<void> {
	const file = path.join(home, "gui-recent-workspaces.json");
	const key = normalizePathForComparison(cwd);
	await fs.mkdir(home, { recursive: true });
	await withFileLock(file, async () => {
		const recent = await readRecent(file);
		await atomicJson(
			file,
			[cwd, ...recent.filter(item => normalizePathForComparison(item) !== key)].slice(0, MAX_RECENT),
		);
	});
}

export async function recentWorkspaces(home: string): Promise<WorkspaceFolderWire[]> {
	return (await readRecent(path.join(home, "gui-recent-workspaces.json"))).map(folder);
}

export async function workspaceSessions(home: string, cwd: string): Promise<SessionSummary[]> {
	const presets = (await listPresets(home)).filter(preset => preset.status !== "invalid");
	const [project, ui] = await Promise.all([
		ProjectStore.open(home, cwd)
			.then(store => store.read())
			.catch(() => undefined),
		UiStateStore.open(home, cwd)
			.then(store => store.read())
			.catch(() => undefined),
	]);
	const retained = [
		...(project?.tasks.flatMap(task => task.sessions) ?? []),
		...(ui?.drafts.filter(draft => draft.text.trim()).map(draft => draft.key) ?? []),
	];
	const lists = await Promise.all(
		[...new Set(["legacy", ...presets.map(preset => preset.id)])].map(presetId =>
			listSessions(
				workspaceSessionRoot(home, cwd, presetId),
				presetId,
				undefined,
				new Set(retained.filter(session => session.presetId === presetId).map(session => session.sessionId)),
			),
		),
	);
	return lists
		.flat()
		.filter(session => !session.archived)
		.sort((left, right) => Number(!!right.pinned) - Number(!!left.pinned) || right.updatedAt - left.updatedAt)
		.slice(0, 12);
}

export async function browseWorkspaces(home: string, cwd: string, requested?: string): Promise<WorkspaceBrowseWire> {
	const current = await workspaceDirectory(requested ?? cwd);
	const parent = path.dirname(current);
	const directories: WorkspaceFolderWire[] = [];
	let truncated = false;
	try {
		for await (const entry of await fs.opendir(current)) {
			if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
			if (directories.length >= MAX_DIRECTORIES) {
				truncated = true;
				break;
			}
			directories.push(folder(path.join(current, entry.name)));
		}
	} catch {
		throw new Error("无法列出该目录。可以直接输入其他工作区路径。");
	}
	return {
		path: current,
		...(parent !== current && { parent }),
		directories: directories.sort((left, right) => left.name.localeCompare(right.name)),
		recent: await recentWorkspaces(home),
		truncated,
	};
}
