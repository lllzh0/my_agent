import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession, discoverAuthStorage, type CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { cfgToolsApproval } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { ProductReview } from "../review/runner";
import { ProductModels, type ModelBinding, type NativeModelHost } from "../models/controller";
import { loadConfig, explicitConnections } from "../config/config";
import { productAgentDir, productAuthDbPath } from "../config/paths";
import { Policy, contained, filterManagedSkillRoots, type Approver, type ApprovalMode } from "../policy/policy";
import { createReviewer } from "../policy/reviewer";
import { atomicJson, readJson, record } from "../storage";
import { loadResources, matchesResumeResources } from "./resources";
import { LiveResources } from "./live-resources";
import type { RunState } from "./state";
import { CODE_RUN_TOOL, CodeModeControl } from "../code-mode/control";
import { productTools } from "./tools";
import { productExtension } from "../tui/extension";
import { startDemo } from "./demo";
import { closeSessionRuntime, openSessionRuntime, sessionStateDirectory } from "./session-state";
import { ProductSessions, type ResumeUI } from "./sessions";
import { logger, prompt } from "@oh-my-pi/pi-utils";
import { ModelTraces } from "../diagnostics/model-trace";
import { ProjectMemoryStore } from "../project/memory";
import { loadProjectRules } from "../project/rules";
import { resolvePreset, samePreset } from "../presets/presets";
import { PRODUCT_TOOL_NAMES, CONTROL_TOOL_NAMES, PROJECT_MEMORY_TOOL } from "./tool-catalog";
import type { ToolAccessApprover } from "./temporary-tools";
import { TemporaryAccess, type AccessApprover } from "./temporary-access";
import { TemporarySkills } from "../skills/temporary";
import { TemporaryMcp } from "../mcp/temporary";
import runtimeSystemTemplate from "../prompts/runtime-system.md" with { type: "text" };
import { readSessionSnapshot } from "./session-snapshot";
import { PreparedTranscript } from "../presets/prepared-transcript";
import type { ProductUI } from "../control/interactions";
import { CaseService } from "../collaboration/cases";
import { collaborationModelResolver } from "../collaboration/models";
import { nativeRunner, observedUsage } from "../collaboration/runner";
import { COLLABORATION_TOOL_NAMES, collaborationTools } from "../collaboration/tools";
import collaborationPrompt from "../prompts/collaboration/enabled.md" with { type: "text" };

export interface HostOptions {
	home: string;
	cwd: string;
	demo?: boolean;
	light?: boolean;
	/** Enable the read-only team in a host with an attached workbench. */
	collaboration?: boolean;
	interactive?: boolean;
	resume?: string;
	approve?: Approver;
	approveTool?: ToolAccessApprover;
	approveResource?: AccessApprover;
	permissions?: ApprovalMode;
	preset?: string;
	plan?: boolean;
	onAllocated?: (id: string, file: string) => void;
	prepared?: boolean;
	/** Non-terminal interaction surface; absent keeps the original terminal behavior. */
	ui?: ProductUI;
}
export interface Host extends CreateAgentSessionResult {
	state: RunState;
	closed: Promise<void>;
	setResumeUI(handler: ResumeUI | undefined): void;
	activate(): Promise<void>;
	dispose(): Promise<void>;
}

