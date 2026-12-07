import { expect, test } from "bun:test";
import type { Message } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { defaultConfig } from "../src/config/config";
import { runChatPersona } from "../src/gui/chat-persona";
import { ProductModels } from "../src/models/controller";
import type { RunState } from "../src/runtime/state";

interface RequestBody {
	model: string;
	messages: { role: string; content: unknown }[];
	tools?: { function: { name: string } }[];
}

interface WireToolCall {
	index: number;
	id: string;
	type: "function";
	function: { name: string; arguments: string };
}

function dispatchCall(index: number, args: string, name = "dispatch_to_main"): WireToolCall {
	return { index, id: `fixture_${index}`, type: "function", function: { name, arguments: args } };
}

async function chatAgainstFixture(
	input: { history: readonly Message[]; text: string; dispatch?: boolean; signal?: AbortSignal },
	calls: WireToolCall[],
	replyText = "在这里回复。",
) {
	const requests: RequestBody[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as RequestBody;
			requests.push(body);
			const base = { id: "offline", object: "chat.completion.chunk", created: 1, model: body.model };
			const delta = {
				role: "assistant",
				reasoning_content: "private model reasoning",
				content: replyText,
				...(calls.length ? { tool_calls: calls } : {}),
			};
			const frames = [
				{ ...base, choices: [{ index: 0, delta, finish_reason: null }] },
				{ ...base, choices: [{ index: 0, delta: {}, finish_reason: calls.length ? "tool_calls" : "stop" }] },
			];
			return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n", {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	let models: ProductModels | undefined;
	try {
		const settings = await Settings.init({
			cwd: "/tmp",
			agentDir: "/tmp",
			inMemory: true,
			discoverProjectSettings: false,
		});
		models = new ProductModels({ config: defaultConfig() } as RunState, settings, server.port);
		const result = await runChatPersona(models.rootBinding(), input);
		expect(requests).toHaveLength(1);
		return { request: requests[0]!, result };
	} finally {
		await models?.dispose();
		server.stop(true);
	}
}

test("chat sends visible history without developer messages or tool results", async () => {
	const history: Message[] = [
		{ role: "developer", content: "private developer instruction", timestamp: 1 },
		{ role: "user", content: "前一条侧聊消息", timestamp: 2 },
		{
			role: "toolResult",
			toolName: "bash",
			toolCallId: "main_call",
			content: [{ type: "text", text: "private tool output" }],
			isError: false,
			timestamp: 3,
		},
	];
	const { request } = await chatAgainstFixture({ history, text: "现在这条侧聊消息" }, []);
	const messages = JSON.stringify(request.messages);
	expect(messages).toContain("前一条侧聊消息");
	expect(messages).toContain("现在这条侧聊消息");
	expect(messages).not.toContain("private developer instruction");
	expect(messages).not.toContain("private tool output");
});

test("one valid dispatch yields a task beside a clean, replayable reply", async () => {
	const { request, result } = await chatAgainstFixture(
		{ history: [], text: "请让主 Agent 整理文档。", dispatch: true },
		[dispatchCall(0, '{"task":"  整理文档  "}')],
	);
	expect(request.tools?.map(tool => tool.function.name)).toEqual(["dispatch_to_main"]);
	expect(result.task).toBe("整理文档");
	expect(result.replyText).toBe("在这里回复。");
	expect(result.assistant.content).toEqual([{ type: "text", text: "在这里回复。" }]);
	expect(result.assistant.stopReason).toBe("stop");
});

test("a provider cannot send a task when dispatch was disabled", async () => {
	const { request, result } = await chatAgainstFixture({ history: [], text: "解释刚才的结果", dispatch: false }, [
		dispatchCall(0, '{"task":"forged task"}'),
	]);
	expect(request.tools ?? []).toEqual([]);
	expect(result.task).toBeUndefined();
});

test("tool syntax in an ordinary reply remains visible text and cannot send a task", async () => {
	const example = '示例：dispatch_to_main({"task":"整理文档"})';
	const { result } = await chatAgainstFixture({ history: [], text: "举一个调用示例", dispatch: true }, [], example);
	expect(result.task).toBeUndefined();
	expect(result.replyText).toBe(example);
});

test.each([
	["unexpected tool name", [dispatchCall(0, '{"task":"text"}', "execute")]],
	["whitespace task", [dispatchCall(0, '{"task":" "}')]],
	["non-string task", [dispatchCall(0, '{"task":123}')]],
	["extra values", [dispatchCall(0, '{"task":"text","consent":true}')]],
	["multiple calls", [dispatchCall(0, '{"task":"first"}'), dispatchCall(1, '{"task":"second"}')]],
] as const)("dispatch ignores %s", async (_name, calls) => {
	const { result } = await chatAgainstFixture({ history: [], text: "随便聊聊", dispatch: true }, [...calls]);
	expect(result.task).toBeUndefined();
	expect(result.replyText).toBe("在这里回复。");
});
