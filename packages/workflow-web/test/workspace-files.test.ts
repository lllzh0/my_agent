import { expect, test } from "bun:test";
import { renderWorkspaceFiles } from "../src/workspace-files";

test("keeps preview content inert and preserves relative file actions for special characters", () => {
	const file = 'src/a & "名字".txt';
	const html = renderWorkspaceFiles({
		listing: { path: "src", entries: [{ path: file, name: 'a & "名字".txt', kind: "file" }], truncated: false },
		preview: { path: file, size: 28, content: "</pre><script>x()</script>", truncated: false },
	});
	expect(html).toContain('data-files-dir=""');
	expect(html).toContain('data-files-preview="src/a &amp; &quot;名字&quot;.txt"');
	expect(html).toContain('data-files-open="src/a &amp; &quot;名字&quot;.txt"');
	expect(html).toContain("&lt;/pre&gt;&lt;script&gt;x()&lt;/script&gt;");
	expect(html).not.toContain("<script>");
});
