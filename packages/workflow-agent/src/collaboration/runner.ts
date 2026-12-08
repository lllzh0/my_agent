import * as path from "node:path";
import { prompt } from "@oh-my-pi/pi-utils";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { TASK_SUBAGENT_EVENT_CHANNEL, type SubagentEventPayload } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { RunState } from "../runtime/state";
import { resourceDisabled } from "../runtime/resources";
import { productTools } from "../runtime/tools";
import type { Collaboration } from "./controller";
import { collaborationTools } from "./tools";
import { roleTools } from "./roles";
import { memberPolicy } from "./policy";
import type { AgentRunner } from "./types";
import memberPrompt from "../prompts/collaboration/member.md" with { type: "text" };
import deciderPrompt from "../prompts/collaboration/decider.md" with { type: "text" };

export function observedUsage(message: AssistantMessage): { tokens: number; cost: number; uncachedTokens?: number } {
	const valid = (value: number | undefined): value is number =>
		typeof value === "number" && Number.isFinite(value) && value >= 0;
	const safe = (value: number | undefined) => (valid(value) ? value : 0);
	const usage = message.usage;
	const uncached = safe(usage?.input) + safe(usage?.output);
	const cached = safe(usage?.cacheRead) + safe(usage?.cacheWrite);
	const tokens = safe(usage?.totalTokens) || uncached + cached;
	return {
		tokens,
		cost: safe(usage?.cost?.total),
		uncachedTokens:
			tokens > 0 &&
			tokens === uncached + cached &&
			[usage?.input, usage?.output, usage?.cacheRead, usage?.cacheWrite].every(valid)
				? uncached
				: undefined,
	};
}

