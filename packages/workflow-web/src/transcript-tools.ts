import type { JobSummary, TranscriptEntry } from "@z9t/workflow-ui-protocol";
import { escapeHtml as esc } from "./markdown";

interface ToolItem {
	first: TranscriptEntry;
	result?: TranscriptEntry;
}

interface JobControls {
	jobs?: readonly JobSummary[];
	canOpenLogs?: boolean;
}

interface TranscriptControls extends JobControls {
	showTrailingChanges?: boolean;
	fileActions?: boolean;
	workspacePath?: string;
}

type FileChange = NonNullable<NonNullable<TranscriptEntry["tool"]>["fileChange"]>;

const explorationLabels: Readonly<Record<string, string>> = {
	read: "读取",
	read_document: "读取",
	read_source: "读取",
	web_fetch: "读取",
	grep: "搜索",
	find: "搜索",
	search_source: "搜索",
	web_search: "搜索",
	ls: "列目录",
};

const actionLabels: Readonly<Record<string, string>> = {
	write: "写入文件",
	edit: "编辑文件",
	write_report: "保存报告",
	bash: "运行命令",
	code_run: "工具脚本",
};

const statusLabels: Readonly<Record<JobSummary["status"], string>> = {
	running: "运行中",
	succeeded: "成功",
	failed: "失败",
	cancelled: "已取消",
	timed_out: "已超时",
	interrupted: "已中断",
};

function toolName(item: ToolItem): string {
	return item.first.tool?.name ?? "工具";
}

function status(item: ToolItem): JobSummary["status"] | undefined {
	const tool = item.result?.tool ?? item.first.tool;
	return tool?.job?.status ?? (item.first.error || item.result?.error ? "failed" : tool?.status);
}

function pairTools(entries: readonly TranscriptEntry[]): ToolItem[] {
	const waiting = new Map<string, ToolItem>();
	const items: ToolItem[] = [];
	for (const entry of entries) {
		const key = entry.tool?.callId ? JSON.stringify([entry.tool.name, entry.tool.callId]) : undefined;
		const result = entry.id.endsWith(":result");
		const pair = result && key ? waiting.get(key) : undefined;
		if (pair && key) {
			pair.result = entry;
			waiting.delete(key);
			continue;
		}
		const item = { first: entry, ...(result ? { result: entry } : {}) };
		items.push(item);
		if (key && !result) waiting.set(key, item);
	}
	return items;
}

function renderItem(item: ToolItem, showHeading: boolean): string {
	const { first, result } = item;
	const outcome = status(item);
	const title = [toolName(item), result?.tool?.path ?? first.tool?.path, outcome && statusLabels[outcome]]
		.filter(Boolean)
		.join(" · ");
	const output = result ?? first;
	const text = `<pre class="entry-text">${esc(output.text)}</pre>${output.truncated ? '<span class="badge">已截断</span>' : ""}`;
	const body =
		showHeading && result
			? `<details data-tool-disclosure="result:${esc(result.id)}"><summary>${esc(title)}</summary>${text}</details>`
			: text;
	return `<article class="tool-item role-tool" data-entry-id="${esc(first.id)}" tabindex="-1">
		${showHeading && !result ? `<span>${esc(title)} · 结果尚未显示</span>` : ""}
		${result && result !== first ? `<div data-entry-id="${esc(result.id)}" tabindex="-1">${body}</div>` : body}
	</article>`;
}

function renderRow(items: ToolItem[], counts: Map<string, number>, controls: JobControls): string {
	const item = items[0]!;
	const grouped = counts.size > 0;
	const tool = item.result?.tool ?? item.first.tool;
	const recorded = tool?.job;
	const liveJob = recorded && controls.jobs?.find(job => job.id === recorded.id);
	const job = liveJob ?? recorded;
	const outcome = job?.status ?? status(item);
	const exit = typeof job?.exitCode === "number" ? `退出码 ${job.exitCode}` : "";
	const name = toolName(item);
	const summary = grouped
		? [...counts].map(([label, count]) => `${label} ${count} 次`).join(" · ")
		: [
				Object.hasOwn(actionLabels, name) ? actionLabels[name] : name,
				outcome ? statusLabels[outcome] : "结果尚未显示",
				exit,
				liveJob?.failureSummary || tool?.summary,
				recorded?.command ?? tool?.path ?? item.first.tool?.path,
			]
				.filter(Boolean)
				.join(" · ");
	const id = item.first.id;
	const log =
		liveJob && controls.canOpenLogs
			? `<button id="transcript-log-${esc(id)}" type="button" data-transcript-log="${esc(liveJob.id)}">查看日志</button>`
			: "";
	return `<div class="tool-row${!grouped && outcome && outcome !== "succeeded" && outcome !== "running" ? " tool-row-error" : ""}">
		<details data-tool-disclosure="group:${esc(id)}">
			<summary><span title="${esc(summary)}">${esc(summary)}</span></summary>
			${items.map(entry => renderItem(entry, grouped)).join("")}
		</details>${log}
	</div>`;
}

