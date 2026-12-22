# 重试与压缩

模型服务会限流、超时、断线，对话也会长到超出模型的上下文窗口。内核本身既不重试也不压缩，这两件事各由一个扩展来做。这一页讲怎样装上它们、各有哪些选项，以及装了重试之后**宿主应该怎样判断一次提问的最终结果**。最后这一点最容易写错，先讲。

用[标准组合](standard-assembly.md)时，这两个扩展默认都已经装好。自己装的写法如下，取自 `examples/embed/reliability-retry.ts`。其中 `createRetry` 和类型 `RetryEvent` 来自 `@yophon/tau-ext-retry`，`Agent`、`ExtensionRegistry`、`defaultPlatform` 和类型 `ChatTransport` 来自 `@yophon/tau-kernel`；`trace` 是示例里的一个字符串数组，用来按先后顺序记下发生的事：

<!-- snippet: examples/embed/reliability-retry.ts#install -->
```ts
// The retry events reach the host through this callback. They are not in the agent's event stream.
const onEvent = (event: RetryEvent): void => {
	if (event.type === "auto_retry_start") {
		trace.push(`retry ${event.attempt}/${event.maxAttempts} in ${event.delayMs} ms: ${event.errorMessage}`);
	} else {
		trace.push(`retry end: ${event.success ? "recovered" : `gave up (${event.finalError})`}`);
	}
};

async function agentWith(transport: ChatTransport, fallback?: { transport: ChatTransport; model: string }) {
	const retry = createRetry({
		// Up to 3 retries; the first waits baseDelayMs, each later one twice as long. The waits are
		// real (Platform.sleep), so this example shortens the default of 2000 ms.
		retry: { maxRetries: 3, baseDelayMs: 10 },
		// Optional: the models to move to once the retries on the current one are spent.
		...(fallback
			? {
					fallback: {
						routes: [{ ...fallback, label: `backup/${fallback.model}` }],
						onSwitch: (event) => trace.push(`switch ${event.from} -> ${event.to} (${event.reason})`),
					},
				}
			: {}),
		onEvent,
	});
	// createRetry() returns an object; the extension is its `extension` member. It goes last in
	// the list, after every other extension.
	const registry = await ExtensionRegistry.load([retry.extension], { strict: true });
	return new Agent({ platform: defaultPlatform(), model: { id: "main" }, transport, extensions: registry });
}
```

## 宿主怎么判断最终结果

一次模型请求在读取回复的过程中失败时，内核不抛异常，而是把这次失败记成一条 `stopReason` 为 `"error"` 的回复，并通过 `assistant_message` 事件交给宿主。**装了重试扩展之后，这条出错的回复不一定是最终结果**：扩展会把它从上下文里拿掉，等一会儿，让这一轮重新运行。于是宿主会先收到一条出错的回复，然后才收到重试的结果。

正确的写法是：在事件循环里只记下最后一条回复，等循环结束之后再判断。错误的写法是一见到出错的回复就下结论。

<!-- snippet: examples/embed/reliability-retry.ts#outcome -->
```ts
type Outcome = { status: "answered"; text: string } | { status: "failed"; error: string } | { status: "cancelled" };

/** Right: follow the run to its end, then read the last reply the model gave. */
async function ask(agent: Agent, input: string): Promise<Outcome> {
	// The text of the replies that stand, and the text of the reply being streamed right now.
	let text = "";
	let streaming = "";
	let last: AssistantMessage | undefined;
	let aborted = false;
	for await (const event of agent.prompt(input)) {
		trace.push(describe(event));
		if (event.type === "text_delta") streaming += event.delta;
		if (event.type === "assistant_message") {
			// Remember the reply and decide nothing yet: a failed attempt may be run again.
			last = event.message;
			// What a failed attempt streamed before it failed is not part of the answer: only the
			// text of a reply that did not fail is kept.
			if (event.message.stopReason !== "error") text += streaming;
			streaming = "";
		}
		if (event.type === "agent_settled") aborted = event.aborted;
	}
	// The run is over. Cancelled or not is agent_settled's flag; failed or not is the last reply's stopReason.
	if (aborted) return { status: "cancelled" };
	if (last?.stopReason === "error") return { status: "failed", error: last.errorMessage ?? "Model request failed" };
	return { status: "answered", text };
}

/** Wrong: treat the first failed attempt as the result. Leaving the loop cancels the run, so no retry happens. */
async function askAndGiveUpEarly(agent: Agent, input: string): Promise<Outcome> {
	for await (const event of agent.prompt(input)) {
		if (event.type === "assistant_message" && event.message.stopReason === "error") {
			return { status: "failed", error: event.message.errorMessage ?? "Model request failed" };
		}
	}
	return { status: "answered", text: "" };
}
```

