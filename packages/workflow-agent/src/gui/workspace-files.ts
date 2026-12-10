import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getEditorCommand } from "@oh-my-pi/pi-coding-agent/utils/external-editor";
import { parseCommandArgs } from "@oh-my-pi/pi-coding-agent/utils/command-args";
import { isFullyQualifiedPath } from "@oh-my-pi/pi-utils/path";
import { $which } from "@oh-my-pi/pi-utils/which";
import { contained } from "../policy/paths";

const MAX_ENTRIES = 200;
const MAX_SCANNED_ENTRIES = 2_000;
const MAX_PREVIEW_BYTES = 64 * 1024;
const MAX_RELATIVE_PATH = 4_096;

export interface WorkspaceFileListing {
	path: string;
	entries: { path: string; name: string; kind: "directory" | "file" }[];
	truncated: boolean;
}

export interface WorkspaceFilePreview {
	path: string;
	size: number;
	content?: string;
	truncated: boolean;
}

function validSegment(name: string): boolean {
	if (!name || name === "." || name === ".." || name.includes("\0") || /[\\\r\n]/.test(name)) return false;
	if (process.platform !== "win32") return true;
	return (
		!/[:<>"|?*]/.test(name) &&
		!/[ .]$/.test(name) &&
		!/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)
	);
}

async function resolveEntry(cwd: string, relativePath: string, kind: "directory" | "file") {
	if (!isFullyQualifiedPath(cwd)) throw new Error("无法确定当前工作区目录。");
	const root = path.resolve(cwd);
	if (
		relativePath.length > MAX_RELATIVE_PATH ||
		/^[a-z]:/i.test(relativePath) ||
		(relativePath ? !relativePath.split("/").every(validSegment) : kind !== "directory")
	) {
		throw new Error("请使用当前工作区内的相对路径。");
	}
	const target = path.join(root, relativePath);
	try {
		// Compare with the selected canonical root, even if it has since been replaced with a link.
		const info = await fs.lstat(target);
		const canonical = await fs.realpath(target);
		if (
			contained(root, canonical) &&
			canonical === target &&
			(kind === "directory" ? info.isDirectory() : info.isFile())
		) {
			return { target, info };
		}
	} catch {
		// Keep host paths and filesystem errors out of the browser response.
	}
	throw new Error("路径不可访问。工作区文件浏览仅支持工作区内的普通文件和目录。");
}

export async function listWorkspaceFiles(cwd: string, relativePath = ""): Promise<WorkspaceFileListing> {
	const { target, info } = await resolveEntry(cwd, relativePath, "directory");
	const entries: WorkspaceFileListing["entries"] = [];
	let scanned = 0;
	let truncated = false;
	try {
		for await (const entry of await fs.opendir(target)) {
			if (scanned++ >= MAX_SCANNED_ENTRIES || entries.length >= MAX_ENTRIES) {
				truncated = true;
				break;
			}
			if (!validSegment(entry.name) || (!entry.isDirectory() && !entry.isFile())) continue;
			const entryPath = relativePath ? `${relativePath}/${entry.name}` : entry.name;
			if (entryPath.length > MAX_RELATIVE_PATH || /^[a-z]:/i.test(entryPath)) continue;
			entries.push({ path: entryPath, name: entry.name, kind: entry.isDirectory() ? "directory" : "file" });
		}
		const current = await resolveEntry(cwd, relativePath, "directory");
		if (current.info.dev !== info.dev || current.info.ino !== info.ino) throw new Error();
	} catch {
		throw new Error("无法列出此工作区目录，请刷新后重试。");
	}
	entries.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
	return { path: relativePath, entries, truncated };
}

export async function previewWorkspaceFile(cwd: string, relativePath: string): Promise<WorkspaceFilePreview> {
	const { target, info } = await resolveEntry(cwd, relativePath, "file");
	const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
	try {
		const file = await fs.open(target, flags);
		let bytesRead = 0;
		const bytes = new Uint8Array(MAX_PREVIEW_BYTES + 1);
		let size: number;
		try {
			const opened = await file.stat();
			if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) throw new Error();
			size = opened.size;
			while (bytesRead < bytes.length) {
				const count = (await file.read(bytes, bytesRead, bytes.length - bytesRead, bytesRead)).bytesRead;
				if (!count) break;
				bytesRead += count;
			}
		} finally {
			await file.close();
		}
		const truncated = bytesRead > MAX_PREVIEW_BYTES;
		const result = { path: relativePath, size: Math.max(size, bytesRead), truncated };
		const window = bytes.subarray(0, Math.min(bytesRead, MAX_PREVIEW_BYTES));
		if (window.includes(0)) return result;
		try {
			const content = new TextDecoder("utf-8", { fatal: true }).decode(window, { stream: truncated });
			return { ...result, content };
		} catch {
			return result;
		}
	} catch {
		throw new Error("无法读取此工作区文件，请刷新后重试。");
	}
}

function editorArgv(): string[] | undefined {
	const windows = process.platform === "win32";
	const command = getEditorCommand();
	if (!command) return process.platform === "darwin" ? ["/usr/bin/open", "-a", "TextEdit"] : undefined;
	if (windows && command === "notepad" && process.env.SystemRoot) {
		return [path.join(process.env.SystemRoot, "System32", "notepad.exe")];
	}
	const [name, ...args] =
		windows && isFullyQualifiedPath(command) && /\.exe$/i.test(command)
			? [command]
			: parseCommandArgs(command, { strict: !windows });
	if (!name) return;
	const executable = isFullyQualifiedPath(name) ? name : $which(name, { requireAbsolutePaths: true });
	if (!executable || (windows && path.extname(executable).toLowerCase() !== ".exe")) return;
	return [executable, ...args];
}

export async function openWorkspaceFile(cwd: string, relativePath: string): Promise<void> {
	const { target } = await resolveEntry(cwd, relativePath, "file");
	try {
		const editor = editorArgv();
		if (!editor) throw new Error();
		const child = Bun.spawn([...editor, target], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		child.unref();
		const status = await Promise.race([child.exited, Bun.sleep(300)]);
		if (status !== undefined && status !== 0) throw new Error();
	} catch {
		throw new Error("无法启动本机编辑器。请将 VISUAL 或 EDITOR 设为可直接启动的图形编辑器。");
	}
}
