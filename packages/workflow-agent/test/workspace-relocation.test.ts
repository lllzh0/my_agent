import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { tryAcquireSessionLease } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TeamStore } from "../src/collaboration/store";
import { listSessions, workspaceSessionRoot } from "../src/gui/history";
import { relocateWorkspaceSessions } from "../src/runtime/workspace-relocation";
import { fixture, HOST_TEST_TIMEOUT } from "./helpers";

test(
	"moving a workspace keeps a preset transcript visible and resumable without editing its messages",
	async () => {
		const f = await fixture();
		try {
			const from = path.join(f.cwd, "old");
			const to = path.join(f.cwd, "new");
			await fs.mkdir(from);
			await Bun.write(path.join(from, "instructions.md"), "Review the test.");
			await Bun.write(
				path.join(f.home, "presets", "example", "preset.json"),
				JSON.stringify({
					version: 1,
					id: "example",
					name: "Example",
					mode: "agent",
					tools: [],
					mcpServers: [],
					resources: {
						instructions: [{ base: "workspace", path: "instructions.md" }],
						skills: [],
						appendSystem: [],
					},
				}),
			);
			const created = await f.run({ cwd: from, preset: "example", promptsBefore: ["Old conversation"] });
			expect(created.code, created.stderr).toBe(0);
			const sessionFile: string = created.result.sessionFile;
			const sessionId: string = created.result.stateSessionId;
			const configFile = path.join(f.home, "config.json");
			const manifestFile = path.join(f.home, "state", sessionId, "manifest.json");
			const source = await Bun.file(sessionFile).text();
			const manifest = await Bun.file(manifestFile).text();
			const config = await Bun.file(configFile).text();
			await fs.rename(from, to);
			const canonicalTo = await fs.realpath(to);
			const options = { home: f.home, from: path.join(path.dirname(canonicalTo), "old"), to };
			const history = workspaceSessionRoot(await fs.realpath(f.home), canonicalTo, "example");
			expect(await listSessions(history, "example")).toEqual([]);
			const dryRun = await relocateWorkspaceSessions({ ...options, dryRun: true });
			expect(dryRun.sessions).toMatchObject([{ sessionId, status: "planned" }]);
			expect(await Bun.file(sessionFile).text()).toBe(source);
			expect(await Bun.file(manifestFile).text()).toBe(manifest);
			const moved = await relocateWorkspaceSessions(options);
			expect(moved.sessions).toMatchObject([{ sessionId, status: "migrated" }]);
			const backup = moved.sessions[0]!.backupDirectory!;
			expect(await Bun.file(path.join(backup, "session.jsonl")).text()).toBe(source);
			expect(await Bun.file(path.join(backup, "manifest.json")).text()).toBe(manifest);
			expect(await Bun.file(configFile).text()).toBe(config);
			expect((await listSessions(history, "example")).map(info => info.key.sessionId)).toEqual([sessionId]);
			const journal = await Bun.file(sessionFile).text();
			const headerIndex = source.split("\n").findIndex(line => line.includes('"type":"session"'));
			const lines = source.split("\n");
			const changedLines = journal.split("\n");
			const relocatedHeader = JSON.parse(changedLines[headerIndex]!);
			expect(relocatedHeader).toEqual({ ...JSON.parse(lines[headerIndex]!), cwd: canonicalTo });
			expect(changedLines.filter((_, index) => index !== headerIndex)).toEqual(
				lines.filter((_, index) => index !== headerIndex),
			);
			expect((await relocateWorkspaceSessions(options)).sessions).toEqual([]);
			// Re-create the interrupted commit state: the new header is in
			// place and the original manifest has yet to be replaced.
			await Bun.write(manifestFile, manifest);
			expect(await listSessions(history, "example")).toEqual([]);
			expect((await relocateWorkspaceSessions(options)).sessions).toMatchObject([
				{ sessionId, status: "migrated", backupDirectory: backup },
			]);
			expect(await Bun.file(sessionFile).text()).toBe(journal);
			const restored = await f.run({
				cwd: to,
				preset: "example",
				resume: sessionFile,
				action: "commands",
				commands: [],
			});
			expect(restored.code, restored.stderr).toBe(0);
			expect(restored.result.stateSessionId).toBe(sessionId);
			expect(JSON.stringify(restored.result.messages)).toContain("Old conversation");
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"the relocation launcher respects a named preset writer in a separate process",
	async () => {
		const f = await fixture();
		const children: { kill(): void; exited: Promise<number> }[] = [];
		try {
			const from = path.join(f.cwd, "old");
			const to = path.join(f.cwd, "new");
			await fs.mkdir(from);
			const created = await f.run({ cwd: from, preset: "chat", action: "commands", commands: [] });
			expect(created.code, created.stderr).toBe(0);
			const sessionId: string = created.result.stateSessionId;
			const sessionFile: string = created.result.sessionFile;
			const before = await Bun.file(sessionFile).text();
			const home = await fs.realpath(f.home);
			const configRoot = path.join(home, "omp", "presets", "chat");
			const env = {
				...process.env,
				PI_TEST_SESSION_OWNERS_DIR: undefined,
				XDG_STATE_HOME: undefined,
				OMP_PROFILE: "",
				PI_PROFILE: "",
			};
			const holder = Bun.spawn(
				[
					process.execPath,
					"--no-env-file",
					"-e",
					`
						import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
						const lease = new FileSessionStorage().claimSession(
							process.env.RELOCATION_TEST_SESSION_ID, process.env.RELOCATION_TEST_SESSION_FILE,
						);
						if (!lease) throw new Error("fixture lease unavailable");
						console.log("ready");
						await new Response(Bun.stdin.stream()).text();
						lease();
					`,
				],
				{
					cwd: import.meta.dir,
					env: {
						...env,
						PI_CONFIG_DIR: path.relative(os.homedir(), configRoot),
						PI_CODING_AGENT_DIR: path.join(configRoot, "agent"),
						RELOCATION_TEST_SESSION_ID: sessionId,
						RELOCATION_TEST_SESSION_FILE: sessionFile,
					},
					stdin: "pipe",
					stdout: "pipe",
					stderr: "inherit",
				},
			);
			children.push(holder);
			const signal = holder.stdout.getReader();
			const ready = await signal.read();
			signal.releaseLock();
			expect(
				Buffer.from(ready.value ?? [])
					.toString()
					.trim(),
			).toBe("ready");
			await fs.rename(from, to);
			const moving = Bun.spawn(
				[
					process.execPath,
					"--no-env-file",
					path.join(import.meta.dir, "../src/launcher.ts"),
					"relocate-workspace",
					"--home",
					home,
					"--from",
					from,
					"--cwd",
					to,
				],
				{ cwd: f.cwd, env, stdout: "pipe", stderr: "pipe" },
			);
			children.push(moving);
			const [code, stdout, stderr] = await Promise.all([moving.exited, moving.stdout.text(), moving.stderr.text()]);
			expect(code, stderr || stdout).toBe(1);
			expect(JSON.parse(stdout).sessions).toMatchObject([
				{ sessionId, status: "skipped", reason: "session-in-use" },
			]);
			expect(await Bun.file(sessionFile).text()).toBe(before);
			holder.stdin.end();
			expect(await holder.exited).toBe(0);
		} finally {
			for (const child of children) child.kill();
			await Promise.all(children.map(child => child.exited));
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"moving a session with a scoped unresolved dispute is refused even in history-only mode",
	async () => {
		const f = await fixture();
		try {
			const from = path.join(f.cwd, "old");
			const to = path.join(f.cwd, "new");
			await fs.mkdir(from);
			const recorded = await fs.realpath(from);
			const created = await f.run({ cwd: from, action: "commands", commands: [] });
			expect(created.code, created.stderr).toBe(0);
			const sessionId: string = created.result.stateSessionId;
			const sessionFile: string = created.result.sessionFile;
			const before = await Bun.file(sessionFile).text();
			const stateDir = path.join(f.home, "state", sessionId);
			const store = await TeamStore.open(stateDir);
			try {
				store.putDispute({
					id: "unresolved",
					groupId: "team",
					question: "Which contents belong in this file?",
					objective: "Resolve the change",
					parties: ["left", "right"],
					labels: ["left", "right"],
					scope: [path.join(recorded, "blocked.txt")],
					positions: {},
					status: "open",
					attempts: 0,
					packetHashes: [],
					createdAt: new Date().toISOString(),
				});
			} finally {
				store.close();
			}
			const db = Bun.file(path.join(stateDir, "collaboration.sqlite"));
			const original = await db.bytes();
			await fs.rename(from, to);
			const options = { home: f.home, from: recorded, to, preserveIncompatibleHistory: true };
			for (const dryRun of [true, false])
				expect((await relocateWorkspaceSessions({ ...options, dryRun })).sessions).toMatchObject([
					{ sessionId, status: "skipped", reason: "unresolved-dispute" },
				]);
			expect(await Bun.file(sessionFile).text()).toBe(before);
			expect(await db.bytes()).toEqual(original);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"moving a workspace refuses a held session and refuses an unrelated configuration change",
	async () => {
		const f = await fixture();
		try {
			const from = path.join(f.cwd, "old");
			const to = path.join(f.cwd, "new");
			await fs.mkdir(from);
			const recorded = await fs.realpath(from);
			const created = await f.run({ cwd: from, action: "commands", commands: [] });
			expect(created.code, created.stderr).toBe(0);
			const sessionFile: string = created.result.sessionFile;
			const sessionId: string = created.result.stateSessionId;
			const source = await Bun.file(sessionFile).text();
			const manifestFile = path.join(f.home, "state", sessionId, "manifest.json");
			const manifest = await Bun.file(manifestFile).text();
			const options = { home: f.home, from: recorded, to };
			await fs.rename(from, to);
			const lease = tryAcquireSessionLease(sessionId);
			expect(lease).not.toBeNull();
			try {
				expect((await relocateWorkspaceSessions(options)).sessions).toMatchObject([
					{ sessionId, status: "skipped", reason: "session-in-use" },
				]);
			} finally {
				lease?.release();
			}
			await Bun.write(
				path.join(f.home, "config.json"),
				JSON.stringify({ ...f.config, search: { ...f.config.search, maxResults: 3 } }),
			);
			expect((await relocateWorkspaceSessions(options)).sessions).toMatchObject([
				{ sessionId, status: "skipped", reason: "configuration-mismatch" },
			]);
			expect(await Bun.file(sessionFile).text()).toBe(source);
			expect(await Bun.file(manifestFile).text()).toBe(manifest);
			const historyOnly = await relocateWorkspaceSessions({ ...options, preserveIncompatibleHistory: true });
			expect(historyOnly.sessions).toMatchObject([
				{ sessionId, status: "migrated", reason: "configuration-mismatch-preserved" },
			]);
			const relocated = await Bun.file(manifestFile).json();
			expect(relocated.cwd).toBe(await fs.realpath(to));
			expect(relocated.signature).toBe(JSON.parse(manifest).signature);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);
