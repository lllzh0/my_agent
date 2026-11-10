import { expect, test } from "bun:test";
import type { ResourceSummary } from "@my-agent/workflow-ui-protocol";
import { skillOptions, sessionBadge, tasksForSession } from "../src/navigation";
import { initialState } from "../src/state";

const key = { presetId: "legacy", sessionId: "a" };
const summary = { key, title: "会话", updatedAt: 0, active: true } as const;
const scope = { ...key, kind: "runtime", projectId: "project", generation: 2 } as const;

test("only dollar prefixes open the skill menu and long descriptions keep their text", () => {
	const description = "完整描述 ".repeat(130);
	const skills: ResourceSummary[] = [
		{ kind: "skill", key: "brainstorming", label: "brainstorming", enabled: true, temporary: false, description },
	];
	expect(skillOptions(skills, "/bra", 4)).toEqual([]);
	expect(skillOptions(skills, "$bra", 4).map(item => item.description)).toEqual([description]);
	expect(skillOptions(skills, "$brainstorming 提问", 17)).toEqual([]);
});

test("stale approvals and tool errors do not mask a running or stopped main request", () => {
	const state = {
		...initialState(),
		status: "open" as const,
		runtime: {
			scope,
			session: key,
			plan: false,
			permissions: "manual" as const,
			jobs: [],
			status: "running" as const,
		},
		pending: [
			{
				requestId: "old",
				scope: { ...scope, generation: 1 },
				kind: "approval" as const,
				title: "旧审批",
				createdAt: 0,
			},
		],
	};
	expect(sessionBadge(summary, state).kind).toBe("running");
	expect(sessionBadge(summary, { ...state, pending: [{ ...state.pending[0]!, scope }] }).kind).toBe("approval");
	expect(
		sessionBadge(summary, { ...state, runtime: { ...state.runtime, status: "idle", outcome: "aborted" } }).kind,
	).toBe("stopped");
	expect(sessionBadge(summary, { ...state, status: "closed" }).kind).toBe("unknown");
});

test("the task context follows the viewed preset and session, even when their IDs overlap", () => {
	const first = {
		id: "first",
		number: 1,
		title: "任务一",
		sessions: [key],
		stage: "active" as const,
		focused: true,
		revision: 1,
		acceptance: [],
		evidence: [],
		updatedAt: 1,
	};
	const second = { ...first, id: "second", number: 2, sessions: [{ ...key, presetId: "chat" }] };
	expect(tasksForSession([first, second], second.sessions[0]).map(item => item.id)).toEqual(["second"]);
});
