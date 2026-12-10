import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
	CommandResult,
	GuiCommand,
	GuiInteractionAnswer,
	GuiEvent,
	GuiSnapshot,
	RuntimeScope,
} from "@z9t/workflow-ui-protocol";
import type { WorkerSpawnOptions } from "../src/gui/worker-client";
import type { WorkerScopeInfo } from "../src/gui/worker-protocol";
import { GuiWorkerSupervisor } from "../src/gui/worker-supervisor";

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

class FakeClient {
	static instances: FakeClient[] = [];
	static count = 0;
	readonly events = new Set<(event: GuiEvent) => void>();
	readonly exits = new Set<(code: number) => void>();
	readonly commands: GuiCommand[] = [];
	readonly optionsSeen: WorkerSpawnOptions;
	readonly index: number;
	waitReadyError?: Error;
	/** Blocks waitReady until released; lets tests hold a swap in flight. */
	waitGate?: Promise<void>;
	reportedSnapshot = snapshot;
	closed = false;
	projectId = "project-1";

	constructor(options: WorkerSpawnOptions) {
		this.optionsSeen = options;
		this.index = ++FakeClient.count;
		FakeClient.instances.push(this);
	}

	get scope(): WorkerScopeInfo {
		return {
			workspace: { kind: "workspace", projectId: this.projectId },
			runtime: {
				kind: "runtime",
				projectId: this.projectId,
				presetId: this.optionsSeen.preset ?? "legacy",
				sessionId: `session-${this.index}`,
				generation: this.index,
			},
		};
	}

	async waitReady(): Promise<WorkerScopeInfo> {
		if (this.waitReadyError) throw this.waitReadyError;
		if (this.waitGate) await this.waitGate;
		return this.scope;
	}

	async snapshot(): Promise<GuiSnapshot> {
		return this.reportedSnapshot;
	}

	async execute(command: GuiCommand): Promise<CommandResult> {
		this.commands.push(command);
		return { commandId: command.commandId, ok: true, data: { echoed: command.type } };
	}

	answerInteraction(_requestId: string, _scope: RuntimeScope, _answer: GuiInteractionAnswer): void {}
	cancelInteraction(_requestId: string): void {}

	onEvent(listener: (event: GuiEvent) => void): () => void {
		this.events.add(listener);
		return () => this.events.delete(listener);
	}

	onExit(listener: (code: number) => void): () => void {
		this.exits.add(listener);
		return () => this.exits.delete(listener);
	}

	async close(): Promise<void> {
		this.closed = true;
	}

	emit(event: GuiEvent): void {
		for (const listener of this.events) listener(event);
	}

	exit(code: number): void {
		for (const listener of this.exits) listener(code);
	}
}

interface Supervision {
	supervisor: GuiWorkerSupervisor;
	recovered: WorkerScopeInfo[];
	exits: number[];
	clients(): FakeClient[];
}

function supervise(overrides: Partial<{ maxRestarts: number; minStableMs: number; preset: string }> = {}): Supervision {
	FakeClient.instances = [];
	FakeClient.count = 0;
	const recovered: WorkerScopeInfo[] = [];
	const exits: number[] = [];
	const supervisor = new GuiWorkerSupervisor({
		spawn: { home: "E:/home", cwd: "E:/workspace", ...(overrides.preset ? { preset: overrides.preset } : {}) },
		create: options => new FakeClient(options),
		restartBackoffMs: 1,
		minStableMs: 60_000,
		...(overrides.maxRestarts !== undefined ? { maxRestarts: overrides.maxRestarts } : {}),
		...(overrides.minStableMs !== undefined ? { minStableMs: overrides.minStableMs } : {}),
	});
	supervisor.onRecovered(scope => recovered.push(scope));
	supervisor.onExit(code => exits.push(code));
	return { supervisor, recovered, exits, clients: () => FakeClient.instances };
}

const selectCommand = (commandId: string, presetId: string): GuiCommand => ({
	v: 1,
	commandId,
	controllerId: "controller-1",
	type: "presets.select",
	target: { kind: "workspace", projectId: "project-1" },
	presetId,
});

const notice = (message: string): GuiEvent => ({
	v: 1,
	serverEpoch: "worker-epoch",
	seq: 1,
	target: { kind: "workspace", projectId: "project-1" },
	type: "notice",
	payload: { level: "info", message },
});

