import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { builtinPreset } from "../src/presets/presets";
import { fixture, HOST_TEST_TIMEOUT } from "./helpers";

test(
	"TUI commands control code_run on the model wire and a new session returns to the preset default",
	async () => {
		const f = await fixture();
		try {
			const r = await f.run({
				action: "commands",
				preset: "bare",
				promptsBefore: ["CODE_MODE_BEFORE"],
				commands: ["/code-mode auto"],
				promptAfterCommands: "CODE_MODE_AFTER",
			});
			expect(r.code, r.stderr).toBe(0);
			expect(f.requests[0].tools?.map(tool => tool.function.name)).not.toContain("code_run");
			expect(f.requests[1].tools?.map(tool => tool.function.name)).toContain("code_run");
			const fresh = await f.run({
				action: "commands",
				preset: "bare",
				commands: ["/code-mode on", "/new"],
				promptAfterCommands: "CODE_MODE_NEW",
			});
			expect(fresh.code, fresh.stderr).toBe(0);
			expect(f.requests.at(-1)?.tools?.map(tool => tool.function.name)).not.toContain("code_run");
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"preset Code Mode reuses real read and keeps disabled tools and credential paths outside the bridge",
	async () => {
		const f = await fixture();
		try {
			await Bun.write(
				path.join(f.home, "presets/code/preset.json"),
				JSON.stringify({
					...builtinPreset("bare"),
					id: "code",
					name: "Code",
					tools: ["read"],
					codeMode: "auto",
				}),
			);
			await Bun.write(path.join(f.cwd, "good.txt"), "OTHER_LINE\r\nVISIBLE_LINE\r\nANOTHER_LINE\r\n");
			await Bun.write(path.join(f.cwd, "binary.dat"), Uint8Array.of(65, 0, 255));
			await Bun.write(path.join(f.cwd, ".env.local"), "CREDENTIAL_MUST_STAY_LOCAL");
			await Bun.write(path.join(f.root, "external.txt"), "OUTSIDE_WORKSPACE_MUST_STAY_LOCAL");
			if (process.platform !== "win32")
				await fs.symlink(path.join(f.root, "external.txt"), path.join(f.cwd, "alias.txt"));
			f.callTool("code_run", {
				script: `
			const failures = [];
			for (const path of [".env.local", "../external.txt", "binary.dat"${process.platform !== "win32" ? ', "alias.txt"' : ""}]) {
				try { emit(await tool.read({ path })); } catch { failures.push(path); }
			}
			return { keys: Object.keys(tool), failures, text: await tool.read({ path: "good.txt", offset: 2, limit: 1 }) };
		`,
			});
			const r = await f.run({ preset: "code", action: "submit", command: "Check selected files" });
			expect(r.code, r.stderr).toBe(0);
			const evidence = JSON.stringify(f.requests.at(-1)?.messages.filter(msg => msg.role === "tool"));
			expect(evidence).toContain("VISIBLE_LINE");
			expect(evidence).toContain("binary.dat");
			expect(evidence).not.toContain("OTHER_LINE");
			expect(evidence).toContain("../external.txt");
			expect(evidence).toContain(".env.local");
			expect(evidence).not.toContain("CREDENTIAL_MUST_STAY_LOCAL");
			expect(evidence).not.toContain("OUTSIDE_WORKSPACE_MUST_STAY_LOCAL");
			expect(evidence).not.toContain("grep");
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"changing a preset's Code Mode default keeps its saved conversations resumable",
	async () => {
		const f = await fixture();
		try {
			const file = path.join(f.home, "presets/code/preset.json");
			const preset = { ...builtinPreset("bare"), id: "code", name: "Code", tools: ["read"] };
			await Bun.write(file, JSON.stringify(preset));
			const first = await f.run({ preset: "code", action: "submit", command: "Saved before Code Mode" });
			expect(first.code, first.stderr).toBe(0);
			await Bun.write(file, JSON.stringify({ ...preset, codeMode: "auto" }));
			const resumed = await f.run({
				preset: "code",
				resume: first.result.sessionFile,
				action: "submit",
				command: "Resume with Code Mode",
			});
			expect(resumed.code, resumed.stderr).toBe(0);
			expect(resumed.result.stateSessionId).toBe(first.result.stateSessionId);
			expect(f.requests.at(-1)?.tools?.map(tool => tool.function.name)).toContain("code_run");
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);
