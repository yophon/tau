# @yophon/tau-assembly

tau 的标准组合：一次调用，按必须遵守的加载顺序，给 Agent 装好上下文压缩、审批步骤、重试、模型请求事件和会话树跳转。

[English](README.md) · 简体中文

## 什么时候用它

想要一个带常规保护的 Agent，又不想自己逐个去接扩展包时用它。只用 [`@yophon/tau-kernel`](../kernel/README.zh-CN.md) 得到的是一个光秃秃的循环：没有审批，没有重试，没有压缩。这些能力各是一个扩展，各在一个包里，其中几个还有加载顺序的要求（压缩最先，重试最后，审批步骤排在你自己的扩展之后）。`createAssembly()` 已经把这个顺序排好。

默认开启的有：压缩、审批步骤（`supervised` 档位：低风险的调用直接执行，其余的先问）、重试、模型请求事件、会话树跳转。每一项都可以配置，也可以传 `false` 关掉。要显式给选项才有的是：子代理（`subagents`）和缩小工具结果里的图片（`images`）。

只需要其中一项时，直接装那一个包：[`@yophon/tau-permissions`](../permissions/README.zh-CN.md)、[`@yophon/tau-ext-retry`](../ext-retry/README.zh-CN.md)、[`@yophon/tau-ext-compaction`](../ext-compaction/README.zh-CN.md)、[`@yophon/tau-ext-subagents`](../ext-subagents/README.zh-CN.md)。

## 适用环境

纯 ECMAScript，内核能跑的地方它都能跑。重试靠 `Platform.sleep` 等待，在 Node 和浏览器里 `defaultPlatform()` 已经提供了它。

运行时依赖：`@yophon/tau-kernel`、`@yophon/tau-providers`、`@yophon/tau-tools`、`@yophon/tau-sessions`、`@yophon/tau-permissions`、`@yophon/tau-ext-compaction`、`@yophon/tau-ext-retry`、`@yophon/tau-ext-subagents`。

## 安装

这个包还没有发布到 npm。请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/assembly
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等这个包发布之后：

```bash
npm install @yophon/tau-assembly
```

## 最小用法

一个装了标准扩展的 Agent，带一个需要审批的工具。模型是按脚本回答的，不需要 API 密钥。

```ts
import { createAssembly } from "@yophon/tau-assembly";
import { type Tool, textResult, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

const parameters = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
const execute: Tool["execute"] = async (args) => textResult(`Deleted note ${args.id}`);
const tools: Tool[] = [{ name: "delete_note", description: "Delete a note.", parameters, execute }];
// Compaction, the approval step and retries are on by default. `ask` is your approval UI.
const assembly = createAssembly({ permissions: { ask: async (request) => request.toolName === "delete_note" } });
// Your own extensions go in the list; the standard ones are placed before and after them.
const extensions = await assembly.load([], { strict: true });
const transport = scriptedTransport([{ toolCalls: [{ name: "delete_note", arguments: { id: "7" } }] }, "Deleted."]);
const agent = assembly.createAgent({ model: { id: "scripted" }, transport, tools, extensions });
for await (const event of agent.prompt("Delete note 7")) {
	if (event.type === "tool_result") console.log(toolResultText(event.result));
}
```

它打印 `Deleted note 7`：审批步骤发了问，`ask` 回答同意，工具于是执行。不给 `ask` 函数的话没有人能回答，这次调用会被拒绝。`createAgent()` 的选项和 `new Agent()` 相同，另外多了 `pricing` 和 `policy`。

## 导出一览

| 导出 | 说明 |
| --- | --- |
| `createAssembly()` | 给一个扩展注册表用的标准组合。选项有 `compaction`、`retry`、`permissions`、`providerEvents`、`navigation`、`subagents`、`images` |
| `assembly.load()` | 得到一个注册表，标准扩展排在你的扩展前后。传 `{ strict: true }` 时，有扩展初始化失败就让加载失败；不传时失败只记进 `registry.loadErrors` |
| `assembly.createAgent()` | 在这个注册表上建一个 `Agent`：模型通道已经包上模型请求事件和计价，开启了子代理时也一并接好。注册表里没有这个组合的标准扩展时会报错 |
| `assembly.first()`、`assembly.last()` | 要排在你的扩展之前和之后的标准扩展，供自己构造注册表的宿主使用 |
| `assembly.codingTools()` | 即 `@yophon/tau-tools` 的 `createCodingTools()`，带上这个组合的图片处理器和读文件预算 |
| `assembly.compaction`、`assembly.retry`、`assembly.navigation`、`assembly.providerEvents` | 已经装好的各个部件，用来直接调用它们（手动压缩、在会话树里跳转）；关掉的那一项是 `undefined` |
| `planExtensions()`、`loadPlan()` | 按计划加载扩展：每个条目有标识、依赖、顺序约束，还可以标成允许失败的可选项 |
| `AssemblyOptions`、`AssemblyPermissions`、`AssembledAgentOptions` | 各个选项的类型 |

## 文档

- [标准组合](../../docs/zh/embed/standard-assembly.md)
- [审批](../../docs/zh/embed/approvals.md)
- [重试、压缩和怎么判断最终结果](../../docs/zh/embed/reliability.md)
- [内置扩展和加载顺序](../../docs/zh/extensions/built-in.md)
- [三种入口怎么选](../../docs/zh/guide/entry-points.md)