规则：

- **是否失败**，看循环结束后最后一个 `assistant_message` 事件里消息的 `stopReason`。是 `"error"` 就是失败，`errorMessage` 是原因。
- **是否被取消**，看 `agent_settled` 事件的 `aborted`。
- **不要在循环里抛出或跳出。** 跳出 `for await` 会取消这次运行，重试一次都不会发生。

下面是一次“回复流到一半断开，重试后成功”的完整事件顺序。缩进的行里，`retry` 开头的来自重试扩展的回调，其余的是宿主事件：

```text
A reply that breaks off, then succeeds
  text_delta "The capital of Fr"
  assistant_message stopReason=error (stream was interrupted)
  retry 1/3 in 10 ms: stream was interrupted
  text_delta "The capital of France is Paris."
  retry end: recovered
  assistant_message stopReason=stop
  agent_end, last message: assistant
  agent_settled aborted=false
  => answered: "The capital of France is Paris."
```

同样的失败用错误的写法来读，结果是只发了一次请求就报告失败：

```text
The same kind of failure, read the wrong way
  => failed: HTTP 429: rate limit exceeded
  model requests: 1
```

这条规则对各种结束方式都成立，包括不以模型回复收尾的那些（工具要求结束运行、输入被扩展接管）。每种 `stopReason` 的含义、为什么不读 `agent_end` 里的最后一条消息、哪些情况下 `prompt()` 会直接抛出异常，都在[出错时](errors.md)里讲，这里不重复。

### 失败的尝试已经流出的半截文字

回复是流式到达的。一次尝试可能在输出了一部分文字之后才失败，这部分文字已经通过 `text_delta` 事件到了宿主手里，重试时模型会从头重新回答。宿主要自己处理这半截文字：

- 把文字攒在缓冲区里再显示的宿主：把“正在流出的这条回复”和“已经成立的回复”分开存。收到 `assistant_message` 时，这条回复没有出错就并入后者，出错就丢掉。上面的 `ask()` 就是这样做的。不要在出错时清空全部文字：一次提问可能有好几轮，前面几轮已经成立的文字应该留着，“哪些失败会重试”一节末尾的输出就是这种情况。
- 直接往终端或界面上追加文字的宿主：已经显示的收不回来，可以在收到重试开始的回调时另起一行，提示正在重试。便签助手示例（`examples/embed/assistant.ts`）是这样做的。

被重试的那次失败回复会留在会话记录里，但不再出现在发给模型的上下文中。

### 哪些失败会重试

| 失败 | 是否重试 |
|---|---|
| 限流（HTTP 429）、服务端错误（500、502、503、504 等）、服务过载 | 重试 |
| 网络请求失败、连接被拒绝、超时、回复流中途断开 | 重试 |
| 密钥无效或没有权限（401、403） | 不重试 |
| 额度用完、欠费 | 不重试 |
| 请求超出上下文窗口 | 不重试，由压缩扩展处理，见下文 |
| 其他错误（例如请求格式不对的 400） | 不重试 |

这张表是概括。实际的判断分两步：模型通道给失败附带了分类时用它；没有分类时，用错误文字去匹配一组固定的写法（例如 `rate limit`、`overloaded`、`fetch failed`、`timeout`、`ECONNRESET`、独立出现的 `429` 或 `503`）。所以自己写的模型通道抛出的错误，文字要落在这些写法里才会被重试。完整的写法见 [`packages/providers/src/shared/retry.ts`](../../../packages/providers/src/shared/retry.ts)。

**一次不可重试的失败不会开始重试。** 如果它是这次提问遇到的第一个失败，宿主一般不会收到重试事件（例外是服务要求等待太久，见下文）：直接收到一条出错的回复，然后运行结束（配了备用模型时可能改为切换模型，见下文）。如果它出现在几次重试之后，宿主会收到一个 `success` 为 `false` 的 `auto_retry_end`。

