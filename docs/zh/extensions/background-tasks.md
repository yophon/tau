# 后台任务

有些工作不该让模型等着：一次构建、一次长时间的下载、一个定时检查。工具可以立刻返回“已开始”，让工作在后台继续，结束后再把结果写进会话。这样的工作要用 `ctx.tasks.register` 登记成后台任务，宿主关闭或者卸载这个扩展时才能取消它并等它停下。这一页讲登记到结束的完整过程、结果怎么送回会话、送不回去时扩展怎样知道、之后怎么补送。

这一页的代码取自示例里的 `build-watch` 扩展。片段里用到的内核类型和函数都从 `@yophon/tau-kernel` 的包入口导入，示例文件开头是：

<!-- excerpt: examples/extension/build-watch.ts -->
```ts
import {
	type CustomMessage,
	type CustomMessageInput,
	type Extension,
	type ExtensionContext,
	type ExtensionTaskHandle,
	errorResult,
	requireString,
	type SessionWriter,
	textResult,
} from "@yophon/tau-kernel";
// Types only: this import adds the optional `risk` field to Tool. The approval step reads it.
import type {} from "@yophon/tau-permissions";
```

`build-watch` 注册了工具 `start_build`。它登记任务、启动构建、不等构建结束就返回：

<!-- snippet: examples/extension/build-watch.ts#tool -->
```ts
api.registerTool({
	name: "start_build",
	description: "Start a build in the background. Returns at once; the result arrives later as a message.",
	// A JSON Schema object. The model's arguments are checked against it before execute runs.
	parameters: {
		type: "object",
		properties: { target: { type: "string", description: 'What to build, for example "app"' } },
		required: ["target"],
	},
	// For the approval step, when the host installed one: a build runs commands, so it asks first.
	risk: "medium",
	// The second argument is the run's abort signal. A background build must outlive the run that
	// started it, so it is not used here; the build has its own AbortController below.
	async execute(args, _signal, _onUpdate, ctx) {
		// ctx is the fourth argument. writer and tasks are there when the tool runs in an agent
		// that has an extension registry; a caller that runs the tool on its own passes no ctx.
		const writer = ctx?.writer;
		const tasks = ctx?.tasks;
		if (!writer || !tasks) return errorResult("start_build needs an agent with an extension registry");

		const target = requireString(args, "target");
		const id = ++lastId;
		const abort = new AbortController();
		// Register before the work starts. registry.close() asks every registered task to cancel
		// and waits until each one called finish(). Once the registry is closing, register()
		// throws, the tool call fails, and the build never starts.
		const task = tasks.register(`build #${id} (${target})`, () => abort.abort());
		const build: Build = { id, target, sessionId: sessionOf(ctx), task };
		builds.set(id, build);
		// Not awaited: the tool returns now, the build goes on.
		void runInBackground(build, abort.signal, writer);
		return textResult(`Started build #${id} (${target}). Its result will arrive as a message.`);
	},
});
```

构建在这个函数里进行，结束时调用一次 `finish()`：

<!-- snippet: examples/extension/build-watch.ts#background -->
```ts
async function runInBackground(build: Build, signal: AbortSignal, writer: SessionWriter): Promise<void> {
	let outcome: BuildOutcome;
	try {
		outcome = await runBuild(build.target, signal);
	} catch (error) {
		// runBuild rejects when it was cancelled, and when the build could not run at all.
		outcome = { ok: false, summary: error instanceof Error ? error.message : String(error) };
	}
	// The work has stopped: say so, exactly once. true means it ended on its own. false means the
	// task had been asked to cancel (registry.close() or task.cancel()): drop the result.
	if (!build.task.finish()) {
		builds.delete(build.id);
		return;
	}
	// Keep the result first, where this extension can find it again, then send it.
	build.result = `Build #${build.id} (${build.target}) ${outcome.ok ? "succeeded" : "failed"}: ${outcome.summary}`;
	deliver([build], writer);
}
```

这两段用到的类型是扩展自己定义的：

<!-- snippet: examples/extension/build-watch.ts#records -->
```ts
export interface BuildOutcome {
	ok: boolean;
	/** One line for the model, for example "0 errors" or the first compiler error. */
	summary: string;
}

