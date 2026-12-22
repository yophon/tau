# 运行控制：取消、插话和后台运行

这一页讲提问发出之后宿主（你写的、嵌入了 tau 的程序）能做什么：边运行边读事件，中途取消，在运行中追加消息，界面关掉之后让运行继续，以及同一时刻只能有一个运行、轮次上限这两条限制。内容针对默认的 `Agent`；自己保存消息的轻量循环见[轻量循环](loop.md)。

`agent.prompt()` 返回一个异步迭代器。宿主用 `for await` 读它，每读到一个事件就画一点界面：

<!-- snippet: examples/embed/control-runs.ts#read -->
```ts
const { agent } = newAgent([crawlDocs, "The docs have 3 pages."]);
// prompt() returns an async iterator and starts nothing by itself: the run begins with the
// first read, and the loop takes its next step only when you ask for the next event.
for await (const event of agent.prompt("How many pages do the docs have?")) {
	print(event);
}
// The loop is over: the agent is idle and takes the next prompt.
console.log(`idle: ${agent.isIdle}`);
```

```text
assistant_message stopReason: toolUse
tool_start        crawl
tool_update       docs: page 1 of 3
tool_update       docs: page 2 of 3
tool_update       docs: page 3 of 3
tool_result       3 pages fetched.
text_delta        "The docs hav"
text_delta        "e 3 pages."
assistant_message stopReason: stop
agent_end         5 messages
agent_settled     aborted: false
idle: true
```