```text
A failure that is not transient: no retry and no retry event
  assistant_message stopReason=error (HTTP 401: invalid API key)
  agent_end, last message: assistant
  agent_settled aborted=false
  => failed: HTTP 401: invalid API key

A request that keeps failing: the retries run out
  assistant_message stopReason=error (HTTP 429: rate limit exceeded)
  retry 1/3 in 10 ms: HTTP 429: rate limit exceeded
  assistant_message stopReason=error (HTTP 429: rate limit exceeded)
  retry 2/3 in 20 ms: HTTP 429: rate limit exceeded
  assistant_message stopReason=error (HTTP 429: rate limit exceeded)
  retry 3/3 in 40 ms: HTTP 429: rate limit exceeded
  assistant_message stopReason=error (HTTP 429: rate limit exceeded)
  retry end: gave up (HTTP 429: rate limit exceeded)
  agent_end, last message: assistant
  agent_settled aborted=false
  => failed: HTTP 429: rate limit exceeded
```

第一段是不可重试的失败，第二段是重试次数用完。下面这一段里，第一轮（模型说了一句话并调用工具）成功，第二轮失败一次后重试成功，最终的文字包含第一轮说的话：

```text
The second turn of a run fails once: the first turn's text is kept
  text_delta "Let me look that up. "
  assistant_message stopReason=toolUse
  tool_start look_up
  tool_result look_up
  assistant_message stopReason=error (HTTP 429: rate limit exceeded)
  retry 1/3 in 10 ms: HTTP 429: rate limit exceeded
  text_delta "It is Paris."
  retry end: recovered
  assistant_message stopReason=stop
  agent_end, last message: assistant
  agent_settled aborted=false
  => answered: "Let me look that up. It is Paris."
```

## 重试扩展的选项

`createRetry(options)` 来自 `@yophon/tau-ext-retry`。它返回一个对象 `{ extension }`，要放进注册表的是 `.extension`，不是返回值本身。

| 选项 | 默认值 | 含义 |
|---|---|---|
| `retry.enabled` | `true` | 是否重试。设为 `false` 时不重试，但下面的备用模型仍然起作用 |
| `retry.maxRetries` | `3` | 一次失败最多重试几次。这是重试的次数，不含第一次请求 |
| `retry.baseDelayMs` | `2000` | 第一次重试前等待的毫秒数。之后每次翻倍：2 秒、4 秒、8 秒 |
| `retry.maxAgentDelayMs` | `60000` | 单次等待的上限 |
| `fallback.routes` | 无 | 备用模型的列表，每项是 `{ transport, model, label }`，见下文。只在这次运行还没有从任何模型收到过流事件时切换：模型已经回复过一轮（例如调用过工具）之后的失败，一次也不会请求备用模型 |
| `fallback.on` | 全部五种 | 哪些原因的失败会切到备用模型：`"rate_limit"`、`"overloaded"`、`"network"`、`"auth"`、`"billing"`。认不出原因的失败不切换，例如 `HTTP 400` |
| `fallback.onSwitch(event)` | 无 | 切换时调用，`event` 是 `{ from, to, reason, message }`。`from` 是 `<provider>/<模型名>`，例如 `openai-compat/main-model`；`to` 是那条备用路线的 `label` |
| `onEvent(event)` | 无 | 接收重试事件，见下文 |

`options` 也可以是一个函数，每次用到时调用，适合设置会在运行之间变化的宿主。

几条规则：

- **等待是真实的时间。** 等待通过平台的 `sleep` 进行，默认从 2 秒起。测试里把 `baseDelayMs` 设小。
- **平台没有 `sleep` 时不重试。** `defaultPlatform()` 提供了它。自己写的平台不提供 `sleep` 时，重试扩展装上也不会重试（备用模型仍然可用）。
- **服务给了等待时间时听服务的。** 响应带 `retry-after-ms` 或 `Retry-After` 头时（前者优先），用它代替退避时间。如果它超过 `maxAgentDelayMs`，就不再重试，`auto_retry_end` 的 `finalError` 是 `Server requested <N>s retry delay (max: <M>s)`。如果这是第一次失败，这个事件的 `attempt` 是 0，前面没有 `auto_retry_start`。这项检查只在 `maxAgentDelayMs` 大于 0 时进行。
- **等待期间可以取消。** 用户取消运行时等待立即结束，运行以取消告终。
- **必须放在注册表的最后。** 它要在其他扩展处理完这一轮之后再决定是否重来。有压缩扩展时，压缩在前，重试在后。
- **只重试从回复流里抛出的失败。** 模型通道是一个返回异步迭代器的函数。自己写模型通道时，失败要在迭代过程中抛出（用 `async function*` 写的通道，函数体里的 `throw` 就是这样）。通道函数如果在被调用的那一刻、还没有返回迭代器时就同步抛错，这个错误从 `agent.prompt()` 抛出，既不会变成出错的回复，也不会被重试。

