import type { SessionKey, SessionSearchHit, SessionSearchPage, TranscriptEntry } from "@z9t/workflow-ui-protocol";
import { digest, redact } from "../storage";
import { listSessionFiles, readSearchEntries, sessionFileRevision, type SessionRoot } from "./history";

const PAGE_SIZE = 50;

interface SearchRoot {
	root: SessionRoot;
	presetId: string;
	activeSessionId?: string;
}

interface CachedTranscript {
	revision: string;
	entries: TranscriptEntry[];
	characters: number;
}

export class SessionSearch {
	#cache = new Map<string, CachedTranscript>();

	async search(
		roots: SearchRoot[],
		rawQuery: string,
		cursor?: string,
		session?: SessionKey,
	): Promise<SessionSearchPage> {
		const query = rawQuery.trim();
		if (!query || query.length > 200) throw new Error("请输入 1 到 200 字的搜索词");
		const pattern = new RegExp(RegExp.escape(query), "iu");
		const files = (
			await Promise.all(
				roots
					.filter(root => !session || root.presetId === session.presetId)
					.map(({ root, presetId, activeSessionId }) => listSessionFiles(root, presetId, activeSessionId)),
			)
		)
			.flat()
			.filter(({ summary, empty }) => (session ? summary.key.sessionId === session.sessionId : !empty))
			.sort((a, b) => b.summary.updatedAt - a.summary.updatedAt || a.file.localeCompare(b.file));

		const [previous, rawOffset] = cursor?.split("|") ?? [];
		const offset = cursor ? Number(rawOffset) : 0;
		if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("搜索游标格式无效");
		const hits: SessionSearchHit[] = [];
		const versions: string[] = [];
		let count = 0;
		let unreadable = 0;
		for (const { summary, file } of files) {
			try {
				const revision = await sessionFileRevision(file);
				const title = String(redact(summary.title));
				const entries = await this.#read(file, revision);
				versions.push(revision);
				const add = (text: string, match: RegExpExecArray, entry?: TranscriptEntry): void => {
					if (count++ < offset || hits.length > PAGE_SIZE) return;
					const start = Math.max(0, match.index - 55);
					const end = match.index + match[0].length;
					hits.push({
						session: summary.key,
						title,
						entryId: entry?.id,
						role: entry?.role === "user" || entry?.role === "assistant" ? entry.role : undefined,
						revision,
						snippet: text.slice(start, end + 90),
						matchStart: match.index - start,
						matchEnd: end - start,
					});
				};
				const before = count;
				for (let index = entries.length - 1; index >= 0; index--) {
					const entry = entries[index]!;
					const match = pattern.exec(entry.text);
					if (match) add(entry.text, match, entry);
				}
				if (!session && before === count) {
					const match = pattern.exec(title);
					if (match) add(title, match);
				}
			} catch {
				unreadable++;
				versions.push(`unreadable:${file}`);
			}
		}
		const version = digest(JSON.stringify({ query, session, versions }));
		if (cursor && (previous !== version || offset > count)) throw new Error("搜索记录已变化，请重新搜索");
		return {
			hits: hits.slice(0, PAGE_SIZE),
			cursor: hits.length > PAGE_SIZE ? `${version}|${offset + PAGE_SIZE}` : undefined,
			unreadable,
		};
	}

	async #read(file: string, revision: string): Promise<TranscriptEntry[]> {
		const cached = this.#cache.get(file);
		this.#cache.delete(file);
		const entries = cached?.revision === revision ? cached.entries : await readSearchEntries(file, revision);
		const characters =
			cached?.revision === revision ? cached.characters : entries.reduce((sum, entry) => sum + entry.text.length, 0);
		if (characters <= 4_000_000) {
			this.#cache.set(file, { revision, entries, characters });
			while (
				this.#cache.size > 16 ||
				[...this.#cache.values()].reduce((sum, value) => sum + value.characters, 0) > 4_000_000
			) {
				this.#cache.delete(this.#cache.keys().next().value!);
			}
		}
		return entries;
	}
}
