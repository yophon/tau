# tau

[English](README.md) · **简体中文**　|　[快速开始](docs/zh/guide/quickstart.md) · [文档](docs/zh/guide/index.md) · [示例](examples/) · [网站](https://yophon.github.io/tau/zh/) · [在浏览器里试](https://yophon.github.io/tau/zh/playground)

![tau 的四个特点：循环 8 KB 起步且没有依赖；有 JavaScript 的地方就能跑；模型、工具、审批、存储和循环都能换成自己的；对话能回到之前的一句重新分叉](docs/images/tau.zh-CN.svg)

tau 是一个 Agent 内核，用来嵌进你自己的程序。你给它一个模型和几个函数，它让模型一步步调用这些函数，直到把用户交代的事办完。

用哪个模型、有哪些工具、什么操作要先问人、对话存在哪，都由你的程序决定，连循环本身也可以换成你写的。对话按[树](docs/zh/embed/sessions.md)保存，可以回到任何一句重新问，原来的那支还留着。

## 跑一个试试

不需要密钥，这里的模型是照剧本回答的。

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

```bash
git clone https://github.com/yophon/tau.git
cd tau
npm ci --ignore-scripts
node examples/embed/bare-agent.ts
```

```text
[tool] add({"a":2,"b":40})
[tool result] 42
2 + 40 = 42.
```

接上真实的模型、加审批、把会话存下来，见[快速开始](docs/zh/guide/quickstart.md)。

## 架构

![tau 的架构：你的程序调用 prompt() 并读回事件；扩展挂在内核的钩子上；内核循环整理会话日志、请求模型、执行工具并把结果写回；下面是 SessionStore、ChatTransport、Tool、Platform 四个接口和现成的实现](docs/images/architecture.zh-CN.svg)

内核不碰网络、文件和模型协议，全从下面四个接口进来，所以换运行环境、换模型服务都不用改内核。审批、压缩这些行为写成扩展，挂在内核的钩子上，和你自己写的扩展用的是同一套接口。

每一层的细节见[架构文档](docs/zh/internals/architecture.md)。

## 没装就没有

内核只管循环、工具调用和对话记录，其余行为各是一个包，用到再装。有几样不装会有后果，先知道为好：

| 想要 | 装 | 不装会怎样 |
| --- | --- | --- |
| 危险操作先问人 | [`tau-permissions`](packages/permissions/) | 模型要求的调用直接执行，不问任何人 |
| 请求失败后重试、换备用模型 | [`tau-ext-retry`](packages/ext-retry/) | 失败一次，这次提问就结束 |
| 对话太长时自动总结 | [`tau-ext-compaction`](packages/ext-compaction/) | 超出模型的上下文窗口后，请求会失败 |
| 要一个符合格式的 JSON，不要文字 | [`tau-ext-output`](packages/ext-output/) | 自己解析模型的文字，格式不对也没人让它重答 |
| 重启后接着聊 | [`tau-sessions`](packages/sessions/) | 对话只在内存里 |

[`tau-assembly`](packages/assembly/) 一次装好审批、重试和压缩，子代理要用时再打开。连接模型用 [`tau-providers`](packages/providers/)，支持 OpenAI 兼容接口、OpenAI Responses、Anthropic 和 Gemini。MCP、长期记忆、语言服务器等见[包索引](docs/zh/reference/packages.md)。

## 从哪个入口开始

| 你的情况 | 用 | 打包后（gzip） |
| --- | --- | --- |
| 拿不准 | `Agent`，带会话和工具调度；装扩展时约 34 KB | 约 25 KB |
| 消息自己存，只要一个循环 | [`runLoop()`](docs/zh/embed/loop.md) | 约 8 KB，带工具约 12 KB |
| 要换掉内核自己的部件 | [`AgentCore`](docs/zh/embed/compose.md) | 看你选了哪些 |

## 现在能不能用

还在开发，接口会变。npm 上的 `@yophon/tau-*` 是 7 月的旧代码，和这里的文档对不上，请[从仓库使用](docs/zh/guide/quickstart.md)。

Node 22 和 24 每次推送都跑全部测试，Chrome 和新旧两代 QuickJS 跑一组固定场景。React Native 和微信小程序只测过适配器和打包产物，还没上过真机。细节见[平台支持](docs/zh/platforms/support.md)。

## 仓库里还有一个终端编程 Agent

`tau` 命令是用这个内核做的编程 Agent，能读写文件、运行命令，动手前会先问你，也支持 MCP、子代理和编辑器接入。克隆后运行 `npm run tau -- --help`，配置见 [CLI 文档](docs/zh/cli/index.md)。

## 接着读

- 嵌进自己的程序：[嵌入](docs/zh/embed/index.md)
- 改变 Agent 的行为：[写扩展](docs/zh/extensions/index.md)
- 查事件、错误码和协议支持：[参考](docs/zh/reference/index.md)
- 改 tau 本身：[内部](docs/zh/internals/index.md)、[路线图](docs/roadmap.md)、[设计决策](docs/decisions.md)、[更新日志](CHANGELOG.md)

[MIT 许可证](LICENSE)。架构和扩展接口借鉴了 [pi](https://github.com/earendil-works/pi)（MIT）。
