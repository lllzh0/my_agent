import { resolveExtraCa, withExtraCaInit } from "@oh-my-pi/pi-utils";
import { coworkFetch } from "../providers/cowork-fetch";
import { withInferenceUserAgent } from "../providers/inference-headers";
import type { Api, FetchImpl, Model, TransportEvent } from "../types";
import { getProxyForProvider, withProxyInit } from "./proxy";
import { createFetchRequestDebugSession, isRequestDebugEnabled } from "./request-debug";

/** Stamped on a fetch already built by {@link transportFetch}. */
const TRANSPORT_FETCH = Symbol("omp.transportFetch");
const TRANSPORT_OBSERVER = Symbol("omp.transportObserver");

type TransportObserver = (event: TransportEvent) => void | Promise<void>;
type TransportFetch = FetchImpl & { [TRANSPORT_FETCH]?: true; [TRANSPORT_OBSERVER]?: TransportObserver };

function throwIfRequestAborted(input: Parameters<FetchImpl>[0], init?: RequestInit): void {
	const signal = init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
	signal?.throwIfAborted();
}

/**
 * The one fetch every inference request goes through. Per call it applies, in
 * order: the inference User-Agent default, `NODE_EXTRA_CA_CERTS`, the
 * per-provider proxy, and `PI_REQ_DEBUG` request/response recording — then
 * calls `fetchImpl` (or the model's default fetch) exactly once. Providers
 * never layer transport concerns themselves.
 *
 * Idempotent: the built fetch is stamped and returned as-is on later passes.
 * `streamSimple` re-enters `stream`, and `streamSimpleRequest` re-enters itself
 * on auth retries, so without the stamp each entry point would add another
 * layer (three PI_REQ_DEBUG dumps for one request).
 */
export function transportFetch(model: Model<Api>, fetchImpl: FetchImpl | undefined): FetchImpl {
	const given = fetchImpl as TransportFetch | undefined;
	if (given?.[TRANSPORT_FETCH]) return given;
	const base =
		given ?? (model.provider === "anthropic" && model.api === "anthropic-messages" ? coworkFetch : globalThis.fetch);
	const proxyUrl = getProxyForProvider(model.provider);

	const fetch: TransportFetch = async (input, init) => {
		throwIfRequestAborted(input, init);
		init = withInferenceUserAgent(input, init);
		const extraCa = resolveExtraCa();
		if (extraCa) init = withExtraCaInit(init, extraCa);
		if (proxyUrl) init = withProxyInit(input, init, proxyUrl);
		if (!isRequestDebugEnabled()) return base(input, init);
		const session = await createFetchRequestDebugSession(input, init);
		throwIfRequestAborted(input, init);
		return session.wrapResponse(await base(input, init));
	};
	if (base.preconnect) fetch.preconnect = base.preconnect;
	fetch[TRANSPORT_FETCH] = true;
	return fetch;
}

/** Options-bag form of {@link transportFetch}; returns `options` untouched when its fetch is already built. */
export function withTransportFetch<T extends { fetch?: FetchImpl; onTransportEvent?: TransportObserver }>(
	model: Model<Api>,
	options: T,
): T {
	const base = transportFetch(model, options.fetch);
	const fetch = options.onTransportEvent ? observeTransport(base, options.onTransportEvent) : base;
	return fetch === options.fetch ? options : { ...options, fetch };
}

function observeTransport(base: FetchImpl, observer: TransportObserver): FetchImpl {
	if ((base as TransportFetch)[TRANSPORT_OBSERVER] === observer) return base;
	let sequence = 0;
	const emit = (event: TransportEvent) => {
		try {
			const result = observer(event);
			if (result) void result.catch(() => {});
		} catch {
			/* Diagnostics never interrupt inference. */
		}
	};
	const fetch: TransportFetch = async (input, init) => {
		throwIfRequestAborted(input, init);
		const id = ++sequence;
		const start = performance.now();
		emit({ type: "request", id, timestamp: Date.now() });
		try {
			const response = await base(input, init);
			emit({
				type: "response",
				id,
				timestamp: Date.now(),
				durationMs: performance.now() - start,
				status: response.status,
			});
			return response;
		} catch (error) {
			emit({ type: "error", id, timestamp: Date.now(), durationMs: performance.now() - start });
			throw error;
		}
	};
	if (base.preconnect) fetch.preconnect = base.preconnect;
	fetch[TRANSPORT_FETCH] = true;
	fetch[TRANSPORT_OBSERVER] = observer;
	return fetch;
}
