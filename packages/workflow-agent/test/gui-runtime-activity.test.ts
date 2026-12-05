import { expect, test } from "bun:test";
import { RuntimeActivityTracker } from "../src/gui/runtime-activity";

test("finishing one parallel tool keeps the other active and the last result marks model wait", () => {
	const tracker = new RuntimeActivityTracker();
	tracker.observe({ type: "agent_start" }, 1, 10);
	tracker.observe({ type: "tool_execution_start", toolCallId: "first", toolName: "bash", args: {} }, 1, 20);
	tracker.observe({ type: "tool_execution_start", toolCallId: "second", toolName: "read", args: {} }, 1, 30);
	tracker.observe({ type: "tool_execution_end", toolCallId: "first", toolName: "bash", result: {} }, 1, 40);
	expect(tracker.get(1)).toEqual({ kind: "tool", since: 30, toolCallId: "second", toolName: "read" });
	tracker.observe(
		{ type: "tool_execution_end", toolCallId: "second", toolName: "read", result: {}, isError: true },
		1,
		50,
	);
	expect(tracker.get(1)).toEqual({ kind: "preparing", since: 50, lastTool: { name: "read", failed: true } });
	tracker.observe({ type: "turn_start" }, 1, 55);
	expect(tracker.get(1)).toEqual({ kind: "model", since: 55, lastTool: { name: "read", failed: true } });
	expect(tracker.get(2)).toBeUndefined();
	tracker.observe({ type: "agent_end", messages: [] }, 1, 60);
	expect(tracker.get(1)).toBeUndefined();
});
