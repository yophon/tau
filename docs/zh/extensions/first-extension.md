# 第一个扩展

扩展用来给 Agent 加功能：注册模型可以调用的工具，订阅一次提问过程中触发的事件。这一页写一个最小的扩展，把它装进 Agent，运行并查看效果，最后给出你自己的项目需要的配置。

这一页用到三个词。**宿主**是创建并驱动 Agent 的那段程序，可以是 tau 自带的 CLI，也可以是你自己的应用。**注册表**（`ExtensionRegistry`）保存一组扩展登记的全部内容，Agent 运行时从它那里取工具和处理器。**处理器**是扩展为某个事件登记的函数。

## 一个扩展

扩展是一个函数，注册表加载它时调用一次，并传入 `api`。函数体里用 `api` 登记工具和处理器。这次调用在下文称为“初始化”，这个函数称为“初始化函数”。

<!-- snippet: examples/extension/word-count.ts#extension -->
```ts
import { type Extension, requireString, textResult } from "@yophon/tau-kernel";

/** An extension is a function. The registry calls it once and passes it `api`. */
const wordCount: Extension = (api) => {
	// A tool the model can call.
	api.registerTool({
		name: "count_words",
		description: "Count the words in a text.",
		// A JSON Schema object. The model's arguments are checked against it before execute runs.
		parameters: {
			type: "object",
			properties: { text: { type: "string", description: "The text to count" } },
			required: ["text"],
		},
		async execute(args) {
			const words = requireString(args, "text").trim().split(/\s+/);
			// The text is what the model reads as the tool's result.
			return textResult(`${words.length} words`);
		},
	});

	// An event handler. `input` fires when the user's text arrives, before it enters the
	// conversation. This one expands a shorthand, so "wc: some text" asks the model to use the tool.
	api.on("input", (event) => {
		if (!event.text.startsWith("wc:")) return undefined;
		return { action: "transform", text: `Count the words in this text: ${event.text.slice(3).trim()}` };
	});
};

export default wordCount;
```

这个扩展做了两件事：

- `api.registerTool` 注册工具 `count_words`。`parameters` 是一个 JSON Schema 对象，`execute` 收到模型给的参数，返回的文字就是模型看到的工具结果。工具的完整写法见[注册工具和命令](tools-and-commands.md)。
- `api.on("input", …)` 订阅 `input` 事件。用户的输入进入会话之前，处理器把以 `wc:` 开头的输入改写成一句完整的请求。每个事件什么时候触发、处理器能返回什么，见[事件一览](events.md)。

初始化期间登记的工具和处理器先暂存，等初始化函数返回（返回的是 Promise 时等它完成）之后一起生效。初始化函数抛错时，它登记的东西全部不生效。

## 装进 Agent 并运行

宿主用 `ExtensionRegistry.load` 加载扩展，再把得到的注册表通过 `extensions` 选项交给 Agent。下面是一个完整的宿主文件，包括全部导入：

<!-- snippet: examples/extension/first-host.ts#host -->
```ts
import { Agent, defaultPlatform, ExtensionRegistry, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import wordCount from "./word-count.ts";

// The model channel: what the agent sends its requests through. This one is a script, so no key is
// needed: it answers the first request with a tool call and the second with a text. A channel for a
// real model comes from @yophon/tau-providers.
const transport = scriptedTransport([
	{ toolCalls: [{ name: "count_words", arguments: { text: "the quick brown fox" } }] },
	"That text has 4 words.",
]);

// strict: a setup function that throws makes load() reject. Without it the failure is only recorded
// in registry.loadErrors and the other extensions still load.
const registry = await ExtensionRegistry.load([{ name: "word-count", factory: wordCount }], { strict: true });

// platform: the host's fetch, timers and randomness. model.id: the model name requests carry (a
// scripted channel ignores it). extensions: the registry the agent takes tools and handlers from.
const agent = new Agent({ platform: defaultPlatform(), model: { id: "scripted" }, transport, extensions: registry });

for await (const event of agent.prompt("wc: the quick brown fox")) {
	if (event.type === "tool_start") {
		console.log(`model calls ${event.toolCall.name}(${JSON.stringify(event.toolCall.arguments)})`);
	} else if (event.type === "tool_result") {
		console.log(`tool result: ${toolResultText(event.result)}`);
	} else if (event.type === "assistant_message") {
		const text = event.message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
		if (text) console.log(`model: ${text}`);
	}
}
// What the input handler made of the user's text: the first message the model received.
console.log(
	`the model was asked: ${JSON.stringify(agent.messages.find((message) => message.role === "user")?.content)}`,
);

// When the host is done: release what the extensions hold.
await registry.close();
```

