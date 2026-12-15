# @yophon/tau-ext-retry

一个扩展：模型请求失败后等一会儿再发一次，重试次数用完后把这次运行切换到备用模型。

[English](README.md) · 简体中文

## 什么时候用它

tau 的内核不重试任何请求：请求失败时，这一轮以一条 `stopReason` 为 `"error"` 的助手消息结束。不希望限流、服务过载、网络错误直接终止运行时，装上这个扩展。它把失败的回复从上下文里拿掉，等待一段时间（指数退避，或者服务端在 `Retry-After` 里要求的时间），然后重跑这一轮。只有重试可能成功的失败才会重试；上下文溢出这类失败不重试，由 [`@yophon/tau-ext-compaction`](../ext-compaction/README.zh-CN.md) 处理。

它和 [`@yophon/tau-kernel`](../kernel/README.zh-CN.md) 一起安装。[`@yophon/tau-assembly`](../assembly/README.zh-CN.md) 已经包含它，用标准组合时不需要自己装。

## 适用环境

纯 ECMAScript，内核能运行的地方它都能运行。两次尝试之间的等待要用 `Platform.sleep`，`defaultPlatform()` 提供了它。平台没有 `sleep` 时不会重试。

运行时依赖：`@yophon/tau-kernel` 和 `@yophon/tau-providers`（后者负责判断失败的类型）。

## 安装

这个包还没有发布到 npm。请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-retry
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等这个包发布之后：

```bash
npm install @yophon/tau-ext-retry
```

## 最小用法

一个第一次请求就被限流的 Agent。模型是按脚本回答的，所以运行它不需要 API 密钥。

```ts
import { createRetry } from "@yophon/tau-ext-retry";
import { Agent, type AssistantMessage, defaultPlatform, ExtensionRegistry, messageText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

// A scripted model: the first request fails with a rate limit, the second answers.
const transport = scriptedTransport([{ error: "HTTP 429: rate limit exceeded" }, "The answer."]);
const retry = createRetry({ retry: { baseDelayMs: 100 }, onEvent: (event) => console.log(event.type) });
// Load the retry extension last, after every other extension.
const extensions = await ExtensionRegistry.load([retry.extension], { strict: true });
const agent = new Agent({ platform: defaultPlatform(), model: { id: "scripted" }, transport, extensions });
let last: AssistantMessage | undefined;
for await (const event of agent.prompt("question")) {
	// The failed attempt arrives first, as an assistant message with stopReason "error". Keep the latest one.
	if (event.type === "assistant_message") last = event.message;
}
console.log(last?.stopReason, last && messageText(last));
```

它依次打印 `auto_retry_start`、`auto_retry_end` 和 `stop The answer.`。默认最多重试 3 次，第一次等待 2000 毫秒，之后每次翻倍，单次等待不超过 60 秒。宿主如果一看到 `stopReason: "error"` 的助手消息就抛错，运行会在重试发生之前结束。最终结果要等事件流结束后，按最后一条 `assistant_message` 事件来判断。

## 导出一览

| 导出 | 说明 |
| --- | --- |
| `createRetry()` | 为一个 Agent 建立重试，返回 `{ extension }`。选项也可以是一个函数，每次用到时读取 |
| `RetryOptions` | `retry`（`enabled`、`maxRetries`、`baseDelayMs`、`maxAgentDelayMs`）、`fallback`（备用模型）和 `onEvent` |
| `RetryEvent` | `onEvent` 收到的事件：开始等待时是 `auto_retry_start`，一轮重试以成功、次数用完或取消结束时是 `auto_retry_end`。其他扩展可以订阅同名的两个事件 |
| `FallbackRoute` | 一个备用模型：`{ transport, model, label }` |
| `FallbackSwitch` | 运行切换到下一个模型时 `fallback.onSwitch` 收到的内容：`from`、`to`、`reason`、`message` |
| `createFallbackChain()` | 单独使用的模型切换逻辑，供自己分发请求的宿主使用 |

## 文档

- [重试、压缩与最终结果](../../docs/zh/embed/reliability.md)
- [标准组合](../../docs/zh/embed/standard-assembly.md)
- [内置扩展包一览](../../docs/zh/extensions/built-in.md)
- [全部的包](../../docs/zh/reference/packages.md)
