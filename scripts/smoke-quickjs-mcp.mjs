// 裸引擎 MCP 工具回路 e2e（P13）：QuickJS（无任何 WinterTC 全局）里的内核 +
// ext-mcp-http 扩展，经 http-bridge 的真 HTTP fetch 桥，连宿主侧两个真实服务——
// test-fixtures/mcp-http-server.mjs（MCP 工具端；P62 前用 Flutter 示例的服务器，已归档）
// 与 mock OpenAI SSE server（触发工具调用）。断言远程工具执行与结果回传全链路。宿主侧只泵微任务 + 转发网络事件，
// 与 flutter_js 的运行模型一致。
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, stop as stopEsbuild } from "esbuild";
import { getQuickJS } from "quickjs-emscripten";
import { attachHttpBridge } from "../test-fixtures/quickjs/http-bridge.host.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const FILE_CONTENT = "hello from the phone's computer 电脑侧内容\n";
const FINAL_TEXT = "hello.txt 的内容是：hello from the phone's computer 电脑侧内容 ✅";

function fail(message) {
	console.error(`QuickJS MCP smoke FAILED: ${message}`);
	process.exit(1);
}

// ---- 真实 MCP server（test-fixtures/mcp-http-server.mjs，--port 0 随机端口）----
const workDir = mkdtempSync(join(tmpdir(), "tau-quickjs-mcp-"));
writeFileSync(join(workDir, "hello.txt"), FILE_CONTENT);
const mcpServer = spawn(
	process.execPath,
	[
		join(root, "test-fixtures/mcp-http-server.mjs"),
		...["--dir", workDir, "--port", "0", "--host", "127.0.0.1", "--token", "smoke-token"],
	],
	{ stdio: ["ignore", "pipe", "inherit"] },
);
// 进程和它的 stdout 管道都关了（收尾时等它，见文末）
const mcpServerClosed = new Promise((resolve) => mcpServer.once("close", resolve));
process.on("exit", () => mcpServer.kill());
const mcpUrl = await new Promise((resolve, reject) => {
	let buffered = "";
	mcpServer.stdout.on("data", (chunk) => {
		buffered += String(chunk);
		const match = buffered.match(/endpoint\s*: (http:\/\/[^\s]+)/);
		if (match) resolve(match[1]);
	});
	mcpServer.on("exit", () => reject(new Error("mcp server died at startup")));
	setTimeout(() => reject(new Error("mcp server startup timeout")), 15_000).unref();
});

// ---- mock OpenAI SSE server：第一轮 tool_call，第二轮流式中文文本 ----
const llmRequests = [];
function sseChunk(payload) {
	return `data: ${JSON.stringify(payload)}\n\n`;
}
const llmServer = createServer(async (req, res) => {
	let body = "";
	for await (const chunk of req) body += chunk;
	llmRequests.push(JSON.parse(body));
	res.writeHead(200, { "content-type": "text/event-stream" });
	if (llmRequests.length === 1) {
		res.write(
			sseChunk({
				choices: [
					{
						delta: {
							tool_calls: [
								{
									index: 0,
									id: "call_1",
									function: { name: "mcp__computer__read_file", arguments: JSON.stringify({ path: "hello.txt" }) },
								},
							],
						},
						finish_reason: "tool_calls",
					},
				],
			}),
		);
	} else {
		// 两段流式，多字节字符跨 chunk 由内核解码器兜底
		res.write(sseChunk({ choices: [{ delta: { content: "hello.txt 的内容是：" }, finish_reason: null }] }));
		res.write(
			sseChunk({
				choices: [{ delta: { content: "hello from the phone's computer 电脑侧内容 ✅" }, finish_reason: "stop" }],
			}),
		);
	}
	res.end("data: [DONE]\n\n");
});
await new Promise((resolve) => llmServer.listen(0, "127.0.0.1", resolve));
const llmUrl = `http://127.0.0.1:${llmServer.address().port}/v1`;

// ---- bundle VM 入口（内核 + ext-mcp-http + VM 侧桥，纯 ES iife）----
const bundle = await build({
	entryPoints: [join(root, "test-fixtures/quickjs/vm-entry-mcp.ts")],
	bundle: true,
	platform: "neutral",
	format: "iife",
	write: false,
	logLevel: "silent",
});

