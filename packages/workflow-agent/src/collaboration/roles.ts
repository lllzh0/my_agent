import type { Role, TeamSettings } from "./types";
import { CLI_THINKING_LEVELS } from "@oh-my-pi/pi-tui/thinking";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import { record } from "../storage";

export const roles: readonly Role[] = ["coordinator", "explorer", "researcher", "reviewer"];
const projectReads = ["read", "grep", "find", "ls", "read_document", "read_source", "search_source"];
export function validateTeamModelChoice(input: unknown, label: string): void {
	const value = record(input, label);
	if (Object.keys(value).some(key => key !== "model" && key !== "effort"))
		throw new Error(`${label} 只接受 model 和 effort`);
	if (value.model !== undefined && (typeof value.model !== "string" || !value.model.trim()))
		throw new Error(`${label}.model 必须是非空连接 key`);
	if (value.effort !== undefined && !CLI_THINKING_LEVELS.includes(value.effort as ConfiguredThinkingLevel))
		throw new Error(`${label}.effort 必须是 off、auto 或已知思考强度`);
}
export function roleTools(role: Role): string[] {
	return [...projectReads, ...(["coordinator", "researcher"].includes(role) ? ["web_search", "web_fetch"] : [])];
}
export function teamSettings(input?: Partial<TeamSettings>): TeamSettings {
	const settings = {
		enabled: true,
		maxParallel: 2,
		maxMembers: 16,
		maxDepth: 2,
		maxTurns: 8,
		maxRequests: 24,
		maxRuntimeMs: 180000,
		...input,
	};
	if (typeof settings.enabled !== "boolean") throw new Error("collaboration.enabled 必须是布尔值");
	const budget = {
		maxCalls: 96,
		maxTokens: 200000,
		maxRuntimeMs: 900000,
		...settings.groupBudget,
	};
	if (settings.groupBudget !== undefined) {
		const value = record(settings.groupBudget, "collaboration.groupBudget");
		if (Object.keys(value).some(key => !["maxCalls", "maxTokens", "maxRuntimeMs", "countCachedTokens"].includes(key)))
			throw new Error("collaboration.groupBudget 有未知字段");
	}
	if (budget.countCachedTokens === undefined && settings.groupBudget?.maxTokens === undefined)
		budget.countCachedTokens = false;
	// A normalized legacy preset already has maxTokens and omitted this flag.
	// Preserve its config signature and original total-token rule on restore.
	if (budget.countCachedTokens !== undefined && typeof budget.countCachedTokens !== "boolean")
		throw new Error("collaboration.groupBudget.countCachedTokens 必须是布尔值");
	for (const [key, max] of Object.entries({ maxCalls: 4096, maxTokens: 10000000, maxRuntimeMs: 1800000 })) {
		const value = budget[key as keyof typeof budget];
		if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max)
			throw new Error(`collaboration.groupBudget.${key} 必须是 1–${max} 的整数`);
	}
	settings.groupBudget = budget;
	if (settings.models !== undefined) {
		const models = record(settings.models, "collaboration.models");
		for (const [role, choice] of Object.entries(models)) {
			if (![...roles, "decider"].includes(role)) throw new Error(`collaboration.models 未知角色 ${role}`);
			validateTeamModelChoice(choice, `collaboration.models.${role}`);
		}
	}
	for (const [key, max] of Object.entries({
		maxParallel: 8,
		maxMembers: 64,
		maxDepth: 4,
		maxTurns: 32,
		maxRequests: 200,
		maxRuntimeMs: 1800000,
	})) {
		const value = settings[key as keyof TeamSettings];
		if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max)
			throw new Error(`collaboration.${key} 必须是 1–${max} 的整数`);
	}
	return settings;
}
