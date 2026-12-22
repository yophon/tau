# 处理器抛错时会怎样

扩展的处理器抛出异常时，内核按事件的种类做三种不同的事：隔离并报告、拦下这次工具调用、或者让 `prompt()` 抛出。这一页给出每个事件的行为，说明宿主从哪里拿到这些错误，以及扩展加载失败和 `stale_extension` 报错各是怎么回事。

下面的扩展有三个会抛错的处理器，分别属于前两种情况：

<!-- snippet: examples/extension/errors-sink.ts#faulty -->
```ts
/** Three handlers that throw: a notification, a guard and a result transform. */
const faulty: Extension = (api) => {
	api.on("agent_start", () => {
		throw new Error("metrics endpoint is down");
	});
	api.on("tool_call", (event) => {
		if (event.toolName === "risky") throw new Error("policy file is unreadable");
	});
	api.on("tool_result", (event) => {
		if (event.toolName === "lookup") throw new Error("formatter crashed");
	});
};
```

宿主加载它，装一个错误接收器，然后照常提问：

<!-- snippet: examples/extension/errors-sink.ts#sink -->
```ts
const registry = await ExtensionRegistry.load([{ name: "faulty", factory: faulty }]);
// The sink only chooses where isolated errors go. The run does the same with or without it.
registry.setErrorSink(({ event, error }) => {
	console.log(`sink <- ${event}: ${error.message}`);
});

const agent = newAgent(registry);
for await (const event of agent.prompt("Go.")) {
	if (event.type === "tool_result") console.log(`model reads <- ${toolResultText(event.result)}`);
	if (event.type === "agent_settled") console.log(`run settled, aborted: ${event.aborted}`);
}
console.log(
	`answer: ${agent.messages
		.filter((message) => message.role === "assistant")
		.map(messageText)
		.at(-1)}`,
);
console.log(`unhandledErrors: ${registry.unhandledErrors.length}`);
```

输出（模型在剧本里调用了 `risky` 和 `lookup` 两个工具）：

```text
sink <- agent_start: metrics endpoint is down
sink <- tool_call: policy file is unreadable
sink <- tool_result: formatter crashed
model reads <- Tool call blocked: a tool_call handler failed (policy file is unreadable)
model reads <- Tool lookup already ran and completed, but processing its output failed, so the output is withheld. Do not call it again just to see the output: its effects, if any, already happened.
run settled, aborted: false
answer: All done.
unhandledErrors: 0
```

三个错误都到了接收器，运行正常结束。`risky` 没有执行，`lookup` 执行了但模型看不到它的输出。完整脚本在 [`examples/extension/errors-sink.ts`](../../../examples/extension/errors-sink.ts)，在仓库根目录用 `node examples/extension/errors-sink.ts` 运行，不需要密钥。

## 每个事件的行为

“报告”指：宿主装了错误接收器就交给接收器，没装就记进 `registry.unhandledErrors`。装不装接收器只影响错误去哪，运行的走向完全一样。

