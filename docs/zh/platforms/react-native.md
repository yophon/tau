# React Native

React Native 的 JavaScript 引擎（Hermes）没有 `TextDecoder`，自带的全局 `fetch` 要等整个响应收完才交给调用方，所以不能用 `defaultPlatform()`。`@yophon/tau-host-rn` 提供一个适配器，把你传入的、能流式读取响应的 `fetch` 包成内核需要的 `Platform`。这一页讲怎么接，以及它实际被验证到了哪一层。

**这个适配器没有在真机或模拟器上验证过。** 仓库里没有 React Native 工程，Hermes 和 `expo/fetch` 都没有参与测试。上面关于 Hermes 和全局 `fetch` 的说法是适配器设计时依据的前提，仓库里同样没有验证；你用的 React Native 版本如果不同，以实际表现为准。详情见本页最后一节。

## 接法

适配器只有一个函数 `createRnPlatform(options)`，选项是：

<!-- excerpt: packages/host-rn/src/rn.ts -->
```ts
/** Structural subset of expo/fetch — injectable for tests, no expo types. */
export type RnFetchLike = (
	url: string,
	init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: unknown },
) => Promise<PlatformResponse>;

export interface RnPlatformOptions {
	/** expo/fetch (or any fetch whose Response streams via body.getReader()). */
	fetch: RnFetchLike;
	/** True random source (e.g. expo-crypto getRandomValues). LCG fallback otherwise — ids only, not crypto. */
	getRandomValues?(bytes: Uint8Array): Uint8Array;
}
```

在 Expo 工程里（SDK 52 及以上），把 `expo/fetch` 导出的 `fetch` 传进去，再把得到的 `platform` 同时交给模型通道和 `Agent`。下面是示意，没有在设备上运行过：

```ts
import { fetch } from "expo/fetch";
import { createRnPlatform, type RnFetchLike } from "@yophon/tau-host-rn";
import { Agent } from "@yophon/tau-kernel";
import { createOpenAICompatTransport } from "@yophon/tau-providers";

const platform = createRnPlatform({ fetch: fetch as unknown as RnFetchLike });
const transport = createOpenAICompatTransport({ baseUrl, apiKey, model }, platform);
const agent = new Agent({ platform, model: { id: model }, transport });
```

`baseUrl`、`apiKey`、`model` 是你自己的三个字符串：OpenAI 兼容服务的基础地址（比如 `https://api.example.com/v1`）、密钥、模型名。之后的用法和其他环境一样，`for await (const event of agent.prompt("..."))` 读事件，见[快速开始](../guide/quickstart.md)。

不用 Expo 的工程，要自己装一个支持流式响应的 `fetch` 实现传进来。判断标准是：返回的响应有 `body.getReader()`，并且 `read()` 在响应还没收完时就能返回数据块。

## 适配器做了什么

| `Platform` 成员 | 实现 |
|---|---|
| `fetch` | 调用你传入的 `fetch`。调用前把内核的取消信号转成真正的 `AbortSignal`，因为原生 `fetch` 不接受别的对象 |
| `createUtf8Decoder` | 内核自带的纯 ES 增量解码器（`createIncrementalUtf8Decoder`），不依赖 `TextDecoder` |
| `randomBytes` | 传了 `getRandomValues` 就用它（比如 `expo-crypto` 的）；没传时用一个简单的伪随机数发生器。随机数只用来生成编号 |
| `sleep` | `setTimeout`，可以被取消。有了它，重试扩展和模型通道的停滞超时才生效 |

## 要注意的

- **不要用全局的 `fetch`。** 它会缓冲整个响应，结果是模型的回复一次性出现，取消也要等响应收完才生效。
- **没有文件系统和 Shell 的实现。** `tau-host-rn` 只适配 `Platform`。要让 Agent 读写文件，自己实现内核的 `FileSystem` 接口，以 `createCodingTools({ fs })` 的形式交给编码工具（参数是一个能力对象，不是文件系统本身），或者只注册自定义工具。
- **扩展要静态引入。** `loadExtensionsFromDir` 这类按目录加载的函数在 `tau-host-node` 里，React Native 用不了。把扩展函数 `import` 进来，`const registry = await ExtensionRegistry.load([...])`（加载是异步的，要 `await`），再把得到的注册表作为 `new Agent({ ..., extensions: registry })` 的 `extensions` 交给 `Agent`。
- **只用纯 ES 的包。** `tau-kernel`、`tau-providers`、`tau-tools`、`tau-sessions`、`tau-permissions` 和大部分扩展包都可以，见[包索引](../reference/packages.md)的“适用环境”一列。
- 打包器要能处理 TypeScript 源码或者使用各包编译后的 JavaScript；目标语法是 ES2023。

## 验证到哪一层

已经验证的，都在 Node 里：

- 适配器的单元测试：用假的 `fetch` 跑一段含工具调用的两轮对话，多字节字符被切在数据块边界上；取消信号的转接；`sleep` 的取消；随机数的两条路径。
- 端到端测试：把 Node 自己的 `fetch` 当作 `expo/fetch` 传给适配器，请求本机的 HTTP 服务，跑流式问答、工具调用、取消、续接这组各环境共用的场景，结果要和 Node 直接跑的相等。

这两项都在 `npm test` 里，CI 每次都跑。

没有验证的：

- Hermes 引擎执行内核代码。
- `expo/fetch` 在 iOS 和 Android 上的流式读取、取消、分块和编码行为。上面的测试假定它和 Node 的 `fetch` 表现一致。
- 任何真机或模拟器上的运行。

在把它用于产品之前，先在目标设备上跑一遍 `test-fixtures/scenarios` 里的四个场景。仓库里没有现成的真机入口，要自己接：场景要一个按脚本应答的 HTTP 服务，Node 里的那个只监听 `127.0.0.1`，设备访问不到。接法和要改的地方见[平台支持](support.md#给新环境写适配器)。

## 相关

- [平台支持](support.md)
- [微信小程序](weapp.md)
- [裸 QuickJS](quickjs.md)
- [自定义工具](../embed/tools.md)
