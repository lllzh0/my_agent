import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { defaultConfig, loadConfig, saveConfig } from "../src/config/config";
import { browseWorkspaces, rememberWorkspace, workspaceSessions } from "../src/gui/workspaces";
import { readWorkbenchSettings, saveWorkbenchSettings } from "../src/gui/workbench-settings";
import { loadResources, matchesResumeResources } from "../src/runtime/resources";
import { sessionStateDirectory } from "../src/runtime/session-state";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

test("directory browsing lists only child directories and remembers previously opened projects", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gui-workspaces-"));
	try {
		const home = path.join(root, ".data");
		const first = path.join(root, "First project");
		const second = path.join(root, "第二个项目");
		await Promise.all([
			fs.mkdir(home),
			fs.mkdir(first),
			fs.mkdir(second),
			Bun.write(path.join(root, "file.txt"), "fixture"),
		]);
		await rememberWorkspace(home, first);
		await rememberWorkspace(home, second);
		const result = await browseWorkspaces(home, first, root);
		expect(new Set(result.directories.map(item => item.name))).toEqual(new Set(["First project", "第二个项目"]));
		expect(result.recent.map(item => item.path)).toEqual([second, first]);
		await expect(browseWorkspaces(home, first, "relative/path")).rejects.toThrow();
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("settings share the product configuration and refuse a stale edit", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "gui-settings-"));
	try {
		const original = defaultConfig();
		original.resources.appendSystem = ["separate-setting.md"];
		await saveConfig(home, original);
		const initial = await readWorkbenchSettings(home);
		const saved = await saveWorkbenchSettings(home, initial.revision, { approval: "auto", searchLimit: 8 });
		expect((await loadConfig(home)).permissions.approval).toBe("auto");
		expect((await loadConfig(home)).resources.appendSystem).toEqual(original.resources.appendSystem);
		expect(await readWorkbenchSettings(home)).toEqual(saved);
		await expect(
			saveWorkbenchSettings(home, initial.revision, { approval: "manual", searchLimit: 1 }),
		).rejects.toMatchObject({ code: "conflict" });
		expect((await loadConfig(home)).search.maxResults).toBe(8);
	} finally {
		await fs.rm(home, { recursive: true, force: true });
	}
});

test("startup settings keep older transcripts compatible without accepting unrelated resource changes", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gui-settings-resume-"));
	try {
		const previous = await loadResources(defaultConfig(), cwd, false);
		const config = defaultConfig();
		config.permissions.approval = "auto";
		config.search.maxResults = 8;
		expect(matchesResumeResources(previous.signature, config, false, await loadResources(config, cwd, false))).toBe(
			true,
		);
		config.permissions.allowNetwork = false;
		expect(matchesResumeResources(previous.signature, config, false, await loadResources(config, cwd, false))).toBe(
			false,
		);
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
	}
});

test("a workspace group includes a legacy session only once", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gui-workspace-list-"));
	try {
		const home = path.join(root, "home");
		const cwd = await fs.realpath(root);
		const manager = SessionManager.create(cwd, path.join(home, "sessions"));
		const sessionId = manager.getSessionId();
		try {
			manager.appendMessage({ role: "user", content: "继续已有的会话", timestamp: Date.now() });
			await manager.ensureOnDisk();
		} finally {
			await manager.close();
		}
		await Bun.write(
			path.join(sessionStateDirectory(home, sessionId), "manifest.json"),
			JSON.stringify({ cwd, sessionId }),
		);
		expect((await workspaceSessions(home, cwd)).map(item => item.key)).toEqual([{ presetId: "legacy", sessionId }]);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
