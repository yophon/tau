import assert from "node:assert/strict";
import { test } from "node:test";
import {
	Agent,
	type AgentEvent,
	ExtensionRegistry,
	type InMemorySessionStore,
	SessionRecorder,
	type Tool,
	textResult,
} from "@yophon/tau-kernel";
import { withCompat } from "../../kernel/test/compat.ts";
import { fakePlatform, makeSseResponse, textTurn, toolCallTurn } from "../../kernel/test/helpers.ts";
import { InMemorySessionRepo } from "../../sessions/src/index.ts";
import { Bm25Ranker, createToolSearchDocument, createToolSearchExtension, tokenize } from "../src/index.ts";

function tool(name: string, description: string, properties: Record<string, unknown> = {}): Tool {
	return {
		name,
		description,
		parameters: { type: "object", properties },
		execute: async () => textResult(`${name} ran`),
	};
}

// Fixtures and expectations copied from pi's tool-search.test.ts.
test("tokenize splits camelCase and snake_case, drops stop words, and folds plurals", () => {
	assert.deepEqual(tokenize("listIssues for the GitHub_repo"), ["list", "issue", "git", "hub", "repo"]);
	assert.deepEqual(tokenize("searches queries HTTPServer"), ["search", "query", "http", "server"]);
});

const tools = [
	tool("mcp__github__list_issues", "List issues in a repository.", {
		state: { type: "string", description: "open or closed" },
	}),
	tool("mcp__github__create_pull_request", "Open a pull request."),
	tool("mcp__linear__search_issues", "Search Linear issues by text."),
	tool("mcp__docs__search", "Search the documentation."),
];
const documents = tools.map((entry) => createToolSearchDocument(entry));

test("Bm25Ranker ranks by term relevance and respects the limit", () => {
	const ranker = new Bm25Ranker();
	assert.deepEqual(
		ranker.rank("issue", documents, 8).map((match) => match.name),
		["mcp__linear__search_issues", "mcp__github__list_issues"],
	);
	assert.equal(ranker.rank("pull requests", documents, 8)[0].name, "mcp__github__create_pull_request");
	assert.equal(ranker.rank("search", documents, 1).length, 1);
	assert.deepEqual(
		ranker.rank("closed", documents, 8).map((match) => match.name),
		["mcp__github__list_issues"],
	);
});

test("Bm25Ranker returns nothing for unknown or empty queries", () => {
	const ranker = new Bm25Ranker();
	assert.deepEqual(ranker.rank("kubernetes", documents, 8), []);
	assert.deepEqual(ranker.rank("the", documents, 8), []);
	assert.deepEqual(ranker.rank("tickets", documents, 8), []);
});

test("the namespace is part of the search text", () => {
	const document = createToolSearchDocument(tool("mcp__x__run", "Run it."), {
		name: "mcp__x",
		description: "Kubernetes cluster tools",
	});
	const matches = new Bm25Ranker().rank("kubernetes", [document], 8);
	assert.equal(matches.length, 1);
	assert.equal(matches[0].name, "mcp__x__run");
});

async function drain(events: AsyncGenerator<AgentEvent>): Promise<void> {
	for await (const _event of events) {
		// drain
	}
}

test("tool_search is active once registered and loads deferred tools for the next request", async () => {
	const requests: unknown[] = [];
	const registry = await ExtensionRegistry.load([
		createToolSearchExtension(),
		(api) => {
			for (const entry of tools.slice(0, 3)) api.registerTool({ ...entry, exposure: "deferred" });
			api.registerTool(tool("plain", "A direct tool."));
		},
	]);
	const build = () =>
		new Agent(
			withCompat({
				config: { baseUrl: "http://mock/v1", apiKey: "k", model: "m" },
				platform: fakePlatform(
					[
						makeSseResponse(toolCallTurn("tool_search", { query: "issues" })),
						makeSseResponse(toolCallTurn("tool_search", { query: "kubernetes" })),
						makeSseResponse(textTurn("done")),
					],
					requests,
				),
				extensions: registry,
			}),
		);
	build();
	const agent = await registry.handover(build);
	const names = (index: number) =>
		((requests[index] as { tools?: { function: { name: string } }[] }).tools ?? []).map((entry) => entry.function.name);
	await drain(agent.prompt("find issue tools"));
	assert.deepEqual(names(0).sort(), ["plain", "tool_search"], "the deferred tools stay undeclared");
	assert.deepEqual(names(1).sort(), ["mcp__github__list_issues", "mcp__linear__search_issues", "plain", "tool_search"]);
	const results = agent.messages.filter((message) => message.role === "toolResult");
	assert.ok(results[0]?.role === "toolResult");
	assert.match(
		(results[0].content[0] as { text: string }).text,
		/^Loaded 2 tools\. They are available from your next call:/,
	);
	assert.deepEqual(results[0].details, { loaded: ["mcp__linear__search_issues", "mcp__github__list_issues"] });
	assert.ok(results[1]?.role === "toolResult");
	assert.equal((results[1].content[0] as { text: string }).text, "No matching tools found.");
});

