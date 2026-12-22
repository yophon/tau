# 生命周期

一个扩展从加载到被释放，要经过初始化、会话开始、宿主换会话、会话结束、关闭这几个阶段。这一页讲每个阶段扩展能做什么、会收到什么、要负责什么，以及初始化函数里的变量为什么会跨会话。写扩展时遇到“这段代码该放在哪里”“这个变量什么时候清”的问题，看这一页。

示例里有一个只负责打印的扩展，它在每个阶段输出一行：

<!-- snippet: examples/extension/main.ts#lifecycle-probe -->
```ts
/** Prints when each stage of an extension's life happens. */
const lifecycleProbe: Extension = (api) => {
	print("  [probe] setup runs: once per registry, before any agent exists");
	api.on("session_start", (event, ctx) => {
		print(`  [probe] session_start (${event.reason}) in ${ctx.sessionManager?.getSessionId()}`);
	});
	api.on("session_shutdown", (event, ctx) => {
		print(`  [probe] session_shutdown (${event.reason}) in ${ctx.sessionManager?.getSessionId()}`);
	});
	api.onDispose(() => print("  [probe] onDispose cleanup runs"), "probe");
};
```

运行 `node examples/extension/main.ts`，把它打印的行挑出来（中间省略了别的输出）：

```text
  [probe] setup runs: once per registry, before any agent exists
  [probe] session_start (startup) in session-a
  [probe] session_start (startup) in session-b
  [probe] session_start (resume) in session-a
  [probe] session_shutdown (quit) in session-a
  [probe] onDispose cleanup runs
```

初始化只运行了一次，之后宿主换了两次会话，最后关闭。

## 各个阶段一览

| 阶段 | 谁触发 | 扩展看到什么 |
| --- | --- | --- |
| 初始化 | 宿主调用 `ExtensionRegistry.load`，或者之后用 `registry.add` 追加扩展 | 初始化函数被调用一次，拿到 `api` |
| Agent 创建 | 宿主 `new Agent({ extensions: registry })` | 没有事件 |
| 会话开始 | 宿主调用 `registry.notifySessionStart` | `session_start` 事件 |
| 运行 | 宿主调用 `agent.prompt()` | 各个运行事件，见[事件一览](events.md) |
| 换会话 | 宿主调用 `registry.handover` | 内核不触发事件；宿主通常随后再发一次 `session_start` |
| 会话结束 | 宿主调用 `registry.notifySessionShutdown` | `session_shutdown` 事件 |
| 关闭 | 宿主调用 `registry.close()` | 后台任务被要求取消，然后清理函数运行 |
| 卸载单个扩展 | 宿主调用 `registry.unload(name)` | 这个扩展登记的后台任务被要求取消，然后它的清理函数运行 |

## 初始化函数里能做和不能做的事

初始化函数的任务是登记。它运行期间这个扩展还没有生效：登记的东西要等它返回之后才一起发布，在那之前扩展不能对 Agent 做任何事。通常这时连 Agent 也还没有创建；宿主用 `registry.add` 往一个已经有 Agent 的注册表追加扩展时，Agent 虽然存在，限制也一样。

能做的：