### 重试事件

重试事件不在 `agent.prompt()` 产出的事件里，要通过 `onEvent` 回调接收。回调在运行过程中被同步调用，和宿主事件的先后顺序就是上面那段输出里的顺序。

| 事件 | 字段 | 什么时候 |
|---|---|---|
| `auto_retry_start` | `attempt`（第几次重试，从 1 开始）、`maxAttempts`、`delayMs`、`errorMessage` | 决定重试、开始等待之前 |
| `auto_retry_end` | `success`、`attempt`、`finalError?` | 这一组重试结束：成功、次数用完或被取消；`attempt` 为 0 表示服务要求等待太久，没有重试 |

注意 `auto_retry_end` 的时机：成功时，它在重试得到的回答流完之后才到，紧接着是那条回答的 `assistant_message`。所以不要用它来判断“可以开始显示回答了”。被取消时 `finalError` 是 `Retry cancelled`。

用标准组合时，这个回调写在 `createAssembly({ retry: { retry: { … }, onEvent } })` 里，注意有两层 `retry`：外层是标准组合的选项名，内层是退避参数。

### 备用模型

`fallback.routes` 列出主模型之后依次尝试的模型。切换的条件是：当前模型上的重试已经用完（或者这次失败本来就不重试），失败的原因在 `fallback.on` 之内，并且这次运行里还没有从任何模型收到过流事件。最后一条是为了避免两个模型在同一次运行里互相接手对方的工具调用。它按“通道交出过事件”来算，不按“界面上出现过文字”来算：模型只流出了推理内容或者一个空的文字片段就断开，也算已经输出过，之后不会再切换。

最后一条排除了最常见的一种中途失败：模型先调用了一轮工具，之后的请求才开始出错（比如一连串 503）。这时第一轮的回复已经从主模型流出，重试用完之后运行以失败告终，备用模型一次都不会被请求：

```text
A later turn fails: the fallback model is not asked
  assistant_message stopReason=toolUse
  tool_start look_up
  tool_result look_up
  assistant_message stopReason=error (HTTP 503: service unavailable)
  retry 1/3 in 10 ms: HTTP 503: service unavailable
  assistant_message stopReason=error (HTTP 503: service unavailable)
  retry 2/3 in 20 ms: HTTP 503: service unavailable
  assistant_message stopReason=error (HTTP 503: service unavailable)
  retry 3/3 in 40 ms: HTTP 503: service unavailable
  assistant_message stopReason=error (HTTP 503: service unavailable)
  retry end: gave up (HTTP 503: service unavailable)
  agent_end, last message: assistant
  agent_settled aborted=false
  => failed: HTTP 503: service unavailable
  requests to the fallback model: 0
```

失败的原因还要能认出来。原因由模型通道附带，或者按 HTTP 状态码判断：401、403 是 `"auth"`，402 是 `"billing"`，429 是 `"rate_limit"`（正文里是欠费的说法时是 `"billing"`），500、502、503、504、520、524、529 是 `"overloaded"`，其他状态码不切换。没有状态码时看错误文字，用的是和重试同一张表：会被重试的写法都有原因，连接失败和超时是 `"network"`；另外，密钥无效的说法是 `"auth"`，欠费的说法是 `"billing"`。

```text
The same, with a fallback model
  assistant_message stopReason=error (HTTP 429: rate limit exceeded)
  retry 1/3 in 10 ms: HTTP 429: rate limit exceeded
  assistant_message stopReason=error (HTTP 429: rate limit exceeded)
  retry 2/3 in 20 ms: HTTP 429: rate limit exceeded
  assistant_message stopReason=error (HTTP 429: rate limit exceeded)
  retry 3/3 in 40 ms: HTTP 429: rate limit exceeded
  assistant_message stopReason=error (HTTP 429: rate limit exceeded)
  retry end: gave up (HTTP 429: rate limit exceeded)
  switch scripted/main -> backup/backup (rate_limit)
  text_delta "Hello from the backup model."
  assistant_message stopReason=stop
  agent_end, last message: assistant
  agent_settled aborted=false
  => answered: "Hello from the backup model."
```

