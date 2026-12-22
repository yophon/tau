# tau 是什么

tau 是一个用来嵌入的 Agent 内核。Agent 指这样一段程序：它把对话发给大语言模型，执行模型要求的工具调用，把结果再发回去，直到模型给出最终回答。tau 把这个循环做成一个没有运行时依赖的 TypeScript 库，你把它放进自己的程序，由你决定用哪个模型、给它哪些工具、它能碰哪些资源。这一页说明内核负责什么、不负责什么，帮你判断它是否适合你。

下面是一个完整的程序：一个自定义工具，一个 Agent，一次提问。模型是按剧本回复的假模型，所以不需要密钥。

<!-- snippet: examples/embed/bare-agent.ts#bare-agent -->
```ts
import { Agent, defaultPlatform, type Tool, textResult, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

const add: Tool = {
	name: "add",
	description: "Add two numbers.",
	parameters: {
		type: "object",
		properties: { a: { type: "number" }, b: { type: "number" } },
		required: ["a", "b"],
	},
	execute: async (args) => textResult(String(Number(args.a) + Number(args.b))),
};

// A scripted model: its first reply calls the tool, its second answers with the result in hand.
const transport = scriptedTransport([{ toolCalls: [{ name: "add", arguments: { a: 2, b: 40 } }] }, "2 + 40 = 42."]);
const agent = new Agent({ platform: defaultPlatform(), model: { id: "scripted" }, transport, tools: [add] });

for await (const event of agent.prompt("What is 2 + 40?")) {
	if (event.type === "tool_start")
		console.log(`[tool] ${event.toolCall.name}(${JSON.stringify(event.toolCall.arguments)})`);
	if (event.type === "tool_result") console.log(`[tool result] ${toolResultText(event.result)}`);
	if (event.type === "text_delta") process.stdout.write(event.delta);
}
console.log();
```

运行它会打印：

```text
[tool] add({"a":2,"b":40})
[tool result] 42
2 + 40 = 42.
```

[快速开始](quickstart.md)逐行解释这段代码，并说明怎样换成真实的模型。

## 内核负责什么

内核是 `@yophon/tau-kernel` 这一个包。它只用 ECMAScript 语言本身的功能，所以同一份代码可以在 Node.js、浏览器、React Native、微信小程序和裸 QuickJS 引擎里运行。它做四件事：

| 职责 | 内容 |
|---|---|
| 一次提问的循环 | 把当前对话发给模型，流式接收回复；回复里有工具调用就执行，把结果加进对话再请求；直到模型不再调用工具。所以一次提问通常包含好几次模型请求：每执行完一批工具调用就再请求一次。一次请求连同它引出的那批工具调用，在本文档里叫“一轮” |
| 工具调度 | 模型一次回复里的多个调用，先按顺序逐个检查（校验参数、让扩展决定是否放行），再并行执行，最后按模型提出的顺序记录结果。取消和超时也在这里处理 |
| 事件 | 两套。宿主（创建并驱动 Agent 的那段程序）从 `agent.prompt()` 逐条读到文字增量、工具开始与结束、运行结束等事件，用来刷新界面。扩展可以订阅运行过程中的事件，改写输入、拦下工具调用、在一轮结束后要求重来 |
| 会话日志 | 对话的每条消息都追加进一份日志，发给模型的内容每次都从日志重建。日志是一棵树：回到之前的节点继续会产生新分支，原分支保留 |

![tau 的四个特点：循环 8 KB 起步且没有依赖；有 JavaScript 的地方就能跑；模型、工具、审批、存储和循环都能换成自己的；对话能回到之前的一句重新分叉](../../images/tau.zh-CN.svg)

## 内核不负责什么

下面这些都在内核之外，各是一个独立的包。用到哪个装哪个，不装就没有这项行为。

| 内核不做的事 | 由谁来做 |
|---|---|
| 和模型服务通信的协议 | `@yophon/tau-providers`：OpenAI 兼容的 Chat Completions、OpenAI Responses、Anthropic Messages、Gemini 四种。也可以自己写一个模型通道 |
| 具体的工具 | 你自己写的工具，或 `@yophon/tau-tools` 里现成的读写文件、搜索、执行命令 |
| 审批和权限 | `@yophon/tau-permissions`。不装它时没有“先问用户”这一步：工具存在、参数合法的调用都会不经询问地执行 |
| 上下文压缩 | `@yophon/tau-ext-compaction`。不装它时，对话超出模型的上下文窗口后请求会失败 |
| 失败重试 | `@yophon/tau-ext-retry`。不装它时，一次请求失败，这次提问就以失败结束 |
| 把会话存成文件 | `@yophon/tau-sessions`。不装它时，会话日志只在内存里 |
| 子代理、MCP、长期记忆、语言服务器 | 各自的扩展包，见[内置扩展包一览](../extensions/built-in.md) |