test("a host that switched tool_search off keeps it off, resumed sessions included", async () => {
	const store = (await new InMemorySessionRepo(fakePlatform([]), "/test").create()) as InMemorySessionStore;
	const requests: unknown[] = [];
	const open = async () =>
		new Agent(
			withCompat({
				config: { baseUrl: "http://mock/v1", apiKey: "k", model: "m" },
				platform: fakePlatform([makeSseResponse(textTurn("ok")), makeSseResponse(textTurn("ok"))], requests),
				session: await SessionRecorder.open(store),
				extensions: await ExtensionRegistry.load([
					createToolSearchExtension(),
					(api) => api.registerTool(tool("plain", "A direct tool.")),
				]),
			}),
		);
	const declared = () =>
		requests.map((request) =>
			((request as { tools?: { function: { name: string } }[] }).tools ?? []).map((entry) => entry.function.name),
		);
	const first = await open();
	await drain(first.prompt("one"));
	first.setActiveTools(["plain"]);
	await drain(first.prompt("two"));
	assert.deepEqual(declared(), [["tool_search", "plain"], ["plain"]]);

	// The session recorded that tool_search was switched off: resuming it does not switch it on again.
	const resumed = await open();
	await drain(resumed.prompt("three"));
	assert.deepEqual(resumed.getActiveTools(), ["plain"]);
	assert.deepEqual(declared()[2], ["plain"]);
});

test("tool_search rejects an empty query and a bad limit", async () => {
	const registry = await ExtensionRegistry.load([createToolSearchExtension()]);
	const search = registry.tools.get("tool_search");
	assert.ok(search);
	await assert.rejects(search.execute({ query: "  " }), /query must not be empty/);
	await assert.rejects(search.execute({ query: "x", limit: 0 }), /limit must be a positive integer/);
});

// P64: before, everything outside a-z0-9 was a separator, so Chinese queries matched nothing.
test("tokenize keeps non-ASCII words and splits unspaced scripts into two-character terms", () => {
	assert.deepEqual(tokenize("搜索聊天记录"), ["搜索", "索聊", "聊天", "天记", "记录"]);
	assert.deepEqual(tokenize("图"), ["图"]);
	assert.deepEqual(tokenize("用GitHub搜索issues，再看图"), ["用", "git", "hub", "搜索", "issue", "再看", "看图"]);
	assert.deepEqual(tokenize("サーバーを再起動"), ["サー", "ーバ", "バー", "ーを", "を再", "再起", "起動"]);
	assert.deepEqual(tokenize("поиск файлов, café"), ["поиск", "файлов", "café"]);
	assert.deepEqual(tokenize("cafe\u0301"), tokenize("café"), "canonically equivalent text gives the same terms");
	assert.deepEqual(tokenize("the 第3步 is ok"), ["第", "3", "步", "ok"]);
});

const chineseTools = [
	tool("mcp__chat__search_history", "搜索聊天记录，按关键词查找以前的消息。"),
	tool("mcp__drive__list_files", "列出目录里的文件和文件夹。", { path: { type: "string", description: "目录路径" } }),
	tool("mcp__chat__send_message", "发送一条消息给联系人。"),
	tool("mcp__github__list_issues", "List issues in a repository."),
];
const chineseDocuments = chineseTools.map((entry) => createToolSearchDocument(entry));

test("Bm25Ranker ranks Chinese and mixed Chinese-English queries", () => {
	const ranker = new Bm25Ranker();
	assert.equal(ranker.rank("搜索记录", chineseDocuments, 8)[0]?.name, "mcp__chat__search_history");
	assert.equal(ranker.rank("文件夹", chineseDocuments, 8)[0]?.name, "mcp__drive__list_files");
	assert.equal(ranker.rank("目录路径", chineseDocuments, 8)[0]?.name, "mcp__drive__list_files");
	assert.equal(ranker.rank("发消息", chineseDocuments, 8)[0]?.name, "mcp__chat__send_message");
	assert.equal(ranker.rank("github 上的 issues", chineseDocuments, 8)[0]?.name, "mcp__github__list_issues");
	assert.deepEqual(ranker.rank("天气预报", chineseDocuments, 8), []);
});

