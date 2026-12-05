import type { RuntimeActivity } from "@my-agent/workflow-ui-protocol";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";

type ToolActivity = Extract<RuntimeActivity, { kind: "tool" }>;

/** Tracks observed SDK events for the current GUI runtime only. */
export class RuntimeActivityTracker {
	#generation?: number;
	#current?: RuntimeActivity;
	readonly #tools = new Map<string, ToolActivity>();

	get(generation: number): RuntimeActivity | undefined {
		return this.#generation === generation ? this.#current : undefined;
	}

	observe(event: AgentSessionEvent, generation: number, now: number): boolean {
		if (this.#generation !== generation) {
			this.#generation = generation;
			this.#current = undefined;
			this.#tools.clear();
		}
		const previous = this.#current;
		switch (event.type) {
			case "agent_start":
				this.#tools.clear();
				this.#current = { kind: "preparing", since: now };
				break;
			case "turn_start":
				if (!this.#tools.size && previous?.kind !== "model") {
					this.#current = {
						kind: "model",
						since: now,
						...(previous?.kind === "preparing" && previous.lastTool ? { lastTool: previous.lastTool } : {}),
					};
				}
				break;
			case "agent_end":
				this.#tools.clear();
				if (event.isTerminal !== false || previous?.kind !== "retry") this.#current = undefined;
				break;
			case "auto_retry_start":
				this.#current = { kind: "retry", since: now };
				break;
			case "auto_retry_end":
				if (previous?.kind === "retry")
					this.#current = event.success ? { kind: "preparing", since: now } : undefined;
				break;
			case "tool_execution_start":
				this.#tools.set(event.toolCallId, {
					kind: "tool",
					since: now,
					toolName: event.toolName,
					toolCallId: event.toolCallId,
				});
				this.#current = this.#tools.values().next().value;
				break;
			case "tool_execution_end":
				if (!this.#tools.delete(event.toolCallId)) break;
				this.#current = this.#tools.values().next().value ?? {
					kind: "preparing",
					since: now,
					lastTool: { name: event.toolName, failed: event.isError === true },
				};
				break;
			case "message_update": {
				if (!previous || this.#tools.size) break;
				const delta = event.assistantMessageEvent;
				if (delta.type === "thinking_delta" && delta.delta && previous.kind !== "thinking")
					this.#current = { kind: "thinking", since: now };
				if (delta.type === "text_delta" && delta.delta && previous.kind !== "reply")
					this.#current = { kind: "reply", since: now };
				break;
			}
			case "message_end":
				if (event.message.role === "assistant" && (previous?.kind === "reply" || previous?.kind === "thinking"))
					this.#current = { kind: "preparing", since: now };
				break;
		}
		return this.#current !== previous;
	}
}
