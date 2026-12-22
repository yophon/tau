# 事件总表

这一页列出 tau 的全部事件，用来查名字、字段和返回值。tau 有两套事件，名字有重叠，用途不同：

- **宿主事件**是宿主（嵌入 tau 的程序）读到的 `AgentEvent`。宿主创建 `Agent` 对象，调用 `agent.prompt(输入)` 得到一个事件流，用 `for await` 逐个读出来，用来刷新界面和判断结果。宿主只能读，不能改。
- **扩展事件**是扩展订阅的生命周期事件。扩展是一个函数，加载时收到一个 `api` 对象，用 `api.on(名字, 处理器)` 订阅。处理器在内核里运行，其中一部分事件允许处理器改写内容、拦截工具调用或要求继续运行。

消息和工具结果先经过扩展、再交给宿主，所以宿主在 `assistant_message`、`tool_result` 里看到的是扩展改写之后的内容。工具调用的参数两份都有：`tool_start` 和 `tool_result` 事件里的 `toolCall.arguments` 始终是模型给出的原始参数，`input` 是扩展改写、内核校验之后工具实际使用的参数。

`agent_end`、`agent_settled`、`tool_result` 三个名字在两套事件里都有。前两个只差一个字段：运行因抛错而结束时，扩展收到的那份多一个 `error`，宿主则从 `for await` 收到这个异常；`tool_result` 的字段不一样。查表时先确认查的是哪一套。

## 三个层次：提问、运行、轮

下面的表格反复用到这三个词，结束事件的次数不同就是因为层次不同。

| 词 | 含义 | 边界 |
|---|---|---|
| 提问 | 宿主的一次 `agent.prompt()` 调用，从调用到事件流读完 | 扩展事件 `input` 到 `agent_settled` |
| 运行 | 提问里连续工作的一段。多数提问只有一次运行 | `agent_start` 到 `agent_end` |
| 轮 | 运行里的一步：向模型发一次请求，加上这次回复引出的工具调用 | `turn_start` 到 `turn_end` |

一次运行里可以有很多轮：模型调用了工具、运行中途收到插话或后续消息、`turn_end` 处理器要求继续，都是在同一次运行里再走一轮。同一次提问里出现第二次运行只有两种情况：一次运行结束的那一刻队列里还有消息（比如 `agent_end` 处理器发的），或者 `agent_before_settle` 处理器要求继续。

## 宿主事件

宿主用 `for await` 读事件。下面的函数把一次运行打印到终端，并在事件流读完之后判断结果：

<!-- snippet: examples/loop/main.ts#show -->
```ts
/**
 * Print a run as it happens. The events are for display only: the messages themselves arrive
 * through `append`, also when the run throws or this loop is left early.
 */
async function show(run: AsyncIterable<AgentEvent>): Promise<void> {
	let reply: AssistantMessage | undefined;
	for await (const event of run) {
		if (event.type === "text_delta") process.stdout.write(event.delta);
		else if (event.type === "tool_start") {
			console.log(`[tool] ${event.toolCall.name}(${JSON.stringify(event.toolCall.arguments)})`);
		} else if (event.type === "tool_result") {
			console.log(`[tool ${event.result.isError ? "error" : "result"}] ${toolResultText(event.result)}`);
		} else if (event.type === "assistant_message") {
			reply = event.message;
		}
	}
	// The last reply tells how the run ended. A failed request does not throw: it is a reply with
	// stopReason "error".
	if (reply?.stopReason === "error") console.log(`[failed] ${reply.errorMessage}`);
	else console.log();
}
```

`AgentEvent`、`AssistantMessage` 和 `toolResultText` 都从 `@yophon/tau-kernel` 引入。参数 `run` 是 `agent.prompt(输入)` 或轻量循环 `runLoop(选项)` 的返回值。这个函数取自轻量循环的示例，注释里的 `append` 是 `runLoop()` 的一个选项，和 `Agent` 无关。

