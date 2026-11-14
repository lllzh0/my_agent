import assert from "node:assert/strict";
import { test } from "bun:test";
import * as fs from "node:fs/promises";
const { mkdtemp, rm } = fs;
import * as os from "node:os";
const { tmpdir } = os;
import * as path from "node:path";
const { join } = path;
import { Process } from "@oh-my-pi/pi-natives";
import { Supervisor } from "../src/processes/supervisor.ts";
import { Policy } from "../src/policy/policy.ts";
import { executionEnvironment } from "../src/processes/environment";
import { quoteCommand } from "../src/processes/quote";

function writeMarkerCommand(file: string, contents = "marker"): string {
	return quoteCommand([
		process.execPath,
		"--no-env-file",
		"-e",
		"await Bun.write(Bun.argv[1], Bun.argv[2])",
		file,
		contents,
	]);
}

function startWindowsChild(): string {
	const exe = process.execPath.replaceAll("'", "''");
	return `$p=Start-Process -WindowStyle Hidden -FilePath '${exe}' -ArgumentList @('--no-env-file','-e','"setTimeout(()=>{},30000)"') -PassThru; Write-Output $p.Id`;
}

test("background processes return a task, provide incremental logs and cancel the command tree", async () => {
	const home = await mkdtemp(join(tmpdir(), "agent-jobs-"));
	const policy = new Policy(home, { readRoots: [], writeRoots: [], allowNetwork: false });
	policy.setApprover(async () => "once");
	const jobs = new Supervisor(home, home, policy, { wrap: async command => command, close: async () => {} });
	let descendant: Process | null = null;
	try {
		const command =
			process.platform === "win32" ? `${startWindowsChild()}; Start-Sleep -Seconds 30` : "sleep 30 & echo $!; wait";
		const job = await jobs.start(command, { timeoutMs: 20_000 });
		assert.equal(job.status, "running");
		for (let i = 0; i < 500 && !jobs.output(job.id).text.includes("\n"); i++) await Bun.sleep(10);
		const output = jobs.output(job.id, 0);
		assert.match(output.text.trim(), /^[1-9]\d*$/);
		descendant = Process.fromPid(Number(output.text.trim()));
		assert.ok(descendant);
		assert.equal(jobs.output(job.id, output.cursor).text, "");
		await jobs.stop(job.id);
		assert.equal(jobs.list()[0].status, "cancelled");
		assert.equal(await descendant.waitForExit({ timeoutMs: 2000 }), true);
		if (process.platform !== "win32") assert.throws(() => process.kill(-job.pid!, 0), /ESRCH/);
	} finally {
		await jobs.close();
		descendant?.killTree(9);
		await rm(home, { recursive: true, force: true });
	}
}, 15_000);

test("a failed isolation backend never runs an unwrapped command", async () => {
	const home = await mkdtemp(join(tmpdir(), "agent-no-fallback-"));
	const policy = new Policy(home, { readRoots: [], writeRoots: [], allowNetwork: false });
	policy.setApprover(async () => "once");
	const jobs = new Supervisor(home, home, policy, {
		wrap: async () => {
			throw new Error("sandbox unavailable");
		},
		close: async () => {},
	});
	try {
		await assert.rejects(jobs.start("echo escaped"), /sandbox unavailable/);
		assert.equal(jobs.list().length, 0);
	} finally {
		await jobs.close();
		await rm(home, { recursive: true, force: true });
	}
});

test("full access actually bypasses the isolation backend while retaining managed completion", async () => {
	const home = await mkdtemp(join(tmpdir(), "agent-full-job-"));
	const policy = new Policy(home, { readRoots: [], writeRoots: [], allowNetwork: false });
	policy.setApprovalMode("full");
	const jobs = new Supervisor(home, home, policy, {
		wrap: async () => {
			throw new Error("must not use sandbox in full mode");
		},
		close: async () => {},
	});
	const states: string[] = [];
	jobs.onJobsChanged = () => states.push(jobs.list()[0]!.status);
	try {
		const completed = await jobs.wait((await jobs.start(writeMarkerCommand("full.txt", "FULL_JOB_OK"))).id);
		assert.equal(completed.status, "succeeded", completed.log);
		assert.deepEqual(states, ["running", "succeeded"]);
		assert.equal(await Bun.file(join(home, "full.txt")).text(), "FULL_JOB_OK");
	} finally {
		await jobs.close();
		await rm(home, { recursive: true, force: true });
	}
});

