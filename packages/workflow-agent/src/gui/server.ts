import type { ServerWebSocket } from "bun";
import * as path from "node:path";
import type {
	CommandResult,
	GuiCommand,
	GuiEvent,
	GuiInteractionAnswer,
	GuiSnapshot,
	RuntimeScope,
} from "@my-agent/workflow-ui-protocol";
import { parseGuiAnswerFrame, parseGuiCommand } from "@my-agent/workflow-ui-protocol";
import { GuiAuth, tokenFromProtocols } from "./auth";
import { GuiEventStream, type StreamedEvent } from "./event-stream";
import type { WorkerScopeInfo } from "./worker-protocol";

/** The transport-facing subset of the worker; the real client and tests both implement it. */
export interface GuiWorkerHandle {
	snapshot(): Promise<GuiSnapshot>;
	execute(command: GuiCommand): Promise<CommandResult>;
	answerInteraction(requestId: string, scope: RuntimeScope, answer: GuiInteractionAnswer): void;
	cancelInteraction(requestId: string): void;
	onEvent(listener: (event: GuiEvent) => void): () => void;
	close(): Promise<void>;
	/** A supervising worker reports a replacement child here for epoch resets and re-snapshots. */
	onRecovered?(listener: (scope: WorkerScopeInfo) => void): () => void;
}

export interface GuiServerOptions {
	worker: GuiWorkerHandle;
	port?: number;
	ticketTtlMs?: number;
	title?: string;
	/** Directory with the built workbench (index.html + hashed assets). */
	webRoot?: string;
}

export interface GuiServer {
	url: string;
	port: number;
	ticket: string;
	auth: GuiAuth;
	events: GuiEventStream;
	stop(): Promise<void>;
}

type ClientMessage =
	| { type: "command"; command: unknown }
	| { type: "resume"; cursor: unknown; epoch?: unknown }
	| { type: "answer"; requestId: unknown; answer: unknown; scope?: unknown }
	| { type: "takeControl" };

interface SocketData {
	token: string;
	control: boolean;
	resume?: { epoch: string; cursor: number };
}

