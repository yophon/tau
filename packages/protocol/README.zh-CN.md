# @yophon/tau-protocol

`tau/1` 协议的客户端一侧。`tau/1` 是运行中的 tau 和它的客户端之间的协议；这个包提供消息的类型定义、JSON-RPC 收发、几种传输方式（标准输入输出、socket、WebSocket）和带类型的客户端 `TauClient`。

[English](README.md) · 简体中文

## 什么时候用它

要给 tau CLI 提供的会话写自己的客户端时用它：桌面窗口、聊天机器人、编辑器插件。会话由 `tau serve` 持有；客户端新开或加入一个会话，发消息，在回复流式输出时以通知的形式收到它，并回答审批请求。几个客户端可以同时接在同一个会话上。tau 的终端界面和网页客户端都建在这个包上。

把 Agent 嵌进自己的程序不需要它。那是 [`@yophon/tau-kernel`](../kernel/README.zh-CN.md) 的事：内核运行在你的进程里，中间没有协议。这个包里也没有服务端，服务端在 [`@yophon/tau-cli`](../cli/README.zh-CN.md) 里。

## 适用环境

纯 ECMAScript：Node、浏览器和其他任何 JavaScript 引擎。各种传输方式用的流或 socket 都由你传入（`createWebSocketTransport()` 接受浏览器的 `WebSocket`，也接受 Node 上的 `ws`），所以包本身不碰任何宿主 API。

运行时依赖：无。

## 安装

这个包还没有发布到 npm。请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/protocol
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等这个包发布之后：

```bash
npm install @yophon/tau-protocol
```

## 最小用法

一个客户端：把 `tau serve` 作为子进程启动，开一个会话，边收边打印回复。服务端使用 tau 已经配置好的模型（环境变量或 `~/.tau/models.json`），所以要先配好模型。

```ts
import { spawn } from "node:child_process";
import { createLineTransport, TauClient } from "@yophon/tau-protocol";

// `tau serve` speaks tau/1 on standard input and output, one JSON message per line.
// Run as: node client.ts <tau clone>/packages/cli/src/main.ts
const server = spawn(process.execPath, [process.argv[2], "serve"], { stdio: ["pipe", "pipe", "inherit"] });
const transport = createLineTransport({ write: (line) => server.stdin.write(line) });
server.stdout.setEncoding("utf8").on("data", (chunk: string) => transport.feed(chunk));

const client = new TauClient(transport, { name: "my-client" });
await client.initialize();
client.on("item/agentMessage/delta", ({ delta }) => process.stdout.write(delta));
client.on("turn/completed", () => server.stdin.end()); // closing its input stops the server
const { thread } = await client.startThread({ ephemeral: true });
await client.startTurn(thread.id, "Say hello in one sentence.");
```

需要审批的工具调用会以 `item/tool/requestApproval` 请求的形式到达客户端，对话框则是 `ui/request`；用 `client.handle()` 回答它们。

## 导出一览

| 导出 | 说明 |
| --- | --- |
| `TauClient` | 带类型的客户端：`initialize()`、`startThread()`、`resumeThread()`、`listThreads()`、`readThread()`、`startTurn()`、`steer()`、`interrupt()`；其他方法用 `call()`，通知用 `on()`，服务端发来的请求用 `handle()` |
| `createLineTransport()` | 建在文本流上的传输，一行一条 JSON 消息：标准输入输出，或者本机 socket |
| `createWebSocketTransport()` | 建在已打开的 WebSocket 上的传输，一帧一条 JSON 消息 |
| `createMemoryTransportPair()` | 同一个进程里相连的两端，用于测试，或者客户端和服务端在同一个进程里的情况 |
| `MessageTransport` | 传输的接口，用来写自己的传输 |
| `JsonRpcPeer`、`JsonRpcError`、`ERROR_CODES` | JSON-RPC 2.0 的一端，两个方向都能发请求和应答；以及它的错误类和错误码 |
| `PROTOCOL_VERSION` | 字符串 `"tau/1"` |
| `ClientRequests`、`ServerNotifications`、`ServerRequests` | 用类型写出的协议：每个方法的参数和结果，每种通知的内容 |
| `ThreadInfo`、`Item`、`UserInput`、`JoinResult` | 消息里传递的数据：会话、对话里的一项、用户输入、加入会话的结果 |

## 文档

- [常驻服务与 `tau/1` 协议](../../docs/zh/cli/daemon.md)：怎么运行服务端，以及协议参考
- [用程序驱动 tau](../../docs/zh/cli/automation.md)：驱动 CLI 的其他方式，不需要完整客户端时用
- [协议与规范支持一览](../../docs/zh/reference/protocols.md)
- [全部的包](../../docs/zh/reference/packages.md)
