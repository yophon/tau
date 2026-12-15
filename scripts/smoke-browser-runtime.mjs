import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { scenarioRoutes } from "../test-fixtures/scenarios/http-wire.ts";
import { differences, nodeSummary } from "./scenario-matrix.mjs";

// P115: after the OPFS run the page runs the scenario set every host environment runs, on
// defaultPlatform(): the browser's own fetch, TextDecoder, AbortController and timers against the
// scripted model this script serves under /scenario/. Its summary must equal Node's.
const scenarios = fileURLToPath(new URL("../test-fixtures/scenarios/", import.meta.url));

const browserCandidates = [
	process.env.BROWSER_BIN,
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
	"/Applications/Chromium.app/Contents/MacOS/Chromium",
].filter((candidate) => candidate !== undefined);

async function firstExisting(paths) {
	for (const path of paths) {
		try {
			await readFile(path);
			return path;
		} catch {
			// Try the next candidate.
		}
	}
	return undefined;
}

const browser = await firstExisting(browserCandidates);
if (!browser) {
	throw new Error("No Chromium-compatible browser found. Set BROWSER_BIN to run the browser runtime smoke.");
}

const temp = await mkdtemp(join(tmpdir(), "tau-browser-runtime-"));
const entry = join(temp, "entry.ts");
const bundle = join(temp, "app.js");
const userDataDir = join(temp, "profile");
let server;

