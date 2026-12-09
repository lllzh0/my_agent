import { expect, test } from "bun:test";
import type {
	GuiEvent,
	GuiSnapshot,
	ProjectSnapshotWire,
	TranscriptEntry,
	WorkspaceUiStateWire,
} from "@z9t/workflow-ui-protocol";
import {
	applyEvent,
	draftFor,
	initialState,
	mainDraftKey,
	newSessionCommand,
	orderedProjectTasks,
	projectApplyCommand,
	projectProgress,
	setPermissionsCommand,
	setPlanCommand,
	submitCommand,
	uiSaveCommand,
	stopCommand,
	type WorkbenchState,
} from "../src/state";

const scope = {
	kind: "runtime" as const,
	projectId: "project-1",
	presetId: "default",
	sessionId: "session-1",
	generation: 2,
};
const session = { presetId: "default", sessionId: "session-1" };
const context = { controllerId: "controller-1", commandId: "command-1" };

const snapshot: GuiSnapshot = {
	v: 1,
	serverEpoch: "epoch-1",
	cursor: 4,
	workspace: {
		projectId: "project-1",
		cwd: "E:/workspace",
		sessions: [{ key: session, title: "当前", updatedAt: 1, active: true }],
		presets: [{ id: "default", label: "默认", light: false }],
		resources: [],
		tracesEnabled: false,
		models: [
			{ key: "opencode-go/deepseek", provider: "opencode-go", id: "deepseek", label: "DeepSeek", configured: true },
		],
	},
	runtime: {
		scope,
		session,
		status: "idle",
		plan: false,
		permissions: "manual",
		jobs: [],
	},
	pending: [],
};

function event(overrides: Partial<GuiEvent> & Pick<GuiEvent, "type" | "payload">): GuiEvent {
	return {
		v: 1,
		serverEpoch: "epoch-1",
		seq: 5,
		target: scope,
		...overrides,
	} as GuiEvent;
}

function entry(id: string, text: string): TranscriptEntry {
	return { id, role: "assistant", text, at: 1 };
}

function open(): WorkbenchState {
	return applyEvent(initialState(), event({ type: "snapshot", payload: snapshot, seq: 4 }));
}

test("workbench commands stay local while a path is still a valid chat prompt", () => {
	const state = open();
	expect(submitCommand(state, "/model", context)).toBeUndefined();
	expect(submitCommand(state, "/unknown-command", context)).toBeUndefined();
	expect(submitCommand(state, "/src/main.ts", context)).toMatchObject({ type: "chat.submit", text: "/src/main.ts" });
	expect(submitCommand(state, "/team list", context)).toMatchObject({ type: "chat.submit", text: "/team list" });
});

test("a snapshot establishes epoch, workspace, runtime and pending state", () => {
	const state = open();
	expect(state.status).toBe("open");
	expect(state.epoch).toBe("epoch-1");
	expect(state.cursor).toBe(4);
	expect(state.projectId).toBe("project-1");
	expect(state.session).toEqual(session);
	expect(state.runtime?.status).toBe("idle");
	expect(state.sessions).toHaveLength(1);
	expect(state.models).toEqual([
		{ key: "opencode-go/deepseek", provider: "opencode-go", id: "deepseek", label: "DeepSeek", configured: true },
	]);
});

test("an event from another epoch is ignored unless it is a snapshot", () => {
	const state = open();
	const stale = applyEvent(state, event({ type: "runtime", serverEpoch: "epoch-old", payload: snapshot.runtime! }));
	expect(stale).toBe(state);
	const fresh = applyEvent(
		state,
		event({
			type: "snapshot",
			serverEpoch: "epoch-2",
			seq: 1,
			payload: { ...snapshot, serverEpoch: "epoch-2", cursor: 1 },
		}),
	);
	expect(fresh.epoch).toBe("epoch-2");
	expect(fresh.cursor).toBe(1);
});

test("duplicate or older cursors do not mutate state", () => {
	const state = open();
	expect(applyEvent(state, event({ type: "notice", seq: 4, payload: { message: "dup", level: "info" } }))).toBe(state);
	const applied = applyEvent(state, event({ type: "notice", seq: 5, payload: { message: "new", level: "info" } }));
	expect(applied.notices.map(item => item.message)).toEqual(["new"]);
	expect(applied.cursor).toBe(5);
});

test("appended transcript entries are deduplicated, replaced and scoped to the active session", () => {
	const state = open();
	const appended = applyEvent(
		state,
		event({ type: "transcript.append", payload: { session, entries: [entry("e1", "a")] } }),
	);
	const duplicated = applyEvent(
		appended,
		event({ type: "transcript.append", seq: 6, payload: { session, entries: [entry("e1", "a"), entry("e2", "b")] } }),
	);
	expect(duplicated.transcript.map(item => item.id)).toEqual(["e1", "e2"]);
	const foreign = applyEvent(
		duplicated,
		event({
			type: "transcript.append",
			seq: 7,
			payload: { session: { presetId: "default", sessionId: "session-other" }, entries: [entry("x", "leak")] },
		}),
	);
	expect(foreign.transcript).toBe(duplicated.transcript);
	expect(foreign.cursor).toBe(7);
	const replaced = applyEvent(
		foreign,
		event({
			type: "transcript.replace",
			seq: 8,
			payload: { v: 1, session, cursor: null, entries: [entry("e9", "c")] },
		}),
	);
	expect(replaced.transcript.map(item => item.id)).toEqual(["e9"]);
});

