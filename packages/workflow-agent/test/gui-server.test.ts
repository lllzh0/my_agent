import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
	CommandResult,
	GuiCommand,
	GuiEvent,
	GuiInteractionAnswer,
	GuiSnapshot,
	RuntimeScope,
} from "@z9t/workflow-ui-protocol";
import { startGuiServer, type GuiServer, type GuiWorkerHandle } from "../src/gui/server";
import type { WorkerScopeInfo } from "../src/gui/worker-protocol";
import { applyEvent, initialState } from "../../workflow-web/src/state";

const snapshot: GuiSnapshot = {
	v: 1,
	serverEpoch: "worker-epoch",
	cursor: 7,
	workspace: {
		projectId: "project-1",
		cwd: "E:/workspace",
		sessions: [],
		presets: [],
		resources: [],
		tracesEnabled: false,
	},
	pending: [],
};

class FakeWorker implements GuiWorkerHandle {
	readonly #listeners = new Set<(event: GuiEvent) => void>();
	commands: GuiCommand[] = [];
	answers: { requestId: string; scope: RuntimeScope; answer: GuiInteractionAnswer }[] = [];
	cancelled: string[] = [];
	closed = false;
	/** Lets tests keep a command in flight long enough to observe duplicate frames. */
	delayMs = 0;
	/** Lets tests keep a snapshot in flight long enough to overlap concurrent clients. */
	snapshotDelayMs = 0;
	snapshotHook?: () => void;

	async snapshot(): Promise<GuiSnapshot> {
		this.snapshotHook?.();
		if (this.snapshotDelayMs) await Bun.sleep(this.snapshotDelayMs);
		return snapshot;
	}

	async execute(command: GuiCommand): Promise<CommandResult> {
		this.commands.push(command);
		if (this.delayMs) await Bun.sleep(this.delayMs);
		return { commandId: command.commandId, ok: true, data: { echoed: command.type } };
	}

	answerInteraction(requestId: string, scope: RuntimeScope, answer: GuiInteractionAnswer): void {
		this.answers.push({ requestId, scope, answer });
	}

	cancelInteraction(requestId: string): void {
		this.cancelled.push(requestId);
	}

	onEvent(listener: (event: GuiEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	emit(event: GuiEvent): void {
		for (const listener of this.#listeners) listener(event);
	}

	async close(): Promise<void> {
		this.closed = true;
	}
}

interface Frame {
	type: string;
	[key: string]: unknown;
}

interface SocketClient {
	socket: WebSocket;
	frames: Frame[];
	next(match?: (frame: Frame) => boolean, timeoutMs?: number): Promise<Frame>;
	close(): void;
}

async function connect(url: string, protocols: string[]): Promise<SocketClient> {
	const socket = new WebSocket(url, protocols);
	const frames: Frame[] = [];
	const waiting: { match: (frame: Frame) => boolean; resolve: (frame: Frame) => void }[] = [];
	const push = (frame: Frame) => {
		const index = waiting.findIndex(entry => entry.match(frame));
		if (index >= 0) {
			const [entry] = waiting.splice(index, 1);
			entry!.resolve(frame);
		} else frames.push(frame);
	};
	socket.onmessage = event => push(JSON.parse(String(event.data)) as Frame);
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("websocket connect timeout")), 5_000);
		socket.onopen = () => {
			clearTimeout(timer);
			resolve();
		};
		socket.onerror = () => {
			clearTimeout(timer);
			reject(new Error("websocket error"));
		};
		socket.onclose = () => {
			clearTimeout(timer);
			reject(new Error("websocket closed before open"));
		};
	});
	const client: SocketClient = {
		socket,
		frames,
		next(match = () => true, timeoutMs = 5_000) {
			const existing = frames.findIndex(match);
			if (existing >= 0) return Promise.resolve(frames.splice(existing, 1)[0]!);
			return new Promise<Frame>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("等待 WebSocket 帧超时")), timeoutMs);
				waiting.push({
					match,
					resolve: frame => {
						clearTimeout(timer);
						resolve(frame);
					},
				});
			});
		},
		close() {
			socket.close();
		},
	};
	return client;
}

async function redeem(server: GuiServer, origin: string, ticket = server.ticket): Promise<Response> {
	return fetch(`http://127.0.0.1:${server.port}/api/session`, {
		method: "POST",
		headers: { "content-type": "application/json", origin },
		body: JSON.stringify({ ticket }),
	});
}

const originOf = (server: GuiServer) => `http://127.0.0.1:${server.port}`;

