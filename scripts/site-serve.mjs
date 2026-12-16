// Serves the built site (site/.vitepress/dist) under /tau/, as GitHub Pages does: "/tau/x" is
// x.html, "/tau/x/" is x/index.html. For a look at the build without VitePress's own preview.
//
// Usage: node scripts/site-serve.mjs [port]     (default 4173)
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const dist = fileURLToPath(new URL("../site/.vitepress/dist/", import.meta.url));
const port = Number(process.argv[2] ?? 4173);
const BASE = "/tau/";
const TYPES = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json",
	".svg": "image/svg+xml",
	".woff2": "font/woff2",
	".png": "image/png",
};

function resolveFile(path) {
	const relative = normalize(decodeURIComponent(path.slice(BASE.length))).replace(/^([/\\])+/, "");
	if (relative.startsWith("..")) return undefined;
	const exact = join(dist, relative);
	const candidates = [exact, `${exact}.html`, join(exact, "index.html")];
	return candidates.find((file) => existsSync(file) && statSync(file).isFile());
}

createServer((request, response) => {
	const path = new URL(request.url ?? "/", "http://localhost").pathname;
	const file = path.startsWith(BASE) ? resolveFile(path) : undefined;
	if (!file) {
		response.writeHead(404, { "content-type": "text/html; charset=utf-8" });
		response.end(existsSync(join(dist, "404.html")) ? readFileSync(join(dist, "404.html")) : "not found");
		return;
	}
	response.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
	response.end(readFileSync(file));
}).listen(port, "127.0.0.1", () => console.log(`site: http://127.0.0.1:${port}${BASE}`));
