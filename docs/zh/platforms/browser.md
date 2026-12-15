# 浏览器

内核可以直接在浏览器页面里运行：`defaultPlatform()` 用的是浏览器自己的 `fetch`，`@yophon/tau-host-browser` 提供一个存在浏览器里的文件系统。这一页讲怎么接，以及浏览器特有的两个问题：跨域和密钥。

仓库里的 `examples/browser` 是一个完整的页面。平台和文件系统只要两行：

<!-- excerpt: examples/browser/src/app.ts -->
```ts
const platform = defaultPlatform();
const fs: FileSystem = hasOpfsSupport() ? new OpfsFileSystem({ cwd }) : new BrowserMemoryFileSystem(cwd);
```

`cwd` 是示例里定的工作目录 `"/workspace"`，只是浏览器文件系统里的一个路径。`FileSystem` 是内核的文件系统能力的类型，和 `defaultPlatform` 一样从 `@yophon/tau-kernel` 引入；另外三个名字来自 `@yophon/tau-host-browser`。

然后把文件系统交给编码工具和 `Agent`（下面两行是 `new Agent({ ... })` 的两个选项）：

<!-- excerpt: examples/browser/src/app.ts -->
```ts
tools: createCodingTools({ fs }),
capabilities: { fs, paths: { cwd, projectTauDir: "/.tau", projectPiDir: "/.pi", userTauDir: "/.tau" } },
```

浏览器里没有 Shell，所以 `createCodingTools({ fs })` 给出的是 `read`、`grep`、`find`、`ls`、`write`、`edit`、`apply_patch`，没有 `bash`。

## 跑示例

```bash
npm run demo:browser
```

脚本把 `examples/browser/src/app.ts` 打包后在 `http://127.0.0.1:8765/` 提供页面（端口用环境变量 `PORT` 改）。在页面上填模型服务的地址、密钥和模型名，就可以让模型在浏览器的文件系统里创建和修改文件。地址填 OpenAI 兼容服务的基础地址，比如 `https://api.example.com/v1`，不要带 `/chat/completions`，模型通道会自己接上。

示例页面只显示正文和工具调用。请求失败时（地址写错、密钥不对、被跨域策略挡住）页面上不会多出任何文字，要在浏览器开发者工具的“网络”面板里看请求的结果。自己写页面时，在 `assistant_message` 事件里检查 `event.message.stopReason === "error"` 并把 `event.message.errorMessage` 显示出来，见[失败时怎么办](../embed/errors.md)。

## `@yophon/tau-host-browser` 提供什么

| 导出 | 作用 |
|---|---|
| `OpfsFileSystem` | 基于源私有文件系统（OPFS）的文件系统能力。`new OpfsFileSystem({ cwd })`；文件按网站的源隔离，刷新页面后还在 |
| `hasOpfsSupport()` | 当前浏览器有没有 `navigator.storage.getDirectory` |
| `BrowserMemoryFileSystem` | 存在内存里的文件系统，`new BrowserMemoryFileSystem(cwd)`。不用 OPFS，页面刷新后内容丢失。读二进制内容和计算文件大小时用到全局的 `TextEncoder`，浏览器和 Node 里都有，所以也适合在 Node 的测试里当假的文件系统；裸 QuickJS 里没有 `TextEncoder`，这两个操作会失败 |
| `createBrowserSessionRepo({ fs, platform })` | 把会话存成文件的会话仓库，默认放在 `/.tau/sessions` 下。用法和 Node 上的一样，见[会话](../embed/sessions.md) |
| `normalizeBrowserPath` | 把相对路径按 `cwd` 解析成以 `/` 开头的规范路径 |

两个文件系统的路径都是 `/` 分隔的，和页面所在机器的真实磁盘无关。

## 跨域

浏览器页面直接请求模型服务，通常会被服务端的跨域策略挡住，`fetch` 直接失败，模型回复的 `errorMessage` 是 `Network request failed: …`。这不是 tau 能绕过的，解决办法是让请求先到一个和页面同源的地址，再由服务端转发。

示例用的是本地转发脚本 [`scripts/serve-browser-demo.mjs`](../../../scripts/serve-browser-demo.mjs)：页面把请求发到同源的 `/proxy`，把真正的服务地址放在请求头里，脚本转发并把流式响应原样传回。页面一侧的配置是（`baseUrl`、`apiKey`、`model` 是页面上填的三个值）：

<!-- excerpt: examples/browser/src/app.ts -->
```ts
transport: createOpenAICompatTransport(
	{
		baseUrl: shouldProxy ? `${window.location.origin}/proxy` : baseUrl,
		apiKey: apiKey === "" ? undefined : apiKey,
		model,
		headers: shouldProxy ? { "x-tau-target-base-url": baseUrl } : undefined,
	},
	platform,
),
```

`shouldProxy` 是示例自己算的布尔值，决定这次请求走不走转发。填的地址以 `/` 开头、以页面自己的源开头，或者以 `http://127.0.0.1`、`http://localhost` 开头时不走转发，页面直接请求；其他地址都走 `/proxy`。直接请求本机上另一个端口的服务仍然是跨域请求，那个服务要自己允许跨域。

这个脚本只监听 `127.0.0.1`，并且会把请求转发到请求头指定的任何地址，只适合本机开发，不要部署出去。

同样的限制也作用于其他从页面发出的请求：`web_fetch` 工具抓别的网站、连接 MCP 服务，都要对方允许跨域或者经过转发。

## 密钥

放进网页的密钥，打开页面的人都能看到。示例里密钥由用户自己在页面上输入，只留在页面的内存里。要做给别人用的产品，让自己的后端保存密钥：页面请求后端，后端加上密钥后转发给模型服务，也就是把上面的转发脚本换成一个带登录校验的正式服务。

## 打包

各个包的源码是 TypeScript，要用打包器处理成浏览器能加载的 JavaScript。示例的设置是 esbuild 的 `platform: "browser"`、`format: "esm"`、`target: "es2023"`。只引入纯 ES 的包和 `tau-host-browser`；`tau-host-node`、`tau-ext-mcp`、`tau-cli` 用了 Node 的模块，不能打进页面。连接 MCP 服务用纯 ES 的 `@yophon/tau-ext-mcp-http`。

## 验证到哪一层

- CI 把示例页面打包，并检查产物里没有 Node 模块的引用（`npm run smoke:browser`）。
- CI 在无界面的 Chrome 里运行一个页面：`Agent` 通过工具在真实的 OPFS 上写文件再读回来，然后用浏览器自己的 `fetch`、`TextDecoder`、`AbortController` 和定时器跑一组各环境共用的场景（流式问答、工具调用、取消、续接），结果要和 Node 的相等（`npm run smoke:browser:runtime`）。
- Firefox 和 Safari 没有验证。

## 相关

- [平台支持](support.md)
- [Node](node.md)
- [自定义工具](../embed/tools.md)
- [连接外部服务](../cli/connectors.md)
