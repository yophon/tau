# 写会话：`ctx.writer`

扩展要往会话里加东西时用 `ctx.writer`：给模型留一条消息、保存扩展自己的数据、给会话改名、切换模型。这一页列出 `ctx.writer` 的全部方法，说明为什么必须用处理器或工具收到的那个 `ctx.writer`，以及怎样只影响一次请求而不改动会话。

下面的函数取自示例里的 `build-watch` 扩展。后台构建结束后，它把结果作为一条消息发给启动这次构建的会话：

<!-- snippet: examples/extension/build-watch.ts#deliver -->
```ts
function deliver(build: Build, outcome: BuildOutcome, writer: SessionWriter): void {
	// Keep the result first, where this extension can find it again...
	build.result = `Build #${build.id} (${build.target}) ${outcome.ok ? "succeeded" : "failed"}: ${outcome.summary}`;
	try {
		// ...then send it to the session that started the build. `writer` is the one the tool call
		// received, so it can only ever write to that session.
		writer.sendMessage(resultMessage([build]));
	} catch {
		// Expected cause: TauError("stale_extension"). The host moved the registry on to another
		// session (registry.handover) while the build ran.
	}
	// The record is not deleted here, even when sendMessage returned. Returning only means the
	// message was accepted: it is written in the background, or waits in a queue while a run is in
	// flight, and the write can still fail or the queue be cleared. The before_agent_start
	// handler below deletes the record once the message is in the session's log.
}
```

这里的 `writer` 是工具 `start_build` 被调用时从第四个参数 `ctx` 里取出来的 `ctx.writer`，见[注册工具和命令](tools-and-commands.md)。`resultMessage` 构造消息内容（`customType`、`content` 和 `details`）。注意函数末尾的注释：`sendMessage` 正常返回不等于消息已经写进会话，原因见下面的[写入是排队完成的](#写入是排队完成的)；这个扩展怎样确认送达，见[后台任务](background-tasks.md#结果送不回去的情况)。

## 从哪里拿到写入口

处理器的第二个参数、工具执行函数的第四个参数都是 `ctx`，`ctx.writer` 就在上面：

```ts
api.on("turn_end", (_event, ctx) => {
	ctx.writer?.appendEntry("my-extension", { seenAt: Date.now() });
});
```

`ctx.writer` 在类型上是可选的。Agent 带着注册表运行时，它分发给处理器和工具的 `ctx` 上一定有 `writer`；只有宿主或测试绕过 Agent 自己构造上下文、或者直接调用 `tool.execute(args)` 时才没有。

## 为什么要用这一次调用的写入口

`api` 上有一组同名的方法（`api.sendMessage`、`api.appendEntry` 等），直觉上可以在初始化函数里把 `api` 留在闭包里，之后随时调用。这样写有两个问题：

1. **初始化期间它们不可用。** 这时扩展还没有生效，调用会抛 `TauError("invalid_extension")`：`api.sendMessage() is not available while "<扩展名>" is being set up; call it from a handler`。
2. **宿主换会话之后它们失效。** 一个注册表可以先后服务多个 Agent：用户开始新会话、恢复或分叉旧会话时，宿主用 `registry.handover` 在同一个注册表上换一个 Agent，扩展不会重新初始化。`api` 上的这组方法绑定在扩展加载后的第一个 Agent 上，换过之后再调用就抛 `TauError("stale_extension")`。

`ctx.writer` 没有这个问题：每次处理器或工具被调用，收到的 `ctx` 都属于当前的 Agent。反过来，把某一次的 `ctx.writer` 存起来留到以后用，它也只能写入它所属的那个 Agent；那个 Agent 被换走之后，它同样抛 `stale_extension`。这是有意的设计：后台工作晚到的结果不会被写进另一个会话。

所以规则是：**在处理器和工具里，用这一次调用收到的 `ctx.writer`。** 后台工作需要晚一些再写时，保存启动它的那次调用的 `ctx.writer`，并且准备好处理写入失败，见[后台任务](background-tasks.md#结果送不回去的情况)。

`stale_extension` 的几种情况和报错原文见[处理器抛错时会怎样](handler-errors.md)。

## 全部方法

| 方法 | 作用 |
| --- | --- |
| `sendMessage(message, options?)` | 往会话里写一条自定义消息，模型能看到。见[发消息](#发消息) |
| `sendUserMessage(content, options?)` | 以用户的身份发一条消息，和用户输入一样处理。见[发用户消息](#发用户消息) |
| `appendEntry(customType, data)` | 往会话日志里存一条扩展自己的数据。模型看不到，见[保存扩展自己的数据](#保存扩展自己的数据) |
| `setSessionName(name)` | 给会话改名。返回 Promise，写入完成后触发 `session_info_changed` 事件；写入失败时 Promise 被拒绝 |
| `setLabel(entryId, label)` | 给一条日志条目加标签，`label` 传 `undefined` 时清除。标签不进入模型上下文。`entryId` 是条目的 `id`，见[日志条目和它的 id](#日志条目和它的-id)。条目不存在时抛 `SessionError("not_found")` |
| `setModel(model)` | 切换会话使用的模型，参数是模型 id。返回 `Promise<boolean>`，要 `await` 之后再判断：切换前触发 `model_select` 事件，有处理器取消时得到 `false`（不再触发切换后的那一次）；切换成功得到 `true` |
| `setThinkingLevel(level)` | 设置思考强度：`"none"`、`"minimal"`、`"low"`、`"medium"`、`"high"`、`"xhigh"`、`"max"` 之一，`undefined` 表示用服务端的默认值 |
| `getAllTools()` | 全部已注册的工具（不含执行函数），不论是否声明给模型 |
| `getActiveTools()` | 当前激活的工具名。激活的工具通常就是声明给模型的工具，但个别工具可以在请求里隐藏别的工具的声明；要知道模型这一次实际看到哪些工具，用 `ctx.declaredTools()` |
| `setActiveTools(names)` | 设置激活的工具。不认识的名字被忽略，从下一次请求开始生效 |

### 写入是排队完成的

`sendMessage`、`appendEntry`、`setLabel` 没有返回值，调用后立刻返回。它们只是把写入排进队列，**正常返回不代表已经写进会话**：

- 空闲时，写入在后台完成，写入的内容稍后才出现在 `ctx.messages` 里。存储出错（例如磁盘写满）时，调用方收不到这个错误：它被记下来，在宿主下一次等待写入时抛出，也就是下一次 `agent.prompt()` 或 `agent.flush()`。
- 正在运行时，`sendMessage` 的消息先进入一个等待队列，到了约定的时机才写入（见[消息什么时候进入会话](#消息什么时候进入会话)）。运行被取消时队列里的消息留在队列里，下一次运行开始时再处理；宿主也可以清空队列（CLI 在用户中断运行时会这样做），被清掉的消息不会进入会话。

所以扩展不能用“`sendMessage` 没有抛错”来判断消息已经送达。必须送达的内容要自己确认：之后在 `ctx.sessionManager.getEntries()` 里找到它，才算写进去了。示例的做法见[后台任务](background-tasks.md#结果送不回去的情况)。

宿主需要立刻读到刚写入的内容时，调用 `await agent.flush()`。

### 日志条目和它的 id

会话保存为一串日志条目。对话里的每条消息是一个条目，`appendEntry` 存的数据、标签、会话名也各是一个条目。每个条目有一个 `id`。`ctx.sessionManager.getEntries()` 返回全部条目，`ctx.sessionManager.getLeafEntry()` 返回当前对话的最后一条，`turn_end` 事件的 `messageEntryId` 是这一轮模型回复所在条目的 id。`setLabel` 要的就是这样的 id。

## 发消息

```ts
writer.sendMessage({ customType: "build_result", content: "Build #1 (app) succeeded: 0 errors" });
```

`message` 的字段：

| 字段 | 说明 |
| --- | --- |
| `customType` | 你自己定的类型名，用来在会话里认出这类消息 |
| `content` | 消息文字 |
| `display` | 给宿主界面的提示：这条消息要不要显示给用户。默认 `true`。它不影响模型 |
| `details` | 附带的结构化数据，保存在会话里，不发给模型 |

### 模型怎么看到自定义消息

消息以 `role: "custom"` 存进会话，带着 `customType`。发给模型时，各个模型通道都把它转成一条**用户角色**的消息，内容就是 `content`。模型分不出它和用户输入的区别，所以 `content` 要写得让模型明白这是谁说的，例如示例里的 `Build #1 (app) succeeded: 0 errors`。

