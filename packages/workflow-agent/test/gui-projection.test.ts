import { expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { jobSummaries, MAX_ENTRY_CHARS, sessionSummaries, transcriptEntriesFromMessages } from "../src/gui/projection";
import type { Job } from "../src/processes/supervisor";

function messages(value: unknown[]): AgentMessage[] {
	return value as unknown as AgentMessage[];
}

function sessionInfo(id: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
	return {
		path: `/sessions/${id}.jsonl`,
		id,
		cwd: "C:/workspace",
		created: new Date(1),
		modified: new Date(2),
		messageCount: 1,
		size: 10,
		firstMessage: `first message ${id}`,
		allMessagesText: "",
		...overrides,
	};
}

test("user text and images project without provider payloads", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "你好", timestamp: 10 },
			{
				role: "user",
				content: [
					{ type: "text", text: "看图" },
					{ type: "image", data: "BASE64" },
				],
				timestamp: 11,
			},
		]),
	);
	expect(entries).toEqual([
		{ id: "0:user", role: "user", text: "你好", at: 10 },
		{ id: "1:user", role: "user", text: "看图\n[图片]", at: 11 },
	]);
	expect(JSON.stringify(entries)).not.toContain("BASE64");
});

test("assistant text and tool calls pair with tool results", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "run it", timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "PRIVATE_REASONING" },
					{ type: "text", text: "我来执行。" },
					{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } },
				],
				stopReason: "toolUse",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "bash",
				content: [{ type: "text", text: "file.txt" }],
				isError: false,
				timestamp: 3,
			},
		]),
	);
	expect(entries.map(entry => entry.role)).toEqual(["user", "assistant", "tool", "tool"]);
	expect(entries[2]?.tool).toEqual({ name: "bash", callId: "call-1", status: "succeeded" });
	expect(entries[3]).toMatchObject({
		text: "file.txt",
		tool: { name: "bash", callId: "call-1", status: "succeeded" },
	});
	expect(JSON.stringify(entries)).not.toContain("PRIVATE_REASONING");
	const liveCall = transcriptEntriesFromMessages(
		messages([{ role: "assistant", content: [{ type: "toolCall", id: "live", name: "bash" }], timestamp: 4 }]),
	);
	expect(liveCall[0]?.tool).toEqual({ name: "bash", callId: "live" });
});

test("the tool result links commands and edits to their actual outcomes", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{
				role: "toolResult",
				toolCallId: "command",
				toolName: "bash",
				content: "完整的命令输出",
				isError: false,
				details: {
					job: {
						id: "job",
						command: "node --test tests/example.test.js",
						status: "failed",
						exitCode: 1,
						log: "TAP version 13\nnot ok 1 - validates placement\n# tests 1",
					},
				},
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolCallId: "edit",
				toolName: "edit",
				content: "Successfully edited model.js",
				isError: false,
				details: { path: "/fixture/model.js", diff: "-old\n+new", oldText: "unrelated file content" },
				timestamp: 2,
			},
		]),
	);
	expect(entries[0]?.tool).toMatchObject({
		callId: "command",
		summary: "not ok 1 - validates placement",
		job: { id: "job", command: "node --test tests/example.test.js", status: "failed", exitCode: 1 },
	});
	expect(entries[1]?.tool?.path).toBe("/fixture/model.js");
	expect(entries[1]?.text).toContain("-old\n+new");
	expect(JSON.stringify(entries)).not.toContain("unrelated file content");
});

test("a failed tool result is marked failed on both the call and the result", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "call-2", name: "write", arguments: {} }],
				stopReason: "toolUse",
				timestamp: 1,
			},
			{ role: "toolResult", toolCallId: "call-2", toolName: "write", content: [], isError: true, timestamp: 2 },
		]),
	);
	expect(entries[0]?.tool?.status).toBe("failed");
	expect(entries[1]).toMatchObject({ error: true, tool: { name: "write", status: "failed" } });
});

