import { expect, test } from "bun:test";
import { applyApprovalMode } from "../src/control/permissions";
import type { ApprovalMode } from "../src/policy/policy";
import type { RunState } from "../src/runtime/state";

interface StubOptions {
	jobs?: boolean;
	mcp?: string[];
	notify?: (message: string) => void;
}

function stubState(options: StubOptions = {}) {
	const events: string[] = [];
	const notices: string[] = [];
	const state = {
		policy: {
			setApprovalMode: (mode: ApprovalMode) => events.push(`mode:${mode}`),
		},
		sandbox: { fullAccess: false },
		jobs: { hasActiveJobs: options.jobs ?? false },
		mcp: {
			status: () => (options.mcp ?? []).map(name => ({ name })),
			disconnect: async (name: string) => {
				events.push(`disconnect:${name}`);
			},
		},
	} as unknown as RunState;
	return {
		state,
		events,
		notices,
		notify: (message: string) => {
			notices.push(message);
		},
	};
}

test("full authorization disables the sandbox and leaving it re-enables it", async () => {
	const { state, events, notices, notify } = stubState({ mcp: ["server-a", "server-b"] });
	await applyApprovalMode(state, "full", { ensureIdle: () => {}, notify });
	expect(state.sandbox.fullAccess).toBe(true);
	expect(events).toContain("mode:full");

	events.length = 0;
	await applyApprovalMode(state, "manual", { ensureIdle: () => {}, notify });
	// A server started under full access must be closed before the sandbox returns.
	expect(events).toEqual(["disconnect:server-a", "disconnect:server-b", "mode:manual"]);
	expect(state.sandbox.fullAccess).toBe(false);
	expect(notices.join(" ")).toContain("手动授权");
});

test("running work or an active background job refuses the switch before mutating state", async () => {
	const busy = stubState({ jobs: true, mcp: ["server-a"] });
	await expect(applyApprovalMode(busy.state, "full", { ensureIdle: () => {}, notify: busy.notify })).rejects.toThrow(
		"后台任务",
	);
	expect(busy.events).toEqual([]);

	const running = stubState({ mcp: ["server-a"] });
	await expect(
		applyApprovalMode(running.state, "full", {
			ensureIdle: () => {
				throw new Error("回答仍在运行");
			},
			notify: running.notify,
		}),
	).rejects.toThrow("回答仍在运行");
	expect(running.events).toEqual([]);
	expect(running.state.sandbox.fullAccess).toBe(false);
});