test("tool_search loads a deferred tool for a Chinese query", async () => {
	const registry = await ExtensionRegistry.load([
		createToolSearchExtension(),
		(api) => {
			for (const entry of chineseTools) api.registerTool({ ...entry, exposure: "deferred" });
		},
	]);
	// The agent is the host that activates the matches.
	const agent = new Agent(
		withCompat({
			config: { baseUrl: "http://mock/v1", apiKey: "k", model: "m" },
			platform: fakePlatform([]),
			extensions: registry,
		}),
	);
	const search = registry.tools.get("tool_search");
	assert.ok(search);
	const result = await search.execute({ query: "查找聊天记录", limit: 1 });
	assert.deepEqual(result.details, { loaded: ["mcp__chat__search_history"] });
	assert.ok(agent.getActiveTools().includes("mcp__chat__search_history"));
});

// P65: the ranking's fields and order. The first four scenes are pi's (#11331).
const names = (matches: { name: string }[]) => matches.map((match) => match.name);

test("Bm25Ranker ranks a tool first when the query is its name, in any of its spellings", () => {
	const named = [
		tool("mcp__app__queue_read", "Read a queued message of this thread."),
		tool(
			"mcp__dev-app__thread_read",
			"Read durable state and a paginated timeline from any thread. The default view returns user messages, assistant messages and plans. Continue with afterPosition until hasMore is false.",
		),
	].map((entry) => createToolSearchDocument(entry));
	const ranker = new Bm25Ranker();
	for (const query of [
		"thread_read",
		"dev_app__thread_read",
		"mcp__dev-app__thread_read",
		"Thread_Read",
		"thread read",
	]) {
		assert.deepEqual(names(ranker.rank(query, named, 1)), ["mcp__dev-app__thread_read"], query);
	}
	// A part of a name is no name: BM25 decides.
	assert.deepEqual(names(ranker.rank("read", named, 1)), ["mcp__app__queue_read"]);
});

test("Bm25Ranker ranks a name match above any number of mentions in descriptions", () => {
	const deploy = [
		tool("mcp__ci__status", "Deploy status: last deploy, deploy log, deploy errors."),
		tool(
			"mcp__ci__deploy_release",
			"Start a release of the current branch to an environment, run the migrations, switch traffic over, and wait until the new version is live and healthy.",
		),
	].map((entry) => createToolSearchDocument(entry));
	assert.deepEqual(names(new Bm25Ranker().rank("deploy", deploy, 2)), ["mcp__ci__deploy_release", "mcp__ci__status"]);
});

test("Bm25Ranker ranks a tool first when the query holds its whole name", () => {
	const peekaboo = { name: "mcp__peekaboo", instructions: "Peekaboo controls macOS apps by app name." };
	const apps = [
		tool("mcp__peekaboo__see", "Capture the app window of the peekaboo app and describe the app."),
		tool("mcp__peekaboo__menu", "Click a menu item of an app."),
		tool(
			"mcp__peekaboo__app",
			"Launch, quit, relaunch, focus, hide, or switch applications. Targets an application by name, bundle identifier, or process ID, and can wait until it is ready.",
		),
		tool("mcp__app__queue_read", "Read a queued message of this thread."),
		tool(
			"mcp__dev-app__thread_read",
			"Read durable state and a paginated timeline from any thread. The default view returns user messages, assistant messages and plans.",
		),
	].map((entry) => createToolSearchDocument(entry, entry.name.startsWith("mcp__peekaboo__") ? peekaboo : undefined));
	const first = (query: string) => names(new Bm25Ranker().rank(query, apps, 1));
	// Before P65 the two tools that only mention "app" came first.
	assert.deepEqual(first("peekaboo app"), ["mcp__peekaboo__app"]);
	assert.deepEqual(first("open the peekaboo app tool"), ["mcp__peekaboo__app"]);
	assert.deepEqual(first("read thread_read state"), ["mcp__dev-app__thread_read"]);
	// Without a whole name, the descriptions decide.
	assert.deepEqual(first("describe window"), ["mcp__peekaboo__see"]);
});

test("Bm25Ranker ranks a tool matching more query terms first, whatever the scores", () => {
	const peekaboo = [
		tool("mcp__peekaboo__app", "Launch, quit, focus, or switch applications by name or bundle identifier."),
		tool("mcp__peekaboo__see", "Capture the app window and describe the UI elements of the app."),
		tool("mcp__peekaboo__window", "Move, resize, or close a window of an app."),
		tool("mcp__peekaboo__image", "Take a screenshot of the screen, an app, or a window."),
	].map((entry) => createToolSearchDocument(entry));
	const ranker = new Bm25Ranker();
	const first = (query: string) => names(ranker.rank(query, peekaboo, 1));
	// `window` and `app` are whole names with the higher scores, but each covers one of the two terms.
	assert.deepEqual(first("screenshot window"), ["mcp__peekaboo__image"]);
	assert.deepEqual(first("describe app"), ["mcp__peekaboo__see"]);
	// An exact name still ranks first.
	assert.deepEqual(first("window"), ["mcp__peekaboo__window"]);
});

