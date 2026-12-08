import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ProjectMemoryStore } from "../src/project/memory";
import { fixture, HOST_TEST_TIMEOUT } from "./helpers";

test("switching capture modes routes new suggestions without releasing older pending entries", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "my-agent-memory-"));
	try {
		const workspace = path.join(home, "workspace");
		await fs.mkdir(workspace);
		const appHome = path.join(home, "agent");
		const memory = await ProjectMemoryStore.open(appHome, workspace);
		const source = { sessionId: "session-a", presetId: "local" };
		await memory.suggest("Review this decision before reusing it.", source);
		const pending = (await memory.read()).pending[0]!;
		await memory.apply({ type: "setMode", mode: "manual" }, 0);
		expect(await memory.suggest("Do not retain this suggestion.", source)).toBe("skipped");
		await memory.apply({ type: "save", text: "A lesson the user explicitly chose." });
		await memory.apply({ type: "setMode", mode: "auto" });
		const reopened = await ProjectMemoryStore.open(appHome, workspace);
		expect(await reopened.suggest("Keep this verified lesson.", source)).toBe("saved");
		let snapshot = await reopened.read();
		expect(snapshot.pending.map(entry => entry.id)).toEqual([pending.id]);
		expect(await memory.recall("decision")).toEqual([]);
		expect(snapshot.entries.map(entry => entry.text)).toEqual([
			"Keep this verified lesson.",
			"A lesson the user explicitly chose.",
		]);
		await reopened.apply({ type: "approve", id: pending.id });
		snapshot = await memory.read();
		expect(snapshot.pending).toEqual([]);
		expect(snapshot.entries.find(entry => entry.id === pending.id)?.source).toEqual(source);
		expect((await memory.recall("decision")).map(entry => entry.id)).toEqual([pending.id]);
		expect(await fs.readdir(workspace)).toEqual([]);
	} finally {
		await fs.rm(home, { recursive: true, force: true });
	}
});

test("linked Git worktrees share project memory while unrelated workspaces stay isolated", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "my-agent-memory-git-"));
	try {
		const workspace = path.join(root, "repo");
		const linked = path.join(root, "linked");
		const other = path.join(root, "other");
		const appHome = path.join(root, "app");
		await fs.mkdir(workspace);
		await fs.mkdir(other);
		const git = (...args: string[]): string => {
			const run = Bun.spawnSync(["git", ...args], { cwd: workspace, stdout: "pipe", stderr: "pipe" });
			if (run.exitCode !== 0) throw new Error(run.stderr.toString());
			return run.stdout.toString().trim();
		};
		git("init", "-b", "main");
		git(
			"-c",
			"user.name=Memory fixture",
			"-c",
			"user.email=memory@example.test",
			"-c",
			"core.hooksPath=.",
			"commit",
			"--allow-empty",
			"-m",
			"fixture",
		);
		git("worktree", "add", "--detach", linked, "HEAD");
		const first = await ProjectMemoryStore.open(appHome, workspace);
		await first.apply({ type: "setMode", mode: "auto" });
		const sameRepo = await ProjectMemoryStore.open(appHome, linked);
		await sameRepo.apply({ type: "save", text: "Verified against a local fixture." });
		const unrelated = await ProjectMemoryStore.open(appHome, other);
		expect((await first.read()).entries[0]?.text).toBe("Verified against a local fixture.");
		expect((await sameRepo.read()).mode).toBe("auto");
		expect((await unrelated.read()).entries).toEqual([]);
		await fs.copyFile(path.join(linked, ".git"), path.join(other, ".git"));
		expect((await (await ProjectMemoryStore.open(appHome, other)).read()).entries).toEqual([]);
		expect(git("status", "--porcelain")).toBe("");
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test(
	"the work Agent proposes against the saved mode and searches only approved project memories",
	async () => {
		const f = await fixture();
		try {
			const memory = await ProjectMemoryStore.open(f.home, f.cwd);
			const note = "The upgrade fixture requires an empty output directory.";
			f.callTools([{ name: "project_memory", arguments: { operation: "suggest", text: note } }]);
			await memory.apply({ type: "setMode", mode: "auto" });
			const plan = await f.run({ plan: true, workbench: true });
			expect(plan.code, plan.stderr).toBe(0);
			expect((await memory.read()).entries).toEqual([]);
			await memory.apply({ type: "setMode", mode: "review" });
			const suggested = await f.run({ workbench: true });
			expect(suggested.code, suggested.stderr).toBe(0);
			const pending = (await memory.read()).pending[0]!;
			expect(pending.source?.sessionId).toBe(suggested.result.stateSessionId);
			expect(await memory.recall("upgrade")).toEqual([]);
			await memory.apply({ type: "approve", id: pending.id });
			f.callTools([{ name: "project_memory", arguments: { operation: "search", query: "upgrade" } }]);
			const recalled = await f.run({ workbench: true });
			expect(recalled.code, recalled.stderr).toBe(0);
			const message = recalled.result.messages.find(
				(item: { role: string; toolName?: string }) =>
					item.role === "toolResult" && item.toolName === "project_memory",
			);
			expect(JSON.stringify(message)).toContain(note);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);
