import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ChangeJournal } from "../src/changes/journal";
import { loadConfig } from "../src/config/config";
import { Policy } from "../src/policy/policy";
import { launchPreset, presetDefaults, setPresetDefault } from "../src/presets/defaults";
import { ProjectMemoryStore } from "../src/project/memory";
import { ProjectStore } from "../src/project/store";
import { UiStateStore } from "../src/project/ui-state";
import { closeSessionRuntime, openSessionRuntime, sessionStateDirectory } from "../src/runtime/session-state";
import { registerWorkspaceMove, validateWorkspaceMove } from "../src/workspace-moves";

async function fixture() {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "workspace-move-")));
	const home = path.join(root, "home");
	const previous = path.join(root, "original");
	const current = path.join(root, "renamed");
	await fs.mkdir(previous);
	return {
		root,
		home,
		previous,
		current,
		close: () => fs.rm(root, { recursive: true, force: true }),
	};
}

test("a registered workspace move keeps tasks and drafts while exposing the current workspace path", async () => {
	const f = await fixture();
	try {
		const original = await ProjectStore.open(f.home, f.previous);
		const before = await original.apply({ type: "create", title: "Keep the original task" }, 0);
		const drafts = await UiStateStore.open(f.home, f.previous);
		const key = { presetId: "work", sessionId: "s1", channelId: "main" };
		await drafts.save({ drafts: [{ key, text: "Finish this draft later." }] }, 0);
		await fs.rename(f.previous, f.current);
		await registerWorkspaceMove(f.home, f.previous, f.current);
		const reopened = await ProjectStore.open(f.home, f.current);
		expect(await reopened.read()).toMatchObject({
			projectId: before.projectId,
			workspace: f.current,
			revision: before.revision,
			tasks: before.tasks,
		});
		const updated = await reopened.apply({ type: "create", title: "Add a task after the move" }, before.revision);
		expect(updated.tasks.map(task => task.title)).toEqual(["Keep the original task", "Add a task after the move"]);
		expect(await (await ProjectStore.open(f.home, f.current)).read()).toEqual(updated);
		const reopenedDrafts = await UiStateStore.open(f.home, f.current);
		expect((await reopenedDrafts.read()).drafts).toMatchObject([{ key, text: "Finish this draft later." }]);
		await fs.mkdir(f.previous);
		const recreated = await ProjectStore.open(f.home, f.previous);
		expect(recreated.projectId).not.toBe(before.projectId);
		expect((await recreated.read()).tasks).toEqual([]);
		await recreated.apply({ type: "create", title: "Independent task" }, 0);
		expect((await recreated.read()).tasks.map(task => task.title)).toEqual(["Independent task"]);
		expect(await reopened.read()).toEqual(updated);
	} finally {
		await f.close();
	}
});

test("a registered workspace move preserves Git project memory from a nested path", async () => {
	const f = await fixture();
	try {
		const git = path.join(f.previous, ".git");
		await fs.mkdir(path.join(git, "objects"), { recursive: true });
		await fs.mkdir(path.join(git, "refs"));
		await Bun.write(path.join(git, "HEAD"), "ref: refs/heads/main\n");
		const before = await ProjectMemoryStore.open(f.home, f.previous);
		await before.apply({ type: "save", text: "Keep the confirmed repository decision." });
		await fs.rename(f.previous, f.current);
		await registerWorkspaceMove(f.home, f.previous, f.current);
		const nested = path.join(f.current, "nested");
		await fs.mkdir(nested);
		const sameRepository = await ProjectMemoryStore.open(f.home, nested);
		expect((await sameRepository.read()).entries.map(entry => entry.text)).toEqual([
			"Keep the confirmed repository decision.",
		]);
	} finally {
		await f.close();
	}
});

test("a registered workspace move can read, replace and clear the original preset binding", async () => {
	const f = await fixture();
	try {
		await setPresetDefault(f.home, f.previous, "workspace", "legacy");
		await fs.rename(f.previous, f.current);
		await registerWorkspaceMove(f.home, f.previous, f.current);
		const expectedCwd = process.platform === "win32" ? f.current.toLowerCase() : f.current;
		expect(await presetDefaults(f.home, f.current)).toMatchObject({ cwd: expectedCwd, workspace: "legacy" });
		expect(await launchPreset(f.home, f.current, {})).toBe("legacy");
		await setPresetDefault(f.home, f.current, "workspace");
		expect((await presetDefaults(f.home, f.current)).workspace).toBeUndefined();
		await setPresetDefault(f.home, f.current, "workspace", "legacy");
		expect(await launchPreset(f.home, f.current, {})).toBe("legacy");
	} finally {
		await f.close();
	}
});

