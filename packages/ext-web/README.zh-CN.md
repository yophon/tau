# @yophon/tau-ext-web

给 tau 的 Agent 用的两个联网工具：`web_fetch` 把网页读成 Markdown，`web_search` 用你自己的密钥调用搜索服务。

[English](README.md) · 简体中文

## 什么时候用它

需要模型阅读文档、issue 等网页，或者上网查资料时用它。它是一个扩展：装进 [`@yophon/tau-kernel`](../kernel/README.zh-CN.md) 的 `Agent` 所用的扩展注册表。`web_fetch` 始终会注册。`web_search` 只在传了 `search` 配置时才注册：Brave、Tavily、Exa 要给 API 密钥，SearXNG 要给实例地址。

两个工具都带风险标记：`web_fetch` 是 `medium`（网址可能把数据带出去），`web_search` 是 `low`。[`@yophon/tau-permissions`](../permissions/README.zh-CN.md) 的审批步骤会读这个标记；没有装那个包时，抓取网页之前不会有任何询问。tau 的 CLI 已经装了这个扩展，只有自己嵌入内核时才需要单独安装。

## 适用环境

纯 ECMAScript。请求经过宿主 `Platform` 的 `fetch` 发出，所以内核能跑的地方这两个工具都能用。在浏览器里，抓取的每个网页都受跨域规则限制。请求超时（默认 30 秒）依赖 `Platform.sleep`；宿主没有提供它时，只有取消运行才能中止请求。

运行时依赖：`@yophon/tau-kernel`。

## 安装

这个包还没有发布到 npm。请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-web
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等这个包发布之后：

```bash
npm install @yophon/tau-ext-web
```

## 最小用法

一个由模型调用 `web_fetch` 的 Agent。模型是按脚本回答的，网络也换成了一个固定的页面，所以它可以离线运行，不需要 API 密钥。

```ts
import { createWebExtension } from "@yophon/tau-ext-web";
import { Agent, defaultPlatform, ExtensionRegistry, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

// A stand-in for the network, so that this runs offline. Drop `fetch` to reach real pages.
const page = "<html><title>Docs</title><main><h1>Install</h1><p>Run <code>npm ci</code>.</p></main></html>";
const fetch = async () => new Response(page, { headers: { "content-type": "text/html" } });
const platform = { ...defaultPlatform(), fetch };

const extensions = await ExtensionRegistry.load([createWebExtension()], { strict: true });
const call = { name: "web_fetch", arguments: { url: "https://example.com/docs" } };
const transport = scriptedTransport([{ toolCalls: [call] }, "The page says to run npm ci."]);
const agent = new Agent({ platform, model: { id: "scripted" }, transport, extensions });
for await (const event of agent.prompt("How do I install it?")) {
	if (event.type === "tool_result") console.log(toolResultText(event.result));
}
```

它打印出模型收到的内容：标题 `# Docs`、带网址的 `Source:` 一行、转成 Markdown 的正文。要加上 `web_search`，调用 `createWebExtension({ search: { provider: "brave", apiKey } })`。

## 导出一览

| 导出 | 说明 |
| --- | --- |
| `createWebExtension()` | 扩展本身。选项有 `search`、`timeoutMs`、`userAgent`，以及备用的 `platform` |
| `createWebFetchTool()` | 单独的 `web_fetch` 工具，给自己注册工具的宿主用 |
| `createWebSearchTool()` | 单独的 `web_search` 工具，对应一份搜索配置 |
| `WebExtensionOptions`、`WebSearchConfig`、`WebSearchProvider` | 选项的类型。`WebSearchProvider` 是 `"brave"`、`"tavily"`、`"exa"` 或 `"searxng"` |
| `htmlToMarkdown()` | `web_fetch` 使用的转换函数：取 HTML 页面的正文转成 Markdown，链接改成绝对地址 |
| `WEB_FETCH_MAX_BYTES`、`WEB_FETCH_MAX_DOWNLOAD` | 上限：每个结果 50 KB 文本（模型传 `offset` 接着读），每次下载 5 MB |

## 文档

- [内置扩展包一览](../../docs/zh/extensions/built-in.md)
- [审批](../../docs/zh/embed/approvals.md)：风险标记怎么起作用
- [CLI 设置](../../docs/zh/cli/settings.md)：`webSearch` 设置项
- [全部的包](../../docs/zh/reference/packages.md)
