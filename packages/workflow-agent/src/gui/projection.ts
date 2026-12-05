import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isUserInterruptAbort, operatorTitleText } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import type { JobSummary, SessionSummary, TranscriptEntry } from "@my-agent/workflow-ui-protocol";
import type { Job } from "../processes/supervisor";
import { CODE_RUN_TOOL, codeRunSteps } from "../code-mode/control";
import type { CodeCall } from "../code-mode/runner";
import { redact } from "../storage";

/** Keep one transcript entry readable without shipping unbounded tool output to the browser. */
export const MAX_ENTRY_CHARS = 8_000;

interface ReadableContentBlock {
	type?: unknown;
	text?: unknown;
	name?: unknown;
}

interface ReadableMessage {
	role?: unknown;
	content?: unknown;
	timestamp?: unknown;
	synthetic?: unknown;
	stopReason?: unknown;
	errorMessage?: unknown;
	toolName?: unknown;
	details?: unknown;
	toolCallId?: unknown;
	isError?: unknown;
	customType?: unknown;
}

function readable(message: AgentMessage): ReadableMessage {
	return message as unknown as ReadableMessage;
}

function at(message: ReadableMessage): number {
	return typeof message.timestamp === "number" ? message.timestamp : 0;
}

function textOfContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content as ReadableContentBlock[]) {
		if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
		else if (block?.type === "image") parts.push("[图片]");
	}
	return parts.join("\n");
}

function clip(text: string): { text: string; truncated: boolean } {
	if (text.length <= MAX_ENTRY_CHARS) return { text, truncated: false };
	return { text: `${text.slice(0, MAX_ENTRY_CHARS)}\n…（已截断）`, truncated: true };
}

function entry(
	id: string,
	role: TranscriptEntry["role"],
	text: string,
	atMs: number,
	extra: Partial<Omit<TranscriptEntry, "id" | "role" | "text" | "at">> = {},
): TranscriptEntry {
	const clipped = clip(text);
	return { id, role, text: clipped.text, at: atMs, ...(clipped.truncated ? { truncated: true } : {}), ...extra };
}

interface ToolOutcome {
	status: "succeeded" | "failed";
	isError: boolean;
}

/**
 * Projects persisted agent messages into the browser-safe transcript contract.
 * Thinking blocks and provider payloads never cross; tool calls are paired with
 * their results by `toolCallId` so the browser shows one card per call.
 */
