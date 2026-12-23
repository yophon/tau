# 标准组合

审批、上下文压缩、失败重试都是扩展，各自有安装顺序上的要求。`@yophon/tau-assembly` 的 `createAssembly()` 把它们按正确的顺序一次装齐，并替你创建 `Agent`。tau 自带的 CLI 用的就是这套组合。这一页讲它默认装了什么、每一项怎么配和怎么关、你自己的扩展放在哪里，以及有哪几件事仍然要宿主自己做。

便签助手示例的装配部分，取自 `examples/embed/assistant.ts`。片段里属于 tau 的只有 `createAssembly`（来自 `@yophon/tau-assembly`）和它返回的对象。其余的名字都是便签助手自己的：`terminal` 是它的终端界面，`createAsk(terminal)` 返回在终端里问用户的 `ask` 函数，`retryDelayMs` 和 `onRetry` 是重试的等待时间和回调，`openSession()` 打开会话文件（见[会话存盘与续接](sessions.md)），`notes` 和 `createNoteTools(notes)` 是便签数据和操作它的工具，`platform`、`model`、`transport`、`dataDir` 是函数的参数。

<!-- snippet: examples/embed/assistant.ts#assembly -->
```ts
// One call wires the standard extensions in the order they need: compaction first, then your
// own extensions, then the approval step, with retries last.
const assembly = createAssembly({
	// The approval step. No policy given: the supervised default, where low-risk calls run and
	// everything else asks. Without `ask` nobody could answer, and such calls would be denied.
	permissions: { ask: createAsk(terminal) },
	// Retries of failed model requests. The defaults are these: up to 3 retries, the first after
	// 2 seconds and each later one after twice as long. `false` turns retries off, as it does for
	// `compaction` and `permissions`.
	retry: { retry: { maxRetries: 3, baseDelayMs: retryDelayMs }, onEvent: onRetry },
	// Compaction is on by default and needs no options. It summarizes old messages when the context
	// nears the model's window, which it reads from `model.contextWindow` below.
});
// The list is for your own extensions. `strict` makes a failing extension reject the load;
// without it the failure is only recorded in `registry.loadErrors` and the rest still load.
const registry = await assembly.load([], { strict: true });

const session = await openSession(dataDir, platform);
// The agent uses the registry load() returned; `extensions` is only for a registry built another way.
const agent = assembly.createAgent({
	platform,
	model: { id: model, contextWindow: 128_000 },
	transport,
	systemPrompt: "You manage the user's notes with the list_notes, search_notes and delete_note tools.",
	tools: createNoteTools(notes),
	// With a session every message is written to disk as it happens, and each request is built
	// from that log. `initialMessages` is what `agent.messages` holds until the agent has read the log.
	session: session.recorder,
	initialMessages: session.messages,
});
```

三步：`createAssembly(options)` 描述要装什么，`assembly.load(extensions)` 建出注册表（保存全部扩展登记内容的对象），`assembly.createAgent(options)` 创建使用这个注册表的 `Agent`。得到的就是一个普通的 `Agent`，提问和读事件的方式不变。

## 默认装了什么

不传任何选项时：

