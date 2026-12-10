import {
	GUI_FORBIDDEN_PAYLOAD_KEYS,
	GUI_PROTOCOL_VERSION,
	MAX_SESSION_TITLE_CHARS,
	MAX_TASK_NEXT_STEP_CHARS,
	type ApprovalMode,
	type CodeMode,
	type GuiCommand,
	type GuiInteractionAnswer,
	type ProjectApplyCommandWire,
	type RuntimeScope,
	type UiStateUpdateWire,
} from "./protocol";

import { MAX_PROJECT_MEMORY_CHARS, PROJECT_MEMORY_MODES } from "./project-memory";
import { MAX_PERSONAL_MEMORY_CHARS, PERSONAL_MEMORY_KINDS } from "./personal-memory";
import { CHAT_SOULS } from "./chat-soul";

const MAX_ID_CHARS = 200;
const MAX_MESSAGE_CHARS = 100_000;
const MAX_PROMPT_CHARS = 20_000;
const MAX_TICKET_CHARS = 512;
const MAX_WORKSPACE_PATH_CHARS = 4096;

export type GuiProtocolErrorCode =
	| "not_object"
	| "bad_version"
	| "bad_field"
	| "bad_target"
	| "unknown_command"
	| "forbidden_payload";

/** Thrown by the command parser; `path` points at the first invalid field. */
export class GuiProtocolError extends Error {
	readonly code: GuiProtocolErrorCode;
	readonly path: string;

	constructor(code: GuiProtocolErrorCode, path: string, message: string) {
		super(message);
		this.name = "GuiProtocolError";
		this.code = code;
		this.path = path;
	}
}

function fail(code: GuiProtocolErrorCode, path: string, message: string): never {
	throw new GuiProtocolError(code, path, message);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(value: Record<string, unknown>, key: string, path: string, maxLength: number): string {
	const raw = value[key];
	if (typeof raw !== "string" || raw.trim().length === 0)
		fail("bad_field", `${path}.${key}`, `${key} 必须是非空字符串`);
	if (raw.length > maxLength) fail("bad_field", `${path}.${key}`, `${key} 超出长度上限`);
	// Reject control characters: ids travel in URLs/socket frames and must stay printable.
	if (/[\u0000-\u001f\u007f]/.test(raw)) fail("bad_field", `${path}.${key}`, `${key} 包含控制字符`);
	return raw;
}

function optionalString(value: Record<string, unknown>, key: string, path: string, maxLength: number): void {
	const raw = value[key];
	if (raw === undefined) return;
	if (typeof raw !== "string" || raw.length === 0 || raw.length > maxLength)
		fail("bad_field", `${path}.${key}`, `${key} 必须是非空字符串`);
}

function optionalNonNegativeInteger(value: Record<string, unknown>, key: string, path: string): void {
	const raw = value[key];
	if (raw === undefined) return;
	if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0)
		fail("bad_field", `${path}.${key}`, `${key} 必须是非负整数`);
}

function requireBoolean(value: Record<string, unknown>, key: string, path: string): void {
	if (typeof value[key] !== "boolean") fail("bad_field", `${path}.${key}`, `${key} 必须是布尔值`);
}

function requireEnum(value: Record<string, unknown>, key: string, path: string, allowed: readonly string[]): void {
	const raw = value[key];
	if (typeof raw !== "string" || !allowed.includes(raw))
		fail("bad_field", `${path}.${key}`, `${key} 必须是 ${allowed.join(" / ")} 之一`);
}

function requireOnlyKeys(value: Record<string, unknown>, allowed: readonly string[], path: string): void {
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) fail("bad_field", `${path ? `${path}.` : ""}${key}`, `不允许的字段：${key}`);
	}
}

function requireSession(value: Record<string, unknown>, path: string): void {
	const raw = value.session;
	if (!isObject(raw)) fail("bad_field", `${path}.session`, "session 必须是对象");
	requireOnlyKeys(raw, ["presetId", "sessionId"], `${path}.session`);
	requireString(raw, "presetId", `${path}.session`, MAX_ID_CHARS);
	requireString(raw, "sessionId", `${path}.session`, MAX_ID_CHARS);
	requireNoForbiddenKeys(raw, `${path}.session`);
}