test("concurrent registrations keep both workspaces without mapping an unregistered subdirectory", async () => {
	const f = await fixture();
	try {
		const nestedPrevious = path.join(f.previous, "nested-old");
		const nestedCurrent = path.join(f.current, "nested-new");
		const unregisteredPrevious = path.join(f.previous, "unregistered");
		const unregisteredCurrent = path.join(f.current, "unregistered");
		await fs.mkdir(nestedPrevious);
		await fs.mkdir(unregisteredPrevious);
		const original = await ProjectStore.open(f.home, f.previous);
		const nested = await ProjectStore.open(f.home, nestedPrevious);
		const unregistered = await ProjectStore.open(f.home, unregisteredPrevious);
		await fs.rename(f.previous, f.current);
		await fs.rename(path.join(f.current, "nested-old"), nestedCurrent);
		await Promise.all([
			registerWorkspaceMove(f.home, f.previous, f.current),
			registerWorkspaceMove(f.home, nestedPrevious, nestedCurrent),
		]);
		await registerWorkspaceMove(f.home, f.previous, f.current);
		const other = path.join(f.root, "other");
		await fs.mkdir(other);
		await expect(registerWorkspaceMove(f.home, f.previous, other)).rejects.toThrow(/已有其他/);
		expect((await ProjectStore.open(f.home, f.current)).projectId).toBe(original.projectId);
		expect((await ProjectStore.open(f.home, nestedCurrent)).projectId).toBe(nested.projectId);
		expect((await ProjectStore.open(f.home, unregisteredCurrent)).projectId).not.toBe(unregistered.projectId);
	} finally {
		await f.close();
	}
});

test("registration refuses to hide the destination's existing project data", async () => {
	const f = await fixture();
	try {
		await fs.rename(f.previous, f.current);
		const destination = await ProjectStore.open(f.home, f.current);
		const saved = await destination.apply({ type: "create", title: "Independent destination task" }, 0);
		await expect(validateWorkspaceMove(f.home, f.previous, f.current)).rejects.toThrow(/新工作区已有/);
		await expect(registerWorkspaceMove(f.home, f.previous, f.current)).rejects.toThrow(/新工作区已有/);
		expect(await (await ProjectStore.open(f.home, f.current)).read()).toEqual(saved);
	} finally {
		await f.close();
	}
});

test("resumed history cannot undo into an unrelated project recreated at the old path", async () => {
	const f = await fixture();
	try {
		const id = "moved-session";
		const originalPath = path.join(f.previous, "config.txt");
		const journal = new ChangeJournal(sessionStateDirectory(f.home, id), f.previous);
		await Bun.write(originalPath, "before");
		await journal.capture("old", originalPath, () => Bun.write(originalPath, "after"));
		const change = journal.latestTurn()[0];
		await journal.close();
		await fs.rename(f.previous, f.current);
		await registerWorkspaceMove(f.home, f.previous, f.current);
		await Bun.write(originalPath, "after");
		const policy = new Policy(f.current, { readRoots: [], writeRoots: [f.previous], allowNetwork: false });
		const runtime = await openSessionRuntime(f.home, f.current, id, await loadConfig(f.home), false, policy);
		try {
			expect(runtime.journal.diff(change.id)).toContain("-before");
			await expect(runtime.journal.restore(change.id)).rejects.toThrow(/搬移前的目录/);
			expect(await Bun.file(originalPath).text()).toBe("after");
			const movedPath = path.join(f.current, "config.txt");
			await runtime.journal.capture("new", movedPath, () => Bun.write(movedPath, "new edit"));
			await runtime.journal.restore(runtime.journal.latestTurn()[0].id);
			expect(await Bun.file(movedPath).text()).toBe("after");
		} finally {
			await closeSessionRuntime(runtime);
		}
	} finally {
		await f.close();
	}
});
