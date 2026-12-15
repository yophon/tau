# @yophon/tau-sessions

tau 的会话仓库：把每段对话存成一个 JSONL 文件，并在一个目录里列出、新建、打开、删除、分叉会话。

[English](README.md) · 简体中文

## 什么时候用它

对话需要在程序重启后继续时用它。[`@yophon/tau-kernel`](../kernel/README.zh-CN.md) 规定了一个会话怎么记录（`SessionStore`、`SessionRecorder`、`restoreSession()`），并自带一个只存在内存里的存储。这个包补上宿主还需要的那一部分：一个知道有哪些会话、并把每个会话存进文件的仓库。不用它的话，进程一退出对话就没有了，除非你在自己的存储上实现 `SessionStore`。

会话树里的跳转也在这个包里：回到之前的某条消息从那里继续，并可以给离开的那条分支写一段摘要。

## 适用环境

纯 ECMAScript。`JsonlSessionRepo` 通过内核定义的能力接口 `FileSystem` 读写文件，所以需要一个它的实现：Node 上用 [`@yophon/tau-host-node`](../host-node/README.zh-CN.md) 的 `NodeFileSystem`，浏览器里用 [`@yophon/tau-host-browser`](../host-browser/README.zh-CN.md) 基于 OPFS 的文件系统，或者自己写。`InMemorySessionRepo` 不需要文件系统。

运行时依赖：`@yophon/tau-kernel`。

## 安装

这个包还没有发布到 npm。请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/sessions
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等这个包发布之后：

```bash
npm install @yophon/tau-sessions
```

## 最小用法

打开 `./sessions` 里最近的一个会话，没有就新建一个，然后在里面提一个问题。模型是按脚本回答的，不需要 API 密钥。例子里的文件系统来自 `@yophon/tau-host-node`。

```ts
import { NodeFileSystem } from "@yophon/tau-host-node";
import { Agent, defaultPlatform, restoreSession, SessionRecorder } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import { JsonlSessionRepo } from "@yophon/tau-sessions";

const platform = defaultPlatform();
// One JSONL file per session in ./sessions. The last argument is recorded as the session's working directory.
const repo = new JsonlSessionRepo(new NodeFileSystem(), platform, "sessions", process.cwd());
const [latest] = await repo.list(); // most recently active first
const store = latest ? await repo.open(latest) : await repo.create();
const session = await SessionRecorder.open(store);
const { messages: initialMessages } = await restoreSession(store);
const transport = scriptedTransport(["Noted."]);
const agent = new Agent({ platform, model: { id: "scripted" }, transport, session, initialMessages });
for await (const _event of agent.prompt("The launch is on Friday.")) continue;
console.log(latest ? "resumed" : "created", agent.messages.filter((message) => message.role === "user").length);
```

第一次运行打印 `created 1`。第二次运行会找到那个文件，接着同一段对话继续，打印 `resumed 2`。传了 `session` 之后，每条消息在产生时就追加进文件，每次模型请求都从这份日志构造；`initialMessages` 只是在第一次运行载入日志之前，用来填充 `agent.messages`。

## 导出一览

| 导出 | 说明 |
| --- | --- |
| `JsonlSessionRepo` | 建在一个 JSONL 文件目录上的仓库：`create()`、`open()`、`list()`、`delete()`、`fork()`、`importFile()`。构造参数是 `(fs, platform, sessionsDir, cwd)` |
| `InMemorySessionRepo` | 同样的接口，数据放在内存里，供测试和没有文件系统的宿主使用 |
| `SessionRepo` | 上面两个类实现的接口；要把仓库建在自己的存储上时实现它 |
| `sessionDirSlug()` | 由工作目录算出一个目录名，供按项目分目录存放会话的宿主使用 |
| `getEntriesToFork()` | 分叉时要复制的条目：整个会话，或者到某一条为止的路径 |
| `createTreeNavigation()` | 给一个扩展注册表提供会话树里的跳转：`navigate(agent, entryId)` 移动到另一条记录，并可以给离开的分支写摘要 |
| `treeNavigationOf()` | 取出一个注册表已经装上的跳转功能，没有装时得到 `undefined` |
| `editTarget()` | 选中一条记录后对话落到哪里的默认规则：选中用户消息时回到它之前并取出原文重新编辑，选中其他记录时以它为新的末尾 |

## 文档

- [会话：存盘、续接和分支](../../docs/zh/embed/sessions.md)
- [Node](../../docs/zh/platforms/node.md) 和[浏览器](../../docs/zh/platforms/browser.md)里的文件系统
- [标准组合](../../docs/zh/embed/standard-assembly.md)：它会替你装好会话树跳转
- [全部的包](../../docs/zh/reference/packages.md)
