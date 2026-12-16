# 测试扩展

这一页讲怎么给自己写的扩展写自动化测试。测试不需要密钥，也不联网：`@yophon/tau-kernel/testing` 里的 `scriptedTransport` 充当模型，按你写好的剧本逐次回复。你把扩展装进一个真的 `Agent`，提问，然后断言模型在每次请求里看到了什么、会话里留下了什么。

下面用到的被测扩展是一个待办清单：一个工具 `todo_add`，一个给每次请求附上当前清单的 `context` 处理器，以及运行结束和释放时的保存动作。

<!-- snippet: examples/extension/testing-extension.ts#extension -->
```ts
export function createTodoExtension(options: TodoOptions = {}): Extension {
	const limit = options.limit ?? 20;
	return (api) => {
		if (limit < 1) throw new Error("limit must be at least 1");
		const items: string[] = [];

		api.registerTool({
			name: "todo_add",
			description: "Add an item to the to-do list.",
			parameters: {
				type: "object",
				properties: { item: { type: "string", description: "What to do." } },
				required: ["item"],
			},
			execute: async (args) => {
				const item = String(args.item).trim();
				if (item === "") return errorResult("item must not be empty");
				if (items.length >= limit) return errorResult(`The list is full (${limit} items).`);
				items.push(item);
				return textResult(`Added. ${items.length} open.`);
			},
		});

		// Every request carries the current list; the line is not written to the session.
		api.on("context", (event) => {
			if (items.length === 0) return undefined;
			const content = `Open to-dos: ${items.join("; ")}`;
			return {
				messages: [
					...event.messages,
					{ role: "custom", customType: "todo", content, display: false, timestamp: Date.now() },
				],
			};
		});

		// A new session starts with an empty list.
		api.on("session_start", () => {
			items.length = 0;
		});

		api.on("agent_end", async () => {
			await options.save?.([...items]);
		});
		api.onDispose(async () => {
			await options.save?.([...items]);
		}, "to-do list");
	};
}
```

测试文件开头的导入和准备代码，然后是第一条测试：

<!-- snippet: examples/extension/testing-example.test.ts#setup -->
```ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	Agent,
	type AgentEvent,
	type AgentMessage,
	ExtensionRegistry,
	messageText,
	TauError,
} from "@yophon/tau-kernel";
import { type ScriptedReply, scriptedTransport } from "@yophon/tau-kernel/testing";
import { createTodoExtension, type TodoOptions } from "./testing-extension.ts";

/** An agent with the extension loaded and a model that follows `replies`. */
async function setup(replies: ScriptedReply[], options: TodoOptions = {}) {
	// strict: a setup that throws fails the test here instead of leaving an agent without the extension.
	const registry = await ExtensionRegistry.load([{ name: "todo", factory: createTodoExtension(options) }], {
		strict: true,
	});
	const transport = scriptedTransport(replies);
	const agent = new Agent({ model: { id: "scripted" }, transport, extensions: registry });
	return { registry, transport, agent };
}

/** Run one prompt to its end and return what the host would have received. */
async function ask(agent: Agent, prompt: string): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of agent.prompt(prompt)) events.push(event);
	return events;
}

const addTodo = (item: unknown) => ({ toolCalls: [{ name: "todo_add", arguments: { item } }] });
const lastText = (messages: readonly AgentMessage[]) => messageText(messages.at(-1) as AgentMessage);
```

<!-- snippet: examples/extension/testing-example.test.ts#test-tool -->
```ts
test("the model calls the tool and reads its result", async () => {
	const { agent, transport, registry } = await setup([addTodo("buy milk"), "Noted."]);
	const events = await ask(agent, "Remind me to buy milk.");

	// What the host saw: the tool's result as an event.
	const result = events.find((event) => event.type === "tool_result");
	assert.equal(result?.type === "tool_result" && result.result.isError, false);

	// What the model saw: the second request carries the result as a toolResult message.
	const toolResults = transport.requests[1].messages.filter((message) => message.role === "toolResult");
	assert.deepEqual(toolResults.map(messageText), ["Added. 1 open."]);

	// The whole script was used, and no handler failed along the way.
	assert.equal(transport.remaining, 0);
	assert.deepEqual(registry.unhandledErrors, []);
});
```