test("command environment exposes only selected variable names except in explicit full access", () => {
	const name = "MY_AGENT_TEST_SELECTED_SETTING";
	const original = process.env[name];
	try {
		process.env[name] = "selected-value";
		assert.equal(executionEnvironment("/tmp/product")[name], undefined);
		assert.equal(executionEnvironment("/tmp/product", [name])[name], "selected-value");
		assert.equal(executionEnvironment("/tmp/product", [], true)[name], "selected-value");
	} finally {
		if (original === undefined) delete process.env[name];
		else process.env[name] = original;
	}
});

test("a mode change during sandbox preparation cannot start the previously authorized command", async () => {
	const home = await mkdtemp(join(tmpdir(), "agent-preparing-permission-"));
	const policy = new Policy(home, { readRoots: [], writeRoots: [], allowNetwork: false });
	policy.setApprover(async () => "once");
	const preparing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<string>();
	const jobs = new Supervisor(home, home, policy, {
		wrap: () => {
			preparing.resolve();
			return release.promise;
		},
		close: async () => {},
	});
	const command = writeMarkerCommand("forbidden.txt");
	const pending = jobs.start(command);
	try {
		await preparing.promise;
		policy.setApprovalMode("full");
		release.resolve(command);
		await assert.rejects(pending, /状态|变更/);
		assert.equal(await Bun.file(join(home, "forbidden.txt")).exists(), false);
	} finally {
		release.resolve("true");
		await pending.catch(() => undefined);
		await jobs.close();
		await rm(home, { recursive: true, force: true });
	}
});

test("cancelling a background launch while approval is pending prevents its process from starting", async () => {
	const home = await mkdtemp(join(tmpdir(), "agent-background-approval-"));
	const policy = new Policy(home, { readRoots: [], writeRoots: [], allowNetwork: false });
	const started = Promise.withResolvers<void>();
	const approval = Promise.withResolvers<"once">();
	const controller = new AbortController();
	policy.setApprover(() => {
		started.resolve();
		return approval.promise;
	});
	const jobs = new Supervisor(home, home, policy, { wrap: async command => command, close: async () => {} });
	const pending = jobs.start(writeMarkerCommand("cancelled.txt"), { startSignal: controller.signal });
	try {
		await started.promise;
		controller.abort(new Error("launch cancelled"));
		approval.resolve("once");
		await assert.rejects(pending, /cancel/);
		assert.equal(await Bun.file(join(home, "cancelled.txt")).exists(), false);
	} finally {
		approval.resolve("once");
		await pending.catch(() => undefined);
		await jobs.close();
		await rm(home, { recursive: true, force: true });
	}
});

test("revoking full access immediately after authorization cannot start a command under the new mode", async () => {
	const home = await mkdtemp(join(tmpdir(), "agent-revoked-start-"));
	const policy = new Policy(home, { readRoots: [], writeRoots: [], allowNetwork: false });
	policy.setApprovalMode("full");
	const jobs = new Supervisor(home, home, policy, { wrap: async command => command, close: async () => {} });
	const pending = jobs.start(writeMarkerCommand("marker.txt"));
	policy.setApprovalMode("manual");
	try {
		await assert.rejects(pending, /状态|变更/);
		assert.equal(await Bun.file(join(home, "marker.txt")).exists(), false);
	} finally {
		await pending.catch(() => undefined);
		await jobs.close();
		await rm(home, { recursive: true, force: true });
	}
});

test("a successful shell cannot leave background descendants running after its job completes", async () => {
	const home = await mkdtemp(join(tmpdir(), "agent-finished-descendant-"));
	const policy = new Policy(home, { readRoots: [], writeRoots: [], allowNetwork: false });
	policy.setApprover(async () => "once");
	const jobs = new Supervisor(home, home, policy, { wrap: async command => command, close: async () => {} });
	let descendant: Process | null = null;
	try {
		const command = process.platform === "win32" ? startWindowsChild() : "sleep 30 >/dev/null 2>&1 & echo $!";
		const job = await jobs.start(command);
		const result = await jobs.wait(job.id);
		assert.equal(result.status, "succeeded", result.log);
		assert.match(result.log.trim(), /^[1-9]\d*$/);
		descendant = Process.fromPid(Number(result.log.trim()));
		await jobs.close();
		if (descendant) assert.equal(await descendant.waitForExit({ timeoutMs: 2000 }), true);
	} finally {
		descendant?.killTree(9);
		await jobs.close();
		await rm(home, { recursive: true, force: true });
	}
}, 15_000);

