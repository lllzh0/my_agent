import * as path from "node:path";
import { validateToolArguments } from "@oh-my-pi/pi-ai";
import type { ToolDefinition } from "@oh-my-pi/pi-coding-agent/sdk";
import { Type } from "@oh-my-pi/omptype/typebox";
import { Text } from "@oh-my-pi/pi-tui";
import { truncateHeadBytes } from "@oh-my-pi/pi-tui/tools/streaming-output";
import type { RunState } from "../runtime/state";
import type { FindResult, GrepResult } from "../search/search";
import { redact } from "../storage";
import { CODE_RUN_TOOL, codeMode, codeTools, codeRunSteps, codeRunTitle } from "./control";
import { MAX_AUTO_CODE_OUTPUT, runCode, type CodeRun } from "./runner";
import description from "../prompts/tool-code-run.md" with { type: "text" };

const parameters = Type.Object(
	{ script: Type.String({ minLength: 1, maxLength: 16_384 }) },
	{ additionalProperties: false },
);

type ScriptView = Pick<CodeRun, "calls" | "durationMs"> & Partial<Pick<CodeRun, "status">>;

export function codeRunTool(
	state: RunState,
	definitions: readonly ToolDefinition[],
): ToolDefinition<typeof parameters, ScriptView> {
	return {
		name: CODE_RUN_TOOL,
		label: "Code Mode 脚本",
		description,
		parameters,
		approval: "read",
		describeCall: () => ({ tool: { title: "Code Mode 脚本" } }),
		describeResult: output =>
			output.details?.calls
				? {
						tool: { title: codeRunTitle(output.details) },
						body: [
							new Text(
								[
									codeRunSteps(output.details),
									...output.content.flatMap(item => (item.type === "text" ? [item.text] : [])),
								]
									.filter(Boolean)
									.join("\n"),
								0,
								0,
							),
						],
					}
				: undefined,
		renderCall: () => new Text("Code Mode 脚本", 0, 0),
		renderResult(output, options) {
			const run = output.details;
			if (!run?.calls)
				return new Text(output.content.map(item => (item.type === "text" ? item.text : "")).join("\n"), 0, 0);
			return new Text(
				[
					codeRunTitle(run),
					...(options.expanded
						? [codeRunSteps(run), ...output.content.flatMap(item => (item.type === "text" ? [item.text] : []))]
						: []),
				]
					.filter(Boolean)
					.join("\n"),
				0,
				0,
			);
		},
		async execute(id, { script }, signal, update, context) {
			const mode = codeMode(state);
			if (!mode || mode === "off") throw new Error("当前会话的 Code Mode 未启用。");
			const sessionId = state.sessionId;
			const finishAuto = mode === "auto" ? state.codeMode!.beginAutoBatch(sessionId) : undefined;
			const turn = state.turn;
			const revision = state.policy.revision;
			const tools = codeTools(state);
			let emptyLookups = 0;
			const run = await runCode({
				script,
				outputLimit: finishAuto ? MAX_AUTO_CODE_OUTPUT : undefined,
				tools,
				signal,
				onProgress: details => update?.({ content: [], details }),
				async call(name, args, childSignal) {
					childSignal.throwIfAborted();
					if (
						state.sessionId !== sessionId ||
						state.turn !== turn ||
						codeMode(state) !== mode ||
						!codeTools(state).includes(name)
					)
						throw new Error("脚本所属的会话、轮次或工具权限已变化。");
					state.policy.assertCurrent(revision);
					const definition = definitions.find(tool => tool.name === name)!;
					const input = validateToolArguments(definition, { type: "toolCall", id, name, arguments: args });
					const reply = await definition.execute(id, input, childSignal, undefined, context);
					childSignal.throwIfAborted();
					const text = reply.content.flatMap(item => (item.type === "text" ? [item.text] : [])).join("\n");
					if (name === "read") return redact(text);
					const page = JSON.parse(text) as FindResult | GrepResult;
					if (page.matches.length === 0) emptyLookups++;
					return redact({ ...page, path: path.relative(state.cwd, page.path).split(path.sep).join("/") || "." });
				},
			});
			const { calls, durationMs } = run;
			const evidence = run.output ? String(redact(run.output)) : "";
			// Redaction can replace a short match with a longer marker.
			const evidenceClipped = mode === "auto" && Buffer.byteLength(evidence) > MAX_AUTO_CODE_OUTPUT;
			const output = evidenceClipped ? truncateHeadBytes(evidence, MAX_AUTO_CODE_OUTPUT).text : evidence;
			const status = evidenceClipped && run.status === "succeeded" ? "limited" : run.status;
			const details = { calls, durationMs, status };
			state.codeMode?.record(sessionId, details);
			const emptyDiscovery =
				emptyLookups > 0 && emptyLookups === calls.length && calls.every(call => call.status === "succeeded");
			const recovery = finishAuto?.({ ...run, status }, emptyDiscovery);
			const autoAdvice = finishAuto
				? recovery === "empty-discovery"
					? "这次查找没有匹配。可以修正范围后再做一次批处理，把查找和读取合进同一段脚本。"
					: recovery === "empty-failure"
						? "自动脚本尚未获得证据，本轮可以修正脚本一次。"
						: "自动脚本批次已结束。证据齐全时直接回答，有缺项时用普通工具补查。"
				: undefined;
			const lines = [
				codeRunTitle(details),
				run.error ? String(redact(run.error)) : undefined,
				evidenceClipped ? "脱敏后的脚本证据已截取到 4 KiB。" : undefined,
				autoAdvice,
				output,
			];
			return {
				content: [
					{
						type: "text",
						text: lines.filter(Boolean).join("\n"),
					},
				],
				details,
				isError: status === "failed" || status === "timed-out" || status === "cancelled",
			};
		},
	};
}
