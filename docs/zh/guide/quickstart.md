# 快速开始

这一页带你在十分钟内把 tau 跑起来：克隆仓库，不用任何密钥运行一个带工具调用的例子，看懂它的每一部分，再把假模型换成你自己的模型。最后说明怎样在你自己的项目里使用这些包。

## 准备

- Node.js 22.19 或更高版本。tau 的包直接以 TypeScript 源码运行，不需要先构建。
- git。

```bash
git clone https://github.com/yophon/tau.git
cd tau
npm ci --ignore-scripts
```

## 运行第一个例子

```bash
node examples/embed/bare-agent.ts
```

它会打印三行：

```text
[tool] add({"a":2,"b":40})
[tool result] 42
2 + 40 = 42.
```

这个例子不发任何网络请求。它用的模型是 `scriptedTransport`，一个按事先写好的剧本回复的假模型，所以不需要密钥，每次输出都一样。

如果 Node.js 打印了一行 `ExperimentalWarning`（部分版本仍把直接运行 TypeScript 标为实验特性），可以加上 `--disable-warning=ExperimentalWarning` 去掉它。

`examples/` 下凡是带有预期输出文件的示例（`embed`、`loop`、`extension` 三个目录里的入口），可以用一条命令逐个运行并核对输出：

```bash
npm run smoke:examples                      # every example that has an expected output
npm run smoke:examples -- embed/bare-agent  # one of them
```

这条命令在运行每个示例之前会清掉名字以 `TAU_` 开头的环境变量，保证示例走假模型。浏览器示例和 `*.test.ts` 测试文件不在其中。

## 看懂这个例子

下面是 `examples/embed/bare-agent.ts` 的全部内容：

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

从上到下有五个部分。

1. **导入。** `Agent` 和工具相关的函数来自内核包 `@yophon/tau-kernel`。假模型来自 `@yophon/tau-kernel/testing`，这是内核专门给测试用的入口。
2. **一个工具。** 工具是一个普通对象。`name` 和 `description` 是给模型看的，`parameters` 是一个 JSON Schema 对象，描述模型应该传什么参数。`execute` 收到模型给的参数，返回结果；`textResult()` 把一段文字包装成工具结果。工具的完整写法见[自定义工具](../embed/tools.md)。
3. **模型通道。** `transport` 是内核和模型之间唯一的通道：一个函数，接收一次请求，流式返回回复。这里的剧本有两条回复：第一次请求时模型要求调用 `add`，第二次请求（这时对话里已经有了工具结果）时模型用文字回答。
4. **Agent。** 构造时给四样东西：`platform` 是内核需要的运行环境（网络、解码、随机数），在 Node.js 和浏览器里用 `defaultPlatform()`；`model` 说明请求哪个模型，至少要有 `id`；`transport` 是上面的通道；`tools` 是模型可以调用的工具。
5. **提问并读事件。** `agent.prompt()` 返回一个异步迭代器，运行由读取事件来推动：用 `for await` 逐条读事件，`text_delta` 是模型回答的一段文字，`tool_start` 在内核开始处理模型要求的一次工具调用时到达（这时模型的那条回复已经完整收到），`tool_result` 带着工具的结果。循环正常结束时，这次提问也就结束了。中途用 `break` 跳出循环会取消这次运行。全部事件见[事件总表](../reference/events.md)，取消和不依赖读取的运行方式见[运行控制](../embed/control.md)。

这个 Agent 只用了内核，没有装任何扩展。这意味着它没有审批：模型要求的工具调用只要工具存在、参数合法，就会不经询问地执行。它也没有重试和上下文压缩。对话保存在 Agent 对象内部的会话日志里，进程退出就没有了。这几项分别见[审批](../embed/approvals.md)、[重试与压缩](../embed/reliability.md)和[会话存盘与续接](../embed/sessions.md)。

## 换成自己的模型

模型协议在 `@yophon/tau-providers` 包里。把假模型换成真实的模型要改两处：换掉 `transport`，并把 `model.id` 改成真实的模型名。`model.id` 是每次请求指定的模型，它优先于创建通道时写的那个模型名，所以两处要一致。

下面的片段取自 `examples/embed/guide-own-model.ts`，它连接一个 OpenAI 兼容的服务。用到的导入是：