export function nativeRunner(
	getState: () => RunState,
	team: Collaboration,
	context: ToolSession,
	settings: Settings,
): AgentRunner {
	return async run => {
		const state = getState();
		const binding = team.bindModel(run.modelSelection);
		const cleanups: Promise<void>[] = [];
		const bus = new EventBus();
		let pendingCall: string | undefined;
		let observedTokens = 0;
		let observedCost = 0;
		const runId = Bun.randomUUIDv7();
		const unsubscribe = bus.on(TASK_SUBAGENT_EVENT_CHANNEL, value => {
			const payload = value as SubagentEventPayload;
			if (
				payload.id !== run.id ||
				payload.event.type !== "message_end" ||
				payload.event.message.role !== "assistant" ||
				!pendingCall
			)
				return;
			const call = pendingCall;
			pendingCall = undefined;
			try {
				const usage = observedUsage(payload.event.message);
				// Native messages initialize absent provider usage to zero; a normal
				// stop alone cannot distinguish that from an explicitly free response.
				// Cost evidence is independent: keep a positive reported charge even
				// when zero/default token fields must remain unknown.
				team.observeUsage(run.groupId, call, usage.tokens || undefined, usage.cost, usage.uncachedTokens);
				observedTokens += usage.tokens;
				observedCost += usage.cost;
			} catch {
				team.budgetFailure(run.groupId);
			}
		});
		try {
			const childContext: ToolSession = { ...context, getActiveModel: () => binding.model };
			const childState: RunState = {
				...state,
				policy: memberPolicy(state.policy, state.home),
				turn: run.member?.rootTurn ?? state.turn,
				team,
			};
			const tools =
				run.role === "decider"
					? []
					: [
							...productTools(childState, childContext).filter(tool =>
								roleTools(run.role as Exclude<typeof run.role, "decider">).includes(tool.name),
							),
							...collaborationTools(childState, run.id),
						].filter(
							tool =>
								(run.role === "coordinator" || tool.name !== "team_spawn") &&
								!resourceDisabled(state.config, `tool:${tool.name}`),
						);
			const systemPrompt =
				run.role === "decider"
					? deciderPrompt
					: prompt.render(memberPrompt, {
							role: run.role,
							explorer: run.role === "explorer",
							researcher: run.role === "researcher",
							reviewer: run.role === "reviewer",
							name: run.name,
							coordinator: run.role === "coordinator",
							selectedContext: state.resources.selectedContext,
							projectRules: state.projectRules,
						});
			let startedRequests = 0;
			let budgetExceeded = false;
			// OMP already steers at this soft limit and forces a tool-free report at
			// 1.5x. Leave room for that report inside the product's hard request cap.
			// The abort can race one already-prepared request gate; reserve that
			// slot as well as the final-report request. Tiny caps keep the hard gate.
			const softBudget =
				run.maxRequests >= 4
					? Math.min(Math.floor(run.maxRequests / 2), Math.floor((run.maxRequests - 2) / 1.5))
					: 0;
			const runSettings = settings.overlay({
				"task.agentSoftRequestBudget": { [run.role]: softBudget },
				"task.softRequestBudgetNotice": true,
				"compaction.enabled": false,
			});
			const budgetError = run.role === "decider" ? "裁决请求预算已用完" : "实例请求预算已用完";
			const output = await runSubprocess({
				eventBus: bus,
				id: run.id,
				index: 0,
				cwd: state.cwd,
				task: run.task,
				description: run.name,
				agent: {
					name: run.role,
					description: run.name,
					systemPrompt,
					source: "project",
					tools: tools.map(tool => tool.name),
					thinkingLevel: binding.effort,
				},
				explicitModel: binding.model,
				modelOverride: `${binding.model.provider}/${binding.model.id}`,
				thinkingLevel: binding.effort,
				getApiKey: binding.getApiKey,
				modelRegistry: binding.registry,
				authStorage: binding.auth,
				settings: runSettings,
				keepAlive: false,
				structured: false,
				persistArtifacts: true,
				artifactsDir: path.join(team.home, run.role === "decider" ? "decisions" : "members"),
				hostSystemPrompt: systemPrompt,
				restrictToolNames: true,
				allowRestrictedCustomTools: true,
				customTools: tools.map(tool => ({ ...tool, __isToolDefinition: true })),
				contextFiles: [],
				skills: [],
				rules: [],
				promptTemplates: [],
				preloadedExtensionPaths: [],
				preloadedCustomToolPaths: [],
				workspaceTree: { rootPath: state.cwd, rendered: ".\n", truncated: false, totalLines: 1, agentsMdFiles: [] },
				enableMCP: false,
				enableLsp: false,
				enableIrc: false,
				signal: run.signal,
				maxRuntimeMs: team.settings.maxRuntimeMs,
				beforeModelCall: (_context, signal) => {
					if (run.signal.aborted || signal?.aborted) return { stop: true, reason: "协作执行已取消" };
					if (startedRequests >= run.maxRequests) {
						budgetExceeded = true;
						return { stop: true, reason: budgetError };
					}
					try {
						pendingCall = team.reserveCall(
							run.groupId,
							run.role === "decider" ? "decision" : "member",
							runId,
							run.modelSelection?.model,
							binding.effort,
						);
					} catch (error) {
						budgetExceeded = true;
						return { stop: true, reason: String(error) };
					}
					startedRequests++;
					run.onPhase?.("working");
				},
				// A refused call may emit a synthetic assistant stop message. It is
				// not a provider request and must not consume another budget slot.
				onProgress: value =>
					run.onProgress(Math.min(value.requests, startedRequests), value.tokens, value.currentTool),
				onCleanupDeferred: completion => {
					cleanups.push(completion);
				},
			});
			return {
				output: output.output,
				outputTruncated: output.truncated,
				outputChars: output.outputMeta?.charCount ?? (output.truncated ? undefined : output.output.length),
				requests: startedRequests,
				tokens: observedTokens,
				cost: observedCost,
				error: budgetExceeded
					? budgetError
					: (output.error ?? (output.exitCode !== 0 ? output.stderr || "子任务失败" : undefined)),
				cancelled: output.aborted && !budgetExceeded,
				partial: budgetExceeded || (softBudget > 0 && startedRequests >= Math.ceil(softBudget * 1.5)),
			};
		} finally {
			try {
				run.onPhase?.("cleaning");
			} finally {
				await Promise.allSettled(cleanups);
				unsubscribe();
				binding.dispose();
			}
		}
	};
}
