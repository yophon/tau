# @yophon/tau-ext-subagents

一个扩展：给模型一个 `subagent` 工具，把任务交给有独立上下文的子 Agent，只把结果拿回来。

[English](README.md) · 简体中文

## 什么时候用它

当一项任务会让主对话塞满只用一次的材料时用它：在代码库里搜索、审查一次改动、同时尝试几种做法。模型调用 `subagent` 时可以只给一个任务，也可以给最多 8 个并行任务（同时运行 4 个），或者给一条链，链上的每一步都能拿到上一步的输出。加上 `background: true` 时调用立刻返回，结果稍后作为一条后续消息送达。另一个工具 `send_message` 用来带着完整历史继续一个已经结束的子代理，或者给仍在运行的子代理插话。

子 Agent 和父 Agent 运行在同一个进程里。这个扩展自己不创建子 Agent：宿主要传入 `createAgent`，不传的话每次调用都返回 “Subagents are not available in this host.”。省事的做法是用 [`@yophon/tau-assembly`](../assembly/README.zh-CN.md)：`createAssembly({ subagents: {} })` 会装上这个扩展，并且创建出来的子 Agent 保留父 Agent 的审批、压缩和重试。自己组装注册表时才直接使用这个包。

## 适用环境

纯 ECMAScript，内核能运行的地方它都能运行。包里内置了四个子代理定义（`worker`、`scout`、`planner`、`reviewer`）。读取你自己的定义文件、把子代理存到会话旁边，都要经过 `ctx.capabilities.fs`；没有文件系统时只有内置的定义，也不会存盘。

运行时依赖：`@yophon/tau-kernel`、`@yophon/tau-permissions` 和 `@yophon/tau-host-ext`。

## 安装

npm 上有 `@yophon/tau-ext-subagents@0.2.0`，它是用比这个仓库更早的代码构建的，本页描述的是仓库里的版本。在新版本发布之前，请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-subagents
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等 npm 上有了当前版本之后：

```bash
npm install @yophon/tau-ext-subagents
```

## 最小用法

父 Agent 把一个任务交给内置的 `worker` 子代理。模型是按脚本回答的，所以运行它不需要 API 密钥：第一条回复是父 Agent 的工具调用，第二条是子 Agent 的回答，第三条是父 Agent 的汇报。

```ts
import { childAgents, createSubagentsExtension } from "@yophon/tau-ext-subagents";
import { Agent, type AgentOptions, defaultPlatform, ExtensionRegistry, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

// A scripted model: the parent delegates, the child answers, the parent reports.
const call = { name: "subagent", arguments: { agent: "worker", task: "Count the files." } };
const transport = scriptedTransport([{ toolCalls: [call] }, "There are 3 files.", "The worker found 3 files."]);
const children = childAgents();
const extensions = await ExtensionRegistry.load([createSubagentsExtension({ createAgent: children.createAgent })]);
const options: AgentOptions = { platform: defaultPlatform(), model: { id: "scripted" }, transport, extensions };
const agent = new Agent(options);
children.attach(agent, options); // children are built from this agent and the options it was built with

for await (const event of agent.prompt("How many files are there?")) {
	if (event.type === "tool_result") console.log(`[subagent] ${toolResultText(event.result)}`);
	if (event.type === "text_delta") console.log(event.delta);
}
```

它先打印子 Agent 的回答 `There are 3 files.` 和它的编号 `[agent id: sub-1]`，再打印父 Agent 的 `The worker found 3 files.`。这样创建的子 Agent 使用父 Agent 的模型通道和工具，它的工具调用也受父 Agent 的工具钩子约束。但它自己不带审批、压缩和重试扩展，需要的话把 `childExtensions` 作为 `attach()` 的第三个参数传入。

## 导出一览

| 导出 | 说明 |
| --- | --- |
| `createSubagentsExtension()` | 扩展本身：`subagent` 和 `send_message` 两个工具；宿主支持斜杠命令时还有 `/tasks` 命令 |
| `SubagentsOptions` | `createAgent`、`toolName`（默认 `"subagent"`）、`sendMessage`、`persist`、`isolate`（给要求隔离的子代理准备独立的工作目录）、`directories`（定义文件的查找位置）、`parentOnlyTools`、`tasksCommand`、`maxTurnsPerPrompt` |
| `childAgents()` | 一个 `createAgent`，它的父 Agent 稍后用 `attach(agent, options)` 挂上。这样设计是因为注册表要在 Agent 建好之前加载 |
| `createChildAgent()`、`childAgentOptions()`、`parentAgentConfig()` | `childAgents()` 内部的几个步骤，供按自己的方式创建子 Agent 的宿主使用 |
| `runSubagent()` | 不经过工具直接运行一个子 Agent，供宿主自己需要子 Agent 的功能使用 |
| `discoverAgents()`、`builtinAgents()`、`parseAgentFile()`、`AgentDefinition` | 读取子代理定义：内置的定义，以及带 front matter 的 Markdown 文件 |
| `SubagentStartEvent`、`SubagentStopEvent` | 这个扩展定义给其他扩展订阅的两个事件：`subagent_start` 和 `subagent_stop` |
| `SUBAGENT_TASK_CHANNEL`、`BackgroundTask` | 事件总线上的频道，每个后台子代理开始和结束时在这里通报 |
| `SUBAGENT_STOP` | 服务键，宿主通过它按编号停止一个后台子代理 |

## 文档

- [CLI 的子代理](../../docs/zh/cli/subagents.md)：定义文件的格式和四种派法
- [标准组合](../../docs/zh/embed/standard-assembly.md)
- [内置扩展包一览](../../docs/zh/extensions/built-in.md)
- [全部的包](../../docs/zh/reference/packages.md)