test("closing while a command is preparing prevents it from starting after shutdown", async () => {
	const home = await mkdtemp(join(tmpdir(), "agent-closing-job-"));
	const policy = new Policy(home, { readRoots: [], writeRoots: [], allowNetwork: false });
	policy.setApprover(async () => "once");
	const preparing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<string>();
	const jobs = new Supervisor(home, home, policy, {
		wrap: () => {
			preparing.resolve();
			return release.promise;
		},
		close: async () => {},
	});
	const command = writeMarkerCommand("after-close.txt");
	const pending = jobs.start(command);
	try {
		await preparing.promise;
		await jobs.close();
		release.resolve(command);
		await assert.rejects(pending, /已关闭/);
		assert.equal(jobs.list().length, 0);
		assert.equal(await Bun.file(join(home, "after-close.txt")).exists(), false);
		await assert.rejects(jobs.start("echo another"), /已关闭/);
	} finally {
		release.resolve("true");
		await pending.catch(() => undefined);
		await jobs.close();
		await rm(home, { recursive: true, force: true });
	}
});

test("the four-command limit also counts requests waiting for approval", async () => {
	const home = await mkdtemp(join(tmpdir(), "agent-pending-jobs-"));
	const policy = new Policy(home, { readRoots: [], writeRoots: [], allowNetwork: false });
	const approval = Promise.withResolvers<"deny">();
	policy.setApprover(() => approval.promise);
	const jobs = new Supervisor(home, home, policy, { wrap: async command => command, close: async () => {} });
	const pending = Array.from({ length: 4 }, (_, index) => jobs.start(`echo ${index}`));
	const fifth = jobs.start("echo fifth");
	try {
		// Resolve approvals after the fifth request has had a chance to reject at capacity.
		approval.resolve("deny");
		await assert.rejects(fifth, /最多运行 4/);
		await Promise.allSettled(pending);
		assert.equal(jobs.list().length, 0);
	} finally {
		approval.resolve("deny");
		await Promise.allSettled([...pending, fifth]);
		await jobs.close();
		await rm(home, { recursive: true, force: true });
	}
});

test("entering plan mode during backend preparation prevents the approved command from spawning", async () => {
	const home = await mkdtemp(join(tmpdir(), "agent-preparing-plan-"));
	const policy = new Policy(home, { readRoots: [], writeRoots: [], allowNetwork: false });
	policy.setApprover(async () => "once");
	const preparing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<string>();
	const jobs = new Supervisor(home, home, policy, {
		wrap: () => {
			preparing.resolve();
			return release.promise;
		},
		close: async () => {},
	});
	const command = writeMarkerCommand("after-plan");
	const pending = jobs.start(command);
	try {
		await preparing.promise;
		policy.mode = "plan";
		release.resolve(command);
		await assert.rejects(pending, /计划模式/);
		assert.equal(jobs.list().length, 0);
		assert.equal(await Bun.file(join(home, "after-plan")).exists(), false);
	} finally {
		release.resolve("true");
		await pending.catch(() => undefined);
		await jobs.close();
		await rm(home, { recursive: true, force: true });
	}
});