const QuickJS = await getQuickJS();
const runtime = QuickJS.newRuntime();
const context = runtime.newContext();
const bridge = attachHttpBridge(context, runtime, { onError: fail });
for (const [name, value] of [
	["__MCP_URL", mcpUrl],
	["__MCP_TOKEN", "smoke-token"],
	["__LLM_URL", llmUrl],
]) {
	const handle = context.newString(value);
	context.setProp(context.global, name, handle);
	handle.dispose();
}

const evalResult = context.evalCode(bundle.outputFiles[0].text, "vm-entry-mcp.js");
if (evalResult.error) {
	const error = context.dump(evalResult.error);
	evalResult.error.dispose();
	fail(`eval error: ${JSON.stringify(error)}`);
}
evalResult.value.dispose();

// ---- 异步泵循环：VM 微任务 + 宿主侧在途网络请求，直到 __RESULT 落定 ----
const deadline = Date.now() + 60_000;
let raw = "(pending)";
while (raw === "(pending)") {
	bridge.pumpJobs();
	const handle = context.getProp(context.global, "__RESULT");
	raw = context.dump(handle);
	handle.dispose();
	if (raw !== "(pending)") break;
	if (Date.now() > deadline) fail(`timeout waiting for VM result (inflight=${bridge.inflightCount()})`);
	await new Promise((resolve) => setTimeout(resolve, 10));
}
context.dispose();
runtime.dispose();

// 收尾（P78b，技术债 #40）：先等两个服务器真正关掉、esbuild 的子进程停掉，再让 Node 自己结束，
// 不 process.exit(0)。原来 llmServer.close() 之后紧接着 process.exit(0)，Windows 上退出时偶尔撞
// libuv 的 `!(handle->flags & UV_HANDLE_CLOSING)`（src/win/async.c），退出码 127：句柄还在关，
// 进程就拆了。另外两个 QuickJS 冒烟本来就自然结束，没出现过。
// 收尾也有时限：10 秒内没关完、没结束就报错退出（unref，不拖住正常的结束）。
setTimeout(() => {
	console.error("QuickJS MCP smoke: the servers did not shut down, or Node did not exit, within 10 s");
	process.exit(1);
}, 10_000).unref();
mcpServer.kill();
const llmServerClosed = new Promise((resolve, reject) =>
	llmServer.close((error) => (error ? reject(error) : resolve(undefined))),
);
// fetch 的 keep-alive 连接也断开，close 的回调才会来
llmServer.closeAllConnections();
await Promise.all([mcpServerClosed, llmServerClosed, stopEsbuild()]);

if (typeof raw !== "string" || raw.startsWith("ERROR")) fail(String(raw));
const result = JSON.parse(raw);
const expectedTools = ["mcp__computer__read_file", "mcp__computer__list_dir"];
const secondRequest = JSON.stringify(llmRequests[1] ?? {});
const expectations = [
	[
		JSON.stringify(result.statuses.map((s) => s.state)) === JSON.stringify(["connecting", "connected"]),
		`statuses: ${JSON.stringify(result.statuses)}`,
	],
	[result.statuses[1]?.toolCount === 2, `toolCount: ${result.statuses[1]?.toolCount}`],
	[expectedTools.every((name) => result.toolNames.includes(name)), `toolNames: ${result.toolNames.join(",")}`],
	[
		result.toolResults.length === 1 && result.toolResults[0].includes(FILE_CONTENT.trim()),
		`toolResults: ${JSON.stringify(result.toolResults)}`,
	],
	[result.finalText === FINAL_TEXT, `finalText: ${result.finalText}`],
	[llmRequests.length === 2, `llmRequests: ${llmRequests.length}`],
	[secondRequest.includes("hello from the phone's computer"), "second LLM request must carry the MCP tool result"],
];
for (const [ok, message] of expectations) if (!ok) fail(message);

console.log("QuickJS MCP smoke passed: bare-engine kernel called a real MCP server through the bridged fetch.");
// 不调 process.exit：什么都关了，Node 自然结束，退出码 0
