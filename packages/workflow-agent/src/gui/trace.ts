import type { TraceCompareWire, TraceDetailWire, TraceSummaryWire } from "@my-agent/workflow-ui-protocol";
import type { ModelTraceRecord } from "../diagnostics/model-trace";
import { compareTraceRequests } from "../diagnostics/trace-data";

/** The subset of `ModelTraces` the GUI adapter reads; writes/opt-in stay on the runtime port. */
export interface TraceSource {
	list(): Promise<ModelTraceRecord[]>;
	get(id: string): Promise<ModelTraceRecord>;
}

export const TRACE_LIST_LIMIT = 20;

function summaryOf(record: ModelTraceRecord): TraceSummaryWire {
	return {
		id: record.id,
		startedAt: record.startedAt,
		...(record.endedAt === undefined ? {} : { endedAt: record.endedAt }),
		...(record.durationMs === undefined ? {} : { durationMs: record.durationMs }),
		status: record.status,
		model: { provider: record.model.provider, id: record.model.id },
		requestCount: record.requests.length,
		httpStatuses: record.httpStatuses,
		truncated: record.truncated,
		...(record.timings ? { timings: { ...record.timings } } : {}),
		transportAttempts: record.transportAttempts?.length ?? 0,
	};
}

function invalid(message: string): Error {
	return Object.assign(new Error(message), { code: "invalid" });
}

/**
 * Read-only trace adapter. List responses never include request bodies or
 * notes; only an explicit `read` returns the already-redacted, truncated
 * snapshot recorded at capture time. Comparison is limited to two records from
 * the current source and reports when either side was truncated.
 */
export class TraceService {
	readonly #source: TraceSource;
	readonly #limit: number;

	constructor(source: TraceSource, limit = TRACE_LIST_LIMIT) {
		this.#source = source;
		this.#limit = limit;
	}

	async list(): Promise<TraceSummaryWire[]> {
		const records = await this.#source.list().catch(() => []);
		return records
			.sort((left, right) => right.startedAt - left.startedAt)
			.slice(0, this.#limit)
			.map(summaryOf);
	}

	async read(id: string): Promise<TraceDetailWire> {
		const record = await this.#get(id);
		return {
			...summaryOf(record),
			requests: record.requests.map(snapshot => ({ body: snapshot.body, truncated: snapshot.truncated })),
			notes: record.notes,
		};
	}

	async compare(leftId: string, rightId: string): Promise<TraceCompareWire> {
		const [left, right] = await Promise.all([this.#get(leftId), this.#get(rightId)]);
		return {
			left: left.id,
			right: right.id,
			diff: compareTraceRequests(left.requests, right.requests),
			truncated: left.truncated || right.truncated,
		};
	}

	async #get(id: string): Promise<ModelTraceRecord> {
		try {
			return await this.#source.get(id);
		} catch (error) {
			throw invalid(error instanceof Error ? error.message : "轨迹不可读");
		}
	}
}
