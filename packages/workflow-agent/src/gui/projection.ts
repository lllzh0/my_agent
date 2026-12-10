import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isTerminalTextAssistantAnswer } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import { isUserInterruptAbort, operatorTitleText } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import type { JobSummary, SessionSummary, TranscriptEntry } from "@z9t/workflow-ui-protocol";
import type { Job } from "../processes/supervisor";
import { CODE_RUN_TOOL, codeRunSteps } from "../code-mode/control";
import type { CodeCall } from "../code-mode/runner";
import { redact } from "../storage";
import { sanitizeText } from "@oh-my-pi/pi-utils";

/** Keep one transcript entry readable without shipping unbounded tool output to the browser. */
export const MAX_ENTRY_CHARS = 8_000;

interface ReadableContentBlock {
	type?: unknown;
	text?: unknown;
	name?: unknown;
	id?: unknown;
	arguments?: { path?: unknown };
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

function displayLine(text: string, maxChars = 160): string {
	const line =
		String(redact(sanitizeText(text)))
			.split("\n")
			.find(part => part.trim())
			?.trim() ?? "";
	return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
}

type FileChange = NonNullable<NonNullable<TranscriptEntry["tool"]>["fileChange"]>;

function projectFileChange(value: unknown): FileChange | undefined {
	if (!value || typeof value !== "object") return undefined;
	const change = value as Partial<FileChange>;
	if ((change.kind !== "added" && change.kind !== "modified") || typeof change.path !== "string") return undefined;
	const path = String(redact(sanitizeText(change.path)));
	if (!path.trim()) return undefined;
	const relativePath = typeof change.relativePath === "string" ? change.relativePath : undefined;
	const safeRelative =
		relativePath && relativePath === redact(sanitizeText(relativePath)) && path === change.path
			? relativePath
			: undefined;
	const diff = typeof change.diff === "string" ? clip(String(redact(sanitizeText(change.diff)))).text : undefined;
	return {
		kind: change.kind,
		path,
		...(safeRelative ? { relativePath: safeRelative } : {}),
		...(diff ? { diff } : {}),
	};
}

function commandFailure(log: string): string {
	const lines = log.split(/\r?\n/);
	return displayLine(
		lines.find(line => /\b(?:error|exception|not ok|cannot|could not|failed to)\b|失败|错误/i.test(line)) ?? log,
	);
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

/**
 * Projects persisted agent messages into the browser-safe transcript contract.
 * Thinking blocks and provider payloads never cross. A call can show its
 * outcome when the result is present in the same projection.
 */
export function transcriptEntriesFromMessages(
	messages: readonly AgentMessage[],
	searchText = false,
	sources?: ReadonlyMap<number, string>,
): TranscriptEntry[] {
	const outcomes = new Map<string, "succeeded" | "failed">();
	for (const raw of messages) {
		const message = readable(raw);
		if (message.role !== "toolResult") continue;
		if (typeof message.toolCallId !== "string") continue;
		outcomes.set(message.toolCallId, message.isError === true ? "failed" : "succeeded");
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
					const id = block.id;
					const status = typeof id === "string" ? outcomes.get(id) : undefined;
					const path = block.arguments?.path;
					entries.push(
						entry(`${base}:call:${blockIndex}`, "tool", `调用 ${block.name}`, messageAt, {
							tool: {
								name: block.name,
								...(typeof id === "string" ? { callId: id } : {}),
								...(status ? { status } : {}),
								...(typeof path === "string" ? { path: displayLine(path, 500) } : {}),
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
			const details = message.details as
				| {
						calls?: CodeCall[];
						job?: Job;
						resolvedPath?: unknown;
						path?: unknown;
						diff?: unknown;
						fileChange?: unknown;
				  }
				| undefined;
			const calls = toolName === CODE_RUN_TOOL ? details?.calls : undefined;
			const script =
				Array.isArray(calls) &&
				calls.every(call => call && typeof call.tool === "string") &&
				text.startsWith("脚本 · ");
			const [heading, ...output] = script ? text.split("\n") : [];
			const write = toolName === "write" || toolName === "edit" || toolName === "write_report";
			const path = write ? (details?.resolvedPath ?? details?.path) : undefined;
			const fileChange = write && message.isError !== true ? projectFileChange(details?.fileChange) : undefined;
			const diff =
				toolName === "edit" && typeof details?.diff === "string" ? String(redact(details.diff)).trim() : "";
			const body = script
				? [codeRunSteps({ calls }), ...output].filter(Boolean).join("\n")
				: diff
					? `${text}\n\n文件差异\n${diff}`
					: text;
			const job = toolName === "bash" ? details?.job : undefined;
			const command =
				job && typeof job.id === "string" && typeof job.command === "string"
					? {
							id: job.id,
							command: displayLine(job.command, 240),
							status: job.status,
							...(typeof job.exitCode === "number" ? { exitCode: job.exitCode } : {}),
						}
					: undefined;
			const summary = script
				? heading
				: command?.status === "failed" && typeof job?.log === "string"
					? commandFailure(job.log)
					: message.isError === true
						? displayLine(text)
						: "";
			entries.push(
				entry(`${base}:result`, "tool", body || (script ? "无额外输出" : `${toolName} 无输出`), messageAt, {
					tool: {
						name: toolName,
						...(typeof message.toolCallId === "string" ? { callId: message.toolCallId } : {}),
						status: message.isError === true ? "failed" : "succeeded",
						...(summary ? { summary } : {}),
						...(typeof path === "string" ? { path: displayLine(path, 500) } : {}),
						...(fileChange ? { fileChange } : {}),
						...(command ? { job: command } : {}),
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
			const index = Number(entry.id.split(":", 1)[0]);
			const source = sources.get(index);
			if (source === undefined) continue;
			entry.sourceId = source;
			const message = messages[index];
			if (entry.role === "assistant" && message && isTerminalTextAssistantAnswer(message)) entry.forkable = true;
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
		title:
			info.title?.trim() ||
			(info.firstMessage === "(no messages)" ? "" : info.firstMessage.slice(0, 120)) ||
			"未命名会话",
		updatedAt: info.modified.getTime(),
		active: info.id === activeSessionId,
		outcome: info.status,
	}));
}

export function jobSummaries(jobs: readonly Job[]): JobSummary[] {
	return jobs.map(job => {
		const startedAt = Date.parse(job.startedAt);
		const failureSummary = job.status === "failed" ? commandFailure(job.log) : "";
		return {
			id: job.id,
			command: job.command,
			status: job.status,
			startedAt: Number.isFinite(startedAt) ? startedAt : 0,
			...(typeof job.exitCode === "number" ? { exitCode: job.exitCode } : {}),
			...(failureSummary ? { failureSummary } : {}),
		};
	});
}
