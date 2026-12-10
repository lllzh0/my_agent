import { applyTextFileConvention, detectLineEnding, stripBom } from "@oh-my-pi/pi-coding-agent/edit/normalize";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { EditTool, replaceEditSchema } from "@oh-my-pi/pi-coding-agent/edit";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent/sdk";
import { Type } from "@oh-my-pi/omptype/typebox";
import { MAX_PROJECT_MEMORY_CHARS } from "@z9t/workflow-ui-protocol";
import { toolWireSchema } from "@oh-my-pi/pi-ai";
import { TemporaryTools } from "./temporary-tools";
import { PROJECT_MEMORY_TOOL, TOOL_ACCESS_NAME } from "./tool-catalog";
import requestToolDescription from "../prompts/tool-request-tool.md" with { type: "text" };
import requestSkillDescription from "../prompts/tool-request-skill.md" with { type: "text" };
import requestMcpDescription from "../prompts/tool-request-mcp.md" with { type: "text" };
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { RunState } from "./state";
import type { Change } from "../changes/journal";
import { digest, redact } from "../storage";
import { changePreview } from "../changes/preview";
import { contained } from "../policy/paths";
import { resourceDisabled } from "./resources";
import { toolDescriptions } from "./tool-prompts";
import { productUIFromExtensionContext } from "../control/interactions";
import readDescription from "../prompts/tool-read.md" with { type: "text" };
import mcpListDescription from "../prompts/tool-mcp-list.md" with { type: "text" };
import mcpCallDescription from "../prompts/tool-mcp-call.md" with { type: "text" };
import sourceImportDescription from "../prompts/tool-import-mcp-source.md" with { type: "text" };
import sourceReadDescription from "../prompts/tool-read-source.md" with { type: "text" };
import sourceSearchDescription from "../prompts/tool-search-source.md" with { type: "text" };
import lsDescription from "../prompts/tool-ls.md" with { type: "text" };
import { readCodeText } from "../code-mode/read-text";
import { codeRunTool } from "../code-mode/tool";
import { Search } from "../search/search";
import { Text } from "@oh-my-pi/pi-tui";
import { formatCommandOutput, formatCommandResult, type CommandResultDetails } from "../tui/command-result";
import { formatPreviewText } from "../tui/operation-preview";
import memoryDescription from "../prompts/tool-project-memory.md" with { type: "text" };

export const result = (value: unknown) => ({
	content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
	details: {},
});

const renderCommandResult: ToolDefinition["renderResult"] = (output, options) => {
	const details = output.details as CommandResultDetails | undefined;
	const text = details?.job
		? formatCommandResult(details.job, options.expanded, details.logPage)
		: formatCommandOutput(
				output.content
					.filter(item => item.type === "text")
					.map(item => item.text)
					.join("\n"),
				options.expanded,
			);
	return new Text(text, 0, 0);
};

/** Keep retained tool handles and child sessions subject to the same human switch. */
export function withResourceSwitch(tool: ToolDefinition, state: RunState): ToolDefinition {
	return {
		...tool,
		async execute(...args) {
			if (resourceDisabled(state.config, `tool:${tool.name}`) && !state.toolAccess?.allows(tool.name, args[1]))
				throw new Error(`工具已由用户关闭：${tool.name}；可通过 request_tool 申请临时使用。`);
			const sessionId = state.sessionId;
			const output = await tool.execute(...args);
			state.toolAccess?.recordJob(sessionId, tool.name, output);
			return output;
		},
	};
}

// Native file tools interpret URI, selector, wildcard and multi-path syntax.
// Resolve only plain paths so their eventual target matches our policy check.
function plainPath(value: string): string {
	const suffix = process.platform === "win32" && /^[a-z]:[/\\]/i.test(value) ? value.slice(2) : value;
	if ([";", ":", "[", "]", "*", "?", "\0", "\r", "\n"].some(character => suffix.includes(character)))
		throw new Error("文件工具只接受普通路径；行范围请使用 offset 和 limit，不接受内联选择器或通配符。");
	return value;
}

