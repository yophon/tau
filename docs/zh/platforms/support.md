# 平台支持

tau 的内核只用 ECMAScript 语言本身，凡是超出语言标准的东西（网络、解码、随机数、定时器）都经过一个叫 `Platform` 的接口由宿主提供。所以内核不挑运行环境：只要引擎支持内核用到的语言特性（源码按 ES2023 编写；老引擎要把语法降级并补几个内置方法，见[裸 QuickJS](quickjs.md)），接上 `Platform` 就能跑。各环境的差别在于 `Platform` 从哪来、以及这个环境被验证到了哪一层。这一页给出支持表，并说明怎么给一个新环境写适配器。

在 Node 和浏览器里不需要写适配器，内核自带的 `defaultPlatform()` 直接用全局的 `fetch`。接法只有两行，取一个平台，把它交给模型通道：

<!-- excerpt: examples/embed/main.ts -->
```ts
const platform = defaultPlatform();
const transport = createOpenAICompatTransport({ baseUrl, apiKey, model }, platform);
```

`defaultPlatform` 来自 `@yophon/tau-kernel`，`createOpenAICompatTransport` 来自 `@yophon/tau-providers`。`baseUrl` 是 OpenAI 兼容服务的基础地址（比如 `https://api.example.com/v1`，通道自己在后面接 `/chat/completions`），`apiKey` 是密钥（服务不要求时可以不给），`model` 是模型名。得到的 `transport` 交给 `new Agent({ model: { id: model }, transport })`。这两行在 Node 和浏览器里相同；所在的示例文件是 Node 程序。

## 支持表

“验证到哪一层”分三档：**全量测试**是持续集成（CI）在这个环境里跑完整的测试套件；**冒烟脚本**是 CI 在这个环境的真实引擎里跑一组固定场景；**只到适配器**是适配器和打包产物在别的引擎里被测过，目标环境本身没有参与。

| 运行环境 | 内核能跑吗 | 平台适配器 | 验证到哪一层 | 已知限制 |
|---|---|---|---|---|
| Node 22（最低 22.19） | 能 | `defaultPlatform()`；文件和 Shell 来自 `tau-host-node` | 全量测试：CI 在 Ubuntu 和 Windows 上跑 `npm run check` 和 `npm test` | 无 |
| Node 24 | 能 | 同上 | 全量测试：CI 在 Ubuntu 上跑 | 无 |
| 现代浏览器 | 能 | `defaultPlatform()`；文件来自 `tau-host-browser` | 冒烟脚本：CI 在无界面 Chrome 里跑。别的浏览器没有验证 | 直接请求模型服务通常被跨域策略挡住；没有 Shell |
| 裸 QuickJS | 能 | 没有现成的，`Platform` 由宿主自己写 | 冒烟脚本：CI 在没有 `fetch`、定时器、`TextDecoder` 的 QuickJS 里跑（引擎是真的，载体是 Node 里的 WebAssembly 构建） | 宿主要驱动引擎的任务队列；不提供 `sleep` 时没有重试和超时 |
| 老版本 QuickJS（2021 年的引擎，flutter_js 用的那一代） | 能，要先加载补丁并把打包目标降到 ES2020 | 同上 | 冒烟脚本：CI 用同一代引擎的 WebAssembly 构建在 Node 里跑，不是在 flutter_js 里跑 | 缺 `Array.prototype.at` 等几个内置方法，不打补丁会悄悄得到空回复 |
| React Native | 能 | `tau-host-rn` | 只到适配器：适配器的测试在 Node 里跑，用 Node 的 `fetch` 代替 `expo/fetch` 请求本机的 HTTP 服务。**没有真机验证**，Hermes 引擎和 `expo/fetch` 没有参与 | 要用能流式读取响应的 `fetch`；真机上的流式、取消和编码行为是推断 |
| 微信小程序 | 能 | `tau-host-weapp` | 只到适配器：打包产物在裸 QuickJS 里配一个假的 `wx.request` 跑过冒烟脚本。**没有真机验证**，真实的 `wx.request` 和小程序基础库没有参与 | 不能动态加载代码；拿不到响应头；流式响应的状态码可能拿不到，这时先按 200 处理，传输结束时才报告的非 2xx 会让读取以错误结束 |

