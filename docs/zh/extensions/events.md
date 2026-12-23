# 事件一览

扩展通过 `api.on(事件名, 处理器)` 订阅内核在一次提问过程中触发的事件。这一页列出全部内核事件：它们按什么顺序触发、处理器收到什么、返回值有什么效果、多个处理器的结果怎么合并。写处理器之前先在这里确认该订阅哪个事件。

下面这个扩展订阅 `context`，给每次发给模型的请求临时加一行状态，这行文字不写进会话：

<!-- snippet: examples/extension/events-effects.test.ts#context-note -->
```ts
/** Adds one line to every request. The line is never written to the session. */
const buildStatus: Extension = (api) => {
	api.on("context", (event) => ({
		messages: [
			...event.messages,
			{ role: "custom", customType: "status", content: "Build #7 is running.", display: false, timestamp: Date.now() },
		],
	}));
};
```

这一页的每段代码都取自 [`examples/extension/events-effects.test.ts`](../../../examples/extension/events-effects.test.ts)，里面对每个事件的返回值效果各有一条测试。在仓库根目录运行（不需要密钥）：

```bash
node --test examples/extension/events-effects.test.ts
```

## 处理器的形状

```ts
type ExtensionHandler<E, R = undefined> = (event: E, ctx: ExtensionHandlerContext) => Promise<R | void> | R | void;
```

- `event` 是事件对象，`event.type` 等于事件名。
- `ctx` 是扩展上下文：当前 Agent 的只读状态（`ctx.messages`、`ctx.model`、`ctx.signal`、`ctx.sessionManager`），以及写会话用的 `ctx.writer`（见[写会话](session-writes.md)）和登记后台任务用的 `ctx.tasks`（见[后台任务](background-tasks.md)），后两个在处理器里一定有。`ctx` 是当前 Agent 的实时视图，不是为这次调用拍的快照。
- 返回 `undefined`（或者不返回）表示“没有意见”。只有下文“返回值的效果”表里列出的事件才读返回值，其余事件是通知，返回值被忽略。
- 处理器可以是异步的。一个事件触发时，内核按订阅顺序逐个等待它的处理器完成，再继续运行，所以一个慢的处理器会拖住整次运行。订阅顺序等于扩展的加载顺序，同一个扩展内等于调用 `api.on` 的顺序。例外是 `tool_execution_update`：工具不等它的处理器，工具连续报告几次进度时，这几次的处理器可能同时在运行（都会在 `tool_execution_end` 之前跑完）。
- `api.on` 返回一个取消订阅的函数。初始化结束之后也可以调用 `api.on`，新的处理器排在列表末尾。

事件名和事件对象的类型来自 `ExtensionEventMap`，写错事件名在类型检查时就会报错。

## 一次提问里的顺序

下文用到三个层次的词：

| 词 | 含义 | 边界 |
| --- | --- | --- |
| 提问 | 宿主的一次 `agent.prompt()` 调用，从调用到它返回的事件流结束 | `input` 到 `agent_settled` |
| 运行 | 提问里连续工作的一段。多数提问只有一次运行；运行结束时还有排队的消息或者有扩展要求继续，同一次提问里会接着开始下一次运行 | `agent_start` 到 `agent_end` |
| 轮 | 运行里的一步：向模型发一次请求，加上这次回复引出的工具调用 | `turn_start` 到 `turn_end` |