const noticeEvent = (message: string): GuiEvent => ({
	v: 1,
	serverEpoch: "worker-epoch",
	seq: 0,
	target: { kind: "workspace", projectId: "project-1" },
	type: "notice",
	payload: { level: "info", message },
});

async function withServer(run: (server: GuiServer, worker: FakeWorker) => Promise<void>): Promise<void> {
	const worker = new FakeWorker();
	const server = await startGuiServer({ worker });
	try {
		await run(server, worker);
	} finally {
		await server.stop();
	}
}

/** Wraps a FakeWorker with the supervisor's recovery surface for server-side tests. */
class RecoverableWorker {
	readonly #inner: FakeWorker;
	readonly #recovered = new Set<(scope: WorkerScopeInfo) => void>();

	constructor(inner: FakeWorker) {
		this.#inner = inner;
	}

	snapshot(): Promise<GuiSnapshot> {
		return this.#inner.snapshot();
	}

	execute(command: GuiCommand): Promise<CommandResult> {
		return this.#inner.execute(command);
	}

	answerInteraction(requestId: string, scope: RuntimeScope, answer: GuiInteractionAnswer): void {
		this.#inner.answerInteraction(requestId, scope, answer);
	}

	cancelInteraction(requestId: string): void {
		this.#inner.cancelInteraction(requestId);
	}

	onEvent(listener: (event: GuiEvent) => void): () => void {
		return this.#inner.onEvent(listener);
	}

	close(): Promise<void> {
		return this.#inner.close();
	}

	onRecovered(listener: (scope: WorkerScopeInfo) => void): () => void {
		this.#recovered.add(listener);
		return () => this.#recovered.delete(listener);
	}

	recover(scope: WorkerScopeInfo): void {
		for (const listener of this.#recovered) listener(scope);
	}
}

test("ticket exchange requires a loopback Origin and is single-use", async () => {
	await withServer(async (server, worker) => {
		expect(worker.closed).toBe(false);
		const badOrigin = await redeem(server, "https://evil.example");
		expect(badOrigin.status).toBe(403);
		const noTicket = await redeem(server, originOf(server), "wrong");
		expect(noTicket.status).toBe(401);
		const response = await redeem(server, originOf(server));
		expect(response.status).toBe(200);
		const session = (await response.json()) as { token: string; epoch: string; cursor: number };
		expect(session.token.length).toBeGreaterThan(20);
		expect(session.epoch).toBe(server.events.epoch);
		const replay = await redeem(server, originOf(server));
		expect(replay.status).toBe(401);
	});
});

test("a plain workbench URL can connect from its own browser origin", async () => {
	await withServer(async server => {
		const url = new URL(server.url);
		expect(url.hash).toBe("");
		const response = await fetch(new URL("/api/session", url), {
			method: "POST",
			headers: { origin: url.origin, "content-type": "application/json" },
			body: JSON.stringify({ mode: "local" }),
		});
		expect(response.status).toBe(200);
		const { token } = (await response.json()) as { token: string };
		const client = await connect(`ws://${url.host}/ws`, ["gui.v1", token]);
		try {
			const frame = await client.next(frame => frame.type === "event");
			expect(frame.event).toMatchObject({ type: "snapshot", payload: { workspace: { projectId: "project-1" } } });
		} finally {
			client.close();
		}
	});
});

test("direct local login refuses foreign or missing browser origins and non-JSON submissions", async () => {
	await withServer(async server => {
		const url = new URL("/api/session", server.url);
		for (const [origin, status] of [
			["https://other.example", 403],
			[`http://localhost:${server.port}`, 403],
			[undefined, 403],
		] as const) {
			const headers = new Headers({ "content-type": "application/json" });
			if (origin) headers.set("origin", origin);
			expect((await fetch(url, { method: "POST", headers, body: '{"mode":"local"}' })).status).toBe(status);
		}
		const form = await fetch(url, {
			method: "POST",
			headers: { origin: url.origin, "content-type": "text/plain" },
			body: '{"mode":"local"}',
		});
		expect(form.status).toBe(415);
	});
});

test("a websocket connection receives the snapshot and executes commands", async () => {
	await withServer(async (server, worker) => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		try {
			const hello = await client.next(frame => frame.type === "hello");
			expect(hello.epoch).toBe(server.events.epoch);
			const initial = await client.next(frame => frame.type === "event");
			expect((initial.event as GuiEvent).type).toBe("snapshot");
			const command: GuiCommand = {
				v: 1,
				commandId: "command-1",
				controllerId: "controller-1",
				type: "sessions.list",
				target: { kind: "workspace", projectId: "project-1" },
			};
			client.socket.send(JSON.stringify({ type: "command", command }));
			const result = await client.next(frame => frame.type === "result");
			expect(result.result).toMatchObject({ commandId: "command-1", ok: true });
			expect(worker.commands).toHaveLength(1);
		} finally {
			client.close();
		}
	});
});

