import { expect, test } from "bun:test";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { transcriptEntriesFromMessages } from "../src/gui/projection";
import { HOST_TEST_TIMEOUT } from "./helpers";
import { toolFixture } from "./tool-fixture";

function fileChange(toolName: string, output: AgentToolResult<unknown>) {
	return transcriptEntriesFromMessages([
		{ role: "toolResult", toolName, toolCallId: "change", timestamp: 1, isError: false, ...output },
	])[0]?.tool?.fileChange;
}

test(
	"write, edit and report results project observed file changes and skip identical writes",
	async () => {
		const f = await toolFixture();
		try {
			const path = "notes.txt";
			const created = await f.run("write", { path, content: "before\n" });
			expect(fileChange("write", created)).toMatchObject({ kind: "added", relativePath: path });
			const same = await f.run("write", { path, content: "before\n" });
			expect(fileChange("write", same)).toBeUndefined();
			const edited = await f.run("edit", { path, old_string: "before", new_string: "after" });
			expect(fileChange("edit", edited)).toMatchObject({ kind: "modified", relativePath: path });
			expect(fileChange("edit", edited)?.diff).toContain("-before\n+after");
			const report = await f.run("write_report", {
				path: "report.md",
				claims: [{ text: "An inference", sourceIds: [], inference: true }],
			});
			expect(fileChange("write_report", report)).toMatchObject({ kind: "added", relativePath: "report.md" });
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test("file change projection suppresses failed claims and removes credentials from successful diffs", () => {
	const details = {
		fileChange: {
			kind: "modified",
			path: "/work/notes.txt",
			relativePath: "notes.txt",
			diff: "+Bearer fixture-secret",
		},
	};
	expect(fileChange("write", { content: [], details, isError: true })).toBeUndefined();
	expect(fileChange("bash", { content: [], details })).toBeUndefined();
	expect(fileChange("write", { content: [], details })?.diff).toBe("+[REDACTED]");
});
