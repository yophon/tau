# @yophon/tau-ext-codemode

给 tau 的 Agent 用的 `codemode` 工具：模型写一小段 JavaScript 来调用其他工具，这段程序在 QuickJS 沙箱里运行，只有它的输出回到模型那里。

[English](README.md) · 简体中文

## 什么时候用它

回答一个问题要调用很多次工具时用它：把互不相关的调用合成一批、把几个调用串起来，或者在模型读到之前先筛一遍很大的结果。不用它的话，每次调用都要和模型往返一次，每个结果都进入上下文。它是一个扩展，给 [`@yophon/tau-kernel`](../kernel/README.zh-CN.md) 的 `Agent` 用。脚本里用 `await tools.<name>({ ...args })` 调用工具。脚本自己没有文件系统、网络和定时器，它发起的每个调用都和直接调用一样经过参数校验、扩展处理器和审批。

这个包有两个入口。`@yophon/tau-ext-codemode/node` 自带沙箱，在 Node 里用它。主入口的沙箱由你传入，给用别的方式运行 QuickJS 的宿主用。`codemode` 注册时是未启用的，用 `agent.setActiveTools()` 打开它。tau 的 CLI 已经装了这个扩展，在 CLI 里用 `--tools +codemode` 启用这个工具。

## 适用环境

主入口是纯 ECMAScript，有了沙箱之后，内核能跑的地方它都能跑。`./node` 入口需要 Node：每个脚本在工作线程里的一个 QuickJS WebAssembly 实例中运行，同时最多两个（环境变量 `TAU_CODEMODE_MAX_WORKERS` 可以改这个数），因为过长而被截断的输出会存进一个临时文件。

运行时依赖：`@yophon/tau-kernel`、`@yophon/tau-ext-tool-search`，以及 `@earendil-works/pi-codemode`（脚本解析和 QuickJS 沙箱）。

## 安装

这个包还没有发布到 npm。请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-codemode
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等这个包发布之后：

```bash
npm install @yophon/tau-ext-codemode
```

## 最小用法

按脚本回答的模型发出一次 `codemode` 调用，脚本同时向 `weather` 工具查询两个城市。它在 Node 里运行，不需要 API 密钥。

```ts
import { createNodeCodemodeExtension } from "@yophon/tau-ext-codemode/node";
import { Agent, ExtensionRegistry, type Tool, textResult, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

const parameters = { type: "object", properties: { city: { type: "string" } } };
const execute: Tool["execute"] = async (args) => textResult(`${args.city}: sunny`);
const weather: Tool = { name: "weather", description: "Weather of a city.", parameters, execute };
// The script a model would write: two tool calls in one reply. Only what the script returns comes back.
const code = 'return (await Promise.all(["Oslo", "Rome"].map((city) => tools.weather({ city })))).join("; ");';
const transport = scriptedTransport([{ toolCalls: [{ name: "codemode", arguments: { code } }] }, "Both are sunny."]);
const extensions = await ExtensionRegistry.load([createNodeCodemodeExtension()], { strict: true });
const agent = new Agent({ model: { id: "scripted" }, transport, extensions, tools: [weather] });
agent.setActiveTools([...agent.getActiveTools(), "codemode"]); // registered inactive: switch it on
for await (const event of agent.prompt("Weather in Oslo and Rome?")) {
	if (event.type === "tool_result") console.log(toolResultText(event.result));
}
```

它打印模型收到的唯一一条结果：`Script completed`、一行 `Wall time`，以及 `Output:` 下面的 `Oslo: sunny; Rome: sunny`。

## 导出一览

| 入口 | 导出 | 说明 |
| --- | --- | --- |
| `./node` | `createNodeCodemodeExtension()` | 自带 Node 沙箱的扩展。选项：`getMode`、`getInlineBudget` |
| `./node` | `nodeCodemodeSandbox`、`maxCodemodeWorkers()` | 单独的工作线程沙箱，以及它同时运行的脚本数 |
| `./node` | `.` 的全部导出 | `./node` 入口同时导出主入口的内容，引入一处就够 |
| `.` | `createCodemodeExtension()` | 沙箱由你通过 `sandbox` 传入的扩展。其他选项：`getMode`、`getInlineBudget`、`saveFullOutput` |
| `.` | `CodemodeSandboxFactory`、`CodemodeSandboxInstance` | 沙箱的接口：`create()` 返回一个执行单个脚本的实例 |
| `.` | `CodemodeExtensionOptions`、`CodemodeMode` | 选项的类型。模式 `"on"`（默认）下其他工具照常声明给模型；`"only"` 把模型本来直接调用的工具从请求里去掉，改列在 `codemode` 的描述里 |
| `.` | `createCodemodeTool()`、`executeCodemode()` | 单独的工具，以及运行一个脚本的函数，给自己注册工具的宿主用 |
| `.` | `CodemodeToolDetails`、`CodemodeNestedCall` | `codemode` 结果的 `details`：脚本发起的各个调用及其状态和耗时，给要展示它们的宿主用 |

## 文档

- [内置扩展包一览](../../docs/zh/extensions/built-in.md)
- [注册工具和命令](../../docs/zh/extensions/tools-and-commands.md)：`exposure` 字段，它决定脚本能不能调用一个工具
- [连接器](../../docs/zh/cli/connectors.md)：工具由脚本调用的 MCP 服务器
- [CLI 设置](../../docs/zh/cli/settings.md)：`codemode.mode` 和 `codemode.inlineBudget`
- [全部的包](../../docs/zh/reference/packages.md)
