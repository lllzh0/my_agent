import { expect, test } from "bun:test";
import type { TranscriptEntry } from "@z9t/workflow-ui-protocol";
import { renderTranscript } from "../src/transcript-tools";

type FileChange = NonNullable<NonNullable<TranscriptEntry["tool"]>["fileChange"]>;

function result(id: string, fileChange: FileChange, status: "succeeded" | "failed" = "succeeded"): TranscriptEntry {
	return { id, role: "tool", text: "tool output", at: 1, tool: { name: "edit", status, fileChange } };
}

function message(id: string, role: "user" | "assistant"): TranscriptEntry {
	return { id, role, text: id, at: 1 };
}

test("completed turns summarize each changed path once and preserve a creation followed by an edit", () => {
	const path = "/workspace/new.txt";
	const entries = [
		message("first prompt", "user"),
		result("1:result", { kind: "added", path, relativePath: "new.txt", diff: "+first" }),
		message("working", "assistant"),
		result("2:result", { kind: "modified", path, relativePath: "new.txt", diff: "+latest" }),
		result("3:result", { kind: "modified", path: "/workspace/older.txt", relativePath: "older.txt" }),
		message("finished", "assistant"),
		message("next prompt", "user"),
	];
	const rendered = renderTranscript(entries, item => item.text, {
		showTrailingChanges: false,
		fileActions: true,
		workspacePath: "/workspace",
	});
	expect(rendered).toContain("本轮文件变更 · 2 个");
	expect(rendered.match(/data-files-preview="new\.txt"/g)).toHaveLength(1);
	expect(rendered).toMatch(/新增<\/span>\s*<code[^>]*>new\.txt<\/code>/);
	expect(rendered).toMatch(/修改<\/span>\s*<code[^>]*>older\.txt<\/code>/);
	expect(rendered).toContain("+latest");
	expect(rendered).not.toContain("+first");
	expect(rendered.indexOf("本轮文件变更")).toBeGreaterThan(rendered.indexOf("finished"));
	expect(rendered.indexOf("本轮文件变更")).toBeLessThan(rendered.indexOf("next prompt"));
});

test("running turns, failed results and pending calls cannot advertise a file change", () => {
	const file = { kind: "modified", path: "/workspace/file.txt", relativePath: "file.txt" } as const;
	const entries = [message("prompt", "user"), result("1:result", file)];
	expect(renderTranscript(entries, item => item.text, { showTrailingChanges: false })).not.toContain("本轮文件变更");
	expect(renderTranscript(entries, item => item.text)).toContain("本轮文件变更");
	expect(
		renderTranscript(
			[...entries.slice(0, 1), result("1:call:0", file), result("2:result", file, "failed")],
			item => item.text,
		),
	).not.toContain("本轮文件变更");
});

test("file summaries escape paths and diffs, and only offer preview for a trusted relative path in the current workspace", () => {
	const entries = [
		result("1:result", { kind: "added", path: '/workspace/a"b', relativePath: 'a"b', diff: "+<script>" }),
		result("2:result", { kind: "added", path: "/other/secret", relativePath: "../other/secret" }),
	];
	expect(renderTranscript(entries, item => item.text)).not.toContain("data-files-preview");
	const rendered = renderTranscript(entries, item => item.text, { fileActions: true, workspacePath: "/workspace" });
	expect(rendered).toContain('data-files-preview="a&quot;b"');
	expect(rendered).not.toContain('data-files-preview="../other/secret"');
	expect(rendered).toContain("+&lt;script&gt;");
	expect(rendered).not.toContain("<script>");
	expect(renderTranscript(entries, item => item.text, { fileActions: true, workspacePath: "/moved" })).not.toContain(
		"data-files-preview",
	);
});
