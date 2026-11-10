import * as fs from "node:fs/promises";
import * as path from "node:path";
import { atomicJson, digest } from "../storage";

export interface SafeReadResult {
	value: unknown;
	missing: boolean;
}

/**
 * Reads a JSON document without ever deleting or overwriting a broken file:
 * a parse failure copies the original to `<name>.corrupt-<stamp>.json` and
 * surfaces the preserved path so the UI can offer a recovery entry.
 */
export async function readJsonDocument(file: string): Promise<SafeReadResult> {
	const text = await Bun.file(file)
		.text()
		.catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		});
	if (text === undefined) return { value: undefined, missing: true };
	try {
		return { value: JSON.parse(text), missing: false };
	} catch {
		// One preserved copy per distinct corrupt content: repeated reads (or a
		// blocked write) must not litter the directory with duplicates.
		const preserved = `${file}.corrupt-${digest(text).slice(0, 12)}.json`;
		await fs.copyFile(file, preserved).catch(() => {});
		throw new ProjectCorruptFileError(file, preserved);
	}
}

export class ProjectCorruptFileError extends Error {
	readonly file: string;
	readonly preservedPath: string;

	constructor(file: string, preservedPath: string) {
		super(`项目文件损坏且已保留原件：${path.basename(file)}`);
		this.name = "ProjectCorruptFileError";
		this.file = file;
		this.preservedPath = preservedPath;
	}
}

export async function writeJsonDocument(file: string, value: unknown): Promise<void> {
	await atomicJson(file, value);
}
