import type {
	CommandResult,
	GuiCommand,
	GuiInteractionAnswer,
	GuiEvent,
	GuiSnapshot,
	RuntimeScope,
} from "@z9t/workflow-ui-protocol";
import { presetId as validatePresetId } from "../presets/presets";
import { launchPreset } from "../presets/defaults";
import { normalizePathForComparison } from "@oh-my-pi/pi-utils";
import {
	browseWorkspaces,
	recentWorkspaces,
	rememberWorkspace,
	workspaceDirectory,
	workspaceSessions,
} from "./workspaces";
import { readWorkbenchSettings, saveWorkbenchSettings } from "./workbench-settings";
import { listWorkspaceFiles, openWorkspaceFile, previewWorkspaceFile } from "./workspace-files";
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
	#sessionOperations = 0;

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
		const [snapshot, recent] = await Promise.all([this.#client.snapshot(), recentWorkspaces(this.#spawn.home)]);
		return { ...snapshot, workspace: { ...snapshot.workspace, recentWorkspaces: recent } };
	}

	async execute(command: GuiCommand): Promise<CommandResult> {
		if (
			command.type.startsWith("workspaces.") ||
			command.type.startsWith("settings.") ||
			command.type.startsWith("files.")
		) {
			if (command.target.projectId !== this.#scope?.workspace.projectId)
				return { commandId: command.commandId, ok: false, code: "stale_scope", message: "工作区已变化，请重试。" };
			try {
				const { home, cwd } = this.#spawn;
				let data: Record<string, unknown>;
				switch (command.type) {
					case "workspaces.browse":
						data = { directory: await browseWorkspaces(home, cwd, command.path) };
						break;
					case "workspaces.select":
						data = { path: await this.#swapToWorkspace(command) };
						break;
					case "workspaces.sessions":
						data = { sessions: await workspaceSessions(home, await workspaceDirectory(command.path)) };
						break;
					case "files.list":
						data = { listing: await listWorkspaceFiles(cwd, command.path) };
						break;
					case "files.preview":
						data = { preview: await previewWorkspaceFile(cwd, command.path) };
						break;
					case "files.open":
						if (this.#swapInFlight) throw new Error("正在切换工作区，请稍候。");
						await openWorkspaceFile(cwd, command.path);
						data = {};
						break;
					case "settings.read":
						data = { settings: await readWorkbenchSettings(home) };
						break;
					case "settings.save":
						if (this.#swapInFlight) throw new Error("正在切换工作区，请稍候。");
						this.#sessionOperations++;
						try {
							data = { settings: await saveWorkbenchSettings(home, command.revision, command.values) };
						} finally {
							this.#sessionOperations--;
						}
						break;
					default:
						throw new Error("不支持的工作台操作");
				}
				return { commandId: command.commandId, ok: true, data };
			} catch (error) {
				const code = (error as { code?: unknown } | null)?.code;
				return {
					commandId: command.commandId,
					ok: false,
					code: typeof code === "string" ? code : "invalid",
					message: error instanceof Error ? error.message : String(error),
				};
			}
		}
		if (command.type === "presets.select") {
			const scope = await this.#swapToPreset(command);
			return { commandId: command.commandId, ok: true, data: { preset: scope.runtime.presetId } };
		}
		if (
			command.type !== "chat.submit" &&
			command.type !== "sessions.activate" &&
			command.type !== "sessions.new" &&
			command.type !== "sessions.fork" &&
			command.type !== "sessions.organize" &&
			command.type !== "model.select" &&
			command.type !== "sidechat.submit"
		)
			return this.#client.execute(command);
		if (this.#swapInFlight) throw new Error("正在切换预设，请稍后再操作");
		this.#sessionOperations++;
		try {
			return await this.#client.execute(command);
		} finally {
			this.#sessionOperations--;
		}
	}

	async #swapToWorkspace(command: Extract<GuiCommand, { type: "workspaces.select" }>): Promise<string> {
		const previous = this.#spawn;
		const cwd = await workspaceDirectory(command.path);
		if (normalizePathForComparison(cwd) === normalizePathForComparison(previous.cwd) && !command.session) return cwd;
		const light = previous.light === true && (!command.session || command.session.presetId === "legacy");
		const preset = await launchPreset(previous.home, cwd, {
			preset: light ? undefined : command.session?.presetId,
			light,
		});
		if (previous !== this.#spawn || command.target.projectId !== this.#scope?.workspace.projectId)
			throw new Error("工作区已变化，请重试。");
		await this.#swap(
			{
				...previous,
				cwd,
				preset,
				resume: undefined,
				resumeSessionId: command.session?.sessionId,
				light,
				permissions: previous.permissions === "full" ? undefined : previous.permissions,
			},
			() => this.#assertIdleForSwitch("工作区"),
		);
		return cwd;
	}

	async #assertIdleForSwitch(destination: string): Promise<void> {
		if (this.#sessionOperations) throw new Error(`当前会话仍在运行，请稍后切换${destination}`);
		const { runtime, pending } = await this.#client.snapshot();
		if (
			pending.length ||
			(runtime &&
				(runtime.status !== "idle" ||
					runtime.chatWorkRunning ||
					runtime.queuedMessages?.length ||
					runtime.goal?.status === "active" ||
					runtime.jobs.some(job => job.status === "running")))
		)
			throw new Error(`当前会话仍在运行或等待处理，请结束后再切换${destination}`);
	}

	async #swapToPreset(command: Extract<GuiCommand, { type: "presets.select" }>): Promise<WorkerScopeInfo> {
		const current = this.#scope;
		if (!current || command.target.projectId !== current.workspace.projectId)
			throw new Error("工作区已变化，请重新读取快照");
		if (command.presetId === current.runtime.presetId) {
			if (!command.sessionId || command.sessionId === current.runtime.sessionId) return current;
			throw new Error("预设已切换，请重新打开该会话");
		}
		const preset = validatePresetId(command.presetId);
		return this.#swap(
			{
				...this.#spawn,
				preset,
				light: false,
				resume: undefined,
				resumeSessionId: command.sessionId,
			},
			() => this.#assertIdleForSwitch("预设"),
		);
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
		await this.#swapInFlight?.catch(() => {});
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

	async #swap(options: WorkerSpawnOptions, beforeSwap?: () => Promise<void>): Promise<WorkerScopeInfo> {
		if (this.#swapInFlight) throw Object.assign(new Error("worker 正在重启或切换预设"), { code: "swap_in_progress" });
		const swap = beforeSwap ? beforeSwap().then(() => this.#performSwap(options)) : this.#performSwap(options);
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
			if (options.resumeSessionId && scope.runtime.sessionId !== options.resumeSessionId)
				throw new Error("未能打开指定会话，已保留原工作区和会话。");
			if (options.cwd !== this.#spawn.cwd && !this.#stopping)
				await rememberWorkspace(options.home, options.cwd).catch(() => {});
			if (this.#stopping) throw new Error("GUI 服务正在关闭");
		} catch (error) {
			await replacement.close().catch(() => {});
			throw error;
		}
		const previous = this.#client;
		this.#client = replacement;
		this.#spawn = { ...options, resumeSessionId: undefined };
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
