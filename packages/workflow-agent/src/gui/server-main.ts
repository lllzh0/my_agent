#!/usr/bin/env bun
/**
 * GUI service process. This entry never imports the SDK: it starts the local
 * HTTP/WebSocket server and spawns one preset-scoped worker that owns the Host.
 * The launcher starts it with application-scoped config directories; the worker
 * client re-maps them per preset.
 */
import { startGuiServer, type GuiServer } from "./server";
import * as fs from "node:fs/promises";
import { type WorkerSpawnOptions } from "./worker-client";
import { GuiWorkerSupervisor } from "./worker-supervisor";
import { resolveProductCwd, resolveProductHome } from "../config/paths";
import { DEFAULT_GUI_PORT } from "../cli-options";
import { rememberWorkspace } from "./workspaces";

function optional(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

function permissionsOf(value: string | undefined): WorkerSpawnOptions["permissions"] {
	return value === "manual" || value === "auto" || value === "full" ? value : undefined;
}

const home = await resolveProductHome();
const cwd = await fs.realpath(resolveProductCwd());
const preset = optional(process.env.MY_AGENT_GUI_PRESET);
const resume = optional(process.env.MY_AGENT_GUI_RESUME);
const permissions = permissionsOf(optional(process.env.MY_AGENT_GUI_PERMISSIONS));
const port = Number(process.env.MY_AGENT_GUI_PORT ?? DEFAULT_GUI_PORT);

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
	server = await startGuiServer({ worker, port, title: "z9t — 本地工作台" });
	await rememberWorkspace(home, cwd).catch(() => {});
	process.stdout.write(`${server.url}\n`);
} catch (error) {
	const message =
		(error as { code?: string } | null)?.code === "EADDRINUSE"
			? `本地工作台端口 ${port} 已被占用。可关闭占用进程，或用 --gui-port 指定其他端口。`
			: error instanceof Error
				? error.message
				: String(error);
	process.stderr.write(`${message}\n`);
	await shutdown(1);
}

const lifetime = Promise.withResolvers<never>();
await lifetime.promise;
