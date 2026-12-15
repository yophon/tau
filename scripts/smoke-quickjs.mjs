// 裸引擎冒烟：内核 bundle 在 QuickJS（quickjs-emscripten，无任何 WinterTC 全局）里
// 跑完整两轮 agent 循环。宿主侧只做两件事：evalCode 一次、循环 executePendingJobs
// 泵微任务——与 flutter_js 的 executePendingJob 运行模型一致。
// 这是 D4「注入缝隙在非 WinterTC 环境成立」的机械门禁（Phase 10）。
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { getQuickJS } from "quickjs-emscripten";
import { checkMiniAgent } from "./quickjs-mini.mjs";
import { checkScenarios } from "./scenario-matrix.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

const bundle = await build({
	entryPoints: [join(root, "test-fixtures/quickjs/vm-entry.ts")],
	bundle: true,
	platform: "neutral",
	format: "iife",
	write: false,
	logLevel: "silent",
});
const code = bundle.outputFiles[0].text;

const QuickJS = await getQuickJS();
const runtime = QuickJS.newRuntime();
const context = runtime.newContext();

function fail(message) {
	console.error(`QuickJS smoke FAILED: ${message}`);
	process.exit(1);
}

const evalResult = context.evalCode(code, "vm-entry.js");
if (evalResult.error) {
	const error = context.dump(evalResult.error);
	evalResult.error.dispose();
	fail(`eval error: ${JSON.stringify(error)}`);
}
evalResult.value.dispose();

let pumps = 0;
while (runtime.hasPendingJob()) {
	const jobResult = runtime.executePendingJobs(50);
	if (jobResult.error) {
		const error = context.dump(jobResult.error);
		jobResult.error.dispose();
		fail(`pending job error: ${JSON.stringify(error)}`);
	}
	if (++pumps > 10_000) fail("event loop never drained");
}

const resultHandle = context.getProp(context.global, "__RESULT");
const raw = context.dump(resultHandle);
resultHandle.dispose();
context.dispose();
runtime.dispose();

if (typeof raw !== "string" || raw.startsWith("ERROR") || raw === "(pending)") fail(String(raw));
const result = JSON.parse(raw);
const expectations = [
	[result.finalText === "北京今天晴，25°C ☀️", `finalText: ${result.finalText}`],
	[result.toolExecutedWith === "北京", `toolExecutedWith: ${result.toolExecutedWith}`],
	// P63: ext-memory in the bare engine — a write, a repeat that is skipped, an edit; the prompt keeps the snapshot.
	[
		result.memory?.file === "- Likes coffee\n- Likes green tea\n",
		`memory file: ${JSON.stringify(result.memory?.file)}`,
	],
	[result.memory?.deduped === true, "memory: the repeated fact was not skipped"],
	[
		/^base\n\n## Memory\n[\s\S]*### About the user \(USER\.md\)\n- Likes tea$/.test(result.memory?.snapshot ?? ""),
		`memory snapshot: ${JSON.stringify(result.memory?.snapshot)}`,
	],
	[result.requestCount === 2, `requestCount: ${result.requestCount}`],
	[result.secondRequestHasToolResult === true, "second request must carry the tool result"],
	[
		["tool_start", "tool_result", "text_delta", "agent_end"].every((type) => result.eventTypes.includes(type)),
		`eventTypes: ${result.eventTypes.join(",")}`,
	],
];
for (const [ok, message] of expectations) if (!ok) fail(message);