| 事件 | 处理器抛错后运行怎样 | 错误去了哪里 |
| --- | --- | --- |
| `agent_start`、`turn_start`、`message_start`、`message_update`、`agent_end`、`agent_settled` | 运行照常完成，后面的处理器照常运行 | 报告 |
| `sendUserMessage` | 扩展在运行中发的用户消息还在经过 `input` 处理器，运行就结束了。这条消息没有排进队列 |
| `session_write` | 扩展或 Agent 在后台写会话失败，而前面已经有一次失败在等 `agent.flush()` 或下一次提问抛出。第一次失败从那里抛出，其余的在这里报告 |
| `abort` | 取消信号上的监听函数抛错，或者宿主传入的信号在解除监听时抛错。取消和运行的结局不受影响 |
| `agent_settled` | 除处理器抛错外，还包括：处理器要求引出的回复没能启动，宿主的 `submitPrompt` 或 `resumeTurn` 抛错 |
| `turn_end`、`agent_before_settle` | 运行照常完成。抛错的处理器算作没有返回结果，其余处理器的结果仍然生效 | 报告 |
| `tool_execution_start`、`tool_execution_update`、`tool_execution_end` | 工具照常执行，结果不变 | 报告 |
| `session_start`、`session_shutdown`、`session_info_changed` | 发起通知的调用正常返回，后面的处理器照常运行 | 报告 |
| `model_select`（切换之后） | 模型已经切换，`setModel()` 正常返回 | 报告 |
| `tool_call`、`before_tool_execution` | 运行继续。这次工具调用不执行，后面的处理器不再运行 | 报告。模型收到错误结果 `Tool call blocked: a <事件名> handler failed (<异常消息>)` |
| `tool_result` | 工具已经执行过一次，不会重跑。运行继续，后面的处理器不再运行 | 报告。模型收到一条错误结果，说明工具已运行、输出因处理失败被隐去，不带原输出和异常消息 |
| `input`（`agent.prompt()` 的输入）、`before_agent_start` | `prompt()` 抛出这个异常。这次提问什么都没写进会话，Agent 回到空闲 | 从 `prompt()` 抛出，不报告 |
| `input`（运行中排队的输入） | 运行照常继续，只有这条输入不入队。宿主调用的 `agent.steer()`、`agent.followUp()` 返回的 Promise 被拒绝；扩展用 `sendUserMessage()` 发的输入没有返回值，只有报告 | 报告。宿主发的输入同时从对应的调用抛出 |
| `context`、`context_with_system`、`prepare_request` | `prompt()` 抛出这个异常。用户消息已经写入会话，没有回复。Agent 回到空闲 | 从 `prompt()` 抛出，不报告 |
| `message_end` | `prompt()` 抛出这个异常。正在写入的那条消息不进会话。Agent 空闲时扩展发的消息也不进会话，和写入失败一样处理 | 从 `prompt()` 抛出，不报告。空闲时：`sendMessage()` 发的在宿主下一次 `prompt()` 或 `flush()` 时抛出；`trySendMessage()` 发的让 `recorded` 被拒绝，并以 `trySendMessage` 为事件名报告 |
| `model_select`（切换之前） | `setModel()` 抛出这个异常，模型不变 | 从 `setModel()` 抛出，不报告 |

表里说的“`prompt()` 抛出”不是指调用 `prompt()` 的那一刻。`prompt()` 返回一个异步迭代器，异常是在宿主用 `for await` 读取事件的过程中抛出的，所以要把整个 `for await` 循环放进 `try`。运行已经开始（触发过 `agent_start`）时，抛出之前扩展还会收到 `agent_end` 和 `agent_settled`，两个事件的 `error` 就是这个异常，所以收尾的处理器照样运行。