function requireModel(value: Record<string, unknown>, path: string): void {
	const raw = value.model;
	if (!isObject(raw)) fail("bad_field", `${path}.model`, "model 必须是对象");
	requireOnlyKeys(raw, ["provider", "id", "key", "thinkingLevel"], `${path}.model`);
	requireString(raw, "provider", `${path}.model`, MAX_ID_CHARS);
	requireString(raw, "id", `${path}.model`, MAX_ID_CHARS);
	if (raw.key !== undefined) requireString(raw, "key", `${path}.model`, MAX_ID_CHARS);
	optionalString(raw, "thinkingLevel", `${path}.model`, MAX_ID_CHARS);
	requireNoForbiddenKeys(raw, `${path}.model`);
}

const APPROVAL_DECISIONS = ["once", "session", "deny"] as const;
const ACCESS_DECISIONS = ["once", "run", "deny"] as const;

function requireAnswer(value: Record<string, unknown>, path: string): void {
	const raw = value.answer;
	if (!isObject(raw)) fail("bad_field", `${path}.answer`, "answer 必须是对象");
	const kind = raw.kind;
	if (typeof kind !== "string") fail("bad_field", `${path}.answer.kind`, "answer.kind 缺失");
	switch (kind) {
		case "approval":
			requireOnlyKeys(raw, ["kind", "decision"], `${path}.answer`);
			requireEnum(raw, "decision", `${path}.answer`, APPROVAL_DECISIONS);
			break;
		case "tool-access":
		case "resource-access":
			requireOnlyKeys(raw, ["kind", "decision"], `${path}.answer`);
			requireEnum(raw, "decision", `${path}.answer`, ACCESS_DECISIONS);
			break;
		case "question":
			if (raw.status === "cancelled") {
				requireOnlyKeys(raw, ["kind", "status"], `${path}.answer`);
				break;
			}
			if (raw.status !== "answered")
				fail("bad_field", `${path}.answer.status`, "question 结果必须是 answered 或 cancelled");
			requireOnlyKeys(raw, ["kind", "status", "value"], `${path}.answer`);
			if (typeof raw.value !== "string") fail("bad_field", `${path}.answer.value`, "question 回答必须是字符串");
			if (raw.value.length > MAX_PROMPT_CHARS)
				fail("bad_field", `${path}.answer.value`, "question 回答超出长度上限");
			break;
		default:
			fail("bad_field", `${path}.answer.kind`, "未知的交互类型");
	}
	requireNoForbiddenKeys(raw, `${path}.answer`);
}

function requireTarget(value: Record<string, unknown>, kind: "workspace" | "runtime"): void {
	const raw = value.target;
	if (!isObject(raw)) fail("bad_target", "target", "target 必须是对象");
	if (raw.kind !== kind) fail("bad_target", "target.kind", `该命令需要 ${kind} 作用域`);
	requireOnlyKeys(
		raw,
		kind === "runtime" ? ["kind", "projectId", "presetId", "sessionId", "generation"] : ["kind", "projectId"],
		"target",
	);
	requireString(raw, "projectId", "target", MAX_ID_CHARS);
	if (kind === "runtime") {
		requireString(raw, "presetId", "target", MAX_ID_CHARS);
		requireString(raw, "sessionId", "target", MAX_ID_CHARS);
		if (typeof raw.generation !== "number" || !Number.isSafeInteger(raw.generation) || raw.generation < 0)
			fail("bad_target", "target.generation", "generation 必须是非负整数");
	}
	requireNoForbiddenKeys(raw, "target");
}

function requireNoForbiddenKeys(value: unknown, path: string, depth = 0): void {
	if (depth > 6 || !isObject(value)) return;
	for (const [key, nested] of Object.entries(value)) {
		if ((GUI_FORBIDDEN_PAYLOAD_KEYS as readonly string[]).includes(key))
			fail("forbidden_payload", `${path}.${key}`, "GUI 协议不允许携带凭据/环境字段");
		requireNoForbiddenKeys(nested, `${path}.${key}`, depth + 1);
	}
}

/**
 * Parses one browser command. Throws {@link GuiProtocolError}; the server must
 * reject rather than repair, because a repaired command could approve a
 * different action than the one the browser displayed.
 */