把这些放在内核之外有两个原因。一是体积和环境：只想跑一次问答的网页不必带上审批和压缩的代码，小程序这类不能动态加载代码的环境也只引入自己用到的部分。二是这些行为各有取舍，没有适合所有宿主的默认值，例如什么样的调用算危险、失败后等多久再试。

内核也不内置任何模型、密钥和模型列表。用哪个服务、密钥从哪里来，都由宿主决定。

## 宿主要提供什么

除了语言自带的内置对象，内核需要的一切都通过四个接口进入：

| 接口 | 内核通过它得到什么 | 现成的实现 |
|---|---|---|
| 平台（`Platform`） | 网络请求、UTF-8 解码、随机字节，以及可选的定时等待 | Node.js 和浏览器用内核自带的 `defaultPlatform()`；React Native 用 `@yophon/tau-host-rn`，微信小程序用 `@yophon/tau-host-weapp` |
| 模型通道（`ChatTransport`） | 一个函数：接收一次请求，流式返回文字、推理内容和工具调用 | `@yophon/tau-providers` 的四种协议 |
| 能力（capabilities） | 文件系统、Shell、图片处理。每一项都可以不给，不给就没有依赖它的工具 | Node.js 用 `@yophon/tau-host-node`，浏览器存储用 `@yophon/tau-host-browser` |
| 会话存储（`SessionStore`） | 一个能追加日志条目的地方 | 默认在内存里；`@yophon/tau-sessions` 存成 JSONL 文件（一种文本文件，每行是一条 JSON 记录，新记录追加在末尾） |

这四样东西的去向不同。平台由内核和模型通道使用，发网络请求、解码响应都经过它。模型通道由内核在每次请求模型时调用。能力不经过内核：宿主把文件系统、Shell 交给需要它们的工具（例如交给 `@yophon/tau-tools` 的工具工厂），内核只是运行这些工具。会话存储由内核的会话日志写入。

构造 `Agent` 时必须给的只有两项：模型通道 `transport`，以及说明请求哪个模型的 `model`。平台不给时用 `defaultPlatform()`，能力和会话存储都可以不给。上面的例子就是这样，模型通道是按剧本回复的假模型。

## 它适合谁

- **要把 Agent 嵌进自己程序的人。** 桌面应用、网页、服务端、移动应用或小程序里需要一个能调用工具的对话循环，并且你想自己掌握模型、工具、权限和存储。三种接入方式见[三种入口怎么选](entry-points.md)。
- **想要一个可以改的编码 CLI 的人。** 仓库自带一个用这个内核做成的终端编程 Agent（`@yophon/tau-cli`），功能通过扩展组合起来，可以按自己的需要增删。见 [tau CLI](../cli/index.md)。

## 它不适合谁

- 想要一个开箱即用的托管服务。tau 是库和命令行程序，不提供模型，也不代管密钥，你需要自备模型服务。
- 现在就需要稳定接口的生产项目。tau 还是开发版，接口仍在调整，见下一节。
- 不用 JavaScript 或 TypeScript 的项目。内核只有这一种语言的实现。
- 只想调用一次模型、不需要工具循环的场景。直接用模型服务的 SDK 更简单。

## 现状

- **开发版。** 仓库里的版本号是 `0.2.0`，接口还会变，升级时要读[更新日志](../../../CHANGELOG.md)。
- **npm 上的版本落后于仓库。** 仓库里的 27 个包只有 10 个发布过（`tau-kernel`、`tau-cli`、`tau-ext-mcp`、`tau-ext-mcp-http`、`tau-ext-resources`、`tau-ext-subagents`、`tau-host-browser`、`tau-host-node`、`tau-host-rn`、`tau-host-weapp`，都是 `0.2.0`），而且是较早的代码，没有本文档描述的若干入口。其余 17 个从未发布，其中包括 `tau-providers`、`tau-permissions`、`tau-sessions`、`tau-tools`、`tau-assembly`、`tau-ext-retry` 和 `tau-ext-compaction`。要使用文档里的接口，请克隆仓库后从源码使用，做法见[快速开始](quickstart.md#在自己的项目里使用)。
- **各运行环境验证到的程度不同。** Node.js 在持续集成里跑完整的测试；浏览器和 QuickJS 跑固定场景的冒烟脚本；React Native 和微信小程序只验证了适配器和打包产物，**没有在真机上验证过**。完整的表格见[平台支持](../platforms/support.md)。
- **模型服务要自备。** tau 不提供模型，也没有账号登录；密钥（服务需要的话）由你交给模型通道。它也没有内置的模型价格表和上下文窗口数据，这些数值需要宿主告诉内核。

## 相关

- [快速开始](quickstart.md)
- [三种入口怎么选](entry-points.md)
- [平台支持](../platforms/support.md)
- [包索引](../reference/packages.md)
- [嵌入](../embed/index.md)
