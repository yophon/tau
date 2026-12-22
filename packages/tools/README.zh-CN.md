# @yophon/tau-tools

tau 的编码工具：`read`、`write`、`edit`、`apply_patch`、`grep`、`find`、`ls`、`bash`、`powershell` 和 `task_stop`，建立在宿主提供的文件系统和 Shell 接口之上。

[English](README.md) · 简体中文

## 什么时候用它

需要 Agent 像编码助手那样读写文件、执行命令时用它。[`@yophon/tau-kernel`](../kernel/README.zh-CN.md) 会执行你给它的任何工具，但自己一个工具也不带；这个包是现成的一套。Agent 只调用你自己的函数时不需要它。

这些工具本身不直接读写磁盘，也不直接启动进程。它们调用内核定义的能力接口（`FileSystem`、`Shell`、`BackgroundShell`、`ImageProcessor`），你传入了哪种能力，才会得到依赖它的工具。Node 上这些能力的实现来自 [`@yophon/tau-host-node`](../host-node/README.zh-CN.md)，浏览器里来自 [`@yophon/tau-host-browser`](../host-browser/README.zh-CN.md)。

用 `new Agent()` 建出来的 Agent 执行每一次工具调用都不会询问。把 `write`、`edit` 或 `bash` 交给模型之前，先装上 [`@yophon/tau-permissions`](../permissions/README.zh-CN.md) 的审批步骤，或者使用已经包含它的 [`@yophon/tau-assembly`](../assembly/README.zh-CN.md)。

## 适用环境

纯 ECMAScript，内核能跑的地方它都能跑。它能做什么取决于宿主给了哪些能力：文件工具需要 `FileSystem`，`bash` 和 `powershell` 需要 `Shell`，`task_stop` 需要 `BackgroundShell`。

运行时依赖：`@yophon/tau-kernel`。

## 安装

这个包还没有发布到 npm。请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/tools
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等这个包发布之后：

```bash
npm install @yophon/tau-tools
```

## 最小用法

在当前目录上建一套只读的工具，并让按脚本回答的模型调用一次 `ls`。例子里的文件系统来自 `@yophon/tau-host-node`。

```ts
import { NodeFileSystem } from "@yophon/tau-host-node";
import { Agent, defaultPlatform, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import { createCodingTools } from "@yophon/tau-tools";

// The tools follow the capabilities: a file system and no shell gives the file tools and no bash.
// readOnly leaves out write, edit and apply_patch as well.
const tools = createCodingTools({ fs: new NodeFileSystem(process.cwd()) }, { readOnly: true });
console.log(tools.map((tool) => tool.name).join(" "));
// A scripted model that lists the working directory. A real model comes from @yophon/tau-providers.
const transport = scriptedTransport([{ toolCalls: [{ name: "ls", arguments: { path: "." } }] }, "Listed."]);
const agent = new Agent({ platform: defaultPlatform(), model: { id: "scripted" }, transport, tools });
for await (const event of agent.prompt("What is in this directory?")) {
	if (event.type === "tool_result") console.log(toolResultText(event.result));
}
```

它先打印 `read grep find ls`，再打印当前目录里的条目。去掉 `readOnly` 后还会有 `write`、`edit` 和 `apply_patch`；再传入 `shell: new NodeShell()` 就有 `bash`。

## 导出一览

| 导出 | 说明 |
| --- | --- |
| `createCodingTools()` | 按你传入的能力 `{ fs, shell, background, images, powershell }` 建出整套工具（`background` 和 `powershell` 要和 `shell` 一起给）。选项有 `readOnly`、`supportsImages`、`contextUsage` |
| `createReadTool()`、`createGrepTool()`、`createFindTool()`、`createLsTool()` | 只读的工具，单独取用。参数都是一个 `FileSystem` |
| `createWriteTool()`、`createEditTool()`、`createApplyPatchTool()` | 会改动文件的工具。参数都是一个 `FileSystem` |
| `createBashTool()`、`createPowerShellTool()` | 执行命令的工具。参数是一个 `Shell`，要支持后台命令时再给一个 `BackgroundShell` |
| `createTaskStopTool()` | 停止一个后台命令。参数是一个 `BackgroundShell` |
| `createToolResultImages()` | 一个扩展：工具结果里的图片在写进会话之前先缩小。参数是一个 `ImageProcessor` |
| `parsePatch()`、`applyPatch()`、`applyEdits()`、`editDiff()` | `apply_patch` 和 `edit` 背后的补丁与编辑逻辑，供要自己预览或应用改动的宿主使用 |
| `globMatcher()`、`globToRegExp()`、`parseGitignore()` | `find` 和 `grep` 背后的路径匹配 |

## 文档

- [自定义工具](../../docs/zh/embed/tools.md)
- [审批](../../docs/zh/embed/approvals.md)
- [Node](../../docs/zh/platforms/node.md) 和[浏览器](../../docs/zh/platforms/browser.md)里的能力
- [标准组合](../../docs/zh/embed/standard-assembly.md)
- [全部的包](../../docs/zh/reference/packages.md)
