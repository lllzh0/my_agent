import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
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

type AutoRecovery = "empty-discovery" | "empty-failure";

interface AutoBatch {
	sessionId: string;
	input: AgentMessage;
	offered: boolean;
	attempts: number;
	recovery?: AutoRecovery;
}

function isDiscoveryTool(name: string): boolean {
	return name === "find" || name === "grep";
}

function isLocalReadTool(name: string): boolean {
	return name === "read" || isDiscoveryTool(name);
}

interface SessionCodeState {
	mode?: CodeMode;
	runs: CodeRunSummary[];
}

export class CodeModeControl {
	readonly #sessions = new Map<string, SessionCodeState>();
	#auto?: AutoBatch;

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

	/** Recompute availability from the current input and real tool exchanges, not transport retries. */
	prepareAuto(sessionId: string, messages: readonly AgentMessage[]): void {
		const inputIndex = messages.findLastIndex(
			message =>
				(message.role === "user" && !message.synthetic) ||
				(message.role === "custom" && message.customType === "goal-continuation"),
		);
		const input = messages[inputIndex];
		if (!input) {
			if (this.#auto) this.#auto.offered = false;
			return;
		}
		if (this.#auto?.sessionId !== sessionId || this.#auto.input !== input)
			this.#auto = { sessionId, input, offered: false, attempts: 0 };
		const auto = this.#auto;
		if (auto.attempts > 0 && !auto.recovery) {
			auto.offered = false;
			return;
		}
		const current = messages.slice(inputIndex + 1);
		const toolBatches = current.flatMap((message, index) => {
			if (message.role !== "assistant") return [];
			const tools = message.content.flatMap(block => (block.type === "toolCall" ? [block.name] : []));
			return tools.length ? [{ tools, index }] : [];
		});
		if (auto.recovery) {
			const latest = toolBatches.at(-1);
			const discoveryFollowUp =
				auto.recovery === "empty-discovery" &&
				toolBatches.at(-2)?.tools.includes(CODE_RUN_TOOL) &&
				latest?.tools.every(isLocalReadTool) &&
				current
					.slice(latest.index + 1)
					.some(message => message.role === "toolResult" && !message.isError && isLocalReadTool(message.toolName));
			auto.offered = latest?.tools.includes(CODE_RUN_TOOL) === true || discoveryFollowUp === true;
			if (!auto.offered) auto.recovery = undefined;
			return;
		}
		const first = toolBatches[0];
		auto.offered =
			!first ||
			(toolBatches.length === 1 &&
				first.tools.every(isLocalReadTool) &&
				current.some(
					message => message.role === "toolResult" && !message.isError && isDiscoveryTool(message.toolName),
				));
	}

	canAutoRun(sessionId: string): boolean {
		return this.#auto?.sessionId === sessionId && this.#auto.offered;
	}

	beginAutoBatch(sessionId: string): (run: CodeRun, emptyDiscovery: boolean) => AutoRecovery | undefined {
		const auto = this.#auto;
		if (!auto?.offered || auto.sessionId !== sessionId)
			throw new Error("当前轮次的自动脚本入口已关闭。需要补查时请使用普通只读工具。");
		auto.offered = false;
		auto.recovery = undefined;
		auto.attempts++;
		return (run, emptyDiscovery) => {
			if (auto.attempts !== 1) return;
			if (run.status === "succeeded" && emptyDiscovery) auto.recovery = "empty-discovery";
			else if (
				run.status === "failed" &&
				!run.output?.trim() &&
				!run.calls.some(call => call.status === "succeeded")
			)
				auto.recovery = "empty-failure";
			return auto.recovery;
		};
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