export async function openHost(options: HostOptions): Promise<Host> {
	await fs.mkdir(options.home, { recursive: true, mode: 0o700 });
	const home = await fs.realpath(options.home);
	const cwd = await fs.realpath(options.cwd);
	const projectMemory = await ProjectMemoryStore.open(home, cwd);
	if (options.preset && options.light) throw new Error("--preset 与 --light 不能同时使用");
	const base = await loadConfig(home);
	const preset =
		options.preset && options.preset !== "legacy" ? await resolvePreset(home, cwd, options.preset, base) : undefined;
	const config = preset?.config ?? base;
	const light = preset?.light ?? options.light === true;
	if (config.model?.authPath)
		throw new Error("本入口暂只使用密钥环境变量，不直接导入旧 Pi 凭据文件；请移除 model.authPath。");
	const explicit = explicitConnections(config);
	const resources = await loadResources(config, cwd, light);
	const sharedAgentDir = productAgentDir(home);
	const agentDir = preset?.agentDir ?? sharedAgentDir;
	const sessionDir = preset?.sessionDir ?? path.join(home, "sessions");
	await fs.mkdir(agentDir, { recursive: true });
	await fs.mkdir(sessionDir, { recursive: true });
	const resumeFile = options.resume ? await fs.realpath(options.resume) : undefined;
	if (resumeFile && !contained(await fs.realpath(sessionDir), resumeFile))
		throw new Error("只能恢复当前产品配置目录内的会话");
	const preparedTranscript =
		options.prepared && resumeFile
			? new PreparedTranscript(resumeFile, await Bun.file(resumeFile).bytes())
			: undefined;
	const manager = resumeFile
		? await SessionManager.open(resumeFile, sessionDir, preparedTranscript?.storage, { throwIfMissing: true })
		: SessionManager.create(cwd, sessionDir);
	try {
		manager.requireExclusiveWriter();
		if (!options.resume && manager.getSessionFile())
			options.onAllocated?.(manager.getSessionId(), manager.getSessionFile()!);
		if ((await fs.realpath(manager.getCwd())) !== cwd) {
			throw new Error("恢复会话的工作区不一致");
		}
		const stateDir = sessionStateDirectory(home, manager.getSessionId());
		const previous = await readJson(path.join(stateDir, "manifest.json"));
		if (
			options.resume &&
			(!previous ||
				!samePreset(record(previous, "会话记录").preset, preset?.identity) ||
				!matchesResumeResources(record(previous, "会话记录").signature, config, light, resources) ||
				record(previous, "会话记录").cwd !== cwd)
		) {
			throw new Error("恢复配置与旧会话不一致；请使用原配置或新开会话。");
		}
		await fs.mkdir(stateDir, { recursive: true });
		const policy = new Policy(cwd, structuredClone(config.permissions));
		policy.protectedRoots = [home];
		policy.setApprover(options.approve ?? (async () => "deny"));
		policy.setApprovalMode(options.permissions ?? config.permissions.approval ?? "manual");
		for (const input of [...config.resources.instructions, ...config.resources.skills])
			if (!light) policy.settings.readRoots.push(path.resolve(cwd, input));
		policy.settings.readRoots.push(...resources.skills.map(skill => skill.baseDir));
		policy.managedSkillReadRoots.push(
			...filterManagedSkillRoots(
				home,
				resources.skills.map(skill => skill.baseDir),
			),
		);
		let activeRuntime = await openSessionRuntime(
			home,
			cwd,
			manager.getSessionId(),
			config,
			light,
			policy,
			options.collaboration,
		);
		const state: RunState = {
			home,
			cwd,
			stateDir,
			sessionId: manager.getSessionId(),
			light,
			preset: preset?.identity,
			sessionDirectory: sessionDir,
			config,
			resources,
			policy,
			projectMemory,
			// The workbench provides an interaction surface. Keep these rules out
			// of the explicit resource signature used to reopen existing sessions.
			projectRules: options.ui && !light ? await loadProjectRules(cwd) : undefined,
			sandbox: activeRuntime.sandbox,
			jobs: activeRuntime.jobs,
			mcp: activeRuntime.mcp,
			team: activeRuntime.team,
			journal: activeRuntime.journal,
			research: activeRuntime.research,
			workflow: activeRuntime.workflow,
			turn: "initial",
			codeMode: new CodeModeControl(preset?.definition.codeMode),
			snapshotWritable: false,
			ui: options.ui,
		};
		const closed = Promise.withResolvers<void>();
		state.traces = new ModelTraces(() => state);
		let models: ProductModels | undefined;
		const demo = options.demo ? startDemo() : undefined;
		let created: CreateAgentSessionResult | undefined;
		let sessions: ProductSessions | undefined;
		let nativeAuth: NativeModelHost["authStorage"] | undefined;
		try {
			state.access = new TemporaryAccess(policy);
			state.skillAccess = new TemporarySkills(state, base, state.access);
			await state.skillAccess.initialize();
			state.mcpAccess = new TemporaryMcp(state, base, state.access);
			const settings = await Settings.init({
				cwd: agentDir,
				agentDir,
				inMemory: true,
				discoverProjectSettings: false,
				overrides: {
					"tools.approvalMode": "always-ask",
					"tools.xdev": false,
					"compaction.enabled": !demo,
					"retry.enabled": !demo,
					"secrets.enabled": false,
					"autolearn.enabled": false,
					"memory.backend": "off",
					"lsp.enabled": false,
					"lsp.formatOnWrite": false,
					"lsp.diagnosticsOnEdit": false,
					"edit.mode": "replace",
					"startup.quiet": true,
					// Built-in message metrics reuse OMP timing, rendering and persisted history.
					"display.showTokenUsage": true,
					"input.bareSlashCommands": false,
					"task.completionProbe": false,
					"goal.enabled": !light,
				},
			});
			let nativeHost: NativeModelHost | undefined;
			if (!demo && !explicit) {
				nativeAuth = await discoverAuthStorage(sharedAgentDir, {
					localDbPath: productAuthDbPath(home),
					settings,
					cwd,
					authStorageOptions: { allowEnvFallback: false },
				});
				nativeHost = {
					authStorage: nativeAuth,
					registry: new ModelRegistry(nativeAuth, path.join(sharedAgentDir, "models.yml"), {
						settings,
					}),
				};
			}
			const preferenceFile = path.join(agentDir, "model-default.json");
			const configuredDefault = config.model
				? (config.model.key ?? `${config.model.provider}/${config.model.id}`)
				: null;
			const saved = demo
				? undefined
				: await readJson(preferenceFile)
						.then(value => (value === undefined ? undefined : record(value, "启动默认模型")))
						.catch(error => {
							logger.warn("Failed to read the saved default model", { error: String(error) });
							return undefined;
						});
			models = new ProductModels(state, settings, {
				native: nativeHost,
				demoPort: demo?.port,
				preference: demo
					? undefined
					: {
							key:
								saved?.configuredDefault === configuredDefault && typeof saved.model === "string"
									? saved.model
									: undefined,
							save: model => atomicJson(preferenceFile, { model, configuredDefault }),
						},
			});
			state.models = models;
			settings.setModelRole("default", `${models.activeModel().provider}/${models.activeModel().id}`);
			const bindReviewer = (binding: ModelBinding) =>
				createReviewer(binding.model, binding.apiKey, state.sessionId, policy);
			policy.setReviewer(bindReviewer(models.rootBinding()));
			const toolContext: ToolSession = {
				cwd,
				hasUI: false,
				settings,
				getSessionFile: () => manager.getSessionFile() ?? null,
				getSessionSpawns: () => null,
				enableLsp: false,
				enableMCP: false,
				getActiveModel: () => models!.activeModel(),
				hasEditTool: true,
			};
			const bindTeam = () => {
				const team = state.team;
				if (!team) return;
				team.setModelResolver(
					collaborationModelResolver(
						models!,
						() => created?.session.configuredThinkingLevel(),
						() => explicit ?? [],
					),
				);
				team.setRunner(nativeRunner(() => state, team, toolContext, settings));
				team.cases = new CaseService(team, () => state);
			};
			bindTeam();
			const tools = light ? [] : productTools(state, toolContext, true);
			if (state.team) tools.push(...collaborationTools(state));
			const expectedToolNames: readonly string[] = [
				...PRODUCT_TOOL_NAMES.filter(name => name !== "goal"),
				...CONTROL_TOOL_NAMES,
				...(state.ui ? [PROJECT_MEMORY_TOOL] : []),
				CODE_RUN_TOOL,
				...(state.team ? COLLABORATION_TOOL_NAMES : []),
			];
			if (
				!light &&
				(tools.length !== expectedToolNames.length ||
					new Set(tools.map(tool => tool.name)).size !== tools.length ||
					tools.some(tool => !expectedToolNames.includes(tool.name)))
			)
				throw new Error("产品工具注册与预设能力清单不一致，请检查工具目录。");
			// Product tools make their own per-request authorization decisions. OMP
			// admits only these wrappers; unknown tools retain always-ask behavior.
			cfgToolsApproval.override(
				settings,
				Object.fromEntries([...tools.map(tool => [tool.name, "allow"]), ...(!light ? [["goal", "allow"]] : [])]),
			);
			created = await createAgentSession({
				decorateModelStream: state.traces.decorate,
				cwd,
				agentDir,
				settings,
				model: models.activeModel(),
				authStorage: models.auth,
				modelRegistry: models.registry,
				getApiKey: models.getApiKey,
				sessionManager: manager,
				cacheWarming: false,
				systemPrompt: () =>
					prompt.render(runtimeSystemTemplate, {
						base: state.resources.systemPrompt,
						collaboration: state.team ? collaborationPrompt : undefined,
						projectRules: state.projectRules,
						skills: (state.skillAccess?.effectiveSkills() ?? []).filter(
							skill => !skill.hide && !state.resources.skills.some(base => base.name === skill.name),
						),
					}),
				// Product instructions are rendered in the prompt above. Keep native
				// context discovery closed instead of retaining a stale second copy.
				contextFiles: [],
				skills: resources.skills,
				rules: [],
				workspaceTree: { rootPath: cwd, rendered: ".\n", truncated: false, totalLines: 1, agentsMdFiles: [] },
				promptTemplates: [],
				slashCommands: [],
				preloadedCustomToolPaths: [],
				disableExtensionDiscovery: true,
				restrictToolNames: true,
				allowRestrictedCustomTools: true,
				allowRestrictedGoalTool: !light,
				toolNames: tools.map(tool => tool.name),
				// OMP 18.10.3 treats unmarked definitions as legacy CustomTool
				// callbacks, whose cancellation and update arguments have a different order.
				customTools: tools.map(tool => ({ ...tool, __isToolDefinition: true })),
				enableMCP: false,
				enableLsp: false,
				enableIrc: false,
				skipPythonPreflight: true,
				requireYieldTool: false,
				preloadedPreparedExtensions: [
					{
						path: "<my-agent>",
						resolvedPath: "<my-agent>",
						error: null,
						factory: productExtension(
							state,
							options.approve,
							async () => {
								closed.resolve();
							},
							() => created?.session,
							target => sessions?.permitsNativeSwitch(target) ?? false,
							options.approveTool,
							options.approveResource,
						),
					},
				],
			});
			const session = created.session;
			state.liveResources = new LiveResources(state, session, [
				...tools.map(tool => tool.name),
				...(!light ? ["goal"] : []),
			]);
			await state.liveResources.syncTools();
			let lastTeamInput: string | undefined;
			let budgetCall: { team: NonNullable<RunState["team"]>; group: string; id: string } | undefined;
			let budgetGateStopped = false;
			const rootRunId = state.team ? Bun.randomUUIDv7() : "";
			const bindTeamBudget = () => {
				const team = state.team;
				team?.setBudgetCallbacks(group => {
					if (state.team === team && budgetCall?.group === group && session.isStreaming)
						void session
							.abort()
							.catch(error => logger.warn("Collaboration abort failed", { error: String(error) }));
				});
			};
			bindTeamBudget();
			session.addDisposer(
				session.agent.addBeforeModelCallHook(async (_signal, context) => {
					await state.liveResources!.syncTools(context.messages);
					await state.liveResources!.syncSkills();
					const team = state.team;
					if (!team) return;
					const human = context.messages
						.filter(message => message.role === "user" || message.role === "custom")
						.findLast(message =>
							message.role === "user"
								? !message.synthetic && message.attribution !== "agent"
								: message.attribution === "user",
						);
					const fingerprint = human
						? createHash("sha256").update(JSON.stringify(human.content)).digest("hex")
						: undefined;
					const input = human ? `${human.timestamp}:${fingerprint}` : undefined;
					const goal = session.getGoalModeState();
					if (goal?.enabled) team.noteObjective(goal.goal.objective);
					else if (human && input !== lastTeamInput) {
						const parts = typeof human.content === "string" ? [] : human.content;
						const text =
							typeof human.content === "string"
								? human.content
								: parts
										.filter(part => part.type === "text")
										.map(part => part.text)
										.join("\n");
						const images = parts.filter(part => part.type === "image").length;
						const objective = images
							? `${text.slice(0, 199800)}\n[图片输入 ${images} 张，内容指纹 ${fingerprint}]`.trim()
							: text.trim().slice(0, 200000);
						if (objective) team.noteObjective(objective);
					}
					if (input && input !== lastTeamInput) team.resumeRoot();
					lastTeamInput = input;
				}),
			);
			if (state.team)
				session.addDisposer(
					session.agent.addBeforeModelCall(() => {
						budgetCall = undefined;
						budgetGateStopped = false;
						const team = state.team;
						if (!team?.groupId || !team.rootBudgetApplies) return;
						try {
							const group = team.groupId;
							const id = team.reserveCall(
								group,
								"root",
								rootRunId,
								models!.current().key,
								session.configuredThinkingLevel(),
							);
							budgetCall = { team, group, id };
						} catch (error) {
							budgetGateStopped = true;
							return { stop: true, reason: error instanceof Error ? error.message : String(error) };
						}
					}),
				);
			sessions = new ProductSessions(state, created.session, async next => {
				state.toolAccess?.clearJobs();
				const previousRuntime = activeRuntime;
				await previousRuntime.team
					?.close()
					.catch(error => logger.warn("Previous collaboration cleanup failed", { error: String(error) }));
				activeRuntime = next;
				const { diagnostics: _diagnostics, ...fields } = next;
				Object.assign(state, fields, { turn: "initial" });
				lastTeamInput = undefined;
				bindTeam();
				bindTeamBudget();
				state.skillAccess?.finishTurn();
				state.skillAccess?.syncReadRoots();
				state.mcpAccess?.rebind();
				models!.rebindReviewer();
				try {
					await closeSessionRuntime(previousRuntime);
				} catch (error) {
					logger.warn("Previous product session cleanup failed", { error: String(error) });
				}
			});
			state.sessions = sessions;
			models.attach(session, bindReviewer);
			state.review = new ProductReview(state, session);
			const snapshot = options.resume && preset ? readSessionSnapshot(previous) : undefined;
			if (snapshot) await models.select(snapshot.model.model, snapshot.model.effort);
			if (snapshot?.plan || options.plan) state.policy.mode = "plan";
			created.session.setSubmissionGuard(() => {
				if (options.prepared && state.snapshotWritable === false)
					throw new Error("预设尚未激活，不能提交模型请求。");
				sessions!.assertSubmissionAllowed();
				models!.assertSubmissionAllowed();
				state.review!.assertSubmissionAllowed();
				state.liveResources!.assertSubmissionAllowed();
			});
			if (created.session.extensionRunner) created.session.extensionRunner.inputFailurePolicy = "handled";
			const streamBuffer = created.session.rawSseDebugBuffer;
			created.session.subscribe(event => {
				if (event.type === "agent_end") state.skillAccess?.finishTurn();
				if (event.type === "message_end" && event.message.role === "assistant") {
					const call = budgetCall;
					const stoppedAtGate = budgetGateStopped;
					budgetCall = undefined;
					budgetGateStopped = false;
					if (call) {
						const usage = observedUsage(event.message);
						try {
							call.team.observeUsage(
								call.group,
								call.id,
								usage.tokens || undefined,
								usage.cost,
								usage.uncachedTokens,
							);
						} catch {
							call.team.budgetFailure(call.group);
						}
					}
					if (event.message.stopReason === "aborted" && !stoppedAtGate)
						void state.team
							?.cancel("主会话已中止")
							.catch(error => logger.warn("Collaboration cancellation failed", { error: String(error) }));
				}
				if (
					event.type === "message_start" &&
					event.message.role === "custom" &&
					event.message.customType === "goal-continuation"
				) {
					// A cold resume through OMP's human menu has no task context yet.
					// Seed it from the active goal without replacing newer human limits.
					const goal = created?.session.getGoalModeState();
					if (goal?.enabled && !state.policy.userTask.trim()) state.policy.setUserTask(goal.goal.objective);
				}
				if (event.type === "message_start" && event.message.role === "user") {
					const text =
						typeof event.message.content === "string"
							? event.message.content
							: event.message.content
									.filter(item => item.type === "text")
									.map(item => item.text)
									.join("\n");
					if (text.trim() && !event.message.synthetic) {
						state.policy.setUserTask(text);
					}
				}
				if (event.type === "tool_execution_end" && event.isError)
					activeRuntime.diagnostics.record("tool", event.result);
				if (
					event.type === "message_end" &&
					event.message.role === "assistant" &&
					["error", "aborted"].includes(event.message.stopReason)
				) {
					activeRuntime.diagnostics.record("model", event.message.errorMessage ?? "操作已取消");
					activeRuntime.diagnostics.recordModelStream(event.message, streamBuffer.snapshot());
				}
			});
			if (!(options.prepared && options.resume))
				await atomicJson(path.join(stateDir, "manifest.json"), {
					...(snapshot ? { runtime: snapshot } : {}),
					...(state.preset ? { preset: state.preset } : {}),
					signature: resources.signature,
					cwd,
					sessionId: state.sessionId,
					resources: resources.entries,
					tools: created.session.getActiveToolNames(),
				});
			if (!options.interactive)
				await initializeExtensions(created.session, {
					reportSendError: (_action, error) => {
						throw error;
					},
					reportRuntimeError: error => {
						throw new Error(error.error);
					},
				});
			// Product records exist before the first chat turn, so their owning session must too.
			await session.sessionManager.ensureOnDisk();
			state.snapshotWritable = !options.prepared;
			let disposing: Promise<void> | undefined;
			return {
				...created,
				state,
				closed: closed.promise,
				setResumeUI: handler => sessions!.setUI(handler),
				async activate() {
					await preparedTranscript?.activate(manager);
				},
				dispose() {
					disposing ??= (async () => {
						state.toolAccess?.close();
						state.skillAccess?.close();
						state.access?.close();
						await state.mcpAccess?.close();
						try {
							await state.liveResources?.close();
							await state.review?.close();
							await sessions!.close();
							await session.dispose();
						} finally {
							try {
								await closeSessionRuntime(activeRuntime);
							} finally {
								await models?.dispose();
								await state.traces?.close();
								demo?.stop(true);
								closed.resolve();
							}
						}
					})();
					return disposing;
				},
			};
		} catch (error) {
			state.toolAccess?.close();
			state.skillAccess?.close();
			state.access?.close();
			await state.mcpAccess?.close();
			try {
				await state.review?.close();
				await created?.session.dispose();
			} finally {
				try {
					await closeSessionRuntime(activeRuntime);
				} finally {
					if (models) await models.dispose();
					else nativeAuth?.close();
					await state.traces?.close();
					demo?.stop(true);
				}
			}
			throw error;
		}
	} catch (error) {
		await manager.close();
		throw error;
	}
}
