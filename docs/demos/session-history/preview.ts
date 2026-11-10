import * as path from "node:path";

// Read-only demo server: serve only this fixture and its assets, never the repository or env.local.
const allowed = new Set(["index.html", "app.css", "fixture.js", "model.js", "app.js", "README.md"]);
const mime: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".md": "text/plain; charset=utf-8",
};
const server = Bun.serve({
	hostname: "127.0.0.1",
	port: Number(process.env.DEMO_PORT ?? 4387),
	async fetch(request) {
		if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
		const name = new URL(request.url).pathname.slice(1) || "index.html";
		if (!allowed.has(name)) return new Response("Not found", { status: 404 });
		const file = Bun.file(path.join(import.meta.dir, name));
		return new Response(request.method === "HEAD" ? null : file, {
			headers: {
				"Content-Type": mime[path.extname(name)],
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
				"Referrer-Policy": "no-referrer",
			},
		});
	},
});
console.log(`Session history prototype: http://127.0.0.1:${server.port}`);
