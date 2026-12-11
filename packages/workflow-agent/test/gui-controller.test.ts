import { expect, test } from "bun:test";
import type {
	GuiCommand,
	JobSummary,
	ResourceSummary,
	RuntimeScope,
	SessionKey,
	SessionSummary,
} from "@z9t/workflow-ui-protocol";
import { GuiController, type GuiControllerDeps, type RuntimePort, type WorkspacePort } from "../src/gui/controller";

const PROJECT = "project-1";
const scope: RuntimeScope = {
	kind: "runtime",
	projectId: PROJECT,
	presetId: "default",
	sessionId: "session-1",
	generation: 3,
};
const workspaceScope = { kind: "workspace" as const, projectId: PROJECT };

function command(value: Record<string, unknown>): GuiCommand {
	return {
		v: 1,
		commandId: "command-1",
		controllerId: "controller-1",
		...value,
	} as GuiCommand;
}

interface Calls {
	refused: string[];
	activated: SessionKey[];
	newSessions: number;
	stopped: number;
	submitted: string[];
	plan: boolean[];
	permissions: string[];
	presets: string[];
	projectApplies: { command: unknown; expectedRevision: number }[];
	uiSaves: { update: unknown; expectedRevision: number }[];
}

function fixture(overrides: { allows?: boolean; goal?: boolean; withRuntime?: boolean; conflict?: boolean } = {}) {
	const calls: Calls = {
		refused: [],
		activated: [],
		newSessions: 0,
		stopped: 0,
		submitted: [],
		plan: [],
		permissions: [],
		presets: [],
		projectApplies: [],
		uiSaves: [],
	};
	const sessions: SessionSummary[] = [
		{ key: { presetId: "default", sessionId: "session-1" }, title: "当前", updatedAt: 1, active: true },
	];
	const resources: ResourceSummary[] = [{ kind: "tool", key: "bash", enabled: true, temporary: false, label: "bash" }];
	const jobs: JobSummary[] = [{ id: "job-1", command: "bun test", status: "running", startedAt: 1 }];
	const project = {
		v: 1 as const,
		projectId: "project-1",
		workspace: "E:/workspace",
		revision: 0,
		tasks: [],
		updatedAt: 0,
	};
	const uiState = { v: 1 as const, revision: 0, view: {}, drafts: [], updatedAt: 0 };
	const workspace: WorkspacePort = {
		searchSessions: async () => ({ hits: [], unreadable: 0 }),
		cwd: () => "E:/workspace",
		sessions: async () => sessions,
		presets: () => [{ id: "default", label: "默认", light: false }],
		resources: () => resources,
		tracesEnabled: () => false,
		newSession: async () => {
			calls.newSessions++;
			return { presetId: "default", sessionId: "new-session" };
		},
		activateSession: async key => {
			calls.activated.push(key);
		},
		organizeSession: async () => undefined,
		readSession: async (key, cursor) => ({
			v: 1,
			session: key,
			cursor: null,
			entries: [{ id: "e1", role: "user", text: `cursor:${cursor ?? "newest"}`, at: 1 }],
		}),
		selectPreset: async () => {
			throw Object.assign(new Error("预设切换需要终端交接"), { code: "restart_required" });
		},
		jobs: () => jobs,
		jobOutput: (_id, cursor) => ({ text: "tail", cursor: cursor ?? 0, truncated: false }),
		stopJob: async () => {
			calls.refused.push("job-stopped");
		},
		pending: () => [],
		answer: async () => undefined,
		revokeResource: async (kind, key) => {
			calls.refused.push(`revoke:${kind}:${key}`);
		},
		project: async () => project,
		applyProject: async (command, expectedRevision) => {
			if (overrides.conflict) throw Object.assign(new Error("项目已被其他窗口修改"), { code: "conflict" });
			calls.projectApplies.push({ command, expectedRevision });
			return { ...project, revision: expectedRevision + 1 };
		},
		memory: async () => ({ mode: "review", revision: 0, entries: [], pending: [] }),
		applyMemory: async () => {
			throw new Error("测试未配置项目记忆写入");
		},
		ui: async () => uiState,
		saveUi: async (update, expectedRevision) => {
			calls.uiSaves.push({ update, expectedRevision });
			return { ...uiState, revision: expectedRevision + 1 };
		},
		models: () => [
			{ key: "opencode-go/deepseek", provider: "opencode-go", id: "deepseek", label: "DeepSeek", configured: true },
		],
		traces: async () => [],
		traceRead: async () => {
			throw Object.assign(new Error("未找到轨迹"), { code: "invalid" });
		},
		traceCompare: async (left, right) => ({ left, right, diff: "", truncated: false }),
	};
	const runtime: RuntimePort = {
		scope: () => scope,
		status: () => "idle",
		model: () => ({ provider: "opencode-go", id: "deepseek-v4.1-flash" }),
		plan: () => false,
		permissions: () => "manual",
		goal: () => (overrides.goal ? { objective: "ship GUI", status: "active", tokensUsed: 1 } : undefined),
		submit: async text => {
			if (text === "refused") return { admitted: false, error: "会话忙" };
			calls.submitted.push(text);
			return { admitted: true };
		},
		stop: async () => {
			calls.stopped++;
		},
		pauseGoal: async () => undefined,
		dropGoal: async () => undefined,
		setPlan: plan => calls.plan.push(plan),
		setPermissions: async mode => {
			calls.permissions.push(mode);
			return undefined;
		},
		selectModel: async () => undefined,
		setTracesEnabled: () => undefined,
		sidechatSubmit: async (channelId, prompt) => ({
			channelId,
			conversationKey: "side-key",
			replyText: `侧聊：${prompt}`,
			at: 1,
			scope,
		}),
		sidechatStop: async () => undefined,
	};
	const deps: GuiControllerDeps = {
		projectId: PROJECT,
		serverEpoch: () => "epoch-1",
		cursor: () => 7,
		allowsController: () => overrides.allows ?? true,
		workspace,
		runtime: () => (overrides.withRuntime === false ? undefined : runtime),
	};
	return { controller: new GuiController(deps), calls, sessions, resources, jobs };
}

