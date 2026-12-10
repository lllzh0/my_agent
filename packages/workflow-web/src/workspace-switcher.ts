import type { SessionSummary, WorkspaceBrowseWire, WorkspaceFolderWire } from "@z9t/workflow-ui-protocol";
import { escapeHtml as esc } from "./markdown";

export function folderName(path: string): string {
	return (
		path
			.replace(/[\\/]+$/, "")
			.split(/[\\/]/)
			.at(-1) || path
	);
}

export function renderWorkspaceSwitcher(
	value: string,
	directory: WorkspaceBrowseWire | undefined,
	recent: WorkspaceFolderWire[],
	locked: boolean,
	loading: boolean,
	feedback: string | undefined,
): string {
	const disabled = locked || loading ? "disabled" : "";
	return `<h2>切换工作区</h2>
		<form id="workspace-form" class="workspace-path-form">
			<label for="workspace-path">本机目录</label>
			<input id="workspace-path" value="${esc(value)}" placeholder="粘贴完整路径" required ${disabled} />
			<div><button type="submit" value="open" class="primary" ${disabled}>打开工作区</button> <button type="submit" value="browse" ${disabled}>浏览目录</button></div>
		</form>
		${feedback ? `<p role="alert" class="notice notice-error">${esc(feedback)}</p>` : ""}
		${loading ? '<p role="status">正在读取或切换工作区…</p>' : ""}
		${
			directory
				? `<h3 class="workspace-current" title="${esc(directory.path)}">${esc(directory.path)}</h3>
		<ul class="workspace-links">${directory.parent ? `<li><button data-browse-workspace="${esc(directory.parent)}" ${disabled}>↑ 上一级</button></li>` : ""}
		${directory.directories.map(item => `<li><button data-browse-workspace="${esc(item.path)}" ${disabled}>${esc(item.name)} /</button></li>`).join("")}
		</ul>${directory.truncated ? '<p class="hint">目录条目较多，可粘贴完整路径以打开其他子目录。</p>' : ""}`
				: ""
		}
		${recent.length ? `<h3>最近工作区</h3><ul class="workspace-links">${recent.map(item => `<li><button data-workspace-open="${esc(item.path)}" ${disabled} title="${esc(item.path)}">${esc(item.name)}<small>${esc(item.path)}</small></button></li>`).join("")}</ul>` : ""}`;
}

export interface WorkspaceSessionGroup {
	loading: boolean;
	sessions?: SessionSummary[];
	error?: string;
}

export function renderWorkspaceGroups(
	workspaces: WorkspaceFolderWire[],
	cwd: string | undefined,
	open: ReadonlySet<string>,
	groups: ReadonlyMap<string, WorkspaceSessionGroup>,
	locked: boolean,
): string {
	const others = workspaces.filter(workspace => workspace.path !== cwd);
	if (!others.length) return "";
	const disabled = locked ? "disabled" : "";
	return `<div class="workspace-groups"><h2>其他工作区</h2><ul class="workspace-links">${others
		.map(item => {
			const expanded = open.has(item.path);
			const group = groups.get(item.path);
			return `<li><button type="button" data-workspace-group="${esc(item.path)}" aria-expanded="${expanded}" title="${esc(item.path)}" ${disabled}>${expanded ? "▾" : "▸"} ${esc(item.name)}</button>
		${
			expanded
				? `<div class="workspace-group-detail"><button type="button" data-workspace-open="${esc(item.path)}" ${disabled}>打开工作区</button>
		${group?.loading ? '<p role="status">正在读取会话…</p>' : ""}
		${group?.error ? `<p role="alert">${esc(group.error)}</p>` : ""}
		${group?.sessions?.length ? `<ul class="workspace-links">${group.sessions.map(session => `<li><button type="button" data-workspace-open="${esc(item.path)}" data-workspace-session="${esc(session.key.sessionId)}" data-workspace-preset="${esc(session.key.presetId)}" ${disabled}>${session.pinned ? "置顶 · " : ""}${esc(session.title)}<small>${esc(session.key.presetId)}</small></button></li>`).join("")}</ul>` : group?.sessions ? '<p class="hint">暂无会话</p>' : ""}
		</div>`
				: ""
		}</li>`;
		})
		.join("")}</ul></div>`;
}
