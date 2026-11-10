import { expect, test } from "bun:test";
import type { ModelTraceRecord } from "../src/diagnostics/model-trace";
import { TraceService, type TraceSource } from "../src/gui/trace";

function record(overrides: Partial<ModelTraceRecord> = {}): ModelTraceRecord {
	return {
		version: 1,
		id: "trace-1",
		sessionId: "session-1",
		source: "main",
		captureStage: "provider_payload_hook",
		model: { provider: "opencode-go", id: "deepseek-v4.1-flash", api: "openai-completions" },
		startedAt: 100,
		endedAt: 200,
		durationMs: 100,
		status: "ok",
		requests: [
			{ body: { messages: [{ role: "user", content: "SECRET_BODY" }] }, truncated: false },
			{ body: { messages: [{ role: "user", content: "SECRET_BODY" }] }, truncated: false },
		],
		httpStatuses: [200, 200],
		timings: { payloadReadyMs: 5, responseHeadersMs: 30 },
		transportAttempts: [{ id: 1, startedMs: 1, responseMs: 30, status: 200 }],
		truncated: false,
		notes: ["captured before provider transport"],
		...overrides,
	};
}

class FakeTraces implements TraceSource {
	records: ModelTraceRecord[];
	constructor(records: ModelTraceRecord[]) {
		this.records = records;
	}
	async list(): Promise<ModelTraceRecord[]> {
		return this.records;
	}
	async get(id: string): Promise<ModelTraceRecord> {
		const record = this.records.find(candidate => candidate.id.startsWith(id));
		if (!record)
			throw Object.assign(new Error("未找到轨迹，可能已达到保留上限或不属于当前会话。"), { code: "invalid" });
		return record;
	}
}

test("trace list is newest-first, bounded and never leaks bodies or notes", async () => {
	const older = record({ id: "trace-old", startedAt: 10 });
	const newer = record({ id: "trace-new", startedAt: 20 });
	const service = new TraceService(new FakeTraces([older, newer]), 1);
	const summaries = await service.list();
	expect(summaries.map(summary => summary.id)).toEqual(["trace-new"]);
	expect(summaries[0]).toMatchObject({
		status: "ok",
		model: { provider: "opencode-go", id: "deepseek-v4.1-flash" },
		requestCount: 2,
		transportAttempts: 1,
		timings: { payloadReadyMs: 5, responseHeadersMs: 30 },
	});
	const serialized = JSON.stringify(summaries);
	expect(serialized).not.toContain("SECRET_BODY");
	expect(serialized).not.toContain("captured before");
});

test("reading one trace returns the recorded, truncated request snapshots and notes", async () => {
	const truncated = record({ id: "trace-trunc", truncated: true });
	const service = new TraceService(new FakeTraces([truncated]));
	const detail = await service.read("trace-trunc");
	expect(detail.requests).toHaveLength(2);
	expect(detail.requests[0]?.body).toMatchObject({ messages: [{ content: "SECRET_BODY" }] });
	expect(detail.notes).toHaveLength(1);
	expect(detail.truncated).toBe(true);
});

test("comparison stays within the source and reports truncation", async () => {
	const left = record({ id: "trace-left" });
	const right = record({ id: "trace-right", truncated: true, requests: [{ body: { v: 2 }, truncated: false }] });
	const service = new TraceService(new FakeTraces([left, right]));
	const comparison = await service.compare("trace-left", "trace-right");
	expect(comparison).toMatchObject({ left: "trace-left", right: "trace-right", truncated: true });
	expect(comparison.diff.length).toBeGreaterThan(0);
	await expect(service.compare("trace-left", "missing")).rejects.toMatchObject({ code: "invalid" });
});

test("an unreadable trace store lists empty instead of failing the panel", async () => {
	const broken: TraceSource = {
		list: async () => {
			throw new Error("store unavailable");
		},
		get: async () => {
			throw new Error("store unavailable");
		},
	};
	const service = new TraceService(broken);
	expect(await service.list()).toEqual([]);
	await expect(service.read("x")).rejects.toMatchObject({ code: "invalid" });
});