async function refusedCode(controller: GuiController, value: GuiCommand): Promise<string | undefined> {
	const result = await controller.execute(value);
	expect(result.ok).toBe(false);
	return result.code;
}

test("snapshot merges workspace, runtime, goal and pending state", async () => {
	const { controller, sessions } = fixture({ goal: true });
	const snapshot = await controller.snapshot();
	expect(snapshot.serverEpoch).toBe("epoch-1");
	expect(snapshot.cursor).toBe(7);
	expect(snapshot.workspace.projectId).toBe(PROJECT);
	expect(snapshot.workspace.sessions).toEqual(sessions);
	expect(snapshot.runtime?.status).toBe("idle");
	expect(snapshot.runtime?.goal?.objective).toBe("ship GUI");
	expect(snapshot.pending).toEqual([]);
});

test("workspace reads return server projections, never browser-supplied paths", async () => {
	const { controller } = fixture();
	const listed = await controller.execute(command({ type: "sessions.list", target: workspaceScope }));
	expect(listed.ok).toBe(true);
	expect((listed.data as { sessions: SessionSummary[] }).sessions).toHaveLength(1);
	const read = await controller.execute(
		command({
			type: "sessions.read",
			target: workspaceScope,
			session: { presetId: "default", sessionId: "session-1" },
			cursor: "cursor-1",
		}),
	);
	expect(read.ok).toBe(true);
	expect((read.data as { page: { entries: { text: string }[] } }).page.entries[0]?.text).toBe("cursor:cursor-1");
});

test("a command for another project is refused with stale_scope", async () => {
	const { controller } = fixture();
	expect(
		await refusedCode(
			controller,
			command({ type: "sessions.list", target: { kind: "workspace", projectId: "other-project" } }),
		),
	).toBe("stale_scope");
});

test("a runtime command with a stale generation is refused", async () => {
	const { controller } = fixture();
	expect(
		await refusedCode(
			controller,
			command({ type: "chat.submit", target: { ...scope, generation: 2 }, text: "hello" }),
		),
	).toBe("stale_scope");
});

test("a runtime command before activation is refused", async () => {
	const { controller } = fixture({ withRuntime: false });
	// Any runtime command must fail before it reaches a port.
	const result = await controller.execute(command({ type: "chat.stop", target: scope }));
	expect(result).toMatchObject({ ok: false, code: "stale_scope" });
});

test("a command from a released control lease is refused", async () => {
	const { controller } = fixture({ allows: false });
	expect(await refusedCode(controller, command({ type: "sessions.list", target: workspaceScope }))).toBe("lease_lost");
});