export function parseGuiCommand(input: unknown): GuiCommand {
	if (!isObject(input)) fail("not_object", "", "命令必须是 JSON 对象");
	if (input.v !== GUI_PROTOCOL_VERSION) fail("bad_version", "v", `协议版本必须是 ${GUI_PROTOCOL_VERSION}`);
	requireString(input, "commandId", "", MAX_ID_CHARS);
	requireString(input, "controllerId", "", MAX_ID_CHARS);
	const type = input.type;
	if (typeof type !== "string") fail("unknown_command", "type", "缺少命令类型");
	requireNoForbiddenKeys(input, "");

	switch (type) {
		case "sessions.list":
		case "resources.read":
		case "traces.list":
		case "project.read":
		case "settings.read":
		case "memory.read":
		case "ui.read":
		case "jobs.list":
		case "sessions.new":
			requireTarget(input, "workspace");
			break;
		case "workspaces.browse":
		case "workspaces.select":
		case "workspaces.sessions":
			requireTarget(input, "workspace");
			requireOnlyKeys(
				input,
				[
					"v",
					"type",
					"commandId",
					"controllerId",
					"target",
					"path",
					...(type === "workspaces.select" ? ["session"] : []),
				],
				"",
			);
			if (type !== "workspaces.browse" || input.path !== undefined)
				requireString(input, "path", "", MAX_WORKSPACE_PATH_CHARS);
			if (type === "workspaces.select" && input.session !== undefined) requireSession(input, "");
			break;
		case "files.list":
		case "files.preview":
		case "files.open":
			requireTarget(input, "workspace");
			requireOnlyKeys(input, ["v", "type", "commandId", "controllerId", "target", "path"], "");
			if (type !== "files.list" || input.path !== undefined)
				requireString(input, "path", "", MAX_WORKSPACE_PATH_CHARS);
			break;
		case "sessions.fork":
			requireTarget(input, "workspace");
			requireOnlyKeys(input, ["v", "type", "commandId", "controllerId", "target", "session", "sourceId"], "");
			requireSession(input, "");
			if (input.sourceId !== undefined) requireString(input, "sourceId", "", MAX_ID_CHARS);
			break;
		case "settings.save": {
			requireTarget(input, "workspace");
			requireOnlyKeys(input, ["v", "type", "commandId", "controllerId", "target", "revision", "values"], "");
			requireString(input, "revision", "", MAX_ID_CHARS);
			const values = input.values;
			if (!isObject(values)) fail("bad_field", "values", "缺少设置值");
			requireOnlyKeys(values, ["approval", "searchLimit"], "values");
			requireEnum(values, "approval", "values", ["manual", "auto"]);
			const limit = values.searchLimit;
			if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 10)
				fail("bad_field", "values.searchLimit", "搜索结果数须为 1 到 10 的整数");
			break;
		}
		case "project.apply":
			requireTarget(input, "workspace");
			requireNonNegativeInteger(input, "expectedRevision", "");
			parseProjectApplyCommand(input.command);
			break;
		case "memory.apply":
			requireTarget(input, "workspace");
			requireNonNegativeInteger(input, "expectedRevision", "");
			validateProjectMemoryCommand(input.command);
			break;
		case "ui.save":
			requireTarget(input, "workspace");
			requireNonNegativeInteger(input, "expectedRevision", "");
			parseUiStateUpdate(input.update);
			break;
		case "sessions.read":
			requireTarget(input, "workspace");
			requireSession(input, "");
			optionalString(input, "cursor", "", MAX_ID_CHARS);
			if (input.sourceId !== undefined) {
				requireString(input, "sourceId", "", MAX_ID_CHARS);
				if (input.cursor !== undefined || input.match !== undefined)
					fail("bad_field", "sourceId", "片段定位不能同时分页或搜索");
			}
			if (input.match !== undefined) {
				if (input.cursor !== undefined || !isObject(input.match))
					fail("bad_field", "match", "历史定位与分页只能使用一种");
				requireOnlyKeys(input.match, ["entryId", "revision", "query"], "match");
				optionalString(input.match, "entryId", "match", MAX_ID_CHARS);
				requireString(input.match, "revision", "match", MAX_ID_CHARS);
				requireString(input.match, "query", "match", 200);
			}
			break;
		case "sessions.search":
			requireTarget(input, "workspace");
			requireString(input, "query", "", 200);
			optionalString(input, "cursor", "", MAX_ID_CHARS);
			if (input.session !== undefined) requireSession(input, "");
			break;
		case "sessions.activate":
			requireTarget(input, "workspace");
			requireSession(input, "");
			break;
		case "sessions.organize": {
			requireTarget(input, "workspace");
			requireSession(input, "");
			const action = input.action;
			if (!isObject(action)) fail("bad_field", "action", "会话操作缺失");
			switch (action.kind) {
				case "rename":
					requireOnlyKeys(action, ["kind", "title"], "action");
					requireString(action, "title", "action", MAX_SESSION_TITLE_CHARS);
					break;
				case "pin":
					requireOnlyKeys(action, ["kind", "pinned"], "action");
					requireBoolean(action, "pinned", "action");
					break;
				case "archive":
					requireOnlyKeys(action, ["kind", "archived"], "action");
					requireBoolean(action, "archived", "action");
					break;
				case "delete":
					requireOnlyKeys(action, ["kind", "confirmed"], "action");
					if (action.confirmed !== true) fail("bad_field", "action.confirmed", "请确认永久删除会话");
					break;
				default:
					fail("bad_field", "action.kind", "未知会话操作");
			}
			break;
		}
		case "resources.revoke":
			requireTarget(input, "workspace");
			requireEnum(input, "kind", "", ["tool", "skill", "mcp"]);
			requireString(input, "key", "", MAX_ID_CHARS);
			break;
		case "traces.read":
			requireTarget(input, "workspace");
			requireString(input, "traceId", "", MAX_ID_CHARS);
			break;
		case "traces.compare":
			requireTarget(input, "workspace");
			requireString(input, "left", "", MAX_ID_CHARS);
			requireString(input, "right", "", MAX_ID_CHARS);
			break;
		case "jobs.output":
			requireTarget(input, "workspace");
			requireString(input, "jobId", "", MAX_ID_CHARS);
			optionalNonNegativeInteger(input, "cursor", "");
			break;
		case "jobs.stop":
			requireTarget(input, "workspace");
			requireString(input, "jobId", "", MAX_ID_CHARS);
			break;
		case "presets.select":
			requireTarget(input, "workspace");
			requireString(input, "presetId", "", MAX_ID_CHARS);
			if (input.sessionId !== undefined) requireString(input, "sessionId", "", MAX_ID_CHARS);
			break;
		case "chat.submit":
			requireTarget(input, "runtime");
			requireString(input, "text", "", MAX_MESSAGE_CHARS);
			break;
		case "chat.queue.remove":
			requireTarget(input, "runtime");
			requireString(input, "queueId", "", MAX_ID_CHARS);
			break;
		case "chat.stop":
		case "personal.read":
		case "goal.read":
		case "goal.pause":
		case "goal.drop":
			requireTarget(input, "runtime");
			break;
		case "interaction.answer":
			requireTarget(input, "runtime");
			requireString(input, "requestId", "", MAX_ID_CHARS);
			requireAnswer(input, "");
			break;
		case "personal.save":
			requireTarget(input, "runtime");
			requireEnum(input, "document", "", PERSONAL_MEMORY_KINDS);
			if (
				typeof input.text !== "string" ||
				input.text.length > MAX_PERSONAL_MEMORY_CHARS ||
				input.text.includes("\0")
			)
				fail("bad_field", "text", "个人记忆内容超过字数上限或包含无效字符");
			if (typeof input.revision !== "string" || !/^[a-f0-9]{64}$/.test(input.revision))
				fail("bad_field", "revision", "个人记忆文件版本无效");
			break;
		case "personal.access":
			requireTarget(input, "runtime");
			requireBoolean(input, "allow", "");
			if (typeof input.destinationId !== "string" || !/^[a-f0-9]{64}$/.test(input.destinationId))
				fail("bad_field", "destinationId", "模型服务确认信息无效");
			break;
		case "model.select":
			requireTarget(input, "runtime");
			requireModel(input, "");
			break;
		case "mode.setPlan":
			requireTarget(input, "runtime");
			requireBoolean(input, "plan", "");
			break;
		case "mode.setCode":
			requireTarget(input, "runtime");
			requireEnum(input, "mode", "", ["off", "on", "auto"] satisfies CodeMode[]);
			break;
		case "permissions.set":
			requireTarget(input, "runtime");
			requireEnum(input, "mode", "", ["manual", "auto", "full"] satisfies ApprovalMode[]);
			break;
		case "traces.setEnabled":
			requireTarget(input, "runtime");
			requireBoolean(input, "enabled", "");
			break;
		case "sidechat.submit":
			requireTarget(input, "runtime");
			requireString(input, "channelId", "", MAX_ID_CHARS);
			requireString(input, "prompt", "", MAX_PROMPT_CHARS);
			break;
		case "sidechat.stop":
		case "sidechat.work":
			requireTarget(input, "runtime");
			requireString(input, "channelId", "", MAX_ID_CHARS);
			break;
		case "sidechat.soul.set":
			requireTarget(input, "runtime");
			requireString(input, "channelId", "", MAX_ID_CHARS);
			requireEnum(input, "soul", "", CHAT_SOULS);
			break;
		default:
			fail("unknown_command", "type", `未知命令类型：${type}`);
	}
	const parsed = input as unknown as GuiCommand;
	return { ...parsed };
}

