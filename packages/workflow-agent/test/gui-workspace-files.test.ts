import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { listWorkspaceFiles, openWorkspaceFile, previewWorkspaceFile } from "../src/gui/workspace-files";

async function withWorkspace(run: (workspace: string, temp: string) => Promise<void>): Promise<void> {
	const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gui-workspace-files-")));
	const workspace = path.join(temp, "workspace");
	try {
		await fs.mkdir(workspace);
		await run(workspace, temp);
	} finally {
		await fs.rm(temp, { recursive: true, force: true });
	}
}

test("lists immediate children with directory entries first and workspace-relative paths", async () => {
	await withWorkspace(async workspace => {
		await Bun.write(path.join(workspace, "目录", "file.txt"), "preview");
		await Bun.write(path.join(workspace, "a.txt"), "root");
		expect(await listWorkspaceFiles(workspace)).toEqual({
			path: "",
			entries: [
				{ path: "目录", name: "目录", kind: "directory" },
				{ path: "a.txt", name: "a.txt", kind: "file" },
			],
			truncated: false,
		});
		expect((await listWorkspaceFiles(workspace, "目录")).entries).toEqual([
			{ path: "目录/file.txt", name: "file.txt", kind: "file" },
		]);
	});
});

test("bounds directory listings and reports that entries were omitted", async () => {
	await withWorkspace(async workspace => {
		await Promise.all(Array.from({ length: 215 }, (_, i) => Bun.write(path.join(workspace, `item-${i}`), "")));
		const listing = await listWorkspaceFiles(workspace);
		expect(listing.entries).toHaveLength(200);
		expect(listing.truncated).toBe(true);
	});
});

test("rejects relative traversal, absolute paths, and junctions for workspace actions", async () => {
	await withWorkspace(async (workspace, temp) => {
		const outside = path.join(temp, "outside");
		await Bun.write(path.join(outside, "private.txt"), "synthetic outside data");
		await fs.symlink(outside, path.join(workspace, "linked"), process.platform === "win32" ? "junction" : "dir");
		expect((await listWorkspaceFiles(workspace)).entries).toEqual([]);
		await expect(listWorkspaceFiles(workspace, "linked")).rejects.toThrow();
		for (const target of [
			"../outside/private.txt",
			"..\\outside\\private.txt",
			"linked/private.txt",
			path.join(outside, "private.txt"),
			"C:private.txt",
		]) {
			await expect(previewWorkspaceFile(workspace, target)).rejects.toThrow();
			await expect(openWorkspaceFile(workspace, target)).rejects.toThrow();
		}
		await expect(listWorkspaceFiles(path.join(workspace, "linked"))).rejects.toThrow();
	});
});

test("shows UTF-8 text and omits binary content", async () => {
	await withWorkspace(async workspace => {
		await Bun.write(path.join(workspace, "测试.txt"), "测试\n");
		await Bun.write(path.join(workspace, "data.bin"), new Uint8Array([65, 0, 66]));
		expect(await previewWorkspaceFile(workspace, "测试.txt")).toEqual({
			path: "测试.txt",
			size: 7,
			content: "测试\n",
			truncated: false,
		});
		expect(await previewWorkspaceFile(workspace, "data.bin")).toEqual({
			path: "data.bin",
			size: 3,
			truncated: false,
		});
	});
});

test("truncates a large preview by bytes without breaking a UTF-8 character at the boundary", async () => {
	await withWorkspace(async workspace => {
		const prefix = "x".repeat(65_535);
		await Bun.write(path.join(workspace, "large.txt"), `${prefix}中tail`);
		expect(await previewWorkspaceFile(workspace, "large.txt")).toEqual({
			path: "large.txt",
			size: 65_542,
			content: prefix,
			truncated: true,
		});
	});
});
