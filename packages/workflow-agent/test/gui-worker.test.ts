import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { expect, test } from "bun:test";
import { GUI_PROTOCOL_VERSION, type GuiCommand } from "@my-agent/workflow-ui-protocol";
import { guiWorkerEnvironment, GuiWorkerClient } from "../src/gui/worker-client";
import { GuiWorkerSupervisor } from "../src/gui/worker-supervisor";
import { HOST_TEST_TIMEOUT } from "./helpers";

test("a replacement worker cannot inherit the launcher session from a different preset", () => {
	const previous = process.env.MY_AGENT_GUI_RESUME;
	try {
		const session = path.join("fixture", "old-session.jsonl");
		process.env.MY_AGENT_GUI_RESUME = session;
		const options = { home: os.tmpdir(), cwd: os.tmpdir(), preset: "coding" };
		expect(guiWorkerEnvironment(options, "worker-token").MY_AGENT_GUI_RESUME).toBeUndefined();
		expect(guiWorkerEnvironment({ ...options, resume: session }, "worker-token").MY_AGENT_GUI_RESUME).toBe(session);
	} finally {
		if (previous === undefined) delete process.env.MY_AGENT_GUI_RESUME;
		else process.env.MY_AGENT_GUI_RESUME = previous;
	}
});

test(
	"worker client performs a real handshake, snapshot and command roundtrip",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gui-worker-"));
		const home = path.join(root, "home");
		const cwd = path.join(root, "workspace");
		await fs.mkdir(cwd, { recursive: true });
		const client = GuiWorkerClient.spawn({ home, cwd, demo: true, readyTimeoutMs: HOST_TEST_TIMEOUT });
		try {
			const scope = await client.waitReady();
			expect(scope.runtime.sessionId.length).toBeGreaterThan(0);
			expect(scope.runtime.generation).toBe(0);
			expect(scope.workspace.projectId).toMatch(/^[0-9a-f]{64}$/);

			const initial = await client.snapshot();
			expect(initial.v).toBe(1);
			expect(initial.workspace.projectId).toBe(scope.workspace.projectId);
			expect(initial.workspace.models?.length).toBeGreaterThanOrEqual(1);
			expect(initial.runtime?.session.sessionId).toBe(scope.runtime.sessionId);
			expect(initial.pending).toEqual([]);

			const command: GuiCommand = {
				v: GUI_PROTOCOL_VERSION,
				commandId: "worker-command-1",
				controllerId: "worker-controller-1",
				type: "sessions.list",
				target: scope.workspace,
			};
			const result = await client.execute(command);
			expect(result.ok).toBe(true);
			expect((result.data as { sessions: unknown[] }).sessions.length).toBeGreaterThanOrEqual(1);

			const stale = await client.execute({
				...command,
				commandId: "worker-command-2",
				type: "chat.stop",
				target: { ...scope.runtime, generation: scope.runtime.generation + 5 },
			} as GuiCommand);
			expect(stale.ok).toBe(false);
			expect(stale.code).toBe("stale_scope");

			const projectRead = await client.execute({
				...command,
				commandId: "worker-project-read",
				type: "project.read",
			} as GuiCommand);
			expect(projectRead.ok, projectRead.message).toBe(true);
			const project = (projectRead.data as { project: { revision: number; tasks: unknown[] } }).project;
			expect(project.revision).toBe(0);

			const applied = await client.execute({
				...command,
				commandId: "worker-project-apply",
				type: "project.apply",
				expectedRevision: project.revision,
				command: { type: "create", title: "GUI 集成任务" },
			} as GuiCommand);
			expect(applied.ok, applied.message).toBe(true);
			const after = (applied.data as { project: { revision: number; tasks: { title: string }[] } }).project;
			expect(after.revision).toBe(1);
			expect(after.tasks[0]?.title).toBe("GUI 集成任务");

			const draftKey = {
				presetId: scope.runtime.presetId,
				sessionId: scope.runtime.sessionId,
				channelId: "main",
			};
			const saved = await client.execute({
				...command,
				commandId: "worker-ui-save",
				type: "ui.save",
				expectedRevision: 0,
				update: { drafts: [{ key: draftKey, text: "未发送草稿" }] },
			} as GuiCommand);
			expect(saved.ok, saved.message).toBe(true);
			const ui = await client.execute({
				...command,
				commandId: "worker-ui-read",
				type: "ui.read",
			} as GuiCommand);
			expect(ui.ok).toBe(true);
			const drafts = (ui.data as { ui: { drafts: { key: typeof draftKey; text: string }[] } }).ui.drafts;
			expect(drafts.find(entry => entry.key.channelId === "main")?.text).toBe("未发送草稿");

			const traces = await client.execute({
				...command,
				commandId: "worker-traces-list",
				type: "traces.list",
			} as GuiCommand);
			expect(traces.ok, traces.message).toBe(true);
			expect(Array.isArray((traces.data as { traces: unknown[] }).traces)).toBe(true);
		} finally {
			await client.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"a cross-preset continuation only replaces the worker after opening the requested saved session",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gui-cross-preset-"));
		const options = {
			home: path.join(root, "home"),
			cwd: path.join(root, "workspace"),
			demo: true,
			readyTimeoutMs: HOST_TEST_TIMEOUT,
		};
		await fs.mkdir(options.cwd, { recursive: true });
		const source = GuiWorkerClient.spawn({ ...options, preset: "chat" });
		let supervisor: GuiWorkerSupervisor | undefined;
		try {
			const saved = (await source.waitReady()).runtime;
			await source.close();
			supervisor = new GuiWorkerSupervisor({ spawn: options });
			const active = await supervisor.waitReady();
			const select = (sessionId: string): GuiCommand => ({
				v: GUI_PROTOCOL_VERSION,
				type: "presets.select",
				commandId: sessionId,
				controllerId: "cross-preset",
				target: active.workspace,
				presetId: "chat",
				sessionId,
			});
			await expect(supervisor.execute(select("missing"))).rejects.toThrow();
			expect((await supervisor.snapshot()).runtime?.session).toMatchObject({
				presetId: active.runtime.presetId,
				sessionId: active.runtime.sessionId,
			});
			const result = await supervisor.execute(select(saved.sessionId));
			expect(result.ok).toBe(true);
			expect((await supervisor.snapshot()).runtime?.session).toMatchObject({
				presetId: saved.presetId,
				sessionId: saved.sessionId,
			});
		} finally {
			await supervisor?.close();
			await source.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	HOST_TEST_TIMEOUT * 3,
);
