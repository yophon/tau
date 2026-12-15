# @yophon/tau-host-weapp

tau 的微信小程序适配器：把开启了分块接收的 `wx.request` 包成内核需要的 `Platform`。

[English](README.md) · 简体中文

## 什么时候用它

要在微信小程序里运行 tau 的 Agent 时用它。小程序里没有 `fetch`，也没有 `TextDecoder`，内核自带的 `defaultPlatform()` 用不了，网络请求只能走 `wx.request`。这个适配器把 `wx.request` 分块送来的数据变成内核读取的流，用内核自带的解码器解码 UTF-8，通过 `RequestTask.abort()` 取消请求，并提供定时器和随机数。

它只适配 `Platform`，不做别的：没有文件系统，也没有 Shell。小程序不能在运行时加载代码，所以扩展必须静态引入，并和内核一起打成一个文件。适配器拿不到响应头，依赖响应头的功能因此不可用：重试时读不到服务端要求的等待时间，MCP 连接读不到会话编号。

**这个适配器没有在微信开发者工具或真机上验证过。** 它的测试在 Node 里运行，对着一个按脚本应答的假 `wx.request`；仓库的冒烟脚本把打包产物放进裸 QuickJS 引擎，用的也是这个假实现。真实的 `wx.request` 和小程序基础库都没有参与。用于产品之前，请先在开发者工具和目标手机上自己验证。

## 适用环境

微信小程序，基础库要支持 `wx.request` 的 `enableChunked`。模型服务的域名要配置进小程序的合法请求域名。

运行时依赖：`@yophon/tau-kernel`。

## 安装

npm 上有 `@yophon/tau-host-weapp@0.2.0`，它是用比这个仓库更早的代码构建的，本页描述的是仓库里的版本。在新版本发布之前，请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/host-weapp
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等 npm 上有了当前版本之后：

```bash
npm install @yophon/tau-host-weapp
```

## 最小用法

一个为 OpenAI 兼容服务创建 Agent 的函数，写法照的是仓库冒烟脚本打包的那份入口。这段接法在 Node 里运行过：用一个替身代替 `wx.request`，用本机的测试服务充当模型；没有在小程序里运行过。

```ts
import { createWeappPlatform, type WeappApi } from "@yophon/tau-host-weapp";
import { Agent } from "@yophon/tau-kernel";
import { createOpenAICompatTransport } from "@yophon/tau-providers";

// `wx` is the mini program's global object; the adapter uses only `wx.request`.
export function createChatAgent(wx: WeappApi, config: { baseUrl: string; apiKey?: string; model: string }): Agent {
	// The same platform goes to the model channel and to the agent.
	const platform = createWeappPlatform(wx);
	const transport = createOpenAICompatTransport(config, platform);
	return new Agent({ platform, model: { id: config.model }, transport });
}
```

读取回复的写法是 `for await (const event of agent.prompt(text))`，和 [`@yophon/tau-kernel`](../kernel/README.zh-CN.md) 里的一样。打进小程序包的 API 密钥等于公开；给别人用的产品应当把密钥留在自己的后端，由后端转发请求。

## 导出一览

| 导出 | 说明 |
| --- | --- |
| `createWeappPlatform()` | `createWeappPlatform(wx, options?)` 构造 `Platform` |
| `WeappPlatformOptions` | 选项：`requestTimeoutMs` 原样传给 `wx.request` 的 `timeout`；`getRandomValues` 是随机数来源。不给时使用一个简单的伪随机数发生器，只够用来生成编号 |
| `WeappApi`、`WeappRequestOptions`、`WeappRequestTask` | 适配器用到的那一部分 `wx`，写成了类型。测试里可以实现它们来伪造 `wx.request` |

## 文档

- [微信小程序](../../docs/zh/platforms/weapp.md)：接法、打包、要注意什么、哪些验证过、哪些没有
- [平台支持](../../docs/zh/platforms/support.md)
- [写一个扩展](../../docs/zh/extensions/first-extension.md)
- [全部的包](../../docs/zh/reference/packages.md)：哪些包是纯 ECMAScript、可以打进小程序
