import * as fs from "node:fs/promises";
import * as path from "node:path";
import { prompt } from "@oh-my-pi/pi-utils";
import { contained } from "../policy/paths";
import projectRulesTemplate from "../prompts/project-rules.md" with { type: "text" };

const MAX_RULE_BYTES = 64 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Load only the root instructions in the selected, canonical workbench directory. */
export async function loadProjectRules(workspace: string): Promise<string | undefined> {
	const file = path.join(workspace, "AGENTS.md");
	try {
		const entry = await fs.lstat(file);
		if (!entry.isFile() || entry.nlink !== 1 || entry.size > MAX_RULE_BYTES) return;
		const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
		await using handle = await fs.open(file, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
		const stat = await handle.stat();
		if (
			!stat.isFile() ||
			stat.nlink !== 1 ||
			stat.dev !== entry.dev ||
			stat.ino !== entry.ino ||
			stat.size > MAX_RULE_BYTES
		)
			return;
		if (!contained(workspace, await fs.realpath(file))) return;

		// Bound bytes read even if the file grows between stat and read. A short
		// or oversized read falls back to the usual prompt without partial rules.
		const bytes = Buffer.alloc(stat.size + 1);
		const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
		if (bytesRead !== stat.size) return;
		const source = bytes.subarray(0, bytesRead);
		if (source.includes(0)) return;
		const content = utf8.decode(source).trim();
		if (content) return prompt.render(projectRulesTemplate, { content });
	} catch {
		// Missing, unreadable, malformed, or unsafe rules are optional context.
	}
}