自定义事件（[`api.defineEvent`](events.md#自定义事件)）的通道方法 `notify` 和 `guarded` 与第一行相同：抛错的处理器被报告，`guarded` 把它算作没有结果。事件的定义方自己调用 `handlers()` 里的处理器时，异常直接抛给定义方。

这样分的原因：

- 通知类事件的处理器只是旁观，它失败不应该改变运行的走向。
- `tool_call` 和 `before_tool_execution` 是把关的。把关的代码坏了，内核按“不放行”处理，而不是当它没意见。
- `tool_result` 的处理器可能正是用来遮掉敏感内容的。它失败时内核宁可不给模型看输出，也不把没处理过的输出放过去。
- 其余事件的返回值决定下一步发什么、写什么。没有这个答案运行无法继续，所以异常原样抛给调用 `prompt()` 的宿主。

`tool_call`、`before_tool_execution` 的处理器返回了通不过检查的值，按抛错处理：调用被拦下，报告的消息是 `A <事件名> handler returned an invalid result`。检查的内容是：返回值必须是 `undefined`、`null` 或一个对象；对象里出现的 `block`、`terminate` 必须是布尔值，`reason` 必须是字符串。字段不写不算错，比如 `{}` 等同于不返回。

## 需要返回值的事件抛错

<!-- snippet: examples/extension/errors-sink.ts#thrown -->
```ts
const strictContext = await ExtensionRegistry.load([
	(api) => {
		api.on("context", () => {
			throw new Error("context builder failed");
		});
	},
]);
strictContext.setErrorSink(() => console.log("never called for this event"));
const stopped = newAgent(strictContext);
try {
	for await (const _event of stopped.prompt("Go.")) {
		// Not reached: the first request is never sent.
	}
} catch (error) {
	console.log(`prompt() rejected: ${(error as Error).message}`);
}
console.log(`idle: ${stopped.isIdle}, conversation: ${stopped.messages.map((message) => message.role).join(", ")}`);
```

输出：

```text
prompt() rejected: context builder failed
idle: true, conversation: system, user
```

这类错误不经过错误接收器，宿主要在 `prompt()` 外面自己捕获。抛出之后 Agent 是空闲的，可以再次提问；会话里已经有这次的用户消息，没有回复。

## 宿主怎么拿到被隔离的错误

```ts
type ExtensionErrorSink = (failure: { event: string; error: Error }) => void;

registry.setErrorSink(sink);            // install; pass undefined to remove
registry.unhandledErrors;               // { event: string; error: Error }[]
```

- 一个注册表只有一个接收器，再次调用 `setErrorSink` 会替换前一个。
- 没装接收器时，错误按先后顺序留在 `registry.unhandledErrors`，最多保留最近 100 条。
- 接收器自己抛错，或者返回的 Promise 被拒绝时，它没能收下的那条处理器错误会落进 `unhandledErrors`，不会丢。接收器自己的异常不保存。
- 内核只是把错误交出去，不打印。宿主不读 `unhandledErrors` 也不装接收器，这些错误就没有人看到。

<!-- snippet: examples/extension/errors-sink.ts#unhandled -->
```ts
const quiet = await ExtensionRegistry.load([{ name: "faulty", factory: faulty }]);
for await (const _event of newAgent(quiet).prompt("Go.")) {
	// Nothing to do: the run completes as before.
}
// Without a sink the last 100 failures are kept here, oldest first.
for (const failure of quiet.unhandledErrors) console.log(`unhandled: ${failure.event}: ${failure.error.message}`);
```

`event` 字段大多数时候是抛错的处理器所订阅的事件名。内核还会用下面这些名字报告不属于某个事件处理器的问题：

| `event` | 含义 |
| --- | --- |
| `events:<频道名>` | `api.events` 消息总线上的一个订阅者抛错 |
| `extension_dispose` | 扩展用 `api.onDispose` 登记的清理函数抛错，对应的资源没有释放 |
| `extension_unload` | 卸载扩展时，它登记的后台任务的取消回调失败，或者到期还有任务没结束 |
| `extension_rollback` | 扩展加载失败或被卸载时，内核要把它已经登记的工具、处理器等逐项撤回；撤回某一项时出错 |
| `tool_preflight` | 工具执行之前的步骤（`tool_call` 处理器、参数校验、`before_tool_execution` 处理器）里出了没有被单独处理的异常。这次调用不执行，模型收到 `Tool call failed before it ran: <异常消息>` |
| `prepare_loadout` | 工具的 `prepareLoadout` 函数（工具用它调整请求里的工具声明）抛错。这个函数被跳过，请求照常发出 |
| `tool_execution_update` | 接收工具进度的回调抛错，工具结果不受影响 |
| `setSessionName` | 扩展调用 `api.setSessionName()` 时会话名写入失败。它返回的 Promise 同时被拒绝；通过 `ctx.writer.setSessionName()` 调用时只有 Promise 被拒绝，不报告 |
| `sendMessage` | 扩展在会话树导航期间发的、要求引出回复的消息，等到导航结束时 Agent 已经被换走，回复没有启动 |
| `turn_end`、`agent_before_settle` | 除处理器抛错外，还包括几种情况：处理器要求继续，但模型没有新内容可回应；`turn_end` 处理器要求重跑失败的一轮，但请求和刚失败的那次完全相同；`turn_end` 处理器要求继续，但宿主的 `finishTurn` 结束了运行，或者连续三条回复都在工具调用中途被输出上限截断；处理器返回的 `entries` 里有类型不认识的项 |
| `context_with_system` | 处理器返回的内容删掉了开头的系统消息。请求仍按返回的内容发出。这个事件的处理器抛错不在此列，那会让 `prompt()` 抛出 |

## 扩展加载失败怎么发现

扩展的初始化函数抛错时，默认行为是**不抛出**：这个扩展登记的工具、处理器、事件全部不生效，其余扩展照常加载，`ExtensionRegistry.load()` 正常返回。失败记录在 `registry.loadErrors` 里。不检查它的话，你得到的是一个少了扩展的 Agent，而且没有任何提示。

<!-- snippet: examples/extension/errors-sink.ts#load-errors -->
```ts
const broken: Extension = () => {
	throw new Error("missing API token");
};
const entries = [
	{ name: "faulty", factory: faulty },
	{ name: "broken", factory: broken },
];

// Default: the others load, load() resolves, and the failure waits in loadErrors.
const lenient = await ExtensionRegistry.load(entries);
for (const failure of lenient.loadErrors) console.log(`loadErrors: ${failure.extension}: ${failure.error.message}`);
await lenient.close();

// strict: what did load is released and load() rejects.
try {
	await ExtensionRegistry.load(entries, { strict: true });
} catch (error) {
	console.log(`strict load rejected: ${describe(error)}`);
}
```

输出：

```text
loadErrors: broken: missing API token
strict load rejected: invalid_extension: 1 extension failed to load: broken: missing API token
```

| 用法 | 行为 |
| --- | --- |
| `ExtensionRegistry.load(exts)` | 失败的扩展进 `registry.loadErrors`（每项是 `{ extension, error }`），其余照常加载 |
| `ExtensionRegistry.load(exts, { strict: true })` | 全部扩展试过一遍之后，只要有一个失败，就释放已经装上的扩展并抛出 `TauError("invalid_extension")`。消息列出每个失败的扩展和原因，`cause` 是第一个错误 |
| `registry.add(exts)` | 往已有的注册表追加扩展。不抛出，返回 `{ errors, warnings }`，同时累加进 `registry.loadErrors` 和 `registry.warnings`。另一个 `add()` 或 `unload()` 还没结束时再调用，会立刻对每个扩展返回一个 `busy` 错误，这种错误不进 `loadErrors` |
| `assembly.load(exts, { strict: true })` | [标准组合](built-in.md#yophontau-assembly)的同名选项，在第一个失败处就抛出同一个错误码，消息只写这一个扩展，`cause` 是它的错误 |

自己嵌入并且扩展是程序的一部分时，用 `strict: true`。要容忍用户自己装的扩展出错时（CLI 就是这样），用默认行为，并把 `loadErrors` 显示给用户。

除了初始化函数抛错，下面的情况也算加载失败：

- 用 `api.provide` 提供一个已经有人提供的[服务](services.md)。即使初始化函数自己捕获了这个异常，扩展仍然加载失败。
- 用 `api.plugin` 装的子扩展失败，而且没有标 `optional: true`。
- `{ name, factory, requires }` 里的 `requires` 指向一个还没加载的扩展。
- 名字和一个已经加载的扩展相同。先加载的那个不受影响。
- 传进来的不是扩展，比如忘了取 `createRetry()` 返回值的 `.extension`。报错会问是不是要传 `.extension`。

还有一种常见的初始化错误：在初始化函数里调用写会话的动作（`api.sendMessage` 等）。这些动作要等扩展加载完成才能用，调用时抛出 `api.sendMessage() is not available while "<扩展名>" is being set up; call it from a handler`。初始化函数没有捕获它，扩展就加载失败。

`registry.warnings` 记录的是不算失败的冲突：两个扩展登记了同名工具（保留先登记的）、定义了同名事件，或者注册了[同名命令](tools-and-commands.md#命令)（后注册的那个改用带序号的名字）。

## stale_extension 的几种情况

`api` 和 `ctx` 都有有效期。过期之后再调用它们身上会写会话、登记东西或改变运行的方法，会抛出 `TauError`，`code` 是 `"stale_extension"`，消息以 `This extension api/ctx is stale:` 开头，后半句说明是哪一种情况：

| 情况 | 消息里的说明 | 什么失效了 | 怎么改 |
| --- | --- | --- | --- |
| 注册表换了 Agent | `it is bound to an agent that is no longer the registry's current one (registry.handover: …)` | 初始化时留下的 `api` 上作用于 Agent 的动作（`sendMessage`、`appendEntry`、`setModel` 等）；前一个 Agent 的 `ctx` 上的 `ctx.writer`、`ctx.tasks.register`、`ctx.abort`、`ctx.shutdown`、`ctx.nextRequest` 和几个 `append…` 方法。扩展本身仍然加载着，`api.on`、`api.registerTool` 照常可用 | 在处理器和工具里用这次调用收到的 `ctx`（`ctx.writer` 作用于当前的 Agent），不要把 `api` 或 `ctx` 存起来以后用 |
| 注册表正在换 Agent | `its registry is being handed over to another agent (registry.handover)` | 和上一行相同 | 换 Agent 失败时会恢复可用；成功后就是上一行的情况 |
| 换 Agent 失败 | `it is bound to an agent built during a handover that failed (registry.handover)` | 没换成的那个 Agent 的 `ctx` 上的同一批方法 | 注册表仍属于原来的 Agent，丢掉没换成的那个 |
| 扩展被卸载 | `the extension was unloaded (registry.unload); what it registered is gone` | 这个扩展的整个 `api` | 停掉还拿着这个 `api` 的后台工作。用 `api.onDispose` 登记清理函数，卸载时会被调用 |
| 注册表被关闭或替换 | `its registry was disposed (the host loaded a replacement, e.g. on reload, or shut down)` | 这个注册表发出的全部 `api`，以及全部 `ctx` 上的同一批方法 | 重新加载后，扩展的初始化函数会收到新的 `api`，不要继续用旧的。后台工作要登记成[后台任务](background-tasks.md)，关闭时才会被取消和等待 |
| 扩展初始化失败 | `the extension's setup failed, so it was never loaded (registry.loadErrors has the reason)` | 这个扩展的整个 `api`。它登记的东西从未生效 | 先按 `registry.loadErrors` 里的原因修好初始化 |

第一种最常见：宿主开始新会话、恢复或分叉会话时，会在同一个注册表上换一个 Agent（`registry.handover`），扩展不会重新初始化。示例脚本的最后一段触发了表里除换 Agent 途中和换 Agent 失败以外的四种情况：

<!-- snippet: examples/extension/errors-sink.ts#stale -->
```ts
let captured!: ExtensionAPI;
const keeper: Extension = (api) => {
	captured = api;
};
const attempt = (label: string, use: () => unknown) => {
	try {
		use();
		console.log(`${label}: ok`);
	} catch (error) {
		console.log(`${label}: ${describe(error)}`);
	}
};
const note = { customType: "note", content: "hello" };

// (a) Another agent took over the registry (a new, resumed or forked session).
const shared = await ExtensionRegistry.load([{ name: "keeper", factory: keeper }]);
const first = newAgent(shared);
attempt("before handover", () => captured.sendMessage(note));
await shared.handover(() => newAgent(shared));
attempt("(a) after handover", () => captured.sendMessage(note));
attempt("(a) the first agent's ctx", () => first.extensionContext().writer?.sendMessage(note));

// (b) The extension was unloaded.
await shared.unload("keeper");
attempt("(b) after unload", () => captured.registerTool(tool("late")));

// (c) The registry was closed (or replaced on reload).
await shared.close();
attempt("(c) after close", () => captured.registerTool(tool("late")));

// (d) The extension's setup failed, so it was never loaded.
const failed = await ExtensionRegistry.load([
	{
		name: "half",
		factory: (api) => {
			captured = api;
			throw new Error("setup failed");
		},
	},
]);
attempt("(d) after a failed setup", () => captured.registerTool(tool("late")));
await failed.close();
```

输出（每行的消息在这里截短了，完整文字见运行结果）：

```text
before handover: ok
(a) after handover: stale_extension: This extension api/ctx is stale: it is bound to an agent that is no longer the registry's current one …
(a) the first agent's ctx: stale_extension: This extension api/ctx is stale: it is bound to an agent that is no longer the registry's current one …
(b) after unload: stale_extension: This extension api/ctx is stale: the extension was unloaded (registry.unload); what it registered is gone. …
(c) after close: stale_extension: This extension api/ctx is stale: its registry was disposed …
(d) after a failed setup: stale_extension: This extension api/ctx is stale: the extension's setup failed, so it was never loaded …
```

`ctx` 上只读的成员不做有效期检查：`ctx.messages`、`ctx.model`、`ctx.isIdle()`、`ctx.sessionManager`、`ctx.getSystemPrompt()` 在过期之后仍然能读，读到的是原来那个 Agent 的状态。所以不抛错不代表这个 `ctx` 还指向当前的会话。

`ctx.tasks.register()` 也在检查之列：注册表关闭之后调用它，得到的是上表第三种情况的报错。收到 `stale_extension` 就不要启动那项后台工作。

`stale_extension` 发生在处理器里时，按上面的行为表处理：通知类处理器里的被隔离并报告，`context` 处理器里的会让 `prompt()` 抛出。发生在后台代码里（定时器、没有等待的 Promise）时内核管不到，要自己捕获，见[后台任务](background-tasks.md)。

## 写处理器时的建议

- **通知类处理器不用自己兜底。** 它抛错不会影响运行。但错误只有在宿主读 `unhandledErrors` 或装了接收器时才看得到，开发时要确认其中一个存在。
- **`input`、`before_agent_start`、`context`、`context_with_system`、`prepare_request`、`message_end` 的处理器要自己捕获可预见的失败。** 读文件、发网络请求这类会失败的操作放进 `try`，失败时返回 `undefined`（不改动），否则用户的这次提问会直接失败。
- **把关的处理器失败等于拒绝。** `tool_call`、`before_tool_execution` 里抛错会拦下调用。如果你的判断逻辑依赖外部资源，想清楚资源不可用时是该拒绝还是该放行，要放行就自己捕获并返回 `undefined`。
- **`tool_result` 处理器失败时模型看不到输出。** 改写工具结果的代码要能处理它没见过的输出形状（非文本内容、空内容）。
- **不要长期持有 `api` 和 `ctx`。** 处理器和工具每次被调用都会收到当下有效的 `ctx`。
- **测试里断言没有被隔离的错误。** 每条测试结束时检查 `registry.unhandledErrors` 为空，能发现“处理器一直在抛错但运行看起来正常”的问题，见[测试扩展](testing.md)。

## 相关

- [事件一览](events.md)
- [测试扩展](testing.md)
- [生命周期](lifecycle.md)
- [写会话：`ctx.writer`](session-writes.md)
- [错误码](../reference/errors.md)
