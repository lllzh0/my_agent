import type { ProjectTaskWire, ResourceSummary, SessionKey, SessionSummary } from "@my-agent/workflow-ui-protocol";
import { sameSession, type WorkbenchState } from "./state";

export function tasksForSession(tasks: readonly ProjectTaskWire[], session: SessionKey | undefined): ProjectTaskWire[] {
	return tasks.filter(
		task =>
			task.sessions.some(link => sameSession(link, session)) ||
			task.fragments?.some(fragment => sameSession(fragment.session, session)),
	);
}

export function skillOptions(resources: ResourceSummary[], value: string, cursor: number): ResourceSummary[] {
	const prefix = /^[ \t]*\$([\w./:-]*)$/.exec(value.slice(0, cursor));
	if (!prefix || value.slice(cursor).startsWith(" ")) return [];
	const query = prefix[1]!.toLowerCase();
	return resources.filter(
		item => item.kind === "skill" && item.description !== undefined && item.key.toLowerCase().startsWith(query),
	);
}

interface SessionBadge {
	kind: "approval" | "question" | "running" | "background" | "error" | "stopped" | "idle" | "unknown";
	label: string;
}

export function sessionBadge(summary: SessionSummary, state: WorkbenchState): SessionBadge {
	const { runtime } = state;
	const active = runtime && sameSession(runtime.session, summary.key);
	if (active) {
		if (state.status !== "open") return { kind: "unknown", label: "状态待确认" };
		const pending = state.pending.filter(
			item =>
				sameSession(item.scope, runtime.scope) &&
				item.scope.projectId === runtime.scope.projectId &&
				item.scope.generation === runtime.scope.generation,
		);
		if (pending.some(item => item.kind !== "question")) return { kind: "approval", label: "等待审批" };
		if (pending.length) return { kind: "question", label: "等待回答" };
		if (runtime.status !== "idle")
			return { kind: "running", label: runtime.status === "stopping" ? "正在停止" : "运行中" };
		if (runtime.jobs.some(job => job.status === "running")) return { kind: "background", label: "后台运行" };
	}
	switch (active ? runtime.outcome : summary.outcome) {
		case "error":
			return { kind: "error", label: "上次请求失败" };
		case "aborted":
			return { kind: "stopped", label: "已停止" };
		case "interrupted":
			return { kind: "stopped", label: "已中断" };
		case "pending":
		case "unknown":
			return { kind: "unknown", label: "状态待确认" };
		default:
			return { kind: "idle", label: active ? "空闲" : "历史" };
	}
}