/** A build this extension knows about: running, or finished and its result not yet in its session's log. */
interface Build {
	readonly id: number;
	readonly target: string;
	/** The session that started it. One registry serves several sessions, one after another. */
	readonly sessionId: string;
	/** What ctx.tasks.register() returned for it. */
	readonly task: ExtensionTaskHandle;
	/** Set once the build ended on its own. The record stays until the result is in the log. */
	result?: string;
	/** True while a message with the result is on its way: taken by the agent, not yet in the log. */
	sending?: boolean;
}
```

`runBuild(target, signal)` 是真正干活的函数：它返回一个 Promise，构建结束时兑现为 `BuildOutcome`，`signal` 触发后被拒绝。`builds` 是这个扩展记录构建的 `Map<number, Build>`，`lastId` 是编号用的计数器，两者的定义见[卸载扩展时](#卸载扩展时)的片段。`deliver` 在[结果怎么送回会话](#结果怎么送回会话)里。完整的文件是 [`examples/extension/build-watch.ts`](../../../examples/extension/build-watch.ts)，运行 `node examples/extension/main.ts` 可以看到整个过程。

## 任务的生命周期

1. **登记。** 在开始工作之前调用 `ctx.tasks.register(label, cancel)`。`label` 是任务的名字，关闭超时的时候用它指出哪个任务还没停。`cancel` 是“请停下”的回调。
2. **工作。** 启动后台工作，不要 `await` 它，让工具或处理器先返回。
3. **取消（可能发生）。** 宿主关闭注册表，或者卸载登记这个任务的扩展时，内核调用未结束任务的 `cancel` 回调，然后等待。任务自己也可以调用句柄上的 `cancel()`。取消只是请求：任务在调用 `finish()` 之前一直算作还在运行。
4. **结束。** 工作真正停下之后调用一次 `finish()`，不论它是做完了、失败了还是被取消了。返回值决定结果要不要送出去。

`register` 返回的句柄：

<!-- excerpt: packages/kernel/src/extension-tasks.ts -->
```ts
export interface ExtensionTaskHandle {
	/**
	 * The task has ended; call it once the work really stopped (in a finally). True: it ended on its
	 * own and its result may be delivered. False: it was asked to cancel (by cancel() or by close())
	 * and its result must be dropped, or it had finished before.
	 */
	finish(): boolean;
	/**
	 * Ask the task to stop: runs the cancel callback given to register(), at most once, and rethrows
	 * what it throws. The task stays registered until finish(). No effect once it finished.
	 */
	cancel(): void;
}
```

### 登记

| 内容 | 说明 |
| --- | --- |
| `label` | 非空字符串，否则抛 `TauError("invalid_extension")` |
| `cancel` | 可选的函数。它应当同步地发出停止请求（例如 `abort.abort()`）然后返回，不要在里面等工作结束。它最多被调用一次。注册表关闭时调用它：它抛出的错误记进关闭报告的 `errors`；它返回的 Promise 不会被等待，只有在报告生成之前就被拒绝，这次拒绝才出现在报告里。扩展自己调用句柄的 `cancel()` 时，回调抛出的错误直接抛给调用方 |
| 注册表正在关闭或已经关闭 | `register` 抛 `TauError("stale_extension")`，消息以 `This extension api/ctx is stale: its registry was disposed` 开头。这时不要启动工作。在工具里不捕获它即可，这次工具调用会以错误结果结束。扩展已经被卸载时同样抛 `stale_extension` |
| 从哪里拿 `ctx.tasks` | 处理器的 `ctx` 和工具的 `ctx` 上都有。和 `ctx.writer` 一样，要用这一次调用收到的那个 |

任务不属于某一个会话：宿主换会话不会取消它。它属于登记它的扩展：通过这个扩展的处理器或工具收到的 `ctx.tasks` 登记的任务，在卸载这个扩展时被取消，见[卸载扩展时](#卸载扩展时)。

### `finish()` 的返回值

| 返回值 | 含义 | 该做什么 |
| --- | --- | --- |
| `true` | 任务是自己结束的 | 可以把结果送出去 |
| `false` | 任务之前被要求取消（注册表在关闭、扩展被卸载，或者有人调用了句柄的 `cancel()`），或者 `finish()` 已经被调用过 | 丢掉结果，不要再写会话 |

`finish()` 要放在不论成功失败都会经过的位置。示例先用 `try`、`catch` 把构建的各种结局都变成一个 `outcome`，再调用 `finish()`。忘记调用的话，这个任务永远算作在运行，注册表关闭时会一直等它。

## 结果怎么送回会话

用启动任务的那次调用收到的 `ctx.writer`，调用它的 `trySendMessage`。示例在工具里取出 `ctx.writer`，一路传给负责送结果的函数：

<!-- snippet: examples/extension/build-watch.ts#deliver -->
```ts
/** Send finished builds' results to a session; a record goes once its result is in that log. */
function deliver(finished: Build[], writer: SessionWriter): void {
	// `writer` is the one the tool call (or the handler) received: it only ever writes to its session.
	const delivery = writer.trySendMessage(resultMessage(finished));
	// "stale" or "switching": the host moved this registry on to another session (registry.handover).
	// Nothing was sent. The records stay, and session_start sends them when that session is back.
	if (delivery.status !== "queued") return;
	for (const build of finished) build.sending = true;
	delivery.recorded.then(
		() => {
			for (const build of finished) builds.delete(build.id);
		},
		() => {
			// Never written: the store failed, the host dropped it from the queue, or it switched
			// sessions first. The host's error sink got the reason; session_start sends it again.
			for (const build of finished) build.sending = false;
		},
	);
}
```

`trySendMessage(message, options?)` 的参数和 `sendMessage` 相同，但它不抛 `stale_extension`，而是立刻返回这次投递的结果：

| `status` | 含义 |
| --- | --- |
| `"queued"` | Agent 收下了这条消息。结果里另有一个 Promise `recorded`：消息写进会话日志后兑现，再也写不进去时被拒绝，见[结果送不回去的情况](#结果送不回去的情况) |
| `"switching"` | 宿主正在把注册表交接给另一个 Agent（`registry.handover`），这次没有收下 |
| `"stale"` | 这个写入端所属的 Agent 已经不是注册表当前的 Agent（交接已经完成，或者注册表已经关闭），这次没有收下 |

`recorded` 兑现时，消息已经在会话日志里，`ctx.messages` 和 `ctx.sessionManager.getEntries()` 也已经读得到它。没有 `await` 它也不会造成未处理的 Promise 拒绝。

收下的消息，模型在之后的请求里能看到：

- 任务结束时 Agent 空闲：消息随即写进会话，模型在用户下一次提问时看到它。想让模型马上回应，传 `{ triggerTurn: true }`，这需要宿主提供“继续运行”的动作；宿主没有提供时，消息照常写入，同时有一条 `TauError("no_host")` 交给宿主的错误接收器。
- 任务结束时 Agent 正在运行：消息先排队，在当前这一轮之后写入，模型接着再回复一次。

各种选项见[写会话](session-writes.md#消息什么时候进入会话)。

示例里构建在 Agent 空闲时结束，结果随后出现在会话末尾：

```text
== 5. The build ends while the agent is idle; its result enters the session ==
  the build of app ends: 0 errors