完整的测试文件是 [`examples/extension/testing-example.test.ts`](../../../examples/extension/testing-example.test.ts)。在仓库根目录运行：

```bash
node --test examples/extension/testing-example.test.ts
```

## 在自己的项目里运行

测试用 Node 自带的测试运行器（`node:test`）和断言库（`node:assert/strict`），不需要额外的测试框架。Node 22.19 及以上可以直接运行 `.ts` 文件。

`package.json` 里要有这两项：

```json
{
  "type": "module",
  "scripts": { "test": "node --test" }
}
```

- `"type": "module"` 必须有。tau 的包只提供 ES 模块，示例里的顶层 `await` 和 `import` 也需要它。
- `node --test` 不带参数时会运行项目里所有 `*.test.ts`、`*.test.js` 等文件。只跑一个文件就把路径写在后面。
- 用别的测试框架（Vitest 等）也可以，`scriptedTransport` 不依赖 `node:test`。

## 剧本怎么写

```ts
function scriptedTransport(replies: readonly ScriptedReply[], options?: { chunkSize?: number }): ScriptedTransport;
```

第 n 次请求得到 `replies` 里的第 n 项。每一项可以是：

| 写法 | 模型的回复 |
| --- | --- |
| `"一段文字"` | 一条文字回复，运行到此结束（`stopReason` 是 `"stop"`） |
| `{ toolCalls: [{ name, arguments?, id? }] }` | 调用工具。不写 `id` 时按出现顺序编号为 `call_1`、`call_2`…… |
| `{ text: "…", toolCalls: [...] }` | 先说一段话，再调用工具 |
| `{ error: "…" }` | 这次请求失败。运行以一条 `stopReason` 为 `"error"` 的回复结束 |
| `(request) => 上面任意一种` | 根据收到的请求现算，可以是异步函数 |

模型调用了工具，内核通常会带着工具结果再请求一次，所以一次工具调用一般要配两项：调用本身，和看到结果之后的回复。例外是运行在工具执行完就结束的情况：这一批工具结果都带 `terminate`，或者宿主给 Agent 配的 `finishTurn` 决定结束。这时不会有下一次请求。

返回的通道上有两个测试用的属性：

| 属性 | 含义 |
| --- | --- |
| `transport.requests` | 到目前为止收到的全部请求，按顺序。每项的 `messages` 是这次请求发给模型的完整内容 |
| `transport.remaining` | 剧本里还没用掉的项数。测试结尾断言它为 0，可以发现“运行比预期提前结束” |

`chunkSize` 让文字按指定的字符数分成多个 `text_delta` 增量发出，用来测依赖 `message_update` 的扩展；不传则一段文字一个增量，空文字没有增量。工具调用不受它影响，每个调用各是一个 `tool_call` 流事件。

剧本用完之后还有请求时，`prompt()` 会直接抛出，而不是悄悄通过：

<!-- snippet: examples/extension/testing-example.test.ts#test-script-end -->
```ts
test("a script that is too short rejects the run instead of passing quietly", async () => {
	const { agent } = await setup([addTodo("buy milk")]);
	await assert.rejects(ask(agent, "Remind me to buy milk."), /request 2 has no scripted reply \(the script has 1\)/);
});
```

## 断言模型看到了什么

扩展的大多数行为最终体现为“模型下一次请求里多了什么、少了什么”。`transport.requests[n].messages` 就是第 n+1 次请求的内容，一个消息数组：

