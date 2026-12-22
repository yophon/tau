# 不用密钥测试你的宿主

这一页讲怎么给嵌入了 tau 的程序（下文叫宿主）写自动化测试。`@yophon/tau-kernel/testing` 里的 `scriptedTransport` 是一个按剧本回复的模型通道（模型通道是把请求发给模型并流式返回回复的那个函数）。你把它交给一个真的 `Agent`，模型这一层就不需要密钥、不联网，回复每次都一样。其余部分都是真的：自己的工具、审批、会话存储和事件处理照常运行，工具如果自己联网或读时间，测试里也照做。

下面是一个完整的测试文件的开头。被测的是一个查订单的工具：

<!-- snippet: examples/embed/testing-host.test.ts#setup -->
```ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	Agent,
	type AgentEvent,
	type AssistantMessage,
	type ChatTransport,
	defaultPlatform,
	errorResult,
	messageText,
	type Tool,
	textResult,
} from "@yophon/tau-kernel";
import {
	assistantMessage,
	type ScriptedReply,
	type ScriptedTransportOptions,
	scriptedTransport,
} from "@yophon/tau-kernel/testing";

const ORDERS: Record<string, string> = { "1001": "shipped", "1002": "being packed" };

/** The code under test. In your project it is imported from the application. */
const lookupOrder: Tool = {
	name: "lookup_order",
	description: "The status of an order.",
	parameters: {
		type: "object",
		properties: { id: { type: "string", description: "Order number" } },
		required: ["id"],
	},
	async execute(args) {
		const status = ORDERS[String(args.id)];
		return status ? textResult(status) : errorResult(`There is no order ${String(args.id)}.`);
	},
};

/** An agent whose model follows `replies`: the n-th request gets the n-th reply. */
function start(replies: ScriptedReply[], options?: ScriptedTransportOptions) {
	const transport = scriptedTransport(replies, options);
	const agent = new Agent({
		platform: defaultPlatform(),
		model: { id: "scripted" },
		transport,
		tools: [lookupOrder],
	});
	return { agent, transport };
}

/** Run one prompt to its end and return every event the host received. */
async function ask(agent: Agent, input: string): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of agent.prompt(input)) events.push(event);
	return events;
}

const lookup = (id: unknown): ScriptedReply => ({ toolCalls: [{ name: "lookup_order", arguments: { id } }] });
```

第一条测试：模型调用工具，内核执行它并把结果发回给模型。

<!-- snippet: examples/embed/testing-host.test.ts#test-tool -->
```ts
test("a tool call is run and its result is sent back to the model", async () => {
	// Both replies are fixed in advance: the second one does not read the tool's result.
	const { agent, transport } = start([lookup("1001"), "Order 1001 has shipped."]);

	const events = await ask(agent, "Where is order 1001?");

	// What the host received: the answer as text deltas.
	const text = events.map((event) => (event.type === "text_delta" ? event.delta : "")).join("");
	assert.equal(text, "Order 1001 has shipped.");
	// What the model was sent: the second request ends with the tool's result.
	const result = transport.requests[1].messages.at(-1);
	assert.ok(result?.role === "toolResult" && !result.isError);
	assert.equal(messageText(result), "shipped");
	// Every scripted reply was used: the run made exactly the requests the test expected.
	assert.equal(transport.remaining, 0);
});
```

剧本里的两条回复都是事先写死的，第二条并不会去读工具结果。所以测试分别断言了两件事：宿主收到了什么文字，第二次请求里带着什么工具结果。

完整的文件是 [`examples/embed/testing-host.test.ts`](../../../examples/embed/testing-host.test.ts)。在仓库根目录运行：

```bash
node --test examples/embed/testing-host.test.ts
```

## 在自己的项目里运行

