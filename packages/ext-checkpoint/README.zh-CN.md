# @yophon/tau-ext-checkpoint

给 tau 的 Agent 用的文件检查点：一次提问里的工具改动某个文件之前，先把它原来的样子留下来，之后可以把这次提问以来改过的文件全部还原。

[English](README.md) · 简体中文

## 什么时候用它

模型会改文件，而你想让用户能撤销某次提问造成的改动时用它。它是一个扩展，给 [`@yophon/tau-kernel`](../kernel/README.zh-CN.md) 的 `Agent` 用，配合 [`@yophon/tau-tools`](../tools/README.zh-CN.md) 的文件工具。每次提问开始一个检查点。`write`、`edit`、`apply_patch` 在这个检查点里第一次改动某个文件之前，扩展先存下文件的内容，或者记下它原本不存在。恢复一个检查点时，这些文件被写回，当时新建的文件被删除，之后的检查点被丢弃。

通过 `bash` 做的改动和 tau 之外的改动不在记录范围内。扩展只负责记录：列出检查点和恢复检查点，是宿主对后端发起的调用（`list()` 和 `restore(id)`）。tau 的 CLI 已经装了这个扩展，并通过 `/rewind` 命令恢复。

## 适用环境

纯 ECMAScript。它需要内核 `FileSystem` 接口的两个实现：一个对应项目文件，一个对应存放备份的地方。在 Node 里两者都可以是 [`@yophon/tau-host-node`](../host-node/README.zh-CN.md) 的 `NodeFileSystem`；在浏览器里用 [`@yophon/tau-host-browser`](../host-browser/README.zh-CN.md) 提供的文件系统。

运行时依赖：`@yophon/tau-kernel`、`@yophon/tau-tools`。

## 安装

这个包还没有发布到 npm。请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-checkpoint
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等这个包发布之后：

```bash
npm install @yophon/tau-ext-checkpoint
```

## 最小用法

按脚本回答的模型用 `write` 工具覆盖 `a.txt`，随后宿主恢复这次提问的检查点。两个文件系统都在内存里，所以不会动磁盘，也不需要 API 密钥。在 Node 上换成 `@yophon/tau-host-node` 的 `NodeFileSystem`。

```ts
import { createCheckpointExtension, createFileBackupBackend } from "@yophon/tau-ext-checkpoint";
import { BrowserMemoryFileSystem } from "@yophon/tau-host-browser";
import { Agent, ExtensionRegistry } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import { createCodingTools } from "@yophon/tau-tools";

const [fs, store] = [new BrowserMemoryFileSystem("/project"), new BrowserMemoryFileSystem("/checkpoints")];
await fs.writeTextFile("a.txt", "one");
const backend = createFileBackupBackend({ workspace: fs, store });
const extensions = await ExtensionRegistry.load([createCheckpointExtension({ backendFor: () => backend })]);
const write = { name: "write", arguments: { path: "a.txt", content: "two" } };
const transport = scriptedTransport([{ toolCalls: [write] }, "Done."]);
const agent = new Agent({ model: { id: "scripted" }, transport, extensions, tools: createCodingTools({ fs }) });
for await (const _event of agent.prompt("Rewrite a.txt")) continue;
const [checkpoint] = await backend.list();
console.log(await fs.readTextFile("a.txt"), await backend.restore(checkpoint.id), await fs.readTextFile("a.txt"));
```

它打印 `two { restored: [ '/project/a.txt' ], deleted: [] } one`：依次是模型改动后的文件、恢复做了什么、还原后的文件。

## 导出一览

| 导出 | 说明 |
| --- | --- |
| `createCheckpointExtension()` | 扩展本身。唯一的选项 `backendFor(sessionId, workspace)` 返回某个会话的后端；返回 `undefined` 表示这个会话不做检查点 |
| `createFileBackupBackend()` | 现成的后端：每个文件在一个检查点里第一次被改动之前存一份副本，放在 `store` 文件系统里 |
| `CheckpointBackend` | 后端的接口（`begin`、`recordBefore`、`list`、`restore`），想用别的方式存检查点时实现它 |
| `CheckpointInfo`、`CheckpointFile` | `list()` 的返回值：检查点的 id、提问的第一行、时间、包含的文件 |
| `RestoreResult` | `restore()` 的返回值：写回的路径和删除的路径 |
| `trackedPaths()` | `write`、`edit`、`apply_patch` 的一次调用将要改动哪些文件 |

## 文档

- [内置扩展包一览](../../docs/zh/extensions/built-in.md)
- [CLI 设置](../../docs/zh/cli/settings.md)：`checkpoints` 设置项，以及 CLI 把备份放在哪里
- [会话](../../docs/zh/embed/sessions.md)
- [全部的包](../../docs/zh/reference/packages.md)