/** Session/account bootstrap payload validation (ticket exchange). */
export function parseGuiTicket(input: unknown): string {
	if (!isObject(input)) fail("not_object", "", "票据载荷必须是对象");
	const ticket = requireString(input, "ticket", "", MAX_TICKET_CHARS);
	if (!/^[A-Za-z0-9_-]+$/.test(ticket)) fail("bad_field", "ticket", "票据格式无效");
	return ticket;
}

/** Standalone interaction answer validation (used by the worker IPC as well). */
export function parseGuiInteractionAnswer(input: unknown): GuiInteractionAnswer {
	if (!isObject(input)) fail("not_object", "answer", "交互答复必须是对象");
	requireAnswer({ answer: input }, "");
	return { ...input } as GuiInteractionAnswer;
}

const MAX_TITLE_CHARS = 500;
const MAX_TEXT_CHARS = 4_000;
const MAX_ACCEPTANCE_ITEMS = 20;
const MAX_DRAFT_ITEMS = 200;
const MAX_DRAFT_CHARS = 100_000;

function requireNonNegativeInteger(record: Record<string, unknown>, key: string, path: string): number {
	const value = record[key];
	const label = path ? `${path}.${key}` : key;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
		fail("bad_field", label, "必须是非负整数");
	return value;
}

