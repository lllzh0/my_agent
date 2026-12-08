import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { RuntimeScope, SideChatWorkWire } from "@my-agent/workflow-ui-protocol";
import { atomicJson, digest, readJson, redact } from "../storage";

export interface ChatWorkInput {
	scope: RuntimeScope;
	channelId: string;
	task: string;
	original: string;
	onStarted(): void;
}

export interface ChatWorkOutcome {
	status: "completed" | "failed" | "interrupted";
	receipt?: string;
}

export interface ChatWorkDelivery {
	scope: RuntimeScope;
	channelId: string;
	receipt: string;
}

export function sameChatScope(a: RuntimeScope, b: RuntimeScope): boolean {
	return (
		a.projectId === b.projectId &&
		a.presetId === b.presetId &&
		a.sessionId === b.sessionId &&
		a.generation === b.generation
	);
}

export function chatGroupKey(scope: RuntimeScope, channelId: string): string {
	return digest(JSON.stringify([scope.projectId, scope.presetId, scope.sessionId, channelId]));
}

/** Only the first designated receipt line is eligible for the chat surface. */
export function chatReceipt(text: string): string | undefined {
	const first = text.trimStart().split(/\r?\n/, 1)[0] ?? "";
	const item = /^聊天回执[：:]\s*(.{1,320})$/u.exec(first)?.[1]?.trim();
	if (!item || /[`<>]|https?:\/\//iu.test(item)) return undefined;
	return String(redact(item))
		.replace(/\b(password|passwd|api[_ -]?key|token|secret)\s*[:=]\s*\S+/giu, "[REDACTED]")
		.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ");
}

const resultText: Record<ChatWorkOutcome["status"], string> = {
	completed: "后台已返回。详细答复可以在工作区查看。",
	failed: "后台未能完成。可以在工作区检查原因。",
	interrupted: "任务已中断，没有自动重跑。",
};

/** The work transcript remains in the main session. Only delivery status and chat receipts are persisted here. */
export class ChatWorkQueue {
	readonly #dir: string;
	readonly #scope: () => RuntimeScope;
	readonly #run: (input: ChatWorkInput) => Promise<ChatWorkOutcome>;
	readonly #format: ((input: ChatWorkDelivery) => Promise<string>) | undefined;
	readonly #active = new Set<string>();
	#tail = Promise.resolve();

	constructor(options: {
		dir: string;
		scope: () => RuntimeScope;
		run: (input: ChatWorkInput) => Promise<ChatWorkOutcome>;
		format?: (input: ChatWorkDelivery) => Promise<string>;
	}) {
		this.#dir = options.dir;
		this.#scope = options.scope;
		this.#run = options.run;
		this.#format = options.format;
	}

	#channelDir(scope: RuntimeScope, channelId: string): string {
		return path.join(this.#dir, "chat-work", chatGroupKey(scope, channelId));
	}

	async list(scope: RuntimeScope, channelId: string): Promise<SideChatWorkWire[]> {
		const dir = this.#channelDir(scope, channelId);
		const files = await fs.readdir(dir).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [];
			throw error;
		});
		const records = await Promise.all(
			files
				.filter(file => /^[0-9a-f-]{36}\.json$/u.test(file))
				.sort()
				.slice(-30)
				.map(async file => {
					const read = async () => (await readJson(path.join(dir, file))) as SideChatWorkWire | undefined;
					const record = await read();
					if (!record || record.channelId !== channelId || `${record.id}.json` !== file) return undefined;
					if ((record.status === "queued" || record.status === "running") && !this.#active.has(record.id)) {
						const latest = await read();
						if (latest && latest.status !== "queued" && latest.status !== "running") return latest;
						return { ...record, status: "interrupted" as const, replyText: resultText.interrupted };
					}
					return record;
				}),
		);
		return records.filter(record => record !== undefined).sort((a, b) => a.at - b.at);
	}

	async enqueue(scope: RuntimeScope, channelId: string, task: string, original: string): Promise<SideChatWorkWire> {
		if (!sameChatScope(scope, this.#scope())) throw new Error("聊天来源已变化，任务未派发。");
		if (this.#active.size >= 8) throw new Error("后台排队已满，请等前面的任务完成。");
		const initial: SideChatWorkWire = { id: Bun.randomUUIDv7(), status: "queued", channelId, at: Date.now() };
		const file = path.join(this.#channelDir(scope, channelId), `${initial.id}.json`);
		this.#active.add(initial.id);
		try {
			await atomicJson(file, initial);
		} catch (error) {
			this.#active.delete(initial.id);
			throw error;
		}
		this.#tail = this.#tail
			.then(async () => {
				try {
					await this.#process(scope, task, original, initial, file);
				} finally {
					this.#active.delete(initial.id);
				}
			})
			.catch(() => {});
		return initial;
	}

	async #process(scope: RuntimeScope, task: string, original: string, initial: SideChatWorkWire, file: string) {
		let outcome: ChatWorkOutcome = { status: "interrupted" };
		let startedWrite: Promise<void> | undefined;
		if (sameChatScope(scope, this.#scope())) {
			try {
				outcome = await this.#run({
					scope,
					channelId: initial.channelId,
					task,
					original,
					onStarted: () => {
						startedWrite ??= atomicJson(file, { ...initial, status: "running" }).catch(() => {});
					},
				});
			} catch {
				outcome = { status: "failed" };
			}
		}
		await startedWrite;
		let replyText = resultText[outcome.status];
		if (outcome.status === "completed" && outcome.receipt) {
			replyText = outcome.receipt;
			if (sameChatScope(scope, this.#scope()) && this.#format) {
				try {
					replyText =
						(await this.#format({ scope, channelId: initial.channelId, receipt: outcome.receipt })).trim() ||
						replyText;
				} catch {
					// Delivery remains available as the vetted receipt when the chat model is unavailable.
				}
			}
		}
		await atomicJson(file, {
			...initial,
			status: outcome.status,
			replyText: String(redact(replyText)).slice(0, 2_000),
		});
	}
}
