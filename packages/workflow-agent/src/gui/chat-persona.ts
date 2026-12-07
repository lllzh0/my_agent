import { type } from "@oh-my-pi/omptype";
import { type AssistantMessage, completeSimple, type Message, type Tool } from "@oh-my-pi/pi-ai";
import { parseEffort } from "@oh-my-pi/pi-tui/thinking";
import type { ModelBinding } from "../models/controller";
import systemPrompt from "../prompts/chat-persona.md" with { type: "text" };
import dispatchDescription from "../prompts/tool-dispatch-to-main.md" with { type: "text" };

const dispatchTool: Tool = {
	name: "dispatch_to_main",
	description: dispatchDescription.trim(),
	parameters: type({ task: "string" }),
	strict: true,
};

function visibleText(content: AssistantMessage["content"] | string): string {
	if (typeof content === "string") return content.trim();
	return content
		.flatMap(block => (block.type === "text" ? [block.text] : []))
		.join("\n")
		.trim();
}

function assistantForHistory(message: AssistantMessage, text: string): AssistantMessage {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		api: message.api,
		provider: message.provider,
		model: message.model,
		usage: message.usage,
		stopReason: "stop",
		timestamp: message.timestamp,
	};
}

function chatHistory(history: readonly Message[]): Message[] {
	const messages: Message[] = [];
	for (const message of history) {
		if (message.role === "user" && !message.synthetic) {
			const text = visibleText(message.content);
			if (text) messages.push({ role: "user", content: text, timestamp: message.timestamp });
		} else if (message.role === "assistant") {
			const text = visibleText(message.content);
			if (text) messages.push(assistantForHistory(message, text));
		}
	}
	return messages;
}

function readDispatch(response: AssistantMessage): string | undefined {
	if (response.stopReason !== "toolUse") return undefined;
	const calls = response.content.filter(block => block.type === "toolCall");
	const call = calls[0];
	if (calls.length !== 1 || !call || call.name !== dispatchTool.name) return undefined;
	const args = call.arguments;
	if (!args || typeof args !== "object" || Object.keys(args).length !== 1 || !Object.hasOwn(args, "task"))
		return undefined;
	const task = typeof args.task === "string" ? args.task.trim() : "";
	return task && task.length <= 4_000 ? task : undefined;
}

export async function runChatPersona(
	binding: ModelBinding,
	input: { history: readonly Message[]; text: string; dispatch?: boolean; signal?: AbortSignal },
): Promise<{ assistant: AssistantMessage; replyText: string; task?: string }> {
	input.signal?.throwIfAborted();
	const text = input.text.trim();
	if (!text) throw new Error("聊天内容不能为空");
	const messages = chatHistory(input.history);
	messages.push({ role: "user", content: text, timestamp: Date.now() });
	const response = await completeSimple(
		binding.model,
		{ systemPrompt: [systemPrompt.trim()], messages, tools: input.dispatch ? [dispatchTool] : undefined },
		{
			apiKey: binding.apiKey,
			reasoning: parseEffort(binding.effort),
			disableReasoning: binding.effort === "off",
			hideThinkingSummary: true,
			signal: input.signal,
		},
	);
	input.signal?.throwIfAborted();
	if (response.stopReason === "aborted") throw new Error("聊天已停止");
	if (response.stopReason === "error") throw new Error("聊天模型调用失败，请检查模型连接后重试");
	const task = input.dispatch ? readDispatch(response) : undefined;
	const replyText = visibleText(response.content);
	if (!replyText && !task) throw new Error("聊天模型没有给出可显示的回复，也没有给出有效的任务");
	return { assistant: assistantForHistory(response, replyText), replyText, task };
}
