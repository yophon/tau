# @yophon/tau-host-rn

tau 的 React Native 适配器：把你传入的、能流式读取响应的 `fetch`（比如 `expo/fetch`）包成内核需要的 `Platform`。

[English](README.md) · 简体中文

## 什么时候用它

要在 React Native 应用里运行 tau 的 Agent 时用它。内核自带的 `defaultPlatform()` 在这里不适用：Hermes 引擎没有 `TextDecoder`；React Native 的全局 `fetch` 要等整个响应收完才交给调用方，回复就不是流式的，取消也要等响应收完才生效。这个适配器接收一个能流式读取的 `fetch`，用内核自带的解码器解码 UTF-8，并提供定时器和随机数。

它只适配 `Platform`，不做别的。这里没有文件系统，也没有 Shell；Agent 需要文件工具时，由你自己实现 `FileSystem` 接口，或者只使用你自己写的工具。扩展必须静态引入。

**这个适配器没有在真机或模拟器上验证过。** 仓库里没有 React Native 工程。它的测试在 Node 里运行，用 Node 的 `fetch` 代替 `expo/fetch`，Hermes 和 `expo/fetch` 都没有参与。用于产品之前，请先在目标设备上自己验证。

## 适用环境

React Native，并且要有这样一个 `fetch`：返回的响应有 `body.getReader()`，响应还没收完时就能读到数据块。在 Expo 工程里（SDK 52 及以上），它就是 `expo/fetch` 导出的 `fetch`；不用 Expo 的工程要自己装一个支持流式响应的 `fetch`。

运行时依赖：`@yophon/tau-kernel`。

## 安装

npm 上有 `@yophon/tau-host-rn@0.2.0`，它是用比这个仓库更早的代码构建的，本页描述的是仓库里的版本。在新版本发布之前，请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/host-rn
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等 npm 上有了当前版本之后：

```bash
npm install @yophon/tau-host-rn
```

## 最小用法

一个为 OpenAI 兼容服务创建 Agent 的函数。这段接法在 Node 里运行过：用 Node 的 `fetch` 代替 `expo/fetch`，用本机的测试服务充当模型；没有在设备上运行过。

```ts
import { createRnPlatform, type RnFetchLike } from "@yophon/tau-host-rn";
import { Agent } from "@yophon/tau-kernel";
import { createOpenAICompatTransport } from "@yophon/tau-providers";
import { fetch } from "expo/fetch";

export function createChatAgent(config: { baseUrl: string; apiKey?: string; model: string }): Agent {
	// The same platform goes to the model channel and to the agent.
	const platform = createRnPlatform({ fetch: fetch as unknown as RnFetchLike });
	const transport = createOpenAICompatTransport(config, platform);
	return new Agent({ platform, model: { id: config.model }, transport });
}
```

读取回复的写法是 `for await (const event of agent.prompt(text))`，和 [`@yophon/tau-kernel`](../kernel/README.zh-CN.md) 里的一样。

## 导出一览

| 导出 | 说明 |
| --- | --- |
| `createRnPlatform()` | 用 `{ fetch, getRandomValues? }` 构造 `Platform` |
| `RnPlatformOptions` | 选项：`fetch` 必填；`getRandomValues` 是随机数来源，比如 `expo-crypto` 提供的那个。不给时使用一个简单的伪随机数发生器，只够用来生成编号 |
| `RnFetchLike` | 适配器用到的那一部分 `fetch` 函数签名 |

## 文档

- [React Native](../../docs/zh/platforms/react-native.md)：适配器做了什么、要注意什么、哪些验证过、哪些没有
- [平台支持](../../docs/zh/platforms/support.md)
- [自定义工具](../../docs/zh/embed/tools.md)
- [全部的包](../../docs/zh/reference/packages.md)：哪些包是纯 ECMAScript、可以打进应用
