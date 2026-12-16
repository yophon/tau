# 后台任务

有些工作不该让模型等着：一次构建、一次长时间的下载、一个定时检查。工具可以立刻返回“已开始”，让工作在后台继续，结束后再把结果写进会话。这样的工作要用 `ctx.tasks.register` 登记成后台任务，宿主关闭时才能取消它并等它停下。这一页讲登记到结束的完整过程、结果怎么送回会话、送不回去时怎么办。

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
		const build: Build = { id, target, sessionId: sessionOf(ctx), task, receipt: crypto.randomUUID() };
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
	deliver(build, outcome, writer);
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

/** A build this extension knows about: running, or finished and not yet seen in its session's log. */
interface Build {
	readonly id: number;
	readonly target: string;
	/** The session that started it. One registry serves several sessions, one after another. */
	readonly sessionId: string;
	/** What ctx.tasks.register() returned for it. */
	readonly task: ExtensionTaskHandle;
	/** Goes into the result message's `details`: how the message is recognized in the log later. */
	readonly receipt: string;
	/** Set once the build ended on its own. The record stays until the result is in the log. */
	result?: string;
}
```

`runBuild(target, signal)` 是真正干活的函数：它返回一个 Promise，构建结束时兑现为 `BuildOutcome`，`signal` 触发后被拒绝。`builds` 是这个扩展记录构建的 `Map<number, Build>`，`lastId` 是编号用的计数器，两者的定义见[卸载扩展时](#卸载扩展时)的片段。`deliver` 在[结果怎么送回会话](#结果怎么送回会话)里。完整的文件是 [`examples/extension/build-watch.ts`](../../../examples/extension/build-watch.ts)，运行 `node examples/extension/main.ts` 可以看到整个过程。

## 任务的生命周期

1. **登记。** 在开始工作之前调用 `ctx.tasks.register(label, cancel)`。`label` 是任务的名字，关闭超时的时候用它指出哪个任务还没停。`cancel` 是“请停下”的回调。
2. **工作。** 启动后台工作，不要 `await` 它，让工具或处理器先返回。
3. **取消（可能发生）。** 宿主关闭注册表时，内核调用每个未结束任务的 `cancel` 回调，然后等待。任务自己也可以调用句柄上的 `cancel()`。取消只是请求：任务在调用 `finish()` 之前一直算作还在运行。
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
| 注册表正在关闭或已经关闭 | `register` 抛 `TauError("stale_extension")`，消息以 `This extension api/ctx is stale: its registry was disposed` 开头。这时不要启动工作。在工具里不捕获它即可，这次工具调用会以错误结果结束 |
| 从哪里拿 `ctx.tasks` | 处理器的 `ctx` 和工具的 `ctx` 上都有。和 `ctx.writer` 一样，要用这一次调用收到的那个 |

任务登记在注册表上，不属于某一个会话，也不属于某一个扩展。宿主换会话不会取消它；卸载单个扩展也不会取消它，见[卸载扩展时](#卸载扩展时)。

### `finish()` 的返回值

| 返回值 | 含义 | 该做什么 |
| --- | --- | --- |
| `true` | 任务是自己结束的 | 可以把结果送出去 |
| `false` | 任务之前被要求取消（注册表在关闭，或者有人调用了句柄的 `cancel()`），或者 `finish()` 已经被调用过 | 丢掉结果，不要再写会话 |

`finish()` 要放在不论成功失败都会经过的位置。示例先用 `try`、`catch` 把构建的各种结局都变成一个 `outcome`，再调用 `finish()`。忘记调用的话，这个任务永远算作在运行，注册表关闭时会一直等它。

## 结果怎么送回会话

用启动任务的那次调用收到的 `ctx.writer`。示例在工具里取出 `ctx.writer`，一路传给负责送结果的函数：

<!-- snippet: examples/extension/build-watch.ts#deliver -->
```ts
function deliver(build: Build, outcome: BuildOutcome, writer: SessionWriter): void {
	// Keep the result first, where this extension can find it again...
	build.result = `Build #${build.id} (${build.target}) ${outcome.ok ? "succeeded" : "failed"}: ${outcome.summary}`;
	try {
		// ...then send it to the session that started the build. `writer` is the one the tool call
		// received, so it can only ever write to that session.
		writer.sendMessage(resultMessage([build]));
	} catch {
		// Expected cause: TauError("stale_extension"). The host moved the registry on to another
		// session (registry.handover) while the build ran.
	}
	// The record is not deleted here, even when sendMessage returned. Returning only means the
	// message was accepted: it is written in the background, or waits in a queue while a run is in
	// flight, and the write can still fail or the queue be cleared. The before_agent_start
	// handler below deletes the record once the message is in the session's log.
}
```

`sendMessage` 发出的消息，模型在之后的请求里能看到：

- 任务结束时 Agent 空闲：消息随即写进会话，模型在用户下一次提问时看到它。想让模型马上回应，传 `{ triggerTurn: true }`，这需要宿主支持。
- 任务结束时 Agent 正在运行：消息先排队，在当前这一轮之后写入，模型接着再回复一次。

各种选项见[写会话](session-writes.md#消息什么时候进入会话)。

`deliver` 在 `sendMessage` 返回之后**没有删掉记录**。`sendMessage` 只是把写入排进队列，正常返回不代表消息已经在会话里：空闲时的写入在后台完成，存储出错时调用方收不到错误；运行中排队的消息可能因为运行被取消、宿主清空队列而始终没有写入。记录要留到确认消息进了会话日志为止，确认的做法在下一节。

示例里构建在 Agent 空闲时结束，结果随后出现在会话末尾：

```text
== 5. The build ends while the agent is idle; its result enters the session ==
  the build of app ends: 0 errors