| 部分 | 默认 | 作用 |
|---|---|---|
| 上下文压缩 | 开 | 上下文接近模型窗口时把较早的消息总结成摘要。需要在 `model.contextWindow` 里写明窗口大小才会自动触发 |
| 协议事件 | 开 | 让扩展能在请求发出前改请求头和请求体，在响应到达后读状态码和响应头（不能替换响应）。宿主一般不用管 |
| 会话导航 | 开 | 回到会话树上之前的节点，见[会话存盘与续接](sessions.md#分支与回到之前的节点) |
| 审批 | 开，档位 `supervised` | 低风险的工具调用直接执行，其余的先问。**没有给 `ask`、宿主也没有提供界面对象 `ctx.ui` 时，需要问的调用一律被拒绝** |
| 失败重试 | 开 | 限流、服务端错误、网络错误时退避重试，最多 3 次 |
| 图片处理 | 关 | 缩小工具结果里的图片 |
| 子代理 | 关 | 让模型把任务派给另一个 Agent |

和直接构造 `Agent` 相比，最需要注意的是审批：标准组合默认带审批，一个没有声明影响（`effects`）的自定义工具在没有人可问的情况下会被拒绝，而不是执行。这是有意的安全默认值。“没有人可问”指的是既没有给 `ask`，宿主也没有通过 `hostContext` 提供 `ctx.ui`；三条出路见[审批](approvals.md#没有人可问时)。

## 选项

| 选项 | 可以给 | 说明 |
|---|---|---|
| `compaction` | `false`，或压缩扩展的选项 | 选项见[重试与压缩](reliability.md#压缩扩展的选项) |
| `retry` | `false`，或重试扩展的选项 | 选项见[重试与压缩](reliability.md#重试扩展的选项)。退避参数在里面一层：`retry: { retry: { maxRetries: 5 } }` |
| `permissions` | `false`，或 `{ policy?, ask?, allowVotesFrom? }` | `ask` 是问用户的函数。`policy` 是权限策略，或者返回策略的函数（每次判定时调用）；不给时用 `supervised` 档位的默认策略。只实现了 `assess` 的自己的策略也可以，见[审批](approvals.md#自己写策略)。`false` 表示不装审批，所有调用都直接执行 |
| `providerEvents` | `false` | 关掉协议事件 |
| `navigation` | `false` | 关掉会话导航 |
| `images` | 一个图片处理器 | Node.js 上用 `@yophon/tau-host-node` 的 `NodeImageProcessor` |
| `subagents` | 子代理扩展的选项，可以是 `{}` | 见[子代理](#子代理) |

`compaction` 和 `retry` 也可以给一个函数，每次用到时调用，适合设置会在运行中变化的宿主。`permissions` 只收对象，运行中能换的是其中的 `policy`：给一个函数，每次工具调用都重新读取。

各部分都关掉的写法。这时它和直接构造 `Agent` 没有区别：

<!-- snippet: examples/embed/assembly-options.ts#off -->
```ts
const plain = createAssembly({
	compaction: false,
	retry: false,
	// No approval step: every call runs, as with a bare Agent.
	permissions: false,
	providerEvents: false,
	navigation: false,
});
// With nothing standard left there is no registry to need, and load() may be skipped.
const unguarded = plain.createAgent({ model, transport: script(), tools: [sendEmail] });
for await (const event of unguarded.prompt("Email Ada.")) {
	if (event.type === "tool_result") console.log(`  ${toolResultText(event.result)}`);
}
```

想在运行中切换权限档位时，自己创建策略并保留它的引用：

```ts
const policy = createDefaultPolicy({ mode: "supervised" });
const assembly = createAssembly({ permissions: { policy, ask } });
// later, from the next tool call on:
policy.setMode("autonomous");
```

## `load()`：建出注册表

```ts
const registry = await assembly.load(extensions, { strict: true });
```

`extensions` 是你自己的扩展，没有就传空数组。`load()` 把它们和标准扩展排成固定的顺序：

1. 压缩、协议事件、会话导航、子代理。
2. **你的扩展**，按数组里的顺序。
3. 审批、图片处理、`tail` 里的扩展，最后是重试。

这个顺序同时是两件事的顺序：各个扩展的初始化函数按它依次运行；之后每发生一个事件，订阅了它的处理器也按它依次被调用。它不决定工具执行的先后，那由模型发出调用的顺序和工具的执行方式决定，见[自定义工具](tools.md#并发与顺序)。

这样排有原因：压缩要在别的扩展之前调整上下文；审批要在你的扩展改写或拦截完工具调用之后，对最终的参数做决定；重试要在所有扩展处理完一轮之后才决定是否重来。第二个参数里的 `tail` 用来放少数必须排在审批之后的扩展，例如要读到最终工具结果的输出记录。

数组里的项通常是扩展本身。也可以写成计划项 `{ id, extension, requires?, needs?, before?, after?, optional? }`，用来声明扩展之间的依赖和先后；有这些声明时，你的扩展之间的顺序按声明来排，不一定是数组顺序，但仍然整体夹在第 1 组和第 3 组之间。

**加载失败。** 你的扩展（数组里直接写的扩展）的初始化函数抛错时：

| | 结果 |
|---|---|
| 不带 `strict` | 这个扩展被跳过，其余的照常加载。失败记在 `registry.loadErrors` 里，每项是 `{ extension, error }`。`load()` 不抛错，所以要自己检查这个数组 |
| `strict: true` | `load()` 抛出 `TauError("invalid_extension")`，文字是 `Required extension <名字> failed: <原因>`，已经加载的扩展被释放 |

`strict` 只管数组里直接写的扩展。下面几种不受它影响：

- 标准扩展和 `tail` 里的扩展总是必需的，初始化失败时 `load()` 一定抛出上面那个错误。
- 写成计划项的扩展看它自己的 `optional`：写了 `optional: true` 的，失败时被跳过并记录，带 `strict` 也一样；没写的总是必需的。

除非你的扩展确实是可有可无的，否则建议写 `strict: true`，免得某个扩展悄悄没装上。直接写成函数的扩展在错误里显示为 `extension #1` 这样的序号；写成 `{ name, factory }` 就会显示你起的名字。

<!-- snippet: examples/embed/assembly-options.ts#own-extension -->
```ts
/** An extension of your own: here, a log of every tool call the model makes. */
const audit: Extension = (api) => {
	api.on("tool_call", (event) => {
		console.log(`  [audit] ${event.toolName}(${JSON.stringify(event.input)})`);
		return undefined;
	});
};
const broken: Extension = () => {
	throw new Error("could not read its config file");
};
```

<!-- snippet: examples/embed/assembly-options.ts#defaults -->
```ts
// Everything standard is on: compaction, provider events, navigation, the approval step, retries.
const assembly = createAssembly();
// Your extensions load after compaction, provider events and navigation, and before the approval
// step and the retries. One that fails is skipped and recorded, unless `strict` is set.
const registry = await assembly.load([audit, broken]);
for (const failure of registry.loadErrors) console.log(`  not loaded: ${failure.extension}: ${failure.error.message}`);

// No `extensions` given: the agent uses the registry load() just built.
const agent = assembly.createAgent({ model, transport: script(), tools: [sendEmail] });
for await (const event of agent.prompt("Email Ada.")) {
	// The approval step is installed, but this assembly was given no `ask`: the call is denied.
	if (event.type === "tool_result") console.log(`  ${toolResultText(event.result)}`);
}
await registry.close();
```

第二个扩展没有装上，只在 `loadErrors` 里留下一条记录。第一个扩展看到了工具调用，随后审批因为没有 `ask` 拒绝了它：

```text
2. The defaults, with two extensions of the host's own
  not loaded: extension #2: could not read its config file
  [audit] send_email({"to":"ada@example.com"})
  Denied by policy: approval required (medium-risk tool call in supervised mode), but no approval handler is available. Only the host can change this: give the approval step an ask handler, declare what the tool changes (effects), or use a more permissive mode.
```

## `createAgent()`：创建 Agent

`createAgent(options)` 的选项是 `AgentOptions`（`model`、`transport`、`tools`、`session` 等，和 `new Agent()` 相同）加上三项：

| 选项 | 含义 |
|---|---|
| `pricing` | 模型的价格。给了之后，回复里的用量会带上费用 |
| `policy` | 这个 Agent 单独使用的权限策略，优先于 `createAssembly()` 里的。它是一个策略对象，同样只要求实现 `assess` |
| `childExtensions` | 给这个 Agent 的子代理额外加扩展。它是一个函数 `(request) => Extension[]`，每创建一个子代理调用一次，`request` 里有这个子代理的定义名（`label`）、权限档位（`mode`）等 |

**用哪个注册表。** 不传 `extensions` 时，`createAgent()` 使用这个标准组合最近一次 `load()` 返回的注册表。也可以显式传 `extensions: registry`，两种写法效果相同；显式传主要用于注册表是用别的方式建出来的情况（下文的 `first()` 和 `last()`）。

**既没有 `load()` 过、也没有传 `extensions` 就调用 `createAgent()` 会抛错**，只要有任何一个标准部分开着：

<!-- snippet: examples/embed/assembly-options.ts#needs-load -->
```ts
try {
	createAssembly().createAgent({ model, transport: script(), tools: [sendEmail] });
} catch (error) {
	// The standard extensions live in a registry that load() builds. Without one the agent would
	// have no approval step and no retries, so createAgent() refuses.
	console.log(`  ${describeError(error)}`);
}
```

抛出的是 `TauError("invalid_options")`，文字是：

```text
1. createAgent() before load()
  createAgent() needs the registry of this assembly: await assembly.load([...]) first, or pass { extensions } built from first() and last()
```

这个检查是为了避免一种不报错的失误：Agent 建出来了，却没有接上注册表，于是没有审批也没有重试，高风险的调用直接执行。显式传 `extensions` 时，`createAgent()` 还会检查注册表里有没有这个标准组合的全部标准扩展：传入用别的方式建的注册表，或者另一个标准组合的注册表，同样抛出 `TauError("invalid_options")`，文字里列出缺了哪些。

**一个注册表同一时间只服务一个 Agent。** 对同一个注册表创建第二个 Agent 会抛出 `TauError("busy")`，文字里写明了换会话要用 `registry.handover(() => assembly.createAgent(…))`。两种情况各有做法：

- 要同时运行多个 Agent（多个会话并行）：每个 Agent 用自己的注册表，最简单的是各自 `createAssembly()` 并 `load()`。
- 要让同一个界面换到另一个会话（新建会话、打开历史会话）：在前一个 Agent 空闲时把注册表交接给新的 Agent。

<!-- snippet: examples/embed/assembly-options.ts#handover -->
```ts
// A registry serves one agent at a time: a second createAgent() over it is refused.
try {
	shared.createAgent({ model, transport: scriptedTransport([]) });
} catch (error) {
	console.log(`  ${describeError(error)}`);
}

// To move on to another session, hand the registry over while the current agent is idle.
// handover() waits for that agent's pending writes, then calls the function, which builds the
// next agent without awaiting anything. It resolves to the new agent, so await it.
const secondAgent = await sharedRegistry.handover(() =>
	shared.createAgent({ model, transport: scriptedTransport(["Second session."]) }),
);
// The extensions are told about the session the new agent works on.
await sharedRegistry.notifySessionStart("startup", secondAgent.extensionContext());
```

`registry.handover(build)` 返回的是 Promise：它先等旧 Agent 把还没写完的内容写完，再调用 `build`。`build` 必须是同步函数，直接返回新的 Agent；它返回 Promise 时，`handover()` 以 `TauError("invalid_options")` 拒绝。需要等待的准备工作（比如打开会话文件）在调用 `handover()` 之前做完。交接之后旧的 Agent 不能再用，对它提问会抛出 `TauError("stale_extension")`。接着发一次 `session_start`，让扩展知道换了会话（见下一节）；交接本身不触发任何事件，`session_shutdown` 只在程序退出前发。

```text
5. A second agent on the same registry
  This registry already serves an agent. To move it on to another session, use registry.handover(() => assembly.createAgent(…)) while that agent is idle; for a second agent beside it, load() another assembly.
  second agent: Second session.
  first agent: This extension api/ctx is stale
```

## 宿主仍然要自己做的事

### 通知会话开始和结束

扩展可以订阅 `session_start` 和 `session_shutdown` 两个事件来初始化和清理自己的状态，标准组合里的压缩和重试扩展也用 `session_start` 重置状态。**这两个事件不是内核自动发的，要由宿主来发**，标准组合也不会替你发：

<!-- snippet: examples/embed/assistant.ts#lifecycle -->
```ts
// Extensions learn about the session from the host: the kernel does not send these two events.
await registry.notifySessionStart(session.resumed ? "resume" : "startup", agent.extensionContext());
const close = async (): Promise<void> => {
	await registry.notifySessionShutdown("quit", agent.extensionContext());
	// Cancels and waits for the extensions' background tasks, then releases what they hold.
	await registry.close();
};
```

| 调用 | 什么时候 |
|---|---|
| `registry.notifySessionStart(reason, agent.extensionContext())` | Agent 创建之后、第一次提问之前；用 `handover()` 换了 Agent 之后也要再发一次。`reason` 是 `"startup"`（新会话）、`"resume"`（打开已有的会话）或 `"reload"` |
| `registry.notifySessionShutdown("quit", agent.extensionContext())` | 程序退出之前，在 `registry.close()` 之前 |

不发这两个事件不会报错，但依赖它们的扩展不会正常工作。内置的子代理扩展就是一个：它在 `session_start` 里查找子代理的定义、准备保存子代理记录的目录并接上之前的编号，在 `session_shutdown` 里取消还在运行的子代理。第三方扩展也常在这两个事件里初始化和清理。

### 关闭

`await registry.close()` 关闭注册表：不再接受新的写入，取消并等待扩展登记的后台任务，然后按加载的相反顺序释放各个扩展持有的资源。程序退出前应该调用它。它返回一份报告：

| 字段 | 含义 |
|---|---|
| `state` | `"closed"` 表示一切正常结束；`"degraded"` 表示有任务超时或清理失败 |
| `drain` | 等待后台任务的结果：`"completed"` 或 `"timeout"` |
| `pending` | 超时的时候还没有结束的任务的名字 |
| `dispose` | 释放资源的结果：`"completed"`、`"failed"`、`"timeout"`，或 `"skipped"`（等待任务超时，所以没有释放） |
| `errors` | 过程中出现的错误 |

默认会一直等到所有任务结束。要设时限时传 `close({ drainDeadline, disposeDeadline })`，两项各是一个由宿主决定何时完成的 Promise。后台任务怎样登记见[后台任务](../extensions/background-tasks.md)。

**关闭之后让进程自然结束。** 在 Node 里，`close()` 之后关掉自己打开的输入（例如 readline 接口），要设退出码就写 `process.exitCode`，然后让事件循环自然结束，不要紧接着调用 `process.exit()`。在 Windows 上的 Node 24 里，`registry.close()` 之后立刻 `process.exit(0)` 曾让进程以 `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` 崩溃，退出码是 3221226505；改成让事件循环自然结束后不再出现。便签助手示例（`examples/embed/main.ts`）就是在 `close()` 之后直接返回的。

### 其他

- **模型的窗口大小。** 自动压缩需要 `model.contextWindow`。
- **会话存储。** 标准组合不管会话存在哪里，`session` 照常由宿主传给 `createAgent()`，见[会话存盘与续接](sessions.md)。
- **读事件和判断结果。** 和直接使用 `Agent` 相同。重试事件通过 `retry.onEvent` 回调到达，见[重试与压缩](reliability.md)。

## 返回对象上的其他成员

| 成员 | 作用 |
|---|---|
| `compaction` | 压缩对象，有 `compact(agent)`、`usage(agent)` 等方法。关掉压缩时是 `undefined` |
| `navigation` | 会话导航对象，有 `navigate(agent, entryId)`。关掉导航时是 `undefined` |
| `retry`、`providerEvents` | 对应的扩展对象，关掉时是 `undefined` |
| `codingTools(capabilities, options?)` | 创建 `@yophon/tau-tools` 的编码工具，并接上这个标准组合的图片处理器和上下文余量 |
| `transport(base, context, pricing?)` | 把一个模型通道包上价格和协议事件。`createAgent()` 已经替你做了 |
| `first()`、`last(tail?)` | 标准扩展的前半和后半。只有当你要自己调用 `ExtensionRegistry.load()` 建注册表时才需要，顺序必须是 `[...first(), ...你的扩展, ...last()]` |
| `createChildAgent` | 给自己注册子代理扩展的宿主用 |

## 子代理

子代理是模型派出去做一件事的另一个 Agent，它有自己的上下文，做完只把结果交回来。给 `subagents` 选项就会注册派发子代理的工具：

<!-- snippet: examples/embed/assembly-options.ts#subagents -->
```ts
// `subagents` registers the subagent tools; the children are built by this assembly, with its
// compaction, approval step and retries. An empty object takes every default.
const withChildren = createAssembly({ subagents: {} });
const childRegistry = await withChildren.load([]);
const parent = withChildren.createAgent({ model, transport: script(), tools: [sendEmail] });
console.log(`  tools: ${parent.getActiveTools().join(", ")}`);
await childRegistry.close();
```

Agent 的工具里多了两个：

```text
4. Subagents
  tools: send_email, subagent, send_message
```

`subagent` 工具派出子代理，`send_message` 给已经派出的子代理发消息。子代理由这个标准组合创建，带着自己的压缩、审批和重试。它的审批档位不会比父 Agent 宽松，它的审批请求也交给同一个 `ask`，请求里的 `subagent` 字段是这个子代理所用的定义的名字（例如 `worker`）。它不是派发时给子代理起的、`send_message` 用来指定收件方的那个名字。

`subagents` 的选项里常用的是 `directories` 和 `maxTurnsPerPrompt`（子代理一次任务最多几轮）。`directories` 指定到哪些目录找子代理的定义文件，形状是 `{ user: string[], project: string[] }`，两组都是目录路径的数组，同名的定义以 `project` 里的为准。读定义文件要用文件系统能力：`createAgent()` 的 `capabilities` 里没有 `fs` 时，只有内置的几个定义可用。子代理的定义文件怎么写、模型可以怎样派发，见 [CLI 的子代理页](../cli/subagents.md)。

## 相关

- [审批](approvals.md)
- [重试与压缩](reliability.md)
- [会话存盘与续接](sessions.md)
- [内置扩展包一览](../extensions/built-in.md)
- [生命周期](../extensions/lifecycle.md)
