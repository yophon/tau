# 裸 QuickJS

“裸引擎”指只有 ECMAScript 语言本身的 JavaScript 引擎：没有 `fetch`、没有定时器、没有 `TextDecoder`、没有 `AbortController`，也没有自己的事件循环。嵌在原生应用里的 QuickJS（比如 Flutter 的 flutter_js）就是这种环境。内核不依赖这些全局对象，所以能在里面跑，前提是宿主把缺的东西通过 `Platform` 接上。这一页讲要接什么、老版本引擎要补什么，以及仓库里的冒烟脚本验证了什么。

## 最小的 `Platform`

没有任何运行时支持时，`Platform` 可以只有三个成员。下面这份来自各环境共用场景的测试装置，`fetch` 是内存里的假实现，另外两项直接用内核自带的和一个伪随机数发生器：

<!-- excerpt: test-fixtures/scenarios/wire.ts -->
```ts
const platform: Platform = {
	fetch: memoryFetch(scripts),
	createUtf8Decoder: createIncrementalUtf8Decoder,
	randomBytes: seededRandomBytes(),
};
```

<!-- excerpt: test-fixtures/scenarios/wire.ts -->
```ts
/** Reproducible bytes for ids: a bare engine has no crypto. */
export function seededRandomBytes(seed = 42): Platform["randomBytes"] {
	let state = seed;
	return (length) => {
		const bytes = new Uint8Array(length);
		for (let i = 0; i < length; i++) {
			state = (state * 1103515245 + 12345) & 0x7fffffff;
			bytes[i] = state & 0xff;
		}
		return bytes;
	};
}
```

第一段里的 `scripts` 是测试装置的 `new MemoryScripts()`，存着假模型要回的内容，`memoryFetch(scripts)` 是按它应答的假 `fetch`；两者都只用于测试。实际使用时把 `memoryFetch(scripts)` 换成接到宿主网络的 `fetch`，见下一节。`createIncrementalUtf8Decoder` 从 `@yophon/tau-kernel` 引入。`platform` 要同时交给模型通道和 `Agent`。

## 宿主要桥接什么

| 需要的东西 | 怎么接 |
|---|---|
| 任务队列 | 引擎不会自己执行 Promise 的后续步骤。宿主执行完入口脚本后，要反复调用引擎的“执行待处理任务”接口直到队列为空；之后每次把网络数据或定时器回调送进引擎，都要再清一次队列 |
| `fetch` | 宿主向引擎注入一个发起请求的同步函数，并在数据到达时回调引擎里的函数。引擎一侧把“回调送来数据块”转成 `read()`：用一个数据块队列和一个等待中的读取。仓库里的 [`http-bridge.vm.ts`](../../../test-fixtures/quickjs/http-bridge.vm.ts) 和 [`http-bridge.host.mjs`](../../../test-fixtures/quickjs/http-bridge.host.mjs) 是一对可以照着改的实现 |
| 取消 | 内核的取消信号触发时，引擎一侧通知宿主中止请求，并让等待中的 `read()` 以错误结束。见[平台支持](support.md)的“取消信号的桥接” |
| UTF-8 解码 | 用内核导出的 `createIncrementalUtf8Decoder`，不需要宿主参与 |
| 随机数 | 只用来生成编号，伪随机数就够。宿主有真随机源时可以注入 |
| `sleep`（可选） | 宿主有定时器就桥接进来。不提供时内核照常工作，但重试扩展不重试，模型通道的停滞超时和 MCP 请求超时都没有。工具超时不是悄悄失效：没有 `sleep` 时设置 `toolScheduling.timeoutMs`，会抛出 `TauError("invalid_options")` |

清空任务队列的循环，以 quickjs-emscripten 的接口为例。`runtime` 和 `context` 是这个库的引擎实例和执行环境，这样得到：`const QuickJS = await getQuickJS()`、`const runtime = QuickJS.newRuntime()`、`const context = runtime.newContext()`，入口脚本用 `context.evalCode(code)` 执行。别的宿主（比如 flutter_js）有各自对应的接口。

<!-- excerpt: scripts/scenario-matrix.mjs -->
```js
let pumps = 0;
while (runtime.hasPendingJob()) {
	const jobResult = runtime.executePendingJobs(50);
	if (jobResult.error) {
		const error = context.dump(jobResult.error);
		jobResult.error.dispose();
		return { error: `pending job error: ${JSON.stringify(error)}` };
	}
	if (++pumps > 10_000) return { error: "event loop never drained" };
}
```