<!-- snippet: examples/extension/testing-example.test.ts#test-request -->
```ts
test("the next request tells the model what is on the list", async () => {
	const { agent, transport } = await setup([addTodo("buy milk"), "Noted.", "You have one item."]);
	await ask(agent, "Remind me to buy milk.");
	await ask(agent, "What is on my list?");

	// requests[0]: nothing on the list yet, so the request ends with the user's message.
	assert.equal(lastText(transport.requests[0].messages), "Remind me to buy milk.");
	// requests[1] and requests[2]: the handler's line is the last message.
	assert.equal(lastText(transport.requests[1].messages), "Open to-dos: buy milk");
	assert.equal(lastText(transport.requests[2].messages), "Open to-dos: buy milk");
	// The line was sent, not stored: the conversation has no custom message.
	assert.equal(
		agent.messages.some((message) => message.role === "custom"),
		false,
	);
});
```

读请求内容时常用的几个函数，都从 `@yophon/tau-kernel` 导入：

| 想看什么 | 写法 |
| --- | --- |
| 一条消息的文字 | `messageText(message)` |
| 工具结果 | `request.messages.filter((m) => m.role === "toolResult")` |
| 系统提示词 | `getCurrentSystemPrompt(request.messages)` |
| 模型能看到哪些工具 | `getCurrentTools(request.messages).map((tool) => tool.name)` |
| 这次请求发往哪个模型 | `request.model` |

断言之前先分清三个地方，同一件事在三处的样子不同：

| 在哪里看 | 是什么 |
| --- | --- |
| `transport.requests[n].messages` | 某一次请求实际发给模型的内容 |
| `agent.messages` | 当前的对话：会话里模型能看到的那些消息 |
| `agent.sessionManager().getEntries()` | 会话日志的全部条目，包括模型看不到的 |

- `context` 处理器加的内容只出现在请求里，不进对话，也不进日志。
- `before_agent_start` 注入的消息、`turn_end` 追加的 `custom_message` 写进了会话，在 `agent.messages` 里能看到；它们是否出现在某次请求里，取决于写入之后还有没有请求。
- `turn_end` 追加的 `{ type: "custom" }` 条目和 `api.appendEntry()` 写的数据只在日志里，前两处都没有。
- 被 `ctx.appendContextEdit(编号, null)` 从上下文里拿掉的消息仍在日志里，但不在 `agent.messages` 里，也不会再发给模型。

剧本里的一项也可以写成函数，在请求到达的那一刻检查它：

<!-- snippet: examples/extension/testing-example.test.ts#test-reply-function -->
```ts
test("a reply can be a function that checks the request it answers", async () => {
	const { agent } = await setup([
		addTodo("buy milk"),
		(request) => {
			assert.equal(lastText(request.messages), "Open to-dos: buy milk");
			return "Noted.";
		},
	]);
	const events = await ask(agent, "Remind me to buy milk.");
	// A failed assertion inside a reply fails that request: the run ends with an error reply, so check
	// the last reply the host received.
	const last = events.filter((event) => event.type === "assistant_message").at(-1);
	assert.equal(last?.message.stopReason, "stop");
});
```

函数里抛出的异常（包括断言失败）会被当成这次请求失败，运行以一条出错的回复正常结束，测试不会因此失败。所以用了这种写法，就要像上面那样再断言宿主收到的最后一个 `assistant_message` 的 `stopReason` 不是 `"error"`。事后检查 `transport.requests` 没有这个问题，一般优先用它。

## 测工具

工具有两层检查，测试里会看到两种错误结果：参数不符合 `parameters` 里的 JSON Schema 时，内核直接拒绝，`execute` 不会被调用；参数合法但工具自己判断不行时，工具用 `errorResult()` 返回。

<!-- snippet: examples/extension/testing-example.test.ts#test-tool-errors -->
```ts
test("bad arguments: the kernel rejects what the schema forbids, the tool what it checks itself", async () => {
	const { agent, transport } = await setup([
		{ toolCalls: [{ name: "todo_add", arguments: {} }] },
		addTodo("   "),
		"Sorry.",
	]);
	await ask(agent, "Add nothing.");
	const toolResults = transport.requests[2].messages.filter((message) => message.role === "toolResult");
	assert.deepEqual(toolResults.map(messageText), [
		// The schema requires `item`: execute() was never called.
		'Invalid arguments for todo_add: arguments: missing required property "item"',
		// The tool's own check, returned with errorResult().
		"item must not be empty",
	]);
});

test("a tool can be called directly, without a model", async () => {
	const { registry } = await setup([], { limit: 1 });
	const tool = registry.tools.get("todo_add");
	assert.ok(tool);
	assert.equal((await tool.execute({ item: "one" })).isError, undefined);
	const full = await tool.execute({ item: "two" });
	assert.equal(full.isError, true);
	assert.deepEqual(full.content, [{ type: "text", text: "The list is full (1 items)." }]);
});
```