test("an unexpected worker exit is recovered by a replacement under a new scope", async () => {
	const { supervisor, recovered, clients } = supervise();
	await supervisor.waitReady();
	const [first] = clients();
	const seen: string[] = [];
	supervisor.onEvent(event => seen.push((event.payload as { message: string }).message));

	first.exit(1);
	await Bun.sleep(20);

	expect(clients()).toHaveLength(2);
	expect(first.closed).toBe(true);
	expect(recovered).toHaveLength(1);
	expect(recovered[0]!.runtime.presetId).toBe("legacy");
	expect(supervisor.scope).toBe(recovered[0]);
	// Events now flow from the replacement, and commands follow the new child.
	clients()[1]!.emit(notice("from-replacement"));
	expect(seen).toEqual(["from-replacement"]);
	await supervisor.execute({
		v: 1,
		commandId: "c1",
		controllerId: "controller-1",
		type: "sessions.list",
		target: { kind: "workspace", projectId: "project-1" },
	});
	expect(clients()[1]!.commands).toHaveLength(1);
	expect(first.commands).toHaveLength(0);
	await supervisor.close();
});

test("switching workspaces replaces the worker only after validating a directory and changes its command scope", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gui-workspace-switch-"));
	const first = path.join(root, "first");
	const second = path.join(root, "second");
	const home = path.join(root, "home");
	await Promise.all([fs.mkdir(first), fs.mkdir(second), fs.mkdir(home)]);
	const clients: FakeClient[] = [];
	const supervisor = new GuiWorkerSupervisor({
		spawn: { home, cwd: first, permissions: "full" },
		create: options => {
			const client = new FakeClient(options);
			client.projectId = options.cwd === first ? "one" : "two";
			client.reportedSnapshot = {
				...snapshot,
				workspace: { ...snapshot.workspace, cwd: options.cwd, projectId: client.projectId },
			};
			clients.push(client);
			return client;
		},
	});
	try {
		await supervisor.waitReady();
		const command = {
			v: 1,
			commandId: "switch",
			controllerId: "test",
			type: "workspaces.select",
			target: { kind: "workspace", projectId: "one" },
			path: second,
		} as const;
		expect((await supervisor.execute({ ...command, path: path.join(root, "missing") })).ok).toBe(false);
		expect(clients).toHaveLength(1);
		expect((await supervisor.execute(command)).ok).toBe(true);
		expect(clients[1]?.optionsSeen.permissions).toBeUndefined();
		expect((await supervisor.snapshot()).workspace).toMatchObject({ projectId: "two", cwd: second });
		expect((await supervisor.execute(command)).code).toBe("stale_scope");
	} finally {
		await supervisor.close();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("recovery gives up after consecutive crashes and reports a permanent death", async () => {
	const { supervisor, recovered, exits, clients } = supervise({ maxRestarts: 2 });
	await supervisor.waitReady();

	clients()[0]!.exit(1);
	await Bun.sleep(20);
	clients()[1]!.exit(1);
	await Bun.sleep(20);
	clients()[2]!.exit(1);
	await Bun.sleep(20);

	expect(exits).toEqual([1]);
	expect(recovered).toHaveLength(2);
	expect(clients()).toHaveLength(3);
	// A later exit of the (dead) last child reports the permanent death again
	// but never spawns another replacement.
	clients()[2]!.exit(1);
	await Bun.sleep(20);
	expect(exits).toEqual([1, 1]);
	expect(clients()).toHaveLength(3);
	await supervisor.close();
});

test("a worker that stayed healthy past the stable window refills the crash budget", async () => {
	const { supervisor, exits, clients } = supervise({ maxRestarts: 1, minStableMs: 5 });
	await supervisor.waitReady();

	clients()[0]!.exit(1);
	await Bun.sleep(30);
	clients()[1]!.exit(1);
	await Bun.sleep(30);
	// The replacement stayed past minStableMs before dying, so the budget was
	// refilled and this crash is recovered instead of fatal.
	clients()[2]!.exit(1);
	await Bun.sleep(30);
	expect(exits).toEqual([]);
	expect(clients()).toHaveLength(4);
	await supervisor.close();
});

test("a preset select swaps to a child spawned with the new preset environment", async () => {
	const { supervisor, recovered, clients } = supervise();
	await supervisor.waitReady();

	const result = await supervisor.execute(selectCommand("p1", "alpha"));

	expect(result).toMatchObject({ commandId: "p1", ok: true, data: { preset: "alpha" } });
	expect(clients()).toHaveLength(2);
	expect(clients()[1]!.optionsSeen.preset).toBe("alpha");
	expect(clients()[1]!.optionsSeen.resume).toBeUndefined();
	expect(clients()[0]!.closed).toBe(true);
	expect(recovered).toHaveLength(1);
	expect(supervisor.scope?.runtime.presetId).toBe("alpha");
	await supervisor.close();
});

test("selecting the active preset succeeds without spawning a replacement", async () => {
	const { supervisor, recovered, clients } = supervise({ preset: "alpha" });
	await supervisor.waitReady();

	const result = await supervisor.execute(selectCommand("p2", "alpha"));

	expect(result).toMatchObject({ ok: true, data: { preset: "alpha" } });
	expect(clients()).toHaveLength(1);
	expect(recovered).toHaveLength(0);
	await supervisor.close();
});

test("switching presets leaves a live answer running in its original worker", async () => {
	const { supervisor, clients } = supervise();
	try {
		const { runtime } = await supervisor.waitReady();
		const [first] = clients();
		first.reportedSnapshot = {
			...snapshot,
			runtime: { scope: runtime, session: runtime, status: "running", permissions: "manual", plan: false, jobs: [] },
		};
		await expect(supervisor.execute(selectCommand("busy", "alpha"))).rejects.toThrow(/仍在运行/);
		expect(first.closed).toBe(false);
		expect(clients()).toHaveLength(1);
	} finally {
		await supervisor.close();
	}
});

test("a crash after switching presets recovers under the newly selected preset", async () => {
	const { supervisor, clients } = supervise();
	try {
		await supervisor.waitReady();
		await supervisor.execute(selectCommand("p1", "alpha"));
		const { promise, resolve } = Promise.withResolvers<WorkerScopeInfo>();
		supervisor.onRecovered(resolve);

		clients()[1]!.exit(1);

		expect((await promise).runtime.presetId).toBe("alpha");
		expect(clients()[2]!.optionsSeen.preset).toBe("alpha");
	} finally {
		await supervisor.close();
	}
});

test("a preset select while a swap is already in flight is rejected instead of queued", async () => {
	FakeClient.instances = [];
	FakeClient.count = 0;
	const gate = Promise.withResolvers<void>();
	const supervisor = new GuiWorkerSupervisor({
		spawn: { home: "E:/home", cwd: "E:/workspace" },
		create: options => {
			const client = new FakeClient(options);
			if (FakeClient.count >= 2) client.waitGate = gate.promise;
			return client;
		},
		restartBackoffMs: 1,
	});
	await supervisor.waitReady();

	const pending = supervisor.execute(selectCommand("p1", "alpha"));
	await Bun.sleep(10);
	await expect(supervisor.execute(selectCommand("p2", "beta"))).rejects.toThrow(/正在重启或切换预设/);
	gate.resolve();
	const result = await pending;
	expect(result).toMatchObject({ ok: true, data: { preset: "alpha" } });
	expect(FakeClient.instances).toHaveLength(2);
	await supervisor.close();
});

test("a replacement that never becomes ready is a permanent death, not a retry loop", async () => {
	FakeClient.instances = [];
	FakeClient.count = 0;
	const exits: number[] = [];
	const supervisor = new GuiWorkerSupervisor({
		spawn: { home: "E:/home", cwd: "E:/workspace" },
		create: options => {
			const client = new FakeClient(options);
			// The replacement built for the first recovery never becomes ready.
			if (FakeClient.count === 2) client.waitReadyError = new Error("worker 启动超时");
			return client;
		},
		restartBackoffMs: 1,
		minStableMs: 60_000,
		maxRestarts: 3,
	});
	supervisor.onExit(code => exits.push(code));
	await supervisor.waitReady();

	FakeClient.instances[0]!.exit(1);
	await Bun.sleep(20);

	expect(exits).toEqual([1]);
	expect(FakeClient.instances).toHaveLength(2);
	// No further replacement is spawned after the permanent death.
	FakeClient.instances[1]!.exit(1);
	await Bun.sleep(20);
	expect(FakeClient.instances).toHaveLength(2);
	await supervisor.close();
});
