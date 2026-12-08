import * as fs from "node:fs/promises";
import { constants } from "node:fs";
import * as path from "node:path";
import { withFileLock } from "@oh-my-pi/pi-utils";
import {
	MAX_PERSONAL_MEMORY_CHARS,
	type PersonalMemoryKind,
	type PersonalMemoryProfile,
} from "@my-agent/workflow-ui-protocol";
import { presetId } from "../presets/presets";
import { ProjectStorageError } from "../project/types";
import { atomicText, digest, redact } from "../storage";

const files = { user: "USER.md", soul: "SOUL.md" } as const;
const maxBytes = MAX_PERSONAL_MEMORY_CHARS * 4 + 4;

export async function documentDirectory(home: string, preset: string, kind: PersonalMemoryKind, create: boolean) {
	const parts = kind === "user" ? ["memory"] : ["memory", "personas", presetId(preset)];
	let dir = home;
	for (const part of parts) {
		dir = path.join(dir, part);
		if (create) {
			await fs.mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "EEXIST") throw error;
			});
		}
		const info = await lstatIfPresent(dir);
		if (!info) return undefined;
		if (!info.isDirectory()) throw new Error("个人记忆目录必须是普通目录。");
	}
	return dir;
}

async function lstatIfPresent(file: string) {
	return fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
}

async function readDocument(file?: string) {
	const info = file ? await lstatIfPresent(file) : undefined;
	if (!file || !info) return { text: "", revision: digest("") };
	if (!info.isFile() || info.nlink !== 1) throw new Error("个人记忆必须是普通 Markdown 文件。");
	const handle = await fs.open(file, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW));
	try {
		const buffer = Buffer.alloc(maxBytes + 1);
		let used = 0;
		while (used < buffer.length) {
			const { bytesRead } = await handle.read(buffer, used, buffer.length - used, used);
			if (!bytesRead) break;
			used += bytesRead;
		}
		if (used > maxBytes) throw new Error("个人记忆超过字数上限，请缩短本机文件后重试。");
		const raw = buffer.subarray(0, used);
		const text = new TextDecoder("utf-8", { fatal: true }).decode(raw).trim();
		if (text.length > MAX_PERSONAL_MEMORY_CHARS || text.includes("\0"))
			throw new Error("个人记忆必须是符合字数上限的 UTF-8 文本。");
		return { text: redact(text) as string, revision: digest(raw) };
	} finally {
		await handle.close();
	}
}

export async function readPersonalMemory(
	home: string,
	preset: string,
	includeSoul = true,
): Promise<PersonalMemoryProfile> {
	const [user, soul] = await Promise.all(
		(["user", "soul"] as const).map(async kind => {
			if (kind === "soul" && !includeSoul) return readDocument();
			const dir = await documentDirectory(home, preset, kind, false);
			return readDocument(dir && path.join(dir, files[kind]));
		}),
	);
	return { user: user!, soul: soul! };
}

export async function savePersonalMemory(
	home: string,
	preset: string,
	kind: PersonalMemoryKind,
	text: string,
	revision: string,
): Promise<PersonalMemoryProfile> {
	const value = (redact(text.trim()) as string).trim();
	if (value.length > MAX_PERSONAL_MEMORY_CHARS || value.includes("\0"))
		throw new Error("个人记忆必须是符合字数上限的 UTF-8 文本。");
	const dir = (await documentDirectory(home, preset, kind, true))!;
	const file = path.join(dir, files[kind]);
	await withFileLock(file, async () => {
		const current = await readDocument(file);
		if (current.revision !== revision)
			throw new ProjectStorageError("conflict", "本机文件已变化，请重新读取后再保存。");
		const contents = value ? `${value}\n` : "";
		if (digest(contents) !== current.revision) await atomicText(file, contents);
	});
	return readPersonalMemory(home, preset);
}
