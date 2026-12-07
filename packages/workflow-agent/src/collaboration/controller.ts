import { prompt, logger, untilAborted } from "@oh-my-pi/pi-utils";
import { Semaphore } from "@oh-my-pi/pi-coding-agent/task/parallel";
import { teamSettings, roles } from "./roles";
import { TeamStore } from "./store";
import type { AgentRunner, Member, Role, TeamSettings, SpawnSpec, TeamModelSelection } from "./types";
import type { AgentResult, TeamUsage } from "./types";
import type { BudgetActor, GroupLedger } from "./types";
import type { ModelBinding } from "../models/controller";
import type { CollaborationModelResolver } from "./models";
import { validateTeamModelChoice } from "./roles";
import type { CaseService } from "./cases";
import type { TeamWaitOptions, TeamWaitResult, MemberStopResult } from "./types";
import { resultVersion, terminalMember, waitCursor, waitSelection } from "./wait";
import {
	assignmentContract,
	memberReport,
	incompleteReport,
	memberPreview,
	pendingDelivery,
	workReportSchema,
} from "./reports";
import type { MemberPreview } from "./types";
import turnPrompt from "../prompts/collaboration/turn.md" with { type: "text" };

export function boundedText(text: string, label: string, limit = 8000): string {
	if (!text.trim() || text.length > limit) throw new Error(`${label}不能为空，且不能超过 ${limit} 字符`);
	return text;
}
function budgetTokens(group: GroupLedger, calls = Object.values(group.calls)): number {
	return calls.reduce(
		(total, call) =>
			total + ((group.limits.countCachedTokens === false ? call.uncachedTokens : undefined) ?? call.tokens ?? 0),
		0,
	);
}

