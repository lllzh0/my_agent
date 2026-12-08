import * as path from "node:path";
import { isChatSoul, type ChatSoul, type RuntimeScope, type SideChatReplyWire } from "@my-agent/workflow-ui-protocol";
import { atomicJson, readJson } from "../storage";
import { ProjectCorruptFileError, readJsonDocument } from "../project/files";
import {
	ChatWorkQueue,
	chatGroupKey,
	sameChatScope,
	type ChatWorkDelivery,
	type ChatWorkInput,
	type ChatWorkOutcome,
} from "./chat-work";

export interface SideChatPersonaInput {
	scope: RuntimeScope;
	text: string;
	history: readonly unknown[];
	signal: AbortSignal;
	soul: ChatSoul;
}

export interface SideChatPersonaReply {
	replyText: string;
	assistantMessage: unknown;
	task?: string;
}

export const SIDE_CHAT_FILE = "sidechats.json";
const SIDE_CHAT_SCHEMA_VERSION = 1;

/** The worker only needs the ephemeral-turn capability of the live session. */
export interface SideChatSession {
	runEphemeralTurn(options: {
		promptText: string;
		tools?: false;
		history?: readonly unknown[];
		conversationKey?: string;
		signal?: AbortSignal;
	}): Promise<{ replyText: string; assistantMessage: unknown }>;
}

export interface SideChatRecord {
	channelId: string;
	scope: RuntimeScope;
	prompt: string;
	replyText: string;
	at: number;
}

interface ChannelState {
	history: unknown[];
	conversationKey: string;
	turns: number;
	controller?: AbortController;
}

function scopeError(message: string): Error {
	return Object.assign(new Error(message), { code: "stale_scope" });
}

/**
 * Read-only side conversations bound to one runtime source. Every channel keeps
 * its own conversation key and detached history, so A's side chat can never
 * inherit B's context; cancellation/failure rotates the key before a retry so a
 * provider lineage is never resumed after it was aborted.
 */
export class SideChatService {
	readonly #session: SideChatSession;
	readonly #scope: () => RuntimeScope;
	readonly #dir: string;
	readonly #persona?: (input: SideChatPersonaInput) => Promise<SideChatPersonaReply>;
	readonly #work: ChatWorkQueue;
	#channels = new Map<string, ChannelState>();
	#active?: { channelKey: string; controller: AbortController; settled: Promise<void> };
	#records?: SideChatRecord[];
	#loadError?: string;