// P64: tool_search's tokenizer and BM25 ranking (Unicode property escapes, normalize, no Intl) in a fresh context.
const searchBundle = await build({
	entryPoints: [join(root, "test-fixtures/quickjs/vm-entry-tool-search.ts")],
	bundle: true,
	platform: "neutral",
	format: "iife",
	write: false,
	logLevel: "silent",
});
const searchContext = QuickJS.newContext();
const searchEval = searchContext.evalCode(searchBundle.outputFiles[0].text, "vm-entry-tool-search.js");
if (searchEval.error) {
	const error = searchContext.dump(searchEval.error);
	searchEval.error.dispose();
	fail(`tool-search eval error: ${JSON.stringify(error)}`);
}
searchEval.value.dispose();
const searchHandle = searchContext.getProp(searchContext.global, "__RESULT");
const search = JSON.parse(searchContext.dump(searchHandle));
searchHandle.dispose();
searchContext.dispose();
for (const message of checkToolSearch(search)) fail(message);

// P67, P74: compaction (ext-compaction, entirely outside the kernel): a manual compaction and a branch summary.
const compactionBundle = await build({
	entryPoints: [join(root, "test-fixtures/quickjs/vm-entry-compaction.ts")],
	bundle: true,
	platform: "neutral",
	format: "iife",
	write: false,
	logLevel: "silent",
});
const compactionRuntime = QuickJS.newRuntime();
const compactionContext = compactionRuntime.newContext();
const compactionEval = compactionContext.evalCode(compactionBundle.outputFiles[0].text, "vm-entry-compaction.js");
if (compactionEval.error) {
	const error = compactionContext.dump(compactionEval.error);
	compactionEval.error.dispose();
	fail(`compaction eval error: ${JSON.stringify(error)}`);
}
compactionEval.value.dispose();
let compactionPumps = 0;
while (compactionRuntime.hasPendingJob()) {
	const jobResult = compactionRuntime.executePendingJobs(50);
	if (jobResult.error) {
		const error = compactionContext.dump(jobResult.error);
		jobResult.error.dispose();
		fail(`compaction pending job error: ${JSON.stringify(error)}`);
	}
	if (++compactionPumps > 10_000) fail("compaction: event loop never drained");
}
const compactionHandle = compactionContext.getProp(compactionContext.global, "__RESULT");
const compactionRaw = compactionContext.dump(compactionHandle);
compactionHandle.dispose();
compactionContext.dispose();
compactionRuntime.dispose();
if (typeof compactionRaw !== "string" || compactionRaw.startsWith("ERROR") || compactionRaw === "(pending)") {
	fail(`compaction: ${String(compactionRaw)}`);
}
for (const message of checkCompaction(JSON.parse(compactionRaw))) fail(message);

// P76: retries (ext-retry, outside the kernel): a stream that broke after half a sentence is retried.
const retryBundle = await build({
	entryPoints: [join(root, "test-fixtures/quickjs/vm-entry-retry.ts")],
	bundle: true,
	platform: "neutral",
	format: "iife",
	write: false,
	logLevel: "silent",
});
const retryRuntime = QuickJS.newRuntime();
const retryContext = retryRuntime.newContext();
const retryEval = retryContext.evalCode(retryBundle.outputFiles[0].text, "vm-entry-retry.js");
if (retryEval.error) {
	const error = retryContext.dump(retryEval.error);
	retryEval.error.dispose();
	fail(`retry eval error: ${JSON.stringify(error)}`);
}
retryEval.value.dispose();
let retryPumps = 0;
while (retryRuntime.hasPendingJob()) {
	const jobResult = retryRuntime.executePendingJobs(50);
	if (jobResult.error) {
		const error = retryContext.dump(jobResult.error);
		jobResult.error.dispose();
		fail(`retry pending job error: ${JSON.stringify(error)}`);
	}
	if (++retryPumps > 10_000) fail("retry: event loop never drained");
}
const retryHandle = retryContext.getProp(retryContext.global, "__RESULT");
const retryRaw = retryContext.dump(retryHandle);
retryHandle.dispose();
retryContext.dispose();
retryRuntime.dispose();
if (typeof retryRaw !== "string" || retryRaw.startsWith("ERROR") || retryRaw === "(pending)") {
	fail(`retry: ${String(retryRaw)}`);
}
for (const message of checkRetry(JSON.parse(retryRaw))) fail(message);

