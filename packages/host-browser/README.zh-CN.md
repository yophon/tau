# @yophon/tau-host-browser

tau 在网页里用的文件系统：一个把文件存在浏览器的源私有文件系统（OPFS）里，一个存在内存里；另有一个建在它们之上的会话仓库。

[English](README.md) · 简体中文

## 什么时候用它

Agent 运行在浏览器页面里，又需要有文件可以操作，或者需要在刷新页面后保留会话时用它。把文件系统交给 [`@yophon/tau-tools`](../tools/README.zh-CN.md) 的 `createCodingTools()`，Agent 就有了 `read`、`write`、`edit` 等文件工具；浏览器里没有 Shell，所以没有 `bash`。

只和模型对话的页面不需要这个包，内核自带的 `defaultPlatform()` 用的就是浏览器的 `fetch`。每个页面都要自己解决的是两件事：跨域访问模型服务，以及 API 密钥放在哪里。下面链接的浏览器指南讲了这两件事。

`BrowserMemoryFileSystem` 不依赖任何浏览器接口，所以在 Node 里跑的测试也可以拿它当假的文件系统。

## 适用环境

浏览器。`OpfsFileSystem` 需要 `navigator.storage.getDirectory`，`hasOpfsSupport()` 可以判断当前浏览器有没有。仓库的检查只在无界面的 Chrome 里运行过它，Firefox 和 Safari 没有验证。`BrowserMemoryFileSystem`、`createBrowserSessionRepo()` 和 `normalizeBrowserPath()` 是纯 ECMAScript，在任何环境都能运行。

运行时依赖：`@yophon/tau-kernel`、`@yophon/tau-sessions`。

## 安装

npm 上有 `@yophon/tau-host-browser@0.2.0`，它是用比这个仓库更早的代码构建的，本页描述的是仓库里的版本。在新版本发布之前，请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/host-browser
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等 npm 上有了当前版本之后：

```bash
npm install @yophon/tau-host-browser
```

## 最小用法

一个文件工具操作浏览器文件系统的 Agent。模型是按脚本回答的，不需要 API 密钥。在 Node 里这个例子走内存文件系统那条分支，可以原样运行；OPFS 那条分支只能在浏览器里运行。

```ts
import { BrowserMemoryFileSystem, hasOpfsSupport, OpfsFileSystem } from "@yophon/tau-host-browser";
import { Agent, type FileSystem } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import { createCodingTools } from "@yophon/tau-tools";

// OPFS where the browser has it; the in-memory file system anywhere else, Node included.
const fs: FileSystem = hasOpfsSupport() ? new OpfsFileSystem({ cwd: "/app" }) : new BrowserMemoryFileSystem("/app");

// A scripted model: its first reply writes a file, its second answers.
const write = { name: "write", arguments: { path: "hello.txt", content: "hello" } };
const transport = scriptedTransport([{ toolCalls: [write] }, "Written."]);
const agent = new Agent({ model: { id: "scripted" }, transport, tools: createCodingTools({ fs }) });

for await (const event of agent.prompt("Create hello.txt")) {
	if (event.type === "text_delta") console.log(event.delta);
}
console.log(await fs.readTextFile("/app/hello.txt"));
```

它先打印 `Written.`，再打印新文件的内容 `hello`。

## 导出一览

| 导出 | 说明 |
| --- | --- |
| `OpfsFileSystem` | 基于 OPFS 的 `FileSystem` 能力。`new OpfsFileSystem({ cwd })`；文件按网站的源隔离，刷新页面后还在 |
| `hasOpfsSupport()` | 当前浏览器有没有 `navigator.storage.getDirectory` |
| `BrowserMemoryFileSystem` | 存在内存里的 `FileSystem` 能力。`new BrowserMemoryFileSystem(cwd)`；刷新页面后内容丢失 |
| `createBrowserSessionRepo()` | 通过 `FileSystem` 把会话存成文件的会话仓库，默认放在 `/.tau/sessions` 下，可以用 `rootDir` 改 |
| `normalizeBrowserPath()` | 把路径按工作目录解析成以 `/` 开头的规范形式 |

## 文档

- [浏览器](../../docs/zh/platforms/browser.md)：接法、跨域请求、API 密钥、打包
- [平台支持](../../docs/zh/platforms/support.md)
- [会话](../../docs/zh/embed/sessions.md)
- [自定义工具](../../docs/zh/embed/tools.md)
- [全部的包](../../docs/zh/reference/packages.md)