export class Collaboration {
	readonly home: string;
	readonly settings: TeamSettings;
	readonly store: TeamStore;
	#runner?: AgentRunner;
	#models?: CollaborationModelResolver;
	#active = new Map<string, AbortController>();
	#runs = new Map<string, Promise<void>>();
	#slots: Semaphore;
	#queueAbort = new AbortController();
	#tickets = new Map<string, AbortController>();
	#memberStops = new Map<string, Promise<void>>();
	#operations = new Set<Promise<unknown>>();
	cases?: CaseService;
	#closing = false;
	#stopping?: Promise<void>;
	#closingPromise?: Promise<void>;
	#enabled: boolean;
	#onChange?: () => void;
	#listeners = new Set<() => void>();
	#deadline?: Timer;
	#rootAbort?: (groupId: string) => void;
	#budgetNotice?: (groupId: string, reason: string) => void;
	#failedGroups = new Set<string>();
	constructor(home: string, store: TeamStore, settings: TeamSettings) {
		this.home = home;
		this.store = store;
		this.settings = settings;
		this.#slots = new Semaphore(settings.maxParallel);
		this.#enabled = settings.enabled;
	}
	static async open(home: string, settings?: Partial<TeamSettings>): Promise<Collaboration> {
		const result = new Collaboration(home, await TeamStore.open(home), teamSettings(settings));
		for (let offset = 0; ; offset += 100) {
			const members = result.store.members(undefined, offset);
			for (const member of members)
				if (["queued", "running", "waiting"].includes(member.status))
					result.store.putMember({
						...member,
						status: "interrupted",
						partial: true,
						phase: undefined,
						error: "上次进程已结束；未自动重放。",
					});
				else if (member.status === "cancelled" && member.phase)
					result.store.putMember({
						...member,
						status: "interrupted",
						phase: undefined,
						partial: true,
						error: "上次进程已结束；清理结果未确认，未自动重放。",
					});
			if (members.length < 100) break;
		}
		for (const dispute of result.store.unresolved())
			if (dispute.status === "deciding")
				result.store.putDispute({ ...dispute, status: "open", error: "上次裁决中断；未自动重放。" });
		const group = result.store.group(result.groupId);
		if (group && (["ready", "running"].includes(group.status) || group.startedAt !== undefined))
			result.stopGroup(group.id, "interrupted", "上次进程已结束；未自动执行旧任务。");
		return result;
	}
	setBudgetCallbacks(abort?: (groupId: string) => void, notice?: (groupId: string, reason: string) => void): void {
		this.#rootAbort = abort;
		this.#budgetNotice = notice;
	}
	#ensureGroup(): GroupLedger {
		if (!this.groupId) throw new Error("尚无用户目标，请先发送任务。");
		let group = this.store.group(this.groupId);
		if (!group) {
			group = {
				id: this.groupId,
				objective: this.objective,
				limits: this.settings.groupBudget!,
				status: "ready",
				elapsedMs: 0,
				calls: {},
			};
			this.store.putGroup(group);
		}
		return group;
	}
	get rootBudgetApplies(): boolean {
		const group = this.store.group(this.groupId);
		return this.enabled || this.#failedGroups.has(this.groupId) || !!(group && Object.keys(group.calls).length);
	}
	resumeRoot(): void {
		if (!this.groupId) return;
		this.#ensureGroup();
		this.store.updateGroup(this.groupId, group => {
			if (["stopped", "interrupted"].includes(group.status)) {
				group.status = "ready";
				group.reason = undefined;
			}
		});
	}
	stopGroup(id: string, status: "stopped" | "interrupted" | "exhausted", reason: string): void {
		if (!this.store.group(id)) return;
		this.store.updateGroup(id, group => {
			if (group.startedAt !== undefined) group.elapsedMs += Math.max(0, Date.now() - group.startedAt);
			group.startedAt = undefined;
			if (group.status !== "exhausted") {
				group.status = status;
				group.reason = reason;
			} else if (status === "exhausted") group.reason = reason;
		});
		if (id === this.groupId) {
			clearTimeout(this.#deadline);
			this.#deadline = undefined;
		}
	}
	#exhaust(id: string, reason: string, abortActive: boolean): void {
		const wasExhausted = this.store.group(id)?.status === "exhausted";
		if (abortActive) this.stopGroup(id, "exhausted", reason);
		else
			this.store.updateGroup(id, group => {
				group.status = "exhausted";
				group.reason = reason;
			});
		for (const member of this.store.members(id))
			if (["queued", "waiting", ...(abortActive ? ["running"] : [])].includes(member.status))
				this.store.putMember({ ...member, status: "cancelled", partial: true, error: reason });
		if (abortActive && id === this.groupId) {
			for (const abort of this.#active.values()) abort.abort(new Error(reason));
			this.#rootAbort?.(id);
		}
		if (!wasExhausted) this.#budgetNotice?.(id, reason);
		this.#changed();
	}
	#armDeadline(group: GroupLedger): void {
		if (group.id !== this.groupId || this.#deadline || group.startedAt === undefined) return;
		const remaining = group.limits.maxRuntimeMs - group.elapsedMs - (Date.now() - group.startedAt);
		this.#deadline = setTimeout(
			() => {
				this.#deadline = undefined;
				this.#exhaust(group.id, "工作组运行时间预算已用完", true);
			},
			Math.max(0, remaining),
		);
		this.#deadline.unref();
	}
	reserveCall(groupId: string, actor: BudgetActor, runId: string, model?: string, effort?: string): string {
		if (this.#closing || this.#stopping) throw new Error("协作正在停止");
		if (this.#failedGroups.has(groupId)) throw new Error("工作组记账失败，已锁住新增调用");
		if (groupId !== this.groupId) throw new Error("旧工作组不能新增调用");
		this.#ensureGroup();
		const result = this.store.updateGroup(groupId, group => {
			if (["exhausted", "stopped", "interrupted"].includes(group.status))
				return { reason: group.reason ?? "工作组已停止", denied: true };
			const calls = Object.values(group.calls);
			const elapsed = group.elapsedMs + (group.startedAt === undefined ? 0 : Date.now() - group.startedAt);
			const reason =
				calls.length >= group.limits.maxCalls
					? "工作组逻辑调用预算已用完"
					: budgetTokens(group, calls) >= group.limits.maxTokens
						? "工作组已观察 token 预算已用完"
						: elapsed >= group.limits.maxRuntimeMs
							? "工作组运行时间预算已用完"
							: undefined;
			if (reason) return { reason };
			const id = Bun.randomUUIDv7();
			group.calls[id] = { actor, runId, model, effort };
			group.startedAt ??= Date.now();
			group.status = "running";
			return { id };
		});
		if (result.reason) {
			if (!result.denied) this.#exhaust(groupId, result.reason, !result.reason.includes("逻辑调用"));
			throw new Error(result.reason);
		}
		this.#armDeadline(this.store.group(groupId)!);
		return result.id!;
	}
	observeUsage(
		groupId: string,
		callId: string,
		tokens: number | undefined,
		cost: number,
		uncachedTokens?: number,
	): void {
		const reached = this.store.updateGroup(groupId, group => {
			const call = group.calls[callId];
			if (!call) throw new Error("调用未在工作组中预留");
			if (call.usageObserved || call.tokens !== undefined || call.cost !== undefined) return false;
			call.usageObserved = true;
			if (typeof tokens === "number" && Number.isFinite(tokens) && tokens >= 0) {
				call.tokens = tokens;
				if (
					typeof uncachedTokens === "number" &&
					Number.isFinite(uncachedTokens) &&
					uncachedTokens >= 0 &&
					uncachedTokens <= tokens
				)
					call.uncachedTokens = uncachedTokens;
			}
			if (Number.isFinite(cost) && cost >= 0) call.cost = cost;
			return budgetTokens(group) >= group.limits.maxTokens;
		});
		if (reached) this.#exhaust(groupId, "工作组已观察 token 预算已用完；在途响应可能超过阈值", true);
	}
	budgetFailure(groupId: string): void {
		this.#failedGroups.add(groupId);
		try {
			this.#exhaust(groupId, "工作组用量记录失败；已停止新增调用", true);
		} catch (error) {
			logger.error("Group usage persistence failed", { error: String(error) });
		}
		if (groupId === this.groupId) {
			for (const abort of this.#active.values()) abort.abort();
			this.#rootAbort?.(groupId);
		}
	}
	groupUsage(id = this.groupId) {
		const group = this.store.group(id);
		if (!group) return undefined;
		const root: TeamUsage = { requests: 0, tokens: 0, cost: 0 },
			members = { ...root },
			decisions = { ...root },
			total = { ...root };
		let incompleteCalls = 0;
		const tokens = { cached: 0, uncached: 0, incompleteCalls: 0, countedAgainstLimit: budgetTokens(group) };
		for (const call of Object.values(group.calls)) {
			const target = call.actor === "root" ? root : call.actor === "member" ? members : decisions;
			for (const usage of [target, total]) {
				usage.requests++;
				usage.tokens += call.tokens ?? 0;
				usage.cost += call.cost ?? 0;
			}
			if (call.tokens === undefined) incompleteCalls++;
			if (call.tokens === undefined || call.uncachedTokens === undefined) tokens.incompleteCalls++;
			else {
				tokens.uncached += call.uncachedTokens;
				tokens.cached += call.tokens - call.uncachedTokens;
			}
		}
		return {
			id,
			objective: group.objective,
			status: group.status,
			reason: group.reason,
			limits: group.limits,
			elapsedMs: group.elapsedMs + (group.startedAt === undefined ? 0 : Date.now() - group.startedAt),
			root,
			members,
			decisions,
			total,
			incompleteCalls,
			tokens,
			note: "requests 为已准入逻辑调用，含发出前失败；不是 HTTP 次数。total.tokens 为服务返回的已观察总量，在途可能超阈值。tokens 列出能拆分的缓存及未缓存用量；无法拆分时按已观察总量计上限。cost 独立累计已观察费用，未知模型价格可能以 0 占位，不能视为免费；incompleteCalls 没拿到完整 token 用量，即使已报告费用也仍保留，不能视为 0 消费。原生接口无法区分缺失用量和真实全零，均保守标为 incomplete；这类响应无法计入 token 阈值，仍受调用次数和时间限制。费用可能来自服务报告或本地估算。时间从首次准入起计墙钟时间，停止/正常关闭时停表；异常退出按重开时的墙钟差保守计入。手动 compact、BTW、权限审核和独立 review 单列。/team off 后的新目标不启用根预算；已有调用的同一组保留预算。",
		};
	}
	setRunner(runner: AgentRunner): void {
		this.#runner = runner;
	}
	setModelResolver(resolver: CollaborationModelResolver): void {
		for (const choice of Object.values(this.settings.models ?? {})) resolver.resolve(choice);
		this.#models = resolver;
	}
	bindModel(selection?: TeamModelSelection): ModelBinding {
		if (!this.#models || !selection) throw new Error("协作模型连接尚未初始化");
		return this.#models.bind(selection);
	}
	#memberModel(member: Member): Member {
		if (!this.#models) return member;
		if (member.modelSelection) {
			this.#models.bind(member.modelSelection).dispose();
			return member;
		}
		const updated = { ...member, modelSelection: this.#models.resolve(undefined, undefined, true) };
		this.store.putMember(updated);
		return updated;
	}
	setOnChange(callback: (() => void) | undefined): void {
		this.#onChange = callback;
	}
	get enabled(): boolean {
		return this.#enabled && !this.#closing && !this.#stopping;
	}
	get busy(): boolean {
		return this.#runs.size > 0 || this.#active.size > 0 || this.#memberStops.size > 0;
	}
	get groupId(): string {
		return this.store.meta("group") ?? "";
	}
	get objective(): string {
		return this.store.meta("objective") ?? "";
	}
	#changed(): void {
		for (const listener of this.#listeners) listener();
		this.#onChange?.();
	}
	noteObjective(text: string): void {
		if (this.#closing || text === this.objective) return;
		boundedText(text, "用户目标", 200000);
		this.#cancel("用户目标已更新，旧协作已停止");
		this.store.setMeta("group", Bun.randomUUIDv7());
		this.store.setMeta("objective", text);
		this.#ensureGroup();
		this.#changed();
	}
	assertEnabled(): void {
		if (!this.enabled) throw new Error("当前团队正在关闭或停止，无法分派成员。");
		if (!this.#runner) throw new Error("协作执行器尚未初始化");
		if (this.store.group(this.groupId)?.status === "exhausted") throw new Error("工作组预算已用完；不能新增探索");
	}
	actor(id: string): Member {
		const member = this.store.member(id);
		if (member.groupId !== this.groupId) throw new Error("不能访问其他工作组");
		return member;
	}
	assertPeer(actor: string, target: string): Member {
		const member = this.actor(target);
		if (actor !== "root" && this.actor(actor).groupId !== member.groupId) throw new Error("不能跨工作组通信");
		return member;
	}
	spawn(actor: string, spec: SpawnSpec, rootTurn: string): Member {
		this.assertEnabled();
		if (!this.objective) throw new Error("尚无用户目标，请先发送任务。");
		if (!roles.includes(spec.role as Role))
			throw new Error("角色只能为 coordinator、explorer、researcher 或 reviewer；决策者由案件程序创建。");
		const parent = actor === "root" ? undefined : this.actor(actor);
		if (parent && ["cancelled", "interrupted"].includes(parent.status))
			throw new Error("已取消或中断的协调者不能再分派任务");
		if (parent && parent.role !== "coordinator") throw new Error("只有根会话和协调者可以分派任务");
		const depth = parent ? parent.depth + 1 : 1;
		if (depth > this.settings.maxDepth) throw new Error("已达到协作层级上限");
		if (this.store.members(this.groupId, 0, this.settings.maxMembers + 1).length >= this.settings.maxMembers)
			throw new Error("本次用户目标已达到成员预算");
		const choice = { model: spec.model, effort: spec.effort };
		validateTeamModelChoice(choice, "实例模型选择");
		if (!this.#models && (spec.model !== undefined || spec.effort !== undefined))
			throw new Error("协作模型连接尚未初始化");
		const modelSelection = this.#models?.resolve(this.settings.models?.[spec.role as Role], choice);
		const contract = assignmentContract(spec.contract);
		const member: Member = {
			id: Bun.randomUUIDv7(),
			groupId: this.groupId,
			parentId: actor,
			role: spec.role as Role,
			name: boundedText(spec.name, "实例名称", 80),
			task: boundedText(spec.task, "任务"),
			contract,
			objective: this.objective,
			rootTurn: parent?.rootTurn ?? rootTurn,
			depth,
			status: "queued",
			createdAt: new Date().toISOString(),
			turns: 0,
			requests: 0,
			tokens: 0,
			cost: 0,
			cursor: 0,
			output: "",
			modelSelection,
		};
		this.store.putMember(member);
		this.#schedule();
		return member;
	}
	send(actor: string, to: string, text: string): void {
		this.assertEnabled();
		if (actor !== "root" && ["cancelled", "interrupted"].includes(this.actor(actor).status))
			throw new Error("已取消或中断的成员不能再发送消息");
		if (to === "root" && actor !== "root") {
			const member = this.actor(actor);
			this.store.message(actor, to, boundedText(text, "消息"));
			if (member.parentId === to) this.store.putMember({ ...member, checkpoint: text.slice(0, 4000) });
			return;
		}
		let member = this.assertPeer(actor, to);
		boundedText(text, "消息");
		if (["cancelled", "interrupted"].includes(member.status))
			throw new Error("已取消或中断的实例不会被消息自动重启；请重新分派任务。");
		if (actor === "root" && member.status === "completed") this.resumeRoot();
		if (member.turns >= this.settings.maxTurns) throw new Error("实例已达到轮次预算");
		member = this.#memberModel(member);
		this.store.message(actor, to, text);
		if (actor !== "root") {
			const sender = this.actor(actor);
			if (sender.parentId === to) this.store.putMember({ ...sender, checkpoint: text.slice(0, 4000) });
		}
		if (!["queued", "running"].includes(member.status))
			this.store.putMember({ ...pendingDelivery(member), status: "queued" });
		this.#schedule();
	}
	read(actor: string, id?: string, offset = 0, cursor = 0): unknown {
		if (actor !== "root") this.actor(actor);
		if (id) return this.assertPeer(actor, id);
		const members = this.store.members(this.groupId, Math.max(0, offset), 51);
		const inbox = this.store.inbox(actor, cursor, this.groupId);
		return {
			enabled: this.enabled,
			busy: this.busy,
			budget: this.groupUsage(),
			groupId: this.groupId,
			members: members.slice(0, 50).map(member => memberPreview(member)),
			inbox,
			nextCursor: inbox.at(-1)?.seq ?? cursor,
			cases: this.store
				.disputes(0, 100, this.groupId)
				.map(({ id, question, status, decision, error }) => ({ id, question, status, decision, error })),
			unresolved:
				actor === "root"
					? this.store.unresolved().map(({ id, question, status, groupId }) => ({ id, question, status, groupId }))
					: undefined,
			nextOffset: members.length > 50 ? offset + 50 : null,
		};
	}
	usage() {
		const members: TeamUsage = { requests: 0, tokens: 0, cost: 0 };
		for (let offset = 0; ; offset += 100) {
			const page = this.store.members(undefined, offset);
			for (const member of page) {
				members.requests += member.requests;
				members.tokens += member.tokens;
				members.cost += member.cost;
			}
			if (page.length < 100) break;
		}
		return {
			members,
			group: this.groupUsage(),
			previousGroups: this.store
				.groups()
				.filter(group => group.id !== this.groupId)
				.map(group => this.groupUsage(group.id)),
			decisions: JSON.parse(this.store.meta("decision_usage") ?? '{"requests":0,"tokens":0,"cost":0}') as TeamUsage,
		};
	}
	timeline(actor: string, id?: string, eventCursor?: number) {
		if (actor !== "root") this.actor(actor);
		if (id) this.assertPeer(actor, id);
		if (eventCursor !== undefined && (!Number.isSafeInteger(eventCursor) || eventCursor < 0))
			throw new Error("事件游标必须是非负整数");
		const members = id ? [this.actor(id)] : this.store.members(this.groupId);
		const now = Date.now();
		return {
			groupId: this.groupId,
			members: members.map(
				({ id, parentId, name, role, status, phase, turns, currentTool, elapsedMs, createdAt }) => {
					const history = this.store.memberEvents(this.groupId, id).events;
					const start = history.find(
						event => event.turns === turns && event.status === "running" && event.phase === "starting",
					);
					const phaseStart = phase
						? history.find(event => event.turns === turns && event.phase === phase)
						: undefined;
					const runMs = phase && start ? Math.max(0, now - start.at) : undefined;
					const last = history.at(-1);
					return {
						id,
						parentId,
						name,
						role,
						status,
						phase,
						turns,
						currentTool,
						createdAt,
						elapsedMs:
							elapsedMs === undefined && runMs === undefined ? undefined : (elapsedMs ?? 0) + (runMs ?? 0),
						runMs,
						phaseMs: phaseStart ? Math.max(0, now - phaseStart.at) : undefined,
						stateMs: last && ["queued", "waiting"].includes(status) ? Math.max(0, now - last.at) : undefined,
						stopping: this.#memberStops.has(id) || (status === "cancelled" && this.#runs.has(id)),
					};
				},
			),
			...this.store.memberEvents(this.groupId, id, eventCursor),
		};
	}
	#schedule(): void {
		if (this.#closing || this.#stopping || this.#operations.size) return;
		if (!["ready", "running"].includes(this.store.group(this.groupId)?.status ?? "")) return;
		for (const member of this.store.members(this.groupId)) {
			if (member.status !== "queued" || this.#runs.has(member.id)) continue;
			const ticket = new AbortController();
			this.#tickets.set(member.id, ticket);
			const signal = AbortSignal.any([this.#queueAbort.signal, ticket.signal]);
			const run = this.#admit(member, signal)
				.catch(error => {
					if (!signal.aborted) logger.error("Product collaboration failed", { error: String(error) });
				})
				.finally(() => {
					this.#tickets.delete(member.id);
					this.#runs.delete(member.id);
					this.#schedule();
					this.#changed();
				});
			this.#runs.set(member.id, run);
		}
	}
	async #admit(member: Member, signal: AbortSignal): Promise<void> {
		await this.#slots.acquire(signal);
		try {
			// A slot includes native runner cleanup. Recheck ownership after waiting:
			// stop, objective changes and case operations may have invalidated admission.
			if (signal.aborted || this.#closing || this.#stopping || this.#operations.size) return;
			if (member.groupId !== this.groupId) return;
			if (!["ready", "running"].includes(this.store.group(member.groupId)?.status ?? "")) return;
			await this.#run(member.id);
		} finally {
			this.#slots.release();
		}
	}
	async #run(id: string): Promise<void> {
		let member = this.store.member(id);
		if (member.status !== "queued") return;
		if (member.turns >= this.settings.maxTurns || member.requests >= this.settings.maxRequests) {
			this.store.putMember({ ...member, status: "failed", partial: true, error: "协作预算已用完" });
			this.#notifyParent(id);
			return;
		}
		try {
			member = this.#memberModel(member);
		} catch (error) {
			this.store.putMember({ ...member, status: "failed", partial: true, error: String(error) });
			this.#notifyParent(id);
			return;
		}
		const abort = new AbortController();
		this.#active.set(id, abort);
		const messages = this.store.inbox(id, member.cursor);
		member = {
			...member,
			status: "running",
			phase: "starting",
			turns: member.turns + 1,
			cursor: messages.at(-1)?.seq ?? member.cursor,
			error: undefined,
			output: "",
			outputChars: 0,
			outputTruncated: false,
			report: undefined,
			partial: undefined,
		};
		this.store.putMember(member);
		this.#changed();
		const startedAt = Date.now();
		try {
			const result = await this.#runner!({
				id,
				groupId: member.groupId,
				role: member.role,
				name: member.name,
				member,
				modelSelection: member.modelSelection,
				task: prompt.render(turnPrompt, {
					objective: member.objective,
					task: member.task,
					contract: member.contract ? JSON.stringify(member.contract) : undefined,
					reportSchema: member.contract ? JSON.stringify(workReportSchema) : undefined,
					messages: JSON.stringify(messages),
				}),
				signal: AbortSignal.any([abort.signal, AbortSignal.timeout(this.settings.maxRuntimeMs)]),
				maxRequests: this.settings.maxRequests - member.requests,
				onPhase: phase => {
					const current = this.store.member(id);
					if (current.phase === phase) return;
					this.store.putMember({ ...current, phase });
					this.#changed();
				},
				onProgress: (requests, tokens, currentTool) => {
					const current = this.store.member(id);
					this.store.putMember({
						...current,
						currentTool,
						requests: member.requests + requests,
						tokens: member.tokens + tokens,
					});
					this.#changed();
				},
			});
			const current = this.store.member(id);
			const childrenPending = this.store
				.members(member.groupId)
				.some(
					child =>
						child.parentId === id &&
						(["queued", "running", "waiting"].includes(child.status) || this.#memberStops.has(child.id)),
				);
			const unread = this.store.inbox(id, member.cursor).length > 0;
			const report = member.contract ? memberReport(result.output, member.turns, result.outputTruncated) : undefined;
			const delivery: Member = {
				...current,
				status:
					current.status === "cancelled" || result.cancelled
						? "cancelled"
						: result.error
							? "failed"
							: childrenPending
								? "waiting"
								: unread
									? "queued"
									: "completed",
				output: result.output.slice(0, 32000),
				outputChars: result.outputChars ?? (result.outputTruncated ? undefined : result.output.length),
				outputTruncated: result.outputTruncated === true || result.output.length > 32000,
				report,
				phase: undefined,
				partial: !!(
					current.partial ||
					result.partial ||
					result.cancelled ||
					result.error ||
					result.outputTruncated ||
					childrenPending ||
					unread ||
					incompleteReport(report)
				),
				error: result.error ?? current.error,
				requests: member.requests + result.requests,
				tokens: member.tokens + result.tokens,
				cost: member.cost + result.cost,
				currentTool: undefined,
			};
			this.store.putMember(delivery.status === "queued" ? pendingDelivery(delivery) : delivery);
		} catch (error) {
			const current = this.store.member(id);
			this.store.putMember({
				...current,
				status: current.status === "cancelled" ? "cancelled" : "failed",
				partial: true,
				phase: undefined,
				error: String(error),
				currentTool: undefined,
			});
		} finally {
			const current = this.store.member(id);
			this.store.putMember({ ...current, elapsedMs: (member.elapsedMs ?? 0) + Date.now() - startedAt });
			this.#active.delete(id);
			this.#notifyParent(id);
			this.#changed();
		}
	}
	#notifyParent(id: string): void {
		if (this.#memberStops.has(id)) return;
		const current = this.store.member(id);
		if (!["completed", "failed", "cancelled"].includes(current.status)) return;
		const preview = memberPreview(current);
		const delivered = this.store.notifyParent(
			id,
			resultVersion(current),
			JSON.stringify({
				id,
				status: current.status,
				output: preview.output,
				outputChars: preview.outputChars,
				outputTruncated: preview.outputTruncated,
				report: preview.report,
				error: current.error,
				partial: current.partial,
				checkpoint: current.checkpoint,
			}),
		);
		if (!delivered) return;
		if (current.parentId !== "root") {
			const parent = this.store.member(current.parentId);
			const pending = this.store
				.members(current.groupId)
				.some(
					child =>
						child.parentId === parent.id &&
						(["queued", "running", "waiting"].includes(child.status) || this.#memberStops.has(child.id)),
				);
			if (
				parent.status === "waiting" &&
				!pending &&
				["ready", "running"].includes(this.store.group(current.groupId)?.status ?? "ready")
			)
				this.store.putMember({ ...pendingDelivery(parent), status: "queued" });
		}
	}
	async wait(actor: string, signal?: AbortSignal, options?: TeamWaitOptions): Promise<unknown> {
		if (actor !== "root") throw new Error("子实例请返回当前发现，由宿主在后代完成后恢复；不能占用并发槽等待。");
		const settle = async () => {
			while (this.#runs.size || this.#operations.size || this.#memberStops.size)
				await Promise.allSettled([...this.#runs.values(), ...this.#operations, ...this.#memberStops.values()]);
		};
		const groupId = this.groupId;
		try {
			signal?.throwIfAborted();
			if (options && Object.keys(options).length) return await this.#waitTargets(options, signal);
			await untilAborted(signal, settle);
		} catch (error) {
			if (signal?.aborted && this.groupId === groupId) await this.cancel("根会话已取消");
			throw error;
		}
		return this.read(actor);
	}
	#waitTargets(options: TeamWaitOptions, signal?: AbortSignal): Promise<TeamWaitResult> {
		const selection = waitSelection(this.store, this.groupId, options);
		const mode = options.mode ?? "all";
		const { promise, resolve, reject } = Promise.withResolvers<TeamWaitResult>();
		let timer: Timer | undefined;
		let settled = false;
		const cleanup = () => {
			settled = true;
			clearTimeout(timer);
			this.#listeners.delete(changed);
			signal?.removeEventListener("abort", aborted);
		};
		const check = (timedOut = false) => {
			if (settled) return;
			try {
				const members: MemberPreview[] = [],
					pendingIds: string[] = [];
				for (const id of selection.ids) {
					const member = this.store.member(id);
					if (!terminalMember(member) || this.#runs.has(id) || this.#active.has(id) || this.#memberStops.has(id))
						pendingIds.push(id);
					else if (selection.seen.get(id) !== resultVersion(member))
						members.push(memberPreview(member, options.includeEvidence));
				}
				const reason = this.#closing
					? "closed"
					: this.groupId !== selection.groupId
						? "group_changed"
						: !pendingIds.length || (mode === "any" && members.length)
							? "completed"
							: timedOut
								? "timeout"
								: undefined;
				if (!reason) return;
				for (const member of members) selection.seen.set(member.id, resultVersion(member));
				cleanup();
				resolve({
					groupId: selection.groupId,
					mode,
					reason,
					members,
					pendingIds,
					nextCursor: waitCursor(selection),
				});
			} catch (error) {
				cleanup();
				reject(error);
			}
		};
		const changed = () => check();
		const aborted = () => {
			cleanup();
			reject(signal!.reason);
		};
		this.#listeners.add(changed);
		signal?.addEventListener("abort", aborted, { once: true });
		check(options.timeoutMs === 0);
		if (!settled && options.timeoutMs !== undefined) timer = setTimeout(() => check(true), options.timeoutMs);
		return promise;
	}
	async operation<T>(work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
		this.assertEnabled();
		signal?.throwIfAborted();
		const id = Bun.randomUUIDv7();
		const abort = new AbortController();
		const combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
		this.#active.set(id, abort);
		const operation = Promise.resolve().then(() => {
			combined.throwIfAborted();
			return work(combined);
		});
		this.#operations.add(operation);
		try {
			return await operation;
		} finally {
			this.#active.delete(id);
			this.#operations.delete(operation);
			if (!this.#closing) this.#schedule();
			this.#changed();
		}
	}
	async isolated<T>(
		work: (run: (task: string) => Promise<AgentResult>, signal: AbortSignal) => Promise<T>,
		signal?: AbortSignal,
	): Promise<T> {
		this.assertEnabled();
		if (this.busy) throw new Error("先使用 team_wait 等待当前协作结束，再请求裁决");
		const modelSelection = this.#models?.resolve(this.settings.models?.decider);
		const groupId = this.groupId;
		const id = Bun.randomUUIDv7();
		const abort = new AbortController();
		const combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
		this.#active.set(id, abort);
		const operation = Promise.resolve().then(() =>
			work(async task => {
				combined.throwIfAborted();
				const result = await this.#runner!({
					id,
					groupId,
					role: "decider",
					modelSelection,
					name: "isolated decision",
					task,
					signal: combined,
					maxRequests: this.settings.maxRequests,
					onProgress: () => {},
				});
				const previous = this.usage().decisions;
				this.store.setMeta(
					"decision_usage",
					JSON.stringify({
						requests: previous.requests + result.requests,
						tokens: previous.tokens + result.tokens,
						cost: previous.cost + result.cost,
					}),
				);
				return result;
			}, combined),
		);
		this.#operations.add(operation);
		try {
			return await operation;
		} finally {
			this.#active.delete(id);
			this.#operations.delete(operation);
			if (!this.#closing) this.#schedule();
			this.#changed();
		}
	}
	#subtree(id: string): Member[] {
		const members = this.store.members(this.groupId);
		const selected = new Set([id]);
		for (let changed = true; changed;) {
			changed = false;
			for (const member of members)
				if (!selected.has(member.id) && selected.has(member.parentId)) {
					selected.add(member.id);
					changed = true;
				}
		}
		return members.filter(member => selected.has(member.id));
	}
	async cancelMember(actor: string, id: string): Promise<MemberStopResult> {
		if (this.#closing || this.#stopping) throw new Error("协作正在停止");
		const target = this.actor(id);
		if (actor !== "root") {
			const sender = this.actor(actor);
			if (
				sender.role !== "coordinator" ||
				["cancelled", "interrupted"].includes(sender.status) ||
				actor === id ||
				!this.#subtree(actor).some(member => member.id === id)
			)
				throw new Error("只有根会话或协调者可以停止成员；协调者只能停止自己的后代");
		}
		const selected = this.#subtree(id);
		const existing = selected.filter(member => this.#memberStops.has(member.id));
		const ids = selected
			.filter(
				member =>
					!this.#memberStops.has(member.id) &&
					(["queued", "running", "waiting"].includes(member.status) ||
						(member.status === "cancelled" && this.#runs.has(member.id))),
			)
			.map(member => member.id);
		const previous = existing.map(member => this.#memberStops.get(member.id)!);
		const stopped = Promise.withResolvers<void>();
		for (const memberId of ids) this.#memberStops.set(memberId, stopped.promise);
		try {
			for (const memberId of ids) {
				const member = this.store.member(memberId);
				this.store.putMember({
					...member,
					status: "cancelled",
					partial: true,
					error: member.error ?? "所选成员及其后代已请求停止",
				});
			}
			// Seal the complete subtree before firing synchronous abort listeners.
			for (const memberId of ids) {
				this.#tickets.get(memberId)?.abort();
				this.#active.get(memberId)?.abort();
			}
			this.#changed();
			await Promise.allSettled([...previous, ...ids.map(memberId => this.#runs.get(memberId))]);
		} finally {
			for (const memberId of ids) this.#memberStops.delete(memberId);
			try {
				for (const memberId of ids) this.#notifyParent(memberId);
				this.#schedule();
				this.#changed();
			} finally {
				stopped.resolve();
			}
		}
		return { groupId: target.groupId, targetId: id, cancelledIds: [...existing.map(member => member.id), ...ids] };
	}
	#cancel(reason: string): void {
		this.stopGroup(this.groupId, "stopped", reason);
		this.#queueAbort.abort(new Error(reason));
		this.#queueAbort = new AbortController();
		for (const abort of this.#active.values()) abort.abort(new Error(reason));
		for (const member of this.store.members(this.groupId))
			if (["queued", "running", "waiting"].includes(member.status))
				this.store.putMember({ ...member, status: "cancelled", partial: true, error: reason });
	}
	async cancel(reason = "用户停止协作"): Promise<void> {
		if (this.#stopping) return this.#stopping;
		const stopped = Promise.withResolvers<void>();
		this.#stopping = stopped.promise;
		try {
			this.#cancel(reason);
			this.#changed();
			await Promise.allSettled([...this.#runs.values(), ...this.#operations, ...this.#memberStops.values()]);
		} finally {
			this.#stopping = undefined;
			stopped.resolve();
			this.#changed();
		}
	}
	async setEnabled(enabled: boolean): Promise<void> {
		if (!enabled) await this.cancel();
		this.#enabled = enabled;
		this.#changed();
	}
	close(): Promise<void> {
		this.#closingPromise ??= (async () => {
			this.#closing = true;
			await this.cancel("会话正在关闭");
			clearTimeout(this.#deadline);
			this.store.close();
		})();
		return this.#closingPromise;
	}
}