每次运行都从主模型重新开始，切换不会延续到下一次提问。因为默认的切换原因包含 `"auth"` 和 `"billing"`，配了备用模型之后，主模型的密钥失效也会切过去。

### 运行中途失败后换模型续答

要在运行中途失败之后让另一个模型接着回答，宿主自己来做：用一个扩展在 `prepare_request` 事件里改掉单次请求的去向，再调用 `agent.resume()`。`prepare_request` 在每次请求模型之前触发，处理器返回 `{ transport?, model? }` 时，这一次请求改发给给出的通道和模型名；返回 `undefined` 时不改。Agent 自己的模型和通道不变，下一次请求重新从它们出发。下面取自 `examples/embed/reliability-retry.ts`，`ask()` 是上文判断结果的函数，`withFallback()` 返回上面那个配了备用模型的重试扩展，`failsAfterTool()` 是先调用一次工具、之后一直回复 503 的剧本，`trace` 和 `describe()` 记下发生的事件。片段在示例的一个函数里，所以有 `return`：

<!-- snippet: examples/embed/reliability-retry.ts#continue-elsewhere -->
```ts
// Where the next requests go, while the host wants them somewhere else.
let reroute: { transport: ChatTransport; model: string } | undefined;
// A prepare_request handler may send one request to another transport and model. The agent's own
// model and transport stay as they are. Register it before the retry extension.
const routing: Extension = (api) => {
	api.on("prepare_request", () => reroute);
};
const registry = await ExtensionRegistry.load([routing, withFallback().extension], { strict: true });
const agent = new Agent({
	model: { id: "main" },
	transport: failsAfterTool(),
	tools: [lookUp],
	extensions: registry,
});

const outcome = await ask(agent, "What is the capital of France?");
if (outcome.status !== "failed") return outcome;
// The run failed after its tool call. resume() runs the loop again on the conversation as it
// stands, without a new user message; while `reroute` is set its requests go to the backup model.
reroute = { transport: backup, model: "backup" };
try {
	for await (const event of agent.resume()) trace.push(describe(event));
} finally {
	reroute = undefined;
}
```

`resume()` 不提交新的用户消息，在现有对话上接着请求模型；对话末尾那条出错的回复留在记录里，内核组装请求时会去掉它。用标准组合时，把这个扩展放进 `assembly.load([routing])`，它会排在重试扩展之前。上面的例子先像前一段那样失败，然后由备用模型续答：

```text
Continuing the failed run on another model
  (the first run fails as above)
  text_delta "It is Paris, says the backup model."
  assistant_message stopReason=stop
  agent_end, last message: assistant
  agent_settled aborted=false
  => answered: "It is Paris, says the backup model."
  the backup model was asked for: backup
```

要从此一直用另一个模型，而不只是续答这一次，调用 `agent.setModel(模型名, { transport })`。

## 上下文压缩

对话越来越长，最终会超出模型的上下文窗口。压缩扩展在接近上限时，把较早的消息交给模型总结成一段摘要，之后的请求用摘要代替那些消息。原来的条目仍然留在会话里，只是不再发给模型。

下面的例子用一个很小的窗口来触发压缩，取自 `examples/embed/reliability-compaction.ts`。它用了两个假模型，一个回答问题，一个写摘要：

<!-- snippet: examples/embed/reliability-compaction.ts#models -->
```ts
/** A reply of about 300 tokens, so that two of them nearly fill the small context window below. */
const longAnswer = (topic: string): string => `${topic}: ${"details ".repeat(150)}end.`;

// The agent's model: one reply for each of the five questions asked below.
const transport = scriptedTransport([
	longAnswer("Paris"),
	longAnswer("Lyon"),
	"Marseille is on the Mediterranean.",
	longAnswer("Nice"),
	"Lille is in the north.",
]);
// Summaries are requests to a model too. Here they go to a model of their own, which answers
// every request with the same text. One compaction can make more than one summary request.
const summaries = scriptedTransport(Array.from({ length: 8 }, () => "The user asked about French cities."));
```

装上压缩扩展（`createCompaction` 和类型 `CompactionEvent` 来自 `@yophon/tau-ext-compaction`）：