session-a now ends with: custom(build_result): Build #1 (app) succeeded: 0 errors
```

`ctx.writer` 上还有 `sendMessage`。它在写入端失效时抛 `stale_extension`，没有返回值；空闲时写入失败的话，错误要到宿主下一次 `agent.prompt()` 或 `agent.flush()` 时才抛给宿主，扩展自己收不到。送后台结果时用 `trySendMessage`。

## 结果送不回去的情况

`finish()` 返回 `true` 只说明任务没有被取消，不保证结果能送进会话。送不进去时，扩展会知道：

| 情况 | 扩展看到什么 |
| --- | --- |
| 会话已经换走 | 任务运行期间，用户开始了新会话或者切到了别的会话，宿主在同一个注册表上换了一个 Agent。任务手里的 `writer` 属于被换走的那个 Agent，`trySendMessage` 返回 `{ status: "stale" }`；正赶上交接进行中时返回 `{ status: "switching" }` |
| 写入失败 | 存储出错（例如磁盘写满）。`recorded` 以存储抛出的那个错误被拒绝，同一个错误交给宿主的错误接收器（事件名 `trySendMessage`）。宿主下一次 `prompt()`、`flush()` 不受影响 |
| 排队的消息没有被写入 | 消息是在一次运行当中发的，还在队列里。宿主清空队列（`agent.clearQueue()`）后没有把它写回会话，就开始了下一次提问：`recorded` 以 `TauError("cancelled")` 被拒绝。消息还在队列里时 Agent 被交接换走，`recorded` 以 `stale_extension` 被拒绝 |

内核不会替你把结果转送到别处：它不会写进新会话（那是另一个对话），旧会话当前也没有 Agent 在运行。结果怎么处理由扩展决定。稳妥的写法分三步：

1. **先把结果存到自己能找回的地方。** 示例存在 `builds` 里，带着启动它的会话的 id。
2. **用 `trySendMessage` 发送，按结果处理记录。** 不是 `"queued"`：记录留着。`recorded` 兑现：结果已经在会话里，删掉记录。`recorded` 被拒绝：记录留着。示例用 `sending` 标出“已经收下、还没写进去”的记录，免得补送时同一条结果发两次。
3. **`session_start` 时补送。** 宿主开始或者回到一个会话时触发 `session_start`，这时把属于这个会话、还没送到的结果再发一次：

<!-- snippet: examples/extension/build-watch.ts#redeliver -->
```ts
// session_start: the host started or resumed a session, and ctx is that session's. Results that
// could not be written to it before are sent now, so the model sees them in the next run.
api.on("session_start", async (_event, ctx) => {
	if (!ctx.writer || !ctx.sessionManager) return;
	// ready(): the session's id once it is loaded. getSessionId() may still be "" here.
	const { id } = await ctx.sessionManager.ready();
	const waiting = [...builds.values()].filter(
		(build) => build.result !== undefined && !build.sending && build.sessionId === id,
	);
	if (waiting.length > 0) deliver(waiting, ctx.writer);
});
```

`session_start` 可能在会话装入之前触发，这时 `getSessionId()` 还是空字符串。`ctx.sessionManager.ready()` 等会话装入后兑现为 `{ id }`，`id` 一定不为空，所以处理器用它取会话 id，见[生命周期](lifecycle.md#闭包里的状态跨会话)。

补送依赖两件事：宿主回到原来的会话时触发 `session_start`，并且那个会话的 id 没有变。宿主恢复一个会话时为它新建 Agent，但用的是同一份会话存储，会话 id 还是原来的。直接嵌入内核的宿主可能不触发 `session_start`，见[生命周期](lifecycle.md#会话开始与结束)；这样的宿主里补送要等宿主触发它。

示例的第 6、7 步演示了“会话已经换走”的情况：构建在 `session-a` 里启动，宿主切到 `session-b`，构建结束时 `trySendMessage` 返回 `"stale"`、结果留在扩展里；`session-b` 里没有出现这条结果；宿主回到 `session-a` 并触发 `session_start` 后，结果写进会话，用户下一次提问时模型看到了它。

```text
builds running in the whole registry: 1
  the build of docs ends: 0 errors, 2 warnings