示例运行到第 5 步时，构建结果已经在会话里，模型在下一次请求中收到它：

```text
what the model received in that request:
    user: Build the app.
    assistant: calls start_build({"target":"app"})
    toolResult: Started build #1 (app). Its result will arrive as a message.
    assistant: The build is running in the background.
    user: How many builds are running?
    assistant: calls build_status({})
    toolResult: 1 build running
    assistant: One build is running.
    custom(build_result): Build #1 (app) succeeded: 0 errors
    user: How did the build go?
    custom(build_watch_status): [build-watch] 0 builds running
```

### 消息什么时候进入会话

这取决于调用时 Agent 是否正在运行，以及 `options`：

| 调用时的状态 | `options` | 结果 |
| --- | --- | --- |
| 空闲 | 不给 | 消息立刻写进会话。不发起模型请求，模型在下一次提问时看到它 |
| 空闲 | `{ triggerTurn: true }` | 消息写进会话，然后请宿主开始一次运行，让模型立刻回应。这需要宿主提供“继续运行”的动作（`resumeTurn`）；宿主没有提供时，消息照常写入，但不会开始运行，也没有报错 |
| 正在运行 | 不给，或 `{ deliverAs: "steer" }` | 消息排队，在当前这一轮结束后写入，模型随即再回复一次。运行在此之前被取消时，消息留在队列里 |
| 正在运行 | `{ deliverAs: "followUp" }` | 消息排队，等这次运行本来要结束时再写入，运行因此继续，模型再回复一次 |
| 正在运行 | `{ triggerTurn: false }` | 消息在当前这一轮结束后写入，不为它多发一次请求 |
| 任何时候 | `{ deliverAs: "nextTurn" }` | 消息先留着，等下一次运行开始时（用户下一次提问，或者宿主的一次继续运行），在那次运行的第一个请求之前写入 |

