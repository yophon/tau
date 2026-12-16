# tau

[English](README.md) · **简体中文**　|　[快速开始](docs/zh/guide/quickstart.md) · [文档](docs/zh/guide/index.md) · [示例](examples/) · [网站](https://yophon.github.io/tau/zh/) · [实验台](https://yophon.github.io/tau/zh/playground)

**tau 是一个用来嵌入的 Agent 内核。** 纯 ECMAScript，零运行时依赖，同一套循环可以跑在 Node.js、浏览器、移动应用和没有任何内置接口的 QuickJS 引擎里。仓库里还有一个建在它上面的终端编程 Agent。

内核负责一次提问的循环、工具调度、事件和会话日志。用哪个模型、有哪些工具、能访问什么，由嵌入它的程序决定；审批、压缩、重试、子代理都是内核外的扩展，按需装上。

![tau 内核协调运行、事件、工具和会话，宿主接入模型、平台、工具和扩展](docs/images/kernel.zh-CN.svg)

## 一个完整的例子

一个自定义工具，一个 Agent，一次提问。模型是按剧本回复的假模型，所以不需要密钥。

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

换成自己的模型、加上审批和会话存盘，见[快速开始](docs/zh/guide/quickstart.md)。

## 文档

| 我想 | 从这里读起 |
| --- | --- |
| 弄清它是什么、适不适合我 | [tau 是什么](docs/zh/guide/what-is-tau.md)、[三种入口怎么选](docs/zh/guide/entry-points.md) |
| 把 Agent 嵌进自己的程序 | [嵌入](docs/zh/embed/index.md)：工具、审批、会话、重试、取消、测试 |
| 给 Agent 写扩展 | [写扩展](docs/zh/extensions/index.md)：事件、工具、后台任务、生命周期 |
| 在某个环境里运行 | [平台](docs/zh/platforms/index.md)：Node、浏览器、React Native、小程序、QuickJS |
| 用现成的终端编程 Agent | [CLI](docs/zh/cli/index.md)：安装、设置、权限、MCP、子代理 |
| 查事件、错误码、包、协议支持 | [参考](docs/zh/reference/index.md) |
| 改 tau 本身 | [内部](docs/zh/internals/index.md)：架构、开发流程 |

## 现状

- **这是开发版。** 文档描述的是仓库里的代码。npm 上的 `@yophon/tau-*` 是更早发布的版本，接口不同，而且只发布了一部分包；现在请从仓库使用，做法见[快速开始](docs/zh/guide/quickstart.md)。
- **各环境验证到哪一层不一样。** Node 22、24 在 CI 里跑全量测试；浏览器和两代 QuickJS 在 CI 里跑冒烟脚本；React Native 和微信小程序只验证到适配器和打包产物，没有真机验证。详见[平台支持](docs/zh/platforms/support.md)。
- **它实现了哪些通行协议**（MCP、编辑器接入、技能、指令文件等）以及各到什么程度，见[协议与规范支持一览](docs/zh/reference/protocols.md)。

## 顺序可以预期

假设模型在一次回复里先要读 package.json，再要读 README.md。内核逐个预检这两次调用，审批提示不会抢在一起弹出；随后两次读取并行执行；即使 README.md 先读完，结果也按模型给出的顺序写入会话。

![两次读取按顺序预检，并行执行，第二次读取先完成，结果仍按第一次、第二次的顺序写入](docs/images/tool-order.zh-CN.svg)

## 仓库里有什么

| 目录 | 内容 |
| --- | --- |
| [`packages/kernel`](packages/kernel/) | 内核 |
| [`packages/`](docs/zh/reference/packages.md) | 另外 26 个包：模型协议、工具、会话、权限、各种扩展、宿主适配器、CLI |
| [`examples/`](examples/) | 可以直接运行的示例，文档里的代码都取自这里 |
| [`docs/`](docs/zh/guide/index.md) | 文档，中文在 `docs/zh`，英文在 `docs/en` |

[更新日志](CHANGELOG.md) · [路线图](docs/roadmap.md) · [设计决策](docs/decisions.md) · [MIT 许可证](LICENSE)

tau 的架构与扩展接口借鉴了 [pi](https://github.com/earendil-works/pi)（MIT）。