function requireSessionRecord(value: unknown, path: string): void {
	if (!isObject(value)) fail("bad_field", path, "会话必须是对象");
	requireString(value, "presetId", path, MAX_ID_CHARS);
	requireString(value, "sessionId", path, MAX_ID_CHARS);
}

function requireStringList(value: unknown, path: string): string[] {
	if (!Array.isArray(value) || value.length > MAX_ACCEPTANCE_ITEMS)
		fail("bad_field", path, `必须是最多 ${MAX_ACCEPTANCE_ITEMS} 项的字符串数组`);
	for (const item of value)
		if (typeof item !== "string" || item.length > MAX_TITLE_CHARS) fail("bad_field", path, "列表项格式无效");
	return value.map(item => item as string);
}

/** Project commands cross the wire as user intent only; ids and revisions are validated here. */
function validateProjectMemoryCommand(value: unknown): void {
	const field = "command";
	if (!isObject(value)) fail("bad_field", field, "缺少项目记忆操作");
	switch (value.type) {
		case "setMode":
			requireOnlyKeys(value, ["type", "mode"], field);
			if (!PROJECT_MEMORY_MODES.some(mode => mode === value.mode))
				fail("bad_field", "command.mode", "未知的项目记忆模式");
			break;
		case "save":
			requireOnlyKeys(value, ["type", "text"], field);
			requireString(value, "text", field, MAX_PROJECT_MEMORY_CHARS);
			break;
		case "edit":
			requireOnlyKeys(value, ["type", "id", "text"], field);
			requireString(value, "id", field, MAX_ID_CHARS);
			requireString(value, "text", field, MAX_PROJECT_MEMORY_CHARS);
			break;
		case "approve":
		case "reject":
		case "forget":
			requireOnlyKeys(value, ["type", "id"], field);
			requireString(value, "id", field, MAX_ID_CHARS);
			break;
		default:
			fail("bad_field", "command.type", "未知的项目记忆操作");
	}
}

