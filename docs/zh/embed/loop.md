# 轻量循环：宿主自己保存消息

这一页讲 `@yophon/tau-kernel/loop` 的 `runLoop()`。它适合已经有自己的消息存储的宿主（你写的、嵌入了 tau 的程序），比如消息本来就在业务数据库里：每次调用时你把历史交给它，它请求模型、执行工具，把新产生的每条消息交还给你保存。没有 `Agent` 对象，没有会话日志，也没有扩展。

<!-- snippet: examples/loop/main.ts#memory -->
```ts
// The host owns the conversation: here it is just an array.
const history: AgentMessage[] = [];

// `append` is called once for each new message, in order: the question, then every reply and tool
// result. The first run also stores a system message, which records the system prompt and the tools
// the model was told about: keep it with the rest. runLoop() works on a private copy of `history`,
// so pushing to the same array while it runs is safe.
const remember = (message: AgentMessage): void => {
	history.push(message);
};

console.log("> What is the capital of France?");
await show(
	runLoop({
		...channel(["The capital of France is Paris."]),
		systemPrompt: SYSTEM_PROMPT,
		history,
		input: "What is the capital of France?",
		append: remember,
	}),
);

// The second call passes what the first one stored, so the model sees the whole conversation.
console.log("> And of Italy?");
await show(
	runLoop({
		...channel([(request) => `Rome. (This request carried ${request.messages.length} messages.)`]),
		systemPrompt: SYSTEM_PROMPT,
		history,
		input: "And of Italy?",
		append: remember,
	}),
);
console.log(`stored: ${history.map((message) => message.role).join(", ")}`);
```

输出：

```text
> What is the capital of France?
The capital of France is Paris.
> And of Italy?
Rome. (This request carried 4 messages.)
stored: system, user, assistant, user, assistant
```

`runLoop` 从 `@yophon/tau-kernel/loop` 导入，`AgentMessage` 类型从 `@yophon/tau-kernel` 导入，`SYSTEM_PROMPT` 是一个普通的字符串常量。`channel(replies)` 返回这次调用用的 `{ model, transport }`，默认是一个按剧本回复的模型通道，所以不需要密钥；`show(run)` 把事件打印出来。这两个函数的代码在下文。完整脚本是 [`examples/loop/main.ts`](../../../examples/loop/main.ts)，在仓库根目录运行：

```bash
node examples/loop/main.ts
```

## 什么时候用它