function bootstrapPage(title: string): string {
	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
:root { color-scheme: light dark; font-family: system-ui, "Segoe UI", sans-serif; }
body { margin: 0; padding: 2rem; max-width: 46rem; }
h1 { font-size: 1.25rem; margin: 0 0 .5rem; }
p { color: #666; line-height: 1.5; }
#status { margin-top: 1rem; padding: .75rem 1rem; border-radius: .5rem; background: #f3f3f3; white-space: pre-wrap; }
</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
<p>本地 GUI 服务已启动。此页面是引导壳；聊天工作台在 Task 4 接入。</p>
<div id="status">正在交换票据…</div>
<script>
(async () => {
	const status = document.getElementById("status");
	const ticket = new URLSearchParams(location.hash.slice(1)).get("ticket");
	if (!ticket) { status.textContent = "缺少启动票据，请重新运行 --gui 并使用打印的地址。"; return; }
	try {
		const response = await fetch("/api/session", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ticket }),
		});
		if (!response.ok) throw new Error("票据交换失败（" + response.status + "）");
		const session = await response.json();
		history.replaceState(null, "", location.pathname);
		status.textContent = "已认证：服务端 epoch " + session.epoch + "，游标 " + session.cursor + "。";
	} catch (error) {
		status.textContent = String(error);
	}
})();
</script>
</body>
</html>
`;
}

function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, character => {
		switch (character) {
			case "&":
				return "&amp;";
			case "<":
				return "&lt;";
			case ">":
				return "&gt;";
			default:
				return character === '"' ? "&quot;" : "&#39;";
		}
	});
}

function bearer(req: Request): string | undefined {
	const header = req.headers.get("authorization");
	return header?.startsWith("Bearer ") ? header.slice(7).trim() : undefined;
}

const CONTENT_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".map": "application/json; charset=utf-8",
	".woff2": "font/woff2",
};

/**
 * Defence in depth for a page that renders server strings as HTML: scripts and
 * connections stay same-origin (plus the loopback WebSocket), and the shell may
 * never be framed by another site.
 */
const SECURITY_HEADERS: Record<string, string> = {
	"content-security-policy":
		"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws://127.0.0.1:*; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
};

export async function startGuiServer(options: GuiServerOptions): Promise<GuiServer> {
	const auth = new GuiAuth();
	const ticket = auth.issueTicket(options.ticketTtlMs);
	const events = new GuiEventStream(Bun.randomUUIDv7());
	const title = options.title ?? "My Agent";
	const pendingInteractions = new Set<string>();
	const unsubscribeWorker = options.worker.onEvent(event => {
		if (event.type === "interaction") pendingInteractions.add(event.payload.requestId);
		else if (event.type === "interaction.settled") pendingInteractions.delete(event.payload.requestId);
		events.publish(event);
	});
	// A replaced worker carries none of the old child's state: its pending
	// interactions died with it, its events belong to a new epoch, and every
	// connected browser must rebuild from a fresh snapshot instead of a stale
	// cursor into the wiped event log.
	const unsubscribeRecovered =
		options.worker.onRecovered?.(scope => {
			pendingInteractions.clear();
			events.reset(Bun.randomUUIDv7());
			events.publish({
				v: 1,
				serverEpoch: "worker",
				seq: 0,
				target: scope.workspace,
				type: "notice",
				payload: { level: "info", message: "GUI worker 已重新启动，会话状态已重建。" },
			});
			for (const socket of sockets) void sendSnapshot(socket);
		}) ?? (() => {});
	const webRoot = path.resolve(options.webRoot ?? path.join(import.meta.dir, "../../../workflow-web/dist"));
	const webIndex = path.join(webRoot, "index.html");
	const hasWeb = await Bun.file(webIndex).exists();

	const json = (body: unknown, status = 200): Response =>
		Response.json(body, { status, headers: { "cache-control": "no-store", ...SECURITY_HEADERS } });

	const staticFile = (urlPath: string): Promise<Response> => {
		const relative = urlPath === "/" ? "index.html" : decodeURIComponent(urlPath.replace(/^\/+/, ""));
		const candidate = path.resolve(webRoot, relative);
		if (candidate !== webRoot && !candidate.startsWith(webRoot + path.sep))
			return Promise.resolve(new Response("forbidden", { status: 403 }));
		const type = CONTENT_TYPES[path.extname(candidate).toLowerCase()] ?? "application/octet-stream";
		return Bun.file(candidate)
			.exists()
			.then(exists =>
				exists
					? new Response(Bun.file(candidate), {
							headers: { "content-type": type, "cache-control": "no-store", ...SECURITY_HEADERS },
						})
					: new Response("not found", { status: 404 }),
			);
	};
	const pageResponse = (): Promise<Response> | Response =>
		hasWeb
			? staticFile("/")
			: new Response(bootstrapPage(title), {
					headers: {
						"content-type": "text/html; charset=utf-8",
						"cache-control": "no-store",
						...SECURITY_HEADERS,
					},
				});

	const sockets = new Set<ServerWebSocket<SocketData>>();
	let controller: ServerWebSocket<SocketData> | undefined;
	const commandResults = new Map<string, CommandResult>();
	const inFlightCommands = new Map<string, Promise<CommandResult>>();
	const snapshotSockets = new Set<ServerWebSocket<SocketData>>();
	const takeControl = (socket: ServerWebSocket<SocketData>): void => {
		for (const other of sockets) other.data.control = other === socket;
		controller = socket;
	};
	const wsError = (socket: ServerWebSocket<SocketData>, code: string, message: string, commandId?: string): void => {
		socket.send(JSON.stringify({ type: "error", code, message, commandId }));
	};
	const broadcast = (entry: StreamedEvent): void => {
		const frame = JSON.stringify({ type: "event", event: entry.event });
		for (const socket of sockets) {
			if (snapshotSockets.has(socket)) continue;
			try {
				sendFrame(socket, frame);
			} catch {
				sockets.delete(socket);
			}
		}
	};
	const unsubscribeStream = events.subscribe(broadcast);

	/**
	 * Captures a snapshot and the event window it covers. Events published while
	 * the worker builds the snapshot are buffered and replayed after the snapshot
	 * frame; the cursor points at the last event before capture so the client
	 * applies that replay instead of silently dropping it.
	 */
	const sendSnapshot = async (socket: ServerWebSocket<SocketData>): Promise<void> => {
		if (snapshotSockets.has(socket)) return;
		snapshotSockets.add(socket);
		try {
			for (let attempt = 0; attempt < 2; attempt++) {
				const cursor = events.cursor;
				const epoch = events.epoch;
				const snapshot = await options.worker.snapshot();
				if (!sockets.has(socket)) return;
				if (epoch !== events.epoch) continue;
				const replay = events.resume(cursor);
				if (replay.kind !== "events") continue;
				if (sendEvent(socket, events.snapshotEvent(snapshot, cursor)))
					for (const item of replay.events) if (!sendEvent(socket, item)) break;
				return;
			}
			throw new Error("快照期间事件过多，请重新连接");
		} finally {
			snapshotSockets.delete(socket);
		}
	};
	function sendFrame(socket: ServerWebSocket<SocketData>, frame: string): boolean {
		if (socket.send(frame) !== 0 && (socket.getBufferedAmount?.() ?? 0) <= 4_000_000) return true;
		socket.close(1013, "客户端处理过慢");
		return false;
	}
	function sendEvent(socket: ServerWebSocket<SocketData>, entry: StreamedEvent): boolean {
		return sendFrame(socket, JSON.stringify({ type: "event", event: entry.event }));
	}

	const redeemSession = async (req: Request, origin: string | null): Promise<Response> => {
		if (!auth.originAllowed(origin, actualPortNow())) return new Response("forbidden", { status: 403 });
		let body: unknown;
		try {
			body = await req.json();
		} catch {
			return json({ error: "bad_json" }, 400);
		}
		const record = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
		const credential = auth.redeemTicket(record.ticket);
		if (!credential) return json({ error: "invalid_ticket" }, 401);
		return json({
			token: credential.token,
			expiresAt: credential.expiresAt,
			epoch: events.epoch,
			cursor: events.cursor,
		});
	};

	const port = options.port ?? 0;
	const actualPortNow = (): number => server.port ?? port;
	const server = Bun.serve<SocketData, never>({
		hostname: "127.0.0.1",
		port,
		fetch(req, bunServer) {
			const url = new URL(req.url);
			const host = req.headers.get("host");
			const origin = req.headers.get("origin");
			if (!auth.hostAllowed(host, actualPortNow())) return new Response("forbidden", { status: 403 });
			if (url.pathname === "/ws") {
				if (origin && !auth.originAllowed(origin, actualPortNow()))
					return new Response("forbidden", { status: 403 });
				const token = tokenFromProtocols(req.headers.get("sec-websocket-protocol"));
				if (!auth.authorize(token)) return new Response("unauthorized", { status: 401 });
				const epoch = url.searchParams.get("epoch");
				const cursor = url.searchParams.get("cursor");
				const upgraded = bunServer.upgrade(req, {
					data: {
						token: token!,
						control: false,
						...(epoch && cursor !== null ? { resume: { epoch, cursor: Number(cursor) } } : {}),
					},
					headers: { "sec-websocket-protocol": "gui.v1" },
				});
				return upgraded ? undefined : new Response("upgrade failed", { status: 500 });
			}
			if (url.pathname === "/healthz") return new Response("ok");
			if (url.pathname === "/api/session" && req.method === "POST") return redeemSession(req, origin);
			if (url.pathname === "/api/ticket" && req.method === "POST") {
				if (!auth.authorize(bearer(req))) return json({ error: "unauthorized" }, 401);
				if (!auth.originAllowed(origin, actualPortNow())) return new Response("forbidden", { status: 403 });
				return json({ ticket: auth.issueTicket(options.ticketTtlMs) });
			}
			if (url.pathname === "/api/me" && req.method === "GET") {
				if (!auth.authorize(bearer(req))) return json({ error: "unauthorized" }, 401);
				return json({ epoch: events.epoch, cursor: events.cursor });
			}
			if (url.pathname === "/") return pageResponse();
			if (req.method === "GET" && hasWeb) return staticFile(url.pathname);
			return new Response("not found", { status: 404 });
		},
		websocket: {
			async open(socket) {
				sockets.add(socket);
				if (!controller) takeControl(socket);
				try {
					const resume = socket.data.resume;
					const replay = resume?.epoch === events.epoch ? events.resume(resume.cursor) : undefined;
					if (replay?.kind === "events") {
						for (const entry of replay.events) if (!sendEvent(socket, entry)) return;
					} else await sendSnapshot(socket);
				} catch {
					socket.close(1011, "快照失败");
					return;
				}
				socket.send(
					JSON.stringify({
						type: "hello",
						epoch: events.epoch,
						cursor: events.cursor,
						control: socket.data.control,
					}),
				);
			},
			message(socket, raw) {
				void (async () => {
					if (!auth.authorize(socket.data.token)) {
						socket.close(4401, "credential expired");
						return;
					}
					let message: ClientMessage;
					try {
						message = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)) as ClientMessage;
					} catch {
						socket.send(JSON.stringify({ type: "error", code: "bad_json", message: "消息不是 JSON" }));
						return;
					}
					if (message.type === "resume") {
						const correctEpoch = message.epoch === undefined || message.epoch === events.epoch;
						const cursor = correctEpoch && typeof message.cursor === "number" ? message.cursor : -1;
						const replay = events.resume(cursor);
						if (replay.kind === "snapshot")
							await sendSnapshot(socket).catch(() => socket.close(1011, "快照失败"));
						else for (const entry of replay.events) if (!sendEvent(socket, entry)) break;
						return;
					}
					if (message.type === "takeControl") {
						takeControl(socket);
						socket.send(
							JSON.stringify({ type: "hello", epoch: events.epoch, cursor: events.cursor, control: true }),
						);
						return;
					}
					if (message.type === "answer") {
						if (!socket.data.control) {
							wsError(socket, "read_only", "另一窗口持有控制权；请先接管控制");
							return;
						}
						try {
							const parsed = parseGuiAnswerFrame(message);
							options.worker.answerInteraction(parsed.requestId, parsed.scope, parsed.answer);
						} catch (error) {
							socket.send(
								JSON.stringify({
									type: "error",
									code: "bad_answer",
									message: error instanceof Error ? error.message : String(error),
								}),
							);
						}
						return;
					}
					if (message.type === "command") {
						const rawCommandId = (message.command as { commandId?: unknown } | null)?.commandId;
						const commandId = typeof rawCommandId === "string" ? rawCommandId.slice(0, 200) : undefined;
						if (!socket.data.control) {
							wsError(socket, "read_only", "另一窗口持有控制权；请先接管控制", commandId);
							return;
						}
						let command: GuiCommand;
						try {
							command = parseGuiCommand(message.command);
						} catch (error) {
							wsError(socket, "bad_command", error instanceof Error ? error.message : String(error), commandId);
							return;
						}
						if (command.type === "interaction.answer") {
							socket.send(JSON.stringify({ type: "error", code: "unsupported", message: "请使用 answer 消息" }));
							return;
						}
						const cacheKey = `${command.controllerId}:${command.commandId}`;
						const cached = commandResults.get(cacheKey);
						if (cached) {
							socket.send(JSON.stringify({ type: "result", result: cached }));
							return;
						}
						const running = inFlightCommands.get(cacheKey);
						if (running) {
							const result = await running;
							socket.send(JSON.stringify({ type: "result", result }));
							return;
						}
						const pending = options.worker.execute(command).catch((error): CommandResult => ({
							commandId: command.commandId,
							ok: false,
							code: "unconfirmed",
							message: error instanceof Error ? error.message : String(error),
						}));
						inFlightCommands.set(cacheKey, pending);
						try {
							const result = await pending;
							commandResults.set(cacheKey, result);
							if (commandResults.size > 128) {
								const oldest = commandResults.keys().next().value;
								if (oldest !== undefined) commandResults.delete(oldest);
							}
							socket.send(JSON.stringify({ type: "result", result }));
						} finally {
							inFlightCommands.delete(cacheKey);
						}
					}
				})().catch(error => {
					socket.send(
						JSON.stringify({
							type: "error",
							code: "internal",
							message: error instanceof Error ? error.message : String(error),
						}),
					);
				});
			},
			close(socket) {
				sockets.delete(socket);
				if (controller !== socket) return;
				controller = undefined;
				// A window that held control is gone: pending approvals must not stay
				// approvable, and a late click from another window must not land.
				for (const requestId of pendingInteractions) {
					try {
						options.worker.cancelInteraction(requestId);
					} catch {
						// Already settled; cancellation is best effort.
					}
				}
				pendingInteractions.clear();
			},
		},
	});
	const actualPort = actualPortNow();
	const url = `http://127.0.0.1:${actualPort}/#ticket=${ticket}`;
	return {
		url,
		port: actualPort,
		ticket,
		auth,
		events,
		async stop() {
			unsubscribeStream();
			unsubscribeWorker();
			unsubscribeRecovered();
			controller = undefined;
			pendingInteractions.clear();
			commandResults.clear();
			for (const socket of sockets) socket.terminate();
			sockets.clear();
			// Bun's forced stop can wait on an in-flight WebSocket close handshake;
			// terminated sockets are already dead, so cap the wait and continue.
			await Bun.sleep(20);
			await Promise.race([server.stop(true).then(() => undefined), Bun.sleep(500)]);
			await options.worker.close();
		},
	};
}
