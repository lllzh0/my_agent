import { record } from "../storage";
import type { TeamStore } from "./store";
import type { Member, TeamWaitOptions } from "./types";

export interface WaitSelection {
	groupId: string;
	ids: string[];
	seen: Map<string, string | null>;
}
export const terminalMember = (member: Member): boolean =>
	["completed", "failed", "cancelled", "interrupted"].includes(member.status);
export const resultVersion = (member: Member): string => `${member.turns}:${member.status}`;

/** Cursors acknowledge the latest persisted terminal snapshot, not every historical turn. */
export function waitSelection(store: TeamStore, groupId: string, options: TeamWaitOptions): WaitSelection {
	if (Object.keys(options).some(key => !["ids", "mode", "cursor", "timeoutMs", "includeEvidence"].includes(key)))
		throw new Error("等待选项有未知字段");
	if (options.mode !== undefined && !["any", "all"].includes(options.mode)) throw new Error("mode 只能为 any 或 all");
	if (
		options.timeoutMs !== undefined &&
		(!Number.isInteger(options.timeoutMs) || options.timeoutMs < 0 || options.timeoutMs > 300000)
	)
		throw new Error("timeoutMs 必须是 0–300000 的整数");
	if (options.includeEvidence !== undefined && typeof options.includeEvidence !== "boolean")
		throw new Error("includeEvidence 必须是布尔值");
	const seen = new Map<string, string | null>();
	if (options.cursor !== undefined) {
		if (typeof options.cursor !== "string" || options.cursor.length > 12000) throw new Error("等待游标无效");
		let parsed: unknown;
		try {
			parsed = JSON.parse(options.cursor);
		} catch {
			throw new Error("等待游标无效");
		}
		const value = record(parsed, "等待游标");
		if (value.groupId !== groupId) throw new Error("等待游标属于其他工作组");
		if (
			Object.keys(value).some(key => key !== "groupId" && key !== "targets") ||
			!Array.isArray(value.targets) ||
			value.targets.length > 64
		)
			throw new Error("等待游标无效");
		for (const target of value.targets) {
			if (!Array.isArray(target) || target.length !== 2) throw new Error("等待游标无效");
			const [id, version] = target as unknown[];
			if (
				typeof id !== "string" ||
				!id.trim() ||
				seen.has(id) ||
				(version !== null &&
					(typeof version !== "string" || !/^\d{1,10}:(completed|failed|cancelled|interrupted)$/.test(version)))
			)
				throw new Error("等待游标无效");
			seen.set(id, version as string | null);
		}
	}
	if (
		options.ids !== undefined &&
		(!Array.isArray(options.ids) ||
			options.ids.length < 1 ||
			options.ids.length > 64 ||
			options.ids.some(id => typeof id !== "string" || !id.trim()) ||
			new Set(options.ids).size !== options.ids.length)
	)
		throw new Error("ids 需要 1–64 个不重复的成员 ID");
	const ids =
		options.ids ??
		(options.cursor !== undefined ? [...seen.keys()] : store.members(groupId, 0, 64).map(member => member.id));
	if (options.cursor !== undefined && (ids.length !== seen.size || ids.some(id => !seen.has(id))))
		throw new Error("等待游标的成员集合不同；请为新集合省略 cursor");
	if (options.includeEvidence && ids.length > 2) throw new Error("包含完整报告时最多等待两名成员");
	for (const id of ids) {
		if (store.member(id).groupId !== groupId) throw new Error("不能等待其他工作组的成员");
		if (!seen.has(id)) seen.set(id, null);
	}
	return { groupId, ids: [...ids], seen };
}

export function waitCursor(selection: WaitSelection): string {
	return JSON.stringify({ groupId: selection.groupId, targets: [...selection.seen] });
}