	constructor(options: {
		session: SideChatSession;
		scope: () => RuntimeScope;
		dir: string;
		persona?: (input: SideChatPersonaInput) => Promise<SideChatPersonaReply>;
		runWork?: (input: ChatWorkInput) => Promise<ChatWorkOutcome>;
		formatWork?: (input: ChatWorkDelivery) => Promise<string>;
	}) {
		this.#session = options.session;
		this.#scope = options.scope;
		this.#dir = options.dir;
		this.#persona = options.persona;
		this.#work = new ChatWorkQueue({
			dir: options.dir,
			scope: options.scope,
			run: options.runWork ?? (async () => ({ status: "interrupted" })),
			format: options.formatWork,
		});
	}

	get file(): string {
		return path.join(this.#dir, SIDE_CHAT_FILE);
	}

	get loadError(): string | undefined {
		return this.#loadError;
	}

	#channel(scope: RuntimeScope, channelId: string): ChannelState {
		// The scope is part of the key: A's side conversation can never be resumed
		// from B just because the browser reused the same channel label.
		const key = `${scope.presetId}:${scope.sessionId}:${scope.generation}:${channelId}`;
		let channel = this.#channels.get(key);
		if (!channel) {
			channel = {
				history: [],
				conversationKey: `${key}:0`,
				turns: 0,
			};
			this.#channels.set(key, channel);
		}
		return channel;
	}

	#rotate(scope: RuntimeScope, channelId: string): void {
		const key = `${scope.presetId}:${scope.sessionId}:${scope.generation}:${channelId}`;
		const channel = this.#channels.get(key);
		if (!channel) return;
		channel.turns++;
		channel.conversationKey = `${key}:${channel.turns}`;
	}

	async #loadRecords(): Promise<SideChatRecord[]> {
		if (this.#records) return this.#records;
		try {
			const read = await readJsonDocument(this.file);
			if (read.missing) this.#records = [];
			else {
				const data = read.value as { schemaVersion?: unknown; records?: unknown };
				if (data?.schemaVersion !== SIDE_CHAT_SCHEMA_VERSION || !Array.isArray(data.records))
					throw new Error("旁问记录结构无效");
				this.#records = data.records.filter(
					(record): record is SideChatRecord =>
						typeof record === "object" &&
						record !== null &&
						typeof (record as SideChatRecord).channelId === "string" &&
						typeof (record as SideChatRecord).replyText === "string",
				);
			}
		} catch (error) {
			this.#records = [];
			this.#loadError = error instanceof ProjectCorruptFileError ? error.message : "旁问记录不可读，已跳过历史记录";
		}
		return this.#records;
	}

	async list(channelId?: string, scope?: RuntimeScope): Promise<SideChatRecord[]> {
		const records = await this.#loadRecords();
		const scoped = scope ? records.filter(record => sameChatScope(record.scope, scope)) : records;
		return channelId ? scoped.filter(record => record.channelId === channelId) : [...scoped];
	}

	last(channelId: string): SideChatRecord | undefined {
		return this.#records?.findLast(record => record.channelId === channelId);
	}

	work(scope: RuntimeScope, channelId: string) {
		if (!sameChatScope(scope, this.#scope())) throw scopeError("聊天来源已变化，请重新打开聊天窗。");
		return this.#work.list(scope, channelId);
	}

	#soulFile(scope: RuntimeScope, channelId: string): string {
		return path.join(this.#dir, "chat-souls", `${chatGroupKey(scope, channelId)}.json`);
	}

	async soul(scope: RuntimeScope, channelId: string): Promise<ChatSoul> {
		if (!sameChatScope(scope, this.#scope())) throw scopeError("聊天来源已变化，请重新打开聊天窗。");
		const saved = await readJson(this.#soulFile(scope, channelId)).catch(() => undefined);
		return isChatSoul(saved) ? saved : "default";
	}

	async setSoul(scope: RuntimeScope, channelId: string, soul: ChatSoul): Promise<ChatSoul> {
		if (!sameChatScope(scope, this.#scope())) throw scopeError("聊天来源已变化，请重新打开聊天窗。");
		await atomicJson(this.#soulFile(scope, channelId), soul);
		return soul;
	}

	async submit(
		scope: RuntimeScope,
		channelId: string,
		prompt: string,
		signal?: AbortSignal,
	): Promise<SideChatReplyWire> {
		if (!sameChatScope(scope, this.#scope())) throw scopeError("旁问来源已变化；请重新打开侧聊");
		const text = prompt.trim();
		if (!text) throw Object.assign(new Error("旁问内容不能为空"), { code: "invalid" });
		const channelKey = `${scope.presetId}:${scope.sessionId}:${scope.generation}:${channelId}`;
		const channel = this.#channel(scope, channelId);
		if (this.#active) throw Object.assign(new Error("已有侧聊请求在进行中；先停止或等待完成"), { code: "invalid" });
		if (channel.controller) throw Object.assign(new Error("该侧聊已有进行中的请求"), { code: "invalid" });

		const controller = new AbortController();
		const onAbort = () => controller.abort();
		if (signal) {
			if (signal.aborted) controller.abort();
			else signal.addEventListener("abort", onAbort, { once: true });
		}
		channel.controller = controller;
		const { promise: settled, resolve } = Promise.withResolvers<void>();
		this.#active = { channelKey, controller, settled };
		try {
			const history = [...channel.history];
			const result: SideChatPersonaReply = this.#persona
				? await this.#persona({
						scope,
						text,
						history,
						soul: await this.soul(scope, channelId),
						signal: controller.signal,
					})
				: await this.#session.runEphemeralTurn({
						promptText: text,
						tools: false,
						history,
						conversationKey: channel.conversationKey,
						signal: controller.signal,
					});
			controller.signal.throwIfAborted();
			if (!sameChatScope(scope, this.#scope())) throw scopeError("聊天来源已变化，请重新打开聊天窗。");
			const work = result.task ? await this.#work.enqueue(scope, channelId, result.task, text) : undefined;
			const replyText = result.replyText || (work ? "我已把这件事交给后台。" : "");
			channel.history.push({ role: "user", content: text, timestamp: Date.now() });
			if (result.replyText) channel.history.push(result.assistantMessage);
			const record: SideChatRecord = { channelId, scope, prompt: text, replyText, at: Date.now() };
			const records = await this.#loadRecords();
			records.push(record);
			if (!this.#loadError)
				await atomicJson(this.file, { schemaVersion: SIDE_CHAT_SCHEMA_VERSION, records }).catch(() => {});
			return {
				channelId,
				conversationKey: channel.conversationKey,
				replyText,
				at: record.at,
				scope,
				...(work ? { work } : {}),
			};
		} catch (error) {
			// Never resume an aborted/failed provider lineage.
			this.#rotate(scope, channelId);
			throw error;
		} finally {
			channel.controller = undefined;
			this.#active = undefined;
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}
	}

	async stop(scope: RuntimeScope, channelId: string): Promise<void> {
		const channelKey = `${scope.presetId}:${scope.sessionId}:${scope.generation}:${channelId}`;
		if (this.#active?.channelKey === channelKey) await this.cancelActive();
	}

	async cancelActive(): Promise<void> {
		const active = this.#active;
		active?.controller.abort();
		await active?.settled;
	}
}
