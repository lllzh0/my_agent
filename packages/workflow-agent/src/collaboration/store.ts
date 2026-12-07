import type { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { openSqliteDatabase } from "@oh-my-pi/pi-utils/sqlite";
import type { Dispute, Member, TeamMessage, GroupLedger, MemberEvent, MemberEventPage } from "./types";

/** Owns metadata only; OMP owns each member's conversation JSONL. */
export class TeamStore {
	#db: Database;
	constructor(db: Database) {
		this.#db = db;
	}
	static async open(home: string): Promise<TeamStore> {
		await fs.mkdir(home, { recursive: true, mode: 0o700 });
		const file = path.join(home, "collaboration.sqlite");
		return openSqliteDatabase(file, async db => {
			await fs.chmod(file, 0o600);
			db.run("PRAGMA journal_mode = WAL");
			db.run("PRAGMA synchronous = FULL");
			const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
			if (version !== 0 && version !== 1) throw new Error("协作记录版本不受支持，原文件已保留");
			db.run(
				"CREATE TABLE IF NOT EXISTS members (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, group_id TEXT NOT NULL, payload TEXT NOT NULL)",
			);
			db.run(
				"CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, sender TEXT NOT NULL, recipient TEXT NOT NULL, text TEXT NOT NULL)",
			);
			db.run(
				"CREATE TABLE IF NOT EXISTS disputes (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, payload TEXT NOT NULL)",
			);
			db.run(
				"CREATE TABLE IF NOT EXISTS case_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, case_id TEXT NOT NULL, payload TEXT NOT NULL)",
			);
			db.run("CREATE TABLE IF NOT EXISTS team_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
			db.run(
				"CREATE TABLE IF NOT EXISTS member_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, member_id TEXT NOT NULL, group_id TEXT NOT NULL, payload TEXT NOT NULL)",
			);
			db.run("CREATE INDEX IF NOT EXISTS member_events_group ON member_events(group_id, seq)");
			db.run("PRAGMA user_version = 1");
			return new TeamStore(db);
		});
	}
	meta(key: string): string | undefined {
		return this.#db.query<{ value: string }, [string]>("SELECT value FROM team_meta WHERE key = ?").get(key)?.value;
	}
	setMeta(key: string, value: string): void {
		this.#db.run("INSERT OR REPLACE INTO team_meta VALUES (?, ?)", [key, value]);
	}
	group(id: string): GroupLedger | undefined {
		const value = this.meta(`budget:${id}`);
		return value ? (JSON.parse(value) as GroupLedger) : undefined;
	}
	putGroup(value: GroupLedger): void {
		this.setMeta(`budget:${value.id}`, JSON.stringify(value));
	}
	groups(limit = 20): GroupLedger[] {
		return this.#db
			.query<{ value: string }, [number]>(
				"SELECT value FROM team_meta WHERE key LIKE 'budget:%' ORDER BY rowid DESC LIMIT ?",
			)
			.all(limit)
			.map(row => JSON.parse(row.value) as GroupLedger);
	}
	/** Synchronous IMMEDIATE transaction: no other owner can reserve the same remaining slot. */
	updateGroup<T>(id: string, update: (group: GroupLedger) => T): T {
		return this.#db
			.transaction(() => {
				const group = this.group(id);
				if (!group) throw new Error("找不到工作组预算");
				const result = update(group);
				this.putGroup(group);
				return result;
			})
			.immediate();
	}
	member(id: string): Member {
		const row = this.#db.query<{ payload: string }, [string]>("SELECT payload FROM members WHERE id = ?").get(id);
		if (!row) throw new Error("找不到协作实例");
		return JSON.parse(row.payload) as Member;
	}
	members(groupId?: string, offset = 0, limit = 100): Member[] {
		const rows = groupId
			? this.#db
					.query<{ payload: string }, [string, number, number]>(
						"SELECT payload FROM members WHERE group_id = ? ORDER BY seq LIMIT ? OFFSET ?",
					)
					.all(groupId, limit, offset)
			: this.#db
					.query<{ payload: string }, [number, number]>(
						"SELECT payload FROM members ORDER BY seq LIMIT ? OFFSET ?",
					)
					.all(limit, offset);
		return rows.map(row => JSON.parse(row.payload) as Member);
	}
	putMember(member: Member): void {
		this.#db.transaction(() => {
			const row = this.#db
				.query<{ payload: string }, [string]>("SELECT payload FROM members WHERE id = ?")
				.get(member.id);
			const before = row ? (JSON.parse(row.payload) as Member) : undefined;
			this.#db.run(
				"INSERT INTO members (id, group_id, payload) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload",
				[member.id, member.groupId, JSON.stringify(member)],
			);
			if (
				!before ||
				before.status !== member.status ||
				before.phase !== member.phase ||
				before.turns !== member.turns
			) {
				const event = {
					memberId: member.id,
					groupId: member.groupId,
					at: Date.now(),
					status: member.status,
					phase: member.phase,
					turns: member.turns,
				};
				this.#db.run("INSERT INTO member_events (member_id, group_id, payload) VALUES (?, ?, ?)", [
					member.id,
					member.groupId,
					JSON.stringify(event),
				]);
			}
		})();
	}
	memberEvents(groupId: string, id?: string, cursor?: number): MemberEventPage {
		const rows = this.#db
			.query<{ seq: number; payload: string }, [string, string | null, string | null, number]>(
				`SELECT seq, payload FROM member_events WHERE group_id = ? AND (? IS NULL OR member_id = ?) AND seq > ? ORDER BY seq ${cursor === undefined ? "DESC" : "ASC"} LIMIT 51`,
			)
			.all(groupId, id ?? null, id ?? null, cursor ?? 0);
		const events = rows
			.slice(0, 50)
			.map(row => ({ ...(JSON.parse(row.payload) as Omit<MemberEvent, "seq">), seq: row.seq }));
		if (cursor === undefined) events.reverse();
		return {
			events,
			nextCursor: events.at(-1)?.seq ?? cursor ?? 0,
			hasMore: cursor !== undefined && rows.length > 50,
			truncatedEarlier: cursor === undefined && rows.length > 50,
		};
	}
	message(from: string, to: string, text: string): TeamMessage {
		const result = this.#db.run("INSERT INTO messages (sender, recipient, text) VALUES (?, ?, ?)", [from, to, text]);
		return { seq: Number(result.lastInsertRowid), from, to, text };
	}
	notifyParent(id: string, version: string, text: string): boolean {
		return this.#db.transaction(() => {
			const member = this.member(id);
			if (member.lastNotified === version) return false;
			this.message(id, member.parentId, text);
			this.putMember({ ...member, lastNotified: version });
			return true;
		})();
	}
	inbox(id: string, cursor = 0, groupId?: string): TeamMessage[] {
		if (id === "root" && groupId)
			return this.#db
				.query<TeamMessage, [number, string]>(
					"SELECT messages.seq, sender AS 'from', recipient AS 'to', text FROM messages JOIN members ON members.id = messages.sender WHERE recipient = 'root' AND messages.seq > ? AND members.group_id = ? ORDER BY messages.seq LIMIT 100",
				)
				.all(cursor, groupId);
		return this.#db
			.query<TeamMessage, [string, number]>(
				"SELECT seq, sender AS 'from', recipient AS 'to', text FROM messages WHERE recipient = ? AND seq > ? ORDER BY seq LIMIT 100",
			)
			.all(id, cursor);
	}
	dispute(id: string): Dispute {
		const row = this.#db.query<{ payload: string }, [string]>("SELECT payload FROM disputes WHERE id = ?").get(id);
		if (!row) throw new Error("找不到争议案件");
		return JSON.parse(row.payload) as Dispute;
	}
	disputes(offset = 0, limit = 100, groupId?: string): Dispute[] {
		if (groupId)
			return this.#db
				.query<{ payload: string }, [string, number, number]>(
					"SELECT payload FROM disputes WHERE json_extract(payload, '$.groupId') = ? ORDER BY seq LIMIT ? OFFSET ?",
				)
				.all(groupId, limit, offset)
				.map(row => JSON.parse(row.payload) as Dispute);
		return this.#db
			.query<{ payload: string }, [number, number]>("SELECT payload FROM disputes ORDER BY seq LIMIT ? OFFSET ?")
			.all(limit, offset)
			.map(row => JSON.parse(row.payload) as Dispute);
	}
	unresolved(): Dispute[] {
		return this.#db
			.query<{ payload: string }, []>(
				"SELECT payload FROM disputes WHERE json_extract(payload, '$.status') != 'decided' ORDER BY seq",
			)
			.all()
			.map(row => JSON.parse(row.payload) as Dispute);
	}
	putDispute(value: Dispute): void {
		const payload = JSON.stringify(value);
		this.#db.transaction(() => {
			this.#db.run(
				"INSERT INTO disputes (id, payload) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload",
				[value.id, payload],
			);
			this.#db.run("INSERT INTO case_events (case_id, payload) VALUES (?, ?)", [value.id, payload]);
		})();
	}
	close(): void {
		this.#db.close();
	}
}