`new Agent` 的四个选项各管一件事：

| 选项 | 含义 |
| --- | --- |
| `transport` | 模型通道：Agent 通过它向模型发请求、读回复。这里用的 `scriptedTransport` 是一个按剧本回复的假模型，不需要密钥，也不发网络请求。真实模型的通道由 `@yophon/tau-providers` 创建，见[快速开始](../guide/quickstart.md) |
| `model.id` | 请求里带的模型名。按剧本回复的通道不看它 |
| `platform` | 宿主环境提供的网络、定时器、随机数等能力。在 Node.js 和浏览器里用 `defaultPlatform()` |
| `extensions` | 上面加载出来的注册表 |

这个文件在仓库里可以直接运行。先在仓库根目录安装依赖（只需要一次），再运行它：

```bash
npm ci --ignore-scripts
node examples/extension/first-host.ts
```

输出：

```text
model calls count_words({"text":"the quick brown fox"})
tool result: 4 words
model: That text has 4 words.
the model was asked: "Count the words in this text: the quick brown fox"
```

最后一行是 `input` 处理器的效果：用户输入的是 `wc: the quick brown fox`，进入会话的是改写后的句子。

同一目录下的 `main.ts` 是一个更长的演示，后面几页的例子都取自它：`node examples/extension/main.ts`。

关于 `ExtensionRegistry.load` 需要知道的几点：