build results in session-b: 0

== 7. Back in the first session, the result that could not be written is handed over ==
  [probe] session_start (resume) in session-a
user: Anything new?
  request 1: 18 messages, the last is custom(build_watch_status): [build-watch] 0 builds running
  model: Yes: build #2 (docs) succeeded with 2 warnings.
what the model received in that request:
    custom(build_result): Build #2 (docs) succeeded: 0 errors, 2 warnings
    user: Anything new?
    custom(build_watch_status): [build-watch] 0 builds running
```

运行中途结束的任务，结果排在队列里。运行被用户中断时，CLI 会清空队列：交互模式（REPL）丢掉用户排队的插话，常驻服务把它们还给客户端放回输入框，而扩展发来的消息两者都原样写进会话，模型在下一次运行时看到，`recorded` 随之兑现。自己写宿主时，清队列的做法见[运行控制](../embed/control.md#取消之后的队列)。

存在扩展闭包里的结果在进程退出后就没有了。结果必须跨重启保留时，把它存到你自己的持久化位置（文件、数据库），补送的逻辑不变。

## 不登记会怎样

不调用 `ctx.tasks.register`，直接启动后台工作，平时看不出区别。问题出在关闭和卸载时：

- `registry.close()` 和 `registry.unload()` 不知道这项工作存在，不会请它停下，也不会等它。关闭报告显示一切正常，而工作还在后台跑。
- 清理函数（`api.onDispose`）可能在工作还在使用资源时就运行了。
- 注册表关闭之后工作才结束的话，它调用 `writer.sendMessage` 会抛 `stale_extension`。没有捕获时，这是一个未处理的 Promise 拒绝，在 Node.js 里默认会让进程以错误退出。用 `trySendMessage` 的话得到 `{ status: "stale" }`。

登记了任务但不理会 `finish()` 的返回值、关闭后照样写入，结果相同：写入端已经失效。

## 宿主关闭时发生什么

宿主结束时调用 `registry.close()`：

<!-- snippet: examples/extension/main.ts#close -->
```ts
// Tell the extensions the session ends, then close the registry: every registered task is asked
// to cancel, close() waits until each one called finish(), then the onDispose cleanups run.
await registry.notifySessionShutdown("quit", agent.extensionContext());
const report = await registry.close();
print(`close() returned: state=${report.state} drain=${report.drain} dispose=${report.dispose}`);
print(`  still pending: ${report.pending.length}, errors: ${report.errors.length}`);
```

`close()` 的步骤：

1. 注册表立刻不再接受新任务。之前发出的 `api`、`ctx.writer`、`ctx.tasks` 全部失效，再调用抛 `stale_extension`（`trySendMessage` 返回 `{ status: "stale" }`）。
2. 对每个还没结束的任务调用它的 `cancel` 回调，最晚登记的先调用。
3. 等所有任务调用 `finish()`。
4. 运行各个扩展的清理函数（`api.onDispose`）。
5. 返回一份报告。

示例的第 8 步里，关闭时有一个构建在跑。它收到取消请求，过了一会儿才真正停下，`close()` 等到它停下之后才运行清理函数并返回：

```text
  [probe] session_shutdown (quit) in session-a
  the build of installer was asked to cancel
  the build of installer has stopped
  [probe] onDispose cleanup runs
