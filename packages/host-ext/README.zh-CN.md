# @yophon/tau-host-ext

带界面的 tau 宿主和它加载的扩展之间的约定：对话框（`ctx.ui`）、斜杠命令，以及扩展添加快捷键、渲染器、状态栏项的接入点。

[English](README.md) · 简体中文

## 什么时候用它

和其他 `tau-host-*` 包不同，这个包不适配任何运行环境。内核不知道什么是界面：它的扩展接口有工具、事件处理器和会话写入，但没有对话框，也没有命令。这两样由这个包补上，有两类人需要它：

- **你在写一个带界面的宿主**（终端、网页、应用）。创建一个 `UiHost`，把它的 `points` 交给 `ExtensionRegistry.load()`，再用 `hostUiContext()` 把你的对话框交给 Agent。之后每个扩展的 `api` 上都有 `registerCommand()` 和 `UiHostApi` 的其他成员，处理器能看到 `ctx.ui`；你从 `uiHost.commands`、`uiHost.widgets` 等处读回扩展注册的内容，用 `uiHost.runCommand()` 运行命令。
- **你在写一个要询问用户或者提供斜杠命令的扩展**。从这里引入类型。在没有装这个包的宿主里，`ctx.ui` 是 undefined，`api.registerCommand` 也不存在，所以想在任何宿主里都能加载的扩展要把这两样当作可选的。

有几个内置扩展就是这样注册斜杠命令的；在没有装这个包的宿主里，它们照常工作，只是没有命令。tau 的 CLI 就是这样一个宿主，它的终端界面用的是这个包。

## 适用环境

纯 ECMAScript；内核能跑的地方它都能跑。它自己不画任何东西：对话框和渲染都是你的宿主的代码。

运行时依赖：`@yophon/tau-kernel`。

## 安装

这个包还没有发布到 npm。请从仓库的克隆安装：

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/host-ext
```

克隆出来的包导出的是 TypeScript 源码。Node 22.19 及以上版本可以直接运行；其他目标环境要用能处理 TypeScript 的工具打包。你的代码引入的其他 tau 包也要从同一个克隆安装，例如 `./tau/packages/kernel`。等这个包发布之后：

```bash
npm install @yophon/tau-host-ext
```

## 最小用法

两边写在一个文件里：一个对话框总是同意的宿主，和一个通过 `ctx.ui` 询问用户的斜杠命令扩展。随后宿主运行这个命令，相当于用户输入了 `/hello world`。整个过程不请求模型。

```ts
import { createUiHost, hostUiContext, type UiCapability, type UiHostApi } from "@yophon/tau-host-ext";
import { Agent, type Extension, type ExtensionContext, ExtensionRegistry } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

// The host's side: its dialogs. A real host opens a window or asks in the terminal; this one always agrees.
const none = async () => undefined;
const ui: UiCapability = { confirm: async () => true, input: none, select: none, notify: console.log };
// An extension's side: a slash command whose handler asks through ctx.ui.
const handler = async (name: string, ctx: ExtensionContext) =>
	(await ctx.ui?.confirm(`Greet ${name}?`)) ? `hello, ${name}` : "cancelled";
const hello: Extension<UiHostApi> = (api) => api.registerCommand("hello", { description: "Greet someone", handler });

const host = createUiHost();
const extensions = await ExtensionRegistry.load<UiHostApi>([hello], { host: host.points, strict: true });
const transport = scriptedTransport([]);
const agent = new Agent({ model: { id: "scripted" }, transport, extensions, hostContext: hostUiContext(ui, host) });
console.log(await host.runCommand("hello", "world", agent.extensionContext())); // the user typed "/hello world"
```

它打印 `{ kind: 'output', text: 'hello, world' }`：这是命令的结果，由宿主显示给用户。其他几种结果是 `prompt`（把这段内容发给模型）、`blocked`、`done` 和 `unknown`。

## 导出一览

| 入口 | 导出 | 说明 |
| --- | --- | --- |
| `.` | `createUiHost()`、`UiHost` | 一个宿主的扩展接入点，以及扩展在上面注册的内容。每个扩展注册表配一个 |
| `.` | `hostUiContext()` | `Agent` 的 `hostContext` 选项，让这个 Agent 的扩展拿到 `ctx.ui` |
| `.` | `uiHostOf()` | 取一个注册表加载时所用的 `UiHost`，没有则为空 |
| `.` | `UiHostApi` | 每个扩展的 `api` 上多出来的成员：`registerCommand()`、`registerShortcut()`、各种渲染器、小组件、顶栏和底栏项、诊断项、命令行开关 |
| `.` | `UiCapability`、`HostUi` | `ctx.ui` 背后的对话框：`confirm`、`input`、`select`、`notify`，以及可选的 `editor`、`selectMany`、`form` |
| `.` | `UiForm`、`askFormStepByStep()` | 带类型字段的表单，以及在没有表单对话框的宿主里逐个字段询问 |
| `.` | `UI_HOST_EVENTS` | 这个包定义的事件：`user_bash`、`ui_prompt_start`、`ui_prompt_end`、`project_trust`、`command_prompt`、`thinking_level_select` |
| `./ui` | `UiCapability`、`UiDialogOptions` | 只有对话框的类型。引入这个入口还会给 `ExtensionContext` 加上 `ui` 成员，适合只读 `ctx.ui` 的扩展 |
| `./commands` | `CommandHostApi`、`RegisteredCommand`、`CommandOutcome` | 只有命令的类型，适合只注册命令的扩展 |

## 文档

- [注册工具和命令](../../docs/zh/extensions/tools-and-commands.md)：从扩展一侧看命令，以及怎样在没有命令的宿主里也能加载
- [内置扩展包一览](../../docs/zh/extensions/built-in.md)
- [第一个扩展](../../docs/zh/extensions/first-extension.md)
- [事件](../../docs/zh/reference/events.md)
- [全部的包](../../docs/zh/reference/packages.md)
