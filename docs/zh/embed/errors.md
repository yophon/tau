# 出错时：失败怎么到达宿主

这一页讲一次提问没有顺利结束时宿主（你写的、嵌入了 tau 的程序）会看到什么：模型请求失败、回复被输出上限截断、运行被取消、工具抛错，以及哪些情况会让 `prompt()` 抛出异常。写宿主的错误处理之前读这一页。

最重要的一条：**模型请求失败不会让 `prompt()` 抛出。** 内核把这次失败记成一条出错的模型回复，运行照常结束。宿主在读事件的循环里记下最后一条回复，循环结束之后再看它：

<!-- snippet: examples/embed/errors-outcomes.ts#outcome -->
```ts
/** How one prompt ended, as a host would tell its user. */
type Outcome =
	| { status: "answered"; text: string }
	/** The reply stopped at the output limit: the text is incomplete. */
	| { status: "truncated"; text: string }
	| { status: "failed"; error: string }
	| { status: "cancelled" }
	/** The run ended right after a batch of tools, without a closing answer from the model. */
	| { status: "ended_after_tools" }
	/** The model was never asked: an extension took the input. */
	| { status: "no_reply" };

async function ask(agent: Agent, input: string, onEvent?: (event: AgentEvent) => void): Promise<Outcome> {
	let reply: AssistantMessage | undefined;
	let aborted = false;
	for await (const event of agent.prompt(input)) {
		onEvent?.(event);
		// Only remember the reply here. One with stopReason "error" may be an attempt that a retry
		// extension is about to run again, and a later reply replaces it.
		if (event.type === "assistant_message") reply = event.message;
		if (event.type === "agent_settled") aborted = event.aborted;
	}
	// The loop is over, so `reply` is the model's last reply of this prompt.
	if (aborted) return { status: "cancelled" };
	if (!reply) return { status: "no_reply" };
	switch (reply.stopReason) {
		case "error":
			return { status: "failed", error: reply.errorMessage ?? "Model request failed" };
		case "length":
			return { status: "truncated", text: messageText(reply) };
		case "toolUse":
			return { status: "ended_after_tools" };
		default:
			return { status: "answered", text: messageText(reply) };
	}
}
```

判断只用两样东西：循环里收到的最后一个 `assistant_message`，和 `agent_settled` 的 `aborted`。代码里的 `Agent`、`AgentEvent`、`AssistantMessage` 和 `messageText` 都从 `@yophon/tau-kernel` 导入。

下面各节的输出来自两个可以直接运行的脚本，不需要密钥，模型由 `scriptedTransport` 按剧本回复（见[不用密钥测试你的宿主](testing.md)）：

```bash
node examples/embed/errors-outcomes.ts
node examples/embed/errors-thrown.ts
```

脚本里的 `newAgent(transport, options)` 用给定的模型通道构造一个 `Agent`；`report(agent)` 调用上面的 `ask()` 提一次问，把收到的事件按到达顺序各打印一行（缩进的行），最后打印 `ask()` 得出的结果。

## 模型请求失败时内核做什么

模型通道是把请求发给模型并流式返回回复的那个函数。网络不通、服务返回 4xx 或 5xx、流中途断开，表现为通道在读取流的过程中抛错，或者流结束了却没有给出最终消息。内核这时：

1. 自己组一条助手消息：`stopReason` 是 `"error"`，`errorMessage` 是错误文字（流提前结束时是 `Stream ended without a final message`），`content` 里是失败之前已经流出的内容。
2. 把这条消息和正常回复一样写进对话，宿主收到 `assistant_message` 事件。
3. 这条回复里即使有工具调用也不执行。
4. 结束这次运行，宿主收到 `agent_end`。队列里没有排着的消息、也没有扩展要求继续时，提问到此结束，接着是 `agent_settled`（`aborted` 为 `false`）。

<!-- snippet: examples/embed/errors-outcomes.ts#failed-request -->
```ts
// The request fails. prompt() does not throw: the failure is recorded as the model's reply.
const failing = newAgent(scriptedTransport([{ error: "HTTP 400: unknown model" }]));
await report(failing);
const failed = failing.messages.at(-1) as AssistantMessage;
console.log(`recorded: stopReason "${failed.stopReason}", errorMessage "${failed.errorMessage}"`);
```

```text
  assistant_message stopReason: error
  agent_end         last message: assistant
  agent_settled     aborted: false
outcome: {"status":"failed","error":"HTTP 400: unknown model"}
recorded: stopReason "error", errorMessage "HTTP 400: unknown model"
```

还有一种情况走同一条路：通道正常给出了最终消息，但消息本身标着 `stopReason: "error"`。这时内核原样采用通道给的那条消息，`content` 和 `errorMessage` 是什么由通道决定，`errorMessage` 可能没有。