`AgentEvent` 定义在 [`agent-core.ts`](../../../packages/kernel/src/agent-core.ts)，一共 10 种。`agent.prompt()`、`agent.resume()` 和 `runLoop()` 产出的都是这个类型。

| 事件 | 字段 | 含义 |
|---|---|---|
| `text_delta` | `delta: string` | 模型回复正文的一段增量 |
| `reasoning_delta` | `delta: string` | 模型思考过程的一段增量 |
| `tool_call_delta` | `index: number`、`name: string`、`argumentsText: string` | 模型正在写一个工具调用。`argumentsText` 是到目前为止的全部参数文本，不是增量；`index` 区分同一条回复里的多个调用 |
| `assistant_message` | `message: AssistantMessage` | 一条模型回复已经写完并存进会话。请求失败时也会有这个事件，`message.stopReason` 是 `"error"` 或 `"aborted"`，`message.errorMessage` 是原因 |
| `user_message` | `message: UserMessage \| CustomMessage` | 运行中途有一条消息进入了对话：插话（`steer`）、后续消息（`followUp`）、扩展在运行中用 `sendMessage()` 或 `trySendMessage()` 排队送达的自定义消息、`turn_end` 和 `agent_before_settle` 处理器追加的自定义消息。不产出这个事件的有：`prompt()` 自己的输入、`before_agent_start` 处理器注入的消息、用 `deliverAs: "nextTurn"` 或 `triggerTurn: false` 暂存后直接写入的自定义消息 |
| `tool_start` | `toolCall: ToolCall`、`input?: Readonly<Record<string, unknown>>` | 一个工具调用即将交给审批。扩展的 `tool_call` 处理器和参数校验已经跑完，`input` 是工具将要使用的参数。在这一步之前就被拦下、工具不存在或参数不合法的调用也有这个事件，但没有 `input` |
| `tool_update` | `toolCall: ToolCall`、`partialOutput: string`、`stream?: "stdout" \| "stderr"` | 工具执行中途报告的一段输出 |
| `tool_result` | `toolCall: ToolCall`、`result: ToolResult`、`input?: Readonly<Record<string, unknown>>`、`durationMs?: number` | 一个工具调用的结果已经存进会话。被拦截、参数不合法、执行出错的调用也有结果，`result.isError` 为 `true`。`input` 同 `tool_start`。`durationMs` 是工具 `execute` 本身用的毫秒数，不含之前的扩展拦截、参数校验和等用户回答审批的时间；执行过的调用（包括执行出错的）才有这个字段，没有执行的调用（被拦下、被拒绝、参数不合法、取消时还没开始）没有 |
| `agent_end` | `messages: readonly AgentMessage[]` | 一次运行结束，`messages` 是此刻的完整对话。一次提问有几次运行就有几个 |
| `agent_settled` | `aborted: boolean` | 这次提问彻底结束，Agent 回到空闲。`prompt()` 和 `resume()` 只要没有抛错，最后一个事件一定是它，而且只有一个。`aborted` 表示运行因为取消而停下，不表示最后一条回复被截断：不理会取消信号的模型通道仍可能交回完整的回复 |

读这张表时要注意四点：

- **判断一次提问的最终结果**：在循环里记下最后一个 `assistant_message`，事件流读完之后看它的 `stopReason`；是否被取消看 `agent_settled.aborted`。上面的 `show` 就是这样做的。不要在收到出错的 `assistant_message` 时就下结论：装了重试扩展时，一次可重试的失败会先作为出错的回复到达宿主，随后这一轮被重新执行，后面的回复会取代它。也不要看 `agent_end.messages` 的最后一条：它可能是工具结果或自定义消息，一次提问也可能有多个 `agent_end`。见[失败时怎么办](../embed/errors.md)。
- **提问抛出异常时**（比如超过轮次上限的 `max_turns`），异常从 `for await` 抛出，宿主收不到抛出的那次运行的 `agent_end`，也收不到这次提问的 `agent_settled`。同一次提问里在它之前已经结束的运行，它们的 `agent_end` 宿主已经收到了。
- **新的提问被扩展接管时**（`input` 处理器对 `prompt()` 的输入返回 `{ action: "handled" }`），不会请求模型，宿主依次收到 `agent_end` 和 `agent_settled`，对话不变。运行中的插话和后续消息被接管时只是那条消息不进队列，正在进行的运行不受影响。
- **`tool_start` 不代表工具已经在执行**：它之后调用还要经过审批，有并发上限时还要排队；被拦下的调用也有它。所以也不要用 `tool_start` 到 `tool_result` 的间隔给工具计时，这段时间包括等用户回答审批的时间；工具本身的耗时读 `tool_result` 的 `durationMs`。

