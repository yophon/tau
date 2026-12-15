# @yophon/tau-kernel

tau 的 Agent 循环：把对话发给模型，执行模型要调用的工具，再把结果发回去，直到模型给出回答。它能在任何 JavaScript 引擎里运行，没有运行时依赖。

[English](README.md) · 简体中文

## 什么时候用它

要把 Agent 嵌进自己的程序时用它：对话窗口、编码助手、需要模型调用你的函数的后台任务。内核不认识任何模型协议，也不带任何工具。模型通道通常来自 [`@yophon/tau-providers`](../providers/README.zh-CN.md)，工具由你自己写，或者来自 [`@yophon/tau-tools`](../tools/README.zh-CN.md)。审批、重试、上下文压缩、会话文件都在各自的包里，需要时再装；[`@yophon/tau-assembly`](../assembly/README.zh-CN.md) 一次调用就能装好常用的那一组。

这个包有三种入口，另有一个测试用的入口：

- **`@yophon/tau-kernel`** 是默认的 `Agent`。它保存会话日志、运行扩展、调度工具，并把运行期间到达的消息排进队列。后两种入口都不合适时，从这里开始。
- **`@yophon/tau-kernel/loop`** 是轻量循环 `runLoop()`。消息由你的程序保存，每次调用时把历史传进去；没有 Agent 对象，没有会话日志，也没有扩展。
- **`@yophon/tau-kernel/compose`** 配合 **`@yophon/tau-kernel/standard`**，用你选定的部件组装 Agent：自己的循环驱动、会话日志或工具执行器。没有选用的部件不会进入打包产物。
- **`@yophon/tau-kernel/testing`** 提供 `scriptedTransport()`，一个按脚本回答的模型通道。测试宿主或扩展时不需要 API 密钥。

## 适用环境

纯 ECMAScript。语言标准之外的东西（网络、UTF-8 解码、定时器、随机数）都经过 `Platform` 接口取得。在 Node 和浏览器里，`defaultPlatform()` 用全局的 `fetch` 和 `TextDecoder` 构造出一个 `Platform`。React Native 和微信小程序使用适配器 [`@yophon/tau-host-rn`](../host-rn/README.zh-CN.md) 和 [`@yophon/tau-host-weapp`](../host-weapp/README.zh-CN.md)；在裸 QuickJS 这类引擎里，`Platform` 由宿主自己写。

运行时依赖：无。

## 安装

npm 上有 `@yophon/tau-kernel@0.2.0`，它比这个仓库里的代码旧：只有主入口，接口也和本页描述的不同。在新版本发布之前，请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/kernel
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。等 npm 上有了当前版本之后：

```bash
npm install @yophon/tau-kernel
```

## 最小用法

一个带一个自定义工具的 Agent。模型是按脚本回答的，所以运行它不需要 API 密钥；要连接真实的模型，把 `transport` 换成 `@yophon/tau-providers` 提供的模型通道。

<!-- snippet: examples/embed/bare-agent.ts#bare-agent -->
```ts
import { Agent, defaultPlatform, type Tool, textResult, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

const add: Tool = {
	name: "add",
	description: "Add two numbers.",
	parameters: {
		type: "object",
		properties: { a: { type: "number" }, b: { type: "number" } },
		required: ["a", "b"],
	},
	execute: async (args) => textResult(String(Number(args.a) + Number(args.b))),
};

// A scripted model: its first reply calls the tool, its second answers with the result in hand.
const transport = scriptedTransport([{ toolCalls: [{ name: "add", arguments: { a: 2, b: 40 } }] }, "2 + 40 = 42."]);
const agent = new Agent({ platform: defaultPlatform(), model: { id: "scripted" }, transport, tools: [add] });

for await (const event of agent.prompt("What is 2 + 40?")) {
	if (event.type === "tool_start")
		console.log(`[tool] ${event.toolCall.name}(${JSON.stringify(event.toolCall.arguments)})`);
	if (event.type === "tool_result") console.log(`[tool result] ${toolResultText(event.result)}`);
	if (event.type === "text_delta") process.stdout.write(event.delta);
}
console.log();
```

它依次打印工具调用、工具的结果 `42` 和回答 `2 + 40 = 42.`

## 导出一览

| 入口 | 导出 | 说明 |
| --- | --- | --- |
| `.` | `Agent` | Agent 本身。`agent.prompt(input)` 返回一个可以异步迭代的事件流；`steer()`、`followUp()`、`abort()`、`resume()` 用来控制一次运行 |
| `.` | `defaultPlatform()`、`Platform` | 用全局 `fetch` 构造的 `Platform`，以及没有全局 `fetch` 的环境里宿主要实现的接口 |
| `.` | `Tool`、`textResult()`、`errorResult()`、`toolResultText()` | 工具的定义，以及构造和读取工具结果的辅助函数 |
| `.` | `ExtensionRegistry`、`Extension`、`createServiceKey()` | 加载扩展、扩展的类型、扩展之间共享服务时用的带类型的键 |
| `.` | `SessionRecorder`、`InMemorySessionStore`、`SessionStore`、`restoreSession()` | 会话日志、内存存储、存储的接口、把存下的会话读回来 |
| `.` | `ChatTransport`、`FileSystem`、`Shell` | 接口：模型通道，以及文件工具和 Shell 工具需要的能力 |
| `.` | `TauError`、`describeError()` | 带 `code` 的错误类；取任意抛出值的消息并附上最内层的原因 |
| `./loop` | `runLoop()`、`inspectHistory()` | 轻量循环；检查一段存下的历史里有没有还缺结果的工具调用 |
| `./loop/tools` | `fixedTools()` | 给轻量循环用的一组固定的工具 |
| `./testing` | `scriptedTransport()`、`assistantMessage()` | 按脚本回答的模型通道；把一段简写补全成完整的助手消息 |
| `./compose` | `AgentCore`、`createSessionLog()`、`noToolExecution` | 用指定部件组装的 Agent，以及循环驱动、会话日志、工具执行器的接口 |
| `./standard` | `createTurnLoop`、`batchToolExecution` | 标准循环和标准工具执行器，供只替换一部分部件的组合取用 |

## 文档

- [tau 是什么](../../docs/zh/guide/what-is-tau.md)和[快速开始](../../docs/zh/guide/quickstart.md)
- [三种入口怎么选](../../docs/zh/guide/entry-points.md)
- 嵌入：[自定义工具](../../docs/zh/embed/tools.md)、[审批](../../docs/zh/embed/approvals.md)、[会话](../../docs/zh/embed/sessions.md)、[取消和插话](../../docs/zh/embed/control.md)、[错误处理](../../docs/zh/embed/errors.md)、[不用密钥做测试](../../docs/zh/embed/testing.md)
- [轻量循环](../../docs/zh/embed/loop.md)和[更换循环、会话日志或工具执行器](../../docs/zh/embed/compose.md)
- [写一个扩展](../../docs/zh/extensions/first-extension.md)
- [平台支持](../../docs/zh/platforms/support.md)
- 参考：[事件](../../docs/zh/reference/events.md)、[错误](../../docs/zh/reference/errors.md)、[全部的包](../../docs/zh/reference/packages.md)
