# 注册工具和命令

扩展用 `api.registerTool` 注册模型可以调用的工具。这一页讲工具的各个部分：参数、返回值、进度、取消、风险标记、执行方式，以及工具怎样调用别的工具。最后讲命令：命令是宿主提供的扩展点，不是内核的，写法上要让扩展在没有命令的宿主里也能加载。

下面是一个完整的工具，取自示例里的 `build-watch` 扩展。它启动一次后台构建并立刻返回：

<!-- snippet: examples/extension/build-watch.ts#tool -->
```ts
api.registerTool({
	name: "start_build",
	description: "Start a build in the background. Returns at once; the result arrives later as a message.",
	// A JSON Schema object. The model's arguments are checked against it before execute runs.
	parameters: {
		type: "object",
		properties: { target: { type: "string", description: 'What to build, for example "app"' } },
		required: ["target"],
	},
	// For the approval step, when the host installed one: a build runs commands, so it asks first.
	risk: "medium",
	// The second argument is the run's abort signal. A background build must outlive the run that
	// started it, so it is not used here; the build has its own AbortController below.
	async execute(args, _signal, _onUpdate, ctx) {
		// ctx is the fourth argument. writer and tasks are there when the tool runs in an agent
		// that has an extension registry; a caller that runs the tool on its own passes no ctx.
		const writer = ctx?.writer;
		const tasks = ctx?.tasks;
		if (!writer || !tasks) return errorResult("start_build needs an agent with an extension registry");

		const target = requireString(args, "target");
		const id = ++lastId;
		const abort = new AbortController();
		// Register before the work starts. registry.close() asks every registered task to cancel
		// and waits until each one called finish(). Once the registry is closing, register()
		// throws, the tool call fails, and the build never starts.
		const task = tasks.register(`build #${id} (${target})`, () => abort.abort());
		const build: Build = { id, target, sessionId: sessionOf(ctx), task };
		builds.set(id, build);
		// Not awaited: the tool returns now, the build goes on.
		void runInBackground(build, abort.signal, writer);
		return textResult(`Started build #${id} (${target}). Its result will arrive as a message.`);
	},
});
```

片段里的 `builds`、`lastId`、`runInBackground` 是这个扩展自己的状态和函数，见[后台任务](background-tasks.md)。运行 `node examples/extension/main.ts` 可以看到这个工具被模型调用的过程。

## 工具的组成

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `name` | 是 | 模型调用时用的名字 |
| `description` | 是 | 给模型看的说明，模型据此决定什么时候调用 |
| `parameters` | 是 | 参数的 JSON Schema，必须是一个对象。常见写法是 `{ type: "object", properties: { … }, required: [ … ] }`：`properties` 逐个描述参数（类型和给模型看的说明），`required` 列出必填参数的名字；没有参数的工具写 `{ type: "object", properties: {} }`。`parameters` 不是对象时 `registerTool` 抛 `TauError("invalid_tool")`，扩展加载失败 |
| `execute` | 是 | 执行函数，见下一节 |
| `risk` | 否 | 风险标记，供审批步骤使用，见[风险标记](#风险标记) |
| `executionMode` | 否 | `"sequential"` 表示这个工具不能和别的工具同时执行，见[执行方式](#执行方式) |
| `exposure` | 否 | 模型怎样接触到这个工具，默认 `"direct"`：声明给模型，模型直接调用。其余取值（`"model-only"`、`"codemode"`、`"deferred"`、`"hidden"`）用于工具搜索、脚本调用这类场景，见 [`tools.ts`](../../../packages/kernel/src/tools.ts) 里 `ToolExposure` 的说明 |
| `outputSchema` | 否 | 结果里 `structuredContent` 的 JSON Schema |
| `promptSnippet`、`promptGuidelines` | 否 | 留给宿主拼系统提示词用的一行简介和若干条使用建议。内核不读它们。CLI 的默认系统提示词会列出当前声明给模型的工具的 `promptSnippet`（每个工具一行，没有写的只列名字）和 `promptGuidelines`。用户替换了整个系统提示词时两者都不加 |

## 执行函数

`execute` 的签名：

<!-- excerpt: packages/kernel/src/tools.ts -->
```ts
execute(
	args: Record<string, unknown>,
	signal?: TauAbortSignal,
	onUpdate?: (partialOutput: string, stream?: ToolUpdateStream) => void,
	ctx?: ExtensionToolContext,
): Promise<ToolResult>;
```

### 参数

`args` 是模型给的参数。内核在调用 `execute` 之前按 `parameters` 检查它：类型（`type`）、必填项（`required`）、枚举（`enum`）、对象的各个属性（`properties`）和数组元素（`items`）。`enum` 按 `===` 比较，所以只适合列字符串、数字、布尔值，列对象或数组永远匹配不上。其余的 JSON Schema 关键字不检查，`properties` 里没有列出的属性也放行。检查不通过时 `execute` 不会被调用，模型收到一条错误结果，例如 `Invalid arguments for start_build: arguments: missing required property "target"`，它通常会改正参数后重试。

`args` 的类型是 `Record<string, unknown>`，取值时要自己收窄类型。内核导出两个小函数：`requireString(args, "target")` 取一个非空字符串，缺少、为空或不是字符串时抛错；`optionalNumber(args, "limit")` 取一个可选的数字，没有给（`undefined` 或 `null`）时返回 `undefined`，给了但不是有限的数字（包括 `NaN` 和无穷大）时抛错。`execute` 拿到的是参数的一份副本，修改它不影响别的处理器看到的内容。

### 返回值

`execute` 返回 `ToolResult`：

| 字段 | 说明 |
| --- | --- |
| `content` | 给模型看的结果，文字块和图片块的数组 |
| `isError` | `true` 表示失败。模型把 `content` 当作错误信息 |
| `details` | 给宿主的结构化数据，保存在会话里的工具结果消息上，不发给模型 |
| `structuredContent` | 声明了 `outputSchema` 的工具给出的机器可读结果，不发给模型 |
| `terminate` | `true` 表示建议在这一批工具调用之后结束运行。只有同一批里每个结果都这样标记时才生效 |
| `usage` | 工具自己发起的模型请求的用量，计入会话总用量 |

通常不用手写这个对象。`textResult(text, details?)` 构造一个成功的文字结果，`errorResult(message)` 构造一个失败结果。

`execute` 抛出的异常不会让运行失败：内核把异常的 `message` 作为一条错误结果交给模型。所以工具里可以直接抛错，也可以返回 `errorResult(…)`，两者对模型来说相同。

### 进度和取消

下面的工具依次启动几个构建，演示了进度、取消、执行方式和调用别的工具：

<!-- snippet: examples/extension/build-status.ts#nested -->
```ts
api.registerTool({
	name: "build_all",
	description: "Start a background build for each of several targets.",
	parameters: {
		type: "object",
		properties: { targets: { type: "array", items: { type: "string" }, description: "The targets to build" } },
		required: ["targets"],
	},
	// Low on its own: every start_build call it makes is assessed separately.
	risk: "low",
	// When the model calls several tools in one reply they normally run in parallel. A reply that
	// contains a "sequential" tool runs all of its calls one at a time instead.
	executionMode: "sequential",
	async execute(args, signal, onUpdate, ctx) {
		if (!ctx?.executeTool) return errorResult("build_all needs an agent");
		const targets = args.targets as string[];
		const started: string[] = [];
		for (const target of targets) {
			// Cancellation: the signal fires when the host aborts the run. Stop before the next step.
			if (signal?.aborted) return errorResult(`Cancelled after starting ${started.length} of ${targets.length}`);
			// Another tool, by name. The call passes the same handlers and checks as a call the model
			// makes (argument validation, approval). A failure comes back as isError, never as a throw.
			const outcome = await ctx.executeTool("start_build", { target });
			if (outcome.isError) return errorResult(`Could not start ${target}: ${toolResultText(outcome.result)}`);
			started.push(target);
			// Progress: the host can show it while the tool runs. The model only gets the final result.
			onUpdate?.(`started ${target}\n`);
		}
		// The text goes to the model; `details` stays on the result message for the host.
		return textResult(`Started ${plural(started.length)}: ${started.join(", ")}`, { started });
	},
});
```

- **进度。** `onUpdate(partialOutput, stream?)` 报告一段中间输出。工具是模型直接调用的时候，宿主在自己的事件循环里收到 `tool_update` 事件；工具是被另一个工具用 `ctx.executeTool` 调用的时候，中间输出只交给调用方传的 `options.onUpdate`，宿主收不到 `tool_update`。两种情况下扩展的 `tool_execution_update` 处理器都会收到。模型看不到中间输出，只看到最终结果。`stream` 可以是 `"stdout"` 或 `"stderr"`，给转发命令输出的工具用。`execute` 返回之后再调用 `onUpdate` 不起作用。
- **取消。** `signal` 是这次运行的取消信号，宿主调用 `agent.abort()` 时触发；宿主配置了工具超时的话，超时也通过它通知。它的类型 `TauAbortSignal` 是 `AbortSignal` 的一个子集：`aborted`、`reason`、`addEventListener("abort", …)` 和 `removeEventListener`。耗时的工具要在合适的位置检查它并尽快返回。内核不会强行中断一个不理会信号的工具。

想让工作在这一次运行结束之后继续，就不要把它绑在 `signal` 上，而是登记成[后台任务](background-tasks.md)。本页开头的 `start_build` 就是这样做的。

## 风险标记

`risk` 取 `"low"`、`"medium"` 或 `"high"`，不写时按 `"medium"` 处理。内核本身不读这个字段，读它的是审批步骤（`@yophon/tau-permissions`，[标准组合](../embed/standard-assembly.md)和 CLI 都装了它）。没有装审批步骤的 Agent 里，所有工具调用都直接执行。

默认的审批策略只对它不认识的工具读 `risk`，扩展注册的工具一般属于这一类。对内置的几个工具名，策略自己判定风险，不看工具上的 `risk`：`read`、`listDir`、`grep`、`find`、`ls` 固定为低风险；`write`、`edit`、`apply_patch` 和 `bash`、`powershell` 按名字和参数判定为中或高风险。所以给一个叫 `bash` 的工具写 `risk: "low"` 不起作用。

对读 `risk` 的工具，审批步骤在默认的 `supervised` 档位下这样处理：

| 工具的 `risk` | 处理 |
| --- | --- |
| `"low"` | 直接执行 |
| `"medium"`（或者没写）、`"high"` | 先询问宿主。没有人可问时拒绝，模型收到 `Denied by policy: approval required (medium-risk tool call in supervised mode), but no approval handler is available. …` |

所以只读、没有副作用的工具应当声明 `risk: "low"`，否则在没有审批界面的宿主里它一次都执行不了。其余档位和规则见[审批](../embed/approvals.md)。

内核的 `Tool` 类型里没有 `risk`。`@yophon/tau-permissions` 用 TypeScript 的声明合并（`declare module "@yophon/tau-kernel" { interface Tool { risk?: RiskLevel } }`）把这个字段补到 `Tool` 上，但只有类型检查时读到了这个包，补充才生效。所以用到 `risk` 的文件里要有一行导入。下面这行什么都不导入，只是让 TypeScript 读这个包，运行时不产生任何代码；没有它，类型检查会报 `'risk' does not exist in type 'Tool'`：

```ts
import type {} from "@yophon/tau-permissions";
```

## 执行方式

模型在一次回复里调用多个工具时，内核默认并行执行它们。工具标了 `executionMode: "sequential"` 时，只要这一批调用里有它，整批就改成逐个执行。会修改共享状态、不能和别的调用交错的工具用这个标记。

## 工具的上下文

`execute` 的第四个参数 `ctx` 是这次调用的上下文。它包含处理器收到的上下文的全部成员，另外多两个：

| 成员 | 说明 |
| --- | --- |
| `ctx.writer` | 写会话，见[写会话](session-writes.md) |
| `ctx.tasks` | 登记后台任务，见[后台任务](background-tasks.md) |
| `ctx.sessionManager` | 会话日志的只读视图，`getSessionId()` 给出当前会话的 id（会话装入之前是空字符串；`await ctx.sessionManager.ready()` 等装入后给出 `{ id }`） |
| `ctx.messages`、`ctx.model`、`ctx.cwd`、`ctx.capabilities` | 当前对话、模型 id、工作目录、宿主提供的文件系统和命令执行能力（可能没有） |
| `ctx.executeTool` | 调用另一个工具，见下一节。只有工具的上下文有 |
| `ctx.tools` | `executeTool` 能调用的工具列表，不含执行函数。只有工具的上下文有 |

`ctx` 在类型上是可选的：宿主或测试可以绕过 Agent 直接调用 `tool.execute(args)`，这时没有 `ctx`。工具里用到 `ctx` 的地方要先判断，像上面两个例子那样在缺少时返回错误结果。

## 工具调用别的工具

`ctx.executeTool(name, args, options?)` 按名字调用另一个工具。它返回 Promise，要 `await`，得到 `{ toolCall, result, isError, durationMs? }`。上面的 `build_all` 用它调用另一个扩展注册的 `start_build`。

能这样调用的工具有两类：当前激活的 `exposure` 为 `"direct"`（默认值）的工具，以及全部 `"codemode"`、`"deferred"` 工具。`"model-only"` 和 `"hidden"` 的工具调用不到，没有激活的 `"direct"` 工具也调用不到，结果是 `Unknown tool: …`。`ctx.tools` 列出的就是当前能调用的工具。

- 这次调用和模型发起的调用走同一条路：`tool_call` 处理器、参数检查、审批、`tool_result` 处理器都会经过。它不是绕过检查的后门。示例里 `build_all` 自己是低风险，它发起的每个 `start_build` 仍然各自被询问：

  ```text
  model calls build_all({"targets":["app","docs"]})
  approval asked: start_build (medium risk, called by another tool) -> allowed
  approval asked: start_build (medium risk, called by another tool) -> allowed
  ```

- 它不会因为工具失败而抛错。工具不存在（`Unknown tool: …`）、参数不合法、被拦截、被拒绝、执行时抛错，都以 `isError: true` 的结果返回。
- 被调用的工具不出现在对话里。模型只看到外层工具的结果；内层调用的记录保存在外层工具结果消息的 `nestedCalls` 字段上，用量计入外层结果。
- `options.signal` 默认沿用外层工具的取消信号。`options.onUpdate` 接收内层工具的进度；不传的话，内层工具的进度不会自动变成外层工具的进度，宿主看不到它。
- 事件处理器收到的 `ctx` 没有 `executeTool`，所以 `tool_call` 处理器不能反过来调用工具。

## 初始化之后增减工具

`api.registerTool` 在初始化之后也能调用，比如等一个外部服务连上之后再注册它的工具。新工具从下一次模型请求开始可用。同一个扩展用同一个名字再注册一次，会替换原来的工具。不同的扩展登记了同名工具时，先登记的那个生效：初始化期间登记的按加载顺序算先后，初始化之后才登记的排在已有的后面。先登记的扩展被卸载或撤掉这个工具之后，后登记的那个开始生效。`api.replaceTools(tools)` 一次替换这个扩展的全部工具：不在新列表里的被移除。扩展被卸载时，它的工具一起消失。

`ctx.writer.setActiveTools(names)` 控制哪些已注册的工具处于激活状态（激活的工具才会声明给模型），`getActiveTools()`、`getAllTools()` 用来查询，见[写会话](session-writes.md#全部方法)。

## 命令

命令是用户输入 `/名字` 触发的动作。它不是内核的一部分：内核的 `api` 上没有 `registerCommand`。CLI 通过 `@yophon/tau-host-ext` 给每个扩展的 `api` 加上这个方法；别的宿主可能没有。

要让扩展在两种宿主里都能加载，先把 `api` 看成“可能带有命令方法”的类型：

<!-- snippet: examples/extension/build-status.ts#command-host -->
```ts
/**
 * Commands are an extension point of the host, not of the kernel: the CLI adds registerCommand to
 * `api`, another host may not. This view of `api` makes the command members optional.
 */