test("interactions are deduplicated and settled requests disappear", () => {
	const pending = {
		requestId: "interaction-1",
		scope,
		kind: "approval" as const,
		title: "允许？",
		createdAt: 1,
	};
	const state = open();
	const once = applyEvent(state, event({ type: "interaction", payload: pending }));
	const twice = applyEvent(once, event({ type: "interaction", seq: 6, payload: pending }));
	expect(twice.pending).toHaveLength(1);
	const settled = applyEvent(
		twice,
		event({ type: "interaction.settled", seq: 7, payload: { requestId: "interaction-1" } }),
	);
	expect(settled.pending).toEqual([]);
});

test("notices are bounded and error events surface as errors", () => {
	let state = open();
	for (let index = 0; index < 60; index++)
		state = applyEvent(
			state,
			event({ type: "notice", seq: state.cursor + 1, payload: { message: `n${index}`, level: "info" } }),
		);
	expect(state.notices).toHaveLength(50);
	expect(state.notices.at(-1)?.message).toBe("n59");
	const failed = applyEvent(
		state,
		event({ type: "error", seq: state.cursor + 1, payload: { code: "internal", message: "boom" } }),
	);
	expect(failed.notices.at(-1)).toMatchObject({ level: "error", message: "boom" });
});

test("runtime and session commands carry the live runtime scope", () => {
	const state = open();
	expect(submitCommand(state, "继续", context)).toMatchObject({
		type: "chat.submit",
		target: scope,
		text: "继续",
		commandId: "command-1",
	});
	expect(submitCommand(state, "   ", context)).toBeUndefined();
	expect(stopCommand(state, context)).toMatchObject({ type: "chat.stop", target: scope });
	expect(setPlanCommand(state, true, context)).toMatchObject({ type: "mode.setPlan", target: scope, plan: true });
	expect(setPermissionsCommand(state, "auto", context)).toMatchObject({
		type: "permissions.set",
		target: scope,
		mode: "auto",
	});
	expect(newSessionCommand(state, context)).toMatchObject({
		type: "sessions.new",
		target: { kind: "workspace", projectId: "project-1" },
	});
	expect(submitCommand(initialState(), "x", context)).toBeUndefined();
});

test("jobs events update the runtime job list", () => {
	const state = open();
	const updated = applyEvent(
		state,
		event({
			type: "jobs",
			seq: 5,
			payload: { jobs: [{ id: "job-1", command: "bun test", status: "running", startedAt: 1 }] },
		}),
	);
	expect(updated.runtime?.jobs).toHaveLength(1);
	const stale = applyEvent(
		updated,
		event({ type: "jobs", seq: 6, target: { ...scope, generation: 1 }, payload: { jobs: [] } }),
	);
	expect(stale.cursor).toBe(6);
	expect(stale.runtime?.jobs).toEqual(updated.runtime?.jobs);
});

const project: ProjectSnapshotWire = {
	v: 1,
	projectId: "project-1",
	workspace: "E:/workspace",
	revision: 2,
	updatedAt: 10,
	tasks: [
		{
			id: "t1",
			title: "实施",
			stage: "active",
			focused: true,
			acceptance: [],
			evidence: [],
			sessions: [],
			updatedAt: 4,
			revision: 1,
		},
		{
			id: "t2",
			title: "评审",
			stage: "review",
			focused: true,
			acceptance: [],
			evidence: [],
			sessions: [],
			waiting: { kind: "user", reason: "等确认" },
			updatedAt: 3,
			revision: 1,
		},
		{
			id: "t3",
			title: "排队",
			stage: "queued",
			focused: false,
			acceptance: [],
			evidence: [],
			sessions: [],
			updatedAt: 2,
			revision: 1,
		},
		{
			id: "t4",
			title: "完成",
			stage: "done",
			focused: false,
			acceptance: [],
			evidence: [{ kind: "user", summary: "用户确认", at: 1 }],
			sessions: [],
			updatedAt: 1,
			revision: 1,
		},
	],
};

const ui: WorkspaceUiStateWire = {
	v: 1,
	revision: 3,
	view: { panel: "project" },
	drafts: [{ key: { presetId: "default", sessionId: "session-1", channelId: "main" }, text: "草稿", updatedAt: 1 }],
	updatedAt: 5,
};

test("project and ui events carry workspace records with their own revisions", () => {
	const state = applyEvent(
		applyEvent(open(), event({ type: "project", seq: 5, payload: project })),
		event({ type: "ui", seq: 6, payload: ui }),
	);
	expect(state.project?.revision).toBe(2);
	expect(state.ui?.revision).toBe(3);
	expect(draftFor(state, mainDraftKey(session))).toBe("草稿");
	expect(draftFor(state, { ...mainDraftKey(session), channelId: "sidechat" })).toBeUndefined();
	expect(projectProgress(state.project)).toMatchObject({ total: 4, done: 1, focused: 2, waiting: 1 });
	expect(orderedProjectTasks(state.project).map(task => task.stage)).toEqual(["active", "review", "queued", "done"]);
});

test("project apply and ui save commands use the loaded revisions", () => {
	const state = applyEvent(
		applyEvent(open(), event({ type: "project", seq: 5, payload: project })),
		event({ type: "ui", seq: 6, payload: ui }),
	);
	expect(projectApplyCommand(state, { type: "create", title: "新任务" }, context)).toMatchObject({
		type: "project.apply",
		expectedRevision: 2,
	});
	expect(uiSaveCommand(state, { drafts: [{ key: mainDraftKey(session), text: "新草稿" }] }, context)).toMatchObject({
		type: "ui.save",
		expectedRevision: 3,
	});
	expect(
		projectApplyCommand({ ...state, project: undefined }, { type: "create", title: "x" }, context),
	).toBeUndefined();
});
