# 微信小程序

小程序里没有 `fetch`，也没有 `TextDecoder`，网络请求只能走 `wx.request`。`@yophon/tau-host-weapp` 把开启了分块接收的 `wx.request` 包成内核需要的 `Platform`。这一页讲怎么接、打包时要注意什么，以及它实际被验证到了哪一层。

**这个适配器没有在微信开发者工具或真机上验证过。** 真实的 `wx.request` 和小程序基础库都没有参与测试。详情见本页最后一节。

## 接法

下面的入口取自 CI 的冒烟脚本：一个静态引入的扩展，加上用 `wx` 创建 `Agent` 的函数。CI 把它打进了产物并检查了产物，但没有调用 `createChatAgent`：实际运行的是同一个产物里的另一个导出 `runWeappScenarios()`，它也经过 `createWeappPlatform`，对面是假的 `wx.request`。所以这段是接法的示意，本身没有被执行过。

<!-- excerpt: scripts/smoke-weapp.mjs -->
```js
const clock = (api) => {
	api.registerTool({
		name: "get_time",
		description: "The device's time",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: new Date().toString() }] }),
	});
};

export async function createChatAgent(wx, config) {
	const platform = createWeappPlatform(wx);
	return new Agent({
		model: { id: config.model },
		transport: createOpenAICompatTransport(
			{ baseUrl: config.baseUrl, apiKey: config.apiKey, model: config.model },
			platform,
		),
		platform,
		extensions: await ExtensionRegistry.load([clock]),
	});
}
```

`createWeappPlatform` 来自 `@yophon/tau-host-weapp`，`Agent` 和 `ExtensionRegistry` 来自 `@yophon/tau-kernel`，`createOpenAICompatTransport` 来自 `@yophon/tau-providers`。`platform` 要同时交给模型通道和 `Agent`。`config` 是你自己传的普通对象，这个函数只读它的三个字段：`baseUrl`（OpenAI 兼容服务的基础地址，比如 `https://api.example.com/v1`，通道自己接上 `/chat/completions`）、`apiKey`（密钥）、`model`（模型名）。

`createWeappPlatform(wx, options?)` 的第一个参数是小程序的全局对象 `wx`（只用到它的 `request`）。可选项：

| 选项 | 作用 |
|---|---|
| `requestTimeoutMs` | 原样传给 `wx.request` 的 `timeout`。不设就是小程序的默认值 |
| `getRandomValues(bytes)` | 随机数来源。不给时用一个简单的伪随机数发生器；随机数只用来生成编号 |

## 适配器做了什么

| `Platform` 成员 | 实现 |
|---|---|
| `fetch` | `wx.request`，固定带 `enableChunked: true`。每收到一块数据（`onChunkReceived`）就交给内核的读取器 |
| `createUtf8Decoder` | 内核自带的纯 ES 增量解码器，不依赖 `TextDecoder` |
| `randomBytes` | 见上表 |
| `sleep` | `setTimeout`，可以被取消。有了它，重试扩展和模型通道的停滞超时才生效 |

取消一次运行时，适配器调用 `RequestTask.abort()` 并让正在等待的读取立刻以 `aborted` 结束。

## 打包

小程序不允许运行时加载代码，所以装配必须是静态的：

- 扩展用 `import` 引入，再传给 `ExtensionRegistry.load([...])`。按目录加载扩展的函数在 `tau-host-node` 里，小程序用不了。
- 只引入纯 ES 的包，见[包索引](../reference/packages.md)的“适用环境”一列。`tau-host-node`、`tau-ext-mcp`、`tau-cli` 不能打进小程序；要连 MCP 服务用 `@yophon/tau-ext-mcp-http`。
- 把内核、适配器、模型协议和你的扩展打成一个 CommonJS 文件。CI 用的 esbuild 设置是 `format: "cjs"`、`platform: "neutral"`、`target: "es2020"`，并检查产物里没有 `node:` 模块、`require("fs")` 和 `process.env`。

把上面“接法”里的代码连同三行 `import` 存成一个入口文件，同样的设置写成命令是：

```bash
npx esbuild entry.js --bundle --format=cjs --platform=neutral --target=es2020 --outfile=tau.js
```