<!-- snippet: examples/embed/reliability-compaction.ts#install -->
```ts
// What the compactions of a run report: called inside the run, in order with the agent's events.
const onEvent = (event: CompactionEvent): void => {
	if (event.type === "compaction") {
		console.log(`[compaction: ${event.reason}] ${event.result.tokensBefore} tokens before`);
	} else if (event.type === "compaction_failed") {
		console.log(`[compaction failed: ${event.reason}] ${event.errorMessage ?? "cancelled"}`);
	}
};

const compaction = createCompaction({
	onEvent,
	// Optional. Without it the summary requests go to the agent's own model and transport.
	summaryModel: { transport: summaries, model: "scripted-small" },
});
// Like createRetry(), createCompaction() returns an object whose `extension` member is the extension.
const registry = await ExtensionRegistry.load([compaction.extension], { strict: true });
const agent = new Agent({
	// Automatic compaction needs the context window: the kernel has no model database, so the host
	// states it. This one is tiny so that the example compacts after two answers.
	model: { id: "scripted", contextWindow: 700 },
	transport,
	extensions: registry,
});
```

示例随后提了五个问题，中间手动压缩了一次，并在每一步之后打印上下文的占用：

```text
Paris: details details details details d... (1211 characters)
Lyon: details details details details de... (1210 characters)
context: about 616 of 700 tokens (compacts above 525); messages: user, assistant, user, assistant
[compaction: threshold] 620 tokens before
Marseille is on the Mediterranean.
context: about 344 of 700 tokens (compacts above 525); messages: compactionSummary, assistant, user, assistant
summary starts: The user asked about French cities.
entries in the session: 7
Nice: details details details details de... (1210 characters)
context: about 652 of 700 tokens (compacts above 525); messages: compactionSummary, assistant, user, assistant, user, assistant
manual compaction: done, 652 tokens before
context: about 331 of 700 tokens (compacts above 525); messages: compactionSummary, assistant
Lille is in the north.
requests: 5 to the model, 4 for summaries
```

第三次提问发出之前，上下文估计有 620 个 token，超过了阈值 525，于是先压缩再请求。压缩之后，`agent.messages` 的开头是一条 `role` 为 `"compactionSummary"` 的摘要消息。最后一行的 4 次摘要请求来自两次压缩（一次自动、一次手动），每次各发了两个请求：切分点落在一轮问答的中间时，这一轮被切掉的前半段要单独总结一次。

### 什么时候压缩

| 时机 | 条件 |
|---|---|
| 自动：每次请求模型之前 | 上下文的估计 token 数超过 `contextWindow - reserveTokens` |
| 溢出恢复：一次请求因为超出上下文窗口而失败之后 | 先把失败的回复从上下文里拿掉，再压缩。压缩成功才重新运行这一轮；没有可压缩的内容或者压缩失败时不重跑，运行以那次失败结束。在有请求成功之前只尝试一次 |
| 手动：宿主调用 `compaction.compact(agent)` 或 `compaction.request()` | 有可压缩的内容时 |

**自动压缩需要知道窗口大小。** 内核没有模型数据库，窗口大小由宿主写在 `AgentOptions.model.contextWindow` 里。不写的话，自动压缩不会发生，只剩溢出恢复和手动压缩。

token 数是估计值：用最近一次回复里服务报告的用量，加上之后新增内容按字符数的估算。

### 压缩扩展的选项

`createCompaction(options)` 来自 `@yophon/tau-ext-compaction`，同样返回一个对象，扩展是它的 `.extension`。

| 选项 | 默认值 | 含义 |
|---|---|---|
| `settings.enabled` | `true` | 是否自动压缩 |
| `settings.reserveTokens` | `16384` | 给摘要请求和模型输出留出的 token 数。上下文超过“窗口减去它”时压缩 |
| `settings.keepRecentTokens` | `20000` | 压缩时大约保留多少 token 的最近内容不动 |
| `auto` | `true` | 设为 `false` 时不在请求前自动压缩，溢出恢复和手动压缩不受影响 |
| `summaryModel` | 无 | 用另一个模型写摘要：`{ transport, model, maxOutputTokens? }`。不给时用 Agent 自己的模型 |
| `retry` | 重试扩展的默认值 | 摘要请求自己的重试参数，字段同 `retry.enabled` 等四项 |
| `branchSummary.reserveTokens` | 同 `settings.reserveTokens` | 生成分支摘要时留出的 token 数 |
| `policy` | 内置策略 | 换掉“何时压缩、从哪里切、摘要怎么写”的整套策略 |
| `onEvent(event)` | 无 | 接收压缩事件，见下文 |

