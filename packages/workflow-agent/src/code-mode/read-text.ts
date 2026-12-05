import * as fs from "node:fs/promises";

const MAX_BYTES = 4 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Scripted reads only handle text. OMP's direct read retains its document and media adapters. */
export async function readCodeText(target: string, offset = 1, limit = 200, signal?: AbortSignal): Promise<string> {
	const metadata = await fs.stat(target);
	if (!metadata.isFile() || metadata.size > MAX_BYTES) throw new Error("脚本只读取 4 MiB 以内的普通文本文件。");
	signal?.throwIfAborted();
	const bytes = await Bun.file(target)
		.slice(0, MAX_BYTES + 1)
		.bytes();
	signal?.throwIfAborted();
	if (bytes.length > MAX_BYTES || bytes.includes(0)) throw new Error("脚本只读取 4 MiB 以内的 UTF-8 文本。");
	let text: string;
	try {
		text = utf8.decode(bytes);
	} catch {
		throw new Error("脚本只读取 UTF-8 文本。");
	}
	let start = 0;
	for (let line = 1; line < offset; line++) {
		start = text.indexOf("\n", start) + 1;
		if (start === 0) return "";
	}
	let end = start;
	for (let line = 0; line < limit; line++) {
		const newline = text.indexOf("\n", end);
		if (newline === -1) return text.slice(start);
		end = newline + 1;
	}
	return text.slice(start, end);
}
