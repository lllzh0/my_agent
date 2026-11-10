import * as path from "node:path";

const routes = new Map([
	["/", "index.html"],
	["/index.html", "index.html"],
	["/app.css", "app.css"],
	["/app.js", "app.js"],
	["/README.md", "README.md"],
	["/session-history/fixture.js", "../session-history/fixture.js"],
	["/session-history/model.js", "../session-history/model.js"],
	["/session-history/index.html", "../session-history/index.html"],
	["/session-history/app.css", "../session-history/app.css"],
	["/session-history/app.js", "../session-history/app.js"],
	["/session-history/README.md", "../session-history/README.md"],
]);
const mime: Record<string, string> = {
	".html": "text/html",
	".css": "text/css",
	".js": "text/javascript",
	".md": "text/plain",
};
const server = Bun.serve({
	hostname: "127.0.0.1",
	port: Number(process.env.DEMO_PORT ?? 4388),
	fetch(request) {
		if (!["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 405 });
		const resource = routes.get(new URL(request.url).pathname);
		if (!resource) return new Response("Not found", { status: 404 });
		return new Response(request.method === "HEAD" ? null : Bun.file(path.join(import.meta.dir, resource)), {
			headers: {
				"Content-Type": `${mime[path.extname(resource)]}; charset=utf-8`,
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
				"Referrer-Policy": "no-referrer",
			},
		});
	},
});
console.log(`Session reading studies: http://127.0.0.1:${server.port}`);