### 轻量循环的事件

`runLoop()`（`@yophon/tau-kernel/loop`）产出同样的 `AgentEvent`，以 `agent_end` 和 `agent_settled` 结尾。和 `Agent` 的差别：

- 轻量循环没有插话队列和扩展，所以不会产出 `user_message`，也没有任何扩展事件。
- `agent_end` 的 `messages` 是整段历史的冻结副本。
- 运行抛错或者宿主提前退出 `for await` 时没有 `agent_end`。要拿到每一条消息，用 `append` 回调，不要依赖事件；提前退出时流出一半的回复也会以 `stopReason` 为 `"aborted"` 交给它。见[轻量循环](../embed/loop.md)。

### 扩展包交给宿主的事件

重试和压缩不在内核里，它们的进度不走 `AgentEvent`，而是通过各自选项里的 `onEvent` 回调交给宿主。回调在循环内部被调用，和 `AgentEvent` 按发生的先后排列。

`createRetry()` 和 `createCompaction()` 返回的都是一个带 `extension` 成员的对象，交给注册表的是这个成员：`ExtensionRegistry.load([retry.extension])`。

重试扩展 `createRetry({ onEvent })`（`@yophon/tau-ext-retry`）：

| 事件 | 字段 | 含义 |
|---|---|---|
| `auto_retry_start` | `attempt`、`maxAttempts`、`delayMs`、`errorMessage` | 一次请求失败，准备等待 `delayMs` 毫秒后重试。`attempt` 从 1 开始 |
| `auto_retry_end` | `success: boolean`、`attempt`、`finalError?: string` | 一轮重试结束：重试后成功、被取消，或者次数用完；服务要求等待太久而没有重试时 `attempt` 是 0 |

不是每次失败都会重试，条件见[重试与压缩](../embed/reliability.md)。

压缩扩展 `createCompaction({ onEvent })`（`@yophon/tau-ext-compaction`）：

| 事件 | 字段 | 含义 |
|---|---|---|
| `compaction` | `result: CompactionResult`、`reason?` | 一次压缩完成 |
| `compaction_failed` | `reason`、`errorMessage?`、`aborted: boolean` | 一次压缩失败或被取消 |
| `summarization_retry_scheduled` | `attempt`、`maxAttempts`、`delayMs`、`errorMessage` | 写摘要的请求失败，准备重试 |
| `summarization_retry_attempt_start` | `source: "compaction" \| "branchSummary"`、`reason?` | 摘要请求的一次重试开始 |
| `summarization_retry_finished` | 无 | 摘要请求的重试结束 |

`reason` 是 `"manual"`、`"threshold"`（上下文接近上限）或 `"overflow"`（请求因上下文超限失败后的恢复）。

`createCompaction({ onEvent })` 收到的是循环自己发起的压缩（接近上限、排了队的请求、超限后的恢复）。手动调用 `compaction.compact(agent, { onEvent })` 时，这次压缩的事件交给这里传的 `onEvent`，结果同时通过返回值和抛出的异常交付。分支摘要 `compaction.summarizer(agent, { onEvent })` 不是压缩，它的 `onEvent` 只会收到三个 `summarization_retry_*` 事件。