各环境跑的是同一组场景：流式问答、工具调用、中途取消、接着上次的对话继续，轻量循环和 `Agent` 各跑一遍，结果要和 Node 的逐项相等。在本机复现：

```bash
npm test                       # full suite, includes the React Native adapter tests
npm run smoke:quickjs          # bare QuickJS
npm run smoke:quickjs:legacy   # 2021-era QuickJS with polyfills
npm run smoke:weapp            # mini-program bundle on QuickJS with a fake wx.request
BROWSER_BIN=/path/to/chrome npm run smoke:browser:runtime
```

## `Platform` 接口

宿主要提供的全部内容是这四项，其中 `sleep` 可以不给：

<!-- excerpt: packages/kernel/src/platform.ts -->
```ts
export interface Platform {
	fetch: PlatformFetch;
	createUtf8Decoder(): Utf8Decoder;
	/** Fill-quality randomness for ids (uuidv7). Not for cryptographic use. */
	randomBytes(length: number): Uint8Array;
	/**
	 * Interruptible delay; rejects with a TauError("aborted") when the signal
	 * fires. Optional: when absent, automatic retry and stall timeouts are
	 * disabled — bare-engine hosts pay nothing for features they cannot back.
	 */
	sleep?(ms: number, signal?: TauAbortSignal): Promise<void>;
}
```

| 成员 | 要求 |
|---|---|
| `fetch(url, init?)` | 返回 Promise。`init` 和它的四个字段 `method`、`headers`、`body`（字符串）、`signal` 都可能没有。兑现的响应要有 `ok`、`status`、返回 Promise 的 `text()`，以及 `body`：一个带 `getReader()` 的对象，没有正文时是 `null`。读取器有两个方法都必须实现：`read()` 返回 Promise，兑现为 `{ done, value? }`，`value` 是 `Uint8Array`；`cancel(reason?)` 在调用方不再读时被调用，要停掉底层的传输。响应必须能边收边读，否则没有流式输出。响应的 `headers` 可以不给，给不了时依赖响应头的功能（服务端要求的重试等待时间、MCP 的会话编号）不可用 |
| `createUtf8Decoder()` | 返回带 `decode(chunk)` 和 `flush()` 的增量解码器，要能处理被切在两个数据块之间的多字节字符。没有 `TextDecoder` 的环境直接用内核导出的 `createIncrementalUtf8Decoder` |
| `randomBytes(length)` | 只用来生成编号，不用于加密。没有随机源时用一个简单的伪随机数发生器也可以 |
| `sleep(ms, signal)` | 可以被取消的等待，信号触发时要以 `TauError("aborted")` 拒绝。不提供时：重试扩展不重试，模型通道的停滞超时关闭，MCP 请求没有超时，`toolScheduling.timeoutMs` 会被拒绝 |

请求和读取器的准确类型：

<!-- excerpt: packages/kernel/src/platform.ts -->
```ts
export interface PlatformRequestInit {
	method?: string;
	headers?: Record<string, string>;
	body?: string;
	signal?: TauAbortSignal;
}

export interface PlatformBodyReader {
	read(): Promise<{ done: boolean; value?: Uint8Array }>;
	cancel(reason?: unknown): unknown;
}
```

自己写的 `Platform` 要同时交给 `Agent` 和模型通道：`new Agent({ platform, model, transport })` 和 `createOpenAICompatTransport(config, platform)`。用 `defaultPlatform()` 时 `Agent` 的 `platform` 可以省略（它自己会取默认平台），模型通道的工厂函数仍然要显式传。

## 给新环境写适配器

