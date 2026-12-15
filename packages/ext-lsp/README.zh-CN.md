# @yophon/tau-ext-lsp

给 tau 的 Agent 用的语言服务器支持：模型写入或修改一个文件之后，这个文件新出现的错误和警告会交给模型；另有一个 `lsp` 工具，让模型跳到定义、查找引用、查看类型。

[English](README.md) · 简体中文

## 什么时候用它

编码 Agent 需要在改完文件后马上看到编译错误、又不想运行一次构建时用它。它是一个扩展，给 [`@yophon/tau-kernel`](../kernel/README.zh-CN.md) 的 `Agent` 用，这个 Agent 要用 [`@yophon/tau-tools`](../tools/README.zh-CN.md) 的 `write` 和 `edit` 工具改文件。这两个工具改动了某个已配置的服务器负责的文件时，扩展通知服务器，在这一轮结束时稍等片刻收取新的诊断信息，并把新出现的那些作为一条消息追加进会话。来得更晚的诊断信息随下一次提问一起发出。

语言服务器要你自己安装，并把它们的配置传进来；配置的格式和 Claude Code 的 `.lsp.json` 一致。这个包负责启动服务器并和它通信，但不读配置文件。tau 的 CLI 已经装了这个扩展，并替它读取 `~/.tau/lsp.json`，只有自己嵌入内核时才需要单独安装这个包。

## 适用环境

主入口是纯 ECMAScript：协议客户端、诊断信息、`lsp` 工具都在这里。它需要一个启动服务器进程的 `spawn` 函数，以及一个带 `FileSystem` 能力的 Agent。`./node` 入口为 Node 提供这个函数，服务器作为子进程运行，通过标准输入输出通信。宿主通过 [`@yophon/tau-host-ext`](../host-ext/README.zh-CN.md) 提供斜杠命令时，扩展还会注册 `/lsp`，用来列出各个服务器和它们的状态。

运行时依赖：`@yophon/tau-kernel`、`@yophon/tau-tools`，以及 `cross-spawn`（只有 `./node` 用到）。对 `@yophon/tau-host-ext` 的依赖只用到它的类型。

## 安装

这个包还没有发布到 npm。请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-lsp
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等这个包发布之后：

```bash
npm install @yophon/tau-ext-lsp
```

## 最小用法

从内置的目录里取 TypeScript 服务器的配置，并加载扩展。这一段在 Node 里可以原样运行，不会启动任何进程。

```ts
import { catalogEntryFor, createLspExtension } from "@yophon/tau-ext-lsp";
import { nodeLspSpawn } from "@yophon/tau-ext-lsp/node";
import { ExtensionRegistry } from "@yophon/tau-kernel";

// The catalog has configurations of common servers. This one runs typescript-language-server from PATH.
const entry = catalogEntryFor(".ts");
if (!entry) throw new Error("No catalog entry for .ts");
const lsp = createLspExtension({ servers: { [entry.server]: entry.config }, spawn: nodeLspSpawn() });
const extensions = await ExtensionRegistry.load([lsp.extension], { strict: true });
console.log(entry.config.command, entry.config.args, [...extensions.tools.keys()]);
// Next: give `extensions` to an Agent that has the file tools and `capabilities: { fs }`.
// No server runs yet. One starts when a file it handles is first written, edited or queried.
await lsp.shutdown();
```

它打印 `typescript-language-server [ '--stdio' ] [ 'lsp' ]`：所配置服务器的启动命令，以及扩展注册的工具。例子在服务器启动之前就结束了；要看到真实服务器给出的诊断信息，得先装好那个服务器（安装命令在 `entry.install` 里），这一步不在本次运行的范围内。

## 导出一览

| 入口 | 导出 | 说明 |
| --- | --- | --- |
| `.` | `createLspExtension()` | 返回 `{ extension, addServers, status, handles, hasPendingDiagnostics, shutdown, moveTo }`。必填选项是 `servers` 和 `spawn` |
| `.` | `LspExtensionOptions`、`LspExtensionHandle` | 选项的类型和返回对象的类型 |
| `.` | `LspServerConfig`、`parseLspConfig()` | 一个服务器的配置（`command`、`args`、`extensionToLanguage`、各种超时），以及对解析后的 `.lsp.json` 的校验 |
| `.` | `LSP_CATALOG`、`catalogEntryFor()` | 常见服务器的现成配置和安装命令，以及按文件扩展名查其中一项 |
| `.` | `LspSpawn`、`LspProcess` | 启动服务器的函数和它返回的进程对象，给用自己的方式启动服务器的宿主用 |
| `.` | `createLspTool()`、`LSP_OPERATIONS` | 单独的 `lsp` 工具，以及它支持的操作：`goToDefinition`、`findReferences`、`hover` 等九种 |
| `.` | `LSP_DIAGNOSTICS_TYPE`、`LspDiagnosticsDetails` | `"lsp_diagnostics"`，诊断消息的 `customType`，以及它的 `details` 的类型 |
| `./node` | `nodeLspSpawn()`、`findExecutable()` | 把服务器作为子进程启动，以及在 `PATH` 里查找程序 |

## 文档

- [CLI 里的语言服务器](../../docs/zh/cli/lsp.md)：配置格式、服务器什么时候启动、排错
- [内置扩展包一览](../../docs/zh/extensions/built-in.md)
- [扩展的生命周期](../../docs/zh/extensions/lifecycle.md)：服务器在 `session_shutdown` 时关闭，或者由宿主调用 `shutdown()` 关闭
- [全部的包](../../docs/zh/reference/packages.md)