窗口很小时，`reserveTokens` 和 `keepRecentTokens` 都会被限制在窗口的四分之一以内。上面的例子窗口是 700，所以两者都是 175，阈值是 525。

### 返回对象上的方法

| 成员 | 作用 |
|---|---|
| `extension` | 放进注册表的扩展 |
| `compact(agent, options?)` | 现在就压缩。返回压缩结果；没有可压缩的内容时返回 `undefined`。`options` 可以给 `customInstructions`（对摘要的额外要求）、`signal` 和 `onEvent`（这次压缩的事件，见下文） |
| `request(customInstructions?)` | 在 Agent 的下一次请求之前压缩一次 |
| `usage(agent)` | 上下文有多满：`{ tokens, contextWindow?, reserveTokens? }`，可以用来显示“上下文已用百分之几” |
| `summarizer(agent)` | 返回一个生成分支摘要的函数，交给[会话导航](sessions.md#分支与回到之前的节点)用。换了 `policy` 而新策略不写分支摘要时返回 `undefined` |

<!-- snippet: examples/embed/reliability-compaction.ts#manual -->
```ts
// Compact now, between runs. Resolves to the result, or to undefined when there is nothing to
// compact yet; rejects when the compaction fails. The `onEvent` of createCompaction() reports the
// compactions the agent's runs make; to get the events of this one, pass an `onEvent` here.
const result = await compaction.compact(agent, { customInstructions: "Keep it to one sentence." });
console.log(`manual compaction: ${result ? `done, ${result.tokensBefore} tokens before` : "nothing to compact"}`);
```

`compact()` 失败时抛出 `TauError`，按 `code` 区分：`"busy"`（Agent 正在运行，手动压缩只能在两次提问之间做）、`"aborted"`（`signal` 触发）、`"cancelled"`（被某个扩展取消）、`"compaction_failed"`（摘要请求失败等其他原因）。

### 压缩事件

和重试一样，压缩事件通过 `onEvent` 回调到达，不在 `agent.prompt()` 的事件里。`onEvent` 报告的是运行过程中发生的压缩（自动、`request()` 请求的、溢出恢复）。手动调用 `compact()` 时，同样的事件在它返回或抛错之前发给它自己 `options` 里的 `onEvent`；返回值和抛出的错误说的是同一个结果。

| 事件 | 字段 | 含义 |
|---|---|---|
| `compaction` | `result`（含 `summary`、`tokensBefore`、`firstKeptEntryId`）、`reason` | 压缩完成。`reason` 是 `"threshold"`、`"manual"` 或 `"overflow"` |
| `compaction_failed` | `reason`、`errorMessage?`、`aborted` | 压缩失败或被取消。自动压缩失败时这一轮照常继续，只是没有压缩。没有可压缩的内容不算失败，这时不发任何事件 |
| `summarization_retry_scheduled` | `attempt`、`maxAttempts`、`delayMs`、`errorMessage` | 摘要请求失败，准备重试 |
| `summarization_retry_attempt_start` | `source` | 摘要请求的一次重试开始 |
| `summarization_retry_finished` | 无 | 摘要请求的重试结束 |

压缩需要一次甚至几次额外的模型请求，这段时间里宿主收不到新的事件。耗时取决于模型服务和要总结的内容有多长。宿主可以在收到 `compaction` 事件时提示用户上下文已经整理过。

## 两个一起装

顺序是固定的：压缩在最前，重试在最后，你自己的扩展和审批在中间。

```ts
const registry = await ExtensionRegistry.load([
	compaction.extension,
	// your own extensions, then the approval step
	retry.extension,
]);
```

[标准组合](standard-assembly.md)按这个顺序替你排好，并且把摘要模型和备用模型的通道也接上它的协议事件。除非只需要其中一个，否则建议用它。

## 相关

- [出错时](errors.md)
- [标准组合](standard-assembly.md)
- [会话存盘与续接](sessions.md)
- [不用密钥测试你的宿主](testing.md)
- [内置扩展包一览](../extensions/built-in.md)