第二条测试没有经过模型：`registry.tools` 是已加载扩展登记的工具表，可以取出来直接调用 `execute`。这样测边界情况最快，但它绕过了参数校验和 `tool_call`、`tool_result` 等处理器，工具用到 `ctx`（`execute` 的第四个参数）时也要自己准备，所以至少留一条经过模型的测试。

`isError` 是可选字段。这个工具用 `textResult()` 构造成功的结果，它不写 `isError`，所以直接调用 `execute` 时读到的是 `undefined`；在装了扩展的 Agent 上，结果交给 `tool_result` 处理器之前 `isError` 会被补成布尔值，所以宿主收到的 `tool_result` 事件里成功的结果是 `false`。断言“没有出错”时两处的写法因此不同。

## 测处理器

处理器的返回值改变的是运行，所以测法是让运行发生，再看结果。[事件一览](events.md)里每个事件的返回值效果，在 [`examples/extension/events-effects.test.ts`](../../../examples/extension/events-effects.test.ts) 里都有一条对应的测试可以参照：

| 处理器做了什么 | 在哪里断言 |
| --- | --- |
| `context` 加减了内容 | `transport.requests[n].messages` |
| `before_agent_start` 改了系统提示词 | `getCurrentSystemPrompt(transport.requests[0].messages)` |
| `tool_call` 改了参数或拦截了调用 | 工具实际收到的参数；下一次请求里的工具结果文字 |
| `tool_result` 改了结果 | 下一次请求里的工具结果消息 |
| `turn_end` 要求继续 | `transport.requests.length` |
| 往会话里写了东西 | `agent.messages`、`agent.sessionManager().getEntries()` |

`session_start` 和 `session_shutdown` 由宿主触发，内核不会自己发。测试里就是你来发：

<!-- snippet: examples/extension/testing-example.test.ts#test-session -->
```ts
test("session_start empties the list (the host fires it, so the test does)", async () => {
	const { agent, transport, registry } = await setup([addTodo("buy milk"), "Noted.", "Nothing."]);
	await ask(agent, "Remind me to buy milk.");
	await registry.notifySessionStart("startup", agent.extensionContext());
	await ask(agent, "What is on my list?");
	assert.equal(lastText(transport.requests[2].messages), "What is on my list?");
});
```

## 测换会话和恢复

扩展的状态要按会话隔离、要在进程重启后接着用时，就要测宿主换会话和恢复会话这两种情况。测试里用内核自带的内存会话存储 `InMemorySessionStore`，不写文件。下面的代码取自 [`examples/extension/testing-sessions.test.ts`](../../../examples/extension/testing-sessions.test.ts)，测的还是上面的待办扩展：

<!-- snippet: examples/extension/testing-sessions.test.ts#sessions-setup -->
```ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	Agent,
	type AgentMessage,
	defaultPlatform,
	ExtensionRegistry,
	InMemorySessionStore,
	messageText,
	SessionRecorder,
} from "@yophon/tau-kernel";
import { type ScriptedReply, scriptedTransport } from "@yophon/tau-kernel/testing";
import { createTodoExtension } from "./testing-extension.ts";

const platform = defaultPlatform();

/** An empty session kept in memory. The metadata and the random source are both required. */
const createSession = (id: string) =>
	new InMemorySessionStore({ id, cwd: "/", timestamp: "2026-01-01T00:00:00.000Z" }, platform.randomBytes);

/** What an agent on `store` needs; the awaiting happens here, before registry.handover(). */
async function optionsOn(registry: ExtensionRegistry, store: InMemorySessionStore, replies: ScriptedReply[]) {
	const transport = scriptedTransport(replies);
	const session = await SessionRecorder.open(store);
	return { transport, options: { platform, model: { id: "scripted" }, transport, extensions: registry, session } };
}

async function ask(agent: Agent, prompt: string): Promise<void> {
	for await (const _event of agent.prompt(prompt)) {
		// drain
	}
}

const addTodo = (item: string) => ({ toolCalls: [{ name: "todo_add", arguments: { item } }] });
const lastText = (messages: readonly AgentMessage[]) => messageText(messages.at(-1) as AgentMessage);
/** The messages a request carried, the system message left out. */
const conversation = (messages: readonly AgentMessage[]) => messages.filter((message) => message.role !== "system");
```

