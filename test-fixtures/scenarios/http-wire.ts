// P115: the scripted model as an HTTP server, for the environments whose platform does real HTTP (the
// browser's fetch in smoke:browser:runtime, Node's fetch under createRnPlatform in rn-e2e). The other
// half is wire.ts's httpWire: it registers a script, the platform under test posts the model requests,
// and a held reply's response stays open until the client goes away.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { ScenarioReply } from "./scenarios.ts";
import { sseFrames } from "./wire.ts";

const ROUTE = /^\/scenario\/(?:(open)|(\d+)\/(requests|v1\/chat\/completions))$/;

/** Handles the requests under /scenario/; false for any other URL. */
export function scenarioRoutes(): (req: IncomingMessage, res: ServerResponse) => boolean {
	const scripts: { replies: ScenarioReply[]; served: number }[] = [];
	return (req, res) => {
		const match = ROUTE.exec(req.url ?? "");
		if (!match) return false;
		let body = "";
		req.setEncoding("utf8");
		req.on("data", (chunk: string) => {
			body += chunk;
		});
		req.on("end", () => {
			if (match[1]) {
				scripts.push({ replies: JSON.parse(body) as ScenarioReply[], served: 0 });
				res.writeHead(200, { "content-type": "text/plain" });
				res.end(String(scripts.length - 1));
				return;
			}
			const script = scripts[Number(match[2])];
			if (script && match[3] === "requests") {
				res.writeHead(200, { "content-type": "text/plain" });
				res.end(String(script.served));
				return;
			}
			const reply = script?.replies[script.served];
			if (!script || !reply) {
				res.writeHead(500, { "content-type": "text/plain" });
				res.end("No scripted reply");
				return;
			}
			script.served++;
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			for (const frame of sseFrames(reply)) res.write(frame);
			if (!reply.hold) res.end();
		});
		return true;
	};
}

/** The routes on a server of their own; `close` also drops the responses still held. */
export async function startScenarioServer(): Promise<{ origin: string; close(): Promise<void> }> {
	const routes = scenarioRoutes();
	const server = createServer((req, res) => {
		if (!routes(req, res)) {
			res.writeHead(404);
			res.end();
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("Failed to bind the scenario server");
	return {
		origin: `http://127.0.0.1:${address.port}`,
		close: () =>
			new Promise((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}
