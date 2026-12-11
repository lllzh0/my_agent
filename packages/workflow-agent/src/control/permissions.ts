import type { ApprovalMode } from "../policy/policy";
import type { RunState } from "../runtime/state";

/** Surface hooks the shared authorization switch needs from the caller. */
export interface ApprovalModeHost {
	/** Throws when the session cannot change authorization right now. */
	ensureIdle(): void;
	/** Surface-specific user feedback after the switch succeeded. */
	notify?(message: string): void;
}

export function approvalModeNotice(mode: ApprovalMode): string {
	return mode === "full"
		? "本会话已完整授权：不再逐项批准，命令不使用沙箱，可访问工作区外文件和网络。重启后不会继承。"
		: mode === "auto"
			? "自动授权已启用：普通操作自动批准；高风险、判断不清或审核失败时询问你。审核会增加模型请求。"
			: "手动授权已启用：副作用需要逐项批准。";
}

/**
 * Switches the approval mode together with everything that mode implies.
 *
 * The sandbox and the temporary MCP connections must follow the policy: leaving
 * `full` must re-enable the command sandbox and close servers that were started
 * without it, and switching while work is running would apply the mode to an
 * in-flight action. Both surfaces share this function so they cannot drift.
 */
export async function applyApprovalMode(state: RunState, mode: ApprovalMode, host: ApprovalModeHost): Promise<boolean> {
	host.ensureIdle();
	if (state.jobs.hasActiveJobs) throw new Error("后台任务仍在运行或等待批准；先停止任务再切换授权方式");
	// A server launched in full mode must not survive a return to sandboxed mode.
	await Promise.all(state.mcp.status().map(entry => state.mcp.disconnect(entry.name)));
	host.ensureIdle();
	if (state.jobs.hasActiveJobs) throw new Error("后台任务正在运行，未切换授权方式");
	const changed = state.policy.approvalMode !== mode;
	state.policy.setApprovalMode(mode);
	state.sandbox.fullAccess = mode === "full";
	host.notify?.(approvalModeNotice(mode));
	return changed;
}
