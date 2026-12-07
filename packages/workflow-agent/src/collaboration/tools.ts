import { CLI_THINKING_LEVELS, type ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import { Type } from "@oh-my-pi/omptype/typebox";
import type { ExtensionAPI, ToolDefinition } from "@oh-my-pi/pi-coding-agent/sdk";
import type { RunState } from "../runtime/state";
import { result, withResourceSwitch } from "../runtime/tools";
import { assignmentContractSchema } from "./reports";
import descriptions from "../prompts/collaboration/tools.md" with { type: "text" };

// Tool descriptions are static assets, separated here without building prompts in code.
const description = (tag: string): string => {
	const match = descriptions.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
	if (!match) throw new Error(`缺少协作工具说明 ${tag}`);
	return match[1];
};

export const COLLABORATION_TOOL_NAMES = [
	"team_spawn",
	"team_send",
	"team_read",
	"team_wait",
	"team_cancel",
	"team_case",
] as const;

export function collaborationTools(state: RunState, actor = "root"): ToolDefinition[] {
	const tools: ToolDefinition[] = [];
	const api: Pick<ExtensionAPI, "registerTool"> = {
		registerTool(tool) {
			tools.push({ ...tool, loadMode: "essential" } as unknown as ToolDefinition);
		},
	};
	const controller = () => {
		if (state.light || !state.team) throw new Error("当前模式没有多角色协作");
		return state.team;
	};
	api.registerTool({
		name: "team_spawn",
		label: "分派协作角色",
		description: description("spawn"),
		parameters: Type.Object({
			role: Type.String(),
			name: Type.String(),
			task: Type.String(),
			contract: Type.Optional(assignmentContractSchema),
			model: Type.Optional(Type.String()),
			effort: Type.Optional(
				Type.Union(
					CLI_THINKING_LEVELS.map(effort => Type.Literal(effort)),
					{
						description: "可选思考强度，须由所选模型支持。省略时继承主模型或使用新模型的默认值。",
					},
				),
			),
		}),
		async execute(_id, input, signal) {
			signal?.throwIfAborted();
			return result(
				controller().spawn(
					actor,
					{ ...input, effort: input.effort as ConfiguredThinkingLevel | undefined },
					state.turn,
				),
			);
		},
	});
	api.registerTool({
		name: "team_send",
		label: "组内消息",
		description: description("send"),
		parameters: Type.Object({ to: Type.String(), text: Type.String() }),
		async execute(_id, input, signal) {
			signal?.throwIfAborted();
			controller().send(actor, input.to, input.text);
			return result({ delivered: true, to: input.to });
		},
	});
	api.registerTool({
		name: "team_read",
		label: "协作进度与结果",
		description: description("read"),
		parameters: Type.Object({
			id: Type.Optional(Type.String()),
			...(actor === "root" ? { archived: Type.Optional(Type.Boolean()) } : {}),
			offset: Type.Optional(Type.Integer({ minimum: 0 })),
			cursor: Type.Optional(Type.Integer({ minimum: 0 })),
			timeline: Type.Optional(Type.Boolean()),
			eventCursor: Type.Optional(Type.Integer({ minimum: 0 })),
		}),
		async execute(_id, input) {
			if (input.archived) {
				if (actor !== "root" || !input.id || input.timeline || input.eventCursor !== undefined)
					throw new Error("仅主会话可以通过明确的成员 ID 读取归档报告");
				return result(controller().store.member(input.id));
			}
			if (input.timeline) return result(controller().timeline(actor, input.id, input.eventCursor));
			if (input.eventCursor !== undefined) throw new Error("eventCursor 仅用于 timeline 查询");
			return result(controller().read(actor, input.id, input.offset, input.cursor));
		},
	});
	if (actor === "root")
		api.registerTool({
			name: "team_wait",
			label: "等待协作",
			description: description("wait"),
			parameters: Type.Object({
				ids: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 64, uniqueItems: true })),
				mode: Type.Optional(Type.Union([Type.Literal("any"), Type.Literal("all")])),
				cursor: Type.Optional(Type.String({ maxLength: 12000 })),
				timeoutMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 300000 })),
				includeEvidence: Type.Optional(Type.Boolean()),
			}),
			async execute(_id, input, signal) {
				return result(await controller().wait(actor, signal, input));
			},
		});
	if (actor === "root" || controller().actor(actor).role === "coordinator")
		api.registerTool({
			name: "team_cancel",
			label: "停止所选成员",
			description: description("cancel"),
			parameters: Type.Object({ id: Type.String() }),
			async execute(_id, input, signal) {
				signal?.throwIfAborted();
				return result(await controller().cancelMember(actor, input.id));
			},
		});
	api.registerTool({
		name: "team_case",
		label: "提交与裁决分歧",
		description: description("case"),
		parameters: Type.Object({
			action: Type.String(),
			caseId: Type.Optional(Type.String()),
			question: Type.Optional(Type.String()),
			parties: Type.Optional(Type.Array(Type.String())),
			scope: Type.Optional(Type.Array(Type.String())),
			claim: Type.Optional(Type.String()),
			basis: Type.Optional(Type.String()),
			counterexample: Type.Optional(Type.String()),
			changeIf: Type.Optional(Type.String()),
			evidence: Type.Optional(
				Type.Array(
					Type.Object({
						path: Type.Optional(Type.String()),
						sourceId: Type.Optional(Type.String()),
						offset: Type.Optional(Type.Integer({ minimum: 1 })),
						limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 6000 })),
					}),
				),
			),
		}),
		async execute(_id, input, signal) {
			const cases = controller().cases;
			if (!cases) throw new Error("裁决服务尚未初始化");
			if (input.action === "open") {
				if (!input.question || !input.parties) throw new Error("新建争议需要 question 和 parties");
				return result(await cases.open(actor, input.question, input.parties, input.scope ?? [], signal));
			}
			if (!input.caseId) throw new Error("需要 caseId");
			if (input.action === "read") return result(cases.read(actor, input.caseId));
			if (input.action === "decide") return result(await cases.decide(actor, input.caseId, signal));
			if (input.action === "submit") {
				if (!input.claim || !input.basis || !input.counterexample || !input.changeIf)
					throw new Error("陈述需要 claim、basis、counterexample 和 changeIf");
				return result(
					await cases.submit(
						actor,
						input.caseId,
						{
							claim: input.claim,
							basis: input.basis,
							counterexample: input.counterexample,
							changeIf: input.changeIf,
							evidence: input.evidence,
						},
						signal,
					),
				);
			}
			throw new Error("action 应为 open、read、submit 或 decide");
		},
	});
	return tools.map(tool => withResourceSwitch(tool, state));
}
