#!/usr/bin/env bun
/**
 * GUI service process. This entry never imports the SDK: it starts the local
 * HTTP/WebSocket server and spawns one preset-scoped worker that owns the Host.
 * The launcher starts it with application-scoped config directories; the worker
 * client re-maps them per preset.
 */
import * as os from "node:os";
import * as path from "node:path";
import { startGuiServer, type GuiServer } from "./server";
import { type WorkerSpawnOptions } from "./worker-client";
import { GuiWorkerSupervisor } from "./worker-supervisor";

function optional(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

function permissionsOf(value: string | undefined): WorkerSpawnOptions["permissions"] {
	return value === "manual" || value === "auto" || value === "full" ? value : undefined;
}

const home = path.resolve(optional(process.env.MY_AGENT_HOME) ?? path.join(os.homedir(), ".my-agent-omp"));
const cwd = path.resolve(optional(process.env.MY_AGENT_CWD) ?? process.cwd());
const preset = optional(process.env.MY_AGENT_GUI_PRESET);
const resume = optional(process.env.MY_AGENT_GUI_RESUME);
const permissions = permissionsOf(optional(process.env.MY_AGENT_GUI_PERMISSIONS));

const worker = new GuiWorkerSupervisor({
	spawn: {
		home,
		cwd,
		...(preset ? { preset } : {}),
		...(resume ? { resume } : {}),
		light: process.env.MY_AGENT_GUI_LIGHT === "1",
		demo: process.env.MY_AGENT_GUI_DEMO === "1",
		plan: process.env.MY_AGENT_GUI_PLAN === "1",
		...(permissions ? { permissions } : {}),
	},
});
let server: GuiServer | undefined;
let stopping = false;

async function shutdown(code: number): Promise<void> {
	if (stopping) return;
	stopping = true;
	try {
		if (server) await server.stop();
		else await worker.close();
	} finally {
		process.exit(code);
	}
}

process.on("SIGTERM", () => void shutdown(0));
process.on("SIGINT", () => void shutdown(0));
// The supervisor recovers unexpected worker exits on its own; this fires only
// when recovery is exhausted (or a replacement never became ready).
worker.onExit(code => {
	if (!stopping) {
		process.stderr.write(
			`GUI worker 意外退出（${code}）${worker.stderrTail ? `：${worker.stderrTail.trim()}` : ""}\n`,
		);
		void shutdown(1);
	}
});

try {
	await worker.waitReady();
	server = await startGuiServer({ worker, title: "My Agent — 本地 GUI" });
	process.stdout.write(`${server.url}\n`);
} catch (error) {
	process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
	await worker.close();
	process.exitCode = 1;
}

const lifetime = Promise.withResolvers<never>();
await lifetime.promise;
