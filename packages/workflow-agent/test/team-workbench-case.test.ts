import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { CaseService } from "../src/collaboration/cases";
import { runTeamHumanCommand } from "../src/collaboration/human-command";
import { defaultConfig } from "../src/config/config";
import { Policy } from "../src/policy/policy";
import { ProjectMemoryStore } from "../src/project/memory";
import { closeSessionRuntime, openSessionRuntime } from "../src/runtime/session-state";
import type { RunState } from "../src/runtime/state";

test("a trusted human can resolve a persistent dispute without granting operation approval", async () => {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "my-agent-team-case-")));
	const home = path.join(root, "home");
	const cwd = path.join(root, "workspace");
	const pendingFile = path.join(cwd, "pending.txt");
	await Bun.write(pendingFile, "original");
	const config = defaultConfig();
	const policy = new Policy(cwd, config.permissions);
	policy.setApprover(async () => "deny");
	const runtime = await openSessionRuntime(home, cwd, "dispute", config, false, policy, true);
	try {
		const state: RunState = {
			...runtime,
			home,
			cwd,
			config,
			policy,
			projectMemory: await ProjectMemoryStore.open(home, cwd),
			light: false,
			turn: "turn",
			resources: { entries: [], instructions: [], skills: [], selectedContext: "", systemPrompt: "", signature: "" },
		};
		const team = runtime.team!;
		const cases = new CaseService(team, () => state);
		team.cases = cases;
		team.setRunner(async () => ({ output: "reviewed", requests: 1, tokens: 0, cost: 0 }));
		team.noteObjective("Check conflicting proposals");
		const left = team.spawn("root", { role: "reviewer", name: "Left", task: "Read first proposal" }, state.turn);
		const right = team.spawn("root", { role: "reviewer", name: "Right", task: "Read second proposal" }, state.turn);
		await team.wait("root");
		const item = await cases.open("root", "Which proposal preserves recovery?", [left.id, right.id], ["pending.txt"]);
		team.noteObjective("Continue the discussion");
		await expect(
			state.journal.capture(state.turn, pendingFile, () => Bun.write(pendingFile, "changed")),
		).rejects.toThrow(/尚未解决/);
		expect(await Bun.file(pendingFile).text()).toBe("original");
		expect(runTeamHumanCommand(state, "list")).toContain(item.id);
		expect(JSON.parse(runTeamHumanCommand(state, `read ${item.id}`))).toMatchObject({
			id: item.id,
			status: "open",
			question: "Which proposal preserves recovery?",
		});
		runTeamHumanCommand(state, `resolve ${item.id} B Keep the recoverable proposal`);
		expect(JSON.parse(runTeamHumanCommand(state, `read ${item.id}`))).toMatchObject({
			status: "decided",
			decision: { by: "user", verdict: "B", reason: "Keep the recoverable proposal" },
		});
		expect(runTeamHumanCommand(state, "list")).not.toContain(item.id);
		await expect(state.jobs.start("printf fixture")).rejects.toThrow(/未获得本次请求的授权/);
	} finally {
		await closeSessionRuntime(runtime);
		await fs.rm(root, { recursive: true, force: true });
	}
});
