import type {
	FileApprovalPreview,
	GuiInteractionAnswer,
	InteractionKind,
	InteractionOption,
	PendingInteraction,
	RuntimeScope,
} from "@z9t/workflow-ui-protocol";

export interface InteractionRequest {
	kind: InteractionKind;
	title: string;
	sideChannelId?: string;
	detail?: string;
	filePreview?: FileApprovalPreview;
	options?: InteractionOption[];
}

export type InteractionOutcome =
	| { status: "answered"; answer: GuiInteractionAnswer }
	| { status: "cancelled"; reason: "cancelled" | "closed" | "stale" };

interface PendingEntry {
	request: PendingInteraction;
	finish: (outcome: InteractionOutcome) => void;
}

function sameScope(left: RuntimeScope, right: RuntimeScope): boolean {
	return (
		left.projectId === right.projectId &&
		left.presetId === right.presetId &&
		left.sessionId === right.sessionId &&
		left.generation === right.generation
	);
}

function decisionFor(kind: InteractionKind, answer: GuiInteractionAnswer): boolean {
	if (kind === "question") return answer.kind === "question";
	return answer.kind === kind;
}

/**
 * Owns the pending human interactions of one runtime. Answers are re-validated
 * against the frozen request (kind, scope, request id); a cancelled, expired or
 * stale request can never be answered, and closing the runtime cancels all
 * queued prompts so a late browser click cannot approve anything.
 */
export class InteractionBroker {
	#scope: RuntimeScope;
	#pending = new Map<string, PendingEntry>();
	#next = 0;
	#closed = false;
	#listeners = new Set<() => void>();

	constructor(scope: RuntimeScope) {
		this.#scope = scope;
	}

	/** Current runtime scope; activation replaces the broker for the new generation. */
	get scope(): RuntimeScope {
		return this.#scope;
	}

	get closed(): boolean {
		return this.#closed;
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	pending(): PendingInteraction[] {
		return [...this.#pending.values()].map(entry => ({ ...entry.request }));
	}

	/** Open a prompt and settle it with the next valid answer or cancellation. */
	request(input: InteractionRequest, signal?: AbortSignal): Promise<InteractionOutcome> {
		if (this.#closed) return Promise.resolve({ status: "cancelled", reason: "closed" });
		if (signal?.aborted) return Promise.resolve({ status: "cancelled", reason: "cancelled" });
		const requestId = `interaction-${++this.#next}`;
		const request: PendingInteraction = {
			requestId,
			scope: this.#scope,
			kind: input.kind,
			title: input.title,
			...(input.sideChannelId ? { sideChannelId: input.sideChannelId } : {}),
			...(input.detail === undefined ? {} : { detail: input.detail }),
			...(input.filePreview === undefined ? {} : { filePreview: { ...input.filePreview } }),
			...(input.options === undefined ? {} : { options: input.options.map(option => ({ ...option })) }),
			createdAt: Date.now(),
		};
		const { promise, resolve } = Promise.withResolvers<InteractionOutcome>();
		let done = false;
		const finish = (outcome: InteractionOutcome) => {
			if (done) return;
			done = true;
			this.#pending.delete(requestId);
			signal?.removeEventListener("abort", onAbort);
			this.#notify();
			resolve(outcome);
		};
		const onAbort = () => finish({ status: "cancelled", reason: "cancelled" });
		signal?.addEventListener("abort", onAbort, { once: true });
		this.#pending.set(requestId, { request, finish });
		this.#notify();
		return promise;
	}

	/** Validates and settles a browser answer; throws when the request is stale or mismatched. */
	answer(requestId: string, scope: RuntimeScope, answer: GuiInteractionAnswer): void {
		const entry = this.#pending.get(requestId);
		if (!entry) throw new Error("交互请求已失效；请刷新界面后重试");
		if (!sameScope(scope, entry.request.scope)) throw new Error("交互请求属于其它会话；旧批准不会生效");
		if (!decisionFor(entry.request.kind, answer)) throw new Error("交互答复类型与请求不匹配");
		if (answer.kind === "question" && answer.status === "answered" && !answer.value.trim())
			throw new Error("问题回答为空；取消请选择取消");
		if (answer.kind === "question" && answer.status === "cancelled") {
			entry.finish({ status: "cancelled", reason: "cancelled" });
			return;
		}
		entry.finish({ status: "answered", answer });
	}

	/** Cancel one pending prompt (used when the controlling window disconnects). */
	cancel(requestId: string): void {
		const entry = this.#pending.get(requestId);
		if (!entry) throw new Error("交互请求已失效；请刷新界面后重试");
		entry.finish({ status: "cancelled", reason: "cancelled" });
	}

	/** Close the runtime: every pending prompt resolves cancelled and late answers are rejected. */
	close(reason: "closed" | "stale" = "closed"): void {
		if (this.#closed) return;
		this.#closed = true;
		for (const entry of this.#pending.values()) entry.finish({ status: "cancelled", reason });
		this.#pending.clear();
		this.#listeners.clear();
	}

	#notify(): void {
		for (const listener of this.#listeners) listener();
	}
}