例子用 Node 自带的测试运行器（`node:test`）和断言库（`node:assert/strict`），不需要别的测试框架。需要 Node 22.19 或更高版本，它可以直接运行 `.ts` 文件。怎么把 tau 的包装进自己的项目、`package.json` 里的 `"type": "module"`、类型检查用的 `tsconfig.json`，见[快速开始](../guide/quickstart.md#在自己的项目里使用)。在那个基础上加一条脚本：

```json
{
  "scripts": { "test": "node --test" }
}
```

- `node --test` 不带参数时运行项目里所有 `*.test.ts`、`*.test.js` 等文件，带路径时只运行那一个。
- Node 直接运行 `.ts` 文件时只去掉类型标注，不做类型检查。测试通过不代表类型正确，类型检查要另外运行 `tsc`。
- `scriptedTransport` 不依赖 `node:test`，换成别的测试框架也可以。

## 剧本怎么写

```ts
function scriptedTransport(replies: readonly ScriptedReply[], options?: ScriptedTransportOptions): ScriptedTransport;

type ScriptedMessage =
	| string
	| { text?: string; toolCalls?: readonly ScriptedToolCall[]; stopReason?: "length" }
	| { error: string | Error };
type ScriptedReply = ScriptedMessage | ((request: TransportRequest) => ScriptedReply | Promise<ScriptedReply>);

interface ScriptedToolCall { name: string; arguments?: Record<string, unknown>; id?: string }
interface ScriptedTransportOptions { chunkSize?: number }
```

第 n 次模型请求得到 `replies` 的第 n 项。每一项有五种写法：

| 写法 | 模型的回复 |
| --- | --- |
| `"一段文字"` | 一条文字回复，`stopReason` 是 `"stop"` |
| `{ toolCalls: [{ name, arguments?, id? }] }`，可以再带 `text` | 调用工具，`stopReason` 是 `"toolUse"`。带 `text` 时文字排在调用前面。不写 `arguments` 是空对象。不写 `id` 的调用依次得到 `call_1`、`call_2`……，整个剧本共用一个计数，自己写了 `id` 的调用不占号 |
| `{ text, stopReason: "length" }`，也可以带 `toolCalls` | 被输出上限截断的回复，`stopReason` 是 `"length"`。里面的工具调用不会执行 |
| `{ error: "…" }` | 这次请求失败。内核把它记成一条 `stopReason` 为 `"error"` 的回复，`errorMessage` 是这段文字。也可以给一个 `Error` 对象，通道把它原样抛出，用来测按错误码判断的逻辑 |
| `(request) => 上面任意一种` | 收到请求之后现算。可以是异步函数，也可以返回另一个函数。函数里抛出的错误从 `prompt()` 原样抛出，见下文“在回复函数里断言” |

通常模型调用工具之后，内核会带着工具结果再请求一次，所以一次工具调用要配两项：调用本身，和看到结果之后的回复。运行在这批工具之后直接结束时没有这第二次请求：这一批的**每个**结果都带 `terminate: true`，或者宿主的 `finishTurn` 要求结束，并且队列里没有排着的插话或后续消息。剧本的项数和实际请求数对不上时，测试会失败，见下文“剧本用完之后”。

返回的通道比普通通道多两个属性：

| 属性 | 含义 |
| --- | --- |
| `transport.requests` | 到目前为止收到的全部请求，按顺序。每一项的 `messages` 是那次请求发给模型的全部消息 |
| `transport.remaining` | 剧本里还没用掉的项数。在测试结尾断言它为 0，可以发现运行比预期少发了请求 |

`chunkSize` 决定文字怎么分成 `text_delta` 事件。不传时每段非空文字是一个 `text_delta`；传一个正整数时按这么多个字符一段发出，用来测流式显示，或者给取消留出时机。工具调用不拆分：宿主不会收到 `tool_call_delta`，调用随整条回复在 `assistant_message` 里到达，然后是 `tool_start`。`chunkSize` 不是正整数时，`scriptedTransport()` 抛出 `TauError`，`code` 为 `"invalid_options"`。

回复里的其他字段是固定的：`provider` 和 `api` 都是 `"scripted"`，`model` 是请求里的模型名，`usage` 全为 0。

### 剧本用完之后

请求数超过剧本的项数时，通道在被调用的那一刻抛出 `TauError`，`code` 为 `"invalid_state"`。这个错误不会被记成一条出错的回复，它让 `prompt()` 直接抛出，测试因此失败，而不是悄悄通过：

<!-- snippet: examples/embed/testing-host.test.ts#test-script-end -->
```ts
test("a script that is too short rejects the run", async () => {
	// The tool call needs a second request, and the script has no reply for it.
	const { agent } = start([lookup("1001")]);

	await assert.rejects(ask(agent, "Where is order 1001?"), /request 2 has no scripted reply \(the script has 1\)/);
});
```

## 断言模型看到了什么

宿主的大多数行为最后都体现为“模型下一次请求里有什么”。`transport.requests[n].messages` 就是第 n+1 次请求的内容：

<!-- snippet: examples/embed/testing-host.test.ts#test-bad-arguments -->
```ts
test("arguments that do not match the schema never reach the tool", async () => {
	const { agent, transport } = start([lookup(1001), lookup("1001"), "Order 1001 has shipped."]);

	await ask(agent, "Where is order 1001?");

	// The first call passed a number. The model was told, and its second call was run.
	const results = transport.requests[2].messages.filter((message) => message.role === "toolResult");
	assert.match(messageText(results[0]), /^Invalid arguments for lookup_order: /);
	assert.equal(messageText(results[1]), "shipped");
});
```

读请求内容时常用的几个函数，都从 `@yophon/tau-kernel` 导入：

| 想看什么 | 写法 |
| --- | --- |
| 一条消息的文字 | `messageText(message)` |
| 工具结果 | `request.messages.filter((message) => message.role === "toolResult")` |
| 系统提示词 | `getCurrentSystemPrompt(request.messages)` |
| 模型能看到哪些工具 | `getCurrentTools(request.messages).map((tool) => tool.name)` |
| 这次请求发往哪个模型 | `request.model` |

要分清两个地方：`transport.requests` 是**发给模型的**，`agent.messages` 是**留在对话里的**。配了系统提示词或工具时，两边都多出一条 `role` 为 `"system"` 的消息，数消息条数时要算上它。新对话里它是第一条；从 `initialMessages` 给的历史开始时，它排在那段历史之后。

需要让回复依赖请求内容时，用函数写法：

<!-- snippet: examples/embed/testing-host.test.ts#test-request -->
```ts
test("a reply can be computed from the request it answers", async () => {
	const { agent } = start([
		lookup("1002"),
		// A function receives the request and returns any of the other forms.
		(request) => `The order is ${messageText(request.messages.at(-1)!)}.`,
	]);

	await ask(agent, "Where is order 1002?");

	assert.equal(messageText(agent.messages.at(-1)!), "The order is being packed.");
});
```

## 测取消

`scriptedTransport` 在发出每个事件之前检查请求的取消信号。信号已经触发时，它以“请求被取消”结束这次请求，内核把已经流出的部分记成一条 `stopReason` 为 `"aborted"` 的回复。用 `chunkSize` 把文字分成几段，就有了取消的时机：

<!-- snippet: examples/embed/testing-host.test.ts#test-cancel -->
```ts
test("cancelling while the model answers keeps what had streamed", async () => {
	// chunkSize splits the text into deltas of 6 characters, so there is a moment to cancel at.
	const { agent } = start(["Order 1001 has shipped."], { chunkSize: 6 });

	const events: AgentEvent[] = [];
	for await (const event of agent.prompt("Where is order 1001?")) {
		events.push(event);
		if (event.type === "text_delta") agent.abort();
	}

	assert.deepEqual(events.at(-1), { type: "agent_settled", aborted: true });
	const last = agent.messages.at(-1);
	assert.ok(last?.role === "assistant" && last.stopReason === "aborted");
	assert.equal(messageText(last), "Order ");
	assert.equal(agent.isIdle, true);
});
```

取消正在执行的工具、取消之后队列里的消息，见[运行控制](control.md)。

## 测失败的请求和重试

`{ error }` 让一次请求失败。`prompt()` 不抛出，结果在最后一条回复里。出错的回复留在 `agent.messages` 里，但不会出现在下一次请求里：

<!-- snippet: examples/embed/testing-host.test.ts#test-failed-request -->
```ts
test("a failed request ends the run with an error reply", async () => {
	const { agent, transport } = start([{ error: "HTTP 500: upstream down" }, "Order 1001 has shipped."]);

	// prompt() does not throw for a failed request.
	await ask(agent, "Where is order 1001?");
	const failed = agent.messages.at(-1);
	assert.ok(failed?.role === "assistant" && failed.stopReason === "error");
	assert.equal(failed.errorMessage, "HTTP 500: upstream down");

	await ask(agent, "Try again.");
	// The failed reply stays in the conversation for the UI to show. The kernel leaves it out of the
	// next request: the model reads the two questions and nothing between them.
	assert.ok(agent.messages.includes(failed));
	const sent = transport.requests[1].messages.map((message) => message.role);
	assert.deepEqual(
		sent.filter((role) => role !== "system"),
		["user", "user"],
	);
});
```

测重试要注意两点。第一，剧本制造的失败只有一段文字，重试扩展这时按文字判断这次失败值不值得重试，所以文字要像真的，比如 `HTTP 429: rate limit exceeded`，哪些文字算数见下表。第二，**重试之前的等待是真实的**：扩展调用 `platform.sleep`，默认第一次等 2 秒，之后每次加倍。测试里把 `baseDelayMs` 调到 1。

下面三段取自另一个测试文件 [`examples/embed/assistant.test.ts`](../../../examples/embed/assistant.test.ts)，被测的是一个完整的便签助手，它用[标准组合](standard-assembly.md)装了审批和重试。这个文件有自己的 `start`，和上面那个不是同一个函数：它调用示例里的 `createAssistant` 构造助手，用 `scriptedTerminal` 代替真实终端（`keys` 是用户依次按下的键），`retryDelayMs` 最终传给重试扩展的 `baseDelayMs`。

<!-- snippet: examples/embed/assistant.test.ts#test-setup -->
```ts
/** The assistant over a scripted model. `replies` answer the requests in order; `keys` answer the approval questions. */
async function start(t: TestContext, replies: ScriptedReply[], keys: Key[] = []) {
	const dataDir = mkdtempSync(join(tmpdir(), "tau-example-test-"));
	let screen = "";
	const terminal = scriptedTerminal((text) => {
		screen += text;
	});
	terminal.type(...keys);
	const transport = scriptedTransport(replies);
	const assistant = await createAssistant({
		model: "scripted",
		transport,
		platform: defaultPlatform(),
		dataDir,
		terminal,
		// Retries wait for real: keep the test fast.
		retryDelayMs: 1,
	});
	t.after(async () => {
		await assistant.close();
		rmSync(dataDir, { recursive: true, force: true });
	});
	return { assistant, transport, screen: () => screen };
}
```

<!-- snippet: examples/embed/assistant.test.ts#test-retry -->
```ts
test("a rate-limited request is retried and the question is answered", async (t) => {
	const { assistant, transport, screen } = await start(t, [
		{ error: "HTTP 429: rate limit exceeded" },
		"You have four notes.",
	]);

	const outcome = await assistant.ask("How many notes do I have?");

	assert.deepEqual(outcome, { status: "answered" });
	assert.equal(transport.requests.length, 2);
	assert.match(screen(), /\[retry 1\/3\] HTTP 429/);
	assert.match(screen(), /You have four notes\./);
});
```

重试的选项和事件、失败的尝试在事件里长什么样，见[重试与压缩](reliability.md)。

### 哪些错误文字会被重试

重试扩展对剧本里 `{ error }` 的文字做不区分大小写的匹配。写法里的空格位置也可以是下划线、连字符或者什么都没有，例如 `rate limit`、`rate_limit`、`ratelimit` 都算。按下面的顺序判断，先命中的决定结果：

| 顺序 | 文字里含有 | 结果 |
| --- | --- | --- |
| 1 | 超出上下文窗口的写法，例如 `prompt is too long`、`exceeds the context window`、`maximum context length is 8192 tokens`、`context_length_exceeded`、`too many tokens`，或者以 `HTTP 413` 开头 | 不重试，交给压缩扩展处理。含 `rate limit`、`too many requests` 的不算这一类 |
| 2 | 额度和账单：`GoUsageLimitError`、`FreeUsageLimitError`、`Monthly usage limit reached`、`available balance`、`insufficient balance`（`quota`、`credit`、`funds` 同样）、`payment required`、`out of budget`、`quota exceeded`、`billing`、`subscription_sharing_usage_limit_exceeded`、`subscription_sharing_workplace_individual_usage_limit_exceeded` | 不重试，即使同时含有下面的写法（例如 `HTTP 429: insufficient_quota`） |
| 3 | 状态码，作为独立的数字出现：`429`、`500`、`502`、`503`、`504`、`520`、`524`、`529`。例如 `HTTP 500: upstream down`、`HTTP 502: bad gateway` | 重试 |
| 3 | 限流和过载：`rate limit`、`too many requests`、`overloaded`、`server_busy`、`servers are currently busy`、`currently experiencing high demand`、`model is at capacity`、`ResourceExhausted`、`subscription_sharing_usage_unavailable`、`subscription_sharing_user_unavailable` | 重试 |
| 3 | 服务端出错：`unavailable`（文字以 `HTTP 4xx` 开头时只认 `service unavailable` 和 `service is temporarily unavailable`）、`server error`、`internal error`、`provider returned an error`、`unable to forward upstream`、`upstream request failed`、`upstream_stream_read_error`、`exceeded request buffer limit while retrying upstream` | 重试 |
| 3 | 网络：`network`（文字以 `HTTP 4xx` 开头时只认 `network error` 和 `network request failed`）、`upstream connect`、`connection error`、`connection refused`、`connection lost`、`other side closed`、`fetch failed`、`getaddrinfo`、`ECONNRESET`、`ECONNREFUSED`、`ENOTFOUND`、`EAI_AGAIN`、`reset before headers`、`socket hang up`、`socket connection was closed`、`request to <地址> failed, reason:` | 重试 |
| 3 | 超时和流中断：`timeout`、`timed out`、`terminated`、`stream was interrupted`、`stream read failed`、`ended without`、`stream ended before message_stop`、`stream ended before a terminal response event`、`stream disconnected before completion`、`pending stream has been canceled`、`http2 stream failed`、`http/2 stream failed`、`http2 request did not get a response`、`websocket closed`、`websocket error` | 重试 |
| 3 | 服务要求重试：`retry delay`、`you can retry your request`、`try your request again`、`please retry your request` | 重试 |
| 4 | 都不含，例如 `HTTP 400: bad request`、`HTTP 401: invalid API key`、`HTTP 404: not found`、`HTTP 501: not implemented` | 不重试 |

“独立的数字”指前后不紧挨着字母或数字：`HTTP 500: …` 算，`request id a500b` 不算。第 1 类的完整写法见 [`packages/providers/src/shared/retry.ts`](../../../packages/providers/src/shared/retry.ts) 里的 `OVERFLOW_PATTERNS`。

配了备用模型时，切不切换看失败的原因，见[备用模型](reliability.md#备用模型)。文字以 `HTTP <状态码>` 开头时按状态码认，和收到真实的 HTTP 响应一样：`HTTP 500: …`、`HTTP 502: …` 都是 `"overloaded"`，`HTTP 400: …` 认不出原因、不切换。其他文字先看第 2 类和 `402`（`"billing"`），再看 `401`、`403`、`unauthorized`、`forbidden`、`invalid api key`、`authentication`（`"auth"`），最后看第 3 类：`429`、`rate limit`、`too many requests`、`ResourceExhausted`、`retry delay` 是 `"rate_limit"`，网络、超时和流中断的写法是 `"network"`，其余都是 `"overloaded"`。

## 测审批

审批的提问函数是宿主自己写的，测试里要让它按预定的答案回答。上面的 `start` 是通过脚本化的终端做到的。这条测试里用户对删除操作回答了 `n`：

<!-- snippet: examples/embed/assistant.test.ts#test-approval -->
```ts
test("a declined delete leaves the note and tells the model why", async (t) => {
	const { assistant, transport } = await start(
		t,
		[{ toolCalls: [{ name: "delete_note", arguments: { id: "n2" } }] }, "I left the note alone."],
		["n"],
	);

	const outcome = await assistant.ask("Delete the dentist note.");

	assert.deepEqual(outcome, { status: "answered" });
	assert.ok(assistant.notes.all().some((note) => note.id === "n2"));
	// `requests` is what the model was sent. The second request ends with the result of the call.
	const result = transport.requests[1].messages.at(-1);
	assert.ok(result?.role === "toolResult" && result.isError);
	assert.match(messageText(result), /approval declined/);
	// Every scripted reply was asked for: the host made no more and no fewer requests than expected.
	assert.equal(transport.remaining, 0);
});
```

被拒绝的调用不会执行，模型收到一条说明原因的错误结果，这正是第二次请求末尾断言的内容。审批的配置见[审批](approvals.md)。

## 构造消息：`assistantMessage`

```ts
function assistantMessage(reply: ScriptedMessage): AssistantMessage;
```

`assistantMessage` 用和剧本相同的写法构造一条完整的助手消息，必填字段都替你填好。它有两个用处。

一是给 Agent 准备一段已有的对话：

<!-- snippet: examples/embed/testing-host.test.ts#test-seed -->
```ts
test("a conversation can start from earlier messages", async () => {
	const transport = scriptedTransport(["It arrives tomorrow."]);
	const agent = new Agent({
		platform: defaultPlatform(),
		model: { id: "scripted" },
		transport,
		// assistantMessage() builds a complete reply from the same forms a script uses.
		initialMessages: [
			{ role: "user", content: "Where is order 1001?", timestamp: Date.now() },
			assistantMessage("Order 1001 has shipped."),
		],
	});

	await ask(agent, "When does it arrive?");

	const sent = transport.requests[0].messages.map(messageText);
	assert.deepEqual(sent, ["Where is order 1001?", "Order 1001 has shipped.", "When does it arrive?"]);
});
```

二是自己写一个通道，返回剧本表达不了的回复。剧本的回复用量全为 0，要测读取 token 用量的代码，就得自己给出整条消息。

模型通道的类型是 `ChatTransport`（从 `@yophon/tau-kernel` 导入）：一个收到请求、返回异步生成器的函数。生成器产出的是**通道事件**，和宿主从 `agent.prompt()` 读到的事件不是同一套：`text_delta`、`reasoning_delta`、`tool_call_delta`、`tool_call` 表示流出的内容，最后必须有一个 `response_end`，带着整条 `AssistantMessage`。最简单的通道只产出一个 `response_end`：

<!-- snippet: examples/embed/testing-host.test.ts#test-own-transport -->
```ts
test("a channel of your own can return what a script cannot", async () => {
	// A script reports no token usage. Fill it in on a whole message to test code that reads it.
	const reply: AssistantMessage = assistantMessage("Order 1001 has shipped.");
	reply.usage = { ...reply.usage, input: 1200, output: 34, totalTokens: 1234 };
	const transport: ChatTransport = async function* () {
		yield { type: "response_end", message: reply };
	};
	const agent = new Agent({ platform: defaultPlatform(), model: { id: "scripted" }, transport });

	await ask(agent, "Where is order 1001?");

	const last = agent.messages.at(-1);
	assert.ok(last?.role === "assistant");
	assert.equal(last.usage.totalTokens, 1234);
});
```

自己写通道时有三条约定：

- 请求失败要在迭代过程中抛出，或者以一条 `stopReason` 为 `"error"` 的回复收尾。在被调用时就直接抛出的错误从 `prompt()` 抛出，不会变成一条回复。
- 请求带着取消信号，触发后应当停下。
- `request.messages` 里没有出错和被取消的回复，内核已经去掉了，通道不用再过滤。

## 在回复函数里断言

回复函数收到这次请求，可以当场检查它。函数里抛出的错误，包括断言失败，会从 `prompt()` 原样抛出，所以测试会失败，不会被当成一次请求失败：

<!-- snippet: examples/embed/testing-host.test.ts#test-assert-in-reply -->
```ts
test("an assertion inside a reply function fails the test", async () => {
	const { agent } = start([
		(request) => {
			// This assertion fails. prompt() throws what a reply function throws, unchanged. Without
			// the assert.rejects() below, this test would fail with the assertion's own message.
			assert.equal(messageText(request.messages.at(-1)!), "Where is order 1002?");
			return "not reached";
		},
	]);

	await assert.rejects(ask(agent, "Where is order 1001?"), assert.AssertionError);
});
```

要模拟一次请求失败，返回 `{ error }`，不要抛错。函数返回的不是上面表里的任何一种写法时，`prompt()` 抛出 `TauError`，`code` 为 `"invalid_options"`。

## 测线上格式

`scriptedTransport` 替换的是模型和网络这一层，不经过线上格式：请求体怎么拼、流怎么解析、各家服务的错误长什么样，都没有被测到。

要测这一层，用 `@yophon/tau-providers` 的真实通道，把它指向本机启动的一个假 HTTP 服务，或者给它一个 `fetch` 被替换掉的 `Platform`。这两种做法都不需要真实的密钥；通道配置里的 `apiKey` 是必填字段时，随便填一个字符串。

### 用本机的假 HTTP 服务

下面这个假服务说 OpenAI 兼容的 Chat Completions 流式格式，只监听 `127.0.0.1`。第 n 次请求得到 `answers` 的第 n 项：一串流分片，或者一个 HTTP 错误；`breakAfter` 让它发完某个分片后直接断开连接。取自 [`examples/embed/testing-http.test.ts`](../../../examples/embed/testing-http.test.ts)：

<!-- snippet: examples/embed/testing-http.test.ts#server -->
```ts
/** One answer of the fake model: stream chunks (optionally cut off), or an HTTP error. */
type FakeAnswer = { chunks: unknown[]; breakAfter?: number } | { status: number; body: string };

/** An OpenAI-compatible model server on 127.0.0.1. The n-th request gets the n-th answer. */
async function startFakeModel(answers: FakeAnswer[]) {
	const requests: { path: string | undefined; body: Record<string, unknown> }[] = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			requests.push({ path: req.url, body: JSON.parse(body) });
			const answer = answers[requests.length - 1] ?? { status: 500, body: "no answer prepared" };
			if ("status" in answer) {
				// Any status other than 2xx fails the request with "HTTP <status>: <body>".
				res.writeHead(answer.status, { "content-type": "application/json" });
				res.end(answer.body);
				return;
			}
			// Server-sent events: one `data:` line per chunk, a blank line after each.
			res.writeHead(200, { "content-type": "text/event-stream" });
			for (const [index, chunk] of answer.chunks.entries()) {
				// Drop the connection in the middle of the stream, once this chunk has been sent.
				if (index === answer.breakAfter) {
					res.write(`data: ${JSON.stringify(chunk)}\n\n`, () => setTimeout(() => res.destroy(), 20));
					return;
				}
				res.write(`data: ${JSON.stringify(chunk)}\n\n`);
			}
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		// The transport appends /chat/completions to the base URL itself.
		baseUrl: `http://127.0.0.1:${port}/v1`,
		requests,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}
```

流里的每个分片是一行 `data: <JSON>`，后面跟一个空行。下面三个函数构造三种分片：

<!-- snippet: examples/embed/testing-http.test.ts#chunks -->
```ts
// The chunks of a Chat Completions stream. A reply must end with a chunk that has a finish_reason:
// "stop" after text, "tool_calls" after tool calls.
const text = (content: string) => ({ choices: [{ index: 0, delta: { content } }] });
const toolCall = (id: string, name: string, args: Record<string, unknown>) => ({
	choices: [
		{
			index: 0,
			delta: { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] },
		},
	],
});
const finish = (reason: "stop" | "tool_calls") => ({ choices: [{ index: 0, delta: {}, finish_reason: reason }] });
```

通道对响应的要求：

- 状态码不是 2xx 时，这次请求失败，`errorMessage` 是 `HTTP <状态码>: <响应体>`。
- 文字放在 `choices[0].delta.content` 里，可以分成任意多个分片，每个分片是一个 `text_delta`。
- 工具调用放在 `choices[0].delta.tool_calls` 里，`index` 相同的分片属于同一个调用，`arguments` 的文字按顺序拼起来。
- 最后必须有一个分片带 `finish_reason`：`"stop"`、`"tool_calls"` 或 `"length"`。流结束时一直没有 `finish_reason`，请求以 `Stream ended without finish_reason` 失败；其他值也算失败，文字是 `Provider finish_reason: <值>`。
- 结尾的 `data: [DONE]` 可有可无。

让 `@yophon/tau-providers` 的 `createOpenAICompatTransport` 指向它。`baseUrl` 写到版本那一段为止，通道自己在后面接 `/chat/completions`；`apiKey` 可以不给：

<!-- snippet: examples/embed/testing-http.test.ts#agent -->
```ts
/** An agent whose transport is the real OpenAI-compatible one, sending to the fake server. */
function agentFor(baseUrl: string): Agent {
	const platform = defaultPlatform();
	// No API key is needed: the fake server does not check one.
	const transport = createOpenAICompatTransport({ baseUrl, model: "fake-model" }, platform);
	return new Agent({ platform, model: { id: "fake-model" }, transport, tools: [lookupOrder] });
}
```

一次工具调用加一段分成两片的回答：

<!-- snippet: examples/embed/testing-http.test.ts#test-stream -->
```ts
test("a streamed answer and a tool call go through the wire format", async (t) => {
	const model = await startFakeModel([
		{ chunks: [toolCall("call_1", "lookup_order", { id: "1001" }), finish("tool_calls")] },
		{ chunks: [text("Order 1001 "), text("has shipped."), finish("stop")] },
	]);
	t.after(model.close);
	const agent = agentFor(model.baseUrl);

	const events = await ask(agent, "Where is order 1001?");

	assert.deepEqual(deltas(events), ["Order 1001 ", "has shipped."]);
	assert.equal(model.requests[0].path, "/v1/chat/completions");
	// The second request body carries the tool's result in the wire format.
	const sent = model.requests[1].body.messages as { role: string; content: unknown }[];
	assert.deepEqual(sent.at(-1), { role: "tool", content: "shipped", tool_call_id: "call_1" });
});
```

非 2xx 的响应：

<!-- snippet: examples/embed/testing-http.test.ts#test-http-error -->
```ts
test("a response other than 2xx ends the run with an error reply", async (t) => {
	const model = await startFakeModel([{ status: 500, body: '{"error":"upstream down"}' }]);
	t.after(model.close);
	const agent = agentFor(model.baseUrl);

	await ask(agent, "Where is order 1001?");

	const last = agent.messages.at(-1);
	assert.ok(last?.role === "assistant" && last.stopReason === "error");
	assert.equal(last.errorMessage, 'HTTP 500: {"error":"upstream down"}');
});
```

测完在 `t.after()` 里关掉服务。`closeAllConnections()` 先断开还开着的连接，否则 `close()` 要等它们自己结束。

### 流到一半断开

剧本表达不了“回复流到一半断开”：`{ error }` 让请求在流出任何内容之前就失败。要复现这种情况有两种做法。

一是自己写一个通道，先产出几段文字再抛出错误。下面的通道第一次请求时这样做，之后交给剧本，取自 `examples/embed/reliability-retry.ts`。“哪些失败会重试”按错误文字判断，这里的 `stream was interrupted` 在可重试的写法里：

<!-- snippet: examples/embed/reliability-retry.ts#breaks-off -->
```ts
/** A model whose first reply breaks off in the middle of the text. */
function breaksOffOnce(then: ScriptedReply): ChatTransport {
	const rest = scriptedTransport([then]);
	let first = true;
	return (request) => {
		if (!first) return rest(request);
		first = false;
		return (async function* () {
			yield { type: "text_delta" as const, delta: "The capital of Fr" };
			throw new TauError("stream_error", "stream was interrupted");
		})();
	};
}
```

二是让上面的假服务中途断开连接。这同时测到了真实通道的处理：已经流出的文字留在出错的回复里，`errorMessage` 以 `Stream read failed: ` 开头（在 Node 上是 `Stream read failed: terminated (other side closed)`），属于可重试的失败：

<!-- snippet: examples/embed/testing-http.test.ts#test-break -->
```ts
test("a stream that breaks off keeps what had arrived", async (t) => {
	const model = await startFakeModel([{ chunks: [text("Order 1001 "), text("has")], breakAfter: 1 }]);
	t.after(model.close);
	const agent = agentFor(model.baseUrl);

	const events = await ask(agent, "Where is order 1001?");

	assert.deepEqual(deltas(events), ["Order 1001 ", "has"]);
	const last = agent.messages.at(-1);
	assert.ok(last?.role === "assistant" && last.stopReason === "error");
	assert.equal(messageText(last), "Order 1001 has");
	// The text the retry extension matches: a dropped connection is a failure worth retrying.
	assert.match(last.errorMessage ?? "", /^Stream read failed: /);
});
```

断开要在分片真正发出之后：示例在 `res.write()` 的回调里等一小会儿再 `res.destroy()`，否则客户端可能一个分片都收不到。

## 相关

- [出错时](errors.md)：失败、截断、取消各自的结局和判断方法
- [运行控制](control.md)：取消、插话、后续消息
- [审批](approvals.md) · [重试与压缩](reliability.md)
- [测试扩展](../extensions/testing.md)：同一套工具用来测自己写的扩展