test("Bm25Ranker does not let a namespace's long instructions lower its tools' scores", () => {
	const kube = { name: "mcp__kube", instructions: "These tools talk to a Kubernetes cluster. ".repeat(30) };
	const logs = [
		createToolSearchDocument(tool("mcp__kube__logs", "Fetch the logs of a pod."), kube),
		createToolSearchDocument(tool("mcp__docker__logs", "Fetch the logs of a pod.")),
		createToolSearchDocument(tool("mcp__fs__read", "Read a file from disk.")),
	];
	const [kubeLogs, dockerLogs] = new Bm25Ranker().rank("pod logs", logs, 8);
	// Before P65 the instructions counted toward the document's length, so mcp__kube__logs came second.
	assert.equal(kubeLogs.name, "mcp__kube__logs");
	assert.equal(dockerLogs.name, "mcp__docker__logs");
	assert.equal(kubeLogs.score, dockerLogs.score);
	// The namespace still finds the server's tools.
	assert.deepEqual(names(new Bm25Ranker().rank("kubernetes", logs, 8)), ["mcp__kube__logs"]);
});

test("Bm25Ranker ranks the tool sharing more of a Chinese query's terms first", () => {
	const drive = [
		tool("mcp__photos__list", "列出相册里的照片，照片按拍摄时间排序。"),
		tool("mcp__drive__upload", "把本机文件上传至网盘的某个目录，大文件支持断点续传。"),
		tool("mcp__drive__download", "从网盘下载文件到本机。"),
		tool("mcp__drive__share", "给网盘里的文件或文件夹建分享链接。"),
		tool("mcp__mail__send", "发一封邮件，可以上传附件。"),
	].map((entry) => createToolSearchDocument(entry));
	const ranker = new Bm25Ranker();
	// 上传 and 网盘 against 照片 twice: before P65 the photo list came first on its score.
	assert.deepEqual(names(ranker.rank("把照片上传到网盘", drive, 2)), ["mcp__drive__upload", "mcp__photos__list"]);
});

test("Bm25Ranker weighs English names in mixed Chinese-English queries", () => {
	const ci = [
		tool("mcp__ci__status", "查看部署状态：最近一次 deploy、deploy 日志和 deploy 报错。"),
		tool("mcp__ci__deploy", "把当前分支发布到指定环境，跑完迁移后切换流量，等新版本上线。"),
	].map((entry) => createToolSearchDocument(entry));
	const ranker = new Bm25Ranker();
	// Before P65 the three mentions of deploy won.
	assert.deepEqual(names(ranker.rank("deploy", ci, 1)), ["mcp__ci__deploy"]);
	// Two terms covered beat the whole name.
	assert.deepEqual(names(ranker.rank("deploy 日志", ci, 1)), ["mcp__ci__status"]);
});

test("Bm25Ranker keeps document order on ties, and a query in another script names no tool by its length", () => {
	const twins = [tool("first", "Search the web."), tool("second", "Search the web.")].map((entry) =>
		createToolSearchDocument(entry),
	);
	const ranker = new Bm25Ranker();
	assert.deepEqual(names(ranker.rank("search", twins, 8)), ["first", "second"]);
	assert.deepEqual(names(ranker.rank("search", [...twins].reverse(), 8)), ["second", "first"]);
	// The query and the first name are four characters that are not identifier characters, so as identifiers they are
	// the same four underscores; the other name is five.
	const unnamed = [
		tool("天气预报", "查询城市的天气预报。"),
		tool("搜索互联网", "搜索互联网上的网页，也能搜索天气。"),
	].map((entry) => createToolSearchDocument(entry));
	assert.deepEqual(names(ranker.rank("搜索天气", unnamed, 1)), ["搜索互联网"]);
	// The name as written still counts.
	assert.deepEqual(names(ranker.rank("天气预报", unnamed, 1)), ["天气预报"]);
});

test("createToolSearchDocument keeps the name and the namespace out of the text", () => {
	const document = createToolSearchDocument(
		tool("mcp__x__run", "Run it.", { target: { type: "string", description: "What to run" } }),
		{ name: "mcp__x", description: "Kubernetes cluster tools" },
	);
	assert.deepEqual(document, {
		name: "mcp__x__run",
		text: "Run it. target What to run",
		namespaceText: "mcp__x Kubernetes cluster tools",
	});
	assert.deepEqual(createToolSearchDocument(tool("plain", "Plain.")), { name: "plain", text: "Plain." });
});