`InMemorySessionStore` 的两个构造参数都必须给：会话的元数据（`id`、`cwd`、`timestamp`）和平台的随机数函数。`SessionRecorder.open(store)` 在存储上打开一个记录器，作为 Agent 的 `session` 选项。这个扩展注册了工具，请求开头有一条装着工具声明的系统消息，所以断言前用 `conversation` 把它去掉。

换会话：宿主在同一个注册表上用 `registry.handover` 换一个 Agent。传给它的函数必须同步构造 Agent，要等待的准备工作在调用之前做完：

<!-- snippet: examples/extension/testing-sessions.test.ts#test-handover -->
```ts
test("handover: the next session gets a new agent on the same registry", async () => {
	const registry = await ExtensionRegistry.load([{ name: "todo", factory: createTodoExtension() }], { strict: true });
	const first = await optionsOn(registry, createSession("session-a"), [addTodo("buy milk"), "Noted."]);
	let agent = new Agent(first.options);
	await ask(agent, "Remind me to buy milk.");

	const second = await optionsOn(registry, createSession("session-b"), ["Nothing."]);
	// The function must build the agent synchronously: an async one makes handover() reject.
	agent = await registry.handover(() => new Agent(second.options));
	// The session's id is read once the agent has loaded the session: flush() first.
	await agent.flush();
	assert.equal(agent.sessionManager().getSessionId(), "session-b");
	// The kernel does not fire session_start; the host (here, the test) does.
	await registry.notifySessionStart("startup", agent.extensionContext());

	await ask(agent, "What is on my list?");
	// The extension emptied its list in session_start, and session-a's conversation is not sent.
	assert.deepEqual(conversation(second.transport.requests[0].messages).map(messageText), ["What is on my list?"]);
	assert.deepEqual(registry.unhandledErrors, []);
	await registry.close();
});
```

模拟进程重启：关闭旧的注册表，再用同一份存储加一个新的注册表、一个新的 Agent。会话的 id 和对话都从存储里回来，扩展初始化函数里的变量却是新的：

<!-- snippet: examples/extension/testing-sessions.test.ts#test-restart -->
```ts
test("restart: a new registry and agent on the same store resume the session", async () => {
	const store = createSession("session-a");
	const before = await ExtensionRegistry.load([{ name: "todo", factory: createTodoExtension() }], { strict: true });
	await ask(new Agent((await optionsOn(before, store, [addTodo("buy milk"), "Noted."])).options), "Remind me.");
	// The process ends: close the registry. The store keeps the session.
	await before.close();

	// The process starts again: a new registry, a new agent, the same store.
	const after = await ExtensionRegistry.load([{ name: "todo", factory: createTodoExtension() }], { strict: true });
	const resumed = await optionsOn(after, store, ["You asked me to remember to buy milk."]);
	const agent = new Agent(resumed.options);
	await agent.flush();
	assert.equal(agent.sessionManager().getSessionId(), "session-a");
	await after.notifySessionStart("resume", agent.extensionContext());

	await ask(agent, "What did I ask?");
	const sent = conversation(resumed.transport.requests[0].messages);
	// The earlier conversation comes back from the store...
	assert.equal(messageText(sent[0]), "Remind me.");
	// ...but the extension's list lived in its setup closure and did not survive: no "Open to-dos" line.
	assert.equal(lastText(sent), "What did I ask?");
	await after.close();
});
```

