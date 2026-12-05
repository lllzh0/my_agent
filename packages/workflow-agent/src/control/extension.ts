import * as path from "node:path";
import { codeMode } from "../code-mode/control";
import codeModeAuto from "../prompts/code-mode-auto.md" with { type: "text" };
import codeModeOn from "../prompts/code-mode-on.md" with { type: "text" };
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { atomicJson } from "../storage";
import type { RunState } from "../runtime/state";
import { resourceDisabled } from "../runtime/resources";
import { saveSessionSnapshot } from "../runtime/session-snapshot";
import type { ProductNotice } from "./interactions";

export interface ProductGuardHost {
	/** Deliver a guard notice to whichever surface owns this session. */
	notify(notice: ProductNotice, ctx: ExtensionContext): void;
	getSession(): AgentSession | undefined;
	/** Only the product's own native resume may pass; every other transition closes the session. */
	isSessionSwitchAllowed(target: string | undefined): boolean;
	onShutdown(): Promise<void>;
}

/**
 * Registers the extension hooks shared by the terminal and the local GUI:
 * turn bookkeeping, tool/command guards, native-shell blocking, session
 * transition protection and ordered shutdown. Surface-specific menus and
 * rendering stay in the calling extension.
 */
export function registerProductGuards(api: ExtensionAPI, state: RunState, host: ProductGuardHost): void {
	api.on("agent_start", () => {
		state.turn = Bun.randomUUIDv7();
	});
	api.on("before_agent_start", event => {
		const mode = codeMode(state);
		const instruction = mode === "on" ? codeModeOn : mode === "auto" ? codeModeAuto : undefined;
		if (instruction && !event.systemPrompt.includes(instruction))
			return { systemPrompt: [...event.systemPrompt, instruction] };
	});
	api.on("tool_call", event => {
		if (
			resourceDisabled(state.config, `tool:${event.toolName}`) &&
			!state.toolAccess?.allows(event.toolName, event.input)
		)
			return { block: true, reason: "此工具已关闭；可通过 request_tool 申请临时使用，或由用户管理 /tools。" };
		if (event.toolName !== "goal") return;
		const input = event.input as { op?: unknown };
		const goal = host.getSession()?.getGoalModeState();
		if (!goal || (input?.op !== "get" && !(input?.op === "complete" && goal.enabled)))
			return {
				block: true,
				reason: "目标和预算只能由用户通过 /goal 管理；模型只能查看或确认已验证完成的当前目标。",
			};
	});
	// Native user shell hooks do not forward their cancellation token. Do not
	// run a replacement shell here until that lifecycle can be controlled.
	api.on("user_bash", () => ({
		result: {
			output: "此入口未接入产品沙箱，命令未执行。请让 agent 使用受控 bash 工具。",
			exitCode: 1,
			cancelled: false,
			truncated: false,
			totalLines: 1,
			totalBytes: 0,
			outputLines: 1,
			outputBytes: 0,
		},
	}));
	api.on("user_python", () => ({
		result: {
			output: "Python 直达入口未接入产品沙箱，代码未执行。",
			exitCode: 1,
			cancelled: false,
			truncated: false,
			totalLines: 1,
			totalBytes: 0,
			outputLines: 1,
			outputBytes: 0,
			displayOutputs: [],
			stdinRequested: false,
		},
	}));
	const cancelTransition = (_event: unknown, ctx: ExtensionContext) => {
		host.notify(
			{ message: "产品会话需要独立启动：请退出后重新运行；恢复时使用 --resume 会话文件。", level: "info" },
			ctx,
		);
		return { cancel: true };
	};
	api.on("session_before_switch", (event, ctx) => {
		if (event.reason === "resume" && host.isSessionSwitchAllowed(event.targetSessionFile)) return;
		return cancelTransition(event, ctx);
	});
	api.on("session_before_branch", cancelTransition);
	api.on("session_before_tree", cancelTransition);
	api.on("session_shutdown", async () => {
		state.toolAccess?.close();
		state.skillAccess?.close();
		state.access?.close();
		await state.mcpAccess?.close();
		const session = host.getSession();
		if (session) await saveSessionSnapshot(state, session);
		await state.liveResources?.close();
		await state.sessions?.close();
		state.policy.clearGrants();
		await state.mcp.close();
		await state.jobs.close();
		if (state.snapshotWritable !== false)
			await atomicJson(path.join(state.stateDir, "audit.json"), state.policy.audit);
		await host.onShutdown();
	});
}
