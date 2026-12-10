#!/usr/bin/env bun
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { readPreset } from "./presets/presets";
import { presetCommand } from "./presets/cli";
import { CODE_WORKER_ARG } from "./code-mode/runner";
import { serveCodeWorker } from "./code-mode/worker";
import { CLI_OPTIONS, DEFAULT_GUI_PORT } from "./cli-options";
import { launchPreset } from "./presets/defaults";
import { productAgentDir, productPathEnv, resolveProductCwd, resolveProductHome } from "./config/paths";
import { quoteCommand } from "./processes/quote";
import { HandoffInbox, type HandoffSession, type PresetTarget } from "./presets/handoff-protocol";
import { processHandoffPeer, receiveHandoff, superviseHandoffs, type HandoffPeer } from "./presets/handoff-supervisor";

if (process.argv[2] === CODE_WORKER_ARG) {
	await serveCodeWorker();
	process.exit(0);
}

// The SDK caches directories during module initialization. Keep this process
// free of SDK imports and give the session child its owned paths up front.
try {
	const { values, positionals } = parseArgs({
		strict: false,
		allowPositionals: true,
		options: { ...CLI_OPTIONS, template: { type: "string" }, clear: { type: "boolean" } },
	});
	const portOption = values["gui-port"];
	if (portOption !== undefined) {
		if (values.gui !== true) throw new Error("--gui-port 需与 --gui 一起使用");
		if (typeof portOption !== "string" || !/^\d{1,5}$/.test(portOption) || Number(portOption) > 65535)
			throw new Error("--gui-port 必须是 0 至 65535 的整数（0 表示随机可用端口）");
	}
	const cwd = resolveProductCwd(typeof values.cwd === "string" ? values.cwd : undefined);
	const home = await resolveProductHome(typeof values.home === "string" ? values.home : undefined);
	if (positionals[0] === "preset") {
		if (values.preset || values.light) throw new Error("预设管理命令不与 --preset 或 --light 混用");
		process.stdout.write(
			`${JSON.stringify(await presetCommand(home, cwd, positionals.slice(1), typeof values.template === "string" ? values.template : undefined, values.clear === true), null, 2)}\n`,
		);
		process.exit(0);
	}
	const selectedPreset =
		positionals[0] === "relocate-workspace"
			? undefined
			: await launchPreset(home, cwd, {
					preset: typeof values.preset === "string" ? values.preset : undefined,
					resume: typeof values.resume === "string" ? values.resume : undefined,
					light: values.light === true,
					help: values.help === true,
					command: positionals[0],
				});
	if (selectedPreset && values.light) throw new Error("--preset 与 --light 不能同时使用");
	if (selectedPreset && selectedPreset !== "legacy" && ["setup", "restore-config"].includes(positionals[0]))
		throw new Error("共享配置管理请在不带 --preset 的入口执行。");
	if (selectedPreset && selectedPreset !== "legacy") await readPreset(home, selectedPreset);
	if (values.gui === true && !values.help) {
		if (positionals.length) throw new Error("--gui 不与子命令混用");
		// The GUI service process does not import the SDK; it spawns a preset-scoped worker itself.
		const guiPreset =
			typeof values.preset === "string"
				? values.preset
				: selectedPreset && selectedPreset !== "legacy"
					? selectedPreset
					: undefined;
		const appRoot = path.join(home, "omp");
		const child = Bun.spawn([process.execPath, "--no-env-file", path.join(import.meta.dir, "gui/server-main.ts")], {
			cwd,
			stdin: "ignore",
			stdout: "inherit",
			stderr: "inherit",
			env: {
				...process.env,
				...productPathEnv(home, cwd),
				...(guiPreset ? { MY_AGENT_GUI_PRESET: guiPreset } : {}),
				...(typeof values.resume === "string" ? { MY_AGENT_GUI_RESUME: values.resume } : {}),
				...(typeof values.permissions === "string" ? { MY_AGENT_GUI_PERMISSIONS: values.permissions } : {}),
				MY_AGENT_GUI_LIGHT: values.light === true ? "1" : "0",
				MY_AGENT_GUI_DEMO: values.demo === true ? "1" : "0",
				MY_AGENT_GUI_PLAN: "0",
				MY_AGENT_GUI_PORT: String(portOption ?? DEFAULT_GUI_PORT),
				PI_CONFIG_DIR: path.relative(os.homedir(), appRoot),
				PI_CONFIG_FILES: "",
				PI_CODING_AGENT_DIR: path.join(appRoot, "agent"),
				PI_NATIVES_DIR: path.join(home, "natives"),
				OMP_PROFILE: "",
				PI_PROFILE: "",
				OMP_APP_NAME: "z9t",
			},
		});
		const terminate = () => child.kill("SIGTERM");
		process.once("SIGTERM", terminate);
		try {
			process.exitCode = await child.exited;
		} finally {
			process.removeListener("SIGTERM", terminate);
		}
	} else if (!values.print && !values.help && !positionals.length && process.stdin.isTTY) {
		let first = true;
		const children = new Set<HandoffPeer>();
		const lifetime = new AbortController();
		const terminate = () => {
			lifetime.abort();
			for (const peer of children) void peer.stop();
		};
		const interrupt = () => {};
		process.once("SIGTERM", terminate);
		process.on("SIGINT", interrupt);
		try {
			process.exitCode = await superviseHandoffs(
				{
					home,
					cwd,
					signal: lifetime.signal,
					notify: message => process.stderr.write(`${message}\n`),
					recoverCommand: (session: HandoffSession) =>
						quoteCommand([
							process.execPath,
							import.meta.path,
							"--home",
							home,
							"--cwd",
							cwd,
							...(values.demo ? ["--demo"] : []),
							...(session.light ? ["--light"] : ["--preset", session.preset]),
							"--resume",
							session.resume,
						]),
					spawn(target: PresetTarget, prepared, receive) {
						const configRoot =
							target.preset !== "legacy"
								? path.join(home, "omp", "presets", target.preset)
								: path.join(home, "omp");
						const args = first
							? process.argv.slice(2)
							: [
									"--home",
									home,
									"--cwd",
									cwd,
									...(target.light ? ["--light"] : ["--preset", target.preset]),
									...(target.resume ? ["--resume", target.resume] : []),
									...(values.demo ? ["--demo"] : []),
									...(values.ui ? ["--ui", String(values.ui)] : []),
								];
						if (first && selectedPreset && !values.preset) {
							const separator = args.indexOf("--");
							args.splice(separator < 0 ? args.length : separator, 0, "--preset", selectedPreset);
						}
						first = false;
						const token = Bun.randomUUIDv7();
						const inbox = new HandoffInbox();
						const child = Bun.spawn(
							[process.execPath, "--no-env-file", path.join(import.meta.dir, "cli.ts"), ...args],
							{
								cwd,
								stdin: "inherit",
								stdout: "inherit",
								stderr: "inherit",
								env: {
									...process.env,
									...productPathEnv(home, cwd),
									PI_CONFIG_DIR: path.relative(os.homedir(), configRoot),
									PI_CONFIG_FILES: "",
									PI_CODING_AGENT_DIR: path.join(configRoot, "agent"),
									PI_NATIVES_DIR: path.join(home, "natives"),
									OMP_PROFILE: "",
									PI_PROFILE: "",
									OMP_APP_NAME: "z9t",
									MY_AGENT_HANDOFF_TOKEN: token,
									MY_AGENT_HANDOFF_PREPARE: prepared ? "1" : "0",
									MY_AGENT_HANDOFF_PLAN: target.plan ? "1" : "0",
								},
								ipc: input => receiveHandoff(peer, input, token, receive),
							},
						);
						const peer = processHandoffPeer(child, token, inbox);
						children.add(peer);
						void child.exited.then(() => children.delete(peer));
						return peer;
					},
				},
				{
					preset: selectedPreset ?? "legacy",
					resume: typeof values.resume === "string" ? values.resume : undefined,
					light: values.light === true,
				},
			);
		} finally {
			process.removeListener("SIGTERM", terminate);
			process.removeListener("SIGINT", interrupt);
		}
	} else {
		const sharedAgentDir = productAgentDir(home);
		const configRoot =
			positionals[0] !== "login" && selectedPreset && selectedPreset !== "legacy"
				? path.join(home, "omp", "presets", selectedPreset)
				: path.dirname(sharedAgentDir);
		const childArgs = process.argv.slice(2);
		if (selectedPreset && !values.preset) {
			const separator = childArgs.indexOf("--");
			childArgs.splice(separator < 0 ? childArgs.length : separator, 0, "--preset", selectedPreset);
		}
		const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "cli.ts"), ...childArgs], {
			cwd,
			stdin: "inherit",
			stdout: "inherit",
			stderr: "inherit",
			env: {
				...process.env,
				...productPathEnv(home, cwd),
				PI_CONFIG_DIR: path.relative(os.homedir(), configRoot),
				PI_CONFIG_FILES: "",
				PI_CODING_AGENT_DIR: path.join(configRoot, "agent"),
				PI_NATIVES_DIR: path.join(home, "natives"),
				OMP_PROFILE: "",
				PI_PROFILE: "",
				OMP_APP_NAME: "z9t",
			},
		});
		const terminate = () => child.kill("SIGTERM");
		process.once("SIGTERM", terminate);
		// Interactive terminal signals reach both processes in their foreground group.
		const interrupt = () => {
			if (!process.stdin.isTTY) child.kill("SIGINT");
		};
		process.on("SIGINT", interrupt);
		try {
			process.exitCode = await child.exited;
		} finally {
			process.removeListener("SIGTERM", terminate);
			process.removeListener("SIGINT", interrupt);
		}
	}
} catch (error) {
	process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
}