这里的“一轮”指模型的一次回复加上它调用的工具执行完毕。

“继续运行”（`resumeTurn`）和下一节的“提交一次提问”（`submitPrompt`）是宿主提供给注册表的两个动作。CLI 的交互模式提供了它们，`-p` 单次运行模式不提供。自己写宿主时用 `registry.attachHostActions` 注册：

```ts
registry.attachHostActions({
	resumeTurn: () => void runAndRender(agent.resume()),
	submitPrompt: (content) => void runAndRender(agent.prompt(content)),
});
```

`runAndRender` 代表你的宿主消费事件流的那段代码，和处理用户输入时用的是同一段。

在 `agent_end` 处理器里无条件调用 `sendMessage` 会让运行一次接一次地继续下去，见[事件一览](events.md#容易踩的坑)。

## 发用户消息

`sendUserMessage(content, options?)` 发出的消息和用户自己输入的一样处理：它先经过 `input` 处理器，处理器可以改写它，也可以把它当作已处理而吃掉（这时它不进入会话，模型也不会回复）。没有被吃掉的消息会引起一次模型回复：

- Agent 正在运行时，消息排进队列，`options.deliverAs` 取 `"steer"`（默认）或 `"followUp"`，含义同上表。
- Agent 空闲时，需要宿主提供“提交一次提问”的动作（`submitPrompt`，见上一节）。宿主没有提供时抛 `TauError("no_host")`：`sendUserMessage() while idle requires a host that provides submitPrompt`。
- 一次提问已经开始、循环还没跑起来的时候（也就是这次提问自己触发的 `input`、`before_agent_start` 处理器里）调用会抛 `TauError("busy")`，这时改用 `sendMessage`。运行当中因为插话而触发的 `input` 处理器不在此列，可以调用。

多数扩展用 `sendMessage` 就够了。`sendUserMessage` 用在扩展要替用户发起提问的场合。

## 保存扩展自己的数据

`appendEntry(customType, data)` 往会话日志里追加一条类型为 `custom` 的条目。它不进入模型上下文，也不出现在 `ctx.messages` 里，但会随会话一起保存。之后通过 `ctx.sessionManager` 读回来：

```ts
const mine = ctx.sessionManager
	?.getEntries()
	.filter((entry) => entry.type === "custom" && entry.customType === "my-extension");
```

需要跨重启保留的扩展状态用它保存：恢复会话后，从日志里把自己的条目读出来重建状态。`data` 要能序列化成 JSON。

运行中调用 `appendEntry` 时，条目和别的写入排在同一个队列里，按调用的先后写进日志，不等这一轮结束，所以它落在调用那一刻日志的末尾。在 `tool_call` 处理器或工具的执行函数里调用，条目落在发起工具调用的那条模型回复和这次的工具结果之间；在 `message_end` 处理器里调用，条目落在这条消息之前，因为 `message_end` 在消息写入之前触发。写入失败时怎样见上文[写入是排队完成的](#写入是排队完成的)。

`turn_end`、`agent_before_settle` 处理器返回的 `entries` 也能写同样的条目（`{ type: "custom", customType, data }`）。两条路的区别：

| | `ctx.writer.appendEntry` | `turn_end`、`agent_before_settle` 返回 `entries` |
| --- | --- | --- |
| 写在日志的哪里 | 调用那一刻的末尾 | `turn_end`：这一轮的工具结果之后、下一次请求之前；`agent_before_settle`：运行结束之后 |
| 在哪里能用 | 任何处理器、工具的执行函数、后台工作，Agent 空闲时也能用 | 只在这两个事件的处理器里 |
| 能否写模型看得到的消息 | 不能，那要用 `sendMessage` | 能（`custom_message`），还能同时要求继续 |
| 和别的处理器的关系 | 互不影响 | 后一个处理器返回的 `entries` 整个替换前一个的 |

记录某个时刻发生的事（比如一次被拦下的工具调用），在那个处理器里用 `appendEntry`。按轮汇总，或者要和 `continue` 一起用，用 `turn_end` 的返回值。

## 只影响一次请求

有些内容每次请求都要带上，但不应该留在会话里，比如一行随时变化的状态。往会话里写的话，历史里会积累一串过时的状态。这种情况订阅 `context` 事件：

<!-- snippet: examples/extension/build-watch.ts#status-line -->
```ts
// context runs before every model request with a copy of the conversation (system messages
// left out). What the handler returns is sent with this one request and never stored.
api.on("context", (event, ctx) => {
	const count = running(sessionOf(ctx));
	const status: CustomMessage = {
		role: "custom",
		customType: "build_watch_status",
		content: `[build-watch] ${count} ${count === 1 ? "build" : "builds"} running`,
		display: false,
		timestamp: Date.now(),
	};
	return { messages: [...event.messages, status] };
});
```

`context` 在每次模型请求之前触发。`event.messages` 是当前对话的一份副本（不含系统消息），处理器返回的 `{ messages }` 只用于这一次请求。直接修改 `event.messages`（比如 `push` 一条）效果相同。两种写法都不会改动会话：下一次请求又从会话重新开始，所以处理器每次都要重新加。

这里的消息对象要自己写全 `role: "custom"`、`customType`、`content`、`display` 和 `timestamp`，因为它没有经过 `sendMessage`。

示例里每次请求的最后一条消息都是这行状态，而会话里一条也没有：

```text
  request 2: 4 messages, the last is custom(build_watch_status): [build-watch] 1 build running
```

```text
status lines stored in the session: 0
```

## 别的写入途径

除了 `ctx.writer`，有几个事件的处理器可以通过返回值往会话里加东西，写入由内核在固定的时机完成：

| 事件 | 返回值 | 效果 |
| --- | --- | --- |
| `before_agent_start` | `{ message: { customType, content, … } }` | 在这次运行的第一个模型请求之前，把这条自定义消息写进会话。示例用它补送之前没能写入的构建结果，见[后台任务](background-tasks.md#结果送不回去的情况) |
| `turn_end`、`agent_before_settle` | `{ entries: […] }` | 追加自定义条目或自定义消息，见[事件一览](events.md#追加条目并要求继续) |

## 容易踩的坑

- **把 `api` 留在闭包里用来写会话。** 在不换会话的宿主里它一直能用，换到会换会话的宿主（CLI）就会在用户开第二个会话后抛 `stale_extension`。扩展通常不知道自己会跑在哪种宿主里，所以一律用 `ctx.writer`。
- **写完立刻读 `ctx.messages`。** 空闲时的写入是排队完成的，刚调用完还读不到。
- **在 `context` 处理器里调用 `ctx.writer`。** `context` 每次请求都触发，在里面往会话里写会让会话不断变长。要长期保留的内容写一次；每次都要带的内容用返回值。
- **`context` 处理器抛错会让这次 `prompt()` 失败。** 里面会失败的操作要自己捕获，见[处理器抛错时会怎样](handler-errors.md)。
- **自定义消息对模型来说是用户说的话。** 不要把不该让模型看到的数据放进 `content`，放进 `details` 或者用 `appendEntry`。

## 相关

- [后台任务](background-tasks.md)
- [事件一览](events.md)
- [生命周期](lifecycle.md)
- [处理器抛错时会怎样](handler-errors.md)
- [会话存盘、续接、分支（嵌入方）](../embed/sessions.md)
