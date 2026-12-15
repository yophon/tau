# @yophon/tau-ext-memory

一个扩展：给 Agent 长期记忆。模型用工具把事实存下来，之后的会话里这些事实会出现在系统提示词中。

[English](README.md) · 简体中文

## 什么时候用它

Agent 需要跨会话记住一些事情时用它：某个人喜欢什么样的回答、某个项目的约定。模型得到三个工具 `memory_write`、`memory_edit` 和 `memory_read`，由它自己决定什么值得记下来。每次会话开始时，每个记忆文件的前 200 行或前 25 KB（先到为准）会放进系统提示词。记忆分两层：关于这个人的一层始终存在；关于当前项目的一层可选，它有一个索引文件，还有若干主题文件，模型需要时再去读。

记忆存在哪里由宿主决定：你传入一个有三个异步方法的存储对象，背后可以是文件、数据库或者服务器。命令行工具 `tau` 已经内置这个扩展，把记忆存成用户目录下的 Markdown 文件。自己做宿主时才需要自己安装它。

## 适用环境

纯 ECMAScript，内核能运行的地方它都能运行。存储由宿主提供。宿主支持斜杠命令（[`@yophon/tau-host-ext`](../host-ext/README.zh-CN.md)）时，它还会登记 `/remember` 和 `/memory` 两个命令。

运行时依赖：`@yophon/tau-kernel` 和 `@yophon/tau-host-ext`。

## 安装

这个包还没有发布到 npm。请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/ext-memory
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等这个包发布之后：

```bash
npm install @yophon/tau-ext-memory
```

## 最小用法

一个把记忆存在 `Map` 里的 Agent。模型是按脚本回答的，所以运行它不需要 API 密钥；真实的模型会自己决定什么时候调用 `memory_write`。

```ts
import { createMemoryExtension } from "@yophon/tau-ext-memory";
import { Agent, defaultPlatform, ExtensionRegistry } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

const files = new Map<string, string>(); // your storage: files, a database, a server
const read = async (file: string) => files.get(file) ?? "";
const write = async (file: string, content: string) => void files.set(file, content);
const store = { read, write, list: async () => [] }; // list is only called when the scope has a project layer
const memory = createMemoryExtension({ store, getScope: () => ({ userFile: "USER.md" }) });
const extensions = await ExtensionRegistry.load([memory], { strict: true });
// A scripted model that saves one fact with the memory_write tool.
const call = { name: "memory_write", arguments: { target: "user", content: "Prefers short answers." } };
const transport = scriptedTransport([{ toolCalls: [call] }, "Saved."]);
const agent = new Agent({ platform: defaultPlatform(), model: { id: "scripted" }, transport, extensions });
for await (const _ of agent.prompt("Keep your answers short from now on."));
console.log(files.get("USER.md"));
```

它打印 `- Prefers short answers.`，也就是这次调用之后 `USER.md` 的内容。系统提示词在一次会话的第一次请求时给记忆拍一份快照，一直用到下一次会话开始，所以现在存下的内容要到下一次会话才出现在提示词里；`memory_read` 返回的是当前的内容。三个工具都自报为低风险，所以 `@yophon/tau-permissions` 的默认策略会直接放行，不询问用户。

## 导出一览

| 导出 | 说明 |
| --- | --- |
| `createMemoryExtension()` | 扩展本身：三个工具、系统提示词里的记忆一节，以及宿主支持命令时的两个命令 |
| `MemoryExtensionOptions` | `store` 和 `getScope()`。后者每次用到时都会读取，返回 `undefined` 表示这里没有记忆 |
| `MemoryStore` | 宿主要实现的存储：`read(file)`（文件不存在时返回 `""`）、`write(file, content)`、`list(dir)` |
| `MemoryScope` | 这次对话用哪些文件：`userFile`，以及可选的 `project: { file, topicsDir }` |
| `fileSystemMemoryStore()` | 基于 `FileSystem` 的 `MemoryStore`，例如配合 `@yophon/tau-host-node` 的 `NodeFileSystem` |
| `MEMORY_LOAD_LIMITS` | 系统提示词从一个记忆文件里读取多少：200 行、25 KB |
| `memoryPromptSection()` | 根据各层的内容生成系统提示词里的记忆一节 |

## 文档

- [CLI 的记忆](../../docs/zh/cli/memory.md)：文件在哪、什么时候生效、工具和命令
- [内置扩展包一览](../../docs/zh/extensions/built-in.md)
- [审批](../../docs/zh/embed/approvals.md)：工具自报的风险怎样被使用
- [全部的包](../../docs/zh/reference/packages.md)