## 打包

把入口文件连同内核打成一个不依赖任何模块系统的脚本。冒烟脚本用的 esbuild 设置是 `bundle: true`、`platform: "neutral"`、`format: "iife"`。只引入纯 ES 的包；扩展要静态引入后传给 `ExtensionRegistry.load([...])`。这个函数是异步的，要 `await` 它的结果，再把得到的注册表作为 `extensions` 交给 `new Agent({ ... })`；宿主也要在这之后清一次任务队列。

## 老版本引擎

内核按 ES2023 编写。2021 年前后的 QuickJS（flutter_js 内置的那一代）缺少其中几个内置方法，需要两步：

1. 打包时把语法目标降到 ES2020（esbuild 的 `target: "es2020"`）。
2. 在内核加载之前先加载补丁。仓库里的 [`polyfills.ts`](../../../test-fixtures/quickjs/polyfills.ts) 补了这些：

| 补的方法 | 标准版本 |
|---|---|
| `Array.prototype.at`、`String.prototype.at` | ES2022 |
| `Object.hasOwn` | ES2022 |
| `Array.prototype.findLast`、`Array.prototype.findLastIndex` | ES2023 |
| `String.prototype.replaceAll`（只支持字符串参数） | ES2021 |

每一项都先检查引擎是否已有，已有就不覆盖。入口文件的写法是先引入补丁，再引入真正的入口：

<!-- excerpt: test-fixtures/quickjs/vm-entry-legacy.ts -->
```ts
import "./polyfills.ts";
import "./vm-entry.ts";
```

不打补丁时结果不对，但不一定有明显的报错。写这份补丁时观察到的表现是悄悄出错：缺少的方法在读取模型回复的过程中抛错，这个错被当成一次失败的模型请求，于是回复是空的，流式文字事件消失，回复的 `stopReason` 是 `error`。缺的方法在别的位置被用到时，也可能是脚本直接报错或者别的结果不对。所以在老引擎上看到“请求发出去了但没有回复”，先看那条回复的 `errorMessage`，再检查补丁有没有在内核之前加载。

## 冒烟脚本验证了什么

三个脚本都在 Node 里运行，引擎是 quickjs-emscripten 提供的 QuickJS（WebAssembly 构建），CI 每次都跑。

| 命令 | 内容 |
|---|---|
| `npm run smoke:quickjs` | 在没有任何运行时全局对象的 QuickJS 里：含一次工具调用的两轮对话（多字节字符被切在数据块边界上）、长期记忆扩展、`tool_search` 的检索排序、压缩扩展、流中断后的重试（`sleep` 是测试注入的假实现，只记下要等多久，不真的等，所以定时器的桥接没有被验证）、一个不含标准循环的自定义组合，以及各环境共用的那组场景（流式问答、工具调用、取消、续接），结果要和 Node 的相等 |
| `npm run smoke:quickjs:legacy` | 换成 2021 年那一代引擎：先确认引擎确实缺上表里的 ES2022、ES2023 方法；确认不打补丁时两轮对话得不到预期结果（只要有一项对不上就算，不区分是哪种错法）；再确认打了补丁后两轮对话、压缩、自定义组合和共用场景都通过。`tool_search` 的检索排序是不打补丁直接在老引擎上跑的。重试这一项不跑；长期记忆那段代码会跟着两轮对话一起执行，但这个脚本不检查它的结果 |
| `npm run smoke:quickjs:mcp` | QuickJS 里的内核加 `@yophon/tau-ext-mcp-http`，通过上面那对桥接文件发真实的 HTTP 请求，连接本机启动的 MCP 服务并完成一次远程工具调用 |

没有验证的：这些脚本的载体是 Node，不是手机上的原生应用。flutter_js 等宿主自己的桥接代码、真机上的网络和内存表现不在验证范围内；flutter_js 实际内置的是哪个版本的引擎也没有核对过，“2021 年那一代”指的是冒烟脚本用的引擎构建。

## 相关

- [平台支持](support.md)
- [微信小程序](weapp.md)
- [轻量循环](../embed/loop.md)
- [替换内核部件](../embed/compose.md)
