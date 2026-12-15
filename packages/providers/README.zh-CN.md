# @yophon/tau-providers

tau 的模型通道：四种模型协议（OpenAI 兼容的 Chat Completions、Anthropic Messages、OpenAI Responses、Gemini），每一种都是一个函数，内核通过它把对话发给模型。

[English](README.md) · 简体中文

## 什么时候用它

[`@yophon/tau-kernel`](../kernel/README.zh-CN.md) 不认识任何模型协议：`Agent` 接受一个 `transport`，而 `transport` 就来自这个包。凡是要连接真实模型的程序，几乎都要在内核之外再装上它。只有自己实现 `ChatTransport` 时才用不着。

除了四种协议，这个包还提供围绕模型请求的几样东西：判断一次失败属于哪一类（能不能重试、是不是上下文超长、要不要换模型），按你给的单价算出每条回复的费用，给不支持原生工具调用的模型用的包装，以及让扩展查看和修改请求的模型请求事件。tau 没有内置的模型清单，也没有内置的密钥：服务地址、密钥和模型名都由你传入。

## 适用环境

纯 ECMAScript。请求通过你传入的 `Platform` 上的 `fetch` 发出，所以内核能跑的地方它都能跑：Node、浏览器、React Native、微信小程序、裸 QuickJS。在浏览器里，多数模型服务会因为跨域限制拒绝直接请求。这个包没有顶层副作用，打包工具只会保留你引入的那几种协议。

运行时依赖：`@yophon/tau-kernel`。

## 安装

这个包还没有发布到 npm。请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/providers
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等这个包发布之后：

```bash
npm install @yophon/tau-providers
```

## 最小用法

向一个 OpenAI 兼容的服务提一个问题。运行前设置 `TAU_BASE_URL`、`TAU_MODEL`，服务需要密钥时再设置 `TAU_API_KEY`。

```ts
import { Agent, type AssistantMessage, defaultPlatform } from "@yophon/tau-kernel";
import { createOpenAICompatTransport } from "@yophon/tau-providers";

// Any OpenAI-compatible endpoint. baseUrl ends with the version segment, e.g. https://api.openai.com/v1
const { TAU_BASE_URL: baseUrl = "", TAU_API_KEY: apiKey, TAU_MODEL: model = "" } = process.env;
const platform = defaultPlatform();
const transport = createOpenAICompatTransport({ baseUrl, apiKey, model }, platform);
const agent = new Agent({ platform, model: { id: model }, transport });

let last: AssistantMessage | undefined;
for await (const event of agent.prompt("Say hello in five words.")) {
	if (event.type === "text_delta") process.stdout.write(event.delta);
	if (event.type === "assistant_message") last = event.message;
}
// A failed request does not throw: the last reply then has stopReason "error". Judge it after the stream ends.
if (last?.stopReason === "error") console.error(`failed: ${last.errorMessage}`);
```

它把模型的回答流式打印到终端；请求失败时打印 `failed:` 和原因。另外三个工厂函数的调用方式相同，都是 `(config, platform)`，只是 `config` 的字段不同。

## 导出一览

| 导出 | 说明 |
| --- | --- |
| `createOpenAICompatTransport()` | Chat Completions 协议，适用于 OpenAI 和众多兼容它格式的服务。必填 `baseUrl` 和 `model`；本地服务可以不给 `apiKey` |
| `createAnthropicTransport()` | Anthropic Messages 协议。必填 `apiKey` 和 `model` |
| `createOpenAIResponsesTransport()` | OpenAI Responses 协议。必填 `apiKey` 和 `model` |
| `createGoogleTransport()` | Gemini 协议。必填 `apiKey` 和 `model` |
| `withPricing()`、`computeUsageCost()` | 包装一个模型通道，按你给的每百万 token 单价，把费用填进每条回复的用量里 |
| `withPromptToolShim()` | 包装一个模型通道，给不支持原生工具调用的模型用：把工具写进提示词，再从回复文本里解析出调用 |
| `classifyFailure()`、`fallbackReasonOf()`、`isContextOverflowError()` | 判断一次失败的请求属于哪一类：能不能重试、是不是上下文超长、宿主出于什么原因可以换模型 |
| `createProviderEvents()` | 给一个扩展注册表提供四个模型请求事件，扩展可以修改请求头和请求体、查看响应 |
| `completeText()`、`completeOver()` | 对话之外的一次请求，比如生成摘要或标题；不会写进会话 |
| `withStallTimeout()` | 让一次等待数据的操作和计时器赛跑：响应中途不再发数据时以超时失败，不会一直挂着。供自己写模型通道的宿主使用 |
| `transformMessages()`、`buildAnthropicRequestBody()`、`messagesToWire()` 等 | 各协议用到的转换函数，供自己写模型通道、或者想核对实际发出内容的宿主使用 |

## 文档

- [快速开始](../../docs/zh/guide/quickstart.md)
- [重试、压缩和怎么判断最终结果](../../docs/zh/embed/reliability.md)
- [请求失败时会发生什么](../../docs/zh/embed/errors.md)
- [协议支持一览](../../docs/zh/reference/protocols.md)
- [浏览器和跨域请求](../../docs/zh/platforms/browser.md)
