import { expect, test } from "bun:test";
import type { GuiEvent, GuiSnapshot, TranscriptEntry } from "@my-agent/workflow-ui-protocol";
import { answerFor, applyEvent, initialState } from "../src/state";

const session = { presetId: "default", sessionId: "session-a" };
const scope = {
	kind: "runtime" as const,
	projectId: "project-1",
	presetId: "default",
	sessionId: "session-a",
	generation: 1,
};
const snapshot: GuiSnapshot = {
	v: 1,
	serverEpoch: "epoch-1",
	cursor: 3,
	workspace: {
		projectId: "project-1",
		cwd: "E:/workspace",
		sessions: [],
		presets: [],
		resources: [],
		tracesEnabled: false,
	},
	runtime: {
		scope,
		session,
		status: "running",
		plan: false,
		permissions: "manual",
		jobs: [],
	},
	pending: [],
};

function event(overrides: Partial<GuiEvent> & Pick<GuiEvent, "type" | "payload">): GuiEvent {
	return { v: 1, serverEpoch: "epoch-1", seq: 4, target: scope, ...overrides } as GuiEvent;
}

function entry(id: string): TranscriptEntry {
	return { id, role: "assistant", text: id, at: 1 };
}

test("activation clears the previous transcript before the replace event", () => {
	const opened = applyEvent(initialState(), event({ type: "snapshot", payload: snapshot, seq: 3 }));
	const withEntry = applyEvent(
		opened,
		event({ type: "transcript.append", payload: { session, entries: [entry("a1")] } }),
	);
	expect(withEntry.transcript).toHaveLength(1);
	const switched = applyEvent(
		withEntry,
		event({
			type: "runtime",
			seq: 5,
			payload: {
				...snapshot.runtime!,
				scope: { ...scope, sessionId: "session-b", generation: 2 },
				session: { presetId: "default", sessionId: "session-b" },
			},
		}),
	);
	expect(switched.transcript).toEqual([]);
	expect(switched.session).toEqual({ presetId: "default", sessionId: "session-b" });
	const replaced = applyEvent(
		switched,
		event({
			type: "transcript.replace",
			seq: 6,
			payload: {
				v: 1,
				session: { presetId: "default", sessionId: "session-b" },
				cursor: null,
				entries: [entry("b1")],
			},
		}),
	);
	expect(replaced.transcript.map(item => item.id)).toEqual(["b1"]);
});

test("a reconnect snapshot that lands on another session also clears the transcript", () => {
	const opened = applyEvent(initialState(), event({ type: "snapshot", payload: snapshot, seq: 3 }));
	const withEntry = applyEvent(
		opened,
		event({ type: "transcript.append", payload: { session, entries: [entry("a1")] } }),
	);
	const other: GuiSnapshot = {
		...snapshot,
		cursor: 9,
		runtime: {
			...snapshot.runtime!,
			scope: { ...scope, sessionId: "session-b", generation: 2 },
			session: { presetId: "default", sessionId: "session-b" },
		},
	};
	const reconnected = applyEvent(withEntry, event({ type: "snapshot", seq: 9, payload: other }));
	expect(reconnected.transcript).toEqual([]);
	expect(reconnected.session).toEqual({ presetId: "default", sessionId: "session-b" });
});

test("resources events refresh the workspace resource list", () => {
	const opened = applyEvent(initialState(), event({ type: "snapshot", payload: snapshot, seq: 3 }));
	const refreshed = applyEvent(
		opened,
		event({
			type: "resources",
			seq: 4,
			target: { kind: "workspace", projectId: "project-1" },
			payload: {
				resources: [{ kind: "tool", key: "bash", enabled: false, temporary: false, label: "bash" }],
			},
		}),
	);
	expect(refreshed.resources).toEqual([
		{ kind: "tool", key: "bash", enabled: false, temporary: false, label: "bash" },
	]);
});

test("answer frames carry the runtime scope they answer", () => {
	expect(answerFor(scope, "interaction-1", { kind: "approval", decision: "deny" })).toEqual({
		type: "answer",
		requestId: "interaction-1",
		scope,
		answer: { kind: "approval", decision: "deny" },
	});
});

test("streaming deltas update an entry in place without duplicating it", () => {
	const opened = applyEvent(initialState(), event({ type: "snapshot", payload: snapshot, seq: 3 }));
	const partial = applyEvent(
		opened,
		event({
			type: "transcript.delta",
			seq: 4,
			payload: { session, entries: [{ id: "m1:text:0", role: "assistant", text: "你", at: 1 }] },
		}),
	);
	const next = applyEvent(
		partial,
		event({
			type: "transcript.delta",
			seq: 5,
			payload: { session, entries: [{ id: "m1:text:0", role: "assistant", text: "你好", at: 1 }] },
		}),
	);
	expect(next.transcript).toHaveLength(1);
	expect(next.transcript[0]?.text).toBe("你好");
	const final = applyEvent(
		next,
		event({
			type: "transcript.append",
			seq: 6,
			payload: { session, entries: [{ id: "m1:text:0", role: "assistant", text: "你好！", at: 1 }] },
		}),
	);
	expect(final.transcript).toHaveLength(1);
	expect(final.transcript[0]?.text).toBe("你好！");
});
