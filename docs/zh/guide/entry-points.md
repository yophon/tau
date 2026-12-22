# 三种入口怎么选

内核包 `@yophon/tau-kernel` 提供三种接入方式：轻量循环、默认 `Agent`、自选部件。它们跑的是同一个循环，区别在于对话由谁保存、能不能装扩展、能不能替换内核自己的部件。这一页帮你选一种，并说明装配包和测试入口各在哪一层。

拿不准时用默认 `Agent`。它是功能最全的一种，其余两种是为特定需求准备的。

下面的三段代码向同一个假模型问同样的问题，取自 `examples/embed/guide-entry-points.ts`，运行 `node examples/embed/guide-entry-points.ts` 可以看到输出：

```text
loop: Paris.
loop: About two million.
loop: the host stored user, assistant, user, assistant
agent: Paris.
agent: About two million.
agent: the agent holds user, assistant, user, assistant
compose: Paris.
```

三段代码都用到示例文件里的一个辅助函数 `print()`。它不是 tau 的接口，只是把一次运行的事件读完，并把文字打印成一行。三种入口产出的是同一种事件，所以可以共用它：

<!-- snippet: examples/embed/guide-entry-points.ts#print -->
```ts
/** A helper of this example: read one run to its end and print its text on a line of its own. */
async function print(label: string, run: AsyncIterable<AgentEvent>): Promise<void> {
	process.stdout.write(`${label}: `);
	for await (const event of run) if (event.type === "text_delta") process.stdout.write(event.delta);
	console.log();
}
```

## 决策表

| 问题 | 轻量循环 | 默认 `Agent` | 自选部件 |
|---|---|---|---|
| 导入路径 | `@yophon/tau-kernel/loop` | `@yophon/tau-kernel` | `@yophon/tau-kernel/compose`，加 `@yophon/tau-kernel/standard` |
| 对话由谁保存 | 宿主。每次调用把历史消息传进去，新消息通过回调交还 | `Agent` 的会话日志。默认在内存里，也可以交给宿主提供的存储 | 你来选：标准的会话日志，或者自己实现的日志 |
| 能不能装扩展（审批、重试、压缩等） | 不能 | 能 | 能 |
| 工具 | 固定的一组，没有审批 | 有，运行中可以增减 | 默认没有，点名一个工具执行器（标准的或自己写的）才有 |
| 运行中插话、排队后续消息 | 不能 | 能 | 取决于你用的循环 |
| 能不能替换循环、会话日志、工具执行器 | 不能 | 不能 | 能 |
| 适合 | 已经有自己的消息存储，只想跑一次问答或一段工具循环 | 绝大多数嵌入场景 | 要换掉内核的某个部件，或者要把不用的部件从打包产物里去掉 |

## 轻量循环

轻量循环是一个函数 `runLoop()`，没有 `Agent` 对象。你把保存的历史消息传给它，它请求模型、执行工具，并把每条新消息通过 `append` 回调交给你保存。

<!-- snippet: examples/embed/guide-entry-points.ts#loop -->
```ts
// The lightweight loop is a function. The host keeps the messages: it receives each new one
// through `append` and passes what it stored back as `history` on the next call.
const history: AgentMessage[] = [];
const remember = (message: AgentMessage): void => {
	history.push(message);
};
const model = scriptedTransport(["Paris.", "About two million."]);

await print(
	"loop",
	runLoop({ model: "scripted", transport: model, input: "What is the capital of France?", history, append: remember }),
);
await print(
	"loop",
	runLoop({ model: "scripted", transport: model, input: "How many people live there?", history, append: remember }),
);
```

它没有的东西：

- 没有会话日志。分支、压缩、续接都要宿主自己在存储层实现。
- 没有扩展，所以没有审批、重试和上下文压缩。工具用 `@yophon/tau-kernel/loop/tools` 的 `fixedTools()` 给一组固定的，模型发出的调用通过参数校验后直接执行。
- 没有运行中的插话和后续消息队列。

完整用法见[轻量循环](../embed/loop.md)。

## 默认 `Agent`

`Agent` 是一个对象，它自己保存对话，同一个对象上的多次提问共享上下文。工具和扩展都在构造时传入。

<!-- snippet: examples/embed/guide-entry-points.ts#agent -->
```ts
// The default Agent is an object. It keeps the conversation in its session log (in memory unless
// you give it a session), and it is where tools and extensions go.
const agent = new Agent({
	model: { id: "scripted" },
	transport: scriptedTransport(["Paris.", "About two million."]),
});

await print("agent", agent.prompt("What is the capital of France?"));
await print("agent", agent.prompt("How many people live there?"));
```