| 调用 | 说明 |
| --- | --- |
| `api.on`、`api.registerTool`、`api.replaceTools` | 登记处理器和工具。初始化之后也能调用 |
| `api.provide`、`api.defineEvent`、`api.plugin` | 提供[服务](services.md)、定义[自定义事件](events.md#自定义事件)、装子扩展。**只能**在初始化期间调用 |
| `api.onDispose` | 登记清理函数。初始化之后也能调用 |
| `api.service`、`api.events` | 取别的扩展的服务、用消息总线。初始化期间取服务可能得到 `undefined`，见[扩展间服务](services.md#使用) |
| `await` 异步操作 | 初始化函数可以是异步的，注册表会等它完成。扩展是逐个初始化的，一个慢的初始化会推迟后面所有扩展 |

不能做的：

- **调用作用于 Agent 的方法。** `api.sendMessage`、`api.sendUserMessage`、`api.appendEntry`、`api.setSessionName`、`api.setLabel`、`api.setModel`、`api.setThinkingLevel`、`api.setActiveTools`，以及读取用的 `api.getSessionName`、`api.getThinkingLevel`、`api.getActiveTools`、`api.getAllTools`。初始化期间调用它们抛 `TauError("invalid_extension")`：`api.sendMessage() is not available while "<扩展名>" is being set up; call it from a handler`。要在会话开始时做的事放进 `session_start` 或别的处理器。
- **依赖别的扩展已经加载。** 除非在加载条目里声明了 `requires`。

初始化期间登记的东西先暂存，初始化函数返回之后一起生效。初始化函数抛错时，它登记的东西全部不生效，已经登记的清理函数会运行，错误记在 `registry.loadErrors`（或者在 `strict` 加载时抛出），见[扩展加载失败怎么发现](handler-errors.md#扩展加载失败怎么发现)。

`api.plugin(child, { optional? })` 在一个扩展里装一个子扩展：子扩展有自己的初始化函数，它登记的东西和父扩展一起生效、一起卸载，清理时先于父扩展。它返回一个 Promise，子扩展装好后兑现。

- 不带选项时，子扩展失败会让这个 Promise 被拒绝，父扩展也加载失败，即使父扩展捕获了这个拒绝。
- 标了 `optional: true` 时，子扩展失败只被记录（记在 `registry.loadErrors`，名字是 `父扩展名/子扩展名`），Promise 兑现为 `undefined`，父扩展继续初始化。

## 会话开始与结束

`session_start` 和 `session_shutdown` **不是内核自己触发的**。内核不知道宿主什么时候认为一个会话“开始了”，所以由宿主调用注册表的两个方法来触发：

| 事件 | 宿主的调用 | `event.reason` |
| --- | --- | --- |
| `session_start` | `registry.notifySessionStart(reason, agent.extensionContext())` | `"startup"`（新会话）、`"resume"`（恢复已有会话）、`"reload"`（扩展被重新加载） |
| `session_shutdown` | `registry.notifySessionShutdown("quit", agent.extensionContext())` | `"quit"` |

CLI 在这些时刻触发它们：

| 时刻 | CLI 触发什么 |
| --- | --- |
| 启动 | `session_start`，新会话是 `"startup"`，续接已有会话是 `"resume"` |
| 用户开始新会话、恢复或分叉会话 | 换会话之后触发 `session_start`，`"startup"` 或 `"resume"`。**旧会话不会收到 `session_shutdown`** |
| 重新加载扩展 | CLI 先把扩展重新加载成一批新的（新的初始化函数这时就运行了，旧的那批还在工作）；加载成功后，旧的那批收到 `session_shutdown`，然后新的那批收到 `session_start`，原因是 `"reload"`。新的一批加载失败时，旧的那批继续工作，不会收到 `session_shutdown` |
| 退出 | `session_shutdown`，然后关闭注册表 |

直接嵌入内核时，宿主不调用这两个方法，扩展就收不到这两个事件。[标准组合](../embed/standard-assembly.md)（`@yophon/tau-assembly`）也不会替宿主触发。自己写宿主并且要加载依赖这两个事件的扩展时，这样触发：

<!-- snippet: examples/extension/main.ts#session-start -->
```ts
// The kernel does not fire session_start: the host does, once the agent of a session exists.
// flush() first, so that the session's id is loaded when the handlers read it.
await agent.flush();
await registry.notifySessionStart("startup", agent.extensionContext());
```

所以，**扩展不能假定一定会收到 `session_start`**。必须做的准备工作放在初始化函数里，或者在第一次用到时再做。`session_start` 适合做“会话可用时顺便做”的事，例如从会话日志里读回上次保存的状态。

这两个事件是通知：处理器抛错只被报告，不影响宿主。

## 清理：`api.onDispose`

扩展持有需要释放的东西（连接、子进程、定时器、文件句柄）时，用 `api.onDispose(cleanup, label?)` 登记清理函数。

| 内容 | 说明 |
| --- | --- |
| 什么时候运行 | 扩展被卸载、注册表关闭，或者这个扩展的初始化失败时 |
| 顺序 | 同一个扩展里后登记的先运行；子扩展的先于父扩展的；后加载的扩展先于先加载的。每个清理函数最多运行一次 |
| 可以是异步的 | 返回 Promise 时，注册表等它完成再运行下一个 |
| `label` | 清理失败时出现在报告里，说明是哪个资源 |
| 清理函数抛错 | 被报告（事件名 `extension_dispose`），不重试，其余清理函数照常运行。关闭报告的 `dispose` 变成 `"failed"` |
| 返回值 | 一个函数，调用它可以撤销这次登记（资源已经提前释放时用） |
| 初始化之后登记 | 可以，例如连接是后来才建立的 |
| 扩展已经被卸载之后登记 | 清理函数立刻运行，调用抛 `TauError("stale_extension")` |

示例里 `build-watch` 的清理函数清空构建记录。还在运行的构建不用它来取消：卸载这个扩展或关闭注册表时，内核先请它们停下并等它们结束，清理函数随后才运行：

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

## 关闭注册表

宿主结束时调用 `registry.close()`。Agent 本身没有关闭方法，要关闭的是注册表。示例的写法：

<!-- snippet: examples/extension/main.ts#close -->
```ts
// Tell the extensions the session ends, then close the registry: every registered task is asked
// to cancel, close() waits until each one called finish(), then the onDispose cleanups run.
await registry.notifySessionShutdown("quit", agent.extensionContext());
const report = await registry.close();
print(`close() returned: state=${report.state} drain=${report.drain} dispose=${report.dispose}`);
print(`  still pending: ${report.pending.length}, errors: ${report.errors.length}`);
```

`close()` 的过程：

1. 注册表立刻失效：不再接受新的后台任务；之前发出的 `api`，以及 `ctx` 上会改变状态的成员（`ctx.writer`、`ctx.tasks`、`ctx.abort` 等），再调用都抛 `stale_extension`。`ctx` 上只读的成员（`ctx.messages`、`ctx.sessionManager`、`ctx.isIdle()` 等）仍然读得到。
2. 请每个还没结束的[后台任务](background-tasks.md)取消，最晚登记的先请。
3. 等这些任务全部结束。宿主给了 `drainDeadline` 的话，最多等到它兑现。
4. 任务全部结束后，运行清理函数。宿主给了 `disposeDeadline` 的话，最多等到它兑现。
5. 返回报告。任务取消失败、等待超时、清理失败都不会让 `close()` 抛错，这些问题全在报告里。唯一会抛错的情况是参数写错：期限不是 Promise 时，`close()` 抛 `TauError("invalid_options")`，什么都没有关闭，注册表可以继续用。

`registry.close(options?)` 的选项是两个期限，都是由宿主在时间到时兑现的 Promise（内核自己没有定时器）：`drainDeadline` 限制等待任务的时间，`disposeDeadline` 限制清理的时间。不给就一直等。

报告的字段：

| 字段 | 取值 | 含义 |
| --- | --- | --- |
| `state` | `"closed"`、`"degraded"` | `"closed"` 表示没有任何问题：任务都结束了，清理也完成了。只要 `errors` 不为空就是 `"degraded"` |
| `drain` | `"completed"`、`"timeout"` | 任务是否都在期限内结束 |
| `pending` | 字符串数组 | 期限到时还没结束的任务的标签，按登记顺序 |
| `dispose` | `"completed"`、`"failed"`、`"timeout"`、`"skipped"` | 清理的结果。`"skipped"` 表示等任务超时了，所以没有运行清理函数（那些任务可能还在用资源）。`"timeout"` 表示清理到期限时还没完成，它会继续运行 |
| `errors` | `Error` 数组 | 取消回调抛出的错误、两种超时（`TauError("timeout")`）、清理失败 |

重复调用 `close()` 返回第一次的报告。`registry.dispose()` 做同样的事但不返回报告。

示例里关闭时有一个构建在运行，顺序是：`session_shutdown`，任务被要求取消，任务停下，清理函数运行，`close()` 返回：

```text
  [probe] session_shutdown (quit) in session-a
  the build of installer was asked to cancel
  the build of installer has stopped
  [probe] onDispose cleanup runs
close() returned: state=closed drain=completed dispose=completed
  still pending: 0, errors: 0
```

## 卸载单个扩展

<!-- snippet: examples/extension/main.ts#unload -->
```ts
// Unload one extension: its tools, handlers and services leave at once, the tasks it registered
// are asked to cancel and awaited, then its onDispose cleanups run. The others stay loaded.
await registry.unload("build-watch");
print(`tools after the unload: ${[...registry.tools.keys()].join(", ")}`);
```

`registry.unload(name)` 卸载名为 `name` 的扩展。名字在一个注册表里是唯一的：和已加载的扩展同名的那个加载失败，卸载之后这个名字可以再用。卸载时：

- 它的工具、处理器、服务、自定义事件立刻消失，从下一次模型请求起模型看不到它的工具。正在派发的事件轮到它的处理器时会跳过。
- 它的处理器和工具登记的[后台任务](background-tasks.md#卸载扩展时)被要求取消，内核等它们都结束。可以给一个期限：`registry.unload(name, { drainDeadline })`，写法同 `close()`；到期还没结束的话，清理函数推迟到注册表关闭时运行，一条 `TauError("timeout")` 交给错误接收器。取消回调抛错或返回的 Promise 被拒绝时，也交给错误接收器。
- 它的清理函数运行，子扩展的先运行。
- 它的 `api` 失效，再调用抛 `stale_extension`。它还没结束的工具和处理器用 `ctx.tasks.register` 登记任务时也一样。
- 其余扩展和它们的任务不受影响。

`unload` 在这些情况下抛错：没有这个名字的扩展（`TauError("invalid_options")`）；有别的扩展用 `requires` 声明了依赖它；注册表正在加载或卸载别的扩展（`TauError("busy")`）；注册表已经关闭。

## 宿主换会话

一个注册表同一时间只服务一个 Agent。用户开始新会话、恢复或分叉旧会话时，宿主用 `registry.handover` 在同一个注册表上换一个 Agent：

<!-- snippet: examples/extension/main.ts#handover -->
```ts
// One registry serves one agent at a time. handover() waits for the old agent's pending writes,
// then calls the function, which must build the new agent on the same registry without awaiting.
const optionsB = await agentOn(sessionB, ["Hello. Nothing is building in this session."]);
agent = await registry.handover(() => new Agent(optionsB));
await agent.flush();
await registry.notifySessionStart("startup", agent.extensionContext());
```

`handover` 的参数必须是同步函数：在函数里直接 `new Agent(...)` 并返回它。注册表只在调用这个函数的那一刻接受新的 Agent，所以要 `await` 的准备工作（打开记录器、读取已有消息）要在调用 `handover` 之前做完，片段里的 `optionsB` 就是这样准备的。传入 `async` 函数时，它返回的是 Promise 而不是 Agent，`handover` 抛 `TauError("invalid_options")`：`The handover callback must build the agent synchronously: …`，注册表仍然属于旧 Agent。

**换完之后先 `await agent.flush()`，再读会话 id。** 新 Agent 在后台从会话存储装入内容，`handover` 返回时还没有装完，这时宿主的 `agent.sessionManager().getSessionId()` 和扩展从 `ctx.sessionManager.getSessionId()` 读到的都是空字符串。片段里的 `flush()` 就是为此，它要放在 `notifySessionStart` 之前。扩展自己不必依赖宿主这样做：`await ctx.sessionManager.ready()` 在会话装入后兑现为 `{ id }`，`id` 不会是空字符串。

片段里的 `agentOn` 是示例的帮助函数，它为一个会话准备好 Agent 的选项。新会话和回到旧会话用的是同一段代码：

<!-- snippet: examples/extension/main.ts#agent-on -->
```ts
/**
 * Options of an agent on `session`, a new one or one the host returns to, over this registry.
 * Resuming is the same three steps as starting: open a recorder on the session's store, read the
 * messages it holds, and give both to the agent. The session keeps its id.
 */
const agentOn = async (session: InMemorySessionStore, script: readonly ScriptedReply[]): Promise<AgentOptions> => {
	const { transport, model } = modelChannel(script);
	return {
		platform,
		model: { id: model },
		transport,
		extensions: registry,
		session: await SessionRecorder.open(session),
		initialMessages: (await restoreSession(session)).messages,
	};
};
```

`session` 是这个会话的存储上的记录器，`initialMessages` 是存储里已有的消息；新会话的存储是空的，所以两者分别是一个全新的记录器和一个空数组。回到旧会话时传的是同一份存储，所以会话 id 不变，之前的对话也都在。

`InMemorySessionStore` 是内核自带的内存会话存储，从 `@yophon/tau-kernel` 导入。示例这样创建它：

<!-- snippet: examples/extension/main.ts#create-session -->
```ts
/** A session the host can come back to. The fixed id and timestamp keep the output the same on every run. */
const createSession = (id: string): InMemorySessionStore =>
	// Both arguments are required: the session's metadata, and the platform's random source for entry ids.
	new InMemorySessionStore({ id, cwd: "/", timestamp: "2026-01-01T00:00:00.000Z" }, platform.randomBytes);
```

第一个参数里的 `id`、`cwd`、`timestamp` 都必填，`id` 就是之后 `getSessionId()` 返回的值。示例用固定的 id，让每次运行的输出相同；实际可以用内核导出的 `uuidv7(platform.randomBytes)` 生成。不做类型检查时漏掉参数，构造时不报错，要到 Agent 第一次装入会话（`agent.flush()` 或第一次 `prompt()`）时才抛 `TypeError: Cannot read properties of undefined (reading 'name')`。存到磁盘的会话存储见[会话存盘、续接、分支](../embed/sessions.md)。

不传 `session` 的 Agent 也有自己的会话：内核为它建一份私有的内存会话，id 是新生成的 UUID，每个 Agent 各不相同。这份会话只属于这个 Agent，换走之后无法再回到它；要能回到旧会话，就像上面那样由宿主持有存储。这种 Agent 的 `getSessionId()` 要等第一次写入会话之后才读得到 id：第一次提问写入用户消息之前，它是空字符串，`await agent.flush()` 也不会改变这一点；传了 `initialMessages` 的话，它们写入之后（`await agent.flush()` 之后）就能读到。`sessionManager.ready()` 不用等写入，立刻兑现为这份会话的 id，和之后 `getSessionId()` 读到的相同。

`handover` 要求旧 Agent 空闲，正在运行时抛 `TauError("busy")`。

换会话时，对扩展来说：

| 方面 | 发生了什么 |
| --- | --- |
| 初始化函数 | **不会重新运行。** 扩展还是同一个实例 |
| 闭包里的变量 | 原样保留，见下一节 |
| 登记的工具、处理器、服务 | 原样保留 |
| 内核事件 | 不触发任何事件。宿主随后可能发 `session_start`（CLI 会发） |
| 旧 Agent 的 `ctx` | `ctx.writer`、`ctx.tasks.register`、`ctx.abort` 这些会改变状态的成员失效，调用抛 `stale_extension`；`ctx.writer.trySendMessage` 不抛，返回 `{ status: "stale" }`（交接进行中时是 `"switching"`）。只读的成员（`ctx.messages`、`ctx.sessionManager`、`ctx.isIdle()`）还能用，读到的是旧 Agent 的状态 |
| 旧 Agent 还没写入的扩展消息 | 通过 `trySendMessage` 收下、还排在旧 Agent 队列里的消息不会再写入，它们的 `recorded` 以 `stale_extension` 被拒绝 |
| 初始化时留下的 `api` 上作用于 Agent 的方法 | 失效，调用抛 `stale_extension`。`api.on`、`api.registerTool`、`api.service` 照常可用 |
| 后台任务 | 继续运行。它结束时用旧的写入端写回旧会话会失败，见[后台任务](background-tasks.md#结果送不回去的情况) |
| 之后的处理器和工具调用 | 收到新 Agent 的 `ctx` |

## 闭包里的状态跨会话

初始化函数在每个注册表里只运行一次，所以它里面声明的变量和注册表活得一样长：宿主换了会话，变量还是原来的值。一个计数器、一个缓存、一份“当前任务”列表，如果不区分会话，就会把上一个会话的内容带进下一个会话。

按会话隔离的做法是把会话的 id 和状态存在一起。`ctx.sessionManager?.getSessionId()` 给出当前会话的 id。示例的每条构建记录都带着 `sessionId`，统计时按它过滤，所以切到 `session-b` 之后，状态行显示的是 0，而整个注册表里还有 1 个构建在跑：

```text
user: Hello.
  request 1: 2 messages, the last is custom(build_watch_status): [build-watch] 0 builds running
  model: Hello. Nothing is building in this session.
builds running in the whole registry: 1
```

用会话 id 时要知道三件事：

- **会话装入之前，`getSessionId()` 返回空字符串。** Agent 是在第一次读写会话日志时才取到 id 的。在工具的执行函数里，以及 `context`、`turn_start`、`turn_end` 这些运行中的事件里，id 已经可用。在 `session_start` 里，以及一个全新 Agent 第一次提问的 `input`、`before_agent_start` 里，它可能还是空的。要一个可靠的 id，用 `await ctx.sessionManager.ready()`：它在会话装入后兑现为 `{ id }`，`id` 不会是空字符串；会话装不进来时（存储读取失败）它被拒绝。`getSessionId()` 适合在运行中同步地读。
- **同一个会话被恢复时 id 不变。** 用户回到之前的会话，宿主为它新建一个 Agent，`getSessionId()` 返回的还是原来的 id。所以按 id 存的状态在会话回来时还能对上。
- **只需要区分“当前这个 Agent”时，可以用 `ctx.sessionManager` 或 `ctx.writer` 对象本身当键。** 同一个 Agent 每次给出的是同一个对象，所以可以拿它当 `WeakMap` 的键（`WeakMap` 是以对象为键的表，键对象不再被使用时，对应的值自动释放，不用自己清理）。这种状态的寿命和 Agent 一样：会话恢复后是新的 Agent，对象是新的，状态也从头开始。要让状态在会话恢复后接着用，就按会话 id 存。

需要在进程重启后仍然保留的状态，不要只放在闭包里。用 `ctx.writer.appendEntry` 把它写进会话日志，恢复时从 `ctx.sessionManager.getEntries()` 读回来，见[写会话](session-writes.md#保存扩展自己的数据)。

模块顶层的变量比闭包里的变量范围更大：它被进程里所有注册表共用，扩展被重新加载后也可能还在。扩展的状态一律放在初始化函数里。

## 容易踩的坑

- **在初始化函数里读会话或发消息。** 这时扩展还没有生效，调用会抛错。
- **只在 `session_start` 里做必要的准备。** 直接嵌入内核的宿主可能不触发它。
- **指望换会话时收到 `session_shutdown`。** CLI 只在退出和重新加载扩展时触发它。
- **把 `ctx` 或 `ctx.writer` 存进闭包长期使用。** 换会话后它失效。每次用这一次调用收到的 `ctx`。
- **后台工作不登记。** 关闭和卸载时不会被取消，也不会被等待，见[后台任务](background-tasks.md#不登记会怎样)。
- **清理函数里做耗时的事。** 宿主关闭时可能给了期限，超过期限报告就是 `"degraded"`。

## 相关

- [第一个扩展](first-extension.md)
- [后台任务](background-tasks.md)
- [写会话：`ctx.writer`](session-writes.md)
- [扩展间服务](services.md)
- [处理器抛错时会怎样](handler-errors.md)