子代理扩展（`@yophon/tau-ext-subagents`）的 `runSubagent` 选项里也有 `onEvent`，收到的是子 Agent 自己的 `AgentEvent`。

## 扩展事件

扩展在初始化函数里订阅事件。处理器收到事件对象和上下文 `ctx`：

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

处理器影响运行有两种方式。一是返回值：返回 `undefined`（或者不返回）表示没有意见，下表“返回值”一列写“无”的事件只用来观察，返回什么都被忽略。二是原地修改事件对象：`tool_call` 的 `event.input`、`context` 的 `event.messages`、`before_provider_headers` 的 `event.headers` 可以直接改，改了就生效，和返回值无关。上面的例子两种都用了。

下面只列名字、触发时机和返回值类型。每个事件的字段、多个处理器的结果怎么合并、先后顺序，见[扩展事件一览](../extensions/events.md)；处理器抛错时的行为见[处理器抛错](../extensions/handler-errors.md)。

### 内核事件

定义在 [`extension-events.ts`](../../../packages/kernel/src/extension-events.ts)，一共 24 个。

| 事件 | 触发时机 | 返回值 |
|---|---|---|
| `input` | 用户输入到达，还没有写进对话或进入队列。`agent.prompt()`、运行中的 `agent.steer()` 和 `agent.followUp()`、扩展的 `sendUserMessage()` 都触发 | `{ action: "continue" }`、`{ action: "transform", text, images? }` 或 `{ action: "handled" }` |
| `before_agent_start` | `prompt()` 的输入没有被 `input` 处理器接管时一次，在用户消息写入会话之前；`agent.resume()` 也触发一次（它没有 `input`） | `{ systemPrompt?, message? }` |
| `agent_start` | 一次运行开始 | 无 |
| `turn_start` | 每一轮开始 | 无 |
| `context` | 每次请求模型之前，带即将发送的对话（不含系统消息） | `{ messages? }`，也可以原地改 `event.messages` |
| `context_with_system` | 所有 `context` 处理器之后，带含系统消息的完整内容 | `{ messages? }` |
| `prepare_request` | 每次请求一次，在上面两个事件之后 | `{ transport?, model? }`，只影响这一次请求 |
| `message_start` | 每条写入会话的消息各一次：用户消息、自定义消息、工具结果（紧接着是它的 `message_end`），以及模型回复（在向模型通道发出请求之前，此时回复还是空的） | 无 |
| `message_update` | 模型回复流式输出的每个增量：正文、思考、工具调用。最终消息到达时不触发 | 无 |
| `message_end` | 每条消息定稿、写入会话之前 | `{ message? }`，替换这条消息，角色必须相同 |
| `tool_call` | 模型发起的工具调用，在参数校验之前 | `{ block?, reason?, terminate? }`；改参数要原地改 `event.input` |
| `before_tool_execution` | 全部 `tool_call` 处理器跑完、参数通过校验之后，工具执行之前 | `{ block?, reason? }`；权限扩展在这里做审批 |
| `tool_execution_start` | 调用通过了拦截和校验，即将执行。被拦下的调用没有这个事件 | 无 |
| `tool_execution_update` | 工具报告中途输出 | 无 |
| `tool_execution_end` | 工具的 `execute` 返回或抛错，结果还没进入对话 | 无 |
| `tool_result` | 工具执行之后，结果写入会话之前。被拦下的调用没有这个事件 | `{ content?, details?, structuredContent?, isError?, usage? }` |
| `turn_end` | 每一轮结束，这一轮的工具结果都已写入会话。请求失败的那一轮也触发 | `{ entries?, continue? }` |
| `agent_end` | 一次运行结束，包括失败、取消和抛错。因抛错而结束时带 `error` | 无 |
| `agent_before_settle` | `agent_end` 之后、没有排队的消息时。被取消的运行不触发 | `{ entries?, continue? }` |
| `agent_settled` | 提问彻底结束，Agent 空闲。每次提问一次，被 `input` 处理器接管的也算；因抛错而结束时带 `error`。提问在运行开始之前就抛错（例如 `input` 处理器抛错）时不触发 | 无 |
| `model_select` | 扩展调用 `api.setModel()` 时；宿主调用 `registry.runModelSelectBefore()` 和 `registry.notifyModelSelected()` 时。`event.phase` 是 `"before"` 或 `"after"` | `{ cancel?, reason?, model? }`，只在 `before` 阶段有效 |
| `session_start` | 宿主调用 `registry.notifySessionStart(reason, ctx)` 时 | 无 |
| `session_shutdown` | 宿主调用 `registry.notifySessionShutdown(reason, ctx)` 时 | 无 |
| `session_info_changed` | 会话名称变更之后 | 无 |

