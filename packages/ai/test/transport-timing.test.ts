import { expect, test } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { fetchWithRetry } from "@oh-my-pi/pi-utils";
import type { FetchImpl, TransportEvent } from "../src/types";
import { withTransportFetch } from "../src/utils/transport-fetch";

const model = getBundledModel("opencode-go", "deepseek-v4.1-flash")!;

test("transport timing exposes retries without replacing or consuming the successful response", async () => {
	const events: TransportEvent[] = [];
	const response = new Response("stream remains readable");
	let calls = 0;
	const fetch: FetchImpl = async () => (++calls === 1 ? new Response("retry", { status: 503 }) : response);
	const options = withTransportFetch(model, {
		fetch,
		onTransportEvent: (event: TransportEvent) => {
			events.push(event);
		},
	});
	const repeated = withTransportFetch(model, options);
	const result = await fetchWithRetry("https://provider.test/completions", {
		fetch: repeated.fetch,
		maxAttempts: 2,
		defaultDelayMs: 0,
		headers: { Authorization: "secret-header-value" },
		body: "secret-request-body",
	});
	expect(calls).toBe(2);
	expect(events.map(event => event.type)).toEqual(["request", "response", "request", "response"]);
	expect(events.filter(event => event.type === "response").map(event => event.status)).toEqual([503, 200]);
	expect(events.map(event => event.id)).toEqual([1, 1, 2, 2]);
	expect(JSON.stringify(events)).not.toContain("secret-");
	expect(result).toBe(response);
	expect(result.bodyUsed).toBe(false);
	expect(await result.text()).toBe("stream remains readable");
});

test("transport observer exceptions preserve the original response and thrown network error", async () => {
	const response = new Response("ok");
	const failure = new Error("connection closed");
	const events: TransportEvent[] = [];
	let calls = 0;
	const fetch: FetchImpl = async () => {
		if (++calls === 1) return response;
		throw failure;
	};
	const options = withTransportFetch(model, {
		fetch,
		onTransportEvent: (event: TransportEvent) => {
			events.push(event);
			throw new Error("observer failed");
		},
	});
	expect(await options.fetch("https://provider.test/completions")).toBe(response);
	await expect(options.fetch("https://provider.test/completions")).rejects.toBe(failure);
	expect(events.map(event => event.type)).toEqual(["request", "response", "request", "error"]);
	expect(response.bodyUsed).toBe(false);
});

test("an asynchronous observer rejection cannot fail or delay the HTTP response", async () => {
	const response = new Response("ok");
	const options = withTransportFetch(model, {
		fetch: (async () => response) as FetchImpl,
		onTransportEvent: async () => {
			throw new Error("async observer failed");
		},
	});
	expect(await options.fetch("https://provider.test/completions")).toBe(response);
	await Bun.sleep(0);
	expect(response.bodyUsed).toBe(false);
});