通道在被调用时、还没返回流就直接抛错，不算模型请求失败，这个错误从 `prompt()` 抛出，见下文“哪些情况 `prompt()` 会抛出”。

`errorMessage` 的常见形状（`HTTP 401: …`、`Network request failed: …` 等）见[错误码](../reference/errors.md#模型请求失败时的错误信息)。

失败之后想让模型再答一次，调用 `agent.resume()`：它不加新消息，直接在现有对话上再请求一次。对话是空的，或者最后一条回复已经正常结束时没有可续接的内容，它抛出 `TauError`，`code` 为 `"invalid_state"`。

## 为什么要等循环结束再判断

内核自己不重试。重试、换备用模型、上下文溢出后压缩再试，都是扩展做的。装了重试扩展之后，每次失败的尝试仍然先以一条 `stopReason` 为 `"error"` 的 `assistant_message` 到达宿主，随后这一轮被重新执行，宿主再收到一条回复。所以：

- **不要在循环里一见到出错的 `assistant_message` 就抛错、跳出或提示失败。** 它可能马上被重试。只把它记下来，后面的回复会覆盖它。
- **不要用 `agent_end.messages` 的最后一条消息判断结果。** 最后一条不一定是模型的回复：工具让运行提前结束时它是一条工具结果，扩展在回复之后追加内容时它是一条自定义消息。而且一次提问里可能有不止一个 `agent_end`（见[运行控制](control.md#提问运行轮次)）。

这几种情况的完整事件顺序、失败的尝试已经流出的半截文字怎么处理、哪些失败会重试，见[重试与压缩](reliability.md#宿主怎么判断最终结果)。

## 最后一条回复的 `stopReason`

循环结束后先看 `agent_settled.aborted`。它为 `true` 表示这次运行因取消而停下，不管取消发生在模型回答途中还是工具执行途中。它说的是运行，不是最后一条回复：自己写的通道如果不理会取消信号、照常返回了完整的回复，那条回复的 `stopReason` 是 `"stop"`，`aborted` 仍然是 `true`。没有被取消时，按最后一条回复的 `stopReason` 区分：

| `stopReason` | 含义 | 宿主怎么处理 |
| --- | --- | --- |
| `"stop"` | 模型说完了 | 正常显示 |
| `"length"` | 回复被输出上限截断，内容不完整 | 告诉用户回答被截断。也可以让内核自动要求续写，见下文“回复被输出上限截断” |
| `"error"` | 模型请求失败，并且没有被重试挽回（没装重试扩展、这种失败不在重试范围内，或者重试次数用完） | 显示 `errorMessage`。可以提供“重试”，调用 `agent.resume()` |
| `"aborted"` | 模型回答到一半时被取消 | `content` 里是已经流出的部分。`agent_settled.aborted` 同时为 `true` |
| `"toolUse"` | 这条回复要求调用工具，而运行没有再请求模型 | 通常按“完成”处理，结果在工具结果里。来源见下 |

各种结局运行一次的输出：

```text
== 1. "stop": the model finished its answer ==
  assistant_message stopReason: stop
  agent_end         last message: assistant
  agent_settled     aborted: false
outcome: {"status":"answered","text":"Faster startup and two bug fixes."}

== 2. "length": the output limit cut the answer off ==
  assistant_message stopReason: length
  agent_end         last message: assistant
  agent_settled     aborted: false
outcome: {"status":"truncated","text":"The release brings faster"}
```

```text
== 4. "aborted": cancelled while the model was answering ==
  assistant_message stopReason: aborted
  agent_end         last message: assistant
  agent_settled     aborted: true
outcome: {"status":"cancelled"}
kept text: "Faster "

== 5. Cancelled while a tool was running ==
  assistant_message stopReason: toolUse
  tool_result       error: Reading was cancelled.
  agent_end         last message: toolResult
  agent_settled     aborted: true
outcome: {"status":"cancelled"}

== 6. "toolUse" as the last reply: a tool ended the run ==
  assistant_message stopReason: toolUse
  tool_result       ok: Saved.
  agent_end         last message: toolResult
  agent_settled     aborted: false
outcome: {"status":"ended_after_tools"}
```

`"toolUse"` 通常只出现在中途的回复上：内核执行完工具会带着结果再请求模型。它成为最后一条回复有这几种来源：

- 这一批的每个工具结果都带了 `terminate: true`（见[自定义工具](tools.md#返回值)）。
- 宿主的 `finishTurn` 选项要求结束。`finishTurn(turn, signal)` 是 `Agent` 的构造选项，内核在每一轮的回复和工具结果都确定之后、扩展的 `turn_end` 之前调用它，`turn` 是 `{ message, toolResults }`；它返回 `{ action: "end" }` 时运行在这一轮之后结束。扩展的 `turn_end` 处理器同时要求继续时，以宿主的决定为准，那个要求被忽略并报告给[错误接收器](../extensions/handler-errors.md)。出错和被取消的轮次也会调用 `finishTurn`，但不看它的返回值，运行按出错或取消的规则结束。
- 通道给出的回复标着 `"toolUse"`，内容里却没有任何工具调用。这时没有工具可执行，也没有工具结果，运行直接结束。

运行在工具执行途中被取消时，最后一条回复也是 `"toolUse"`，但 `aborted` 为 `true`，已经在第一步判掉了。

还有一种情况是整次提问没有任何回复：

```text
== 10. An extension takes the input: the model is never asked ==
  agent_end         last message: none
  agent_settled     aborted: false
outcome: {"status":"no_reply"}
```

某个扩展的 `input` 处理器接管了这次输入（比如把它当成一条命令处理掉了），模型没有被请求。这时宿主只收到 `agent_end` 和 `agent_settled`，中间没有任何 `assistant_message`。所以宿主要准备好“这次提问没有回复”的情况。

只要迭代没有抛出错误，它的最后一个事件一定是 `agent_settled`，而且只有一个。

## 回复被输出上限截断

纯文字的回复被截断时，`stopReason` 是 `"length"`，运行到此结束，已有的文字留在对话里。构造 Agent 时传 `continueAfterLength: n`，内核会在这种情况下自动追加一条要求续写的消息并再请求一次，最多连续 `n` 次。默认是 0，不续写。有两种情况不追加：队列里已经有排着的插话（先送插话），或者 `finishTurn` 要求结束。

被截断的回复里如果有工具调用，这些调用**不执行**：参数可能只写了一半。内核给每个调用记一条错误结果，说明原因并要求重新发出完整的调用，然后照常继续请求：

```text
  assistant_message stopReason: length
  tool_result       error: Tool call "read_notes" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.
  assistant_message stopReason: toolUse
  tool_result       ok: Faster startup. Two bug fixes.
  assistant_message stopReason: stop
  agent_end         last message: assistant
  agent_settled     aborted: false
outcome: {"status":"answered","text":"Faster startup and two bug fixes."}
```

连续三次回复都在工具调用中间被截断，运行结束，最后一条回复的 `stopReason` 是 `"length"`。

## 工具出错

工具的 `execute` 抛出异常不会让运行失败。内核把异常的消息变成一条错误结果（`isError` 为 `true`）交给模型，运行继续。模型调用了不存在的工具、参数不符合 `parameters`、调用被审批拒绝，也都是错误结果，不是异常。工具怎么报告失败见[自定义工具](tools.md#返回值)，这些结果的文字见[错误码](../reference/errors.md#工具结果里的拒绝文字)。

## 出错和被取消的回复模型看不到

出错的回复和被取消的半截回复都记在会话里，宿主可以照常显示。它们通常也在 `agent.messages` 里；例外是被重试扩展重新执行的那次失败尝试，扩展在重试之前把它移出了上下文，它只留在会话记录里。

内核在组装请求时去掉 `stopReason` 为 `"error"` 或 `"aborted"` 的助手消息，不管用的是哪种通道。所以下一次请求里没有那条错误，也没有模型说到一半的话，用户消息后面直接跟着下一条用户消息。自己写的通道和测试用的 `scriptedTransport` 收到的 `request.messages` 也是这样，不需要自己过滤。

需要让模型知道“上一个回答被打断了”，宿主要自己在下一次提问的文字里说明。

## 哪些情况 `prompt()` 会抛出

下面这些不是模型请求失败，而是用法错误或宿主自己的部件出了问题。异常从读取运行的 `for await` 抛出；用 `startPrompt()` 时表现为 `done` 被拒绝。

| 情况 | 抛出什么 | 抛出之后 |
| --- | --- | --- |
| 上一次提问还没结束 | `TauError`，`code` 为 `"busy"` | 原来的运行不受影响，仍然占用着 Agent。见[运行控制](control.md#同一时刻只有一个运行) |
| 超过 `maxTurnsPerPrompt` | `TauError`，`code` 为 `"max_turns"` | 上限之前的消息都在对话里，可以 `resume()`。见[运行控制](control.md#轮次上限maxturnsperprompt) |
| 模型通道在被调用时直接抛错，还没有返回流 | 通道抛出的错误，原样 | 用户消息已经写进对话，没有回复。可以 `resume()` |
| 会话存储写入失败 | 存储抛出的错误，原样 | 没写成的那条消息不在对话里，即使它的内容已经流给了宿主 |
| 宿主的 `finishTurn` 抛错或返回被拒绝的 Promise | 它抛出的错误，原样 | 这一轮的回复和工具结果已经写进对话 |
| `resume()` 时没有可续接的内容：对话是空的，或者已经回答完 | `TauError`，`code` 为 `"invalid_state"` | 对话没有变化。用 `prompt()` 提新的问题 |
| 扩展的 `input`、`before_agent_start`、`context`、`context_with_system`、`prepare_request`、`message_end` 处理器抛错 | 处理器抛出的错误，原样 | 见[处理器抛错时会怎样](../extensions/handler-errors.md) |
| 这个 Agent 的扩展注册表已经交接给了另一个 Agent | `TauError`，`code` 为 `"stale_extension"` | 这个 Agent 不能再用，改用新的 Agent |

除了 `busy` 和 `stale_extension` 两行，抛出之后 Agent 都回到空闲，可以再次提问。宿主收不到这次提问的 `agent_settled`。进入轮次循环之后才抛出的错误（比如超过轮次上限、通道直接抛错、存储写入失败），扩展的 `agent_end` 和 `agent_settled` 处理器照常运行，事件上的 `error` 就是这个错误，它们可以据此收尾。

所以读取运行的循环外面要有一层 `try`：

<!-- snippet: examples/embed/errors-thrown.ts#guard -->
```ts
/** Run one prompt. Returns the exception, if the run threw one. */
async function run(agent: Agent, input: string): Promise<unknown> {
	try {
		for await (const _event of agent.prompt(input)) {
			// Draw the events here.
		}
		return undefined;
	} catch (error) {
		// The run is over and the agent is idle: it can be prompted again.
		return error;
	}
}
```

以模型通道直接抛错为例：

<!-- snippet: examples/embed/errors-thrown.ts#channel-throws -->
```ts
// A transport reports a failed request by throwing from its stream: that becomes a reply with
// stopReason "error". Throwing from the call itself, before any stream exists, is a bug in the
// channel, and the run rejects with it.
const broken: ChatTransport = () => {
	throw new Error("transport is not configured");
};
const agent = new Agent({ platform, model, transport: broken });
console.log(describe(await run(agent, "Hello.")));
// The question was already written to the conversation; there is no reply to it.
console.log(state(agent));
```

```text
Error: transport is not configured
idle: true, conversation: user
```

还有一类错误在构造 Agent 时就抛出，不用等到提问：

<!-- snippet: examples/embed/errors-thrown.ts#constructor -->
```ts
try {
	// A JavaScript caller, or options built at run time, can get past the types.
	new Agent({ platform, model } as AgentOptions);
} catch (error) {
	console.log(describe(error));
}
try {
	const noSchema = { name: "ping", description: "Ping.", execute: async () => ({ content: [] }) };
	new Agent({ platform, model, transport: scriptedTransport([]), tools: [noSchema as never] });
} catch (error) {
	console.log(describe(error));
}
try {
	// What the host adds to the extension context may not be named like something the kernel puts there.
	new Agent({ platform, model, transport: scriptedTransport([]), hostContext: () => ({ messages: [] }) });
} catch (error) {
	console.log(describe(error));
}
```

```text
invalid_options: AgentOptions.transport is required: the kernel speaks no protocol itself (use a transport from @yophon/tau-providers or your own)
invalid_tool: Tool "ping" must declare a JSON Schema object in `parameters`
invalid_options: hostContext member "messages" is named like a kernel member
```

| 构造时的问题 | `code` |
| --- | --- |
| 没有传 `transport`；`toolScheduling` 取值不合法；`hostContext` 给出的成员和内核的成员重名 | `"invalid_options"` |
| 工具的 `parameters` 不是 JSON Schema 对象 | `"invalid_tool"` |
| 把工具交给了一个不执行工具的组合（见[自选部件](compose.md)） | `"unsupported"` |

判断错误类型时比较 `code`，不要匹配 `message` 的文字。全部错误码见[错误码](../reference/errors.md)。

## 扩展处理器抛错

扩展的处理器抛错时，内核按事件的种类做不同的事：只报告、拦下这次工具调用、扣住工具的输出不给模型看、或者从 `prompt()` 抛出。上表只列了最后一种。每个事件的行为、宿主怎么拿到被隔离的错误，见[处理器抛错时会怎样](../extensions/handler-errors.md)。

## 相关

- [运行控制](control.md)：取消、`busy`、轮次上限
- [重试与压缩](reliability.md)：失败后自动重试，以及装了重试之后的事件顺序
- [不用密钥测试你的宿主](testing.md)：用剧本制造失败的请求
- [处理器抛错时会怎样](../extensions/handler-errors.md)
- [错误码](../reference/errors.md)