session-a now ends with: custom(build_result): Build #1 (app) succeeded: 0 errors
```

## 结果送不回去的情况

`finish()` 返回 `true` 只说明任务没有被取消，**不保证结果能送进会话**。有三种情况会让结果送不进去：

| 情况 | 表现 |
| --- | --- |
| 会话已经换走 | 任务运行期间，用户开始了新会话或者切到了别的会话。宿主在同一个注册表上换了一个 Agent（`registry.handover`），任务手里的 `writer` 属于被换走的那个 Agent，调用它抛 `TauError("stale_extension")` |
| 写入在后台失败 | `sendMessage` 正常返回，之后存储出错。错误在宿主下一次 `agent.prompt()` 或 `agent.flush()` 时抛给宿主，扩展收不到 |
| 排队的消息没有被写入 | 消息是在一次运行当中发的，运行随后被取消，宿主清空了等待队列。没有任何报错 |

内核不会替你把结果转送到别处：它不会写进新会话（那是另一个对话），旧会话当前也没有 Agent 在运行。结果怎么处理由扩展决定。稳妥的写法分三步：

1. **先把结果存到自己能找回的地方。** 示例存在 `builds` 里，带着启动它的会话的 id，还有一个随机生成的 `receipt`（回执号）。
2. **再尝试发送，并捕获失败。** 后台代码里的异常没有人替你接住，不捕获的话它会成为一个未处理的 Promise 拒绝。发送时把回执号放进消息的 `details`：`details` 随消息存进会话日志，不发给模型。
3. **在日志里见到这条消息之后才删记录，见不到就补送。** 示例订阅 `before_agent_start`。它在每次提问开始时运行，这时当前会话之前的写入都已经完成，所以日志里有没有这条消息是确定的：

<!-- snippet: examples/extension/build-watch.ts#redeliver -->
```ts
/** The receipts of the build results that are in this session's log. */
function receiptsInLog(ctx: ExtensionContext): Set<unknown> {
	const receipts = new Set<unknown>();
	for (const entry of ctx.sessionManager?.getEntries() ?? []) {
		if (entry.type !== "custom_message" || entry.customType !== "build_result") continue;
		const listed = (entry.details as { receipts?: unknown } | undefined)?.receipts;
		if (Array.isArray(listed)) for (const receipt of listed) receipts.add(receipt);
	}
	return receipts;
}