test("timeout finishes even when a detached descendant keeps the output pipes open", async () => {
	const home = await mkdtemp(join(tmpdir(), "agent-detached-pipes-"));
	const policy = new Policy(home, { readRoots: [], writeRoots: [], allowNetwork: false });
	policy.setApprover(async () => "once");
	const jobs = new Supervisor(home, home, policy, { wrap: async command => command, close: async () => {} });
	let descendant: Process | null = null;
	try {
		const fixture = join(home, "hold-pipe.ts");
		const forkScript = join(home, "hold-pipe-fork.ps1");
		// On Unix the leaf leaves the process group, so a detached grandchild keeps
		// the pipes while escaping every group kill. On Windows every Bun-spawned
		// child dies with its Bun ancestor, so a PowerShell intermediate starts the
		// leaf via CreateProcess with inherited handles and then exits, leaving the
		// leaf's recorded parent pid outside the live tree that killTree walks.
		await Bun.write(
			forkScript,
			`
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = '${process.execPath.replaceAll("'", "''")}'
$psi.Arguments = '--no-env-file -e "await Bun.sleep(15000)"'
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$p = [System.Diagnostics.Process]::Start($psi)
Write-Output "leafpid=$($p.Id)"
`,
		);
		await Bun.write(
			fixture,
			`
			import { spawn } from "node:child_process";
			if (Bun.argv[2] === "fork") {
				if (process.platform === "win32") {
					const fork = Bun.spawn(
						["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ${JSON.stringify(forkScript)}],
						{ stdout: "inherit", stderr: "inherit", windowsHide: true },
					);
					if ((await fork.exited) !== 0) process.exit(1);
				} else {
					const leaf = spawn(process.execPath, ["--no-env-file", "-e", "await Bun.sleep(15000)"], {
						detached: true, stdio: "inherit", windowsHide: true,
					});
					console.log(leaf.pid);
					leaf.unref();
				}
			} else {
				const fork = Bun.spawn([process.execPath, "--no-env-file", import.meta.path, "fork"], {
					stdout: "inherit", stderr: "inherit", windowsHide: true,
				});
				if ((await fork.exited) !== 0) process.exit(1);
				console.log("ready");
				await Bun.sleep(15000);
			}
		`,
		);
		const command = quoteCommand([process.execPath, "--no-env-file", fixture]);
		const timeoutMs = process.platform === "win32" ? 5000 : 2000;
		const job = await jobs.start(command, { timeoutMs });
		for (let i = 0; i < timeoutMs / 10 && !jobs.output(job.id).text.includes("ready"); i++) await Bun.sleep(10);
		const output = jobs.output(job.id).text.trim();
		const pid = /^(?:leafpid=)?([1-9]\d*)/m.exec(output);
		if (pid) descendant = Process.fromPid(Number(pid[1]));
		assert.match(output, /^(?:leafpid=)?[1-9]\d*\r?\nready$/);
		assert.ok(descendant);
		const outcome = await Promise.race([jobs.wait(job.id), Bun.sleep(timeoutMs + 2000).then(() => undefined)]);
		assert.equal(outcome?.status, "timed_out");
		assert.ok(outcome?.endedAt);
		assert.match(outcome.log, /命令输出管道未关闭/);
	} finally {
		if (descendant) {
			descendant.killTree(9);
			// Termination is asynchronous on Windows; the leaf's cwd handle keeps
			// the temp home busy until the process object is actually signalled.
			await descendant.waitForExit({ timeoutMs: 2000 });
		}
		await jobs.close();
		await rm(home, { recursive: true, force: true });
	}
}, 15_000);

test("a literal Git command still runs only after a person grants metadata writes in auto mode", async () => {
	const home = await mkdtemp(join(tmpdir(), "agent-git-approval-"));
	const policy = new Policy(home, { readRoots: [], writeRoots: [], allowNetwork: false });
	let prompts = 0;
	policy.setApprover(async () => {
		prompts++;
		return "once";
	});
	policy.setApprovalMode("auto");
	policy.setReviewer(async () => ({ decision: "allow", risk: "low", reason: "routine command" }));
	const jobs = new Supervisor(home, home, policy, { wrap: async command => command, close: async () => {} });
	try {
		const job = await jobs.wait((await jobs.start("git --version", { gitWrite: true })).id);
		assert.equal(job.status, "succeeded");
		assert.equal(prompts, 1);
	} finally {
		await jobs.close();
		await rm(home, { recursive: true, force: true });
	}
});

for (const [syntax, command] of [
	["newline", "git --version\n/usr/bin/touch escaped.txt"],
	["double-quoted substitution", 'git --version "$(/usr/bin/touch escaped.txt)"'],
	["backtick substitution", "git --version `/usr/bin/touch escaped.txt`"],
] as const) {
	test(`Git metadata permission refuses ${syntax} before running any command`, async () => {
		const home = await mkdtemp(join(tmpdir(), "agent-git-syntax-"));
		const policy = new Policy(home, { readRoots: [], writeRoots: [], allowNetwork: false });
		policy.setApprover(async () => "once");
		const jobs = new Supervisor(home, home, policy, { wrap: async value => value, close: async () => {} });
		try {
			await assert.rejects(jobs.start(command, { gitWrite: true }), /Git.*单条/);
			assert.equal(await Bun.file(join(home, "escaped.txt")).exists(), false);
		} finally {
			await jobs.close();
			await rm(home, { recursive: true, force: true });
		}
	});
}
