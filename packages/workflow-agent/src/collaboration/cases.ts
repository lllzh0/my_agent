import * as fs from "node:fs/promises";
import * as path from "node:path";
import { untilAborted } from "@oh-my-pi/pi-utils";
import type { RunState } from "../runtime/state";
import { digest, record } from "../storage";
import { contained } from "../policy/policy";
import { boundedText, type Collaboration } from "./controller";
import type { Decision, Dispute, Evidence, EvidenceInput, Position, Verdict } from "./types";
import { memberPolicy } from "./policy";

export interface PositionInput {
	claim: string;
	basis: string;
	counterexample: string;
	changeIf: string;
	evidence?: EvidenceInput[];
}
const verdicts: readonly Verdict[] = ["A", "B", "alternative", "needs_evidence", "needs_user"];

export class CaseService {
	#team: Collaboration;
	#getState: () => RunState;
	constructor(team: Collaboration, state: () => RunState) {
		this.#team = team;
		this.#getState = state;
	}
	read(actor: string, id: string): Dispute {
		const item = this.#team.store.dispute(id);
		if (actor !== "root") {
			this.#team.actor(actor);
			if (item.groupId !== this.#team.groupId) throw new Error("不能访问其他工作组案件");
		}
		return item;
	}
	async open(
		actor: string,
		question: string,
		parties: string[],
		scope: string[] = [],
		signal?: AbortSignal,
	): Promise<Dispute> {
		return this.#team.operation(async abort => {
			if (parties.length !== 2 || parties[0] === parties[1]) throw new Error("案件需要两个不同的成员实例");
			for (const party of parties) this.#team.assertPeer(actor, party);
			if (actor !== "root" && !parties.includes(actor)) throw new Error("只能提出自己参与的争议");
			boundedText(question, "争议问题", 1000);
			if (scope.length > 20) throw new Error("案件文件范围最多 20 项");
			const checkCapacity = (): Dispute | undefined => {
				const items = this.#team.store.disputes(0, 100, this.#team.groupId);
				const existing = items.find(
					item => item.question === question && [...item.parties].sort().join() === [...parties].sort().join(),
				);
				if (existing) return existing;
				if (items.length >= 16) throw new Error("本次用户目标已达到案件预算");
			};
			const existing = checkCapacity();
			if (existing) return existing;
			const state = this.#getState();
			const groupId = this.#team.groupId;
			const policy = actor === "root" ? state.policy : memberPolicy(state.policy, state.home);
			const scopePaths = await untilAborted(abort, () =>
				Promise.all(scope.map(file => policy.resolvePath(file, "read"))),
			);
			abort.throwIfAborted();
			this.#team.assertEnabled();
			if (groupId !== this.#team.groupId) throw new Error("用户目标已改变，请重新提出争议");
			for (const party of parties) this.#team.assertPeer(actor, party);
			// No await between this final check and saving: concurrent opens commit one at a time.
			const concurrent = checkCapacity();
			if (concurrent) return concurrent;
			const id = Bun.randomUUIDv7();
			const labels: [string, string] =
				Number.parseInt(digest(id).slice(0, 2), 16) % 2 ? [parties[1], parties[0]] : [parties[0], parties[1]];
			const item: Dispute = {
				id,
				groupId: this.#team.groupId,
				question,
				objective: this.#team.objective,
				parties: [parties[0], parties[1]],
				labels,
				scope: scopePaths,
				positions: {},
				status: "open",
				attempts: 0,
				packetHashes: [],
				createdAt: new Date().toISOString(),
			};
			this.#team.store.putDispute(item);
			return item;
		}, signal);
	}
	async #evidence(input: EvidenceInput, id: string, signal?: AbortSignal): Promise<Evidence> {
		if (!!input.path === !!input.sourceId) throw new Error("证据必须指定一个 path 或 sourceId");
		const offset = input.offset ?? 1,
			limit = input.limit ?? 4000;
		if (!Number.isInteger(offset) || offset < 1 || !Number.isInteger(limit) || limit < 1 || limit > 6000)
			throw new Error("证据范围无效");
		const state = this.#getState();
		const policy = memberPolicy(state.policy, state.home);
		let text: string, location: string, version: string;
		if (input.path) {
			const file = await policy.resolvePath(input.path, "read");
			await policy.authorize({ tool: "team_case_evidence", kind: "read", target: file }, signal);
			const stat = await fs.stat(file);
			if (!stat.isFile() || stat.size > 1000000) throw new Error("证据只接受 1MB 以下的文本文件");
			const content = await Bun.file(file).text();
			version = digest(content);
			text = content.slice(offset - 1, offset - 1 + limit);
			if (text.includes("\0")) throw new Error("证据不是文本");
			location = `${path.relative(state.cwd, file)}:${offset}-${offset + text.length - 1}`;
		} else {
			const source = await state.research.readSource(input.sourceId!, { offset, limit, signal });
			if (!source.read) throw new Error("搜索摘要不能充当已读证据");
			await policy.authorize({ tool: "team_case_evidence", kind: "read", target: source.path ?? state.cwd }, signal);
			text = source.text;
			version = digest(text);
			location = `${source.id}:${source.range.offset}-${source.range.end}`;
		}
		signal?.throwIfAborted();
		if (!text.trim()) throw new Error("证据片段不能为空");
		return { id, location, hash: digest(text), text, version, ref: input };
	}
	async submit(actor: string, id: string, input: PositionInput, signal?: AbortSignal): Promise<Dispute> {
		this.#team.assertEnabled();
		signal?.throwIfAborted();
		const item = this.read(actor, id);
		if (!item.parties.includes(actor)) throw new Error("只能由争议当事人提交自己的陈述，根会话不能代写");
		if (!["open", "needs_evidence"].includes(item.status)) throw new Error("当前案件不能修改陈述");
		if ((input.evidence?.length ?? 0) > 3) throw new Error("每方最多三条关键证据");
		const label = item.labels[0] === actor ? "A" : "B";
		const position: Position = {
			claim: boundedText(input.claim, "主张", 1200),
			basis: boundedText(input.basis, "依据", 1200),
			counterexample: boundedText(input.counterexample, "关键反例", 1200),
			changeIf: boundedText(input.changeIf, "改变立场的条件", 1200),
			evidence: await Promise.all(
				(input.evidence ?? []).map((evidence, index) => this.#evidence(evidence, `${label}${index + 1}`, signal)),
			),
		};
		const current = this.read(actor, id);
		signal?.throwIfAborted();
		if (!["open", "needs_evidence"].includes(current.status)) throw new Error("案件状态已变更，陈述未覆盖");
		current.positions[actor] = position;
		this.#team.store.putDispute(current);
		return current;
	}
	async decide(actor: string, id: string, signal?: AbortSignal): Promise<Dispute> {
		if (actor !== "root") throw new Error("请向根会话提出裁决请求；根会话在双方陈述完成后调用 decide");
		const item = this.read(actor, id);
		if (item.groupId !== this.#team.groupId) throw new Error("只能在当前工作组发起裁决");
		if (item.status === "deciding" || item.status === "decided" || item.status === "needs_user")
			throw new Error("案件已在裁决、已决定或正在等待用户，不能重复抽取裁决");
		if (!item.labels.every(party => item.positions[party])) throw new Error("必须先取得双方各自提交的陈述");
		if (item.attempts >= 3) throw new Error("已达到本案裁决预算，请交给用户处理");
		for (const position of Object.values(item.positions))
			for (const evidence of position.evidence) {
				const current = await this.#evidence(evidence.ref, evidence.id, signal);
				if (current.version !== evidence.version) throw new Error("证据内容已变化，请双方确认并重新提交陈述");
			}
		const anonymous = (position: Position) => ({
			...position,
			evidence: position.evidence.map(({ id, location, hash, text }) => ({ id, location, hash, text })),
		});
		const packet = JSON.stringify({
			question: item.question,
			objective: { id: "U1", text: item.objective },
			submissions: { A: anonymous(item.positions[item.labels[0]]), B: anonymous(item.positions[item.labels[1]]) },
		});
		const hash = digest(packet);
		if (item.packetHashes.includes(hash)) throw new Error("案件材料没有变化，不能反复请求裁决；请先补充证据");
		return this.#team.isolated(async (run, abort) => {
			if (digest(JSON.stringify(this.read(actor, id))) !== digest(JSON.stringify(item)))
				throw new Error("裁决准备期间陈述已更新，请重新读取案件");
			item.status = "deciding";
			item.attempts++;
			item.packetHashes.push(hash);
			this.#team.store.putDispute(item);
			try {
				const result = await run(packet);
				abort.throwIfAborted();
				if (result.error || result.cancelled) throw new Error(result.error ?? "裁决已取消");
				for (const position of Object.values(item.positions))
					for (const evidence of position.evidence) {
						if ((await this.#evidence(evidence.ref, evidence.id, abort)).version !== evidence.version)
							throw new Error("裁决期间证据已变化，结论未采用；请重新提交陈述");
					}
				const raw = record(JSON.parse(result.output), "裁决结果");
				const evidenceIds = new Set([
					"U1",
					...Object.values(item.positions).flatMap(position => position.evidence.map(evidence => evidence.id)),
				]);
				if (
					!verdicts.includes(raw.verdict as Verdict) ||
					typeof raw.reason !== "string" ||
					typeof raw.verification !== "string" ||
					!Array.isArray(raw.evidenceIds) ||
					!raw.evidenceIds.length ||
					!raw.evidenceIds.every(value => typeof value === "string" && evidenceIds.has(value))
				)
					throw new Error("裁决格式或证据引用无效，未采用结论");
				const decision: Decision = {
					by: "model",
					verdict: raw.verdict as Verdict,
					reason: boundedText(raw.reason, "裁决理由", 4000),
					evidenceIds: raw.evidenceIds as string[],
					verification: boundedText(raw.verification, "验证方法", 4000),
				};
				item.status =
					decision.verdict === "needs_evidence" || decision.verdict === "needs_user"
						? decision.verdict
						: "decided";
				item.decision = decision;
				item.error = undefined;
				this.#team.store.putDispute(item);
				return item;
			} catch (error) {
				item.status = "open";
				item.error = String(error);
				this.#team.store.putDispute(item);
				throw error;
			}
		}, signal);
	}
	resolveByHuman(id: string, verdict: "A" | "B" | "alternative", reason: string): Dispute {
		const item = this.#team.store.dispute(id);
		if (item.status === "deciding") throw new Error("先停止正在进行的裁决");
		item.status = "decided";
		item.decision = {
			by: "user",
			verdict,
			reason: boundedText(reason, "用户决定", 4000),
			evidenceIds: ["U1"],
			verification: "按用户明确决定执行并检查结果",
		};
		this.#team.store.putDispute(item);
		return item;
	}
	assertWriteAllowed(target?: string): void {
		const blocked = this.#team.store
			.unresolved()
			.find(item => !target || !item.scope.length || item.scope.some(root => contained(root, target)));
		if (blocked) throw new Error(`争议 ${blocked.id} 尚未解决，相关写入/命令暂缓；可继续只读调查。`);
	}
}