function completedFileChange(entry: TranscriptEntry): FileChange | undefined {
	if (entry.error || !entry.id.endsWith(":result") || entry.tool?.status !== "succeeded") return undefined;
	return entry.tool.fileChange;
}

function filePreviewPath(change: FileChange, controls: TranscriptControls): string | undefined {
	const { relativePath, path } = change;
	const { fileActions, workspacePath } = controls;
	if (!fileActions || !workspacePath || !relativePath || /[\p{Cc}:\\]/u.test(relativePath)) return undefined;
	if (relativePath.split("/").some(part => !part || part === "." || part === "..")) return undefined;
	const windows = /^[a-z]:[/\\]/i.test(workspacePath);
	const normalize = (value: string) => (windows ? value.replaceAll("\\", "/").toLowerCase() : value);
	const root = normalize(workspacePath).replace(/\/+$/, "");
	return normalize(path) === `${root}/${normalize(relativePath)}` ? relativePath : undefined;
}

function renderTurnChanges(changes: Map<string, FileChange>, id: string, controls: TranscriptControls): string {
	const items = [...changes.values()].map(change => {
		const path = esc(change.relativePath || change.path);
		const previewPath = filePreviewPath(change, controls);
		const preview = previewPath
			? `<button type="button" data-files-preview="${esc(previewPath)}" aria-label="预览 ${path}">预览</button>`
			: "";
		const diff = change.diff
			? `<details class="turn-change-diff" data-tool-disclosure="change-diff:${esc(JSON.stringify([id, change.path]))}">
				<summary>最近一次差异</summary>
				<pre>${esc(change.diff)}</pre>
			</details>`
			: "";
		return `<li><div class="turn-change-file">
			<span class="turn-change-kind" data-kind="${change.kind === "added" ? "added" : "modified"}">${change.kind === "added" ? "新增" : "修改"}</span>
			<code>${path}</code>
			${preview}
		</div>${diff}</li>`;
	});
	return `<details class="turn-changes" data-tool-disclosure="changes:${esc(id)}">
		<summary>本轮文件变更 · ${changes.size} 个</summary>
		<ul>${items.join("")}</ul>
	</details>`;
}

export function renderTranscript(
	entries: readonly TranscriptEntry[],
	renderMessage: (entry: TranscriptEntry) => string,
	controls: TranscriptControls = {},
): string {
	const rows: string[] = [];
	let tools: TranscriptEntry[] = [];
	const changes = new Map<string, FileChange>();
	let firstChangeId: string | undefined;
	function flushChanges(): void {
		if (firstChangeId !== undefined) rows.push(renderTurnChanges(changes, firstChangeId, controls));
		changes.clear();
		firstChangeId = undefined;
	}
	function flushTools(): void {
		let group: ToolItem[] = [];
		let counts = new Map<string, number>();
		for (const item of pairTools(tools)) {
			const name = toolName(item);
			const label = Object.hasOwn(explorationLabels, name) ? explorationLabels[name] : undefined;
			if (label && status(item) !== "failed" && (item.result !== item.first || item.first.tool?.callId)) {
				group.push(item);
				counts.set(label, (counts.get(label) ?? 0) + 1);
				continue;
			}
			if (group.length) rows.push(renderRow(group, counts, controls));
			group = [];
			counts = new Map();
			rows.push(renderRow([item], counts, controls));
		}
		if (group.length) rows.push(renderRow(group, counts, controls));
		tools = [];
	}
	for (const entry of entries) {
		if (entry.role === "tool") {
			tools.push(entry);
			const change = completedFileChange(entry);
			if (change) {
				firstChangeId ??= entry.id;
				const previous = changes.get(change.path);
				changes.set(change.path, {
					...previous,
					...change,
					kind: previous?.kind === "added" ? "added" : change.kind,
				});
			}
		} else {
			if (tools.length) flushTools();
			if (entry.role === "user") flushChanges();
			rows.push(renderMessage(entry));
		}
	}
	if (tools.length) flushTools();
	if (controls.showTrailingChanges !== false) flushChanges();
	return rows.join("");
}