export function transcriptEntriesFromMessages(
	messages: readonly AgentMessage[],
	searchText = false,
	sources?: ReadonlyMap<number, string>,
): TranscriptEntry[] {
	const outcomes = new Map<string, ToolOutcome>();
	for (const raw of messages) {
		const message = readable(raw);
		if (message.role !== "toolResult") continue;
		if (typeof message.toolCallId !== "string") continue;
		outcomes.set(message.toolCallId, {
			status: message.isError === true ? "failed" : "succeeded",
			isError: message.isError === true,
		});
	}

	const entries: TranscriptEntry[] = [];
	for (const [index, raw] of messages.entries()) {
		const message = readable(raw);
		const messageAt = at(message);
		const base = `${index}`;
		if (raw.role === "custom") {
			const text = operatorTitleText(raw);
			if (text) {
				const id = `${base}:skill`;
				entries.push(
					searchText
						? { id, role: "user", text: String(redact(text)), at: messageAt }
						: entry(id, "user", text, messageAt),
				);
				continue;
			}
		}
		if (searchText && ((message.role !== "assistant" && message.role !== "user") || message.synthetic === true))
			continue;
		if (message.role === "user") {
			const text = textOfContent(message.content).trim();
			if (!text) continue;
			entries.push(
				searchText
					? { id: `${base}:user`, role: "user", text: String(redact(text)), at: messageAt }
					: entry(`${base}:user`, message.synthetic === true ? "notice" : "user", text, messageAt),
			);
			continue;
		}
		if (message.role === "developer") {
			const text = textOfContent(message.content).trim();
			if (text) entries.push(entry(`${base}:developer`, "notice", text, messageAt));
			continue;
		}
		if (message.role === "assistant") {
			const blocks = Array.isArray(message.content) ? (message.content as ReadableContentBlock[]) : [];
			let blockIndex = 0;
			for (const block of blocks) {
				if (block?.type === "text" && typeof block.text === "string" && block.text.trim())
					entries.push(
						searchText
							? {
									id: `${base}:text:${blockIndex}`,
									role: "assistant",
									text: String(redact(block.text)),
									at: messageAt,
								}
							: entry(`${base}:text:${blockIndex}`, "assistant", block.text, messageAt),
					);
				else if (!searchText && block?.type === "toolCall" && typeof block.name === "string") {
					const id = (block as { id?: unknown }).id;
					const outcome = typeof id === "string" ? outcomes.get(id) : undefined;
					entries.push(
						entry(`${base}:call:${blockIndex}`, "tool", `调用 ${block.name}`, messageAt, {
							tool: {
								name: block.name,
								status: outcome ? (outcome.isError ? "failed" : "succeeded") : "running",
							},
						}),
					);
				}
				blockIndex++;
			}
			if (
				!searchText &&
				message.stopReason === "error" &&
				typeof message.errorMessage === "string" &&
				message.errorMessage.trim()
			)
				entries.push(entry(`${base}:error`, "notice", message.errorMessage, messageAt, { error: true }));
			else if (!searchText && raw.role === "assistant" && raw.stopReason === "aborted" && isUserInterruptAbort(raw))
				entries.push(entry(`${base}:stopped`, "notice", "回答已停止", messageAt));
			continue;
		}
		if (message.role === "toolResult") {
			const toolName = typeof message.toolName === "string" ? message.toolName : "tool";
			const text = textOfContent(message.content).trim();
			const details =
				toolName === CODE_RUN_TOOL ? (message.details as { calls?: CodeCall[] } | undefined) : undefined;
			const calls = details?.calls;
			const script =
				Array.isArray(calls) &&
				calls.every(call => call && typeof call.tool === "string") &&
				text.startsWith("脚本 · ");
			const [heading, ...output] = script ? text.split("\n") : [];
			const body = script ? [codeRunSteps({ calls }), ...output].filter(Boolean).join("\n") : text;
			entries.push(
				entry(`${base}:result`, "tool", body || (script ? "无额外输出" : `${toolName} 无输出`), messageAt, {
					tool: {
						name: toolName,
						status: message.isError === true ? "failed" : "succeeded",
						...(script ? { summary: heading } : {}),
					},
					...(message.isError === true ? { error: true } : {}),
				}),
			);
			continue;
		}
		// Custom agent messages carry product-specific bookkeeping; show the type only.
		const customType = typeof message.customType === "string" ? message.customType : String(message.role ?? "custom");
		entries.push(entry(`${base}:custom`, "custom", `[${customType}]`, messageAt));
	}
	if (sources) {
		for (const entry of entries) {
			if (entry.role !== "user" && entry.role !== "assistant") continue;
			const source = sources.get(Number(entry.id.split(":", 1)[0]));
			if (source !== undefined) entry.sourceId = source;
		}
	}
	return entries;
}

/** Read-only session list projection; the active session is marked for the browser. */
export function sessionSummaries(
	infos: readonly SessionInfo[],
	presetId: string,
	activeSessionId: string | undefined,
): SessionSummary[] {
	return infos.map(info => ({
		key: { presetId, sessionId: info.id },
		title: info.title?.trim() || info.firstMessage.slice(0, 120) || "未命名会话",
		updatedAt: info.modified.getTime(),
		active: info.id === activeSessionId,
		outcome: info.status,
	}));
}

export function jobSummaries(jobs: readonly Job[]): JobSummary[] {
	return jobs.map(job => {
		const startedAt = Date.parse(job.startedAt);
		return {
			id: job.id,
			command: job.command,
			status: job.status,
			startedAt: Number.isFinite(startedAt) ? startedAt : 0,
			...(typeof job.exitCode === "number" ? { exitCode: job.exitCode } : {}),
		};
	});
}