它包含标准的循环、会话日志和工具调度。审批、重试、压缩不在其中，需要以扩展的形式装上，见[嵌入](../embed/index.md)。只构造 `Agent` 而不装扩展时没有审批这一步：工具存在、参数合法的调用都会不经询问地执行。

## 自选部件

`Agent` 内部由三个部件组成：循环、会话日志、工具执行器。自选部件的入口导出不带任何部件的 `AgentCore`，由你在构造时点名要用哪些。只有循环是必须给的。

<!-- snippet: examples/embed/guide-entry-points.ts#compose -->
```ts
// Chosen parts: the body of the default Agent, built from the parts you name. Only the loop is
// required. Here it is the standard one; the session log defaults to the standard log, and with no
// tool execution named the agent declares no tools and the bundle carries no tool scheduler.
const core = new AgentCore(
	{ model: { id: "scripted" }, transport: scriptedTransport(["Paris."]) },
	{ loop: createTurnLoop },
);

await print("compose", core.prompt("What is the capital of France?"));
```

`AgentCore` 的构造函数有两个参数。第一个是和 `Agent` 相同的选项（`model`、`transport`、`tools`、`session` 等），说的是这个 Agent 用什么模型、有哪些工具。第二个是部件，说的是这些事由哪段代码来做。两处都有叫 `tools` 的字段，含义不同：选项里的 `tools` 是给模型用的工具列表，部件里的 `tools` 是负责调度和执行工具的那段代码。

这个例子用了标准循环，没有点名工具执行器，所以这个 Agent 不向模型声明任何工具，打包产物里也没有工具调度的代码。这时如果在选项里传工具列表，构造函数会抛出 `TauError("unsupported")`，而不是让工具悄悄不生效。

| 部件 | 不给时 | 标准实现从哪里导入 |
|---|---|---|
| `loop`（必须） | 无默认值 | `createTurnLoop`，来自 `@yophon/tau-kernel/standard` |
| `session` | 标准的会话日志 | `createSessionLog`，来自 `@yophon/tau-kernel/compose` |
| `tools` | 不运行工具 | `batchToolExecution`，来自 `@yophon/tau-kernel/standard` |

三个部件都用标准实现时，得到的就是默认 `Agent`。怎样实现自己的循环、会话日志和工具执行器见[自选部件](../embed/compose.md)。

只想把消息存到别处，不需要用这个入口：给默认 `Agent` 传 `session` 选项就可以换掉存储，见[会话存盘与续接](../embed/sessions.md)。

## 装配包在哪一层

`@yophon/tau-assembly` 不是第四种入口。它建在默认 `Agent` 之上，把常用的几个扩展按正确的顺序装好：上下文压缩、审批、重试，以及可选的子代理和图片处理。它创建出来的仍然是一个 `Agent`，用法和上面相同。

```ts
const assembly = createAssembly({ permissions: { ask } });
await assembly.load([]);
const agent = assembly.createAgent({ model, transport, tools });
```

要审批、重试和压缩，又不想自己排列扩展的顺序时用它，见[标准组合](../embed/standard-assembly.md)。和直接构造 `Agent` 的一个重要区别是：标准组合默认带审批，需要确认的工具调用在没有人可问时会被拒绝；直接构造的 `Agent` 没有审批。

## 测试入口

`@yophon/tau-kernel/testing` 导出 `scriptedTransport`，一个按剧本回复的模型通道。它不是一种接入方式，而是用来代替真实模型的：三种入口都可以用它在没有密钥的情况下运行和测试，本文档的全部示例都是这样运行的。见[不用密钥测试你的宿主](../embed/testing.md)。

## 各入口的打包体积

下表是只导入对应入口、用 esbuild 打包并压缩之后的字节数（ES 模块，目标 ES2020），第三列是再经过 gzip 的大小。数字随代码变化，在仓库根目录运行 `node scripts/review/kernel-size.mjs` 可以得到当前值。

| 导入的内容 | 压缩后（字节） | gzip 后（字节） |
|---|---|---|
| `runLoop`（轻量循环，不带工具） | 23,227 | 8,204 |
| `runLoop` 加 `fixedTools` | 36,056 | 12,201 |
| `AgentCore` 加标准循环和会话日志，不带工具 | 63,831 | 19,960 |
| `Agent`（默认入口） | 80,033 | 25,241 |
| `Agent` 加 `ExtensionRegistry`（要装扩展时） | 110,813 | 34,354 |

内核没有运行时依赖，所以这些数字就是全部。模型协议、扩展包和宿主适配器各自另算。

## 相关

- [快速开始](quickstart.md)
- [轻量循环](../embed/loop.md)
- [自选部件](../embed/compose.md)
- [标准组合](../embed/standard-assembly.md)
- [包索引](../reference/packages.md)
