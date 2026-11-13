import { Marked } from "@oh-my-pi/pi-utils/marked";

export function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, character => {
		switch (character) {
			case "&":
				return "&amp;";
			case "<":
				return "&lt;";
			case ">":
				return "&gt;";
			case '"':
				return "&quot;";
			default:
				return "&#39;";
		}
	});
}

const markdown = new Marked({
	gfm: true,
	renderer: {
		html({ text }) {
			return escapeHtml(text);
		},
		image({ text }) {
			return escapeHtml(text);
		},
		link({ href, tokens }) {
			const label = this.parser.parseInline(tokens);
			try {
				const url = new URL(href);
				if (url.protocol === "https:" || url.protocol === "http:")
					return `<a href="${escapeHtml(url.href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
			} catch {
				// Keep the label when a link cannot be opened as a web URL.
			}
			return label;
		},
		code({ text, lang }) {
			const language = lang?.split(/\s+/, 1)[0];
			return `<div class="code-block"><div class="code-bar"><span>${escapeHtml(language ?? "")}</span><button type="button" data-copy-code>复制代码</button></div><pre><code>${escapeHtml(text)}</code></pre></div>`;
		},
	},
});

export function renderMarkdown(text: string): string {
	try {
		return markdown.parse(text, { async: false });
	} catch {
		return `<pre>${escapeHtml(text)}</pre>`;
	}
}
