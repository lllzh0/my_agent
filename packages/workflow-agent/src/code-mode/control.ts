import type { CodeMode } from "@my-agent/workflow-ui-protocol";
import { resourceDisabled } from "../runtime/resources";
import type { RunState } from "../runtime/state";
import { CODE_TOOLS, type CodeRun } from "./runner";

export const CODE_RUN_TOOL = "code_run";

export function codeTools(state: RunState) {
	if (state.light) return [];
	return CODE_TOOLS.filter(name => !resourceDisabled(state.config, `tool:${name}`));
}

export function codeMode(state: RunState): CodeMode | undefined {
	return codeTools(state).length ? state.codeMode?.get(state.sessionId) : undefined;
}

export function setCodeMode(state: RunState, mode: CodeMode): void {
	if (!state.codeMode || codeMode(state) === undefined) throw new Error("当前预设没有可用于 Code Mode 的只读工具。");
	state.sessions?.assertIdle();
	state.codeMode.set(state.sessionId, mode);
}

export type CodeRunSummary = Pick<CodeRun, "calls" | "status" | "durationMs">;

interface SessionCodeState {
	mode?: CodeMode;
	runs: CodeRunSummary[];
}

export class CodeModeControl {
	readonly #sessions = new Map<string, SessionCodeState>();

	constructor(readonly defaultMode: CodeMode = "off") {}

	#getSession(id: string): SessionCodeState {
		const session = this.#sessions.get(id) ?? { runs: [] };
		this.#sessions.delete(id);
		this.#sessions.set(id, session);
		if (this.#sessions.size > 100) this.#sessions.delete(this.#sessions.keys().next().value!);
		return session;
	}

	get(id: string): CodeMode {
		return this.#sessions.get(id)?.mode ?? this.defaultMode;
	}

	set(id: string, mode: CodeMode): void {
		this.#getSession(id).mode = mode;
	}

	record(id: string, { calls, status, durationMs }: CodeRunSummary): void {
		const { runs } = this.#getSession(id);
		runs.push({ calls, status, durationMs });
		if (runs.length > 12) runs.shift();
	}

	runs(id: string): readonly CodeRunSummary[] {
		return this.#sessions.get(id)?.runs ?? [];
	}
}

const statusLabels = {
	succeeded: "完成",
	failed: "失败",
	limited: "达到上限",
	cancelled: "已停止",
	"timed-out": "超时",
	running: "运行中",
};

export function codeRunTitle(run: CodeRunSummary | Pick<CodeRun, "calls" | "durationMs">): string {
	return `脚本 · ${run.calls.length} 次调用 · ${Math.round(run.durationMs)} ms${"status" in run && run.status ? ` · ${statusLabels[run.status]}` : ""}`;
}

export function codeRunSteps(run: Pick<CodeRun, "calls">): string {
	return run.calls
		.map((call, index) => `${index + 1}. ${call.tool} · ${statusLabels[call.status]} · ${call.durationMs} ms`)
		.join("\n");
}
