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

function wireHasCode(request: { tools?: { function: { name: string } }[] }): boolean {
	return request.tools?.some(tool => tool.function.name === "code_run") ?? false;
}

const batchedRead = `const page = await tool.find({ pattern: "*.txt" }); return await tool.read({ path: page.matches[0].path });`;

test(
	"auto is offered on the first request and after discovery, then closes for the rest of that input",
	async () => {
		const f = await fixture();
		try {
			await Bun.write(path.join(f.cwd, "evidence.txt"), "AUTO_BATCH_EVIDENCE");
			const offered: boolean[] = [];
			f.respond(request => {
				offered.push(wireHasCode(request));
				if (offered.length === 1) return { call: { name: "find", arguments: { pattern: "*.txt" } } };
				if (offered.length === 2) return { call: { name: "code_run", arguments: { script: batchedRead } } };
				return { text: "done" };
			});
			const r = await f.run({
				preset: "bare",
				action: "commands",
				commands: ["/code-mode auto"],
				promptAfterCommands: "Check all matching files.",
			});
			expect(r.code, r.stderr).toBe(0);
			expect(offered).toEqual([true, true, false]);
			expect(JSON.stringify(f.requests[2].messages.filter(m => m.role === "tool"))).toContain("AUTO_BATCH_EVIDENCE");
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"auto permits one retry after an empty script failure and withholds the tool on later retries",
	async () => {
		const f = await fixture();
		try {
			const offered: boolean[] = [];
			f.respond(request => {
				offered.push(wireHasCode(request));
				if (offered.length <= 2) return { call: { name: "code_run", arguments: { script: "const = ;" } } };
				return { text: "done" };
			});
			const r = await f.run({
				preset: "bare",
				action: "commands",
				commands: ["/code-mode auto"],
				promptAfterCommands: "Check related files.",
			});
			expect(r.code, r.stderr).toBe(0);
			expect(offered).toEqual([true, true, false]);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"auto retains partial evidence at its compact output bound and gives the next user prompt a fresh batch",
	async () => {
		const f = await fixture();
		try {
			const offered: boolean[] = [];
			f.respond(request => {
				offered.push(wireHasCode(request));
				if (offered.length === 1)
					return {
						call: {
							name: "code_run",
							arguments: { script: `return "EARLY_EVIDENCE " + "中".repeat(2000) + " LATE_EVIDENCE";` },
						},
					};
				return { text: "done" };
			});
			await Bun.write(
				path.join(f.home, "presets/code/preset.json"),
				JSON.stringify({ ...builtinPreset("bare"), id: "code", name: "Code", codeMode: "auto" }),
			);
			const r = await f.run({
				preset: "code",
				action: "commands",
				promptsBefore: ["Gather evidence", "Follow-up user request"],
			});
			expect(r.code, r.stderr).toBe(0);
			expect(offered).toEqual([true, false, true]);
			const content = JSON.stringify(f.requests[1].messages.filter(m => m.role === "tool"));
			expect(content).toContain("EARLY_EVIDENCE");
			expect(content).toContain("4 KiB");
			expect(content).not.toContain("LATE_EVIDENCE");
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"auto withholds late scripts after a direct file read and rejects a stale tool call",
	async () => {
		const f = await fixture();
		try {
			await Bun.write(path.join(f.cwd, "evidence.txt"), "TEST_DIRECT_READ_ONLY");
			const offered: boolean[] = [];
			f.respond(request => {
				offered.push(wireHasCode(request));
				if (offered.length === 1) return { call: { name: "read", arguments: { path: "evidence.txt" } } };
				if (offered.length === 2)
					return { call: { name: "code_run", arguments: { script: `return "STALE_SCRIPT_RAN";` } } };
				return { text: "done" };
			});
			const r = await f.run({
				preset: "bare",
				action: "commands",
				commands: ["/code-mode auto"],
				promptAfterCommands: "Read evidence.txt.",
			});
			expect(r.code, r.stderr).toBe(0);
			expect(offered).toEqual([true, false, false]);
			const results = JSON.stringify(f.requests[2].messages.filter(m => m.role === "tool"));
			expect(results).toContain("TEST_DIRECT_READ_ONLY");
			expect(results).not.toContain("STALE_SCRIPT_RAN");
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"manual Code Mode keeps the larger output budget and stays available after a completed script",
	async () => {
		const f = await fixture();
		try {
			const offered: boolean[] = [];
			f.respond(request => {
				offered.push(wireHasCode(request));
				if (offered.length === 1)
					return {
						call: { name: "code_run", arguments: { script: `return "x".repeat(6000) + " MANUAL_EVIDENCE";` } },
					};
				return { text: "done" };
			});
			const r = await f.run({
				preset: "bare",
				action: "commands",
				commands: ["/code-mode on"],
				promptAfterCommands: "Return the script result.",
			});
			expect(r.code, r.stderr).toBe(0);
			expect(offered).toEqual([true, true]);
			expect(JSON.stringify(f.requests[1].messages.filter(m => m.role === "tool"))).toContain("MANUAL_EVIDENCE");
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"auto bounds the evidence sent to the model even when redaction expands it",
	async () => {
		const f = await fixture();
		try {
			const marker = "REDACTION_EVIDENCE ";
			f.callTool("code_run", { script: `return "${marker}" + "sk-a ".repeat(700) + " EXPANDED_END";` });
			const r = await f.run({
				preset: "bare",
				action: "commands",
				commands: ["/code-mode auto"],
				promptAfterCommands: "Gather compact evidence.",
			});
			expect(r.code, r.stderr).toBe(0);
			const result = f.requests[1].messages.find(message => message.role === "tool")?.content;
			expect(typeof result).toBe("string");
			const text = result as string;
			expect(text).toContain(marker);
			expect(text).toContain("[REDACTED]");
			expect(text).toContain("4 KiB");
			expect(text).not.toContain("EXPANDED_END");
			expect(Buffer.byteLength(text.slice(text.indexOf(marker)))).toBeLessThanOrEqual(4096);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

const emptyTemplateLookup = `return await tool.find({ glob: "template-*-ts" });`;
const templateManifestBatch = `
	const {matches} = await tool.find({glob: "template-*-ts/package.json"});
	return Promise.all(matches.map(async ({path}) => JSON.parse(await tool.read({path})).scripts.build));
`;

for (const variant of ["direct correction", "ordinary discovery then correction", "second empty lookup"] as const) {
	test(
		`auto keeps one batch after an empty template lookup: ${variant}`,
		async () => {
			const f = await fixture();
			try {
				await Bun.write(
					path.join(f.cwd, "template-demo-ts/package.json"),
					JSON.stringify({ scripts: { build: "AUTO_BATCH_BUILD" } }),
				);
				const offered: boolean[] = [];
				const corrected = variant === "ordinary discovery then correction" ? 3 : 2;
				f.respond(request => {
					offered.push(wireHasCode(request));
					if (offered.length === 1)
						return { call: { name: "code_run", arguments: { script: emptyTemplateLookup } } };
					if (offered.length === 2 && corrected === 3)
						return { call: { name: "find", arguments: { glob: "template-*-ts/package.json" } } };
					if (offered.length === corrected && wireHasCode(request)) {
						const script = variant === "second empty lookup" ? emptyTemplateLookup : templateManifestBatch;
						return { call: { name: "code_run", arguments: { script } } };
					}
					return { text: "done" };
				});
				const r = await f.run({
					preset: "bare",
					action: "commands",
					commands: ["/code-mode auto"],
					promptAfterCommands: "Check the build script of each TypeScript template.",
				});
				expect(r.code, r.stderr).toBe(0);
				expect(offered).toEqual(corrected === 3 ? [true, true, true, false] : [true, true, false]);
				const first = f.requests[1].messages.find(message => message.role === "tool")?.content as string;
				expect(first).toContain('"matches":[]');
				expect(first).toContain("没有匹配");
				const results = JSON.stringify(f.requests.at(-1)?.messages.filter(message => message.role === "tool"));
				if (variant === "second empty lookup") expect(results).not.toContain("AUTO_BATCH_BUILD");
				else expect(results).toContain("AUTO_BATCH_BUILD");
			} finally {
				await f.close();
			}
		},
		HOST_TEST_TIMEOUT,
	);
}