[`examples/extension/events-trace.ts`](../../../examples/extension/events-trace.ts) 里的扩展订阅了全部内核事件，把每个事件打印成一行。脚本让模型先调用一次工具 `clock`、再回答，下面是它的实际输出。缩进的 `host:` 行是宿主的 `for await` 循环在同一时刻收到的事件，放在这里只为对照，两套事件的区别见[扩展事件和宿主事件](#扩展事件和宿主事件)。

```text
session_start (startup)
input
before_agent_start
message_start (user)
message_end (user)
agent_start
turn_start (turn 0)
context
context_with_system
prepare_request (turn 0)
message_start (assistant)
message_update (tool_call)
message_end (assistant)
    host: assistant_message
tool_call (clock)
    host: tool_start
before_tool_execution (clock)
tool_execution_start (clock)
tool_execution_update (clock)
tool_execution_end (clock)
tool_result (clock)
    host: tool_update
message_start (toolResult)
message_end (toolResult)
    host: tool_result
turn_end (turn 0)
turn_start (turn 1)
context
context_with_system
prepare_request (turn 1)
message_start (assistant)
message_update (text_delta)
    host: text_delta
message_end (assistant)
    host: assistant_message
turn_end (turn 1)
agent_end
    host: agent_end
agent_before_settle
agent_settled
    host: agent_settled
session_info_changed
session_shutdown (quit)
```

从这份输出可以读出几条规则：

- `input` 和 `before_agent_start` 在用户消息进入会话之前触发，`agent_start` 在之后。
- 每一轮以 `turn_start` 开始、`turn_end` 结束。在 `turn_start` 处理器里、发出请求之前取消的那一轮例外，它没有 `turn_end`。模型调用了工具，内核通常会带着工具结果开始下一轮。不开始下一轮的情况有三种：这一批工具结果全都带 `terminate`（见下文 `tool_call` 的返回值），宿主给 Agent 配的 `finishTurn` 决定结束，或者运行被取消。
- `message_start` 和 `message_end` 对写入会话的每一条消息都触发：用户消息、扩展发的自定义消息（Agent 空闲时发的也算）、模型回复、工具结果。用 `event.message.role` 区分。只有模型回复在两者之间有 `message_update`。宿主用 `agent.appendMessage()` 写入的消息不触发这两个事件。
- `agent_end` 在 `agent_before_settle` 之前。`agent_settled` 是最后一个，一次提问触发一次。`input` 处理器把输入标成已处理时运行根本没有开始，不触发 `agent_start`、`agent_end`，只触发 `agent_settled`。
- `session_start`、`session_shutdown` 不是内核自己触发的，示例里是宿主代码调用 `registry.notifySessionStart()` 和 `registry.notifySessionShutdown()` 触发的。见[生命周期](lifecycle.md)。

一次回复里有多个工具调用时，默认是并行方式：内核先按顺序对每个调用依次触发 `tool_call`、`before_tool_execution`、`tool_execution_start`，然后这些工具同时执行（`tool_execution_update`、`tool_execution_end`、`tool_result` 按各自完成的先后触发），最后按调用顺序把结果逐条写入会话（`message_start`、`message_end`）。这一批里只要有一个工具标了 `effects: { exclusive: true }`，或者宿主把 Agent 配成串行执行，整批就改为逐个处理：一个调用从 `tool_call` 走到结果写入会话，才轮到下一个。

## 每个事件什么时候触发、带什么字段

按触发顺序排列。“字段”一列不含 `type`。

| 事件 | 什么时候触发 | 事件对象的字段 |
| --- | --- | --- |
| `input` | 用户输入到达，写入会话之前。`agent.prompt()`、运行中的 `agent.steer()` 和 `agent.followUp()`、扩展的 `sendUserMessage()` 都会触发 | `text`；`images`（有图片时）；`source`：`"interactive"` 或 `"extension"`；`streamingBehavior`：运行中排队的输入是 `"steer"` 或 `"followUp"`，新的提问没有这个字段 |
| `before_agent_start` | 每次提问一次，在用户消息写入会话之前 | `prompt`：输入的文字；`systemPrompt`：当前的系统提示词（前一个处理器改过的话是改后的） |
| `agent_start` | 一次运行开始。一次提问通常只有一次运行；运行结束时还有排队的消息，或者 `agent_before_settle` 要求继续，就在同一次提问里再开始一次运行，再触发一次 | 无 |
| `turn_start` | 每一轮开始，在排队的消息写入会话和发出请求之前 | `turnIndex`：从 0 开始；失败后重跑的那一轮沿用原来的编号；`timestamp` |
| `context` | 每次请求之前 | `messages`：即将发送的对话，不含系统消息。是一份副本，可以原地修改 |
| `context_with_system` | 每次请求之前，在全部 `context` 处理器之后 | `messages`：这次请求的全部消息，含开头的系统消息（系统提示词和工具声明在里面） |
| `prepare_request` | 每次请求之前，在上面两个之后 | `turnIndex`；`transport`、`model`：这次请求要去的模型通道和模型；`signal` |
| `message_start` | 一条消息开始。模型回复在流式输出开始时触发，此时 `content` 为空、`stopReason` 是 `"pending"`；其他消息紧挨着 `message_end` 触发 | `message` |
| `message_update` | 模型回复流式输出的每个增量 | `message`：到目前为止的回复；`event`：这次的增量，`event.type` 是 `text_delta`、`reasoning_delta`、`tool_call_delta` 或 `tool_call` |
| `message_end` | 一条消息定稿，写入会话之前 | `message` |
| `tool_call` | 模型发起的工具调用，在参数校验之前。未知的工具名和解析不了的参数不会走到这里 | `toolCallId`、`toolName`；`input`：参数，可以原地修改；`effects`：工具的影响声明；`parentToolCallId`：这个调用由另一个工具发起时才有 |
| `before_tool_execution` | 全部 `tool_call` 处理器跑完、参数校验通过之后，工具执行之前。审批就做在这里 | `toolCallId`、`toolName`；`input`：最终参数，已冻结；`tool`：注册的工具对象；`call`：`tool_call` 处理器看到的那个事件对象；`signal`；`parentToolCallId`；`inherited`：父 Agent 的注册表替子代理的调用运行这个事件时为 `true` |
| `tool_execution_start` | 工具即将执行。被拦下的调用没有这个事件 | `toolCallId`、`toolName`、`args`、`parentToolCallId` |
| `tool_execution_update` | 工具通过 `onUpdate` 报告了一段进度 | `toolCallId`、`toolName`、`args`、`partialOutput`；`stream`：`"stdout"` 或 `"stderr"`；`parentToolCallId` |
| `tool_execution_end` | 工具的 `execute` 返回或抛错 | `toolCallId`、`toolName`；`result`：工具返回的结果；`durationMs`；`parentToolCallId` |
| `tool_result` | 工具执行之后，结果写入会话之前。被拦下的调用没有这个事件 | `toolCallId`、`toolName`、`input`、`content`、`isError`；`effects`：工具的影响声明；`details`、`usage`、`structuredContent`（工具给了才有）；`parentToolCallId` |
| `turn_end` | 一轮结束：这一轮的工具结果都已写入会话。请求失败的那一轮也触发 | `turnIndex`；`message`：这一轮的模型回复；`toolResults`；`messageEntryId`、`toolResultEntryIds`：它们在会话日志里的条目编号；`outcome`：`"completed"`、`"error"` 或 `"aborted"`；`failure`：模型通道抛出的错误（请求失败时）；`entries`、`continue`：前面的处理器已经给出的结果 |
| `agent_end` | 一次运行结束，包括失败、取消和抛错 | `messages`：整个对话；`error`：`prompt()` 即将抛出的错误，运行因抛错而结束时才有 |
| `agent_before_settle` | `agent_end` 之后、没有排队的消息时。被取消的运行不触发 | `outcome`；`entries`、`continue`：含义同 `turn_end` |
| `agent_settled` | 提问彻底结束，Agent 回到空闲。每次提问一次，`input` 返回 `handled` 的提问也触发。例外是 `input`、`before_agent_start` 处理器抛错，或者用户消息没能写入会话：运行没有开始，不触发 | `aborted`：运行是否因为取消而停下；`error`：同 `agent_end` |

下面四个事件不属于某次提问：

| 事件 | 什么时候触发 | 事件对象的字段 |
| --- | --- | --- |
| `session_start` | 宿主调用 `registry.notifySessionStart(reason, ctx)` | `reason`：`"startup"`、`"resume"` 或 `"reload"` |
| `session_shutdown` | 宿主调用 `registry.notifySessionShutdown("quit", ctx)` | `reason`：`"quit"` |
| `session_info_changed` | 会话名写入之后（`agent.setSessionName()`、`api.setSessionName()`、`ctx.writer.setSessionName()`） | `name` |
| `model_select` | 扩展调用 `api.setModel()` 或 `ctx.writer.setModel()` 时。切换之前触发一次，`phase` 是 `"before"`；没有处理器取消的话执行切换，之后再触发一次，`phase` 是 `"after"`。被取消时没有 `"after"`。宿主直接调用 `agent.setModel()` 不触发 | `phase`；`currentModel`：切换前的模型；`requestedModel`：请求切换到的模型；`selectedModel`：处理器改写之后的模型 |

请求失败、取消时的顺序：

- 模型通道返回的流在读取过程中出错（网络断开、服务返回错误等），`prompt()` 不会抛出。那一轮以一条 `stopReason` 为 `"error"` 的回复结束，照常经过 `message_end`、`turn_end`（`outcome` 是 `"error"`，带 `failure`）、`agent_end`、`agent_before_settle`、`agent_settled`。
- 模型通道函数在返回流之前就同步抛错时，异常从 `prompt()` 抛出。抛出之前照常触发 `agent_end`、`agent_settled`，两者都带 `error`；没有这一轮的 `turn_end`。用户消息留在会话里。`scriptedTransport` 的剧本用完就属于这种情况。超过轮次上限（`max_turns`）时同样触发带 `error` 的 `agent_end` 和 `agent_settled`。
- 取消的运行以 `agent_end`、`agent_settled`（`aborted` 为 `true`）结束，跳过 `agent_before_settle`。宿主提前退出 `for await` 等同于取消：流出一半的回复以 `stopReason` 为 `"aborted"` 写入会话，扩展照常收到 `turn_end`、`agent_end`、`agent_settled`。
- `aborted` 说的是运行因为取消而停下，不是最后一条回复被截断。不理会取消信号的模型通道可能把回复完整交回来，这时回复的 `stopReason` 是 `"stop"`，`aborted` 仍是 `true`。

## 返回值的效果

这张表里没有的事件都是通知，返回值被忽略。“多个处理器”一列说明几个处理器都返回了结果时怎么合并。

| 事件 | 可以返回 | 效果 | 多个处理器 |
| --- | --- | --- | --- |
| `input` | `{ action: "transform", text, images? }` | 用新的文字（和图片）代替输入 | 依次改写，后一个看到前一个改过的文字 |
| | `{ action: "handled" }` | 输入到此为止：不写入会话、不请求模型。`prompt()` 给宿主产出 `agent_end`、`agent_settled` 就结束；扩展的 `agent_settled` 处理器照常运行，`agent_start`、`agent_end` 的不运行。运行中的插话和后续消息被接管时，只是那条消息不进队列 | 第一个返回 `handled` 的生效，后面的处理器不再运行 |
| | `{ action: "continue" }` | 同不返回 | |
| `before_agent_start` | `{ systemPrompt }` | 替换这次提问的系统提示词，改后的提示词会记入会话 | 依次替换，后一个从 `event.systemPrompt` 看到前一个的结果 |
| | `{ message: { customType, content, display?, details? } }` | 在用户消息之前往会话里写一条自定义消息，模型能看到 | 每个处理器的消息都写入，按处理器顺序 |
| `context` | `{ messages }`，或者原地修改 `event.messages` | 只改这一次请求发给模型的对话，不改会话 | 依次改写，后一个看到前一个的结果 |
| `context_with_system` | `{ messages }`，或者原地修改 | 同上，但能看到和修改系统消息。内核不再像对 `context` 那样补回系统消息：删掉了开头的系统消息会被报告为错误，请求仍按返回的内容发出。在这之后内核只再做一步，去掉被工具隐藏的工具声明 | 依次改写 |
| `prepare_request` | `{ transport?, model? }` | 只把这一次请求发往另一个模型通道或另一个模型。Agent 自己的模型不变，下一次请求重新从它开始 | 依次覆盖，后一个从事件对象看到前一个的选择 |
| `message_end` | `{ message }` | 用返回的消息代替原消息写入会话。`role` 必须和原消息相同，否则被忽略 | 依次替换 |
| `tool_call` | 原地修改 `event.input` | 改写工具参数。改后的参数再做校验，然后交给工具 | 依次修改同一个对象 |
| | `{ block: true, reason?, terminate? }` | 工具不执行，`reason` 原样成为模型收到的错误结果。`terminate: true` 表示希望这批工具调用结束后不再请求模型，同一批的每个结果都这样要求才生效 | 第一个拦截的生效，后面的处理器不再运行 |
| `before_tool_execution` | `{ block: true, reason? }` | 工具不执行，`reason` 原样成为模型收到的错误结果 | 第一个拦截的生效 |
| `tool_result` | `{ content?, details?, structuredContent?, isError?, usage? }` | 用返回的字段覆盖工具结果，没返回的字段保持原样。只换 `content` 而没给 `structuredContent` 时，原来的 `structuredContent` 被丢弃 | 依次覆盖，后一个从事件对象看到前一个改过的结果 |
| `turn_end`、`agent_before_settle` | `{ entries? }` | 往会话里追加条目。`entries` 是整个列表的替换值 | 后一个返回的 `entries` 整个替换前一个的；要保留前面的，从 `event.entries` 开始追加 |
| | `{ continue? }` | `true` 表示要求再请求一次模型 | 最后一个给出 `continue` 的处理器决定；`event.continue` 是目前的值 |
| `model_select`（`before`） | `{ cancel: true, reason? }` | 不切换，也不再触发 `after`。`setModel()` 返回的 Promise 兑现为 `false`（要 `await` 之后再判断） | 第一个取消的生效 |
| | `{ model }` | 改成切换到另一个模型 | 依次改写，后一个看到 `event.selectedModel` |

`tool_call` 和 `before_tool_execution` 的返回值会被检查：必须是 `undefined`、`null` 或一个对象，对象里出现的 `block`、`terminate` 必须是布尔值，`reason` 必须是字符串。通不过检查按处理器抛错处理，这次调用被拦下。字段可以不写：`{}` 和 `{ block: false }` 等同于不返回；`{ block: true }` 不带 `reason` 时，两个事件用的都是默认文案 `Tool call blocked by extension`。

### 改写参数和拦截工具调用

<!-- snippet: examples/extension/events-effects.test.ts#tool-call-guard -->
```ts
/** Rewrites the arguments of `echo` calls and refuses empty ones. */
const echoGuard: Extension = (api) => {
	api.on("tool_call", (event) => {
		if (event.toolName !== "echo" || typeof event.input.text !== "string") return undefined;
		// Rewrite arguments by editing event.input in place; a returned value cannot change them.
		event.input.text = event.input.text.trim();
		// Block the call: the tool does not run and the model reads the reason as an error result.
		if (event.input.text === "") return { block: true, reason: "echo needs some text" };
		return undefined;
	});
};
```

`tool_call` 和 `before_tool_execution` 都能拦截，区别在时机。`tool_call` 在参数校验之前，能改参数。`before_tool_execution` 看到的是校验过、不会再变的最终参数，适合做“这个调用允不允许”的判断。被拦下的调用不触发 `tool_execution_*` 和 `tool_result`，但它的错误结果仍作为一条工具结果消息经过 `message_start`、`message_end` 写入会话。

### 改写工具结果

<!-- snippet: examples/extension/events-effects.test.ts#tool-result-redact -->
```ts
/** Hides a word in every successful tool output before the model reads it. */
const redact: Extension = (api) => {
	api.on("tool_result", (event) => {
		if (event.isError) return undefined;
		const text = event.content.map((block) => (block.type === "text" ? block.text : "")).join("");
		if (!text.includes("hunter2")) return undefined;
		// Only the fields returned are replaced; the others stay as the tool left them.
		return { content: [{ type: "text", text: text.replaceAll("hunter2", "[redacted]") }] };
	});
};
```

### 追加条目并要求继续

<!-- snippet: examples/extension/events-effects.test.ts#turn-end-continue -->
```ts
/** After the first answer, appends a hidden message and asks the model for one more request. */
const secondLook: Extension = (api) => {
	let asked = false;
	// Once per prompt. agent_start would also reset it at each further run of the same prompt.
	api.on("before_agent_start", () => {
		asked = false;
	});
	api.on("turn_end", (event) => {
		if (asked || event.outcome !== "completed" || event.toolResults.length > 0) return undefined;
		asked = true;
		return {
			// `entries` replaces the list: start from event.entries to keep what earlier handlers drafted.
			entries: [
				...event.entries,
				{ type: "custom_message", customType: "second-look", content: "Check the answer once more.", display: false },
			],
			continue: true,
		};
	});
};
```

`entries` 里的每一项是下面两种之一：

| 形状 | 写入会话的内容 |
| --- | --- |
| `{ type: "custom", customType, data? }` | 一条模型看不到的扩展数据条目 |
| `{ type: "custom_message", customType, content, display?, details? }` | 一条模型能看到的自定义消息。宿主会收到对应的 `user_message` 事件 |

`continue: true` 不是总会生效：

- 取消的那一轮（`outcome` 是 `"aborted"`）不继续。
- 正常结束的一轮：只有模型有新内容可回应时才继续，也就是对话的最后一条不是模型回复（比如这次追加了一条 `custom_message`），或者有排队的消息。否则请求被拒绝，并作为一条 `turn_end` 错误报告给宿主。
- 失败的一轮（`outcome` 是 `"error"`）：重跑会原样再发一次刚失败的请求时，这个要求被拒绝并报告。往会话里追加一条 `custom_message`，或者先把失败的回复从对话里拿掉，都会让它重跑。[重试扩展](built-in.md#yophontau-ext-retry)用的是后一种，表示确实要把同一个请求再发一次。
- 宿主给 Agent 配了 `finishTurn`，并且它对这一轮返回了 `{ action: "end" }`：运行在 `turn_end` 之后结束，`continue: true` 不生效，并作为一条 `turn_end` 错误报告给宿主。处理器返回的 `entries` 照常写入。

“拿掉”的写法是 `await ctx.appendContextEdit(event.messageEntryId, null)`。会话日志里的每条消息有一个条目编号，`event.messageEntryId` 是这一轮回复的编号。`appendContextEdit(编号, null)` 往日志里追加一条记录，从此发给模型的上下文不再包含那条消息；日志里的原消息还在，没有被删除。

失败和被取消的回复不管在不在对话里，内核组请求时都会去掉，任何模型通道都收不到。所以追加一条 `custom_message` 让失败的一轮重跑时，下一次请求里有这条消息，没有那条失败的回复。

`turn_end` 和 `agent_before_settle` 都能要求继续，用途不同：

- `turn_end` 在每一轮之后触发，适合针对这一轮的回复做事，像上面的 `secondLook`。这一轮有工具结果时（结果没有全部要求 `terminate`），内核本来就会带着结果再请求一次，`continue` 在这里不起作用。
- 要保证运行结束之前模型再回应一次，用 `agent_before_settle`。它在运行本来要结束、也没有排队的消息时触发；宿主的 `finishTurn` 结束了运行时它照样触发，`continue: true` 照样生效。它要求的继续是同一次提问里的一次新运行，会再触发 `agent_start`。

## 容易踩的坑

- **在 `agent_end` 里无条件发消息会无限续跑。** 从 `agent_end` 处理器发出的消息会开始下一次运行，下一次运行结束又触发 `agent_end`。发消息前要有一个只成立一次的条件。
- **闭包里的状态跨提问、跨会话。** 上面“要求继续”的例子在 `before_agent_start` 里把 `asked` 复位（每次提问只触发一次），否则它只对第一次提问有效。扩展工厂闭包里的变量属于注册表，换会话也不会重置，见[生命周期](lifecycle.md)。
- **“每次提问只做一次”的标记不要在 `agent_start` 里复位。** `agent_before_settle` 要求继续时会开始一次新运行，再触发 `agent_start`：标记被复位，处理器又要求继续，提问就一直不结束（Agent 的轮数上限 `maxTurnsPerPrompt` 默认不限）。在 `before_agent_start` 里复位。
- **`context` 每次请求都触发。** 它的修改不落盘，下一次请求要重新加。除了循环发出的请求，`ctx.nextRequest()` 在准备请求内容时也会运行 `context` 处理器（传 `{ context: false }` 时不会）。
- **`message_end` 不只对模型回复触发。** 只想处理模型回复时先判断 `event.message.role === "assistant"`。
- **处理器里写会话用 `ctx.writer`，不要用初始化时留下的 `api`。** 换会话之后旧的 `api` 动作会抛 `stale_extension`，见[处理器抛错时会怎样](handler-errors.md#stale_extension-的几种情况)。
- **处理器抛错的后果因事件而异。** 通知类事件的错误被隔离，`context`、`message_end` 这类事件的错误会让 `prompt()` 抛出。完整的表在[处理器抛错时会怎样](handler-errors.md)。

## 自定义事件

内核事件之外，宿主和扩展可以定义自己的事件。定义事件的一方负责触发它，并决定处理器的返回值是什么意思；其他扩展照常用 `api.on` 订阅。

<!-- snippet: examples/extension/events-effects.test.ts#define-event -->
```ts
/** The event's types, added to the kernel's event map so that api.on("deploy_finished", ...) is typed. */
interface DeployFinishedEvent {
	type: "deploy_finished";
	ok: boolean;
}
declare module "@yophon/tau-kernel" {
	interface ExtensionEventMap {
		deploy_finished: { event: DeployFinishedEvent; result: { note?: string } | undefined };
	}
}

/** Owns `deploy_finished`: defines it during setup and dispatches it with the channel it got back. */
function deployEvents(notes: string[]): Extension {
	return (api) => {
		const channel = api.defineEvent("deploy_finished");
		api.on("agent_end", async (_event, ctx) => {
			if (!channel) return;
			// This example dispatches the event twice to show both ways; an owner normally picks one.
			// notify(): every handler runs, results are ignored, a throwing handler is reported.
			await channel.notify({ type: "deploy_finished", ok: true }, ctx);
			// handlers() + guarded(): the owner decides what the results mean.
			for (const handler of channel.handlers()) {
				const result = await channel.guarded(() => handler({ type: "deploy_finished", ok: true }, ctx));
				if (result?.note) notes.push(result.note);
			}
		});
	};
}

/** Another extension subscribes like to any kernel event. */
const deployListener: Extension = (api) => {
	api.on("deploy_finished", (event) => ({ note: event.ok ? "deploy succeeded" : "deploy failed" }));
};
```

- `api.defineEvent(名字)` 只能在初始化期间调用，返回这个事件的通道。名字已经被内核、宿主或另一个扩展占用时返回 `undefined`，并在 `registry.warnings` 里留下一条警告。
- 通道要等扩展加载完成才能用。在初始化函数里直接调用 `notify()`、`handlers()` 或 `guarded()` 会抛错，所以示例把它们放在处理器里。
- 通道有三个方法：`notify(event, ctx)` 逐个运行全部处理器、忽略返回值、隔离抛错；`handlers()` 返回处理器列表的快照，由定义方自己决定怎么调用和合并结果；`guarded(run)` 运行一段代码，抛错时报告给宿主并返回 `undefined`。触发事件有两种写法，只要通知就用 `notify()`，要读返回值就遍历 `handlers()`。示例为了把两种都演示出来，把同一批订阅者调用了两遍，实际使用时选一种。
- 事件的类型通过声明合并加进 `ExtensionEventMap`。声明合并对整个 TypeScript 工程生效，事件名要带上自己的前缀，避免和别的包冲突。
- 订阅一个没人定义的事件名不会报错，因为同一个扩展可能在没有这个事件的宿主里运行。宿主可以用 `registry.undefinedEvents()` 列出这样的名字来发现拼写错误，用 `registry.eventOwner(名字)` 查一个事件是谁定义的。

宿主定义事件的方式是在加载注册表时提供 `HostExtensionPoints.events`，再用 `registry.channel(名字)` 取通道来触发。仓库里各个包定义的事件：

| 包 | 事件 |
| --- | --- |
| `@yophon/tau-ext-retry` | `auto_retry_start`、`auto_retry_end` |
| `@yophon/tau-ext-compaction` | `session_before_compact`、`session_compact`、`session_compact_failed` |
| `@yophon/tau-ext-subagents` | `subagent_start`、`subagent_stop` |
| `@yophon/tau-ext-resources` | `resources_discover` |
| `@yophon/tau-providers` | `before_provider_headers`、`before_provider_request`、`after_provider_response`、`provider_stream_event` |
| `@yophon/tau-sessions` | `session_before_tree`、`session_tree`、`session_before_fork`、`session_before_switch` |
| `@yophon/tau-host-ext` | `user_bash`、`ui_prompt_start`、`ui_prompt_end`、`project_trust`、`command_prompt`、`thinking_level_select` |

这些事件只有在对应的扩展或宿主装上时才会触发。

### 扩展之间的消息总线

不需要返回值、也不需要 `ctx` 的通知，可以用更轻的 `api.events`：一个注册表一条总线，按频道名收发任意数据。

<!-- snippet: examples/extension/events-effects.test.ts#event-bus -->
```ts
/** api.events: plain publish and subscribe between the extensions of one registry, no ctx, no results. */
const publisher: Extension = (api) => {
	api.on("tool_execution_end", (event) => {
		api.events.emit("echo:done", { toolName: event.toolName, isError: event.result.isError === true });
	});
};

function subscriber(seen: unknown[]): Extension {
	return (api) => {
		const off = api.events.on("echo:done", (data) => {
			seen.push(data);
		});
		api.onDispose(off);
	};
}
```

`emit` 同步地按订阅顺序调用处理器；处理器抛错或返回的 Promise 被拒绝时，错误以 `events:<频道名>` 为事件名报告给宿主。初始化期间调用的 `emit` 会等到这个扩展加载成功之后才发出。宿主通过 `registry.events` 使用同一条总线。要给别的扩展提供可调用的接口而不是通知，用[扩展间服务](services.md)。

## 扩展事件和宿主事件

tau 有两套事件，名字有重叠，但不是同一个东西：

| | 扩展事件 | 宿主事件（`AgentEvent`） |
| --- | --- | --- |
| 给谁用 | 扩展 | 嵌入 tau 的宿主程序 |
| 怎么拿到 | `api.on(事件名, 处理器)` | `for await (const event of agent.prompt(...))` |
| 能否改变运行 | 部分事件能（上面的表） | 不能，只读 |
| 内容 | 运行的每一步，含请求发出之前的各个环节 | 宿主显示和记录所需的结果：增量文字、消息、工具结果、结束 |

宿主事件一共十种，和扩展事件的对应关系：

| 宿主事件 | 含义 | 最接近的扩展事件 |
| --- | --- | --- |
| `text_delta`、`reasoning_delta`、`tool_call_delta` | 模型回复的增量 | `message_update` |
| `assistant_message` | 一条模型回复已写入会话 | `message_end`（处理器改写之后的结果） |
| `user_message` | 运行中途有消息进入会话：插话、后续消息、边界处理器追加的自定义消息 | `message_end` |
| `tool_start` | 一个工具调用已经过全部 `tool_call` 处理器和参数校验，还没有经过 `before_tool_execution`（审批）。`input` 是改写之后的参数；在此之前就被拦下或参数不合法的调用也有这个事件，但没有 `input` | 无 |
| `tool_update` | 工具的进度输出 | `tool_execution_update` |
| `tool_result` | 工具结果已写入会话 | `tool_result`、`message_end` 之后的最终结果 |
| `agent_end` | 一次运行结束。一次提问可能有多个 | `agent_end` |
| `agent_settled` | 提问彻底结束。`prompt()` 没有抛错时一定是最后一个事件 | `agent_settled` |

`input`、`before_agent_start`、`turn_start`、`context`、`turn_end` 这些扩展事件没有对应的宿主事件。扩展要把自己的状态告诉宿主，可以在工厂函数的选项里收一个回调（重试扩展的 `onEvent` 就是这样），或者用上面的消息总线。

## 相关

- [第一个扩展](first-extension.md)
- [处理器抛错时会怎样](handler-errors.md)
- [写会话：`ctx.writer`](session-writes.md)
- [生命周期](lifecycle.md)
- [宿主事件与扩展事件总表](../reference/events.md)
