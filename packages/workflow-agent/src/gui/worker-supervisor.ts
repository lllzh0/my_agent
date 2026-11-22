import type {
	CommandResult,
	GuiCommand,
	GuiInteractionAnswer,
	GuiEvent,
	GuiSnapshot,
	RuntimeScope,
} from "@my-agent/workflow-ui-protocol";
import type { GuiWorkerHandle } from "./server";
import { GuiWorkerClient, type WorkerSpawnOptions } from "./worker-client";
import type { WorkerScopeInfo } from "./worker-protocol";

/**
 * What the supervisor needs from one worker child. `GuiWorkerClient` satisfies
 * this structurally; tests inject fakes instead of real subprocesses.
 */
export interface SupervisedWorkerClient {
	waitReady(): Promise<WorkerScopeInfo>;
	snapshot(): Promise<GuiSnapshot>;
	execute(command: GuiCommand): Promise<CommandResult>;
	answerInteraction(requestId: string, scope: RuntimeScope, answer: GuiInteractionAnswer): void;
	cancelInteraction(requestId: string): void;
	onEvent(listener: (event: GuiEvent) => void): () => void;
	onExit(listener: (code: number) => void): () => void;
	close(graceMs?: number): Promise<void>;
	readonly scope?: WorkerScopeInfo;
	readonly stderrTail?: string;
}

export interface GuiWorkerSupervisorOptions {
	/** Spawn options for every worker child this supervisor builds. */
	spawn: WorkerSpawnOptions;
	/** Builds one worker child; defaults to a real `GuiWorkerClient`. */
	create?: (options: WorkerSpawnOptions) => SupervisedWorkerClient;
	/** Consecutive unexpected-exit recovery attempts before reporting a permanent death. */
	maxRestarts?: number;
	/** Base delay of the exponential restart backoff (1×, 2×, 4× …). */
	restartBackoffMs?: number;
	/** A child ready for at least this long refills the crash budget when it dies. */
	minStableMs?: number;
}

/**
 * Owns the worker child lifecycle for the GUI service. An unexpected child
 * exit is recovered by spawning a replacement with bounded attempts and
 * exponential backoff instead of shutting the whole service down; a preset
 * switch reuses the same swap with the new preset environment, so the browser
 * keeps its WebSocket and only receives a fresh snapshot under a new event
 * epoch. `onExit` therefore reports a permanent death: recovery exhausted,
 * a replacement that never became ready, or an intentional shutdown.
 */
export class GuiWorkerSupervisor implements GuiWorkerHandle {
	readonly #create: (options: WorkerSpawnOptions) => SupervisedWorkerClient;
	#spawn: WorkerSpawnOptions;
	readonly #maxRestarts: number;
	readonly #restartBackoffMs: number;
	readonly #minStableMs: number;
	readonly #listeners = new Set<(event: GuiEvent) => void>();
	readonly #exitListeners = new Set<(code: number) => void>();
	readonly #recoveredListeners = new Set<(scope: WorkerScopeInfo) => void>();
	#client: SupervisedWorkerClient;
	#scope?: WorkerScopeInfo;
	#swapInFlight?: Promise<WorkerScopeInfo>;
	#readyAt?: number;
	#restarts = 0;
	#stopping = false;

	constructor(supervisor: GuiWorkerSupervisorOptions) {
		this.#spawn = supervisor.spawn;
		this.#create = supervisor.create ?? ((options: WorkerSpawnOptions) => GuiWorkerClient.spawn(options));
		this.#maxRestarts = supervisor.maxRestarts ?? 3;
		this.#restartBackoffMs = supervisor.restartBackoffMs ?? 1_000;
		this.#minStableMs = supervisor.minStableMs ?? 30_000;
		this.#client = this.#build(this.#spawn);
	}

	#build(options: WorkerSpawnOptions): SupervisedWorkerClient {
		const client = this.#create(options);
		const unsubscribe = client.onEvent(event => {
			if (client !== this.#client || this.#stopping) return;
			for (const listener of this.#listeners) {
				try {
					listener(event);
				} catch {
					// A bad subscriber must not break the worker bridge.
				}
			}
		});
		client.onExit(code => {
			unsubscribe();
			void this.#onChildExit(client, code);
		});
		return client;
	}