test("worker events are broadcast with the server epoch and monotonic seq", async () => {
	await withServer(async (server, worker) => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		try {
			await client.next(frame => frame.type === "event");
			worker.emit({
				v: 1,
				serverEpoch: "worker-epoch",
				seq: 999,
				target: { kind: "workspace", projectId: "project-1" },
				type: "notice",
				payload: { message: "hi", level: "info" },
			});
			const frame = await client.next(
				entry => entry.type === "event" && (entry.event as GuiEvent).type === "notice",
			);
			const event = frame.event as GuiEvent;
			expect(event.serverEpoch).toBe(server.events.epoch);
			expect(event.seq).toBeGreaterThan(0);
			expect(event.payload).toEqual({ message: "hi", level: "info" });
		} finally {
			client.close();
		}
	});
});

test("a client applies events produced while its opening snapshot is captured", async () => {
	await withServer(async (server, worker) => {
		worker.snapshotHook = () =>
			worker.emit({
				v: 1,
				serverEpoch: "worker-epoch",
				seq: 1,
				target: { kind: "workspace", projectId: "project-1" },
				type: "notice",
				payload: { level: "info", message: "during snapshot" },
			});
		const { token } = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", token]);
		try {
			const first = (await client.next(frame => frame.type === "event")).event as GuiEvent;
			const second = (await client.next(frame => frame.type === "event")).event as GuiEvent;
			expect(first.type).toBe("snapshot");
			const state = applyEvent(applyEvent(initialState(), first), second);
			expect(state.notices.map(notice => notice.message)).toEqual(["during snapshot"]);
		} finally {
			client.close();
		}
	});
});

test("resume from another epoch or an expired cursor returns a fresh snapshot", async () => {
	await withServer(async server => {
		const { token } = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", token]);
		try {
			await client.next(frame => frame.type === "event");
			client.socket.send(JSON.stringify({ type: "resume", epoch: "previous", cursor: server.events.cursor }));
			const wrongEpoch = (await client.next(frame => frame.type === "event")).event as GuiEvent;
			expect(wrongEpoch.type).toBe("snapshot");
			expect(wrongEpoch.serverEpoch).toBe(server.events.epoch);

			for (let i = 0; i < 513; i++)
				server.events.publish({
					v: 1,
					serverEpoch: "worker",
					seq: i + 1,
					target: { kind: "workspace", projectId: "project-1" },
					type: "notice",
					payload: { message: "buffer window", level: "info" },
				});
			client.socket.send(JSON.stringify({ type: "resume", epoch: server.events.epoch, cursor: 0 }));
			const expired = (
				await client.next(frame => frame.type === "event" && (frame.event as GuiEvent).type === "snapshot")
			).event as GuiEvent;
			expect(expired.seq).toBe(server.events.cursor);
		} finally {
			client.close();
		}
	});
});

test("an unauthenticated websocket is refused", async () => {
	await withServer(async server => {
		await expect(connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1"])).rejects.toThrow();
	});
});

test("answers are forwarded to the worker, not executed as commands", async () => {
	await withServer(async (server, worker) => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		try {
			await client.next(frame => frame.type === "event");
			const scope: RuntimeScope = {
				kind: "runtime",
				projectId: "project-1",
				presetId: "legacy",
				sessionId: "s1",
				generation: 0,
			};
			client.socket.send(
				JSON.stringify({
					type: "answer",
					requestId: "interaction-1",
					scope,
					answer: { kind: "approval", decision: "deny" },
				}),
			);
			await Bun.sleep(20);
			expect(worker.answers).toEqual([
				{ requestId: "interaction-1", scope, answer: { kind: "approval", decision: "deny" } },
			]);
			expect(worker.commands).toHaveLength(0);
		} finally {
			client.close();
		}
	});
});

