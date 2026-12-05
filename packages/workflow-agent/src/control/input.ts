import type { RunState } from "../runtime/state";
import type { ProductNotice } from "./interactions";

/** Where the text entered the session; only real user surfaces may set the user task. */
export type InputSource = "interactive" | "rpc" | "extension";

export interface ProductInputEvent {
	text: string;
	source: InputSource;
}

export interface ParsedProductCommand {
	name: string;
	args: string;
}

export interface ParsedProductSkill {
	name: string;
	args: string;
}

/** `/name` or `/name:args`; directory paths and dotted filenames stay prompts. */
export function parseProductCommand(text: string): ParsedProductCommand | undefined {
	// Keep colon-form commands classified as commands even when their arguments
	// contain paths: OMP also accepts /name:args, so passing those through could
	// invoke an unadapted builtin.
	const match = /^\/([a-zA-Z0-9_-]+(?::[^\s]*)?)(?:\s+([\s\S]*))?$/.exec(text.trim());
	if (match) return { name: match[1], args: (match[2] ?? "").trim() };
}

/** `$name [task]`; a bare `$` is not a skill invocation. */
export function parseProductSkill(text: string): ParsedProductSkill | undefined {
	const match = /^[ \t]*\$([a-zA-Z0-9_][a-zA-Z0-9_./:-]*)(?:\s+([\s\S]*))?$/.exec(text.trimEnd());
	if (match) return { name: match[1], args: (match[2] ?? "").trim() };
}

/** Product commands that only a human may invoke, even from an extension/model turn. */
const HUMAN_ONLY_COMMANDS = [
	"model",
	"review",
	"resources",
	"agent",
	"trace",
	"preset",
	"tools",
	"skills",
	"mcp",
	"code-mode",
];
const HUMAN_ONLY_SESSION_COMMANDS = ["resume", "new"];
const HUMAN_ONLY_GOAL_COMMANDS = ["goal", "btw"];
const HUMAN_ONLY_PERMISSIONS = /^\/permissions(?:\s|$)/;
const HUMAN_ONLY_COMMAND_NOTICE = "资源开关、预设管理、产品菜单、轨迹记录、模型连接和独立代码审查只能由用户主动调用。";

/**
 * Surface capabilities. `commands` is the surface's command whitelist: a command
 * that is classified but absent is reported as unsupported instead of being
 * forwarded to the model, so a non-terminal surface keeps the input as a draft.
 */
export interface InputCapabilities {
	commands?: ReadonlySet<string>;
	availableSkills?: readonly string[];
	selectedSkills?: readonly string[];
	/** True when an argument-less `/agent` opens the terminal menu instead of being a prompt. */
	agentMenu?: boolean;
}

export type InputDecision =
	| { kind: "handled"; text: string; notice?: ProductNotice }
	| { kind: "prompt"; text: string; userTask?: string }
	| { kind: "skill"; text: string; skill: ParsedProductSkill; mode: "registered" | "temporary"; userTask?: string }
	| { kind: "command"; text: string; command: ParsedProductCommand }
	| { kind: "menu"; text: string; menu: "agent" };

function handled(text: string, notice: ProductNotice): InputDecision {
	return { kind: "handled", text, notice };
}

/**
 * Classifies an input event without touching session state. Callers execute the
 * decision: the terminal renders menus and product commands, the GUI maps
 * unsupported commands back to the draft and only submits real prompts.
 */
export function classifyProductInput(event: ProductInputEvent, capabilities: InputCapabilities = {}): InputDecision {
	const text = event.text;
	const command = parseProductCommand(text);
	if (event.source === "extension" && command) {
		if (HUMAN_ONLY_COMMANDS.includes(command.name))
			return handled(text, { message: HUMAN_ONLY_COMMAND_NOTICE, level: "error" });
		if (HUMAN_ONLY_SESSION_COMMANDS.includes(command.name))
			return handled(text, { message: "会话只能由用户主动恢复。", level: "error" });
		if (HUMAN_ONLY_GOAL_COMMANDS.includes(command.name))
			return handled(text, {
				message: "目标管理和旁问只能由用户主动调用；模型请使用当前目标的 goal 工具。",
				level: "error",
			});
	}
	if (event.source === "extension" && HUMAN_ONLY_PERMISSIONS.test(text.trim()))
		return handled(text, { message: "授权方式只能由用户主动切换。", level: "error" });

	const skill = parseProductSkill(text);
	if (skill) {
		const selected = capabilities.selectedSkills?.includes(skill.name) ?? false;
		const available = capabilities.availableSkills?.includes(skill.name) ?? false;
		if (selected || !/^\d+(?:\.\d+)?$/.test(skill.name)) {
			if (!selected && (event.source === "extension" || !available))
				return handled(text, {
					message: `技能 ${skill.name} 未找到或未启用；用户可用 /skills 管理，模型请用 request_skill 申请。`,
					level: "error",
				});
			return {
				kind: "skill",
				text,
				skill,
				mode: selected ? "registered" : "temporary",
				...(selected ? (event.source !== "extension" ? { userTask: text } : {}) : { userTask: text }),
			};
		}
	}
	if (text.trim() === "$")
		return handled(text, {
			message: "用法：$技能名称 [需求]；输入 $ 后选择一个已启用技能。",
			level: "info",
		});

	if (command) {
		if (capabilities.commands && !capabilities.commands.has(command.name))
			return handled(text, {
				message: `命令 /${command.name} 只在终端可用；输入已保留，未发送模型请求。`,
				level: "warning",
			});
		if (capabilities.agentMenu && command.name === "agent" && !command.args)
			return { kind: "menu", text, menu: "agent" };
		return { kind: "command", text, command };
	}
	return { kind: "prompt", text, ...(event.source !== "extension" ? { userTask: text } : {}) };
}

/** Throws the first submission gate that currently rejects input. */
export function assertSurfaceAccepting(state: RunState): void {
	state.models?.assertSubmissionAllowed();
	state.review?.assertSubmissionAllowed();
	state.liveResources?.assertSubmissionAllowed();
}
