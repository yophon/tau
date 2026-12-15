# @yophon/tau-ext-loop-detection

给 tau 的 Agent 用的循环检测：模型反复发出同一个工具调用时，结束这次运行。

[English](README.md) · 简体中文

## 什么时候用它

Agent 在没人盯着的情况下运行时用它。否则，卡在同一个调用上的模型会一直跑下去，直到撞上轮次上限（如果设了的话）。它是一个扩展，给 [`@yophon/tau-kernel`](../kernel/README.zh-CN.md) 的 `Agent` 用。判定为循环的条件是：同一个调用（工具相同、参数相同，参数里键的顺序不影响）连续出现 5 次，或者一组 2 到 5 个调用循环出现 5 次。这时扩展拦下这个调用并结束运行，模型收到的最后一条工具结果里写着原因。连续 3 次相同调用时，扩展会先给模型发一条提醒，让还能改变做法的模型有机会改。

同一条回复里的相同调用只算一次，因为模型一起发出它们是想并行执行。工具自己发起的调用不计入，比如 `codemode` 脚本里的调用。tau 的 CLI 已经装了这个扩展。

## 适用环境

纯 ECMAScript；内核能跑的地方它都能跑，不需要宿主提供任何能力。宿主通过 [`@yophon/tau-host-ext`](../host-ext/README.zh-CN.md) 提供斜杠命令时，它还会注册 `/loop-detection on|off|status`；在别的宿主里没有这个命令，其余照常工作。

运行时依赖：`@yophon/tau-kernel`。对 `@yophon/tau-host-ext` 的依赖只用到它的类型。

## 安装

这个包还没有发布到 npm。请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-loop-detection
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等这个包发布之后：

```bash
npm install @yophon/tau-ext-loop-detection
```

## 最小用法

一个按脚本回答的模型，本来要连续调用 `ping` 十次。扩展在第五次调用时结束运行。不需要 API 密钥。

```ts
import { createLoopDetectionExtension } from "@yophon/tau-ext-loop-detection";
import { Agent, ExtensionRegistry, type Tool, textResult, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

const parameters = { type: "object", properties: {} };
const execute: Tool["execute"] = async () => textResult("pong");
const ping: Tool = { name: "ping", description: "Ping the server.", parameters, execute };
// A scripted model that would make the same call ten times.
const transport = scriptedTransport(Array(10).fill({ toolCalls: [{ name: "ping" }] }));
const extensions = await ExtensionRegistry.load([createLoopDetectionExtension()], { strict: true });
const agent = new Agent({ model: { id: "scripted" }, transport, extensions, tools: [ping] });
for await (const event of agent.prompt("Is the server up?")) {
	if (event.type === "tool_result") console.log(toolResultText(event.result));
}
console.log(`model requests: ${transport.requests.length}`);
```

它打印四次 `pong`，接着是 `Tool call blocked: Loop detected: the same ping call was repeated 5 times. …`，最后是 `model requests: 5`：脚本里剩下的五条回复没有被请求。

## 导出一览

| 导出 | 说明 |
| --- | --- |
| `createLoopDetectionExtension()` | 扩展本身。选项：`repetitions`（默认 5）、`warnAfter`（默认 3，设为 0 不提醒）、`disabled`（一开始就关闭） |
| `LoopDetectionOptions` | 上述选项的类型 |
| `endsInLoop()` | 判定函数：一串调用的键是否以一个长度 1 到 5 的循环重复 `repetitions` 次结尾 |
| `stableStringify()` | 对象的键排过序的 JSON，相同的参数不论键的顺序都得到同一个键 |
| `LOOP_WARNING_TYPE` | `"loop_detection_warning"`，提醒消息的 `customType`，供要渲染或过滤它的宿主使用 |
| `LOOP_REPETITIONS`、`LOOP_WARN_REPETITIONS`、`LOOP_MAX_CYCLE` | 默认值：5、3，以及检测的最长循环长度 5 |

## 文档

- [内置扩展包一览](../../docs/zh/extensions/built-in.md)
- [扩展事件](../../docs/zh/extensions/events.md)：`tool_call`，这个扩展用来拦截调用的事件
- [可靠性](../../docs/zh/embed/reliability.md)：重试，以及宿主怎么读一次运行的最终结果
- [全部的包](../../docs/zh/reference/packages.md)
