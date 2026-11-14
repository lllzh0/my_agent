import { expect, test } from "bun:test";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { ProductActions } from "../src/control/actions";
import type { ProductNotice } from "../src/control/interactions";
import type { RunState } from "../src/runtime/state";
import type { Job } from "../src/processes/supervisor";

interface StubOptions {
	prompt?: AgentSession["prompt"];
	isStreaming?: boolean;
	hasAdmittedSubmission?: boolean;
	goal?: { enabled: boolean; mode: "active" | "exiting" };
	pauseGoal?: () => Promise<unknown>;
	abort?: (options: { reason?: string }) => Promise<void>;
	jobs?: Partial<Job>[];
}

function stub(options: StubOptions = {}) {
	const calls: string[] = [];
	const abortCalls: { reason?: string }[] = [];
	const notices: ProductNotice[] = [];
	let streaming = options.isStreaming ?? false;
	let admitted = options.hasAdmittedSubmission ?? false;
	const session = {
		prompt: async (...args: Parameters<AgentSession["prompt"]>) => {
			const [text] = args;
			calls.push(`prompt:${text}`);
			return options.prompt ? options.prompt(...args) : true;
		},
		abort: async (abortOptions: { reason?: string }) => {
			abortCalls.push(abortOptions);
			if (options.abort) await options.abort(abortOptions);
			streaming = false;
			admitted = false;
		},
		getGoalModeState: () => {
			const goal = options.goal;
			if (!goal) return undefined;
			return {
				enabled: goal.enabled,
				mode: goal.mode,
				goal: {
					id: "goal-1",
					objective: "test",
					status: goal.mode === "active" ? "active" : "paused",
					tokensUsed: 0,
					timeUsedSeconds: 0,
					createdAt: 0,
					updatedAt: 0,
				},
			};
		},
		goalRuntime: {
			pauseGoal: async () => {
				calls.push("pauseGoal");
				return options.pauseGoal ? await options.pauseGoal() : { goal: { status: "paused" } };
			},
		},
		get isStreaming() {
			return streaming;
		},
		get hasAdmittedSubmission() {
			return admitted;
		},
	} as unknown as AgentSession;
	const jobs = (options.jobs ?? []).map((job, index) => ({
		id: `job-${index}`,
		command: "sleep 1",
		status: "running" as const,
		startedAt: 0,
		...job,
	}));
	const state = {
		jobs: { list: () => jobs },
		ui: { notify: (notice: ProductNotice) => notices.push(notice) },
	} as unknown as RunState;
	return { actions: new ProductActions(state, session), calls, abortCalls, jobs, notices };
}

test("empty submissions are not admitted and never reach the agent", async () => {
	const { actions, calls } = stub();
	const receipt = await actions.submit({ text: "   \n", source: "gui" });
	expect(receipt.admitted).toBe(false);
	expect(receipt.error).toBeDefined();
	expect(calls).toEqual([]);
});

test("an admitted submission keeps the original text", async () => {
	const { actions } = stub({ prompt: async () => true });
	const receipt = await actions.submit({ text: "第一行\n第二行", source: "gui" });
	expect(receipt).toEqual({ admitted: true, text: "第一行\n第二行" });
});

test("a classified local command reports not admitted so the draft is restored", async () => {
	const { actions } = stub({ prompt: async () => false });
	const receipt = await actions.submit({ text: "/help", source: "gui" });
	expect(receipt.admitted).toBe(false);
	expect(receipt.text).toBe("/help");
	expect(receipt.error).toBeUndefined();
});

test("a rejected submission is not admitted and keeps its text and reason", async () => {
	const { actions } = stub({
		prompt: async () => {
			throw new Error("会话仍在运行；先停止后再发送。");
		},
	});
	const receipt = await actions.submit({ text: "继续", source: "gui" });
	expect(receipt.admitted).toBe(false);
	expect(receipt.text).toBe("继续");
	expect(receipt.error).toBe("会话仍在运行；先停止后再发送。");
});

test("a GUI submission is acknowledged at dispatch and reports a later failure separately", async () => {
	const turn = Promise.withResolvers<boolean>();
	const { actions, notices } = stub({
		prompt: (_text, options) => {
			options?.onPromptDispatched?.();
			return turn.promise;
		},
	});
	const submission = actions.submit({ text: "查资料", source: "gui" });
	try {
		expect(await Promise.race([submission, Bun.sleep(100).then(() => "未确认")])).toEqual({
			admitted: true,
			text: "查资料",
		});
	} finally {
		turn.reject(new Error("运行期间出错"));
	}
	await turn.promise.catch(() => {});
	expect(notices).toEqual([{ level: "error", message: "运行期间出错" }]);
});

test("stop pauses an active goal, aborts the main turn and reports running jobs", async () => {
	const { actions, calls, abortCalls } = stub({
		goal: { enabled: true, mode: "active" },
		jobs: [{ status: "running" }, { status: "succeeded" }, { status: "running" }],
	});
	const result = await actions.stop();
	expect(calls).toContain("pauseGoal");
	expect(abortCalls).toHaveLength(1);
	expect(abortCalls[0]?.reason).toBeDefined();
	expect(result.mainStopped).toBe(true);
	expect(result.goalPaused).toBe(true);
	// Only the still-running background jobs survive; the finished one is not reported as running.
	expect(result.remainingJobs).toEqual([
		{ id: "job-0", status: "running" },
		{ id: "job-2", status: "running" },
	]);
});

test("stop without an active goal does not pause anything but still aborts", async () => {
	const { actions, calls, abortCalls } = stub({ goal: { enabled: false, mode: "active" } });
	const result = await actions.stop();
	expect(calls).not.toContain("pauseGoal");
	expect(abortCalls).toHaveLength(1);
	expect(result.goalPaused).toBe(false);
	expect(result.remainingJobs).toEqual([]);
});
