import type { GuiEvent, GuiSnapshot } from "@my-agent/workflow-ui-protocol";

export const GUI_EVENT_BUFFER = 512;

export interface StreamedEvent {
	cursor: number;
	event: GuiEvent;
}

export type ReplayResult =
	| { kind: "events"; events: StreamedEvent[] }
	/** The client is too far behind (or has a cursor from another epoch): send a snapshot instead. */
	| { kind: "snapshot" };

type Listener = (event: StreamedEvent) => void;

/**
 * Single-server event log. The server owns the epoch and sequence numbers; a
 * worker restart starts a new epoch, which invalidates every older cursor.
 * Cursors ahead of the server or older than the retained window force a
 * snapshot so a browser can never stitch a stale prefix onto live events.
 */
export class GuiEventStream {
	readonly #capacity: number;
	#epoch: string;
	#buffer: StreamedEvent[] = [];
	#lastCursor = 0;
	#listeners = new Set<Listener>();

	constructor(epoch: string, capacity = GUI_EVENT_BUFFER) {
		this.#epoch = epoch;
		this.#capacity = Math.max(1, capacity);
	}

	get epoch(): string {
		return this.#epoch;
	}

	get cursor(): number {
		return this.#lastCursor;
	}

	get oldestCursor(): number {
		return this.#buffer[0]?.cursor ?? this.#lastCursor;
	}

	subscribe(listener: Listener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Re-stamps one worker event with the server epoch and a monotonic cursor. */
	publish(event: GuiEvent): StreamedEvent {
		this.#lastCursor++;
		const replayed: GuiEvent = { ...event, serverEpoch: this.#epoch, seq: this.#lastCursor } as GuiEvent;
		const streamed = { cursor: this.#lastCursor, event: replayed };
		this.#buffer.push(streamed);
		if (this.#buffer.length > this.#capacity) this.#buffer.shift();
		for (const listener of this.#listeners) {
			try {
				listener(streamed);
			} catch {
				// A broken socket must not stop the stream.
			}
		}
		return streamed;
	}

	/** Replays everything after `cursor`, or asks the caller to send a snapshot. */
	resume(cursor: number): ReplayResult {
		if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > this.#lastCursor) return { kind: "snapshot" };
		if (cursor === this.#lastCursor) return { kind: "events", events: [] };
		const oldest = this.oldestCursor;
		if (cursor + 1 < oldest) return { kind: "snapshot" };
		return { kind: "events", events: this.#buffer.filter(entry => entry.cursor > cursor) };
	}

	/** A snapshot event always reflects the current cursor. */
	snapshotEvent(stamp: (snapshot: GuiSnapshot) => GuiSnapshot, snapshot: GuiSnapshot): StreamedEvent {
		const stamped = stamp(snapshot);
		this.#lastCursor++;
		const target = stamped.runtime
			? stamped.runtime.scope
			: { kind: "workspace" as const, projectId: stamped.workspace.projectId };
		const event = {
			v: 1,
			serverEpoch: this.#epoch,
			seq: this.#lastCursor,
			target,
			type: "snapshot",
			payload: { ...stamped, serverEpoch: this.#epoch, cursor: this.#lastCursor },
		} as unknown as GuiEvent;
		return { cursor: this.#lastCursor, event };
	}

	/** A worker restart invalidates the old epoch and all retained cursors. */
	reset(epoch: string): void {
		this.#epoch = epoch;
		this.#buffer = [];
		this.#lastCursor = 0;
	}
}