	get scope(): WorkerScopeInfo | undefined {
		return this.#scope;
	}

	get stderrTail(): string {
		return this.#client.stderrTail ?? "";
	}

	async waitReady(): Promise<WorkerScopeInfo> {
		const scope = await this.#client.waitReady();
		this.#readyAt ??= Date.now();
		this.#scope = scope;
		return scope;
	}

	async snapshot(): Promise<GuiSnapshot> {
		return this.#client.snapshot();
	}

	async execute(command: GuiCommand): Promise<CommandResult> {
		if (command.type === "presets.select") {
			const scope = await this.#swapToPreset(command);
			return { commandId: command.commandId, ok: true, data: { preset: scope.runtime.presetId } };
		}
		return this.#client.execute(command);
	}

	async #swapToPreset(command: Extract<GuiCommand, { type: "presets.select" }>): Promise<WorkerScopeInfo> {
		const current = this.#scope;
		if (current && command.presetId === current.runtime.presetId) return current;
		return this.#swap({ ...this.#spawn, preset: command.presetId, resume: undefined });
	}

	answerInteraction(requestId: string, scope: RuntimeScope, answer: GuiInteractionAnswer): void {
		this.#client.answerInteraction(requestId, scope, answer);
	}

	cancelInteraction(requestId: string): void {
		this.#client.cancelInteraction(requestId);
	}

	onEvent(listener: (event: GuiEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Fires when the worker is gone for good: recovery exhausted or never ready. */
	onExit(listener: (code: number) => void): () => void {
		this.#exitListeners.add(listener);
		return () => this.#exitListeners.delete(listener);
	}

	/** Fires after a replacement worker became ready, for epoch resets and re-snapshots. */
	onRecovered(listener: (scope: WorkerScopeInfo) => void): () => void {
		this.#recoveredListeners.add(listener);
		return () => this.#recoveredListeners.delete(listener);
	}

	async #onChildExit(client: SupervisedWorkerClient, code: number): Promise<void> {
		if (this.#stopping || client !== this.#client) return;
		// A child that stayed healthy long enough refills the crash budget; a
		// crash loop (dying before minStableMs, or never becoming ready) keeps
		// consuming it until recovery is exhausted.
		if (this.#readyAt && Date.now() - this.#readyAt >= this.#minStableMs) this.#restarts = 0;
		if (this.#restarts >= this.#maxRestarts) {
			this.#failPermanent(code);
			return;
		}
		await Bun.sleep(this.#restartBackoffMs * 2 ** this.#restarts);
		this.#restarts += 1;
		if (this.#stopping || client !== this.#client) return;
		try {
			await this.#swap(this.#spawn);
		} catch {
			this.#failPermanent(code);
		}
	}

	#failPermanent(code: number): void {
		for (const listener of this.#exitListeners) {
			try {
				listener(code);
			} catch {
				// A bad subscriber must not break the supervisor.
			}
		}
	}

	async #swap(options: WorkerSpawnOptions): Promise<WorkerScopeInfo> {
		if (this.#swapInFlight) throw Object.assign(new Error("worker 正在重启或切换预设"), { code: "swap_in_progress" });
		const swap = this.#performSwap(options);
		this.#swapInFlight = swap;
		try {
			return await swap;
		} finally {
			this.#swapInFlight = undefined;
		}
	}

	async #performSwap(options: WorkerSpawnOptions): Promise<WorkerScopeInfo> {
		const replacement = this.#build(options);
		let scope: WorkerScopeInfo;
		try {
			scope = await replacement.waitReady();
			if (this.#stopping) throw new Error("GUI 服务正在关闭");
		} catch (error) {
			await replacement.close().catch(() => {});
			throw error;
		}
		const previous = this.#client;
		this.#client = replacement;
		this.#spawn = options;
		this.#scope = scope;
		this.#readyAt = Date.now();
		void previous.close().catch(() => {});
		for (const listener of this.#recoveredListeners) {
			try {
				listener(scope);
			} catch {
				// A bad subscriber must not break the supervisor.
			}
		}
		return scope;
	}

	async close(graceMs = 5_000): Promise<void> {
		this.#stopping = true;
		await this.#client.close(graceMs);
	}
}