| | 轻量循环 `runLoop()` | 默认 `Agent` |
| --- | --- | --- |
| 对话保存在哪 | 宿主自己的存储。`runLoop` 不记任何东西，两次调用之间没有状态 | Agent 的会话日志，可以落到文件或你的存储里 |
| 一次调用做什么 | 回答一个输入，或者续接一段还没回答完的历史 | 相同，另外还能插话、排后续消息 |
| 工具、扩展 | 一组固定的工具，模型调用了就执行；没有扩展。完整的清单见下文“它没有什么” | 工具可以动态增减，可以装审批、重试、压缩等扩展 |
| 打包体积 | 不带工具时约为默认 `Agent` 的三分之一，带工具时约一半 | 数字见[三种入口怎么选](../guide/entry-points.md#各入口的打包体积) |

轮次循环本身是同一套代码：怎么读模型的流、工具怎么校验参数和并行执行、结果按什么顺序提交，两边完全一样。拿不准时先用 `Agent`，见[三种入口怎么选](../guide/entry-points.md)。

## 选项

```ts
function runLoop(options: LoopOptions): AsyncGenerator<AgentEvent>;
```

| 选项 | 类型 | 说明 |
| --- | --- | --- |
| `model` | `string` | 必填。请求里的模型名 |
| `transport` | `ChatTransport` | 必填。模型通道，即把请求发给模型并流式返回回复的函数。`@yophon/tau-providers` 提供四种协议的实现 |
| `input` | `UserContent`：字符串，或文字块加图片块的数组 | 这次的用户输入。省略表示不加新输入，续接 `history` |
| `history` | `readonly AgentMessage[]` | 之前保存的消息，按顺序。省略表示空历史 |
| `systemPrompt` | `string` | 系统提示词 |
| `tools` | `LoopTools` | 只能是 `fixedTools()` 的返回值，传别的东西（包括 `null`）抛出 `invalid_options`。省略表示不向模型声明任何工具 |
| `append` | `(message, info) => void \| Promise<void>` | 每产生一条消息调用一次，宿主在这里保存。见下文 |
| `signal` | 取消信号 | 触发后取消这次运行。标准的 `AbortSignal` 可以直接传 |
| `maxTurns` | `number` | 模型请求次数的上限，至少为 1。省略表示不限 |
| `thinkingLevel` | `"none"`、`"minimal"`、`"low"`、`"medium"`、`"high"`、`"xhigh"`、`"max"` | 随请求发给模型通道的思考档位。省略时请求里不带这个字段，用模型通道自己的配置 |

`runLoop()` 返回一个异步迭代器，调用本身不做任何事，运行从第一次读取开始。选项不合法、历史不成立这类错误也是在第一次读取时抛出。

例子里构造 `model` 和 `transport` 的函数：

<!-- snippet: examples/loop/main.ts#channel -->
```ts
/**
 * The model channel of one run. With --live it is the endpoint TAU_BASE_URL and TAU_MODEL name; otherwise
 * a scripted one that answers the n-th request with the n-th reply, so the example runs offline and
 * prints the same text every time.
 */
function channel(replies: ScriptedReply[]): { model: string; transport: ChatTransport } {
	if (!process.argv.includes("--live")) return { model: "scripted", transport: scriptedTransport(replies) };
	const { TAU_BASE_URL: baseUrl, TAU_MODEL: model, TAU_API_KEY: apiKey } = process.env;
	if (!baseUrl || !model) throw new Error("--live needs TAU_BASE_URL and TAU_MODEL");
	return { model, transport: createOpenAICompatTransport({ baseUrl, apiKey, model }, defaultPlatform()) };
}
```

## 事件

`runLoop` 产出的事件和默认 `Agent` 的宿主事件是同一个类型 `AgentEvent`，字段见[事件总表](../reference/events.md)。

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

- 正常结束时最后两个事件是 `agent_end`（带着整段历史）和 `agent_settled`。轻量循环没有队列也没有扩展，一次调用只有一个 `agent_end`。
- 事件只用来显示。保存消息靠 `append`：运行抛错或者宿主提前退出循环时没有 `agent_end`，但已经产生的消息都经过了 `append`。
- 模型请求在流式返回途中失败不会抛出，它是一条 `stopReason` 为 `"error"` 的回复，见下文“失败、取消和上限”。

## 工具

<!-- snippet: examples/loop/main.ts#tools -->
```ts
const FORECASTS: Record<string, string> = { Paris: "light rain, 18 C", Rome: "sunny, 27 C" };

const getWeather: Tool = {
	name: "get_weather",
	description: "Today's weather in a city.",
	// A JSON Schema object. Arguments are checked against it before execute() runs.
	parameters: {
		type: "object",
		properties: { city: { type: "string", description: "City name, e.g. Paris" } },
		required: ["city"],
	},
	async execute(args) {
		const forecast = FORECASTS[String(args.city)];
		// An error result goes back to the model like any other result, so it can correct itself.
		return forecast ? textResult(forecast) : errorResult(`No forecast for ${String(args.city)}`);
	},
};

// fixedTools() turns a list of tools into what runLoop() accepts. These tools run as soon as the
// model calls them: the lightweight loop has no approval step.
const tools = fixedTools([getWeather]);
```

`fixedTools` 从 `@yophon/tau-kernel/loop/tools` 导入，签名是：

```ts
function fixedTools(tools: readonly Tool[], options?: { timeoutMs?: number; sleep?: Platform["sleep"] }): LoopTools;
```

它单独占一个入口，是为了让不用工具的宿主不把工具调度的代码打进包里。

- 工具的写法和 `Agent` 的一样，见[自定义工具](tools.md)。参数先按 `parameters` 校验，再调用 `execute`。
- **没有审批。** 模型调用了就执行。需要先问用户的工具，要么在 `execute` 里自己问，要么改用 `Agent` 加[审批](approvals.md)。
- 工具集是固定的，只接受直接声明给模型的工具。名字重复，或者工具带有 `prepareLoadout`、`defaultActive: false`、不是 `"direct"` 的 `exposure`，`fixedTools()` 抛出 `TauError`，`code` 为 `"unsupported"`。`parameters` 不是 JSON Schema 对象时 `code` 为 `"invalid_tool"`。
- `timeoutMs` 给每次执行设时限，需要同时传 `sleep`（通常是 `defaultPlatform().sleep`）。超时后工具收到取消信号，它返回之后结果变成一条超时错误，只保留它自己报的用量。
- `execute` 的第四个参数只有 `model`、`signal`、`messages` 三个成员。在别的工具里调用工具的 `executeTool`、写会话的 `writer`、登记后台任务的 `tasks` 都没有。
- 不传 `tools` 而模型仍然发来了工具调用时，这个调用得到一条错误结果 `This agent runs no tools: <工具名>`，运行继续。

## 保存消息：`append`

下面把每条消息连同 `final` 一起追加到一个 JSONL 文件：一行一个 JSON 对象 `{ message, final }`，读的时候按行解析。`chatFile` 是这个文件的路径，文件读写用的是 `node:fs` 的同步函数。

<!-- snippet: examples/loop/main.ts#file-store -->
```ts
/** One line of the file: a message, and whether it ended its run. */
interface Row {
	message: AgentMessage;
	final: boolean;
}

function readRows(file: string): Row[] {
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as Row);
}

/**
 * `final` is true when, with this message stored, the history asks the model nothing more: normally
 * a reply that calls no tool. Writing it in the same line as the message means a restart can tell a
 * finished run from one that was cut off, whatever the moment the process died.
 */
function appendRow(file: string, message: AgentMessage, final: boolean): void {
	appendFileSync(file, `${JSON.stringify({ message, final })}\n`);
}
```

<!-- snippet: examples/loop/main.ts#file-run -->
```ts
await show(
	runLoop({
		...channel([
			{ toolCalls: [{ name: "get_weather", arguments: { city: "Paris" } }] },
			"Yes, take one: Paris has light rain today.",
		]),
		systemPrompt: SYSTEM_PROMPT,
		tools,
		history: readRows(chatFile).map((row) => row.message),
		input: "Do I need an umbrella in Paris today?",
		// When append throws or rejects, the run stops before the message is published or its tool starts.
		append: (message, { final }) => appendRow(chatFile, message, final),
	}),
);
```

输出：

```text
> Do I need an umbrella in Paris today?
[tool] get_weather({"city":"Paris"})
[tool result] light rain, 18 C
Yes, take one: Paris has light rain today.
stored: system
stored: user
stored: assistant
stored: toolResult
stored: assistant (final)
```

`append(message, { final })` 的约定：

- **每条新消息调用一次，按顺序。** 包括用户输入、每条回复、每条工具结果。
- **先保存，后执行。** `append` 在这条消息自己的事件（`assistant_message`、`tool_result`、`user_message`）发出之前、在回复里的工具开始执行之前被调用，内核等它返回。所以一旦工具开始执行，要求调用它的那条回复一定已经存好了。回复的文字增量（`text_delta` 等）在这之前已经发出，保存失败时界面上可能已经显示了这条回复。
- **`append` 抛错或返回被拒绝的 Promise，运行在这里停止**，`runLoop` 把这个错误抛给宿主。那条消息不算已保存，它的工具不会执行。
- 收到的消息是冻结的，不能修改。

**第一条消息可能是 system 消息。** 传了 `systemPrompt` 或 `tools` 时，第一次调用最先交给 `append` 的是一条 `role` 为 `"system"` 的消息，记录着提示词和向模型声明的工具。把它和其他消息一起保存、一起传回来。之后的调用只要提示词和工具没变，就不会再产生 system 消息；变了，会多出一条只记录差异的 system 消息。保存时丢掉了它，下一次调用会重新生成一条。

### `final` 的含义

`final` 为 `true` 表示：这条消息存好之后，这段历史已经完整，不需要再请求模型。把它和消息写进同一次写入里，进程重启后读最后一条**非 system** 消息的 `final`，就知道上次调用是结束了还是被打断了。要跳过 system 消息，是因为提示词或工具变了的时候它会被单独存下来，它后面未必有需要续接的内容。

| 最后保存的消息 | `final` | 这段历史 |
| --- | --- | --- |
| 没有工具调用的回复 | `true` | 已完整。包括被输出上限截断的回复 |
| 出错的回复（`stopReason` 为 `"error"`） | `true` | 已完整。出错的回复不执行工具，所以后面没有东西要等 |
| 被取消的回复（`stopReason` 为 `"aborted"`） | `true` | 已完整，理由同上 |
| 一批工具的最后一条结果，而且这一批每条结果都带 `terminate: true` | `true` | 已完整，工具要求到此为止 |
| 有工具调用的回复 | `false` | 等工具结果 |
| 其他工具结果 | `false` | 等模型读结果后的回复。运行被取消、撞到 `maxTurns` 时通常停在这里 |
| 用户消息 | `false` | 等回复 |
| system 消息 | `false` | 不说明什么，看它前面那条消息 |

`final` 描述的是历史，不是这次调用怎么结束的。出错和被取消的回复也是 `final: true`，要区分它们看消息的 `stopReason`。它们也可以续接，见下文“失败、取消和上限”。

### `history` 是副本

开始读取时，`runLoop` 把 `history` 里的消息复制一份自用（已经深度冻结的消息直接共用，`append` 交给你的消息就是冻结的）。所以运行期间往同一个数组里追加是安全的，对这次运行也没有影响。

## 重启之后：`inspectHistory`

进程可能在任何时刻退出。如果退出发生在“回复已保存、工具结果还没保存”之间，存储里就留下一个没有结果的工具调用。`runLoop` 拒绝这样的历史（`TauError`，`code` 为 `"invalid_options"`，消息 `Invalid history: missing tool result`），也**不替你重跑工具**：工具当时有没有执行、执行到哪一步，只有宿主能查清。

```ts
function inspectHistory(history: readonly AgentMessage[]): HistoryState;
function toolResultMessage(
	call: ToolCall,
	content: string | ToolResultMessage["content"],
	options?: { isError?: boolean },
): ToolResultMessage;

interface HistoryState { last?: AgentMessage; pending: ToolCall[]; ended: boolean }
```

`pending` 是还缺结果的工具调用，按调用顺序；`last` 是最后一条非 system 的消息；`ended` 为 `true` 表示 `last` 是一条完整的回复（没有出错、没有被取消），并且没有缺结果的调用。宿主对 `pending` 里的每个调用做出决定，用 `toolResultMessage()` 构造一条结果补存进去，再续接：

<!-- snippet: examples/loop/main.ts#resume -->
```ts
/**
 * What a restarted process does before it asks anything: read the file and settle what a crash left
 * behind. Returns true when the stored history is still waiting for the model.
 */
function recover(file: string): boolean {
	const rows = readRows(file);
	// inspectHistory() pairs tool calls with their results. `pending` lists the calls whose result never
	// reached the file. runLoop() refuses such a history, so the host stores a result for each first.
	const { pending } = inspectHistory(rows.map((row) => row.message));
	for (const call of pending) {
		console.log(`[recover] ${call.name} (${call.id}) has no stored result; storing an error result`);
		// Whether the tool ran is unknown here. This tool only reads, so asking the model to call it again
		// is harmless. For a tool with side effects, find out what happened before you answer for it.
		const text = "Interrupted before the result was stored. Call the tool again.";
		appendRow(file, toolResultMessage(call, text, { isError: true }), false);
	}
	// A system message can be stored on its own (the prompt or the tools changed), so skip those.
	const last = rows.findLast((row) => row.message.role !== "system");
	return pending.length > 0 || (last !== undefined && !last.final);
}

/** Continue the conversation in `file` with one more question. */
async function continueChat(file: string, replies: ScriptedReply[], input: string): Promise<void> {
	// One channel for both runs below: the resumed run and the new question take their replies from
	// the same script, in order.
	const model = channel(replies);
	const run = (question?: string) =>
		show(
			runLoop({
				...model,
				systemPrompt: SYSTEM_PROMPT,
				tools,
				history: readRows(file).map((row) => row.message),
				// Without `input` the loop answers the history as it stands.
				input: question,
				append: (message, { final }) => appendRow(file, message, final),
			}),
		);
	if (recover(file)) {
		console.log("[recover] the last run did not finish; resuming it");
		await run();
	}
	console.log(`> ${input}`);
	await run(input);
}
```

`continueChat` 里补完结果之后先续接一次（`run()`），再提新问题（`run(input)`）。两次调用用的是同一个 `channel`，所以剧本被它们依次消耗。脚本模拟了一次这样的崩溃：

```text
the file ends with: assistant calling get_weather
[recover] get_weather (call_1) has no stored result; storing an error result
[recover] the last run did not finish; resuming it
[tool] get_weather({"city":"Paris"})
[tool result] light rain, 18 C
Yes, take one: Paris has light rain today.
> And in Rome?
[tool] get_weather({"city":"Rome"})
[tool result] sunny, 27 C
No: Rome is sunny.
needs recovery now: false
```

要点：

- `toolResultMessage(call, content, { isError })` 用 `pending` 里的调用构造结果消息，`content` 是一个字符串，或者内容块的数组。`isError` 默认是 `false`。
- 只读的工具可以像例子里那样告诉模型“再调用一次”。有副作用的工具（付款、发消息）先去查实际发生了什么，再把查到的结果写进去。
- 没有存 `final` 时，可以用 `ended` 判断上次调用有没有得到完整的回答。两者有两处不同：出错或被取消的回复 `final` 是 `true`，`ended` 是 `false`；每条结果都带 `terminate: true` 的一批工具也是这样，历史里看不出工具要求过结束。
- `pending` 只包含历史**末尾**那一批还缺结果的调用。如果缺结果的调用后面已经跟着别的用户消息或助手消息，这段历史无法修补，`inspectHistory` 自己就抛出 `invalid_options`，消息 `Invalid history: missing tool result`。
- 省略 `input` 调用 `runLoop` 就是续接。历史为空，或者 `ended` 为 `true` 时，没有可续接的内容，抛出 `invalid_state`，消息以 `Nothing to resume` 开头。
- 历史里有找不到对应调用的结果（`unpaired tool result`），或者两个还没等到结果的调用用了同一个编号（`duplicate tool call`）时，`inspectHistory` 和 `runLoop` 都抛出 `invalid_options`。已经配对的调用编号可以在后面的轮次里再次出现。

## 失败、取消和上限

| 情况 | 宿主看到什么 | 保存下来的最后一条消息 |
| --- | --- | --- |
| 模型请求在流式返回途中失败 | 不抛出。回复的 `stopReason` 为 `"error"`，然后是 `agent_end`、`agent_settled` | 那条出错的回复，`final: true` |
| 模型通道在被调用时直接抛错，还没有返回流 | 抛出通道的错误，没有出错的回复，也没有收尾事件。详见[出错时](errors.md#哪些情况-prompt-会抛出) | 抛错之前保存的那一条（第一轮就抛错时是用户消息） |
| `signal` 触发，模型正在回答 | 不抛出。`agent_settled` 的 `aborted` 为 `true` | 已流出的部分，`stopReason` 为 `"aborted"`，`final: true` |
| `signal` 触发，工具正在执行 | 不抛出。工具收到信号，内核等它返回并保存结果 | 工具结果，通常是 `final: false`。这一批的每条结果都带 `terminate: true` 时仍是 `true` |
| 宿主提前退出 `for await` | 和 `signal` 触发一样被取消，只是收不到之后的事件 | 退出时模型正在回答：已流出的部分，`stopReason` 为 `"aborted"`，`final: true`。工具正在执行：工具结果 |
| 模型的一条回复里两个工具调用用了同一个编号 | 抛出 `TauError`，`code` 为 `"invalid_response"`。工具不执行 | 这条回复之前保存的那一条 |
| 超过 `maxTurns` | 抛出 `TauError`，`code` 为 `"max_turns"` | 工具结果，`final: false`，可以续接 |
| `append` 失败 | 抛出 `append` 的错误 | 上一条成功保存的消息 |
| `maxTurns` 不是一个不小于 1 的数字，或者 `tools` 不是 `fixedTools()` 的返回值 | 抛出 `TauError`，`code` 为 `"invalid_options"` | 无 |

轻量循环没有错误接收器。工具在取消信号上登记的监听函数抛错时，其余监听函数和这次运行不受影响，错误被丢弃；想知道就在监听函数里自己处理。

轻量循环不重试。想重试，带着完整的历史、省略 `input` 再调用一次，模型会重新回答。历史以出错或被取消的回复结尾时都可以这样续接，不需要先把那条回复去掉。

出错和被取消的回复不会发给模型，所以可以把它们留在存储里用于显示。详见[出错时](errors.md#出错和被取消的回复模型看不到)。

## 它没有什么

下面这些都需要默认的 `Agent`：

| 没有的东西 | 后果 |
| --- | --- |
| 扩展 | 没有自动重试、上下文压缩、审批这些以扩展形式提供的功能 |
| 审批 | 工具被调用就执行 |
| 工具里调用工具 | `execute` 的上下文里没有 `executeTool` |
| 动态工具集 | 一次调用里工具固定。两次调用之间可以换一组工具，差异会记成一条 system 消息 |
| 插话和后续消息 | 没有 `steer()`、`followUp()`。要追加内容，等这次调用结束再调用一次 |
| 会话日志和分支 | 没有条目 id、分支、会话名。历史就是你传入的那个数组 |
| 中断后的自动补录 | `Agent` 会给被打断的工具调用补上“执行状态未知”的结果，轻量循环交给宿主决定 |
| 被截断后自动续写 | 没有 `continueAfterLength`：纯文字的回复被输出上限截断后，调用到此结束 |

## 相关

- [三种入口怎么选](../guide/entry-points.md)
- [自定义工具](tools.md)：工具的参数、返回值、进度和取消
- [不用密钥测试你的宿主](testing.md)：`scriptedTransport` 同样可以驱动 `runLoop`
- [自选部件](compose.md)：介于轻量循环和默认 `Agent` 之间的组合
- [事件总表](../reference/events.md)
