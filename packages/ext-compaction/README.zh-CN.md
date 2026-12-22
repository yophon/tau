# @yophon/tau-ext-compaction

一个扩展：让很长的对话始终装得进模型的上下文窗口。它在窗口快满之前把较早的部分换成一段摘要，请求因为超出窗口而失败之后也会这样做。

[English](README.md) · 简体中文

## 什么时候用它

tau 的内核每次请求都发送完整的对话，从不缩短它，所以会话足够长时，模型会因为请求太大而拒绝。装上这个扩展就能自动压缩：每一轮开始前它估算上下文用了多少，接近上限时让模型给较早的消息写一段摘要，最近的消息原样保留。请求仍然因为上下文溢出而失败时，它压缩之后把这一轮重跑一次。宿主也可以随时手动压缩、读取上下文的占用情况。

它和 [`@yophon/tau-kernel`](../kernel/README.zh-CN.md) 一起安装。[`@yophon/tau-assembly`](../assembly/README.zh-CN.md) 已经包含它，用标准组合时不需要自己装。这个包里还有另外两个扩展，都要主动选用：一个给模型几个工具，用来查看和裁剪自己的工具输出；另一个让模型编辑请求所发送的历史。

## 适用环境

纯 ECMAScript，内核能运行的地方它都能运行。自动压缩需要知道模型的窗口大小，也就是建 `Agent` 时选项里的 `model.contextWindow`；没有它时只有手动压缩和溢出后的恢复可用。

运行时依赖：`@yophon/tau-kernel`、`@yophon/tau-providers`、`@yophon/tau-sessions` 和 `@yophon/tau-tools`。

## 安装

这个包还没有发布到 npm。请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-compaction
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等这个包发布之后：

```bash
npm install @yophon/tau-ext-compaction
```

## 最小用法

两轮问题很长的问答，然后手动压缩一次。模型是按脚本回答的，所以运行它不需要 API 密钥；把 `keepRecentTokens` 设得很小，只是为了让这段很短的对话也有东西可压缩。

```ts
import { createCompaction } from "@yophon/tau-ext-compaction";
import { Agent, defaultPlatform, ExtensionRegistry } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

// A scripted model: two short answers, then the summary the compaction asks it for.
const transport = scriptedTransport(["Noted.", "Noted as well.", "The user pasted a long note."]);
const compaction = createCompaction({ settings: { keepRecentTokens: 100 } });
const extensions = await ExtensionRegistry.load([compaction.extension], { strict: true });
const model = { id: "scripted", contextWindow: 32_000 };
const agent = new Agent({ platform: defaultPlatform(), model, transport, extensions });

for (const word of ["first ", "second "]) for await (const _ of agent.prompt(word.repeat(300)));
console.log(compaction.usage(agent).tokens); // an estimate of the tokens the next request would send
const result = await compaction.compact(agent); // what a host calls for a "compact now" command
console.log(result?.summary, compaction.usage(agent).tokens);
```

它先打印 `981`，再打印 `The user pasted a long note. 536`：第一轮问答变成了摘要，第二轮原样保留。按脚本回答的模型不报告 token 用量，所以这两个数字是按文本长度估算的。注册表里还有其他扩展时，把 `compaction.extension` 放在最前面。

## 导出一览

| 导出 | 说明 |
| --- | --- |
| `createCompaction()` | 为一个 Agent 建立压缩，返回 `{ extension, compact, request, usage, summarizer }` |
| `CompactionOptions` | `settings`（`enabled`、`reserveTokens`、`keepRecentTokens`，默认 `true`、16384、20000）、`auto`（设为 `false` 只保留手动压缩）、`summaryModel`（让摘要请求走另一个模型）、`onEvent`（给宿主的进度通知） |
| `Compaction` | 返回的对象：`compact(agent)` 立即压缩（这次压缩的事件发给它自己的 `onEvent` 选项），`request()` 在下一次请求之前压缩，`usage(agent)` 读取上下文占用，`summarizer(agent)` 给会话树跳转时离开的分支写摘要 |
| `CompactionEvent` | `onEvent` 收到的事件：`compaction`、`compaction_failed`，以及摘要请求的重试 |
| `SessionBeforeCompactEvent`、`SessionCompactEvent`、`SessionCompactFailedEvent` | 这个扩展定义给其他扩展订阅的三个事件：`session_before_compact`（处理器可以取消这次压缩）、`session_compact`、`session_compact_failed` |
| `createCompactor()`、`Compactor` | 默认策略（什么时候压缩、从哪里切开、怎么写摘要），以及自定义策略的接口，自定义策略通过 `policy` 选项传入 |
| `contextUsage()`、`ContextUsage` | 单独使用的上下文占用估算，不需要装扩展 |
| `createContextTools()` | 另一个扩展，给模型四个工具：`context_inspect`、`context_prune`、`context_compact`、`context_recall` |
| `createEditableContext()` | 另一个扩展，让模型编辑自己历史的一份工作副本。它不能和 `createCompaction()` 装在一起 |

## 文档

- [重试、压缩与最终结果](../../docs/zh/embed/reliability.md)
- [标准组合](../../docs/zh/embed/standard-assembly.md)
- [内置扩展包一览](../../docs/zh/extensions/built-in.md)
- [全部的包](../../docs/zh/reference/packages.md)