| 内容 | 说明 |
| --- | --- |
| 条目的写法 | 直接给初始化函数，或者给 `{ name, factory, requires? }`。`name` 出现在报错里，也是 `registry.unload(name)` 用的名字。不给名字时，注册表按加载顺序起名为 `extension #1`、`extension #2` |
| 加载顺序 | 按数组顺序逐个初始化。同一个事件的处理器按这个顺序运行 |
| `strict` | 默认情况下，初始化函数抛错不会让 `load()` 失败：这个扩展被跳过，错误记在 `registry.loadErrors`，其余扩展照常加载。传 `{ strict: true }` 后，只要有扩展失败，`load()` 就释放已经装上的扩展并抛出 `TauError("invalid_extension")`。详见[扩展加载失败怎么发现](handler-errors.md#扩展加载失败怎么发现) |
| 同名工具 | 两个扩展注册了同名工具时，先登记的那个生效，冲突记在 `registry.warnings`。初始化期间登记的工具按扩展的加载顺序算先后 |
| 同名扩展 | `name` 在一个注册表里不能重复，第二个加载失败 |
| 一个注册表对应一个 Agent | 同一时间一个注册表只服务一个 Agent。把它交给第二个 Agent 会抛 `TauError("busy")`；要换会话，用 `registry.handover`，见[生命周期](lifecycle.md) |
| 关闭 | 宿主结束时调用 `await registry.close()`，它取消扩展的后台任务并运行清理函数，见[生命周期](lifecycle.md#关闭注册表) |

没有密钥时怎样测试扩展、怎样写断言，见[测试扩展](testing.md)。

## 用标准组合时怎么加

`@yophon/tau-assembly` 的 `createAssembly()` 把审批、压缩、重试等常用扩展按固定顺序装好。用它时，把自己的扩展交给 `assembly.load`，再用 `assembly.createAgent` 创建 Agent。`createAgent` 不传 `extensions` 时，使用 `assembly.load` 最近一次返回的注册表：

<!-- snippet: examples/extension/main.ts#assembly -->
```ts
// createAssembly() adds the standard extensions around yours, among them an approval step: a tool
// that declares risk "low" runs, any other call is put to `ask` (and denied when there is no ask).
const assembly = createAssembly({
	permissions: {
		ask: async (request) => {
			const origin = request.parentToolCallId === undefined ? "the model" : "another tool";
			print(`  approval asked: ${request.toolName} (${request.risk} risk, called by ${origin}) -> allowed`);
			return true;
		},
	},
});
const registry = await assembly.load(
	[
		{ name: "build-watch", factory: createBuildWatch({ runBuild: builds.runBuild }) },
		{ name: "build-status", factory: buildStatus },
	],
	{ strict: true },
);
// Without an `extensions` option, createAgent() uses the registry load() returned.
const agent = assembly.createAgent({ platform, model: { id: model }, transport });
```

`assembly.load` 把你的扩展排在标准组合的前半部分（压缩等）之后、后半部分（审批、重试）之前。用标准组合时有两点要知道：

- **默认带审批。** 标准组合会在工具执行前判断是否需要确认。扩展注册的工具不声明 `effects` 时按中等风险处理，需要确认；宿主没有提供 `ask`，也没有界面可问时，这次调用被拒绝，模型收到以 `Denied by policy: approval required` 开头的错误结果。只读的工具应当声明 `effects: { changes: "nothing" }`，写法见[注册工具和命令](tools-and-commands.md#影响声明)。
- **`assembly.load` 也有 `strict` 选项。** 不传时，你的扩展加载失败只记在 `registry.loadErrors`；传 `{ strict: true }` 后，遇到第一个失败的扩展就抛出。

标准组合装了哪些扩展、各自的选项，见[标准组合](../embed/standard-assembly.md)和[内置扩展包一览](built-in.md)。

## 在 CLI 里加载

CLI 从文件加载扩展。文件必须把初始化函数作为默认导出（上面的 `export default wordCount`）。CLI 在这些位置找扩展文件：

| 位置 | 说明 |
| --- | --- |
| `tau --extension <路径>`（简写 `-e`） | 这一次运行加载指定的文件或目录，可以重复写 |
| `~/.tau/extensions/` | 目录下的每个 `.ts`、`.js`、`.mjs` 文件（`.d.ts` 除外） |
| 项目里的 `.tau/extensions/` | 同上，但要先确认信任这个目录 |
| 设置里的 `extensions` 列表 | 见[模型与设置](../cli/settings.md) |

给的是目录时，目录下的每个 `.ts`、`.js`、`.mjs` 文件都被当作一个扩展（`.d.ts` 声明文件除外），不递归进子目录。几个扩展共用的模块（比如只导出类型和常量的文件）没有默认导出的初始化函数，放在这样的目录里会被报告为加载失败，报错里也会这样提醒，所以要放进子目录或别的位置。CLI 加载用户扩展时不用 `strict`：一个扩展失败，其余照常加载。

仓库里的 [`examples/extensions/guard.ts`](../../../examples/extensions/guard.ts) 是一个按 CLI 写的小扩展，可以用 `tau -e examples/extensions/guard.ts` 加载。它演示两样只有带界面的宿主才提供的东西：`tool_call` 处理器拦下 `bash` 工具里 `git reset --hard` 这类项目禁止的命令，宿主提供了对话框 `ctx.ui` 时先用 `ctx.ui.confirm()` 问用户，没有时直接拦下；另外用可选调用注册命令 `/guard`，列出这些规则。它只检查 `bash` 工具，不检查 `powershell` 工具。

## 自己项目的最小配置

Node.js 22.19 或更高版本可以直接运行 `.ts` 文件，不需要构建。新建一个项目，声明 `"type": "module"`，并安装 `@yophon/tau-kernel`。npm 上现有的 `@yophon/tau-*` 包落后于仓库，所以目前从克隆下来的仓库按本地路径安装，下面假设仓库在你的项目旁边的 `../tau`，并且已经在其中运行过 `npm ci --ignore-scripts`（原因和注意事项见[快速开始](../guide/quickstart.md#在自己的项目里使用)）：

```bash
mkdir my-extension && cd my-extension
npm init -y
npm pkg set type=module
npm install ../tau/packages/kernel
npm install -D typescript @types/node
```

`"type": "module"` 建议写上：tau 的包都是 ES 模块，上面的宿主文件还用了顶层 `await`。在 Node.js 24 上不写也能运行，但 Node 会打印一条 `MODULE_TYPELESS_PACKAGE_JSON` 警告，下面的类型检查也会对顶层 `await` 报错。把前面的 `word-count.ts` 和 `first-host.ts` 复制进这个目录，`node first-host.ts` 就能运行。

Node.js 运行 `.ts` 文件时只是去掉类型标注，**不做类型检查**。写错的参数类型照常启动，到运行时才出错；拼错的事件名更隐蔽，它不报任何错，处理器只是永远不被调用（宿主可以用 `registry.undefinedEvents()` 列出有人订阅却没有人定义的事件名）。类型检查能在运行之前发现这两类问题，要自己用 TypeScript 做。在项目里加一份 `tsconfig.json`：

```json
{
	"compilerOptions": {
		"target": "ES2023",
		"module": "NodeNext",
		"strict": true,
		"noEmit": true,
		"allowImportingTsExtensions": true,
		"erasableSyntaxOnly": true,
		"verbatimModuleSyntax": true,
		"skipLibCheck": true,
		"types": ["node"]
	},
	"include": ["*.ts"]
}
```

各选项的作用：

| 选项 | 作用 |
| --- | --- |
| `"module": "NodeNext"` | 按 Node.js 的规则解析导入。配合 `"type": "module"`，文件被当作 ES 模块，可以用顶层 `await` |
| `noEmit`、`allowImportingTsExtensions` | 只检查不输出，并允许写 `import … from "./my-extension.ts"`。Node.js 直接运行 `.ts` 时，相对导入必须带 `.ts` 后缀 |
| `erasableSyntaxOnly` | 用了 Node.js 无法直接去掉的语法（`enum`、`namespace`、构造函数参数属性）时报错 |
| `verbatimModuleSyntax` | 要求只用作类型的导入写成 `import type`，否则 Node.js 运行时会去找一个不存在的导出 |

之后用 `npx tsc` 做类型检查，用 `node 你的宿主文件.ts` 运行。

扩展用到别的包的类型时，用同样的方式再装：注册命令需要 `@yophon/tau-host-ext`（`npm install ../tau/packages/host-ext`），只用到类型，见[注册工具和命令](tools-and-commands.md)。

## 容易踩的坑

- **加载失败默认不抛。** 不传 `strict` 又不检查 `registry.loadErrors`，得到的是一个少了扩展的 Agent，没有任何提示。
- **初始化函数里不能操作会话。** `api.sendMessage`、`api.appendEntry`、`api.setActiveTools` 这类作用于 Agent 的方法在初始化期间调用会抛错，因为这时扩展还没有生效（通常连 Agent 也还没有创建）。它们要在处理器或工具里调用，而且应当用处理器收到的 `ctx.writer`，见[写会话](session-writes.md)。
- **初始化函数里的变量不属于某一个会话。** 初始化函数在每个注册表里只运行一次，宿主换会话时不会重新运行。按会话区分状态的做法见[生命周期](lifecycle.md#闭包里的状态跨会话)。
- **处理器抛错的后果因事件而异。** `input` 处理器抛错会让这一次 `prompt()` 失败；通知类事件的处理器抛错只被报告。完整的表见[处理器抛错时会怎样](handler-errors.md)。

## 相关

- [注册工具和命令](tools-and-commands.md)
- [事件一览](events.md)
- [写会话：`ctx.writer`](session-writes.md)
- [生命周期](lifecycle.md)
- [测试扩展](testing.md)
