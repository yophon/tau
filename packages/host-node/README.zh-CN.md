# @yophon/tau-host-node

tau 在 Node.js 上的能力实现：文件系统、Shell、后台命令和图片处理，它们实现的是内核定义的能力接口；另外还能从目录加载扩展。

[English](README.md) · 简体中文

## 什么时候用它

在 Node 里运行的 Agent 需要读写文件或执行命令时用它。内核只定义了 `FileSystem` 和 `Shell` 两个接口，这个包用 Node 自己的模块实现它们。通常的做法是把两者交给 [`@yophon/tau-tools`](../tools/README.zh-CN.md) 的 `createCodingTools()`，得到 `read`、`edit`、`bash` 等工具。用 [`@yophon/tau-sessions`](../sessions/README.zh-CN.md) 把会话存成文件时，读写也经过 `NodeFileSystem`。

只和模型对话、只调用你自己写的工具的 Agent 不需要这个包：在 Node 里，内核自带的 `defaultPlatform()` 就够了。

这些类只是实现，不会向任何人请求许可。`NodeFileSystem` 不把访问限制在工作目录之内；`NodeShell` 默认把当前进程的全部环境变量传给命令，除非你另外给它一份。让模型使用它们之前，先用 [`@yophon/tau-permissions`](../permissions/README.zh-CN.md) 加上审批。

## 适用环境

Node.js 22.19 及以上版本。它用到 `node:fs`、`node:child_process` 和工作线程，所以不能打包进浏览器、React Native 或小程序。

运行时依赖：`@yophon/tau-kernel`，以及 `@silvia-odwyer/photon-node`（`NodeImageProcessor` 使用的 WebAssembly 图片库）。

## 安装

npm 上有 `@yophon/tau-host-node@0.2.0`，它是用比这个仓库更早的代码构建的，本页描述的是仓库里的版本。在新版本发布之前，请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/host-node
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等 npm 上有了当前版本之后：

```bash
npm install @yophon/tau-host-node
```

## 最小用法

让编码工具使用当前目录的真实文件系统和 Shell。模型是按脚本回答的，所以运行它不需要 API 密钥；它先调用一次 `ls` 工具，然后回答。

```ts
import { NodeFileSystem, NodeShell } from "@yophon/tau-host-node";
import { Agent, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import { createCodingTools } from "@yophon/tau-tools";

const cwd = process.cwd();
const tools = createCodingTools({ fs: new NodeFileSystem(cwd), shell: new NodeShell(cwd) });

// A scripted model: its first reply lists the directory, its second answers.
const transport = scriptedTransport([{ toolCalls: [{ name: "ls", arguments: { path: "." } }] }, "Listed."]);
const agent = new Agent({ model: { id: "scripted" }, transport, tools });

for await (const event of agent.prompt("What is in this directory?")) {
	if (event.type === "tool_result") console.log(toolResultText(event.result));
	if (event.type === "text_delta") console.log(event.delta);
}
```

它打印当前目录下的条目，然后打印 `Listed.`

## 导出一览

| 导出 | 说明 |
| --- | --- |
| `NodeFileSystem` | `FileSystem` 能力。`new NodeFileSystem(cwd)`，相对路径按 `cwd` 解析；`moveTo(cwd)` 更换工作目录 |
| `NodeShell` | `Shell` 能力。`new NodeShell(cwd, options?)`，选项决定用 bash 还是 PowerShell，以及命令的环境变量 |
| `NodeBackgroundShell` | `BackgroundShell` 能力：命令启动后立刻返回，输出写到文件。有了它，`bash` 工具才能在后台运行，才有 `task_stop` 工具 |
| `NodeImageProcessor` | `ImageProcessor` 能力：把模型不接受的格式转成 PNG，缩小过大的图片 |
| `convertImageToPng()` | 把一张图片转成 PNG 字节；无法解码时返回 `null` |
| `loadExtensionsFromDir()` | 加载一个目录下的扩展文件（`.ts`、`.js`、`.mjs`，每个文件默认导出一个扩展函数），结果交给 `ExtensionRegistry.load()` |
| `listExtensionFiles()`、`importExtensionFiles()` | 上一个函数的两步。需要先让用户确认是否信任这个目录时分开调用，因为加载会执行文件里的代码 |
| `digestDirectory()` | 一个目录下源码文件的 SHA-256 摘要，用来发现受信任的目录有没有变动 |
| `bashAvailable()`、`findPowerShell()`、`shellInvocation()`、`commandEnvironment()` | 查找 Shell、构造子进程环境变量的辅助函数 |

## 文档

- [Node](../../docs/zh/platforms/node.md)：每项能力的行为、Windows 上怎么选 Shell、直接运行 `.ts` 文件
- [平台支持](../../docs/zh/platforms/support.md)
- [自定义工具](../../docs/zh/embed/tools.md)和[审批](../../docs/zh/embed/approvals.md)
- [会话](../../docs/zh/embed/sessions.md)：通过 `NodeFileSystem` 读写会话文件
- [全部的包](../../docs/zh/reference/packages.md)