test("a duplicate command id is executed once even while the first copy is in flight", async () => {
	await withServer(async (server, worker) => {
		worker.delayMs = 80;
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		try {
			await client.next(frame => frame.type === "event");
			const command = {
				v: 1,
				commandId: "duplicate-1",
				controllerId: "controller-1",
				type: "jobs.list",
				target: { kind: "workspace", projectId: "project-1" },
			};
			client.socket.send(JSON.stringify({ type: "command", command }));
			client.socket.send(JSON.stringify({ type: "command", command }));
			const first = await client.next(frame => frame.type === "result");
			const second = await client.next(frame => frame.type === "result");
			expect((first.result as CommandResult).commandId).toBe("duplicate-1");
			expect((second.result as CommandResult).commandId).toBe("duplicate-1");
			expect((first.result as CommandResult).ok).toBe(true);
			expect(worker.commands.filter(item => item.commandId === "duplicate-1")).toHaveLength(1);
		} finally {
			client.close();
		}
	});
});

test("an answer without its runtime scope is rejected instead of approving anything", async () => {
	await withServer(async (server, worker) => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		try {
			await client.next(frame => frame.type === "event");
			client.socket.send(
				JSON.stringify({
					type: "answer",
					requestId: "interaction-1",
					answer: { kind: "approval", decision: "deny" },
				}),
			);
			const error = await client.next(frame => frame.type === "error");
			expect(error.code).toBe("bad_answer");
			expect(worker.answers).toHaveLength(0);
		} finally {
			client.close();
		}
	});
});

test("healthz is served without credentials but unknown paths are not", async () => {
	await withServer(async server => {
		expect(await (await fetch(`http://127.0.0.1:${server.port}/healthz`)).text()).toBe("ok");
		expect((await fetch(`http://127.0.0.1:${server.port}/nope`)).status).toBe(404);
		expect((await fetch(`http://127.0.0.1:${server.port}/`)).status).toBe(200);
	});
});

test("only the control window may command and another window can take over", async () => {
	await withServer(async (server, worker) => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const first = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		const second = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		const command: GuiCommand = {
			v: 1,
			commandId: "command-readonly",
			controllerId: "controller-readonly",
			type: "sessions.list",
			target: { kind: "workspace", projectId: "project-1" },
		};
		try {
			expect((await first.next(frame => frame.type === "hello")).control).toBe(true);
			expect((await second.next(frame => frame.type === "hello")).control).toBe(false);

			second.socket.send(JSON.stringify({ type: "command", command }));
			expect(await second.next(frame => frame.type === "error")).toMatchObject({
				code: "read_only",
				commandId: command.commandId,
			});
			expect(worker.commands).toHaveLength(0);

			second.socket.send(JSON.stringify({ type: "takeControl" }));
			expect((await second.next(frame => frame.type === "hello" && frame.control === true)).control).toBe(true);
			expect((await first.next(frame => frame.type === "hello")).control).toBe(false);

			first.socket.send(JSON.stringify({ type: "command", command }));
			expect((await first.next(frame => frame.type === "error")).code).toBe("read_only");

			second.socket.send(JSON.stringify({ type: "command", command: { ...command, type: "unknown" } }));
			expect(await second.next(frame => frame.type === "error")).toMatchObject({
				code: "bad_command",
				commandId: command.commandId,
			});
			second.socket.send(JSON.stringify({ type: "command", command }));
			expect((await second.next(frame => frame.type === "result")).result).toMatchObject({ ok: true });
			expect(worker.commands).toHaveLength(1);
		} finally {
			first.close();
			second.close();
		}
	});
});

test("duplicate command ids execute once and replay the cached result", async () => {
	await withServer(async (server, worker) => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		const command: GuiCommand = {
			v: 1,
			commandId: "command-dedupe",
			controllerId: "controller-dedupe",
			type: "sessions.list",
			target: { kind: "workspace", projectId: "project-1" },
		};
		try {
			await client.next(frame => frame.type === "hello");
			client.socket.send(JSON.stringify({ type: "command", command }));
			client.socket.send(JSON.stringify({ type: "command", command }));
			const first = await client.next(frame => frame.type === "result");
			const second = await client.next(frame => frame.type === "result");
			expect(first.result).toMatchObject({ commandId: "command-dedupe", ok: true });
			expect(second.result).toEqual(first.result);
			expect(worker.commands).toHaveLength(1);
		} finally {
			client.close();
		}
	});
});

