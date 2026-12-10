import { escapeHtml as esc } from "./markdown";

export interface WorkspaceFilesView {
	listing?: {
		path: string;
		entries: { path: string; name: string; kind: "directory" | "file" }[];
		truncated: boolean;
	};
	preview?: { path: string; size: number; content?: string; truncated: boolean };
	loading?: boolean;
	error?: string;
	opened?: boolean;
}

function breadcrumbs(path: string, disabled: string): string {
	const parts = path ? ["", ...path.split("/")] : [""];
	return `<nav class="files-breadcrumbs" aria-label="当前文件夹"><ol>${parts
		.map((part, index) => {
			const name = esc(part || "工作区");
			return `<li>${
				index === parts.length - 1
					? `<span aria-current="location" dir="auto">${name}</span>`
					: `<button type="button" data-files-dir="${esc(parts.slice(1, index + 1).join("/"))}" ${disabled} dir="auto">${name}</button>`
			}</li>`;
		})
		.join("")}</ol></nav>`;
}

export function renderWorkspaceFiles({ listing, preview, loading, error, opened }: WorkspaceFilesView): string {
	const disabled = loading ? "disabled" : "";
	const rows = listing?.entries
		.map(entry => {
			const name = esc(entry.name);
			const directory = entry.kind === "directory";
			return `<li><button type="button" data-files-${directory ? "dir" : "preview"}="${esc(entry.path)}"
			aria-label="${directory ? "打开文件夹" : "预览文件"} ${name}" ${directory ? "" : `aria-pressed="${entry.path === preview?.path}"`} ${disabled}>
			<span class="files-icon files-icon-${entry.kind}" aria-hidden="true"></span><span dir="auto">${name}</span>
		</button></li>`;
		})
		.join("");
	return `<section class="workspace-files" aria-label="工作区文件" aria-busy="${!!loading}">
		<div class="files-toolbar">${breadcrumbs(listing?.path ?? "", disabled)}
			<button type="button" id="files-refresh" ${disabled}>刷新</button>
		</div>
		${rows ? `<ul class="files-entries" aria-label="文件和文件夹">${rows}</ul>` : listing ? '<p class="empty">此文件夹没有可浏览的文件。</p>' : ""}
		${listing?.truncated ? '<p class="files-note">此文件夹只显示部分条目。</p>' : ""}
		${error || loading || opened ? `<p class="files-feedback" role="status">${error ? esc(error) : loading ? "正在处理文件操作…" : "已请求本机编辑器打开文件。"}</p>` : ""}
		${
			preview
				? `<section class="files-preview" aria-label="只读文件预览">
			<div class="files-preview-head"><div><h2 dir="auto">${esc(preview.path)}</h2><p class="files-note">${preview.size.toLocaleString("zh-CN")} 字节</p></div>
				<button type="button" data-files-open="${esc(preview.path)}" ${disabled}>在编辑器中打开</button></div>
			${
				preview.content === undefined
					? '<p class="empty">仅支持预览 UTF-8 文本文件。</p>'
					: preview.content
						? `<pre tabindex="0" aria-label="文件内容"><code>${esc(preview.content)}</code></pre>`
						: '<p class="empty">文件为空。</p>'
			}
			${preview.truncated && preview.content !== undefined ? '<p class="files-note">预览仅显示文件开头的 64 KiB。</p>' : ""}
		</section>`
				: ""
		}
	</section>`;
}
