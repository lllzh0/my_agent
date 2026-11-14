import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { RunState } from "../runtime/state";
import { redact } from "../storage";

/** Where a submission came from; only a real user/模型 surface may set the user task. */
export type SubmissionSource = "user" | "gui" | "extension";

export interface ProductSubmission {
	text: string;
	source: SubmissionSource;
	onQueued?: (messages: readonly AgentMessage[]) => void;
}

/**
 * Receipts make admission explicit: `admitted` is false when the prompt never
 * reached the agent, so the surface can keep the draft instead of pretending
 * the message was sent.
 */
export interface SubmissionReceipt {
	admitted: boolean;
	text: string;
	error?: string;
}

export interface RunStopResult {
	mainStopped: boolean;
	goalPaused: boolean;
	/** Background jobs that are still running; stopping the main turn must not report them as stopped. */
	remainingJobs: { id: string; status: string }[];
}

/**
 * Product-level actions that every surface shares: submit a chat message and
 * stop the main turn without touching background jobs. Business rules stay in
 * the session submission guard and the product policy; this class only maps
 * their outcomes onto receipts.
 */
export class ProductActions {
	#state: RunState;
	#session: AgentSession;

	constructor(state: RunState, session: AgentSession) {
		this.#state = state;
		this.#session = session;
	}

	async submit(input: ProductSubmission): Promise<SubmissionReceipt> {
		return this.submitPrompt(input.text, onPromptDispatched =>
			this.#session.prompt(input.text, {
				userInitiated: input.source !== "extension",
				throwOnDrop: true,
				...(input.onQueued ? { streamingBehavior: "followUp", onPromptQueued: input.onQueued } : {}),
				onPromptDispatched,
			}),
		);
	}

	/** Acknowledge when the session starts the turn. Keep any earlier failure in the receipt. */
	async submitPrompt(text: string, start: (onDispatched: () => void) => Promise<boolean>): Promise<SubmissionReceipt> {
		if (!text.trim()) return { admitted: false, text, error: "消息为空" };
		const dispatched = Promise.withResolvers<SubmissionReceipt>();
		let started = false;
		const completion = (async (): Promise<SubmissionReceipt> => {
			try {
				const admitted = await start(() => {
					started = true;
					dispatched.resolve({ admitted: true, text });
				});
				return { admitted, text };
			} catch (cause) {
				const error = String(redact(messageOf(cause)));
				if (started) this.#state.ui?.notify({ level: "error", message: error });
				return { admitted: false, text, error };
			}
		})();
		return Promise.race([dispatched.promise, completion]);
	}

	async stop(): Promise<RunStopResult> {
		let goalPaused = false;
		const goal = this.#session.getGoalModeState();
		if (goal?.enabled && goal.mode === "active") {
			try {
				goalPaused = (await this.#session.goalRuntime.pauseGoal()) !== undefined;
			} catch {
				goalPaused = false;
			}
		}
		let mainStopped = false;
		try {
			await this.#session.abort({ reason: USER_INTERRUPT_LABEL });
			mainStopped = !this.#session.isStreaming && !this.#session.hasAdmittedSubmission;
		} catch {
			mainStopped = false;
		}
		const remainingJobs = this.#state.jobs
			.list()
			.filter(job => job.status === "running")
			.map(job => ({ id: job.id, status: job.status }));
		return { mainStopped, goalPaused, remainingJobs };
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