几条容易看错的地方：

- **`message_start` 和 `message_end` 不只对模型回复触发。** 写入会话的每条消息都经过它们，用 `event.message.role` 区分。Agent 空闲时扩展用 `sendMessage()` 或 `trySendMessage()` 发的自定义消息也经过它们。宿主用 `agent.appendMessage()` 写入的消息不触发这两个事件。
- **`terminate` 只和 `block: true` 一起有效**，意思是希望这批工具调用之后不再请求模型。同一批的每个结果都这样要求，运行才会在这一批之后结束。
- **`tool_execution_start` 不等于工具已经开始跑。** 一条回复里有多个工具调用时，内核先对每个调用依次做完拦截、校验并发出这个事件，然后才让它们同时执行。配置了并发上限时调用还要排队；运行在这期间被取消的话，`execute` 可能根本没有被调用。
- **`continue: true` 不保证会继续。** 被取消的那一轮不继续。正常结束的一轮只有在模型有新内容可回应（对话的最后一条不是模型回复，或者有排队的消息）时才继续。失败的一轮在重跑会原样再发一次刚失败的请求时不重跑：先追加一条消息，或者把失败的回复从对话里拿掉。宿主的 `finishTurn` 结束了运行时也不继续。不满足条件的要求被忽略，并作为一条错误报告给宿主（被取消的那一轮不报告）。
- **`session_start` 和 `session_shutdown` 不是内核自动发出的。** 命令行程序会发；自己嵌入时要由宿主调用上表里的方法，否则依赖这两个事件的扩展收不到通知。见[扩展的生命周期](../extensions/lifecycle.md)。
- **宿主直接调用 `agent.setModel()` 不触发 `model_select`。**

### 各包追加的事件

内核之外的包用 `api.defineEvent(名字)` 定义自己的事件，其他扩展照常用 `api.on` 订阅。

