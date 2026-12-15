# @yophon/tau-ext-mcp

给 Node 宿主用的 MCP 扩展：把 MCP 服务器作为本地进程启动，或者通过 HTTP 连接它们，并把服务器的工具登记成 tau 的工具。

[English](README.md) · 简体中文

## 什么时候用它

在 Node 程序里要让 Agent 用上 MCP（Model Context Protocol）服务器的工具时用它。配置里写了 `command` 的服务器作为子进程启动，通过 stdio 通信；写了 `url` 的走 Streamable HTTP，服务器要求登录时支持 OAuth。每个工具登记成一个 tau 工具，名字是 `mcp__<服务器名>__<工具名>`。服务器提供的资源和提示词也能用：资源通过另外三个工具读取，提示词在支持斜杠命令的宿主里成为命令。

它建立在纯 ECMAScript 的核心 [`@yophon/tau-ext-mcp-http`](../ext-mcp-http/README.zh-CN.md) 之上。不在 Node 里（浏览器、React Native、小程序、QuickJS）时请改装那个包。命令行工具 `tau` 已经内置这个扩展，并从自己的配置文件里读取服务器列表。

## 适用环境

只能在 Node 里运行：它用到了子进程、文件系统和 `defaultPlatform()`。

运行时依赖：`@yophon/tau-kernel`、`@yophon/tau-ext-mcp-http` 和 `cross-spawn`（让服务器命令在 Windows 和其他系统上以同样的方式启动）。

## 安装

npm 上有 `@yophon/tau-ext-mcp@0.2.0`，它是用比这个仓库更早的代码构建的，本页描述的是仓库里的版本。在新版本发布之前，请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-mcp
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等 npm 上有了当前版本之后：

```bash
npm install @yophon/tau-ext-mcp
```

## 最小用法

一个 Agent 调用 stdio MCP 服务器上的 `echo` 工具，服务器用 `node server.mjs` 启动。把命令和工具名换成你自己服务器的。模型是按脚本回答的，所以不需要 API 密钥。

```ts
import { createMcpExtension } from "@yophon/tau-ext-mcp";
import { Agent, defaultPlatform, ExtensionRegistry, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

// A server with `command` runs as a child process; one with `url` is reached over HTTP.
const servers = [{ name: "demo", command: "node", args: ["server.mjs"] }];
const extensions = await ExtensionRegistry.load([createMcpExtension({ servers })], { strict: true });
// A scripted model that calls the server's `echo` tool; use a real model channel instead.
const call = { name: "mcp__demo__echo", arguments: { text: "hello" } };
const transport = scriptedTransport([{ toolCalls: [call] }, "Done."]);
const agent = new Agent({ platform: defaultPlatform(), model: { id: "scripted" }, transport, extensions });

await extensions.notifySessionStart("startup", agent.extensionContext()); // servers start connecting here
for await (const event of agent.prompt("Say hello through the server"))
	if (event.type === "tool_result") console.log(toolResultText(event.result));
await extensions.close(); // stops the child processes
```

用仓库里的测试服务器（把 `packages/ext-mcp/test/mock-mcp-server.mjs` 复制成 `server.mjs`）运行时，它打印 `mcp:hello`。有两个调用容易漏掉。服务器是在宿主发出 `session_start` 时开始连接的，所以不调用 `notifySessionStart()` 就没有任何服务器工具。不调用 `close()` 的话，服务器进程会一直运行，程序不会退出。

## 导出一览

| 导出 | 说明 |
| --- | --- |
| `createMcpExtension()` | 返回扩展。服务器在 `session_start` 时在后台并行连接；第一次提问会等待那些工具直接声明给模型的服务器 |
| `McpExtensionOptions` | `servers`、`onStatus`、`startupWaitMs`（第一次提问最多等多久，默认 10000）、`cwd`（告诉服务器的工作目录）、`elicit`（回答服务器向用户提出的问题）、`protocolNegotiation`（默认 `"auto"`，`"legacy"` 只用初始化握手），以及 `resourceTools`、`images`、`promptCommands`、`resourceMentions`、`waitTool` 几个开关 |
| `McpServerConfig` | 一个服务器的配置：`name`，加上 `command`、`args`、`cwd`、`env`、`inheritEnv` 这一组，或者 `url`、`headers`、`auth` 这一组；另有 `timeoutMs`、`description`、`exposure`、`toolExposure`、`toolRisk`、`riskFromAnnotations` |
| `McpServerStatus` | `onStatus` 收到的内容：`server`、`state`（`"connecting"`、`"connected"`、`"offline"`）、`toolCount`、`protocolVersion`、`error` |
| `createMcpOAuth()`、`McpOAuthFileStore` | 给服务器的 `auth` 选项用的令牌提供者，以及保存令牌的文件 |
| `signInMcpServer()`、`probeOAuthChallenge()` | 某个服务器的浏览器登录流程，以及检查某个服务器是否要求登录 |
| `elicitWithUi()` | 通过宿主的对话框（`ctx.ui`）把服务器的问题交给用户；在你的 `elicit` 处理函数里调用它 |
| `StdioTransport` | 单独使用的 stdio 传输层，配合 `@yophon/tau-ext-mcp-http` 的 `McpClient` 使用 |

## 文档

- [CLI 里连接外部服务](../../docs/zh/cli/connectors.md)：配置文件、登录和排错
- [协议支持一览](../../docs/zh/reference/protocols.md)：MCP 的哪些部分已经实现
- [扩展的生命周期](../../docs/zh/extensions/lifecycle.md)：`session_start` 和关闭注册表
- [内置扩展包一览](../../docs/zh/extensions/built-in.md)
- [全部的包](../../docs/zh/reference/packages.md)