test("losing the control window cancels pending interactions", async () => {
	await withServer(async (server, worker) => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		const scope = {
			kind: "runtime" as const,
			projectId: "project-1",
			presetId: "legacy",
			sessionId: "session-1",
			generation: 0,
		};
		await client.next(frame => frame.type === "hello");
		worker.emit({
			v: 1,
			serverEpoch: "worker-epoch",
			seq: 1,
			target: scope,
			type: "interaction",
			payload: { requestId: "interaction-9", scope, kind: "approval", title: "允许？", createdAt: 1 },
		});
		await client.next(frame => frame.type === "event" && (frame.event as GuiEvent).type === "interaction");
		client.close();
		await Bun.sleep(200);
		expect(worker.cancelled).toContain("interaction-9");
	});
});

test("an authenticated window can mint a fresh one-shot ticket", async () => {
	await withServer(async server => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const unauthorized = await fetch(`http://127.0.0.1:${server.port}/api/ticket`, {
			method: "POST",
			headers: { origin: originOf(server) },
		});
		expect(unauthorized.status).toBe(401);
		const minted = await fetch(`http://127.0.0.1:${server.port}/api/ticket`, {
			method: "POST",
			headers: { authorization: `Bearer ${session.token}`, origin: originOf(server) },
		});
		expect(minted.status).toBe(200);
		const { ticket } = (await minted.json()) as { ticket: string };
		expect((await redeem(server, originOf(server), ticket)).status).toBe(200);
	});
});

