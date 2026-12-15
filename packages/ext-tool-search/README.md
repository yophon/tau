# @yophon/tau-ext-tool-search

The `tool_search` tool for a tau agent: the model searches the tools that were not declared to it, and the matches become available from its next request.

English · [简体中文](README.zh-CN.md)

## When to use it

Use it when an agent has more tools than you want to describe in every request, typically after connecting several MCP servers. A tool registered with `exposure: "deferred"` or `"codemode"` is left out of the request. The model calls `tool_search` with a few keywords; the extension ranks the undeclared tools with BM25 over their names, descriptions and parameter descriptions, and activates the best matches. The change of the active tool set is recorded in the session like any other, so it is still there after the session is resumed.

`tool_search` itself is registered inactive. Turn it on with `agent.setActiveTools()`, as in the example below. The MCP extension [`@yophon/tau-ext-mcp-http`](../ext-mcp-http/README.md) turns it on by itself when a server's tools are deferred. The tau CLI already loads this extension; there the tool is enabled with `--tools +tool_search`.

## Runs on

Pure ECMAScript; it runs wherever the kernel does and needs no capability from the host.

Runtime dependencies: `@yophon/tau-kernel`.

## Install

This package is not on npm yet. Install it from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-tool-search
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once the package is published:

```bash
npm install @yophon/tau-ext-tool-search
```

## Usage

An agent with one deferred tool. The scripted model searches for it, and the search loads it. No API key is needed.

```ts
import { createToolSearchExtension } from "@yophon/tau-ext-tool-search";
import { Agent, ExtensionRegistry, type Tool, textResult, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

const parameters = { type: "object", properties: { repo: { type: "string" } } };
const execute: Tool["execute"] = async () => textResult("none");
// "deferred": not declared to the model until a search finds it.
const tool: Tool = { name: "list_issues", description: "List open issues.", parameters, execute, exposure: "deferred" };
const extensions = await ExtensionRegistry.load([createToolSearchExtension(), (api) => api.registerTool(tool)]);
const transport = scriptedTransport([{ toolCalls: [{ name: "tool_search", arguments: { query: "issues" } }] }, "Yes."]);
const agent = new Agent({ model: { id: "scripted" }, transport, extensions });
agent.setActiveTools([...agent.getActiveTools(), "tool_search"]); // registered inactive: switch it on
for await (const event of agent.prompt("Are there open issues?")) {
	if (event.type === "tool_result") console.log(toolResultText(event.result));
}
console.log(agent.getActiveTools());
```

It prints the tool's result, `Loaded 1 tool. They are available from your next call:` followed by `- list_issues: List open issues.`, and then the active tools, which now include `list_issues`.

## Exports

| Export | What it is |
| --- | --- |
| `createToolSearchExtension()` | The extension. It has no options and registers `tool_search` inactive, with risk `low` |
| `createToolSearchTool()` | The tool on its own. Its `tools` option is the object it searches and activates through; an extension's `api` fits |
| `Bm25Ranker`, `ToolRanker` | The ranker, and the interface of a ranker. `rank(query, documents, limit)` returns names with scores |
| `createToolSearchDocument()` | The search fields of one tool: its name, its description with the schema's descriptions, and its namespace |
| `tokenize()` | The terms of a text. Scripts written without spaces, such as Chinese, become two-character terms |
| `TOOL_SEARCH_TOOL_NAME`, `DEFAULT_TOOL_SEARCH_LIMIT` | The name `"tool_search"`, and the number of tools one search loads at most by default, 8 |

## Documentation

- [Built-in extension packages](../../docs/en/extensions/built-in.md)
- [Registering tools and commands](../../docs/en/extensions/tools-and-commands.md): the `exposure` field of a tool
- [Connectors](../../docs/en/cli/connectors.md): the exposure of an MCP server's tools
- [All packages](../../docs/en/reference/packages.md)