在仓库里这条命令能打出一个导出 `createChatAgent` 的 `tau.js`。把它放进小程序工程，在页面里 `const { createChatAgent } = require("./tau.js")`，再 `const agent = await createChatAgent(wx, { baseUrl, apiKey, model })`。后半段（放进小程序工程并加载）没有在开发者工具里试过。

## 要注意的

- **拿不到响应头。** 适配器返回的响应没有 `headers`，所以依赖响应头的功能不可用或者降级：
  - 重试时读不到服务端要求的等待时间，按默认的间隔等。
  - MCP 读不到会话编号，要求会话的服务用不了。
  - MCP 客户端靠 `Content-Type` 判断响应是不是事件流。读不到时，它等整个响应收完再解析，所以以事件流回复的请求仍然能得到结果，但中途的进度通知要到最后才一起到；可选的常驻通知流（一个 GET 请求）会因为认不出内容类型而失败。
- **状态码可能拿不到。** 分块接收时，一部分基础库版本不在 `onHeadersReceived` 里给出状态码。这时第一块数据到达就按 200 处理。如果传输结束时才报告非 2xx，适配器让读取以 `stream_error` 结束，模型通道报告的文字是 `Stream read failed: HTTP <状态码> reported after streaming began`。这只在模型通道还在读的时候才看得到：通道已经读到结束标记（比如 `[DONE]`）并停止读取的话，这个迟到的状态码不会被发现，回复按成功处理。
- **网络失败的归类。** `wx.request` 的 `fail` 回调在适配器里是 `network_error`，文字 `wx.request failed: <errMsg>`。到了模型回复上分三种情况：还没收到任何数据时失败，是 `network_error`，`errorMessage` 是 `Network request failed: wx.request failed: <errMsg>`；已经在读响应时失败，模型通道把它报告成 `stream_error`，`errorMessage` 是 `Stream read failed: wx.request failed: <errMsg>`；因为取消而触发的 `fail` 不算失败，回复的 `stopReason` 是 `aborted`。
- **域名和密钥。** 模型服务的域名要在小程序后台配置成合法的请求域名。密钥打进小程序包等于公开，给别人用的产品应当让自己的后端保存密钥并转发请求。
- **没有文件系统和 Shell 的实现。** `tau-host-weapp` 只适配 `Platform`。需要文件工具时自己实现内核的 `FileSystem` 接口。

## 验证到哪一层

已经验证的：

- 适配器的单元测试（在 Node 里，`npm test`）：用一个按脚本应答的假 `wx.request` 跑含工具调用的两轮对话、取消、请求失败、状态码的几种到达方式、读取器被提前关闭。
- 冒烟脚本 `npm run smoke:weapp`（CI 每次都跑）：把上面那份入口打成一个 CommonJS 文件，确认没有 Node 接口混进去，然后在裸 QuickJS 里加载这个文件，通过 `createWeappPlatform` 和假的 `wx.request` 跑各环境共用的那组场景（流式问答、工具调用、取消、续接），结果要和 Node 的相等，两次取消都要走到 `RequestTask.abort()`。

没有验证的：

- 真实的 `wx.request` 分块接收：数据块的大小和到达时机、`onHeadersReceived` 的实际行为、取消后的回调顺序。
- 小程序的 JavaScript 引擎（iOS 和 Android 不同）执行这个打包产物。
- 微信开发者工具和任何真机。

在把它用于产品之前，先在开发者工具和目标手机上跑一遍 `test-fixtures/scenarios` 里的四个场景。仓库里没有现成的入口：`runWeappScenarios()` 用的是假的 `wx.request`，换成真实环境要自己接。做法是起一个小程序访问得到的、按脚本应答的 HTTP 服务（用 `http-wire.ts` 里的 `scenarioRoutes()`；现成的 `startScenarioServer()` 只监听 `127.0.0.1`），再把 `runScenarios(scenarioHost(createWeappPlatform(wx), httpWire(origin, post)))` 打进小程序，其中 `post` 是用 `wx.request` 发一个普通 POST 并返回响应文字的函数。这个流程本身也没有实际走过，见[平台支持](support.md#给新环境写适配器)。

## 相关

- [平台支持](support.md)
- [React Native](react-native.md)
- [裸 QuickJS](quickjs.md)
- [第一个扩展](../extensions/first-extension.md)
