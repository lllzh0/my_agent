import { afterEach, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { connectToServer, MCPConnectionTimeoutError } from "@oh-my-pi/pi-coding-agent/mcp/client";
import * as timeout from "@oh-my-pi/pi-coding-agent/mcp/timeout";
import { HttpTransport } from "@oh-my-pi/pi-coding-agent/mcp/transports/http";
import * as stdio from "@oh-my-pi/pi-coding-agent/mcp/transports/stdio";
import { MCP_PROTOCOL_VERSION } from "@oh-my-pi/pi-coding-agent/mcp/types";

afterEach(() => vi.restoreAllMocks());

it.each(["abort", "deadline"] as const)("prevents a late child when %s wins during spawn resolution", async cause => {
	spyOn(timeout, "resolveMCPTimeoutMs").mockImplementation(value => value ?? 0);
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const finished = Promise.withResolvers<void>();
	const resolve = stdio.resolveStdioSpawnCommand;
	spyOn(stdio, "resolveStdioSpawnCommand").mockImplementation(async (config, options) => {
		started.resolve();
		await release.promise;
		return resolve(config, options);
	});
	const connect = stdio.StdioTransport.prototype.connect;
	let allocated: stdio.StdioTransport | undefined;
	spyOn(stdio.StdioTransport.prototype, "connect").mockImplementation(async function (this: stdio.StdioTransport) {
		allocated = this;
		try {
			await connect.call(this);
		} finally {
			finished.resolve();
		}
	});
	const spawn = spyOn(Bun, "spawn");
	const caller = new AbortController();
	const reason = new Error("caller stopped connecting");
	try {
		const pending = connectToServer(
			"pending",
			{
				type: "stdio",
				command: process.execPath,
				args: ["--no-env-file", "-e", "process.exit(0)"],
				timeout: cause === "deadline" ? 50 : 0,
			},
			{ signal: caller.signal, stdio: { inheritEnv: false, detached: false } },
		).catch((error: unknown) => error);
		await started.promise;
		if (cause === "abort") caller.abort(reason);
		const error = await pending;
		if (cause === "abort") expect(error).toBeInstanceOf(Error);
		else expect(error).toBeInstanceOf(MCPConnectionTimeoutError);
		release.resolve();
		await finished.promise;
		expect(spawn).not.toHaveBeenCalled();
	} finally {
		release.resolve();
		await finished.promise;
		await allocated?.close();
	}
});

it("stops Windows PATH probes after cancellation", async () => {
	const caller = new AbortController();
	const reason = new Error("stop searching");
	const access = spyOn(fs, "access").mockImplementation(async () => {
		caller.abort(reason);
		throw new Error("missing candidate");
	});
	await expect(
		stdio.resolveStdioSpawnCommand(
			{ command: "missing" },
			{
				cwd: "/",
				env: { PATH: "/one;/two", PATHEXT: ".EXE;.CMD" },
				platform: "win32",
				signal: caller.signal,
			},
		),
	).rejects.toBe(reason);
	expect(access).toHaveBeenCalledTimes(1);
});

it.each(["abort", "deadline"] as const)(
	"does not start SSE after %s during initialized notification and closes once",
	async cause => {
		spyOn(timeout, "resolveMCPTimeoutMs").mockImplementation(value => value ?? 0);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const finished = Promise.withResolvers<void>();
		const notify = HttpTransport.prototype.notify;
		spyOn(HttpTransport.prototype, "notify").mockImplementation(async function (this: HttpTransport, method, params) {
			await notify.call(this, method, params);
			started.resolve();
			await release.promise;
			finished.resolve();
		});
		const listen = spyOn(HttpTransport.prototype, "startSSEListener");
		const close = spyOn(HttpTransport.prototype, "close");
		const caller = new AbortController();
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method === "DELETE") return new Response(null, { status: 200 });
				const body = (await request.json()) as { id?: string; method: string };
				if (body.id === undefined) return new Response(null, { status: 202 });
				return Response.json({
					jsonrpc: "2.0",
					id: body.id,
					result: {
						protocolVersion: MCP_PROTOCOL_VERSION,
						serverInfo: { name: "fixture", version: "1" },
						capabilities: {},
					},
				});
			},
		});
		try {
			const pending = connectToServer(
				"notification",
				{ type: "http", url: server.url.href, timeout: cause === "deadline" ? 500 : 0 },
				{ signal: caller.signal },
			).catch((error: unknown) => error);
			await started.promise;
			if (cause === "abort") caller.abort(new Error("stop notification"));
			expect(await pending).toBeInstanceOf(cause === "abort" ? Error : MCPConnectionTimeoutError);
			release.resolve();
			await finished.promise;
			await Bun.sleep(0);
			expect(listen).not.toHaveBeenCalled();
			expect(close).toHaveBeenCalledTimes(1);
		} finally {
			release.resolve();
			server.stop(true);
		}
	},
);

it("closes an allocated transport once when initialization fails", async () => {
	const close = spyOn(HttpTransport.prototype, "close");
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method === "DELETE") return new Response(null, { status: 200 });
			const body = (await request.json()) as { id: string };
			return Response.json({
				jsonrpc: "2.0",
				id: body.id,
				error: { code: -32603, message: "fixture handshake rejected" },
			});
		},
	});
	try {
		await expect(connectToServer("rejected", { type: "http", url: server.url.href, timeout: 0 })).rejects.toThrow(
			"fixture handshake rejected",
		);
		expect(close).toHaveBeenCalledTimes(1);
	} finally {
		server.stop(true);
	}
});