运行时可以订阅任何名字：定义事件的扩展没有加载时，订阅不会报错，只是永远不触发。`registry.undefinedEvents()` 列出有人订阅但没人定义的名字，用来排查拼写错误。在 TypeScript 里，`api.on` 的事件名必须是 `ExtensionEventMap` 里声明过的：下表各包的事件在引入那个包之后就有类型；自己定义的事件要先用声明合并加进 `ExtensionEventMap`，写法见[扩展事件一览](../extensions/events.md#自定义事件)。

| 事件 | 定义它的包 | 触发时机 | 返回值 |
|---|---|---|---|
| `auto_retry_start` | `@yophon/tau-ext-retry` | 准备重试一次失败的请求 | 无 |
| `auto_retry_end` | `@yophon/tau-ext-retry` | 一轮重试结束 | 无 |
| `session_before_compact` | `@yophon/tau-ext-compaction` | 压缩开始之前 | `{ cancel?, result? }`，可以取消或直接给出压缩结果 |
| `session_compact` | `@yophon/tau-ext-compaction` | 压缩完成 | 无 |
| `session_compact_failed` | `@yophon/tau-ext-compaction` | 压缩失败或被取消 | 无 |
| `subagent_start` | `@yophon/tau-ext-subagents` | 子 Agent 启动 | `{ context? }`，追加到子 Agent 的系统提示词 |
| `subagent_stop` | `@yophon/tau-ext-subagents` | 子 Agent 的一次提问结束（它的事件流读完）。子 Agent 被取消时不触发 | `{ continue? }`，给出文字则让子 Agent 以它为输入再提问一次 |
| `resources_discover` | `@yophon/tau-ext-resources` | 资源扩展加载技能和模板目录时：通常在它自己的 `session_start` 处理器里（排在它后面的 `session_start` 处理器这时还没运行）；宿主没有发 `session_start` 时在第一次 `before_agent_start` 里 | `{ skillPaths?, promptPaths?, themePaths? }` |
| `before_provider_headers` | `@yophon/tau-providers` | 每次模型请求之前 | 无；原地改 `event.headers`，字符串是新增或替换，`null` 是删除 |
| `before_provider_request` | `@yophon/tau-providers` | 请求体发出之前 | 返回非 `undefined` 的值会替换请求体 |
| `after_provider_response` | `@yophon/tau-providers` | 收到响应头之后、读取流之前 | 无 |
| `provider_stream_event` | `@yophon/tau-providers` | 每解析出一个服务端流事件 | 无 |
| `session_before_tree` | `@yophon/tau-sessions` | 在会话树里跳转之前 | `{ cancel?, summary?, customInstructions?, replaceInstructions?, label? }` |
| `session_tree` | `@yophon/tau-sessions` | 跳转完成 | 无 |
| `session_before_fork` | `@yophon/tau-sessions` | 分叉会话之前 | `{ cancel? }` |
| `session_before_switch` | `@yophon/tau-sessions` | 宿主切换到另一个会话之前 | `{ cancel? }` |
| `user_bash` | `@yophon/tau-host-ext` | 用户在界面里直接执行一条 shell 命令之前 | `{ cancel?, reason?, command?, recordInContext? }` |
| `ui_prompt_start` | `@yophon/tau-host-ext` | 扩展开始等待一个界面对话框 | 无 |
| `ui_prompt_end` | `@yophon/tau-host-ext` | 扩展不再等待界面对话框 | 无 |
| `project_trust` | `@yophon/tau-host-ext` | 宿主决定是否信任一个项目目录 | `{ trusted: "yes" \| "no" \| "undecided", remember? }` |
| `command_prompt` | `@yophon/tau-host-ext` | 用户输入的斜杠命令展开成了提示词，发送之前（技能、提示词模板、MCP 提示词） | `{ cancel?, reason? }` |
| `thinking_level_select` | `@yophon/tau-host-ext` | 用户在界面里切换思考级别。`event.phase` 是 `"before"` 或 `"after"` | `{ cancel?, reason?, level? }`，只在 `before` 阶段有效 |

这些事件只有在定义它们的扩展或宿主装上时才会触发。四个 `*_provider_*` 事件还要宿主接两步线，只订阅不会触发：

1. 调用 `createProviderEvents()`（`@yophon/tau-providers`），把返回对象的 `extension` 加载进注册表。
2. 用同一个返回对象的 `wrap(transport, context)` 包住模型通道，把包好的通道交给 `Agent`。

用[标准组合](../embed/standard-assembly.md)时，`assembly.load()` 和 `assembly.createAgent()` 替你做了这两步。模型通道自己也要声明支持：`before_provider_headers` 需要通道声明 `supportsHeaders`，另外三个需要 `supportsProviderEvents`。`@yophon/tau-providers` 内置的四种协议都声明了。自己写的通道缺少某一项声明，而对应的事件有处理器订阅时，这次请求以 `unsupported` 失败，成为一条出错的模型回复；没人订阅的那一类不受影响。

## 相关

- [扩展事件一览](../extensions/events.md)
- [处理器抛错](../extensions/handler-errors.md)
- [失败时怎么办](../embed/errors.md)
- [重试与压缩](../embed/reliability.md)
- [错误码](errors.md)
