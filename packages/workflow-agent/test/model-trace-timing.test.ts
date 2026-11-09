import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelTraces } from "../src/diagnostics/model-trace";

const context = { messages: [{ role: "user" as const, content: "Explain the add function", timestamp: 0 }] };
const encoder = new TextEncoder();
const frame = (delta: object, finish_reason: string | null = null) =>
	`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;

test("trace separates waiting for headers from waiting for streamed output without consuming events", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "trace-timing-"));
	const requested = Promise.withResolvers<void>();
	const headers = Promise.withResolvers<void>();
	const output = Promise.withResolvers<void>();
	const firstEvent = Promise.withResolvers<void>();
	const observerTypes: string[] = [];
	const traces = new ModelTraces(() => ({ sessionId: "timing-session", stateDir: root }));
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			await request.text();
			requested.resolve();
			await headers.promise;
			return new Response(
				new ReadableStream<Uint8Array>({
					async start(controller) {
						controller.enqueue(encoder.encode(frame({ role: "assistant" })));
						await output.promise;
						controller.enqueue(
							encoder.encode(frame({ content: "a + b" }) + frame({}, "stop") + "data: [DONE]\n\n"),
						);
						controller.close();
					},
				}),
				{ headers: { "content-type": "text/event-stream" } },
			);
		},
	});
	try {
		traces.setEnabled(true);
		const model = { ...getBundledModel("opencode-go", "deepseek-v4.1-flash")!, baseUrl: server.url.toString() };
		const stream = await traces.decorate(streamSimple, "main")(model, context, {
			apiKey: "local-only",
			onSseEvent: () => firstEvent.resolve(),
			onTransportEvent: event => {
				observerTypes.push(event.type);
			},
		});
		await requested.promise;
		const waiting = (await traces.list())[0];
		expect(waiting.timings?.payloadReadyMs).toBeDefined();
		expect(waiting.timings?.responseHeadersMs).toBeUndefined();
		expect(waiting.transportAttempts).toEqual([expect.objectContaining({ id: 1, startedMs: expect.any(Number) })]);
		headers.resolve();
		await firstEvent.promise;
		const receiving = (await traces.list())[0];
		expect(receiving.timings!.responseHeadersMs).toBeGreaterThanOrEqual(receiving.timings!.payloadReadyMs!);
		expect(receiving.timings!.firstSseEventMs).toBeGreaterThanOrEqual(receiving.timings!.responseHeadersMs!);
		expect(receiving.transportAttempts?.[0].status).toBe(200);
		output.resolve();
		const result = await stream.result();
		expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "a + b" }));
		const events = [];
		for await (const event of stream) events.push(event.type);
		expect(events).toContain("text_delta");
		expect(events.at(-1)).toBe("done");
		expect(observerTypes).toEqual(["request", "response"]);
		expect((await traces.list())[0].status).toBe("stop");
	} finally {
		headers.resolve();
		output.resolve();
		await traces.close();
		await server.stop(true);
		await fs.rm(root, { recursive: true, force: true });
	}
}, 15000);

test("cancellation before headers records an interrupted attempt and leaves first-output timings unknown", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "trace-abort-"));
	const requested = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const controller = new AbortController();
	const traces = new ModelTraces(() => ({ sessionId: "abort-session", stateDir: root }));
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			await request.text();
			requested.resolve();
			await release.promise;
			return new Response("unused");
		},
	});
	try {
		traces.setEnabled(true);
		const model = { ...getBundledModel("opencode-go", "deepseek-v4.1-flash")!, baseUrl: server.url.toString() };
		const stream = await traces.decorate(streamSimple, "main")(model, context, {
			apiKey: "local-only",
			signal: controller.signal,
		});
		await requested.promise;
		controller.abort();
		expect((await stream.result()).stopReason).toBe("aborted");
		const record = (await traces.list())[0];
		expect(record.status).toBe("aborted");
		expect(record.timings?.responseHeadersMs).toBeUndefined();
		expect(record.timings?.firstSseEventMs).toBeUndefined();
		const attempt = record.transportAttempts![0];
		expect(attempt.errorMs ?? attempt.cancelledMs).toBeGreaterThanOrEqual(attempt.startedMs);
	} finally {
		release.resolve();
		await traces.close();
		await server.stop(true);
		await fs.rm(root, { recursive: true, force: true });
	}
}, 15000);