try {
	await writeFile(
		entry,
		`
import { Agent, defaultPlatform, messageText } from "@yophon/tau-kernel";
import { runScenarios } from ${JSON.stringify(join(scenarios, "scenarios.ts"))};
import { httpWire, scenarioHost } from ${JSON.stringify(join(scenarios, "wire.ts"))};
import { createOpenAICompatTransport } from "@yophon/tau-providers";
import { createCodingTools } from "@yophon/tau-tools";
import { OpfsFileSystem } from "@yophon/tau-host-browser";

function makeSseResponse(payloads) {
	const encoder = new TextEncoder();
	const chunks = [...payloads.map((payload) => \`data: \${JSON.stringify(payload)}\\n\\n\`), "data: [DONE]\\n\\n"].map(
		(text) => encoder.encode(text),
	);
	return {
		ok: true,
		status: 200,
		text: async () => "",
		body: new ReadableStream({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(chunk);
				controller.close();
			},
		}),
	};
}

function toolCallTurn(name, args) {
	return [{
		choices: [{
			delta: { tool_calls: [{ index: 0, id: "call_1", function: { name, arguments: JSON.stringify(args) } }] },
			finish_reason: "tool_calls",
		}],
	}];
}

function textTurn(text) {
	return [{ choices: [{ delta: { content: text }, finish_reason: "stop" }] }];
}

const responses = [
	makeSseResponse(toolCallTurn("write", { path: "runtime.txt", content: "opfs browser runtime" })),
	makeSseResponse(toolCallTurn("read", { path: "runtime.txt" })),
	makeSseResponse(textTurn("runtime done")),
];
let call = 0;
const platform = {
	fetch: async () => responses[call++],
	createUtf8Decoder: () => {
		const decoder = new TextDecoder("utf-8");
		return {
			decode: (chunk) => decoder.decode(chunk, { stream: true }),
			flush: () => decoder.decode(),
		};
	},
	randomBytes: (length) => {
		const bytes = new Uint8Array(length);
		crypto.getRandomValues(bytes);
		return bytes;
	},
};

async function main() {
async function report(text) {
	document.body.textContent = text;
	await fetch("/result", { method: "POST", body: text });
}

try {
	const fs = new OpfsFileSystem({ cwd: "/tau-browser-runtime-smoke" });
	const tools = createCodingTools({ fs });
	if (tools.map((tool) => tool.name).join(",") !== "read,grep,find,ls,write,edit,apply_patch") {
		throw new Error("unexpected tools: " + tools.map((tool) => tool.name).join(","));
	}
	const agent = new Agent({
		model: { id: "browser-smoke" },
		transport: createOpenAICompatTransport(
			{ baseUrl: "https://browser-smoke.invalid/v1", model: "browser-smoke" },
			platform,
		),
		platform,
		tools,
		maxTurnsPerPrompt: 5,
	});
	for await (const _event of agent.prompt("write and read a file in OPFS")) {
		// drain
	}
	const file = await fs.readTextFile("runtime.txt");
	const toolResults = agent.messages.filter((message) => message.role === "toolResult").map(messageText);
	if (file !== "opfs browser runtime") throw new Error("file mismatch: " + file);
	if (toolResults[1] !== "1\\topfs browser runtime") throw new Error("read result mismatch: " + toolResults[1]);
	if (messageText(agent.messages.at(-1)) !== "runtime done") throw new Error("assistant mismatch");
	// P26a: the pure-ES search tools on a real OPFS.
	const byName = new Map(tools.map((tool) => [tool.name, tool]));
	const grepText = (await byName.get("grep").execute({ pattern: "opfs" })).content[0].text;
	if (grepText !== "runtime.txt:1: opfs browser runtime") throw new Error("grep mismatch: " + grepText);
	const findText = (await byName.get("find").execute({ pattern: "*.txt" })).content[0].text;
	if (findText !== "runtime.txt") throw new Error("find mismatch: " + findText);
	const post = async (url, body) => (await fetch(url, { method: "POST", body })).text();
	const summary = await runScenarios(scenarioHost(defaultPlatform(), httpWire(location.origin, post)));
	await report("PASS tau browser runtime OPFS\\n" + JSON.stringify(summary));
} catch (error) {
	await report("FAIL " + (error instanceof Error ? error.stack : String(error)));
}
}

void main();
`,
		"utf8",
	);

	await build({
		entryPoints: [entry],
		bundle: true,
		format: "iife",
		platform: "browser",
		target: "es2023",
		nodePaths: [join(process.cwd(), "node_modules")],
		outfile: bundle,
		logLevel: "silent",
	});

	let resolveResult;
	const resultPromise = new Promise((resolve) => {
		resolveResult = resolve;
	});
	const bundledScript = await readFile(bundle, "utf8");
	/** When Chrome asked for the page (debt #36: a CI timeout said nothing about how far it got). */
	let pageRequestedAt;
	const startedAt = Date.now();
	const scenarioRequest = scenarioRoutes();
	server = createServer((req, res) => {
		if (scenarioRequest(req, res)) return;
		if (req.url === "/result") {
			let body = "";
			req.setEncoding("utf8");
			req.on("data", (chunk) => {
				body += chunk;
			});
			req.on("end", () => {
				res.writeHead(204);
				res.end();
				resolveResult(body);
			});
			return;
		}
		pageRequestedAt ??= Date.now() - startedAt;
		res.writeHead(200, { "content-type": "text/html" });
		res.end(`<!doctype html><meta charset="utf-8"><body>loading</body><script>${bundledScript}</script>`);
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("Failed to bind browser smoke server");
	const url = `http://127.0.0.1:${address.port}/`;
	const result = await new Promise((resolve, reject) => {
		const child = spawn(browser, [
			"--headless",
			"--disable-gpu",
			"--no-first-run",
			`--user-data-dir=${userDataDir}`,
			url,
		]);
		let stderr = "";
		// 40 s: a cold Chrome on a CI runner once needed more than 20 (debt #36).
		const timeout = setTimeout(() => {
			child.kill("SIGKILL");
			const page =
				pageRequestedAt === undefined
					? "Chrome never asked for the page"
					: `Chrome asked for the page after ${pageRequestedAt} ms; the script did not report`;
			reject(new Error(`Browser smoke timed out after 40 s (${page}). stderr:\n${stderr}`));
		}, 40_000);
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		child.on("error", (error) => {
			clearTimeout(timeout);
			reject(error);
		});
		child.on("close", (code) => {
			if (code !== 0 && code !== null) {
				clearTimeout(timeout);
				reject(new Error(`Browser exited before reporting with ${code}. stderr:\n${stderr}`));
			}
		});
		resultPromise.then((text) => {
			clearTimeout(timeout);
			child.kill("SIGTERM");
			child.once("close", () => resolve(text));
			setTimeout(() => {
				if (!child.killed) child.kill("SIGKILL");
				resolve(text);
			}, 2_000);
		});
	});
	const [verdict, summary] = String(result).split("\n");
	if (verdict !== "PASS tau browser runtime OPFS" || !summary) {
		throw new Error(`Browser runtime smoke failed:\n${result}`);
	}
	const failures = differences(await nodeSummary(), JSON.parse(summary));
	if (failures.length > 0) throw new Error(`Browser scenarios differ from Node:\n${failures.join("\n")}`);
	console.log(
		"browser runtime smoke ok: OPFS tools, and the shared scenarios on defaultPlatform() match Node's summary",
	);
} finally {
	if (server) {
		await new Promise((resolve) => server.close(() => resolve()));
	}
	await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