test("chat.submit reports explicit admission and keeps the refusal reason", async () => {
	const { controller, calls } = fixture();
	const admitted = await controller.execute(command({ type: "chat.submit", target: scope, text: "继续" }));
	expect(admitted).toEqual({ commandId: "command-1", ok: true, data: { admitted: true } });
	expect(calls.submitted).toEqual(["继续"]);
	const refused = await controller.execute(command({ type: "chat.submit", target: scope, text: "refused" }));
	expect(refused.ok).toBe(false);
	expect(refused.code).toBe("refused");
	expect(refused.message).toBe("会话忙");
});

test("stop, jobs and resource commands reach the product ports", async () => {
	const { controller, calls } = fixture();
	expect((await controller.execute(command({ type: "chat.stop", target: scope }))).ok).toBe(true);
	expect(calls.stopped).toBe(1);

	const output = await controller.execute(command({ type: "jobs.output", target: workspaceScope, jobId: "job-1" }));
	expect(output).toMatchObject({ ok: true, data: { text: "tail", truncated: false } });

	expect(
		(
			await controller.execute(
				command({ type: "resources.revoke", target: workspaceScope, kind: "tool", key: "bash" }),
			)
		).ok,
	).toBe(true);
	expect(calls.refused).toEqual(["revoke:tool:bash"]);
});

test("mode and permission commands are validated and applied", async () => {
	const { controller, calls } = fixture();
	expect((await controller.execute(command({ type: "mode.setPlan", target: scope, plan: true }))).ok).toBe(true);
	expect(calls.plan).toEqual([true]);
	expect((await controller.execute(command({ type: "permissions.set", target: scope, mode: "auto" }))).ok).toBe(true);
	expect(calls.permissions).toEqual(["auto"]);
});

test("project and UI commands map to the workspace ports", async () => {
	const { controller, calls } = fixture();
	const read = await controller.execute(command({ type: "project.read", target: workspaceScope }));
	expect(read).toMatchObject({ ok: true, data: { project: { revision: 0 } } });
	const applied = await controller.execute(
		command({
			type: "project.apply",
			target: workspaceScope,
			expectedRevision: 0,
			command: { type: "create", title: "任务" },
		}),
	);
	expect(applied.ok).toBe(true);
	expect(calls.projectApplies).toHaveLength(1);
	const saved = await controller.execute(
		command({
			type: "ui.save",
			target: workspaceScope,
			expectedRevision: 0,
			update: { drafts: [{ key: { presetId: "default", sessionId: "s1", channelId: "main" }, text: "草稿" }] },
		}),
	);
	expect(saved.ok).toBe(true);
	expect(calls.uiSaves).toHaveLength(1);
});

test("project storage conflicts surface as their external error code", async () => {
	const { controller } = fixture({ conflict: true });
	const result = await controller.execute(
		command({
			type: "project.apply",
			target: workspaceScope,
			expectedRevision: 0,
			command: { type: "create", title: "任务" },
		}),
	);
	expect(result).toMatchObject({ ok: false, code: "conflict", message: "项目已被其他窗口修改" });
});

test("sidechat and trace commands route to their ports", async () => {
	const { controller } = fixture();
	const sidechat = await controller.execute(
		command({ type: "sidechat.submit", target: scope, channelId: "main", prompt: "解释一下" }),
	);
	expect(sidechat).toMatchObject({ ok: true, data: { sidechat: { replyText: "侧聊：解释一下" } } });
	expect((await controller.execute(command({ type: "sidechat.stop", target: scope, channelId: "main" }))).ok).toBe(
		true,
	);
	const listed = await controller.execute(command({ type: "traces.list", target: workspaceScope }));
	expect(listed).toMatchObject({ ok: true, data: { traces: [] } });
	const unreadable = await controller.execute(
		command({ type: "traces.read", target: workspaceScope, traceId: "trace-missing" }),
	);
	expect(unreadable).toMatchObject({ ok: false, code: "invalid", message: "未找到轨迹" });
});

test("preset switches ask for an explicit terminal handoff", async () => {
	const { controller } = fixture();
	expect(
		await refusedCode(controller, command({ type: "presets.select", target: workspaceScope, presetId: "coding" })),
	).toBe("restart_required");
});

test("unimplemented methods fail explicitly instead of pretending to work", async () => {
	const { controller } = fixture();
	expect(
		await refusedCode(
			controller,
			command({
				type: "interaction.answer",
				target: scope,
				requestId: "r1",
				answer: { kind: "approval", decision: "deny" },
			}),
		),
	).toBe("unsupported");
});