const commandsOf = (api: ExtensionAPI): Partial<CommandHostApi> => api as ExtensionAPI & Partial<CommandHostApi>;
```

再用可选调用注册命令：

<!-- snippet: examples/extension/build-status.ts#command -->
```ts
// Optional call: on a host without commands this line does nothing and the extension still loads.
commandsOf(api).registerCommand?.("builds", {
	description: "Show how many background builds are running",
	// The returned text is shown to the user; it does not enter the conversation.
	handler: (_args, ctx) => {
		const watch = api.service(buildWatchKey);
		return watch
			? `${plural(watch.running(ctx.sessionManager?.getSessionId()))} running`
			: "build-watch is not loaded";
	},
});
```

`CommandHostApi` 是只导入类型的（`import type { CommandHostApi } from "@yophon/tau-host-ext/commands"`），所以扩展在运行时不依赖这个包。

`registerCommand(name, options)` 的选项：

| 选项 | 说明 |
| --- | --- |
| `description` | 显示在命令列表里的说明 |
| `handler(args, ctx)` | `args` 是用户在命令名后面输入的文字。可以是异步函数。返回字符串时宿主把它显示给用户，不进入对话；返回 `{ action: "prompt", text, images? }` 表示请宿主把 `text` 作为一条用户消息发给模型（CLI 会这样做）；返回 `undefined` 表示什么都不显示 |
| `hidden` | `true` 时不出现在命令列表里，但输入后仍然执行 |
| `getArgumentCompletions(prefix)` | 给参数提供补全项 |

两个扩展注册了同名命令时，两个命令的调用名都带上序号：先注册的变成 `名字:1`，后注册的是 `名字:2`。同一个扩展重复注册同一个名字则替换原来的命令。

### 在自己的宿主里支持命令

想让自己的宿主也支持扩展注册的命令，用 `createUiHost()` 创建一组扩展点，加载扩展时通过 `host` 选项传给注册表，之后用 `ui.runCommand` 执行命令。`createUiHost` 来自 `@yophon/tau-host-ext`，`Agent` 和 `ExtensionRegistry` 来自 `@yophon/tau-kernel`：

<!-- excerpt: examples/extension/main.ts -->
```ts
import { createUiHost } from "@yophon/tau-host-ext";
```

扩展一侧只导入这个包的类型，宿主一侧在运行时调用它的 `createUiHost()`，所以宿主的项目要安装它（`npm install ../tau/packages/host-ext`，安装方式见[自己项目的最小配置](first-extension.md#自己项目的最小配置)）。

<!-- snippet: examples/extension/main.ts#commands -->
```ts
// createUiHost() is the set of extension points the CLI gives its extensions, commands among
// them. Loaded with `host`, every extension's api has registerCommand.
const ui = createUiHost();
const registry = await ExtensionRegistry.load(
	[
		{ name: "build-watch", factory: createBuildWatch({ runBuild: builds.runBuild }) },
		{ name: "build-status", factory: buildStatus },
	],
	{ host: ui.points, strict: true },
);
const agent = new Agent({ platform, model: { id: model }, transport, extensions: registry });