例子里的 `newAgent` 和 `print` 是下面两个函数。模型由 `scriptedTransport` 按剧本回复，不需要密钥（见[不用密钥测试你的宿主](testing.md)）。工具 `crawl` 分三页抓取，每页报告一次进度，收到取消信号就返回；这种工具的写法见[自定义工具](tools.md#报告进度与响应取消)。

<!-- snippet: examples/embed/control-runs.ts#helpers -->
```ts
/** The scripted model's first reply in most parts below: one call of the tool. */
const crawlDocs = { toolCalls: [{ name: "crawl", arguments: { site: "docs" } }] };

/** An agent with the tool above and a model that follows `replies`, its text sent 12 characters at a time. */
function newAgent(replies: ScriptedReply[], options: Partial<AgentOptions> = {}) {
	const transport = scriptedTransport(replies, { chunkSize: 12 });
	const agent = new Agent({
		platform: defaultPlatform(),
		model: { id: "scripted" },
		transport,
		tools: [crawl],
		...options,
	});
	return { agent, transport };
}

/** One line for each event of these runs. */
function print(event: AgentEvent): void {
	const name = event.type.padEnd(18);
	if (event.type === "text_delta") console.log(`${name}${JSON.stringify(event.delta)}`);
	else if (event.type === "assistant_message") console.log(`${name}stopReason: ${event.message.stopReason}`);
	else if (event.type === "tool_start") console.log(`${name}${event.toolCall.name}`);
	else if (event.type === "tool_update") console.log(`${name}${event.partialOutput}`);
	else if (event.type === "tool_result") console.log(`${name}${toolResultText(event.result)}`);
	else if (event.type === "agent_end") console.log(`${name}${event.messages.length} messages`);
	else if (event.type === "agent_settled") console.log(`${name}aborted: ${event.aborted}`);
}
```

这一页的例子都来自两个可以直接运行的脚本：

```bash
node examples/embed/control-runs.ts
node examples/embed/control-queues.ts
```

关于 `prompt()` 有三件事要先知道：

- **调用 `prompt()` 本身不启动任何东西。** 运行从第一次读取开始。只调用、不迭代，模型请求不会发出，Agent 也一直是空闲的。
- **循环跟着读取的节奏走。** 内核把一个事件交出去之后，等宿主来取下一个才走下一步：不发下一次模型请求，不开始下一批工具。已经开始执行的工具不受影响，会继续执行。在循环体里 `await` 一个很慢的操作会拖慢整个运行。
- **迭代结束时 Agent 已经空闲。** 准确地说，内核在产出最后一个事件 `agent_settled` 之前就释放了 Agent，所以收到 `agent_settled` 时 `agent.isIdle` 已经是 `true`。

`print` 覆盖了这些例子会产生的全部事件。宿主事件还有 `reasoning_delta`、`tool_call_delta` 和 `user_message` 三种，字段见[事件总表](../reference/events.md)。

## 提问、运行、轮次

这三个词在后文和事件名里反复出现，含义不同。

| 概念 | 范围 | 宿主看到的边界 |
| --- | --- | --- |
| 提问 | 一次 `prompt()` 或 `resume()` 调用，直到它引出的工作全部结束 | `agent_settled`，迭代的最后一个事件 |
| 运行 | 提问里一段连续的工作，以 `agent_end` 收尾 | `agent_end` |
| 轮次 | 一次模型请求，加上这次回复要求的整批工具调用 | 一个 `assistant_message`，后面跟着这一批的 `tool_start`、`tool_result` |

一次提问通常只有一次运行，一次运行有一到多个轮次：模型每调用一批工具，内核就带着结果再请求一次，直到模型不再调用工具。

一次提问也可能有多次运行。运行结束的那一刻如果队列里又有了消息（比如宿主在收到 `agent_end` 时调用了 `followUp()`，或者扩展在这时发了消息），内核在同一次提问里接着开始下一次运行。所以宿主在一次提问里可能收到不止一个 `agent_end`。`agent_settled` 则恰好一个：只要迭代没有抛出错误，最后一个事件就是它。扩展的 `input` 处理器接管了输入时也一样，这时宿主只收到 `agent_end` 和 `agent_settled`。怎么据此判断一次提问的结果，见[出错时](errors.md)。

## 提前退出迭代会取消运行

在 `for await` 里 `break`、`return` 或者抛出异常，内核把它当作“没有人要结果了”，取消这次运行：

<!-- snippet: examples/embed/control-runs.ts#early-exit -->
```ts
const { agent, transport } = newAgent([crawlDocs, "never requested"]);
for await (const event of agent.prompt("How many pages do the docs have?")) {
	print(event);
	// `break`, `return` and a throw inside the loop all cancel the run.
	if (event.type === "tool_update") break;
}
// The loop is left only after the tool returned and its result was recorded.
console.log(`idle: ${agent.isIdle}, requests sent: ${transport.requests.length}`);
console.log(`conversation: ${transcript(agent)}`);
```

```text
assistant_message stopReason: toolUse
tool_start        crawl
tool_update       docs: page 1 of 3
idle: true, requests sent: 1
conversation: user, assistant, toolResult "Stopped at page 1 of 3."
```

工具 `crawl` 在第一页之后收到取消信号并返回，它的返回值照常记成这次调用的结果，然后 `for await` 语句才结束。循环退出时收尾已经做完，Agent 是空闲的。第二次模型请求没有发出。

这样退出的效果和调用 `agent.abort()` 相同：

- 如果退出时模型的回复正在流出，已经流出的部分作为一条 `stopReason` 为 `"aborted"` 的回复留在对话里。
- 扩展照常收到 `turn_end`、`agent_end` 和 `agent_settled`，可以做完自己的收尾。

唯一的差别是宿主收不到之后的事件，因为它已经不读了。需要读到收尾事件，就调用 `agent.abort()` 并继续读到迭代结束。

工具必须自己响应取消信号。一个不看信号的工具会让 `for await` 一直等到它自己跑完。

## 界面关掉之后继续运行

`prompt()` 的运行依赖有人在读。想让运行不依赖读取方，用 `startPrompt()`：它立刻启动运行，返回一个句柄，谁想看就订阅，不想看了就退订。

<!-- snippet: examples/embed/control-runs.ts#start-prompt -->
```ts
const { agent } = newAgent([crawlDocs, "The docs have 3 pages."]);
// startPrompt() starts the run right away and returns a handle instead of an iterator.
const run = agent.startPrompt("How many pages do the docs have?");
// A listener receives the events from now on. Events that fired before it subscribed are not replayed.
const unsubscribe = run.subscribe((event) => {
	print(event);
	if (event.type === "tool_update") {
		// The window closes: stop listening. Unlike leaving a for-await loop, this cancels nothing.
		unsubscribe();
		console.log("(unsubscribed)");
	}
});
// `done` resolves once the run is over. It rejects when the run threw.
await run.done;
console.log(`idle: ${agent.isIdle}`);
console.log(`answer: ${messageText(agent.messages.at(-1)!)}`);
```

```text
assistant_message stopReason: toolUse
tool_start        crawl
tool_update       docs: page 1 of 3
(unsubscribed)
idle: true
answer: The docs have 3 pages.
```

退订之后工具继续执行，模型继续回答，结果在 `agent.messages` 里。`startResume()` 是 `resume()` 的对应版本。

句柄的类型是 `AgentRun`：

| 成员 | 行为 |
| --- | --- |
| `done` | 一个 `Promise<void>`，运行结束之后兑现。运行抛出了错误（比如超过轮次上限）时，它以那个错误拒绝。被取消不算出错，`done` 照常兑现 |
| `subscribe(listener)` | 登记一个监听器，返回退订函数。监听器只收到登记之后的事件，之前的不补发。运行结束后再登记，什么都收不到 |
| `abort(reason?)` | 取消这次运行，效果和 `agent.abort()` 相同。运行已经结束时调用没有效果 |

监听器的规则和 `for await` 不同：

- 运行不等监听器。监听器返回 Promise 也不会让运行慢下来。
- 没有监听器时事件直接丢弃，内核不缓存。重新打开界面的宿主从 `agent.messages` 画出已有的对话，再订阅后续事件。
- 监听器同步抛错，或者返回的 Promise 被拒绝，这个监听器被移除，运行和其他监听器不受影响。运行本身没有出错时，`done` 以第一个监听器错误拒绝。
- `done` 会等所有监听器返回的 Promise 落定，所以它可能比 Agent 回到空闲晚：`agent.isIdle` 已经是 `true`、新的提问已经可以开始时，上一次的 `done` 可能还在等一个慢的监听器。一个永远不落定的异步监听器会让 `done` 一直等下去。

这里说的“继续运行”限于当前进程。进程退出，运行就没有了。把对话存到磁盘、下次接着聊，见[会话存盘与续接](sessions.md)。

## 取消：`abort()`

`agent.abort()` 只是发出取消信号，不等待，也不抛错。运行仍然通过 `agent_end` 和 `agent_settled` 正常收尾，所以宿主照常读到迭代结束。

下面的例子里模型一次要求两个工具调用。第一个调用报告进度时宿主取消：

<!-- snippet: examples/embed/control-runs.ts#abort -->
```ts
const twoCalls = {
	toolCalls: [
		{ name: "crawl", arguments: { site: "docs" } },
		{ name: "crawl", arguments: { site: "blog" } },
	],
};
// Tools of one reply run in parallel by default. "sequential" runs them one after the other, so
// the second call has not started when the run is cancelled.
const { agent, transport } = newAgent([twoCalls, "never requested"], { toolExecution: "sequential" });
for await (const event of agent.prompt("Crawl the docs and the blog.")) {
	print(event);
	// abort() only signals. The run still ends through agent_end and agent_settled.
	if (event.type === "tool_update") agent.abort();
}
console.log(`idle: ${agent.isIdle}, requests sent: ${transport.requests.length}`);
```

```text
assistant_message stopReason: toolUse
tool_start        crawl
tool_update       docs: page 1 of 3
tool_result       Stopped at page 1 of 3.
tool_start        crawl
tool_result       Operation aborted
agent_end         5 messages
agent_settled     aborted: true
idle: true, requests sent: 1
```

取消之后各部分的去向：

| 取消时的状态 | 结果 |
| --- | --- |
| 模型请求正在进行 | 模型通道（把请求发给模型并流式返回回复的那个函数）收到信号。`@yophon/tau-providers` 的通道和 `scriptedTransport` 会就此停止并报告“请求被取消”，内核把已经流出的内容保留为一条回复，`stopReason` 是 `"aborted"`。自己写的通道如果不理会信号、照常返回完整的回复，这条回复就按它返回的样子记录，`agent_settled` 的 `aborted` 仍然是 `true` |
| 工具正在执行 | 工具通过 `execute` 的第二个参数收到信号。内核等它返回，它返回什么就记什么。内核不会强行终止一个工具 |
| 工具调用还没开始 | 不执行。宿主仍然收到它的 `tool_start`，随后是一条错误结果，内容通常是 `Operation aborted`。本来就不会执行的调用（工具不存在、参数无法解析、被扩展拦下）得到的仍然是各自的错误结果 |
| 审批提问正在等用户回答 | 提问函数通过第二个参数收到信号，宿主据此收回提示。见[审批](approvals.md) |
| 排队的插话和后续消息 | 留在队列里，不进入对话。见下文“取消之后的队列” |

另外三条：

- 一条正常完成的回复里的每个工具调用都有一条结果，按模型发出调用的顺序写入。被取消或出错的回复是例外：它里面即使已经带着工具调用，这些调用也不执行，没有结果。
- 取消之后不再发出下一次模型请求。
- `agent_settled` 的 `aborted` 为 `true`。判断“这次提问是不是被取消了”看这个字段，不要看最后一条回复的 `stopReason`。

Agent 空闲时调用 `abort()` 没有效果。

也可以用自己的信号：`prompt()`、`resume()`、`startPrompt()`、`startResume()` 的最后一个参数是取消信号，标准的 `AbortSignal` 可以直接传，触发它和调用 `agent.abort()` 效果相同。

被取消的那条半截回复留在 `agent.messages` 里，宿主可以照常显示。内核不把它放进下一次请求，所以模型看不到它，见[出错时](errors.md#出错和被取消的回复模型看不到)。

## 运行中追加消息：`steer()` 与 `followUp()`

运行还没结束，用户又打了一行字。这行字有两种送法：

| | `agent.steer(content)` 插话 | `agent.followUp(content)` 后续消息 |
| --- | --- | --- |
| 什么时候进入对话 | 当前轮次结束之后、下一次模型请求之前 | 模型不再调用工具、这次运行本来要结束的时候 |
| 用途 | 纠正正在做的事：“只看 Windows” | 排下一件事：“做完再看看测试命令” |

两者都不打断正在进行的东西。当前轮次的回复会写完，这一批工具会全部执行完，然后才轮到插话。

<!-- snippet: examples/embed/control-queues.ts#steer-followup -->
```ts
const agent = newAgent([read("package.json"), read("README.md"), echo("Answer"), echo("Second answer")]);
let sent = false;
for await (const event of agent.prompt("Does the README's start command still work?")) {
	print(event);
	// The first tool reports progress: it is running. The user types two more messages now.
	if (event.type === "tool_update" && !sent) {
		sent = true;
		// A follow-up waits until the model has nothing left to do for the current question.
		await agent.followUp("Then check the test command too.");
		// Steering does not wait that long: it is delivered before the model's next request.
		await agent.steer("Only look at Windows.");
	}
}
```

剧本里模型分两个轮次各读一个文件，然后回答，每条文字回复都引用它收到的最后一条消息。两条消息都是在第一个工具执行期间（它报告进度的时候）发的。输出里 `[tool]` 是工具的进度，`[delivered]` 是 `user_message` 事件，`[model]` 是模型的文字回复：

```text
[tool] reading package.json
[delivered] Only look at Windows.
[tool] reading README.md
[model] Answer, after reading "(contents of README.md)".
[delivered] Then check the test command too.
[model] Second answer, after reading "Then check the test command too.".
[agent_end]
[agent_settled] aborted: false
```

插话在第一个工具结束后就送到了，模型读第二个文件时已经知道“只看 Windows”。后续消息等到模型给出回答之后才送达，模型接着回答它。整个过程是一次运行，只有一个 `agent_end`。

两个方法的共同点：

- 参数和 `prompt()` 的输入一样：一个字符串，或者文字块加图片块的数组。
- 返回 `Promise<"queued" | "handled">`。`"queued"` 表示已经入队；`"handled"` 表示某个扩展的 `input` 处理器接管了这条输入，它没有入队。
- 消息真正进入对话时，宿主收到一个 `user_message` 事件。入队时没有事件。
- 它们只在运行进行时有效。Agent 空闲时，或者运行刚好结束时调用，以 `TauError` 拒绝，`code` 为 `"not_running"`，什么都不入队。这时改用 `prompt()` 提问。
- 扩展的 `input` 处理器抛错时，只有这一次调用以那个错误拒绝，正在进行的运行不受影响。
- 进入对话的消息带着 `origin` 字段，值是 `"steer"` 或 `"followUp"`；`prompt()` 提交的消息是 `"prompt"`。它随消息存进会话，不发给模型。
- 两队都有消息时，先送插话。
- 提问的输入还在经过 `input` 处理器时也可以入队。这条输入如果随后被处理器接管，就没有运行来送出队列，消息留到下一次提问。

队列里有多条消息时一次送几条，由两个构造选项决定：

| 选项 | 取值 | 行为 |
| --- | --- | --- |
| `steeringMode` | `"one-at-a-time"`（默认） | 每个轮次之后只送一条插话，模型逐条回应 |
| | `"all"` | 把排着的插话一次全部送出，模型一起回应 |
| `followUpMode` | `"one-at-a-time"`（默认）、`"all"` | 同上，作用于后续消息 |

## 取消之后的队列

取消不清空队列。没送出去的消息留在原处，如果不处理，它们会在下一次 `prompt()` 时进入对话，用户多半已经不记得自己发过。通常的做法是在运行结束时把它们取回来，放回输入框：

<!-- snippet: examples/embed/control-queues.ts#clear-queue -->
```ts
const agent = newAgent([read("package.json"), "never requested"]);
for await (const event of agent.prompt("Does the README's start command still work?")) {
	print(event);
	if (event.type === "tool_update") {
		await agent.steer("Only look at Windows.");
		await agent.followUp("Then check the test command too.");
		agent.abort();
	}
}
// Neither message was delivered. Left alone, both would enter the conversation during the next
// prompt. clearQueue() empties the queues and returns what was in them, for the host to put back
// into its input box.
console.log(`queued: ${agent.hasQueuedMessages()}`);
const { steering, followUp } = agent.clearQueue();
console.log(`steering: ${steering.map(messageText).join(" | ")}`);
console.log(`followUp: ${followUp.map(messageText).join(" | ")}`);
console.log(`queued: ${agent.hasQueuedMessages()}`);
```

```text
[tool] reading package.json
[agent_end]
[agent_settled] aborted: true
queued: true
steering: Only look at Windows.
followUp: Then check the test command too.
queued: false
```

| 方法 | 行为 |
| --- | --- |
| `agent.hasQueuedMessages()` | 两个队列里是否还有消息 |
| `agent.clearQueue(take?)` | 清空两个队列，返回 `{ steering, followUp }`，各是一个消息数组。给了 `take`（一个判断函数）时只取出它接受的消息，其余的按原来的顺序留在队列里 |
| `agent.clearSteeringQueue()` | 只清空插话队列，返回清掉的消息数组 |
| `agent.clearFollowUpQueue()` | 只清空后续消息队列，返回清掉的消息数组 |

队列里除了用户的插话和后续消息，还可能有扩展排队的自定义消息（`role: "custom"`），例如运行中途结束的后台任务的结果。它们不是用户输入的，不要放回输入框，也不要丢掉：先用 `agent.clearQueue((message) => message.role === "user")` 只取出用户的；运行已经结束时，再用 `agent.clearQueue()` 取出剩下的，逐条 `await agent.appendMessage(message)` 原样写进会话，模型在下一次运行时看到它们。还在运行时就留在队列里，由这次运行处理。扩展用 `trySendMessage` 排队的消息，宿主取走后没有在下一次提问之前写回会话的，扩展会得到 `TauError("cancelled")`；用后两个方法取出的也一样。

## 同一时刻只有一个运行

一个 Agent 同一时刻只被一个操作占用。上一次提问还没结束时再提问，内核拒绝第二次，不排队：

<!-- snippet: examples/embed/control-runs.ts#busy -->
```ts
const { agent } = newAgent(["First answer.", "Second answer."]);
const first = agent.startPrompt("First question.");
// The first run holds the agent. A second one is refused, not queued.
const second = agent.startPrompt("Second question.");
try {
	await second.done;
} catch (error) {
	if (error instanceof TauError) console.log(`second run: ${error.code}: ${error.message}`);
}
// To add to a run in progress use steer() or followUp(); to ask next, wait for the run to end.
await first.done;
await agent.startPrompt("Second question.").done;
console.log(`answers: ${agent.messages.filter((message) => message.role === "assistant").length}`);
```

```text
second run: busy: prompt() while prompt holds the agent
answers: 2
```

- 抛出的是 `TauError`，`code` 为 `"busy"`。用 `startPrompt()` 时它让 `done` 拒绝；用 `prompt()` 时它在第一次读取时抛出。
- 正在进行的那次运行不受影响，仍然占用着 Agent。
- 占用 Agent 的操作有三种：`prompt()`、`resume()`，以及切换会话分支的 `moveLeaf()`。其中任何一种进行时，另外两种也会得到 `busy`。
- `agent.isIdle` 为 `true` 时可以提问。想在运行中追加内容用 `steer()` 或 `followUp()`。

需要并行处理多个对话时，每个对话用自己的 Agent。

## 轮次上限：`maxTurnsPerPrompt`

默认没有上限，模型可以一直调用工具。构造 Agent 时传 `maxTurnsPerPrompt`，一次提问里已经完成的轮次达到这个数、还需要再请求模型时，内核不发请求，改为抛出 `TauError`，`code` 为 `"max_turns"`：

<!-- snippet: examples/embed/control-runs.ts#max-turns -->
```ts
// The scripted model calls the tool in each of its first two replies. With a cap of two turns
// the third request, which would bring the answer, is never sent.
const { agent, transport } = newAgent([crawlDocs, crawlDocs, "The docs have 3 pages."], { maxTurnsPerPrompt: 2 });
try {
	for await (const _event of agent.prompt("How many pages do the docs have?")) {
		// Two turns run here.
	}
} catch (error) {
	if (error instanceof TauError) console.log(`${error.code}: ${error.message}`);
}
// Everything up to the limit is in the conversation, and the agent is idle.
console.log(`idle: ${agent.isIdle}, requests sent: ${transport.requests.length}`);
console.log(`conversation: ${transcript(agent)}`);
// resume() runs the loop on the conversation as it stands, with a fresh budget of turns.
for await (const _event of agent.resume()) {
	// The model answers the last tool result.
}
console.log(`answer: ${messageText(agent.messages.at(-1)!)}`);
```

```text
max_turns: Prompt exceeded 2 turns without completing
idle: true, requests sent: 2
conversation: user, assistant, toolResult "3 pages fetched.", assistant, toolResult "3 pages fetched."
answer: The docs have 3 pages.
```

- 错误从 `for await` 抛出（`startPrompt()` 是 `done` 拒绝）。宿主收不到这次运行的 `agent_end`，也收不到 `agent_settled`；扩展会收到这两个事件，事件上的 `error` 就是这个错误。
- 上限之前产生的消息都在对话里，Agent 回到空闲。
- 排队的插话和后续消息留在队列里。
- 一次提问里有多次运行时，它们共用这个上限。
- 它数的是轮次，不是请求次数。失败之后被扩展（重试、溢出后压缩）重新执行的那一轮不重复计数，所以实际的模型请求次数可以多于上限。

`agent.resume()` 不提交新的用户消息，直接在现有对话上继续请求模型，轮次从零重新计数。它适合对话末尾已经是“等模型回答”的状态：上面这种被上限截住的工具结果，或者一次失败、被取消的请求之后重试。对话是空的，或者最后一条回复已经正常结束，而且队列里也没有消息时，没有可续接的内容，它抛出 `TauError`，`code` 为 `"invalid_state"`，不发出请求。

## 在命令行里接 Ctrl+C

Node 命令行程序里，Ctrl+C 通常是两个意思：运行中按，取消这次回答；空闲时按，退出程序。便签助手示例分两处写。终端（`examples/embed/terminal.ts`）把按键交给宿主：

<!-- snippet: examples/embed/terminal.ts#sigint -->
```ts
// Ctrl+C reaches the process as SIGINT because this readline interface has no `output` and so
// is not in terminal mode. With `output: process.stdout` on a terminal, readline reads the keys
// itself: Ctrl+C then fires the interface's own "SIGINT" event (listen with input.on("SIGINT")),
// and without a listener there readline closes the input.
onInterrupt: (handler) => {
	process.on("SIGINT", handler);
},
```

宿主（`examples/embed/assistant.ts`）决定做什么：

<!-- snippet: examples/embed/assistant.ts#cancel -->
```ts
terminal.onInterrupt(() => {
	// abort() cancels the run in progress: the model request, the running tools and an open approval
	// question all receive the signal. The run then ends normally (agent_settled says `aborted`),
	// and the agent is ready for the next question.
	if (!agent.isIdle) agent.abort();
	else terminal.close();
});
```

几点说明：

- 进程装了 `SIGINT` 监听器之后，Node 不再在 Ctrl+C 时自己退出，所以空闲时要由宿主结束程序。示例关掉 readline 的输入，等待输入的 `readLine()` 得到 `undefined`，主循环结束，程序关闭注册表后自然退出，见[标准组合](standard-assembly.md#关闭)。
- **readline 可能拦下 Ctrl+C。** 示例创建 readline 接口时只给了 `input`，接口不在终端模式，Ctrl+C 由操作系统转成进程的 `SIGINT`。如果创建时给了 `output: process.stdout` 而它是终端，或者写了 `terminal: true`，readline 进入终端模式，自己读按键：Ctrl+C 不再到达 `process.on("SIGINT")`，而是触发接口自己的 `"SIGINT"` 事件；接口上没有这个事件的监听器时，readline 直接关闭输入。这种写法要改成 `rl.on("SIGINT", handler)`。
- 审批提问开着时按 Ctrl+C，`abort()` 让提问函数收到取消信号，提示要收回，见[审批](approvals.md)。

## 命令行里一行输入的去向

命令行宿主一次读一行，同一行字在不同时刻意思不同：有审批提问开着时，它是对提问的回答；有运行在进行时，它是插话；都没有时，它是新的提问。下面取自 `examples/embed/control-cli.ts`，其中的用户是剧本，在选定的时刻“打字”：

<!-- snippet: examples/embed/control-cli.ts#route -->
```ts
/** Set while an approval question waits for its answer. */
let answerApproval: ((line: string) => void) | undefined;
/** The prompt being shown, until its event loop has ended. */
let running: Promise<void> | undefined;

const ask: ApprovalHandler = (request, signal) =>
	new Promise((resolve) => {
		process.stdout.write(`[approval] Allow ${request.toolName}(${JSON.stringify(request.args)})? (y/n) `);
		answerApproval = (line) => {
			answerApproval = undefined;
			resolve(line.trim().toLowerCase() === "y");
		};
		// Cancelled while the question is open: take it back, so the next line is not read as an answer.
		signal?.addEventListener("abort", () => {
			answerApproval = undefined;
			resolve(false);
		});
		userTypes("approval");
	});

/** The run may be over while its last events are still being shown: the line is then the next prompt. */
async function steer(line: string, shown: Promise<void>): Promise<void> {
	try {
		await agent.steer(line);
	} catch (error) {
		if (!(error instanceof TauError && error.code === "not_running")) throw error;
		await shown;
		onLine(line);
	}
}

/** Called with every line the user enters. */
function onLine(line: string): void {
	// An open approval question takes the line as its answer.
	if (answerApproval) answerApproval(line);
	// During a run the line steers it: the model reads it before its next request.
	else if (running) void steer(line, running);
	// Otherwise it is a new prompt. Do not await the run here: lines keep coming while it runs.
	else running = show(agent.prompt(line)).finally(() => (running = undefined));
}
```

三点要注意：

- 判断“有运行在进行”用宿主自己的 `running`，它在事件循环读完之后才清掉。`agent.isIdle` 在最后一个事件 `agent_settled` 发出之前就已经是 `true`，用它判断，事件循环还没读完时到达的一行会被当作新的提问，和正在收尾的那次提问交错。
- 运行结束之后、`running` 清掉之前到达的一行，`steer()` 会以 `not_running` 拒绝。`steer` 函数等事件循环读完，再把这一行交回 `onLine`，它就成了下一次提问。
- 新的提问不要在 `onLine` 里 `await`。读输入的循环要一直转，运行期间用户打的字才能变成插话。

运行结束时，队列里可能还留着没送出去的插话和后续消息：运行被取消时，它们不会进入对话（见上文“取消之后的队列”）。示例在每次提问的事件循环读完之后把它们取出来，显示给用户，由用户决定要不要重新输入：

<!-- snippet: examples/embed/control-cli.ts#leftover -->
```ts
// The run is over. A cancelled run leaves undelivered messages in the queue, and the
// next prompt would send them. Take them out and show them, so the user can type them again.
const { steering, followUp } = agent.clearQueue();
for (const message of [...steering, ...followUp]) console.log(`[not sent] ${messageText(message)}`);
```

输出里，第一个提问运行时用户插了一句话，模型在下一次请求前读到了它，随后的删除操作先问了用户；第二个提问运行时用户插话之后又按了 Ctrl+C，那句插话没有送出，运行结束后被显示出来：

```text
> Clean up the build folder.
[tool] listing build
(typed) Keep the log files.
[steering delivered] Keep the log files.
Noted: "Keep the log files."
[approval] Allow delete_files({"paths":["build/app.js"]})? (y/n) y
Deleted build/app.js and kept the log.
> Now the cache folder.
[tool] listing cache
(typed) Skip hidden files.
^C
[cancelled]
[not sent] Skip hidden files.
```

## 相关

- [出错时](errors.md)：请求失败、被截断、被取消之后宿主怎么判断这次提问的结果
- [自定义工具](tools.md)：工具怎么响应取消信号、怎么报告进度
- [审批](approvals.md)：取消时怎么收回正在等待的提问
- [不用密钥测试你的宿主](testing.md)：用剧本测取消和插话
- [事件总表](../reference/events.md)：每个事件的字段和顺序