要让扩展的状态在重启后还在，扩展要把它写进会话日志，恢复时读回来，见[写会话](session-writes.md#保存扩展自己的数据)。这种扩展的测试照上面的写法，在重启之后断言状态被读回来了。换会话、恢复的完整说明见[生命周期](lifecycle.md#宿主换会话)。

## 测清理

宿主关闭时调用 `await registry.close()`。它取消并等待扩展登记的后台任务，然后运行各个扩展用 `api.onDispose` 登记的清理函数，最后返回一份报告。任务没停下、清理函数抛错都不会让 `close()` 抛出，清理得怎么样全在报告里：

<!-- snippet: examples/extension/testing-example.test.ts#test-close -->
```ts
test("closing the registry runs the cleanup and reports how it went", async () => {
	const saved: string[][] = [];
	const { agent, registry } = await setup([addTodo("buy milk"), "Noted."], {
		save: (items) => void saved.push([...items]),
	});
	await ask(agent, "Remind me to buy milk.");

	const report = await registry.close();
	assert.deepEqual(report, { state: "closed", drain: "completed", pending: [], dispose: "completed", errors: [] });
	// Saved once when the run ended and once by the cleanup.
	assert.deepEqual(saved, [["buy milk"], ["buy milk"]]);
});

test("a cleanup that throws does not reject close(): the report says so", async () => {
	const { registry } = await setup([], {
		save: () => {
			throw new Error("disk full");
		},
	});
	const report = await registry.close();
	assert.equal(report.state, "degraded");
	assert.equal(report.dispose, "failed");
	assert.match(
		report.errors[0].message,
		/Extension "todo" failed to release "to-do list"; it stays unreleased: disk full/,
	);
});
```

报告的字段：

| 字段 | 取值 | 含义 |
| --- | --- | --- |
| `state` | `"closed"`、`"degraded"` | `errors` 为空时是 `"closed"`，否则是 `"degraded"` |
| `drain` | `"completed"`、`"timeout"` | 后台任务是否都在期限内结束 |
| `pending` | 字符串数组 | 期限到了仍没结束的后台任务的标签 |
| `dispose` | `"completed"`、`"failed"`、`"timeout"`、`"skipped"` | 清理函数的结果。有后台任务没结束时是 `"skipped"`，清理函数不会运行 |
| `errors` | `Error` 数组 | 取消回调的失败、超时、清理函数的失败 |

关闭之后，这个注册表发出的 `api`，以及 `ctx` 上写会话、登记任务的方法，都会抛 `stale_extension`。后台任务的登记和取消见[后台任务](background-tasks.md)。`close()` 可以带两个期限参数（见[生命周期](lifecycle.md)），期限必须是 Promise；传了别的东西时 `close()` 会同步抛出 `TauError("invalid_options")`，而注册表这时已经失效。

扩展持有定时器、子进程或网络连接时，每条测试结束都要 `await registry.close()`，否则测试进程可能不退出。

## 测抛错和加载失败

处理器抛错之后会怎样取决于事件，完整的表在[处理器抛错时会怎样](handler-errors.md)。测试里用 `registry.setErrorSink()` 或 `registry.unhandledErrors` 拿到被隔离的错误：

<!-- snippet: examples/extension/testing-example.test.ts#test-handler-error -->
```ts
test("a handler that throws: the run still completes and the error is reported", async () => {
	const { agent, registry } = await setup(["Hello."], {
		save: () => {
			throw new Error("disk full");
		},
	});
	const seen: string[] = [];
	registry.setErrorSink(({ event, error }) => seen.push(`${event}: ${error.message}`));

	const events = await ask(agent, "Hi.");
	// agent_end is a notification: its handler's error does not change the run.
	assert.equal(events.at(-1)?.type, "agent_settled");
	assert.equal(lastText(agent.messages), "Hello.");
	assert.deepEqual(seen, ["agent_end: disk full"]);
	// With a sink installed nothing is left in unhandledErrors.
	assert.deepEqual(registry.unhandledErrors, []);
});
```

反过来，在正常路径的测试结尾断言 `registry.unhandledErrors` 为空（前面第一条测试就是这样做的），可以发现“处理器一直在抛错，但运行看起来一切正常”。

初始化函数抛错时，`ExtensionRegistry.load()` 默认不抛出，只把错误记进 `registry.loadErrors`。测试的准备代码里用 `strict: true`，初始化有问题时测试会立刻失败，而不是在一个没装上扩展的 Agent 上得到莫名其妙的断言错误：

<!-- snippet: examples/extension/testing-example.test.ts#test-load -->
```ts
test("a setup that throws: strict load rejects, the default load records it", async () => {
	const broken = { name: "todo", factory: createTodoExtension({ limit: 0 }) };
	await assert.rejects(ExtensionRegistry.load([broken], { strict: true }), (error) => {
		assert.ok(error instanceof TauError);
		assert.equal(error.code, "invalid_extension");
		assert.equal(error.message, "1 extension failed to load: todo: limit must be at least 1");
		return true;
	});

	const registry = await ExtensionRegistry.load([broken]);
	assert.equal(registry.loadErrors.length, 1);
	assert.equal(registry.loadErrors[0].extension, "todo");
	assert.equal(registry.tools.has("todo_add"), false);
});
```

## 类型检查怎么配

Node 运行 `.ts` 文件时只去掉类型标注，**不做类型检查**。类型写错的代码照样能跑，测试也可能照样通过。类型检查要单独用 TypeScript 编译器做。

安装 TypeScript 5.8 或更高版本和 Node 的类型声明：

```bash
npm install --save-dev typescript @types/node
```

`tsconfig.json`：

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "strict": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "erasableSyntaxOnly": true,
    "verbatimModuleSyntax": true,
    "skipLibCheck": true,
    "types": ["node"]
  },
  "include": ["src", "test"]
}
```

| 选项 | 为什么需要 |
| --- | --- |
| `noEmit` | 只检查，不生成文件。运行时由 Node 直接读 `.ts` |
| `allowImportingTsExtensions` | 允许 `import "./my-extension.ts"`。Node 直接运行 `.ts` 时导入路径必须带扩展名 |
| `erasableSyntaxOnly` | Node 只能去掉类型标注，不能转换 `enum`、`namespace`、构造函数参数属性。这个选项让编译器在你用到它们时报错 |
| `verbatimModuleSyntax` | 只用作类型的导入必须写成 `import type` 或 `import { type X }`，否则 Node 会去找一个运行时不存在的导出 |

`include` 写你自己放源码和测试的目录，上面的 `src`、`test` 只是例子；测试文件和被测的扩展都要在检查范围内。

然后把检查接进脚本，让测试之前先过类型检查：

```json
{
  "scripts": {
    "check": "tsc --noEmit",
    "test": "tsc --noEmit && node --test"
  }
}
```

## 容易踩的坑

- **每条测试用新的注册表。** 扩展工厂闭包里的状态属于注册表，不属于某次提问。几条测试共用一个注册表，前一条留下的状态会影响后一条。
- **一次工具调用一般要两项剧本。** 只写调用、不写之后的回复，运行会在第二次请求时抛出“没有对应的回复”。
- **`transport.requests[0].messages[0]` 通常是系统消息。** 按位置取消息容易取错，优先按 `role` 过滤，或者用 `.at(-1)` 取最后一条。
- **自定义事件的类型声明对整个工程生效。** 测试文件里用 `declare module "@yophon/tau-kernel"` 加进 `ExtensionEventMap` 的事件，同一个 `tsconfig.json` 下的其他文件也会看到。
- **自动化测试里不要请求真实模型。** 真实模型的回复每次不同，还需要密钥和费用。要看真实模型的表现时单独写一个手动运行的脚本，文件名不要以 `.test.ts` 结尾。

## 相关

- [事件一览](events.md)
- [处理器抛错时会怎样](handler-errors.md)
- [后台任务](background-tasks.md)
- [生命周期](lifecycle.md)
- [不用密钥测试你的宿主](../embed/testing.md)