export function parseProjectApplyCommand(input: unknown): ProjectApplyCommandWire {
	if (!isObject(input)) fail("not_object", "command", "项目命令必须是对象");
	requireNoForbiddenKeys(input, "command");
	const type = input.type;
	if (typeof type !== "string") fail("bad_field", "command.type", "缺少项目命令类型");
	switch (type) {
		case "create":
			requireString(input, "title", "command", MAX_TITLE_CHARS);
			optionalString(input, "description", "command", MAX_TEXT_CHARS);
			if (input.nextStep !== "") optionalString(input, "nextStep", "command", MAX_TASK_NEXT_STEP_CHARS);
			if (input.acceptance !== undefined) requireStringList(input.acceptance, "command.acceptance");
			return { ...input } as ProjectApplyCommandWire;
		case "update":
			requireString(input, "taskId", "command", MAX_ID_CHARS);
			optionalString(input, "title", "command", MAX_TITLE_CHARS);
			if (input.description !== "") optionalString(input, "description", "command", MAX_TEXT_CHARS);
			if (input.nextStep !== "") optionalString(input, "nextStep", "command", MAX_TASK_NEXT_STEP_CHARS);
			if (input.acceptance !== undefined) requireStringList(input.acceptance, "command.acceptance");
			return { ...input } as ProjectApplyCommandWire;
		case "stage":
			requireString(input, "taskId", "command", MAX_ID_CHARS);
			requireEnum(input, "stage", "command", ["queued", "active", "review"]);
			return { ...input } as ProjectApplyCommandWire;
		case "focus":
			requireString(input, "taskId", "command", MAX_ID_CHARS);
			requireBoolean(input, "focus", "command");
			return { ...input } as ProjectApplyCommandWire;
		case "waiting":
			requireString(input, "taskId", "command", MAX_ID_CHARS);
			if (input.waiting !== undefined) {
				if (!isObject(input.waiting)) fail("bad_field", "command.waiting", "等待原因必须是对象");
				requireEnum(input.waiting, "kind", "command.waiting", ["user", "approval", "answer", "dependency"]);
				requireString(input.waiting, "reason", "command.waiting", MAX_TEXT_CHARS);
			}
			return { ...input } as ProjectApplyCommandWire;
		case "startSession":
			requireOnlyKeys(input, ["type", "taskId", "session"], "command");
			requireString(input, "taskId", "command", MAX_ID_CHARS);
			requireSessionRecord(input.session, "command.session");
			return { ...input } as ProjectApplyCommandWire;
		case "linkSession":
		case "unlinkSession":
			requireString(input, "taskId", "command", MAX_ID_CHARS);
			requireSessionRecord(input.session, "command.session");
			return { ...input } as ProjectApplyCommandWire;
		case "attachFragment":
		case "detachFragment": {
			requireOnlyKeys(input, ["type", "taskId", "fragment"], "command");
			requireString(input, "taskId", "command", MAX_ID_CHARS);
			const fragment = input.fragment;
			if (!isObject(fragment)) fail("bad_field", "command.fragment", "任务片段必须是对象");
			requireOnlyKeys(fragment, ["session", "sourceId"], "command.fragment");
			requireSessionRecord(fragment.session, "command.fragment.session");
			requireString(fragment, "sourceId", "command.fragment", MAX_ID_CHARS);
			return { ...input } as ProjectApplyCommandWire;
		}
		case "accept":
			requireString(input, "taskId", "command", MAX_ID_CHARS);
			if (!isObject(input.evidence)) fail("bad_field", "command.evidence", "验收依据必须是对象");
			if (input.evidence.kind !== "user") fail("bad_field", "command.evidence.kind", "只有用户验收可以完成任务");
			requireString(input.evidence, "summary", "command.evidence", MAX_TEXT_CHARS);
			return { ...input } as ProjectApplyCommandWire;
		default:
			fail("bad_field", "command.type", `未知项目命令：${type}`);
	}
}