test("the built workbench is served from the configured web root", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gui-web-"));
	await Bun.write(path.join(dir, "index.html"), "<html><body>workbench-shell</body></html>");
	await Bun.write(path.join(dir, "app-abc123.js"), "console.log('ok')");
	const worker = new FakeWorker();
	const server = await startGuiServer({ worker, webRoot: dir });
	try {
		const page = await fetch(`http://127.0.0.1:${server.port}/`);
		expect(await page.text()).toContain("workbench-shell");
		const asset = await fetch(`http://127.0.0.1:${server.port}/app-abc123.js`);
		expect(asset.headers.get("content-type")).toContain("javascript");
		expect((await fetch(`http://127.0.0.1:${server.port}/missing.js`)).status).toBe(404);
	} finally {
		await server.stop();
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("an unbuilt workbench gives the user the command to prepare the frontend", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gui-empty-"));
	const worker = new FakeWorker();
	const server = await startGuiServer({ worker, webRoot: dir });
	try {
		const page = await (await fetch(`http://127.0.0.1:${server.port}/`)).text();
		expect(page).toContain("bun run z9t:prepare");
	} finally {
		await server.stop();
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("concurrent re-snapshots deliver a flooding event log without gaps or duplicates", async () => {
	await withServer(async (server, worker) => {
		const { token } = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const clients: SocketClient[] = [];
		try {
			for (let i = 0; i < 3; i++) {
				const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", token]);
				await client.next(frame => frame.type === "event");
				clients.push(client);
			}
			// Every socket is connected and past its opening snapshot. The three
			// re-snapshots now overlap: each one's hook publishes an event while
			// later sockets have not entered their own snapshot window yet, so the
			// flood must reach each client exactly once through broadcast + replay.
			worker.snapshotDelayMs = 60;
			let flood = 0;
			worker.snapshotHook = () => worker.emit(noticeEvent(`during-${++flood}`));
			for (const client of clients) client.socket.send(JSON.stringify({ type: "resume", cursor: 999_999 }));
			for (const client of clients) {
				const events: GuiEvent[] = [];
				for (let i = 0; i < 4; i++)
					events.push((await client.next(frame => frame.type === "event")).event as GuiEvent);
				const snapshots = events.filter(event => event.type === "snapshot");
				expect(snapshots).toHaveLength(1);
				expect(
					events
						.filter(event => event.type === "notice")
						.map(event => event.payload.message)
						.sort(),
				).toEqual(["during-1", "during-2", "during-3"]);
			}
		} finally {
			for (const client of clients) client.close();
		}
	});
});

test("a resume that would need its own snapshot defers to the opening snapshot in flight", async () => {
	await withServer(async (server, worker) => {
		worker.snapshotDelayMs = 50;
		let snapshots = 0;
		worker.snapshotHook = () => snapshots++;
		const { token } = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", token]);
		try {
			// The opening snapshot is still being built. Both resumes arrive while
			// this socket is inside snapshotSockets: one that would itself need a
			// snapshot must not build a second one, and a replayable one must not
			// emit anything ahead of the opening snapshot frame.
			client.socket.send(JSON.stringify({ type: "resume", cursor: 999_999 }));
			client.socket.send(JSON.stringify({ type: "resume", cursor: 0 }));
			const first = (await client.next(frame => frame.type === "event")).event as GuiEvent;
			expect(first.type).toBe("snapshot");
			worker.emit(noticeEvent("after"));
			const second = (await client.next(frame => frame.type === "event")).event as GuiEvent;
			expect(second.type).toBe("notice");
			expect(second.payload).toEqual({ level: "info", message: "after" });
			expect(snapshots).toBe(1);
		} finally {
			client.close();
		}
	});
});

test("an epoch reset during the opening snapshot retries once under the new epoch", async () => {
	await withServer(async (server, worker) => {
		let snapshots = 0;
		worker.snapshotHook = () => {
			snapshots++;
			if (snapshots === 1) server.events.reset("epoch-2");
		};
		const { token } = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", token]);
		try {
			const snapshotFrame = (
				await client.next(frame => frame.type === "event" && (frame.event as GuiEvent).type === "snapshot")
			).event as GuiEvent;
			expect(snapshots).toBe(2);
			expect(snapshotFrame.serverEpoch).toBe("epoch-2");
			expect(snapshotFrame.seq).toBe(0);
			worker.emit(noticeEvent("after-reset"));
			const next = (
				await client.next(frame => frame.type === "event" && (frame.event as GuiEvent).type === "notice")
			).event as GuiEvent;
			expect(next.serverEpoch).toBe("epoch-2");
			expect(next.seq).toBe(1);
		} finally {
			client.close();
		}
	});
});

test("the command result cache evicts the oldest entry beyond 128 and re-executes it", async () => {
	await withServer(async (server, worker) => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		const command = (id: string): GuiCommand => ({
			v: 1,
			commandId: id,
			controllerId: "cache-window",
			type: "sessions.list",
			target: { kind: "workspace", projectId: "project-1" },
		});
		try {
			await client.next(frame => frame.type === "event");
			for (let i = 0; i < 129; i++)
				client.socket.send(JSON.stringify({ type: "command", command: command(`cache-${i}`) }));
			for (let i = 0; i < 129; i++)
				await client.next(
					frame => frame.type === "result" && (frame.result as CommandResult).commandId === `cache-${i}`,
				);
			expect(worker.commands).toHaveLength(129);

			client.socket.send(JSON.stringify({ type: "command", command: command("cache-0") }));
			await client.next(frame => frame.type === "result" && (frame.result as CommandResult).commandId === "cache-0");
			expect(worker.commands.filter(item => item.commandId === "cache-0")).toHaveLength(2);

			client.socket.send(JSON.stringify({ type: "command", command: command("cache-128") }));
			await client.next(
				frame => frame.type === "result" && (frame.result as CommandResult).commandId === "cache-128",
			);
			expect(worker.commands.filter(item => item.commandId === "cache-128")).toHaveLength(1);
		} finally {
			client.close();
		}
	});
});

test("a supervising worker's recovery resets the epoch and re-snapshots connected sockets", async () => {
	const inner = new FakeWorker();
	const worker = new RecoverableWorker(inner);
	const server = await startGuiServer({ worker });
	try {
		const { token } = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", token]);
		try {
			const initial = (await client.next(frame => frame.type === "event")).event as GuiEvent;
			expect(initial.type).toBe("snapshot");
			const firstEpoch = initial.serverEpoch;
			worker.recover({
				workspace: { kind: "workspace", projectId: "project-1" },
				runtime: { kind: "runtime", projectId: "project-1", presetId: "legacy", sessionId: "s9", generation: 4 },
			});
			const notice = (
				await client.next(frame => frame.type === "event" && (frame.event as GuiEvent).type === "notice")
			).event as GuiEvent;
			const fresh = (
				await client.next(frame => frame.type === "event" && (frame.event as GuiEvent).type === "snapshot")
			).event as GuiEvent;
			expect(notice.serverEpoch).not.toBe(firstEpoch);
			expect(notice.seq).toBe(1);
			expect((notice.payload as { message: string }).message).toContain("已重新启动");
			expect(fresh.serverEpoch).toBe(notice.serverEpoch);
			// A subsequent broadcast rides the new epoch with a continuing cursor.
			inner.emit(noticeEvent("after-recovery"));
			const after = (
				await client.next(frame => frame.type === "event" && (frame.event as GuiEvent).type === "notice")
			).event as GuiEvent;
			expect(after.serverEpoch).toBe(notice.serverEpoch);
			expect(after.seq).toBe(2);
		} finally {
			client.close();
		}
	} finally {
		await server.stop();
	}
});
