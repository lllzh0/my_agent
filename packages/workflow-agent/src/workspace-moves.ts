import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, withFileLock } from "@oh-my-pi/pi-utils";
import { contained } from "./policy/paths";
import { canonicalPath } from "./policy/policy";
import { atomicJson, digest, readJson, record } from "./storage";

interface WorkspaceMove {
	previous: string;
	current: string;
}

function moveFile(home: string): string {
	return path.join(home, "workspace-moves.json");
}

function pathKey(value: string): string {
	return process.platform === "win32" ? value.toLowerCase() : value;
}

function validPath(value: unknown): value is string {
	return (
		typeof value === "string" &&
		!value.includes("\0") &&
		path.isAbsolute(value) &&
		path.resolve(value) === value &&
		path.parse(value).root !== value
	);
}

async function exists(file: string): Promise<boolean> {
	try {
		await fs.lstat(file);
		return true;
	} catch (error) {
		if (!isEnoent(error)) throw error;
		return false;
	}
}

async function hasDestinationData(home: string, workspace: string): Promise<boolean> {
	const files = [
		path.join(home, "projects", digest(workspace)),
		path.join(home, "workspaces", digest(pathKey(workspace)), "preset.json"),
		path.join(home, "memory", "projects", digest(`directory:${workspace}`), "memory.json"),
		path.join(home, "memory", "projects", digest(`git:${path.join(workspace, ".git")}`), "memory.json"),
	];
	return (await Promise.all(files.map(exists))).some(Boolean);
}

async function readMoves(file: string): Promise<WorkspaceMove[]> {
	const raw = await readJson(file);
	if (raw === undefined) return [];
	const data = record(raw, "工作区搬移记录");
	if (data.version !== 1 || !Array.isArray(data.moves)) throw new Error("工作区搬移记录格式无效");
	const paths = new Set<string>();
	return data.moves.map(input => {
		const { previous, current } = record(input, "工作区搬移路径");
		if (!validPath(previous) || !validPath(current)) throw new Error("工作区搬移记录必须使用完整目录路径");
		for (const endpoint of [previous, current]) {
			const key = pathKey(endpoint);
			if (paths.has(key)) throw new Error("工作区搬移记录包含重复或相互引用的路径");
			paths.add(key);
		}
		return { previous, current };
	});
}

async function workspaceMove(previousPath: string, currentPath: string): Promise<WorkspaceMove> {
	if (!path.isAbsolute(previousPath) || !path.isAbsolute(currentPath))
		throw new Error("请使用旧工作区和新工作区的完整目录路径");
	const previous = await canonicalPath(path.resolve(previousPath));
	const current = await canonicalPath(path.resolve(currentPath));
	if (!validPath(previous) || !validPath(current) || contained(previous, current) || contained(current, previous))
		throw new Error("旧工作区和新工作区必须是两个互不重叠的完整目录路径");
	if (await exists(previous)) throw new Error("旧工作区路径仍存在，请先搬移目录");
	if (!(await fs.stat(current)).isDirectory()) throw new Error("新工作区必须是已存在的目录");
	return { previous, current };
}

async function updatedMoves(home: string, { previous, current }: WorkspaceMove): Promise<WorkspaceMove[] | undefined> {
	const previousKey = pathKey(previous);
	const currentKey = pathKey(current);
	const moves = await readMoves(moveFile(home));
	const endpoints = [previousKey, currentKey];
	for (const move of moves) {
		const old = pathKey(move.previous);
		const next = pathKey(move.current);
		if (old === previousKey && next === currentKey) return;
		if (endpoints.includes(old) || endpoints.includes(next)) throw new Error("该目录已有其他工作区搬移记录");
	}
	if (await hasDestinationData(home, current)) throw new Error("新工作区已有自己的数据，搬移登记会隐藏这些数据");
	return [...moves, { previous, current }];
}

export async function validateWorkspaceMove(home: string, previousPath: string, currentPath: string): Promise<void> {
	await updatedMoves(home, await workspaceMove(previousPath, currentPath));
}

/** Registers one completed move so the new workspace continues to use its original storage identity. */
export async function registerWorkspaceMove(home: string, previousPath: string, currentPath: string): Promise<void> {
	const move = await workspaceMove(previousPath, currentPath);
	await fs.mkdir(home, { recursive: true, mode: 0o700 });
	const appHome = await fs.realpath(home);
	const file = moveFile(appHome);
	await withFileLock(file, async () => {
		const moves = await updatedMoves(appHome, move);
		if (moves) await atomicJson(file, { version: 1, moves });
	});
}

/** Storage keys never act as filesystem paths. Reusing a retired path starts a separate workspace. */
export async function workspaceStorageKey(home: string, currentCanonicalPath: string): Promise<string> {
	const key = pathKey(currentCanonicalPath);
	const moves = await readMoves(moveFile(home));
	const moved = moves.find(move => pathKey(move.current) === key);
	if (moved) return moved.previous;
	const retired = moves.find(move => pathKey(move.previous) === key);
	return retired ? `recreated:${retired.previous}` : currentCanonicalPath;
}

export async function previousWorkspaceRoots(home: string, workspace: string): Promise<string[]> {
	return (await readMoves(moveFile(home)))
		.filter(move => contained(move.current, workspace))
		.map(move => move.previous);
}
