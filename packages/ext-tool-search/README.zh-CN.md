# @yophon/tau-ext-tool-search

给 tau 的 Agent 用的 `tool_search` 工具：模型在没有向它声明的工具里搜索，搜到的工具从它的下一次请求起可用。

[English](README.md) · 简体中文

## 什么时候用它

Agent 的工具多到不想在每次请求里都描述一遍时用它，典型情况是连了好几个 MCP 服务器。注册时写了 `exposure: "deferred"` 或 `"codemode"` 的工具不会出现在请求里。模型用几个关键词调用 `tool_search`；扩展用 BM25 在这些未声明工具的名字、描述和参数描述上排序，并启用最匹配的几个。启用工具集的变化和其他变化一样记进会话，所以会话续接之后仍然有效。

`tool_search` 自己注册时是未启用的。像下面的例子那样用 `agent.setActiveTools()` 打开它。MCP 扩展 [`@yophon/tau-ext-mcp-http`](../ext-mcp-http/README.zh-CN.md) 在某个服务器的工具被延后时会自动打开它。tau 的 CLI 已经装了这个扩展，在 CLI 里用 `--tools +tool_search` 启用这个工具。

## 适用环境

纯 ECMAScript；内核能跑的地方它都能跑，不需要宿主提供任何能力。

运行时依赖：`@yophon/tau-kernel`。

## 安装

这个包还没有发布到 npm。请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-tool-search
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等这个包发布之后：

```bash
npm install @yophon/tau-ext-tool-search
```

## 最小用法

一个带一个延后工具的 Agent。按脚本回答的模型搜索这个工具，搜索把它加载进来。不需要 API 密钥。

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

它先打印工具的结果：`Loaded 1 tool. They are available from your next call:` 和 `- list_issues: List open issues.`，然后打印已启用的工具，其中已经有了 `list_issues`。

## 导出一览

| 导出 | 说明 |
| --- | --- |
| `createToolSearchExtension()` | 扩展本身。没有选项，把 `tool_search` 注册成未启用，风险标记为 `low` |
| `createToolSearchTool()` | 单独的工具。它的 `tools` 选项是用来搜索和启用工具的对象，扩展的 `api` 就符合要求 |
| `Bm25Ranker`、`ToolRanker` | 排序器和排序器的接口。`rank(query, documents, limit)` 返回工具名和分数 |
| `createToolSearchDocument()` | 一个工具的检索字段：名字、描述连同参数结构里的描述、所属的命名空间 |
| `tokenize()` | 把一段文字切成词。中文这类不用空格分词的文字切成两个字一组 |
| `TOOL_SEARCH_TOOL_NAME`、`DEFAULT_TOOL_SEARCH_LIMIT` | 名字 `"tool_search"`；一次搜索默认最多加载的工具数 8 |

## 文档

- [内置扩展包一览](../../docs/zh/extensions/built-in.md)
- [注册工具和命令](../../docs/zh/extensions/tools-and-commands.md)：工具的 `exposure` 字段
- [连接器](../../docs/zh/cli/connectors.md)：MCP 服务器的工具以什么方式交给模型
- [全部的包](../../docs/zh/reference/packages.md)