```ts
import { Agent, type AssistantMessage, type ChatTransport, defaultPlatform, type Platform } from "@yophon/tau-kernel";
import { createOpenAICompatTransport } from "@yophon/tau-providers";
```

这个函数从环境变量读出服务地址、模型名和密钥，返回模型名和通道（`ModelChoice` 是示例里定义的 `{ model: string; transport: ChatTransport }`）：

<!-- snippet: examples/embed/guide-own-model.ts#own-model -->
```ts
/** Your own endpoint, read from the environment. */
function ownModel(platform: Platform): ModelChoice {
	const { TAU_BASE_URL: baseUrl, TAU_MODEL: model, TAU_API_KEY: apiKey } = process.env;
	if (!baseUrl || !model) throw new Error("--live needs TAU_BASE_URL and TAU_MODEL");
	// The transport is the model channel: it owns the endpoint, the key and the wire protocol. The
	// kernel never sees them. The providers package has one factory per protocol.
	return { model, transport: createOpenAICompatTransport({ baseUrl, apiKey, model }, platform) };
}
```

服务地址、密钥和协议细节都属于模型通道，内核看不到它们。其他协议用同一个包里的 `createAnthropicTransport`、`createOpenAIResponsesTransport`、`createGoogleTransport`，Agent 一侧的代码不变。

换成真实的模型之后，请求可能失败。读取回复的过程中发生的失败（网络中断、服务返回错误）不会从 `agent.prompt()` 抛出异常，而是让这次运行以一条出错的回复结束。判断一次提问成没成的写法是：在循环里记下最后一个 `assistant_message` 事件带的消息，等循环结束后再看它的 `stopReason`。下面的片段里，`scriptedModel()` 是示例里返回假模型的函数：

<!-- snippet: examples/embed/guide-own-model.ts#ask -->
```ts
const platform = defaultPlatform();
const { model, transport } = process.argv.includes("--live") ? ownModel(platform) : scriptedModel();
// `model.id` is the model name each request asks for; the transport sends it to the endpoint.
const agent = new Agent({ platform, model: { id: model }, transport });

let lastReply: AssistantMessage | undefined;
for await (const event of agent.prompt("What does git diff --stat show?")) {
	if (event.type === "text_delta") process.stdout.write(event.delta);
	// Each complete reply of the model arrives as an assistant_message. Remember the latest.
	if (event.type === "assistant_message") lastReply = event.message;
}
console.log();
// A failed request does not throw: it ends the run with a reply whose stopReason is "error".
// Decide after the loop, not inside it: a reply seen in the loop may not be the last one.
if (lastReply?.stopReason === "error") throw new Error(lastReply.errorMessage ?? "Model request failed");
```

