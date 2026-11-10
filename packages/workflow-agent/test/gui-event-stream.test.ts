import { expect, test } from "bun:test";
import type { GuiEvent, GuiSnapshot, RuntimeSnapshot } from "@my-agent/workflow-ui-protocol";
import { GuiEventStream } from "../src/gui/event-stream";

const epoch = "epoch-1";
const runtimeScope = {
	kind: "runtime" as const,
	projectId: "project-1",
	presetId: "default",
	sessionId: "session-1",
	generation: 1,
};
const runtime: RuntimeSnapshot = {
	scope: runtimeScope,
	session: { presetId: "default", sessionId: "session-1" },
	status: "idle",
	plan: false,
	permissions: "manual",
	jobs: [],
};
const snapshot: GuiSnapshot = {
	v: 1,
	serverEpoch: "worker-epoch",
	cursor: 99,
	workspace: {
		projectId: "project-1",
		cwd: "E:/workspace",
		sessions: [],
		presets: [],
		resources: [],
		tracesEnabled: false,
	},
	runtime,
	pending: [],
};

function notice(message: string): GuiEvent {
	return {
		v: 1,
		serverEpoch: "worker-epoch",
		seq: 12345,
		target: { kind: "workspace", projectId: "project-1" },
		type: "notice",
		payload: { message, level: "info" },
	};
}

test("publishing stamps the server epoch and monotonic cursor", () => {
	const stream = new GuiEventStream(epoch);
	const first = stream.publish(notice("a"));
	const second = stream.publish(notice("b"));
	expect(first.cursor).toBe(1);
	expect(second.cursor).toBe(2);
	expect(second.event.serverEpoch).toBe(epoch);
	expect(second.event.seq).toBe(2);
	expect(stream.cursor).toBe(2);
});

test("replay returns exactly the events after the cursor", () => {
	const stream = new GuiEventStream(epoch);
	for (const message of ["a", "b", "c"]) stream.publish(notice(message));
	const replayed = stream.resume(1);
	expect(replayed.kind).toBe("events");
	if (replayed.kind === "events") expect(replayed.events.map(entry => entry.event.seq)).toEqual([2, 3]);
	expect(stream.resume(3)).toEqual({ kind: "events", events: [] });
});

test("a cursor outside the retained window forces a snapshot", () => {
	const stream = new GuiEventStream(epoch, 3);
	for (let index = 0; index < 5; index++) stream.publish(notice(`m${index}`));
	expect(stream.resume(0)).toEqual({ kind: "snapshot" });
	const recent = stream.resume(2);
	expect(recent.kind).toBe("events");
	if (recent.kind === "events") expect(recent.events.map(entry => entry.cursor)).toEqual([3, 4, 5]);
});

test("cursors ahead of the server or malformed cursors force a snapshot", () => {
	const stream = new GuiEventStream(epoch);
	stream.publish(notice("a"));
	expect(stream.resume(9)).toEqual({ kind: "snapshot" });
	expect(stream.resume(-1)).toEqual({ kind: "snapshot" });
	expect(stream.resume(1.5)).toEqual({ kind: "snapshot" });
});

test("subscribers receive stamped events and can unsubscribe", () => {
	const stream = new GuiEventStream(epoch);
	const seen: number[] = [];
	const unsubscribe = stream.subscribe(entry => seen.push(entry.cursor));
	stream.publish(notice("a"));
	stream.publish(notice("b"));
	unsubscribe();
	stream.publish(notice("c"));
	expect(seen).toEqual([1, 2]);
});

test("snapshot events re-stamp epoch, cursor and runtime target", () => {
	const stream = new GuiEventStream(epoch);
	stream.publish(notice("a"));
	const entry = stream.snapshotEvent(
		value => ({
			...value,
			workspace: { ...value.workspace, sessions: [], presets: [], resources: [] },
		}),
		snapshot,
	);
	expect(entry.cursor).toBe(2);
	expect(entry.event.type).toBe("snapshot");
	const payload = entry.event.payload as GuiSnapshot;
	expect(payload.serverEpoch).toBe(epoch);
	expect(payload.cursor).toBe(2);
	expect(entry.event.target).toEqual(runtimeScope);
});

test("a worker restart resets the epoch, cursor and retained events", () => {
	const stream = new GuiEventStream(epoch);
	stream.publish(notice("a"));
	stream.reset("epoch-2");
	expect(stream.epoch).toBe("epoch-2");
	expect(stream.cursor).toBe(0);
	expect(stream.resume(0)).toEqual({ kind: "events", events: [] });
	const next = stream.publish(notice("b"));
	expect(next.cursor).toBe(1);
	expect(next.event.serverEpoch).toBe("epoch-2");
});