// P94: MiniAgent (the second loop driver), bundled on its own without the standard loop, answers once.
for (const message of await checkMiniAgent(QuickJS, root, "test-fixtures/mini-agent/vm-entry-mini.ts")) fail(message);

// P115: the scenario set every host environment runs (the lightweight loop and the default Agent:
// a streamed answer, a tool call, a cancellation, a continued conversation), compared with Node's summary.
for (const message of await checkScenarios(QuickJS, root, "test-fixtures/scenarios/vm-entry.ts")) fail(message);

console.log(
	"QuickJS smoke passed: two-turn agent loop on a bare engine (no WinterTC globals); tool_search ranks Chinese queries, names and coverage; the compactor compacts and summarizes a branch; a stream broken mid-reply is retried; a separately bundled MiniAgent streams, persists and settles without the standard loop; the shared scenarios match Node's summary.",
);

/** P76: the expectations for vm-entry-retry. */
function checkRetry(result) {
	const expectations = [
		[result.streamed === "半句重试成功", `streamed: ${JSON.stringify(result.streamed)}`],
		[result.requests === 2, `requests: ${result.requests}`],
		[JSON.stringify(result.sleeps) === "[2000]", `sleeps: ${JSON.stringify(result.sleeps)}`],
		[
			JSON.stringify(result.retryEvents) === '["auto_retry_start:1","auto_retry_end:1"]',
			`retryEvents: ${JSON.stringify(result.retryEvents)}`,
		],
		[result.lastStopReason === "stop", `lastStopReason: ${result.lastStopReason}`],
		[result.roles === "user,assistant", `roles: ${result.roles}`],
	];
	return expectations.filter(([ok]) => !ok).map(([, message]) => `retry ${message}`);
}

/** P67: the expectations for vm-entry-compaction (smoke-quickjs-legacy has the same). */
function checkCompaction(result) {
	const expectations = [
		[
			typeof result.summary === "string" &&
				result.summary.startsWith("## Goal\n历史摘要") &&
				result.summary.includes("轮次前缀"),
			`summary: ${JSON.stringify(result.summary)}`,
		],
		[result.afterCompaction === "compactionSummary,assistant", `afterCompaction: ${result.afterCompaction}`],
		[result.navigated === true, "navigate was cancelled"],
		[
			result.branchSummary === `${result.preamble}## Goal\n分支摘要`,
			`branchSummary: ${JSON.stringify(result.branchSummary)}`,
		],
		[result.requests === 5, `requests: ${result.requests}`],
		[
			result.systems.slice(2).every((system) => system.startsWith("You are a context summarization")),
			`systems: ${JSON.stringify(result.systems)}`,
		],
	];
	return expectations.filter(([ok]) => !ok).map(([, message]) => `compaction ${message}`);
}

/** P64, P65: the expectations for vm-entry-tool-search (smoke-quickjs-legacy has the same). */
function checkToolSearch(result) {
	const expectations = [
		[JSON.stringify(result.terms) === '["用","git","hub","搜索","issue"]', `terms: ${JSON.stringify(result.terms)}`],
		[result.nfc === "café", `nfc: ${result.nfc}`],
		[result.chinese === "mcp__chat__search_history", `chinese: ${result.chinese}`],
		[result.files === "mcp__drive__list_files", `files: ${result.files}`],
		[result.mixed === "mcp__github__list_issues", `mixed: ${result.mixed}`],
		[result.none === 0, `none: ${result.none}`],
		[result.wholeName === "mcp__peekaboo__app", `wholeName: ${result.wholeName}`],
		[result.exactName === "mcp__dev-app__thread_read", `exactName: ${result.exactName}`],
		[result.coverage === "mcp__peekaboo__image", `coverage: ${result.coverage}`],
		[result.ties === "0,1,2,3,4,5,6,7,8,9,10,11", `ties: ${result.ties}`],
	];
	return expectations.filter(([ok]) => !ok).map(([, message]) => `tool-search ${message}`);
}
