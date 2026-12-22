# @yophon/tau-ext-mcp-http

tau 的 MCP 客户端和扩展，走 Streamable HTTP：按 URL 连接 MCP 服务器，把服务器的工具登记成 tau 的工具。

[English](README.md) · 简体中文

## 什么时候用它

宿主不是 Node，又要让 Agent 用上远程 MCP（Model Context Protocol）服务器的工具时用它：浏览器、React Native、微信小程序、裸 QuickJS 引擎。它直接按 MCP 规范实现，没有用官方 SDK，所有请求都经过你传入的 `Platform`，所以在官方 SDK 跑不了的环境里也能运行。服务器的每个工具登记成一个 tau 工具，名字是 `mcp__<服务器名>__<工具名>`。

在 Node 里请改装 [`@yophon/tau-ext-mcp`](../ext-mcp/README.zh-CN.md)：它建立在这个包之上，多了以本地进程方式启动的服务器（stdio）和 OAuth 登录。大多数 Node 用户不需要直接安装这个包。

## 适用环境

纯 ECMAScript，内核能运行的地方它都能运行。在浏览器里，MCP 服务器必须允许来自你页面的跨域请求。连接和列出工具时的超时要用 `Platform.sleep`，没有它就没有超时。

运行时依赖：`@yophon/tau-kernel` 和 `@yophon/tau-host-ext`。

## 安装

npm 上有 `@yophon/tau-ext-mcp-http@0.2.0`，它是用比这个仓库更早的代码构建的，本页描述的是仓库里的版本。在新版本发布之前，请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-mcp-http
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等 npm 上有了当前版本之后：

```bash
npm install @yophon/tau-ext-mcp-http
```

## 最小用法

一个 Agent 调用位于 `http://127.0.0.1:8123/mcp` 的 MCP 服务器上的 `read_file` 工具。把 URL 和工具名换成你自己服务器的。模型是按脚本回答的，所以不需要 API 密钥。

```ts
import { createHttpMcpExtension } from "@yophon/tau-ext-mcp-http";
import { Agent, defaultPlatform, ExtensionRegistry, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

const platform = defaultPlatform();
const servers = [{ name: "files", url: "http://127.0.0.1:8123/mcp" }]; // your MCP server
const mcp = createHttpMcpExtension({ servers, platform, onStatus: (status) => console.log(status) });
const extensions = await ExtensionRegistry.load([mcp.extension], { strict: true });
await mcp.connect(); // lists each server's tools and registers them as mcp__<server>__<tool>

// A scripted model that calls one of the server's tools; use a real model channel instead.
const call = { name: "mcp__files__read_file", arguments: { path: "hello.txt" } };
const transport = scriptedTransport([{ toolCalls: [call] }, "Done."]);
const agent = new Agent({ platform, model: { id: "scripted" }, transport, extensions });
for await (const event of agent.prompt("Read hello.txt"))
	if (event.type === "tool_result") console.log(toolResultText(event.result));
```

对着仓库里的测试服务器（`node test-fixtures/mcp-http-server.mjs --dir <目录> --port 8123`）运行时，它先打印 `connecting` 和带 `toolCount: 2` 的 `connected` 两个状态，再打印 `hello.txt` 的内容。那个 URL 上没有服务器时，`connect()` 不会抛错：状态是 `offline` 并带着错误信息，工具调用的结果是 `Unknown tool`。服务器需要令牌时，加上 `headers: { Authorization: "Bearer <token>" }`。

## 导出一览

| 导出 | 说明 |
| --- | --- |
| `createHttpMcpExtension()` | 返回 `{ extension, connect }`。`connect()` 连接所有还没连上的服务器，服务器连不上时也不会拒绝；`session_start` 事件也会调用它 |
| `HttpMcpOptions` | `servers`、`platform`（必填，所有 HTTP 请求都走它）、`onStatus`、`serverNotifications`（为每个服务器保持一条长连接来接收工具列表的变化，默认关闭）、`protocolNegotiation`（设为 `"auto"` 时先探测 MCP 2026-07-28，默认 `"legacy"`） |
| `HttpMcpServerConfig` | 一个服务器的配置：`name`、`url`、`headers`、`timeoutMs`、`description`、`exposure` 和 `toolExposure`（`"direct"`、`"deferred"`、`"codemode"` 或 `"hidden"`）、`riskFromAnnotations` |
| `HttpMcpStatus` | `onStatus` 收到的内容：`server`、`state`（`"connecting"`、`"connected"`、`"offline"`）、`toolCount`、`protocolVersion`、`error` |
| `McpClient` | 单独使用的协议客户端，供不经过 Agent 直接和服务器通信的代码使用 |
| `StreamableHttpTransport` | 客户端的 HTTP 传输层 |
| `createMcpServers()`、`McpTransport` | 扩展的核心，可以配上你自己的传输层工厂；`@yophon/tau-ext-mcp` 就建立在它之上 |
| `McpError`、`McpHttpError`、`McpTimeoutError` | 客户端的错误类：服务器返回的 JSON-RPC 错误、HTTP 失败、请求超时 |

## 文档

- [协议支持一览](../../docs/zh/reference/protocols.md)：MCP 的哪些部分已经实现
- [CLI 里连接外部服务](../../docs/zh/cli/connectors.md)
- [内置扩展包一览](../../docs/zh/extensions/built-in.md)
- [浏览器](../../docs/zh/platforms/browser.md)和[裸 QuickJS](../../docs/zh/platforms/quickjs.md)
- [全部的包](../../docs/zh/reference/packages.md)
