import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { Agent, CompactionCancelledError } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionProviderBoundary } from "@oh-my-pi/pi-coding-agent/session/session-provider-boundary";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	ContextNotesTool,
	GrepTool,
	NewContextTool,
	ReadTool,
	type Tool,
	type ToolSession,
} from "@oh-my-pi/pi-coding-agent/tools";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

import {
	cfgCompactionAutoContinue,
	cfgCompactionExperimentalContextManagement,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";

type HookMode = "extension-veto" | "park";

describe.each([false, true])("AgentSession compaction cancellation source (experimental=%s)", experimental => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let manager: AsyncJobManager | undefined;

	beforeEach(async () => {
		manager = undefined;
		tempDir = TempDir.createSync("@pi-compaction-cancellation-");
		vi.spyOn(globalThis, "fetch").mockRejectedValue(
			new Error("Network access is forbidden in compaction cancellation tests"),
		);
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
	});

	afterEach(async () => {
		await session?.dispose();
		await manager?.dispose();
		authStorage.close();
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	async function createSession(
		mode: HookMode,
		entered?: () => void,
		gate?: Promise<void>,
		persist = false,
		asyncJobManager?: AsyncJobManager,
	): Promise<AgentSession> {
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("session_before_compact", async event => {
					if (mode === "extension-veto") return { cancel: true };
					entered?.();
					await gate;
					return {
						compaction: {
							summary: "compacted",
							shortSummary: undefined,
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					};
				});
			},
			tempDir.path(),
			new EventBus(),
			runtime,
			"compaction-cancellation-source",
		);
		const sessionManager = persist
			? SessionManager.create(tempDir.path(), tempDir.path())
			: SessionManager.inMemory(tempDir.path());
		const modelRegistry = new ModelRegistry(authStorage);
		const extensionRunner = new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic model");
		const settings = Settings.isolated({
			"compaction.keepRecentTokens": 1,
			"compaction.experimentalContextManagement": experimental,
		});
		const toolSession: ToolSession = {
			cwd: tempDir.path(),
			hasUI: false,
			settings,
			sessionManager,
			getSessionId: () => sessionManager.getSessionId(),
			getSessionFile: () => null,
			getSessionSpawns: () => null,
		};
		const tools: Tool[] = experimental
			? [
					new ReadTool(toolSession),
					new GrepTool(toolSession),
					new ContextNotesTool(toolSession),
					new NewContextTool(toolSession),
				]
			: [];
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools, messages: [] },
			convertToLlm,
		});

		sessionManager.appendMessage({ role: "user", content: "first turn", timestamp: Date.now() });
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "first answer" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 1_000,
				output: 100,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 1_100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		});
		sessionManager.appendMessage({ role: "user", content: "second turn", timestamp: Date.now() });

		return new AgentSession({
			agent,
			sessionManager,
			settings,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			builtInToolNames: tools.map(tool => tool.name),
			modelRegistry,
			extensionRunner,
			...(asyncJobManager ? { agentId: "Main", asyncJobManager } : {}),
		});
	}

	async function cancellationFrom(promise: Promise<unknown>): Promise<CompactionCancelledError> {
		try {
			await promise;
		} catch (error) {
			if (error instanceof CompactionCancelledError) return error;
			throw error;
		}
		throw new Error("Expected compaction cancellation");
	}

	it("leaves extension vetoes unmarked as user interrupts", async () => {
		session = await createSession("extension-veto");

		const error = await cancellationFrom(session.compact());
		expect(error.cause).toBeUndefined();
	});

	it("waits for manual compaction cleanup before starting a replacement prompt", async () => {
		const started = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		session = await createSession("park", started.resolve, gate.promise);

		const cancellation = cancellationFrom(session.compact());
		await started.promise;
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
		const abortAndPrompt = session
			.abort({ reason: USER_INTERRUPT_LABEL })
			.then(() => session.prompt("replacement prompt"));

		await Promise.resolve();
		expect(prompt).not.toHaveBeenCalled();
		expect(session.isCompacting).toBe(true);

		gate.resolve();
		await abortAndPrompt;
		expect(session.isCompacting).toBe(false);
		expect(prompt).toHaveBeenCalledWith("replacement prompt");

		const error = await cancellation;
		expect(error.cause).toBe(USER_INTERRUPT_LABEL);
	});

	it("blocks an ordinary prompt until manual compaction cleanup resolves", async () => {
		const started = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		session = await createSession("park", started.resolve, gate.promise);

		// The turn dispatch seam: prompt() must not reach it while compaction holds
		// the agent subscription disconnected.
		const agentPrompt = vi.spyOn(session.agent, "prompt").mockImplementation(async () => {});

		const compaction = session.compact();
		await started.promise;

		let promptSettled = false;
		const promptPromise = session.prompt("normal prompt").then(result => {
			promptSettled = true;
			return result;
		});

		await Promise.resolve();
		await Promise.resolve();
		expect(session.isCompacting).toBe(true);
		expect(agentPrompt).not.toHaveBeenCalled();
		expect(promptSettled).toBe(false);

		gate.resolve();
		await compaction;
		await promptPromise;
		expect(agentPrompt).toHaveBeenCalledTimes(1);
	});

	if (!experimental) {
		function captureRequests(): string[] {
			const model = createMockModel({ handler: () => ({ content: ["acknowledged"] }) });
			const requests: string[] = [];
			session.agent.streamFn = (activeModel, context, options) => {
				requests.push(JSON.stringify(context));
				return model.stream(activeModel, context, options);
			};
			session.agent.getApiKey = () => "test-key";
			return requests;
		}

		async function enqueueResult(): Promise<void> {
			if (!manager) throw new Error("Expected an owner-scoped job manager");
			const queued = Promise.withResolvers<{ receipt: Promise<void> }>();
			const enqueue = session.yieldQueue.enqueueWithReceipt.bind(session.yieldQueue);
			vi.spyOn(session.yieldQueue, "enqueueWithReceipt").mockImplementation((kind, entry) => {
				const receipt = enqueue(kind, entry);
				queued.resolve({ receipt });
				return receipt;
			});
			manager.register("bash", "compact-owned-result", async () => "COMPACTION_DELIVERY_MARKER", {
				id: "compact-owned-result",
				ownerId: "Main",
			});
			const { receipt } = await withTimeout(queued.promise, 2_000, "Result did not reach the yield queue");
			await receipt;
		}

		async function expectSavedDeliveries(count: number): Promise<void> {
			await session.flushToDisk();
			const file = session.sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session");
			const reopened = await SessionManager.open(file);
			try {
				expect(
					reopened
						.getBranch()
						.filter(
							entry =>
								entry.type === "custom_message" &&
								JSON.stringify(entry.content).includes("COMPACTION_DELIVERY_MARKER"),
						),
				).toHaveLength(count);
			} finally {
				await reopened.close();
			}
		}

		function deliverCustom(deliverAs?: "aside"): Promise<boolean> {
			return session.sendCustomMessage(
				{ customType: "compact-test", content: "COMPACTION_DELIVERY_MARKER", display: true },
				{ triggerTurn: true, deliverAs },
			);
		}

		function deliverIrc(): void {
			session.deliverIrcMessage({
				id: "irc-during-compact",
				from: "peer",
				to: "Main",
				body: "COMPACTION_DELIVERY_MARKER",
				ts: Date.now(),
			});
		}

		// Regression: an early turn reads old history and loses its message_end while
		// compaction has disconnected persistence. Each route must wait for reconnect.
		for (const route of ["async-result", "custom-turn", "custom-aside", "irc"] as const) {
			it(`delivers ${route} once on the saved compacted context`, async () => {
				const entered = Promise.withResolvers<void>();
				const gate = Promise.withResolvers<void>();
				manager = route === "async-result" ? new AsyncJobManager({}) : undefined;
				session = await createSession("park", entered.resolve, gate.promise, true, manager);
				const requests = captureRequests();
				const compaction = session.compact();
				await entered.promise;
				const delivery =
					route === "async-result"
						? enqueueResult()
						: route === "irc"
							? deliverIrc()
							: deliverCustom(route === "custom-aside" ? "aside" : undefined);
				let delivered = false;
				void Promise.resolve(delivery).then(() => {
					delivered = true;
				});
				try {
					// Let the real 1 ms idle-flush timer and any immediate dispatch run.
					await scheduler.wait(10);
					expect(requests).toHaveLength(0);
					if (route !== "irc") expect(delivered).toBe(false);
				} finally {
					gate.resolve();
					await compaction;
				}
				await withTimeout(Promise.resolve(delivery), 2_000, "Delivery did not resume after compaction");
				await session.waitForIdle();
				expect(requests).toHaveLength(1);
				expect(requests[0]).toContain("compacted");
				expect(requests[0]).not.toContain("first turn");
				expect(requests[0]?.match(/COMPACTION_DELIVERY_MARKER/g)).toHaveLength(1);
				await expectSavedDeliveries(1);
			});
		}

		// The cleanup barrier can finish while custom image normalization is still
		// awaiting work. Cancellation in that second window must invalidate the
		// original delivery before any queue write or autonomous turn.
		for (const transition of ["none", "abort", "new-session"] as const) {
			for (const deliverAs of [undefined, "nextTurn", "aside"] as const) {
				it(`keeps image delivery ownership after ${transition} during post-compaction normalization (${deliverAs ?? "triggerTurn"})`, async () => {
					const entered = Promise.withResolvers<void>();
					const compactGate = Promise.withResolvers<void>();
					const normalizing = Promise.withResolvers<void>();
					const normalizeGate = Promise.withResolvers<void>();
					session = await createSession("park", entered.resolve, compactGate.promise, true);
					const requests = captureRequests();
					const compaction = session.compact();
					await entered.promise;
					const normalize = SessionProviderBoundary.prototype.normalizeImagesForModel;
					vi.spyOn(SessionProviderBoundary.prototype, "normalizeImagesForModel").mockImplementationOnce(
						async function (this: SessionProviderBoundary, images) {
							normalizing.resolve();
							await normalizeGate.promise;
							return normalize.call(this, images);
						},
					);
					const delivery = session.sendCustomMessage(
						{
							customType: "compact-image-test",
							content: [
								{ type: "text", text: "COMPACTION_DELIVERY_MARKER" },
								{
									type: "image",
									mimeType: "image/png",
									data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jD3sAAAAASUVORK5CYII=",
								},
							],
							display: true,
						},
						{ triggerTurn: true, deliverAs },
					);
					try {
						compactGate.resolve();
						await compaction;
						await withTimeout(normalizing.promise, 2_000, "Custom image normalization did not start");
						if (transition === "abort") await session.abort({ reason: USER_INTERRUPT_LABEL });
						if (transition === "new-session") await session.newSession();
					} finally {
						compactGate.resolve();
						normalizeGate.resolve();
					}
					const claimed = await delivery;
					await session.waitForIdle();
					if (transition === "none") {
						expect(claimed).toBe(true);
						expect(requests).toHaveLength(1);
						expect(requests[0]).toContain("compacted");
						expect(requests[0]).not.toContain("first turn");
						expect(requests[0]?.match(/COMPACTION_DELIVERY_MARKER/g)).toHaveLength(1);
						expect(requests[0]).toContain('"type":"image"');
						await expectSavedDeliveries(1);
					} else {
						expect(requests).toHaveLength(0);
						expect(claimed).toBe(false);
						await session.prompt("successor turn");
						await session.waitForIdle();
						expect(requests).toHaveLength(1);
						expect(requests[0]).not.toContain("COMPACTION_DELIVERY_MARKER");
						await expectSavedDeliveries(0);
					}
				});
			}
		}

		for (const transition of ["abort", "new-session", "acknowledge"] as const) {
			it(`settles an owned async receipt without replay after ${transition} during manual compaction`, async () => {
				const entered = Promise.withResolvers<void>();
				const gate = Promise.withResolvers<void>();
				manager = new AsyncJobManager({});
				session = await createSession("park", entered.resolve, gate.promise, false, manager);
				const requests = captureRequests();
				const compaction = session.compact();
				const cancellation = transition === "acknowledge" ? compaction : cancellationFrom(compaction);
				await entered.promise;
				const queued = Promise.withResolvers<{ settlement: Promise<string> }>();
				const enqueue = session.yieldQueue.enqueueWithReceipt.bind(session.yieldQueue);
				vi.spyOn(session.yieldQueue, "enqueueWithReceipt").mockImplementation((kind, entry) => {
					const receipt = enqueue(kind, entry);
					queued.resolve({
						settlement: receipt.then(
							() => "delivered",
							() => "discarded",
						),
					});
					return receipt;
				});
				manager.register("bash", "compact-owned-result", async () => "COMPACTION_DELIVERY_MARKER", {
					id: "compact-owned-result",
					ownerId: "Main",
				});
				const { settlement } = await withTimeout(queued.promise, 2_000, "Result did not reach the yield queue");
				try {
					await scheduler.wait(10);
				} finally {
					if (transition === "acknowledge") {
						manager.acknowledgeDeliveries(["compact-owned-result"]);
						gate.resolve();
					} else {
						const change =
							transition === "abort" ? session.abort({ reason: USER_INTERRUPT_LABEL }) : session.newSession();
						gate.resolve();
						await change;
					}
				}
				await cancellation;
				await withTimeout(session.settleAsyncWork(), 2_000, "Cancelled delivery did not settle");
				expect(await settlement).toBe(transition === "abort" ? "delivered" : "discarded");
				expect(requests).toHaveLength(0);
				await session.prompt("successor turn");
				await session.waitForIdle();
				expect(requests).toHaveLength(1);
				if (transition === "abort") {
					expect(requests[0]?.match(/COMPACTION_DELIVERY_MARKER/g)).toHaveLength(1);
				} else {
					expect(requests[0]).not.toContain("COMPACTION_DELIVERY_MARKER");
				}
			});
		}

		for (const transition of ["abort", "new-session"] as const) {
			for (const route of ["custom-turn", "custom-aside", "irc"] as const) {
				it(`does not start a stale ${route} dispatch after ${transition} cancels manual compaction`, async () => {
					const entered = Promise.withResolvers<void>();
					const gate = Promise.withResolvers<void>();
					session = await createSession("park", entered.resolve, gate.promise, true);
					const requests = captureRequests();
					const cancellation = cancellationFrom(session.compact());
					await entered.promise;
					const delivery =
						route === "irc" ? deliverIrc() : deliverCustom(route === "custom-aside" ? "aside" : undefined);
					try {
						await scheduler.wait(10);
					} finally {
						const change =
							transition === "abort" ? session.abort({ reason: USER_INTERRUPT_LABEL }) : session.newSession();
						gate.resolve();
						await change;
					}
					await cancellation;
					await delivery;
					await session.waitForIdle();
					expect(requests).toHaveLength(0);
					await session.prompt("successor turn");
					await session.waitForIdle();
					expect(requests).toHaveLength(1);
					// An in-session IRC interrupt remains context for the next deliberate
					// prompt; all other cancelled deliveries must be dropped.
					if (route === "irc" && transition === "abort") {
						expect(requests[0]?.match(/COMPACTION_DELIVERY_MARKER/g)).toHaveLength(1);
					} else {
						expect(requests[0]).not.toContain("COMPACTION_DELIVERY_MARKER");
					}
					await expectSavedDeliveries(route === "irc" && transition === "abort" ? 1 : 0);
				});
			}
		}
	}

	it("resumes the interrupted turn when compaction rejects after the entry is appended", async () => {
		// The entry lands, then post-append bookkeeping in #commitCompactionEntry
		// throws. The compaction is committed from the transcript's point of view,
		// so the turn the abort cut must still resume; otherwise a manual /compact
		// mid-turn leaves the agent idle exactly as before the fix.
		session = await createSession("park");
		cfgCompactionAutoContinue.override(session.settings, true);
		session.agent.state.isStreaming = true;
		vi.spyOn(session, "abort").mockImplementation(async () => {
			session.agent.state.isStreaming = false;
		});
		vi.spyOn(session.agent, "replaceMessages").mockImplementationOnce(() => {
			throw new Error("post-append bookkeeping failed");
		});
		type Dispatched = { role: string; synthetic?: boolean };
		const prompted: Dispatched[][] = [];
		vi.spyOn(session.agent, "prompt").mockImplementation(async message => {
			prompted.push((Array.isArray(message) ? message : [message]) as Dispatched[]);
		});

		await expect(session.compact()).rejects.toThrow("post-append bookkeeping failed");
		expect(session.sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(1);
		await session.waitForIdle();

		expect(prompted).toHaveLength(1);
		expect(prompted[0]?.some(message => message.role === "developer" && message.synthetic === true)).toBe(true);
	});
	if (experimental) {
		for (const mutation of ["branch", "disable"] as const) {
			it(`rejects a rollover when ${mutation} changes during an awaited hook`, async () => {
				const started = Promise.withResolvers<void>();
				const gate = Promise.withResolvers<void>();
				session = await createSession("park", started.resolve, gate.promise);
				const cancellation = cancellationFrom(session.compact());
				await started.promise;
				if (mutation === "branch") {
					const first = session.sessionManager.getBranch()[0];
					if (!first) throw new Error("Expected seeded history");
					session.sessionManager.branch(first.id);
				} else {
					cfgCompactionExperimentalContextManagement.override(session.settings, false);
				}
				gate.resolve();
				await cancellation;
				expect(session.sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(0);
			});
		}

		it("retains saved notes when disabling the experiment before legacy compaction", async () => {
			session = await createSession("park");
			session.sessionManager.appendCustomEntry("experimental_context_notes", {
				version: 1,
				text: "Preserve the rollback decision.",
			});
			cfgCompactionExperimentalContextManagement.override(session.settings, false);
			const result = await session.compact();
			expect(result.summary).toBe("compacted");
			expect(JSON.stringify(session.agent.state.messages)).toContain("Preserve the rollback decision.");
		});
	}
});