1. 用环境的网络接口实现 `fetch`。环境给的是“每收到一块数据就回调一次”时，用一个数据块队列和一个等待中的读取队列把它转成 `read()`。`tau-host-weapp` 的[实现](../../../packages/host-weapp/src/weapp.ts)可以照着改。
2. `createUtf8Decoder` 和 `randomBytes` 按上表选现成的。
3. 有定时器就实现 `sleep`。
4. 处理取消信号，见下一节。
5. 用 `test-fixtures/scenarios` 里那组场景验证，摘要要和 Node 的相等。

第 5 步的写法，以 React Native 适配器的测试为例：

<!-- excerpt: packages/host-rn/test/rn-e2e.test.ts -->
```ts
const post = async (url: string, body: string) => (await fetch(url, { method: "POST", body })).text();
const platform = createRnPlatform({ fetch: globalThis.fetch as unknown as RnFetchLike });
const actual = await runScenarios(scenarioHost(platform, httpWire(server.origin, post)));
assert.deepEqual(actual, await runScenarios(memoryHost()));
```

- `runScenarios`（`test-fixtures/scenarios/scenarios.ts`）跑完四个场景，返回一份不含时间和编号的摘要。
- `scenarioHost(platform, wire)`（`wire.ts`）把被测的 `platform` 和一个按脚本应答的模型连起来。`httpWire(origin, post)` 走真实的 HTTP，对面是 `startScenarioServer()`（`http-wire.ts`）在 Node 里起的服务；`post` 是这个环境里发普通 POST 请求的函数，只用来登记脚本和查询请求次数。
- `runScenarios(memoryHost())` 是 Node 的对照摘要，两者要完全相等。

这几个文件是纯 ES 的，可以打进目标环境。仓库里没有现成的真机入口：`startScenarioServer()` 只监听 `127.0.0.1`，要在设备上跑，得自己用 `scenarioRoutes()` 起一个设备访问得到的服务，并把上面这段打进应用。

## 取消信号的桥接

内核传给 `fetch` 的 `signal` 只保证有 `aborted`、`reason`、`addEventListener("abort", …)` 和 `removeEventListener` 这几个成员，它不一定是真正的 `AbortSignal`（裸引擎里没有 `AbortController`，内核用自己的 `AbortHandle`）。原生的 `fetch` 会拒收这种对象，所以适配器要把它转接到环境自己的取消机制上。`defaultPlatform()` 的做法：

<!-- excerpt: packages/kernel/src/platform.ts -->
```ts
const bridgeSignal = (signal: TauAbortSignal | undefined): TauAbortSignal | undefined => {
	if (!signal || !GlobalAbortController) return signal;
	if (GlobalAbortSignal && signal instanceof GlobalAbortSignal) return signal;
	const controller = new GlobalAbortController();
	if (signal.aborted) controller.abort(signal.reason);
	else signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
	return controller.signal;
};
```

没有 `AbortController` 的环境反过来做：监听这个信号，触发时调用环境自己的中止方法（小程序里是 `RequestTask.abort()`），并让正在等待的 `read()` 以错误结束。取消之后 `fetch` 和 `read()` 必须尽快拒绝。不拒绝的话，被取消的运行要等模型通道的停滞超时（默认 120 秒没有数据，需要 `sleep`）才结束；平台没有 `sleep` 时会一直挂着。

宿主自己要取消一次运行，最简单的是调用 `agent.abort()`。也可以在提问时传一个信号：`agent.prompt(input, signal)` 接受真正的 `AbortSignal`；没有 `AbortController` 的环境用内核的 `AbortHandle`，先 `const handle = new AbortHandle()`，把 `handle.signal` 传进去，要取消时调用 `handle.abort()`。见[取消与插话](../embed/control.md)。

## 相关

- [Node](node.md)
- [浏览器](browser.md)
- [React Native](react-native.md)
- [微信小程序](weapp.md)
- [裸 QuickJS](quickjs.md)