close() returned: state=closed drain=completed dispose=completed
  still pending: 0, errors: 0
messages written after the cancel: 0
```

`close()` 默认一直等到所有任务结束。宿主可以给一个期限：`registry.close({ drainDeadline })`。内核自己没有定时器，所以期限不是毫秒数，而是一个由宿主在时间到时兑现的 Promise。例如最多等 5 秒：

```ts
const report = await registry.close({ drainDeadline: new Promise((resolve) => setTimeout(resolve, 5000)) });
```

到期时还有任务没结束的话，`close()` 不再等，也**不运行清理函数**（那些任务可能还在用资源），报告的 `state` 是 `"degraded"`，`pending` 列出没结束的任务的 `label`。CLI 关闭时给任务 5 秒，清理函数要在关闭开始后的 10 秒内完成。报告的全部字段见[生命周期](lifecycle.md#关闭注册表)。

所以 `cancel` 回调要真的能让工作尽快停下，工作停下后要调用 `finish()`。一个不响应取消的任务会让宿主的关闭变成超时。

## 卸载扩展时

宿主可以用 `registry.unload(name)` 卸载单个扩展。卸载时内核请这个扩展登记的任务停下，等它们都调用了 `finish()`，再运行它的清理函数。所以清理函数里不用再取消任务，示例的清理函数只清空记录：

<!-- snippet: examples/extension/build-watch.ts#state -->
```ts
// This function runs once per registry, so its variables outlive any one session: the host may
// hand the registry on to another session (registry.handover). Whatever belongs to a session
// is therefore stored with that session's id.
const builds = new Map<number, Build>();
let lastId = 0;

const running = (sessionId?: string): number =>
	[...builds.values()].filter(
		(build) => build.result === undefined && (sessionId === undefined || build.sessionId === sessionId),
	).length;

// Runs when this extension is unloaded or its registry closes. Either one first asks the builds that
// still run to cancel (the tasks registered through ctx.tasks) and waits until they stopped.
api.onDispose(() => builds.clear(), "builds");
```

“这个扩展登记的任务”指通过它的处理器或工具收到的 `ctx.tasks` 登记的任务，它的子扩展登记的也算。宿主自己用 `agent.extensionContext()` 拿到的 `ctx`（例如宿主执行斜杠命令时传给命令的那个）不属于任何扩展，经它登记的任务只在关闭注册表时被取消。

等待也可以有期限：`registry.unload(name, { drainDeadline })`，期限的写法和 `close()` 的相同。到期时还有任务没结束的话，`unload` 不再等，也不运行这个扩展的清理函数，并把一条 `TauError("timeout")` 交给宿主的错误接收器（事件名 `extension_unload`），消息里列出没结束的任务。`unload` 本身照常返回。

## 容易踩的坑

- **用工具的 `signal` 控制后台工作。** 工具的第二个参数是这一次运行的取消信号，运行结束后它不再有意义。后台工作用自己的 `AbortController`，由 `cancel` 回调触发。
- **先开工后登记。** 注册表关闭后 `register` 会抛错，这时工作已经开始却没人管。先登记，登记成功再开工。
- **`trySendMessage` 返回 `"queued"` 就删记录。** 收下不等于写进去：写入可能失败，排队的消息可能被丢掉，Agent 可能被换走。等 `recorded` 兑现再删，见[结果送不回去的情况](#结果送不回去的情况)。
- **用初始化时留下的 `api.sendMessage` 送结果。** 宿主换过会话之后它抛 `stale_extension`，见[写会话](session-writes.md#为什么要用这一次调用的写入口)。
- **在 `session_start` 里用 `getSessionId()` 找结果。** 会话可能还没装入，读到的是空字符串。用 `await ctx.sessionManager.ready()`。
- **`cancel` 回调里等待工作结束。** 回调返回的 Promise 不会被等待。只发出停止请求，结束由 `finish()` 报告。

## 相关

- [写会话：`ctx.writer`](session-writes.md)
- [生命周期](lifecycle.md)
- [注册工具和命令](tools-and-commands.md)
- [处理器抛错时会怎样](handler-errors.md)
- [测试扩展](testing.md)