test("assistant errors and developer messages surface as notices", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "developer", content: "SYSTEM_NOTE", timestamp: 1 },
			{ role: "assistant", content: [], stopReason: "error", errorMessage: "upstream exploded", timestamp: 2 },
		]),
	);
	expect(entries[0]).toMatchObject({ role: "notice", text: "SYSTEM_NOTE" });
	expect(entries[1]).toMatchObject({ role: "notice", error: true, text: "upstream exploded" });
});

test("synthetic users and custom messages keep their provenance visible", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "auto continue", synthetic: true, timestamp: 1 },
			{ role: "custom", customType: "goal-continuation", timestamp: 2 },
		]),
	);
	expect(entries[0]?.role).toBe("notice");
	expect(entries[1]).toEqual({ id: "1:custom", role: "custom", text: "[goal-continuation]", at: 2 });
});

test("oversized output is truncated and marked", () => {
	const entries = transcriptEntriesFromMessages(
		messages([{ role: "user", content: "x".repeat(MAX_ENTRY_CHARS + 10), timestamp: 1 }]),
	);
	expect(entries[0]?.truncated).toBe(true);
	expect(entries[0]?.text.length).toBeGreaterThanOrEqual(MAX_ENTRY_CHARS);
	expect(entries[0]?.text.endsWith("…（已截断）")).toBe(true);
});

test("empty messages do not create empty transcript entries", () => {
	expect(transcriptEntriesFromMessages(messages([{ role: "user", content: "   ", timestamp: 1 }]))).toEqual([]);
	expect(transcriptEntriesFromMessages(messages([{ role: "assistant", content: [], stopReason: "stop" }]))).toEqual(
		[],
	);
});

test("session summaries carry the preset key and active flag", () => {
	const summaries = sessionSummaries(
		[sessionInfo("a", { title: " Fix bug " }), sessionInfo("b", { title: undefined })],
		"default",
		"b",
	);
	expect(summaries[0]).toEqual({
		key: { presetId: "default", sessionId: "a" },
		title: "Fix bug",
		updatedAt: 2,
		active: false,
	});
	expect(summaries[1]?.title).toBe("first message b");
	expect(summaries[1]?.active).toBe(true);
});

test("job summaries normalize timestamps and drop null exit codes", () => {
	const jobs = [
		{
			id: "job-1",
			command: "bun test",
			cwd: "C:/workspace",
			status: "running",
			startedAt: "2026-11-09T00:00:00.000Z",
			log: "",
			dropped: 0,
		},
		{
			id: "job-2",
			command: "bun run check",
			cwd: "C:/workspace",
			status: "failed",
			exitCode: null,
			startedAt: "not-a-date",
			log: "",
			dropped: 0,
		},
	] satisfies Job[];
	const summaries = jobSummaries(jobs);
	expect(summaries[0]).toMatchObject({ id: "job-1", status: "running" });
	expect(summaries[0]?.exitCode).toBeUndefined();
	expect(summaries[0]?.startedAt).toBe(Date.parse("2026-11-09T00:00:00.000Z"));
	expect(summaries[1]).toMatchObject({ id: "job-2", startedAt: 0 });
	expect(summaries[1] && "exitCode" in summaries[1]).toBe(false);
});

test("skill prompts show and search the authored command without exposing the expanded body", () => {
	const input = messages([
		{
			role: "custom",
			customType: "skill-prompt",
			content: "PRIVATE_SKILL_BODY",
			attribution: "user",
			details: { prompt: "$browser-skill 帮我梳理接口" },
			timestamp: 1,
		},
		{
			role: "custom",
			customType: "skill-prompt",
			content: "PRIVATE_AUTOLOAD_BODY",
			attribution: "agent",
			details: { prompt: "PRIVATE_AUTOLOAD_COMMAND" },
			timestamp: 2,
		},
	]);
	for (const searchText of [false, true]) {
		const result = transcriptEntriesFromMessages(input, searchText);
		expect(result.filter(entry => entry.role === "user").map(entry => entry.text)).toEqual([
			"$browser-skill 帮我梳理接口",
		]);
		expect(JSON.stringify(result)).not.toContain("PRIVATE_");
	}
});