/** UI-state patches validate draft keys and bounds before they reach the store. */
export function parseUiStateUpdate(input: unknown): UiStateUpdateWire {
	if (!isObject(input)) fail("not_object", "update", "界面状态更新必须是对象");
	requireNoForbiddenKeys(input, "update");
	if (input.view !== undefined) {
		if (!isObject(input.view)) fail("bad_field", "update.view", "视图状态必须是对象");
		requireNoForbiddenKeys(input.view, "update.view");
		if (input.view.session !== undefined) requireSessionRecord(input.view.session, "update.view.session");
		if (input.view.panel !== undefined)
			requireEnum(input.view, "panel", "update.view", ["project", "sidechat", "trace", "runtime"]);
		optionalString(input.view, "taskId", "update.view", MAX_ID_CHARS);
		if (input.view.scrollAnchors !== undefined) {
			if (!isObject(input.view.scrollAnchors)) fail("bad_field", "update.view.scrollAnchors", "滚动锚点必须是对象");
			for (const [key, value] of Object.entries(input.view.scrollAnchors)) {
				if (!key || typeof value !== "number" || !Number.isFinite(value) || value < 0)
					fail("bad_field", `update.view.scrollAnchors.${key}`, "滚动锚点必须是非负数字");
			}
		}
	}
	if (input.drafts !== undefined) {
		if (!Array.isArray(input.drafts) || input.drafts.length > MAX_DRAFT_ITEMS)
			fail("bad_field", "update.drafts", `草稿更新必须是最多 ${MAX_DRAFT_ITEMS} 项的数组`);
		for (const [index, entry] of input.drafts.entries()) {
			if (!isObject(entry)) fail("bad_field", `update.drafts.${index}`, "草稿更新项必须是对象");
			if (!isObject(entry.key)) fail("bad_field", `update.drafts.${index}.key`, "草稿 key 必须是对象");
			requireSessionRecord(
				{ presetId: entry.key.presetId, sessionId: entry.key.sessionId },
				`update.drafts.${index}.key`,
			);
			requireString(entry.key, "channelId", `update.drafts.${index}.key`, MAX_ID_CHARS);
			if (entry.text !== null && typeof entry.text !== "string")
				fail("bad_field", `update.drafts.${index}.text`, "草稿文本必须是字符串或 null");
			if (typeof entry.text === "string" && entry.text.length > MAX_DRAFT_CHARS)
				fail("bad_field", `update.drafts.${index}.text`, "草稿过长");
		}
	}
	return { ...input } as UiStateUpdateWire;
}

/** Browser answer frame: the request id, its runtime scope and the whitelisted answer. */
export function parseGuiAnswerFrame(input: unknown): {
	requestId: string;
	scope: RuntimeScope;
	answer: GuiInteractionAnswer;
} {
	if (!isObject(input)) fail("not_object", "answer", "答复帧必须是对象");
	requireOnlyKeys(input, ["type", "requestId", "scope", "answer"], "answer");
	if (input.type !== "answer") fail("bad_field", "answer.type", "答复帧类型无效");
	requireString(input, "requestId", "answer", MAX_ID_CHARS);
	if (!isObject(input.scope)) fail("bad_target", "answer.scope", "答复必须携带运行作用域");
	requireOnlyKeys(input.scope, ["kind", "projectId", "presetId", "sessionId", "generation"], "answer.scope");
	if (input.scope.kind !== "runtime") fail("bad_target", "answer.scope.kind", "答复需要 runtime 作用域");
	requireString(input.scope, "projectId", "answer.scope", MAX_ID_CHARS);
	requireString(input.scope, "presetId", "answer.scope", MAX_ID_CHARS);
	requireString(input.scope, "sessionId", "answer.scope", MAX_ID_CHARS);
	if (
		typeof input.scope.generation !== "number" ||
		!Number.isSafeInteger(input.scope.generation) ||
		input.scope.generation < 0
	)
		fail("bad_target", "answer.scope.generation", "generation 必须是非负整数");
	requireNoForbiddenKeys(input, "answer");
	requireAnswer(input, "answer");
	return {
		requestId: input.requestId as string,
		scope: input.scope as unknown as RuntimeScope,
		answer: input.answer as GuiInteractionAnswer,
	};
}

/** Type guard used by the browser before rendering untrusted socket frames. */
export function isGuiEventPayload(value: unknown): value is Record<string, unknown> {
	return isObject(value) && value.v === GUI_PROTOCOL_VERSION && typeof value.type === "string";
}