`stopReason` 是 `"error"` 表示失败，`errorMessage` 是原因。不要在循环里一见到 `stopReason` 为 `"error"` 的 `assistant_message` 就抛出或跳出循环：装了重试扩展之后，失败的那次尝试会先以这种事件到达，随后被重新运行，提前跳出会让重试一次都不发生。各种结束方式怎样区分见[出错时](../embed/errors.md)，重试的细节见[重试与压缩](../embed/reliability.md#宿主怎么判断最终结果)。

不加参数运行这个文件时，它仍然使用假模型。要向你自己的服务发请求，设置三个环境变量并加上 `--live`：

```bash
TAU_BASE_URL=https://api.example.com/v1 TAU_MODEL=your-model TAU_API_KEY=your-key \
  node examples/embed/guide-own-model.ts --live
```

上面是 Bash 的写法（Windows 上的 Git Bash 也适用）。在 PowerShell 里先设置变量再运行：

```powershell
$env:TAU_BASE_URL = "https://api.example.com/v1"
$env:TAU_MODEL = "your-model"
$env:TAU_API_KEY = "your-key"
node examples/embed/guide-own-model.ts --live
```

`TAU_BASE_URL` 写到版本号一级（例如以 `/v1` 结尾）。服务不需要密钥时可以不设 `TAU_API_KEY`。`examples/embed`、`examples/loop`、`examples/extension` 下能连接真实服务的示例都要求显式写 `--live`，这样即使终端里碰巧设置了这些变量，运行示例也不会产生费用。浏览器示例是例外：它在页面上填写服务地址和密钥后直接请求。

## 在自己的项目里使用

npm 上的 `@yophon/tau-*` 包现在还不能用来跟着本文档做：27 个包里只发布过 10 个，而且是较早的代码；`@yophon/tau-providers` 等 17 个包从未发布（清单见 [tau 是什么](what-is-tau.md#现状)）。在新版本发布之前，从你克隆的仓库按本地路径安装。

下面把你的项目建在克隆出来的 `tau` 目录旁边。前面的命令执行完之后，当前目录在 `tau` 里面，所以先回到上一级。`tau` 里要已经运行过 `npm ci --ignore-scripts`：

```bash
cd ..
mkdir my-agent && cd my-agent
npm init -y
npm pkg set type=module
npm install ../tau/packages/kernel ../tau/packages/providers
cp ../tau/examples/embed/bare-agent.ts .
node bare-agent.ts
```

最后两条命令把第一个例子复制过来运行，输出和前面相同。

需要注意三点：

- **`"type": "module"` 建议写上。** 上面第三条命令就是在设置它。tau 的包都是 ES 模块，示例里用了 `import` 和顶层 `await`。在 Node.js 24 上，不写这个字段文件也能运行：Node 发现文件里有模块语法，会按 ES 模块重新解析一遍，并打印一条 `MODULE_TYPELESS_PACKAGE_JSON` 警告。但下面的类型检查过不去：`tsc` 在 `module` 为 `"NodeNext"` 时按 `package.json` 判断文件类型，没有这个字段就把文件当作 CommonJS，对顶层 `await` 报 TS1309。Node.js 22.19 上不写时能否运行没有验证过。
- **按本地路径安装得到的是一个链接。** `node_modules/@yophon/tau-kernel` 指向克隆出来的仓库目录，包之间的依赖从那个仓库自己的 `node_modules` 解析。所以仓库里必须已经安装过依赖，并且不能删掉或挪走。用到别的包（例如 `@yophon/tau-permissions`、`@yophon/tau-sessions`）时用同样的方式安装，每种用法需要哪些包见[包索引](../reference/packages.md)。
- **Node.js 直接运行 `.ts` 文件时不做类型检查。** 它只是去掉类型标注后执行。要检查类型，需要自己安装 TypeScript 并运行 `tsc`。

类型检查的配置。安装 `typescript` 和 `@types/node`：

```bash
npm install -D typescript @types/node
```

`tsconfig.json`：

```json
{
	"compilerOptions": {
		"target": "ES2023",
		"module": "NodeNext",
		"strict": true,
		"noEmit": true,
		"allowImportingTsExtensions": true,
		"skipLibCheck": true,
		"types": ["node"]
	},
	"include": ["*.ts"]
}
```

然后运行 `npx tsc`，没有输出就是通过（目录里要已经有 `.ts` 文件，否则 `tsc` 会报找不到输入）。其中有两项是这些包要求的：它们目前导出的是 TypeScript 源码，`tsc` 会连同它们一起检查，而这些源码要求 `strict` 为 `true`，并且在导入路径里写了 `.ts` 扩展名，所以需要 `allowImportingTsExtensions`。TypeScript 只在不输出 JavaScript 时才接受后一个选项，这里用 `noEmit` 满足它，表示只做检查。

另一种做法是直接在克隆的仓库里写代码，例如放在 `examples/` 下。仓库是 npm 工作区，其中的文件可以按包名导入全部的包，不需要安装步骤。

## 下一步

| 想做的事 | 去哪里 |
|---|---|
| 看一个完整的嵌入例子：自定义工具、审批、会话存盘、重试、取消 | 运行 `node examples/embed/main.ts`，对照[嵌入](../embed/index.md)各页 |
| 在三种接入方式里选一种 | [三种入口怎么选](entry-points.md) |
| 不用密钥测试自己的宿主 | [不用密钥测试你的宿主](../embed/testing.md) |
| 写一个扩展 | [第一个扩展](../extensions/first-extension.md) |
| 直接使用自带的终端程序 | `npm run tau -- --help`，见[安装与首次运行](../cli/install.md) |
| 在浏览器里试 | `npm run demo:browser`，见[浏览器](../platforms/browser.md) |
| 确认你的运行环境受不受支持 | [平台支持](../platforms/support.md) |

## 相关

- [tau 是什么](what-is-tau.md)
- [三种入口怎么选](entry-points.md)
- [自定义工具](../embed/tools.md)
- [包索引](../reference/packages.md)