// before_agent_start runs at the start of every prompt(), with the ctx of the session that is
// current now, after every earlier write to that session's log has finished.
api.on("before_agent_start", (_event, ctx) => {
	const sessionId = sessionOf(ctx);
	const finished = [...builds.values()].filter(
		(build) => build.result !== undefined && build.sessionId === sessionId,
	);
	if (finished.length === 0) return undefined;
	const logged = receiptsInLog(ctx);
	const missing: Build[] = [];
	for (const build of finished) {
		// In the log: delivered for good, the record can go.
		if (logged.has(build.receipt)) builds.delete(build.id);
		else missing.push(build);
	}
	// A message sent while a run was in flight may still wait in the queue (the run was aborted
	// before it got there). This run takes it from the queue, so do not send it twice.
	if (missing.length === 0 || ctx.hasPendingMessages?.()) return undefined;
	// Not in the log: the session was not current when the build ended, or the write was lost.
	// The returned message enters the conversation before the model's first request of this run.
	// The records stay until a later prompt finds the message in the log.
	return { message: resultMessage(missing) };
});
```

这个处理器对当前会话里每个已经结束的构建做判断：

- 回执号在日志里：结果已经送达，删掉记录。
- 回执号不在日志里，而等待队列里还有消息（`ctx.hasPendingMessages()`）：之前发的消息可能还在队列里，这次运行会处理它，所以这一次先不补送，留到下一次提问再判断。否则同一条结果可能进入会话两次。
- 回执号不在日志里，队列也是空的：结果没有送到，通过返回值补送。`before_agent_start` 处理器返回的 `message` 由内核写进会话，位置在这次用户消息之前。记录这时仍然不删，等后面某次提问在日志里见到它。

补送依赖两件事：宿主回到原来的会话，并且那个会话的 id 没有变。宿主恢复一个会话时为它新建 Agent，但用的是同一份会话存储，`ctx.sessionManager.getSessionId()` 返回的还是原来的 id，见[生命周期](lifecycle.md#闭包里的状态跨会话)。

示例的第 6、7 步演示了“会话已经换走”的情况：构建在 `session-a` 里启动，宿主切到 `session-b`，构建结束时发送失败、结果留在扩展里；`session-b` 里没有出现这条结果；宿主回到 `session-a` 后，用户的下一次提问带上了它。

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

存在扩展闭包里的结果在进程退出后就没有了。结果必须跨重启保留时，把它存到你自己的持久化位置（文件、数据库），补送的逻辑不变。

## 不登记会怎样

不调用 `ctx.tasks.register`，直接启动后台工作，平时看不出区别。问题出在关闭时：

- `registry.close()` 不知道这项工作存在，不会请它停下，也不会等它。关闭报告显示一切正常，而工作还在后台跑。
- 清理函数（`api.onDispose`）可能在工作还在使用资源时就运行了。
- 注册表关闭之后工作才结束的话，它调用 `writer.sendMessage` 会抛 `stale_extension`。没有捕获时，这是一个未处理的 Promise 拒绝，在 Node.js 里默认会让进程以错误退出。

登记了任务但不理会 `finish()` 的返回值、关闭后照样写入，结果相同：写入抛 `stale_extension`。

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

1. 注册表立刻不再接受新任务。之前发出的 `api`、`ctx.writer`、`ctx.tasks` 全部失效，再调用抛 `stale_extension`。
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

宿主可以用 `registry.unload(name)` 卸载单个扩展。这不会取消这个扩展登记的任务，因为任务登记在注册表上。扩展要在自己的清理函数里请它们停下：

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

// Runs when this extension is unloaded or its registry closes. Unloading one extension does not
// cancel the tasks it registered, so the builds that still run are asked to stop here.
api.onDispose(() => {
	for (const build of builds.values()) build.task.cancel();
	builds.clear();
}, "builds");
```

注册表关闭时这个清理函数也会运行，但那时任务都已经结束，`cancel()` 对已结束的任务没有效果。

## 容易踩的坑

- **用工具的 `signal` 控制后台工作。** 工具的第二个参数是这一次运行的取消信号，运行结束后它不再有意义。后台工作用自己的 `AbortController`，由 `cancel` 回调触发。
- **先开工后登记。** 注册表关闭后 `register` 会抛错，这时工作已经开始却没人管。先登记，登记成功再开工。
- **`finish()` 返回 `true`、`sendMessage` 没有抛错，就认为结果已经送达。** 会话可能已经换走，写入可能在后台失败，排队的消息可能被清掉，见[结果送不回去的情况](#结果送不回去的情况)。
- **用初始化时留下的 `api.sendMessage` 送结果。** 宿主换过会话之后它抛 `stale_extension`，见[写会话](session-writes.md#为什么要用这一次调用的写入口)。
- **`cancel` 回调里等待工作结束。** 回调返回的 Promise 不会被等待。只发出停止请求，结束由 `finish()` 报告。

## 相关

- [写会话：`ctx.writer`](session-writes.md)
- [生命周期](lifecycle.md)
- [注册工具和命令](tools-and-commands.md)
- [处理器抛错时会怎样](handler-errors.md)
- [测试扩展](testing.md)
