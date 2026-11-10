import * as path from "node:path";
import type { ExtensionFactory, ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { replaceTabs, Text } from "@oh-my-pi/pi-tui";
import type { RunState } from "../runtime/state";
import type { Approver } from "../policy/policy";
import { resourcesFromCommand } from "./resources";
import { traceFromCommand } from "./trace";
import { mcpMenu } from "./mcp-menu";
import { handleProductCommand, restoreFromCommand, showProductData, toggleProductPlan } from "./commands";
import { selectPermissions, updateProductStatus } from "./permissions";
import { registerProductGuards } from "../control/extension";
import { assertSurfaceAccepting, classifyProductInput } from "../control/input";
import type { ProductNotice } from "../control/interactions";
import { parseSkillInvocation } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { chooseApproval } from "./operation-preview";
import { InkDocument } from "./ink-document";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { ToolAccessApprover } from "../runtime/temporary-tools";
import { chooseToolAccess } from "./tool-access";
import type { AccessApprover } from "../runtime/temporary-access";
import { chooseResourceAccess, showResourceDocument } from "./resource-access";

/** Route a control-layer notice to the active surface without changing terminal output. */
function notifySurface(state: RunState, ctx: ExtensionContext, notice: ProductNotice): void {
	if (state.ui) state.ui.notify(notice);
	else ctx.ui.notify(notice.message, notice.level);
}

export function productExtension(
	state: RunState,
	approve: Approver | undefined,
	onShutdown: () => Promise<void>,
	getSession: () => AgentSession | undefined,
	isSessionSwitchAllowed: (target: string | undefined) => boolean = () => false,
	approveTool?: ToolAccessApprover,
	approveResource?: AccessApprover,
): ExtensionFactory {
	return api => {
		registerProductGuards(api, state, {
			notify: (notice, ctx) => {
				if (state.ui) state.ui.notify(notice);
				else ctx.ui.notify(notice.message, notice.level);
			},
			getSession,
			isSessionSwitchAllowed,
			onShutdown,
		});
		const show = showProductData;
		let approvalContext: ExtensionContext;
		api.on("session_start", (_event, ctx) => {
			approvalContext = ctx;
			state.access?.setApprover(
				approveResource ??
					(async request => {
						const current = approvalContext;
						if (!current.hasUI) return "deny";
						return chooseResourceAccess(
							request,
							(title, choices) =>
								current.ui.select(replaceTabs(sanitizeText(title)), choices, { signal: current.signal }),
							body =>
								showResourceDocument(
									current,
									request.kind === "tool"
										? "临时工具申请详情 · 返回后仍需批准"
										: "资源申请详情 · 返回后仍需批准",
									body,
								),
						);
					}),
			);
			if (approveTool || !state.access)
				state.toolAccess?.setApprover(
					approveTool ??
						(async request => {
							const current = approvalContext;
							if (!current.hasUI) return "deny";
							return chooseToolAccess(
								request,
								(title, choices) =>
									current.ui.select(replaceTabs(sanitizeText(title)), choices, { signal: current.signal }),
								async body => {
									await current.ui.custom<void>(
										(tui, _theme, _keys, done) =>
											new InkDocument(
												"临时工具申请详情 · 返回后仍需批准",
												body,
												() => Math.max(5, tui.terminal.rows - 2),
												() => done(),
											),
										{
											overlay: true,
											overlayOptions: {
												fullscreen: true,
												width: "100%",
												maxHeight: "100%",
												margin: 1,
												mouseTracking: false,
											},
											signal: current.signal,
										},
									);
								},
							);
						}),
				);
			state.policy.setApprover(
				approve ??
					(async request => {
						const ctx = approvalContext;
						if (!ctx.hasUI) return "deny";
						return chooseApproval(
							request,
							(title, choices) =>
								ctx.ui.select(replaceTabs(sanitizeText(title)), choices, { signal: ctx.signal }),
							async body => {
								await ctx.ui.custom<void>(
									(tui, _theme, _keys, done) =>
										new InkDocument(
											"修改预览 · 返回后仍需批准",
											body,
											() => Math.max(5, tui.terminal.rows - 2),
											() => done(),
										),
									{
										overlay: true,
										overlayOptions: {
											fullscreen: true,
											width: "100%",
											maxHeight: "100%",
											margin: 1,
											mouseTracking: false,
										},
										signal: ctx.signal,
									},
								);
							},
						);
					}),
			);
			updateProductStatus(state, ctx);
			if (ctx.hasUI) {
				ctx.ui.setTitle("My Agent · OMP");
				ctx.ui.setHeader(
					() =>
						new Text(
							"My Agent 0.2.0 · OMP\n编程与资料研究 · /help 命令 · $ 技能 · /agent 主菜单 · /plan 计划模式",
							1,
							1,
						),
				);
			}
		});
		api.on("input", async (event, ctx) => {
			approvalContext = ctx;
			try {
				assertSurfaceAccepting(state);
			} catch (error) {
				notifySurface(state, ctx, {
					message: error instanceof Error ? error.message : "模型连接不可用",
					level: "error",
				});
				return { handled: true };
			}
			if (state.handoff?.busy || state.sessions?.busy || state.sessions?.closed) {
				notifySurface(state, ctx, {
					message: state.sessions?.closed ? "会话正在关闭，无法接收新输入。" : "正在切换会话，请稍后再输入。",
					level: "info",
				});
				return { handled: true };
			}
			// Legacy `/skill:` text may appear anywhere in a prompt; the terminal keeps
			// answering it with the migration notice instead of sending it to the model.
			const legacySkill = parseSkillInvocation(event.text);
			if (legacySkill) {
				notifySurface(state, ctx, {
					message: `技能已改用 $ 调用；请输入 $${legacySkill.name}${legacySkill.args ? ` ${legacySkill.args}` : ""}。`,
					level: "info",
				});
				return { handled: true };
			}
			const decision = classifyProductInput(
				{ text: event.text, source: event.source },
				{
					agentMenu: true,
					selectedSkills: state.resources ? state.resources.skills.map(item => item.name) : [],
					availableSkills: (state.skillAccess?.list() ?? []).filter(item => !item.error).map(item => item.name),
				},
			);
			switch (decision.kind) {
				case "handled":
					if (decision.notice) notifySurface(state, ctx, decision.notice);
					return { handled: true };
				case "menu":
					await openAgentMenu(ctx);
					return { handled: true };
				case "prompt":
					if (decision.userTask) state.policy.setUserTask(decision.userTask);
					return;
				case "command":
					return handleProductCommand(decision.text, state, ctx, api, getSession);
				case "skill": {
					if (decision.userTask) state.policy.setUserTask(decision.userTask);
					if (decision.mode === "temporary") {
						const access = state.skillAccess;
						if (!access) {
							notifySurface(state, ctx, { message: "当前没有可用的技能授权入口。", level: "error" });
							return { handled: true };
						}
						try {
							await access.prepare(
								decision.skill.name,
								decision.skill.args,
								"用户手动调用已登记技能",
								ctx.signal,
							);
							await getSession()?.setSkills(access.effectiveSkills());
						} catch (error) {
							notifySurface(state, ctx, {
								message: replaceTabs(sanitizeText(error instanceof Error ? error.message : String(error))),
								level: "error",
							});
							return { handled: true };
						}
					}
					// Let the native skill dispatcher retain file loading, images and queued delivery.
					return { text: `/skill:${decision.skill.name}${decision.skill.args ? ` ${decision.skill.args}` : ""}` };
				}
			}
		});
		api.registerCommand("agent-plan", {
			description: "切换产品只读计划与执行模式",
			handler: async (_args, ctx) => {
				toggleProductPlan(state, ctx, getSession());
			},
		});
		async function openAgentMenu(ctx: ExtensionContext): Promise<void> {
			approvalContext = ctx;
			const choice = await ctx.ui.select("My Agent", [
				"实际资源与工具",
				"预设管理",
				"修改资源选择",
				"模型请求轨迹",
				"权限状态",
				"切换授权方式",
				"MCP 外部工具",
				"研究来源",
				"后台任务",
				"文件修改与恢复",
				"任务进度",
				"配置位置与迁移范围",
				"临时工具授权",
				"临时技能授权",
			]);
			if (choice === "临时技能授权") await handleProductCommand("/skills", state, ctx, api, getSession);
			else if (choice === "临时工具授权") await handleProductCommand("/tools", state, ctx, api, getSession);
			else if (choice === "实际资源与工具")
				await show(ctx, "当前生效内容", {
					light: state.light,
					resources: state.resources.entries,
					tools: api.getActiveTools(),
				});
			else if (choice === "预设管理") {
				await handleProductCommand("/preset", state, ctx, api, getSession);
			} else if (choice === "修改资源选择") {
				try {
					await resourcesFromCommand(state, ctx);
				} catch (error) {
					ctx.ui.notify(replaceTabs(String(error)), "error");
				}
			} else if (choice === "模型请求轨迹") {
				try {
					await traceFromCommand(state, ctx);
				} catch (error) {
					ctx.ui.notify(replaceTabs(String(error)), "error");
				}
			} else if (choice === "切换授权方式") {
				await selectPermissions(state, ctx, "", () => {
					ctx.signal?.throwIfAborted();
					if (
						!ctx.isIdle() ||
						ctx.hasPendingMessages() ||
						getSession()?.hasPostPromptWork ||
						getSession()?.isCompacting
					)
						throw new Error("会话仍在运行；先停止后再切换授权方式。");
				});
			} else if (choice === "MCP 外部工具") await mcpMenu(state, ctx.ui, ctx.signal);
			else if (choice === "权限状态") {
				await show(ctx, "权限", {
					mode: state.policy.mode,
					permissions: state.policy.approvalMode,
					sandbox: state.sandbox.status,
					allowedDomains: state.config.sandbox.allowedDomains,
					note: "使用 /permissions 切换授权；完整授权不使用命令沙箱。计划模式独立保持只读。",
				});
			} else if (choice === "研究来源")
				await show(
					ctx,
					"搜索发现与已读来源",
					state.research.sources.map(({ text, ...source }) => ({ ...source, excerpt: text.slice(0, 800) })),
				);
			else if (choice === "后台任务") {
				await show(ctx, "后台任务", state.jobs.list());
				const id = await ctx.ui.select("停止任务", [
					...state.jobs
						.list()
						.filter(job => job.status === "running")
						.map(job => job.id),
					"返回",
				]);
				if (id && id !== "返回") await state.jobs.stop(id);
			} else if (choice === "文件修改与恢复") {
				const changes = state.journal.list().filter(change => !change.restored);
				const id = await ctx.ui.select("直接文本修改", [...changes.map(change => change.id), "返回"]);
				if (!id || id === "返回") return;
				await restoreFromCommand(
					state,
					ctx,
					api,
					changes.filter(change => change.id === id),
					() => {
						if (
							!ctx.isIdle() ||
							ctx.hasPendingMessages() ||
							getSession()?.hasPostPromptWork ||
							getSession()?.isCompacting
						)
							throw new Error("会话仍在运行；先按 Esc 停止并等待完成。");
					},
				);
			} else if (choice === "任务进度") await show(ctx, "任务进度", state.workflow.tasks);
			else if (choice === "配置位置与迁移范围")
				await show(ctx, "产品配置", {
					config: path.join(state.home, "config.json"),
					model: state.config.model,
					search: state.config.search,
					note: "模型、域名和读取范围可编辑此文件，重启生效。MCP 使用主菜单管理；第三方代码扩展未接入。旧 Pi 会话不直接导入。",
				});
		}
		api.registerCommand("agent", {
			description: "My Agent 资源、权限、来源、后台与恢复",
			handler: async (_args, ctx) => openAgentMenu(ctx),
		});
	};
}
