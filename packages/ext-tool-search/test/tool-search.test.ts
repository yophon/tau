import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent, type AgentEvent, ExtensionRegistry, type Tool, textResult } from "@yophon/tau-kernel";
import { fakePlatform, makeSseResponse, textTurn, toolCallTurn } from "../../kernel/test/helpers.ts";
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

test("tool_search loads deferred tools for the next request; it registers inactive", async () => {
	const requests: unknown[] = [];
	const registry = await ExtensionRegistry.load([
		createToolSearchExtension(),
		(api) => {
			for (const entry of tools.slice(0, 3)) api.registerTool({ ...entry, exposure: "deferred" });
			api.registerTool(tool("plain", "A direct tool."));
		},
	]);
	const agent = new Agent({
		config: { baseUrl: "http://mock/v1", apiKey: "k", model: "m" },
		platform: fakePlatform(
			[
				makeSseResponse(textTurn("no search yet")),
				makeSseResponse(toolCallTurn("tool_search", { query: "issues" })),
				makeSseResponse(toolCallTurn("tool_search", { query: "kubernetes" })),
				makeSseResponse(textTurn("done")),
			],
			requests,
		),
		extensions: registry,
	});
	const names = (index: number) =>
		((requests[index] as { tools?: { function: { name: string } }[] }).tools ?? []).map((entry) => entry.function.name);
	await drain(agent.prompt("first"));
	assert.deepEqual(names(0), ["plain"], "tool_search is registered inactive");

	agent.setActiveTools([...agent.getActiveTools(), "tool_search"]);
	await drain(agent.prompt("find issue tools"));
	assert.deepEqual(names(1).sort(), ["plain", "tool_search"]);
	assert.deepEqual(names(2).sort(), ["mcp__github__list_issues", "mcp__linear__search_issues", "plain", "tool_search"]);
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
	const agent = new Agent({
		config: { baseUrl: "http://mock/v1", apiKey: "k", model: "m" },
		platform: fakePlatform([]),
		extensions: registry,
	});
	const search = registry.tools.get("tool_search");
	assert.ok(search);
	const result = await search.execute({ query: "查找聊天记录", limit: 1 });
	assert.deepEqual(result.details, { loaded: ["mcp__chat__search_history"] });
	assert.ok(agent.getActiveTools().includes("mcp__chat__search_history"));
});