export function productTools(state: RunState, context: ToolSession, includeCodeMode = false): ToolDefinition[] {
	const tools: ToolDefinition[] = [];
	const pi: Pick<ExtensionAPI, "registerTool"> = {
		registerTool(tool) {
			// Schemas remain attached to each heterogeneous definition; OMP validates
			// their arguments before dispatching these callbacks.
			tools.push({ ...tool, loadMode: "essential" } as unknown as ToolDefinition);
		},
	};
	const { policy } = state;

	const pendingFiles = new Map<string, { revision: number; signal?: AbortSignal; before: string | null }>();
	const captureFile = async (
		target: string,
		signal: AbortSignal | undefined,
		before: string | null,
		operation: () => Promise<AgentToolResult<object>>,
	): Promise<AgentToolResult<object>> => {
		state.team?.cases?.assertWriteAllowed(target);
		const revision = policy.revision;
		let observed: Change | undefined;
		const output = await state.journal.capture(
			state.turn,
			target,
			async () => {
				policy.assertCurrent(revision);
				signal?.throwIfAborted();
				state.team?.cases?.assertWriteAllowed(target);
				pendingFiles.set(target, { revision, signal, before });
				try {
					return await operation();
				} finally {
					pendingFiles.delete(target);
				}
			},
			change => {
				observed = change;
			},
		);
		if (output.isError || !observed || observed.after === null) return output;
		const relativePath = contained(state.cwd, observed.path)
			? path.relative(state.cwd, observed.path).split(path.sep).join("/")
			: undefined;
		const preview =
			observed.before === null && observed.after === ""
				? undefined
				: changePreview(observed.path, observed.before, observed.after);
		const diff = preview && String(redact(preview.previewTruncated ? `${preview.diff}\n…（已截断）` : preview.diff));
		return {
			...output,
			details: {
				...output.details,
				fileChange: {
					kind: observed.before === null ? "added" : "modified",
					path: observed.path,
					relativePath,
					...(diff ? { diff } : {}),
				},
			},
		};
	};
	if (state.ui)
		pi.registerTool({
			name: PROJECT_MEMORY_TOOL,
			label: "本机项目记忆",
			description: memoryDescription,
			parameters: Type.Object({
				operation: Type.Union([Type.Literal("search"), Type.Literal("suggest")]),
				query: Type.Optional(Type.String({ minLength: 1, maxLength: 240 })),
				text: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_PROJECT_MEMORY_CHARS })),
			}),
			async execute(_id, input, signal) {
				const memory = state.projectMemory;
				if (input.operation === "search") {
					if (!input.query?.trim()) throw new Error("搜索项目记忆需要关键词");
					return result(await memory.recall(input.query));
				}
				if (!input.text?.trim()) throw new Error("请提供要建议保存的项目经验");
				const source = { sessionId: state.sessionId, presetId: state.preset?.id ?? "legacy" };
				const revision = policy.revision;
				const checkWrite = () => {
					signal?.throwIfAborted();
					policy.assertCurrent(revision);
					policy.checkMode({ tool: PROJECT_MEMORY_TOOL, kind: "write", target: memory.file });
				};
				checkWrite();
				return result({ status: await memory.suggest(input.text, source, checkWrite, signal) });
			},
		});
	pi.registerTool({
		name: "mcp_list",
		label: "MCP 服务与工具",
		description: mcpListDescription,
		parameters: Type.Object({ server: Type.Optional(Type.String()) }),
		async execute(_id, input, signal) {
			return result(
				input.server && state.mcpAccess
					? await state.mcpAccess.discover(input.server, "查看已登记服务的工具目录", signal)
					: await state.mcp.list(input.server, signal),
			);
		},
	});
	pi.registerTool({
		name: "mcp_call",
		label: "调用 MCP 工具",
		description: mcpCallDescription,
		parameters: Type.Object({
			server: Type.String(),
			tool: Type.String(),
			arguments: Type.Record(Type.String(), Type.Unknown()),
		}),
		async execute(_id, input, signal) {
			return result(
				state.mcpAccess
					? await state.mcpAccess.call(
							input.server,
							input.tool,
							input.arguments,
							"调用已登记服务的指定工具",
							signal,
						)
					: await state.mcp.call(input.server, input.tool, input.arguments, signal),
			);
		},
	});
	pi.registerTool({
		name: "import_mcp_source",
		label: "保存 MCP 研究来源",
		description: sourceImportDescription,
		parameters: Type.Object({ resultId: Type.String() }, { additionalProperties: false }),
		approval: "read",
		async execute(_id, input, signal) {
			await policy.authorize(
				{ tool: "import_mcp_source", kind: "read", target: state.cwd, parameters: { resultId: input.resultId } },
				signal,
			);
			return result(await state.research.importMcpSource(input.resultId, signal));
		},
	});
	// The native client bridge receives the final text after replacement. Check
	// that result before disk IO so an edit cannot outgrow its recovery snapshot.
	const fileBridge: ClientBridge = {
		capabilities: { writeTextFile: true },
		async writeTextFile({ path, content }) {
			if (Buffer.byteLength(content) > 1_000_000 || content.includes("\0"))
				throw new Error("直接文件修改只支持 1MB 以下的文本内容");
			const target = plainPath(await policy.resolvePath(plainPath(path), "write"));
			const pending = pendingFiles.get(target);
			if (!pending) throw new Error("文件写入缺少当前操作的批准记录");
			policy.assertCurrent(pending.revision);
			pending.signal?.throwIfAborted();
			policy.checkMode({ tool: "file", kind: "write", target });
			if ((await state.journal.inspect(target)) !== pending.before)
				throw new Error("文件在预览后发生变化，未写入；请重新读取并批准当前修改。");
			policy.assertCurrent(pending.revision);
			pending.signal?.throwIfAborted();
			state.team?.cases?.assertWriteAllowed(target);
			await Bun.write(target, content);
		},
	};
	const fileContext: ToolSession = { ...context, getClientBridge: () => fileBridge };
	const read = new ReadTool(fileContext);
	const write = new WriteTool(fileContext);
	const edit = new EditTool(fileContext, "replace");
	const readParameters = Type.Object({
		path: Type.String(),
		offset: Type.Optional(Type.Integer({ minimum: 1 })),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000 })),
	});
	const readTool = (workspaceOnly = false): ToolDefinition<typeof readParameters> => ({
		name: "read",
		label: "读取文件",
		description: readDescription,
		parameters: readParameters,
		approval: "read",
		async execute(id, input, signal, update) {
			const path = plainPath(await policy.resolvePath(plainPath(input.path), "read", workspaceOnly));
			await policy.authorize({ tool: "read", kind: "read", target: path }, signal);
			if (workspaceOnly) return result(await readCodeText(path, input.offset, input.limit, signal));
			await fs.stat(path);
			signal?.throwIfAborted();
			const start = input.offset ?? 1;
			const selector =
				input.offset !== undefined || input.limit !== undefined
					? `:${start}-${start + (input.limit ?? 200) - 1}`
					: "";
			const output = await read.execute(id, { path: path + selector }, signal, update);
			for (const entry of state.resources.entries)
				if (entry.kind === "skill" && entry.path === path) entry.bodyLoaded = true;
			return output;
		},
	});
	pi.registerTool(readTool());
	pi.registerTool({
		name: "write",
		label: "写入文件",
		description: write.description,
		parameters: Type.Object({ path: Type.String(), content: Type.String() }),
		approval: "write",
		async execute(id, input, signal, update) {
			if (Buffer.byteLength(input.content) > 1_000_000 || input.content.includes("\0"))
				throw new Error("直接文件修改只支持 1MB 以下的文本内容");
			const path = plainPath(await policy.resolvePath(plainPath(input.path), "write"));
			const revision = policy.revision;
			const before = await state.journal.inspect(path);
			const content = applyTextFileConvention(
				input.content,
				before === null
					? undefined
					: {
							bom: stripBom(before).bom.length > 0,
							crlf: detectLineEnding(before) === "\r\n",
						},
			).text;
			if (Buffer.byteLength(content) > 1_000_000) throw new Error("直接文件修改只支持 1MB 以下的文本内容");
			await policy.authorize(
				{
					tool: "write",
					kind: "write",
					target: path,
					parameters: {
						contentHash: digest(content),
						beforeHash: before === null ? null : digest(before),
						...changePreview(path, before, content),
					},
				},
				signal,
			);
			policy.assertCurrent(revision);
			return captureFile(path, signal, before, () => write.execute(id, { path, content }, signal, update));
		},
	});
	pi.registerTool({
		name: "edit",
		label: "编辑文件",
		description: edit.description,
		parameters: replaceEditSchema,
		approval: "write",
		async execute(id, input, signal, update) {
			if (Buffer.byteLength(input.new_string) > 1_000_000 || input.new_string.includes("\0"))
				throw new Error("直接文件修改只支持 1MB 以下的文本内容");
			const path = plainPath(await policy.resolvePath(plainPath(input.path), "write"));
			const revision = policy.revision;
			const before = await state.journal.inspect(path);
			await policy.authorize(
				{
					tool: "edit",
					kind: "write",
					target: path,
					parameters: {
						editsHash: digest(JSON.stringify(input)),
						beforeHash: before === null ? null : digest(before),
						...changePreview(path, input.old_string, input.new_string, true),
						replaceAll: input.replace_all === true,
					},
				},
				signal,
			);
			policy.assertCurrent(revision);
			return captureFile(path, signal, before, () => edit.execute(id, { ...input, path }, signal, update));
		},
	});
	pi.registerTool({
		name: "bash",
		label: "运行命令",
		description: toolDescriptions.description0,
		parameters: Type.Object({
			command: Type.String(),
			background: Type.Optional(Type.Boolean()),
			gitWrite: Type.Optional(Type.Boolean()),
			timeout: Type.Optional(Type.Number({ minimum: 1, maximum: 1200 })),
		}),
		async execute(_id, input, signal) {
			const job = await state.jobs.start(input.command, {
				timeoutMs: (input.timeout ?? 120) * 1000,
				signal: input.background ? undefined : signal,
				startSignal: signal,
				gitWrite: input.gitWrite,
			});
			const completed = input.background ? job : await state.jobs.wait(job.id);
			return { ...result(completed), details: { job: completed } };
		},
		renderResult: renderCommandResult,
	});
	const searchFields = {
		path: Type.Optional(Type.String()),
		glob: Type.Optional(Type.String()),
		gitignore: Type.Optional(Type.Boolean()),
		hidden: Type.Optional(Type.Boolean()),
		offset: Type.Optional(Type.Integer({ minimum: 0 })),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
	};
	const searchTool = (name: "grep" | "find", workspaceOnly = false) => {
		const parameters = Type.Object({
			...searchFields,
			pattern: name === "grep" ? Type.String() : Type.Optional(Type.String()),
			literal: Type.Optional(Type.Boolean()),
			ignoreCase: Type.Optional(Type.Boolean()),
		});
		const search = new Search(policy, workspaceOnly);
		return {
			name,
			label: name === "grep" ? "搜索文件内容" : "查找文件",
			description: name === "grep" ? toolDescriptions.grep : toolDescriptions.find,
			parameters,
			approval: "read",
			async execute(_id, input, signal) {
				if (workspaceOnly) await policy.resolvePath(input.path ?? ".", "read", true);
				await policy.authorize({ tool: name, kind: "read", target: input.path ?? "." }, signal);
				return result(
					name === "grep"
						? await search.grep({ ...input, pattern: input.pattern ?? "" }, signal)
						: await search.find(input, signal),
				);
			},
		} satisfies ToolDefinition<typeof parameters>;
	};
	pi.registerTool(searchTool("grep"));
	pi.registerTool(searchTool("find"));
	if (includeCodeMode)
		pi.registerTool(
			codeRunTool(state, [
				readTool(true),
				searchTool("grep", true),
				searchTool("find", true),
			] as unknown as ToolDefinition[]),
		);
	pi.registerTool({
		name: "ls",
		label: "目录列表",
		description: lsDescription,
		parameters: Type.Object({
			path: Type.Optional(Type.String()),
			offset: Type.Optional(Type.Integer({ minimum: 0 })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
		}),
		approval: "read",
		async execute(_id, input, signal) {
			const root = await policy.resolvePath(input.path ?? ".", "read");
			await policy.authorize({ tool: "ls", kind: "read", target: root }, signal);
			const entries: string[] = [];
			let skipped = 0;
			for (const entry of await fs.readdir(root, { withFileTypes: true })) {
				signal?.throwIfAborted();
				try {
					await policy.resolvePath(path.join(root, entry.name), "read");
					entries.push(entry.name + (entry.isDirectory() ? "/" : ""));
				} catch {
					skipped++;
				}
			}
			entries.sort();
			const offset = input.offset ?? 0;
			const limit = input.limit ?? 200;
			const nextOffset = offset + limit < entries.length ? offset + limit : null;
			return result({
				path: root,
				entries: entries.slice(offset, offset + limit),
				skipped,
				complete: nextOffset === null && skipped === 0,
				truncated: nextOffset !== null || skipped > 0,
				nextOffset,
				totalEntries: entries.length,
			});
		},
	});
	pi.registerTool({
		name: "web_search",
		label: "联网搜索",
		description: toolDescriptions.description1,
		parameters: Type.Object({ query: Type.String() }),
		async execute(_id, input, signal) {
			await policy.authorize(
				{
					tool: "web_search",
					kind: "network",
					target: "https://api.tavily.com/search",
					parameters: { query: input.query },
				},
				signal,
			);
			return result(await state.research.search(input.query, signal));
		},
	});
	pi.registerTool({
		name: "web_fetch",
		label: "读取网页",
		description: toolDescriptions.description2,
		parameters: Type.Object({ url: Type.String() }),
		async execute(_id, input, signal) {
			await policy.authorize({ tool: "web_fetch", kind: "network", target: input.url }, signal);
			return result(await state.research.fetch(input.url, signal));
		},
	});
	pi.registerTool({
		name: "read_document",
		label: "读取资料",
		description: toolDescriptions.description3,
		parameters: Type.Object({ path: Type.String() }),
		async execute(_id, input, signal) {
			const path = await policy.resolvePath(input.path, "read");
			await policy.authorize({ tool: "read_document", kind: "read", target: path }, signal);
			return result(await state.research.document(path, signal));
		},
	});
	for (const name of ["read_source", "search_source"] as const)
		pi.registerTool({
			name,
			label: name === "read_source" ? "继续读取资料" : "检索已存资料",
			description: name === "read_source" ? sourceReadDescription : sourceSearchDescription,
			parameters: Type.Object({
				sourceId: Type.String(),
				query: name === "search_source" ? Type.String() : Type.Optional(Type.String()),
				offset: Type.Optional(Type.Integer({ minimum: 1 })),
				limit: Type.Optional(Type.Integer({ minimum: 1, maximum: name === "read_source" ? 12000 : 100 })),
				page: Type.Optional(Type.Integer({ minimum: 1 })),
				ignoreCase: Type.Optional(Type.Boolean()),
			}),
			approval: "read",
			async execute(_id, input, signal) {
				const options = { ...input, signal };
				const source =
					name === "read_source"
						? await state.research.readSource(input.sourceId, options)
						: await state.research.searchSource(input.sourceId, input.query ?? "", options);
				await policy.authorize(
					{
						tool: name,
						kind: "read",
						target: source.path ?? state.cwd,
						parameters: { sourceId: input.sourceId, offset: input.offset, page: input.page },
					},
					signal,
				);
				return result(source);
			},
		});
	pi.registerTool({
		name: "write_report",
		label: "保存研究报告",
		description: toolDescriptions.description4,
		parameters: Type.Object({
			path: Type.String(),
			claims: Type.Array(
				Type.Object({
					text: Type.String(),
					sourceIds: Type.Array(Type.String()),
					inference: Type.Optional(Type.Boolean()),
				}),
			),
		}),
		async execute(id, input, signal, update) {
			const content = state.research.report(input.claims);
			const path = plainPath(await policy.resolvePath(plainPath(input.path), "write"));
			const revision = policy.revision;
			const before = await state.journal.inspect(path);
			await policy.authorize(
				{
					tool: "write_report",
					kind: "write",
					target: path,
					parameters: {
						contentHash: digest(content),
						beforeHash: before === null ? null : digest(before),
						...changePreview(path, before, content),
					},
				},
				signal,
			);
			policy.assertCurrent(revision);
			return captureFile(path, signal, before, () => write.execute(id, { path, content }, signal, update));
		},
	});
	pi.registerTool({
		name: "task_list",
		label: "任务列表",
		description: toolDescriptions.description5,
		parameters: Type.Object({ titles: Type.Optional(Type.Array(Type.String())) }),
		async execute(_id, input) {
			if (input.titles) await state.workflow.replace(input.titles);
			return result(state.workflow.tasks);
		},
	});
	pi.registerTool({
		name: "task_update",
		label: "更新进度",
		description: toolDescriptions.description6,
		parameters: Type.Object({
			index: Type.Number(),
			status: Type.Union([
				Type.Literal("pending"),
				Type.Literal("in_progress"),
				Type.Literal("completed"),
				Type.Literal("blocked"),
			]),
			evidence: Type.Optional(Type.String()),
		}),
		async execute(_id, input) {
			await state.workflow.update(input.index, input.status, input.evidence);
			return result(state.workflow.tasks);
		},
	});
	pi.registerTool({
		name: "ask_user",
		label: "询问用户",
		description: toolDescriptions.description7,
		parameters: Type.Object({ question: Type.String(), options: Type.Optional(Type.Array(Type.String())) }),
		async execute(_id, input, signal, _update, ctx: ExtensionContext) {
			const ui = state.ui ?? (ctx.hasUI ? productUIFromExtensionContext(ctx) : undefined);
			if (!ui) throw new Error("需要用户回答；当前非交互模式无法继续该问题");
			const answer = await ui.askQuestion(
				{ question: input.question, options: input.options },
				signal ?? new AbortController().signal,
			);
			if (answer.status !== "answered") throw new Error("问题未获回答，不能推定批准");
			return result(answer.value);
		},
	});
	pi.registerTool({
		name: "job_output",
		label: "后台输出",
		description: toolDescriptions.description8,
		parameters: Type.Object({ id: Type.String(), cursor: Type.Optional(Type.Number()) }),
		async execute(_id, input) {
			const output = state.jobs.output(input.id, input.cursor);
			const job = state.jobs.list().find(job => job.id === input.id);
			return {
				...result(output),
				details: {
					job: job && { ...job, log: output.text },
					logPage: { cursor: output.cursor, truncated: output.truncated },
				},
			};
		},
		renderResult: renderCommandResult,
	});
	pi.registerTool({
		name: "job_stop",
		label: "停止后台任务",
		description: toolDescriptions.description9,
		parameters: Type.Object({ id: Type.String() }),
		async execute(_id, input) {
			await state.jobs.stop(input.id);
			const jobs = state.jobs.list();
			const job = jobs.find(job => job.id === input.id);
			const visible =
				resourceDisabled(state.config, "tool:job_stop") && !state.toolAccess?.allows("job_stop")
					? jobs.filter(entry => entry.id === input.id)
					: jobs;
			return { ...result(visible), details: { job: job && { ...job, log: state.jobs.output(input.id).text } } };
		},
		renderResult: renderCommandResult,
	});
	state.toolAccess ??= new TemporaryTools(state, tools, state.access);
	pi.registerTool({
		name: TOOL_ACCESS_NAME,
		label: "申请临时使用工具",
		description: requestToolDescription,
		parameters: Type.Object({
			tool: Type.Optional(Type.String()),
			reason: Type.Optional(Type.String()),
			arguments: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
		}),
		approval: "read",
		async execute(id, input, signal, update, ctx) {
			signal?.throwIfAborted();
			const access = state.toolAccess!;
			if (!input.tool) {
				if (input.arguments !== undefined) throw new Error("提交调用时必须指定 tool。");
				return result(access.list().map(({ parameters: _parameters, description: _description, ...item }) => item));
			}
			if (input.arguments === undefined) {
				const tool = access.list().find(item => item.name === input.tool);
				if (!tool) throw new Error("此工具不在可申请的产品工具范围内。");
				return result({ ...tool, parameters: toolWireSchema(tool) });
			}
			if (!input.reason?.trim()) throw new Error("申请工具时必须说明 reason。");
			return access.execute(
				id,
				{ tool: input.tool, reason: input.reason, arguments: input.arguments },
				signal,
				update,
				ctx,
			);
		},
	});
	pi.registerTool({
		name: "request_skill",
		label: "申请临时加载技能",
		description: requestSkillDescription,
		parameters: Type.Object({
			name: Type.Optional(Type.String()),
			args: Type.Optional(Type.String()),
			reason: Type.Optional(Type.String()),
		}),
		approval: "read",
		async execute(_id, input, signal) {
			if (!state.skillAccess) return result([]);
			if (!input.name)
				return result(
					state.skillAccess
						.list()
						.filter(entry => !entry.hidden)
						.map(entry => ({ ...entry })),
				);
			if (!input.reason?.trim()) throw new Error("加载技能时必须说明 reason。");
			const candidate = state.skillAccess
				.list()
				.find(entry => entry.name === input.name && !entry.hidden && !entry.error);
			if (!candidate) throw new Error("技能不在可供模型申请的已登记清单中。");
			const built = await state.skillAccess.load(input.name, input.args ?? "", input.reason, signal);
			return { ...result(built.message), details: { skill: input.name } };
		},
		renderResult(output, options) {
			if (options.expanded)
				return new Text(
					formatPreviewText(
						output.content
							.filter(item => item.type === "text")
							.map(item => item.text)
							.join("\n"),
					),
					0,
					0,
				);
			return new Text("技能内容已加载；已载入聊天的内容不会因撤销删除。", 0, 0);
		},
	});
	pi.registerTool({
		name: "request_mcp",
		label: "申请临时使用 MCP",
		description: requestMcpDescription,
		parameters: Type.Object({
			server: Type.Optional(Type.String()),
			tool: Type.Optional(Type.String()),
			arguments: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
			reason: Type.Optional(Type.String()),
		}),
		approval: "read",
		async execute(id, input, signal, update, ctx) {
			if (!state.mcpAccess) return result([]);
			if (!input.server) {
				if (input.tool || input.arguments) throw new Error("提交 MCP 调用时必须指定 server。");
				return result(state.mcpAccess.list());
			}
			if (!input.reason?.trim()) throw new Error("申请 MCP 时必须说明 reason。");
			if (!state.mcpAccess.available(input.server)) throw new Error("MCP 服务不在有效的已登记候选中。");
			if (input.tool && input.arguments === undefined) throw new Error("调用 MCP 工具时必须提交 arguments。");
			return state.toolAccess!.execute(
				id,
				{
					tool: input.tool ? "mcp_call" : "mcp_list",
					reason: input.reason,
					arguments: input.tool
						? { server: input.server, tool: input.tool, arguments: input.arguments }
						: { server: input.server },
				},
				signal,
				update,
				ctx,
			);
		},
	});
	return tools.map(tool => withResourceSwitch(tool, state));
}