/** Run a command as the host does when the user types "/name". */
const runCommand = async (name: string): Promise<void> => {
	const outcome = await ui.runCommand(name, "", agent.extensionContext());
	print(`/${name} -> ${outcome.kind === "output" ? outcome.text : outcome.kind}`);
};
```

`runCommand` 只运行命令的处理器并返回结果，后续动作由宿主完成。按 `outcome.kind` 处理：

| `outcome.kind` | 宿主该做什么 |
| --- | --- |
| `"output"` | 把 `outcome.text` 显示给用户 |
| `"prompt"` | 把 `outcome.content` 交给 `agent.prompt()`，和用户输入一样处理。`runCommand` 自己不会发送 |
| `"blocked"` | 命令展开成的提示被 `command_prompt` 处理器取消了，`outcome.reason` 是原因（可能没有）。只有调用时传了 `{ typed: true }` 才会运行这些处理器，表示这条命令是用户亲手输入的 |
| `"done"` | 处理器什么都没返回，不需要再做什么 |
| `"unknown"` | 没有这个命令 |

示例只打印了 `"output"` 的情况，最后一段输出：

```text
/builds -> 1 build running
```

只给 CLI 写的扩展可以把类型写成 `Extension<UiHostApi>`（`UiHostApi` 来自 `@yophon/tau-host-ext`），这样 `api.registerCommand` 直接有类型，不需要可选调用。代价是这个扩展只能加载进带这组扩展点的注册表。

## 容易踩的坑

- **`ctx` 是第四个参数。** 用不到 `signal` 和 `onUpdate` 时也要占位，写成 `execute(args, _signal, _onUpdate, ctx)`。
- **工具不声明 `risk` 时按中等风险处理。** 在带审批的宿主里它会被询问，没有人可问时被拒绝。
- **`start_build` 这样的后台工具不要用 `signal` 控制后台工作。** 这次运行结束或被取消后，`signal` 的使命就结束了；后台工作要用自己的取消手段，并登记成后台任务。
- **两个扩展注册同名工具时，先登记的生效。** 冲突记在 `registry.warnings` 里，不会报错。
- **直接依赖 `api.registerCommand` 的扩展在没有命令的宿主里加载失败**，因为调用了一个不存在的方法。用上面的可选调用。

## 相关

- [第一个扩展](first-extension.md)
- [后台任务](background-tasks.md)
- [写会话：`ctx.writer`](session-writes.md)
- [事件一览](events.md)
- [自定义工具（嵌入方）](../embed/tools.md)
