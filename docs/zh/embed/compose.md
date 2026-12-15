# 自选部件：换存储、换日志、换循环

默认的 `Agent` 由一个骨架 `AgentCore` 加三样标准部件组成：轮次循环、会话日志、工具执行器。这一页讲怎么只取其中几样，或者换成自己的实现。大多数宿主（你写的、嵌入了 tau 的程序）用不到这一页；需要它的通常是两种情况：想把会话存到自己的数据库里，或者想要一个更小的打包产物。

最小的一种组合是只聊天、不执行工具的 Agent：

<!-- snippet: examples/embed/compose-parts.ts#chat-only -->
```ts
// Only `loop` is required. Left out, `session` is the standard log and `tools` runs nothing,
// so the tool scheduler is not part of the bundle.
const agent = new AgentCore({ platform, model, transport: scriptedTransport(["Paris."]) }, { loop: createTurnLoop });
```

`AgentCore` 从 `@yophon/tau-kernel/compose` 导入，标准循环 `createTurnLoop` 从 `@yophon/tau-kernel/standard` 导入。例子里的 `platform` 是 `defaultPlatform()`，`model` 是 `{ id: "scripted" }`，模型由 `scriptedTransport` 按剧本回复（见[不用密钥测试你的宿主](testing.md)）。

这一页的例子来自两个可以直接运行的脚本，不需要密钥：

```bash
node examples/embed/compose-store.ts
node examples/embed/compose-parts.ts
```

## 先确认你需要哪一种

| 你想做的事 | 做法 | 要写多少 |
| --- | --- | --- |
| 把会话条目存到数据库、对象存储等别的地方 | 实现 `SessionStore`，交给默认的 `Agent`。**不用换任何部件** | 八个方法 |
| 存成本地文件 | 用 `@yophon/tau-sessions` 的现成实现，见[会话存盘与续接](sessions.md) | 不用写 |
| 不要工具，或不要会话日志的全部功能，换更小的产物 | `new AgentCore(options, parts)`，只列出要的部件 | 几行 |
| 消息完全由自己管理，不要条目、分支这些概念 | 实现 `AgentLog` | 三个必需成员 |
| 完全由自己保存消息，也不需要 `Agent` 对象 | 不用这一页，见[轻量循环](loop.md) | |
| 改变“一次提问怎么跑”本身 | 实现 `LoopFactory` | 一个完整的循环，见本页末尾 |

## 只换存储位置：`SessionStore`

标准的会话日志把每条消息记成一个**条目**，条目存进一个 `SessionStore`。每个条目有自己的 `id` 和一个 `parentId`，指向它接在哪个条目后面，所以全部条目构成一棵树：从一个较早的条目接出两条不同的后续，就是两条**分支**。存储另外记着一个**末端**（`leafId`），即当前所在分支的最后一个条目。从第一个条目沿着 `parentId` 走到末端的这一串，就是模型看得到的对话；别的分支上的条目仍然保存着，只是不发给模型。

不传 `session` 时，Agent 用的是内存里的 `InMemorySessionStore`。换成自己的存储只需要实现这个接口：

```ts
interface SessionStore {
	getMetadata(): Promise<SessionMetadata>;
	getLeafId(): Promise<string | null>;
	setLeafId(leafId: string | null): Promise<void>;
	createEntryId(): Promise<string>;
	appendEntry(entry: SessionEntry): Promise<void>;
	getEntry(id: string): Promise<SessionEntry | undefined>;
	getPathToRoot(leafId: string | null): Promise<SessionEntry[]>;
	getEntries(): Promise<SessionEntry[]>;
}
```

下面的实现把条目存进一张“表”（用数组代替数据库），一行一个条目：

<!-- snippet: examples/embed/compose-store.ts#store -->
```ts
/** Stands in for a database table: one row per entry, the entry kept as JSON text. */
type Table = { sessionId: string; entry: string }[];

class TableSessionStore implements SessionStore {
	private readonly table: Table;
	private readonly sessionId: string;
	// The agent reads every entry back after each write, so they are also kept in memory.
	private readonly entries: SessionEntry[] = [];
	private readonly byId = new Map<string, SessionEntry>();
	private leafId: string | null = null;
	private name: string | undefined;

	constructor(table: Table, sessionId: string) {
		this.table = table;
		this.sessionId = sessionId;
		for (const row of table) {
			if (row.sessionId === sessionId) this.remember(JSON.parse(row.entry) as SessionEntry);
		}
	}

	private remember(entry: SessionEntry): void {
		this.entries.push(entry);
		this.byId.set(entry.id, entry);
		// The leaf is the end of the branch in use. A new entry becomes the leaf; an entry of type
		// "leaf" is a pointer that moves it to another entry (or to null, before the first entry).
		this.leafId = entry.type === "leaf" ? entry.leafId : entry.id;
		// The session's name is read from the metadata, so the store keeps track of the entries that set it.
		if (entry.type === "session_info") this.name = entry.name;
	}

	async getMetadata(): Promise<SessionMetadata> {
		return { id: this.sessionId, cwd: "/", timestamp: "2026-01-01T00:00:00.000Z", name: this.name };
	}

	async getLeafId(): Promise<string | null> {
		return this.leafId;
	}

	/** The second write: called when the session switches to another branch. Stored as an entry here, so a reload ends up on the same branch. */
	async setLeafId(leafId: string | null): Promise<void> {
		const id = await this.createEntryId();
		await this.appendEntry({ type: "leaf", id, parentId: null, timestamp: new Date().toISOString(), leafId });
	}

	/** An id no other entry of this session has. */
	async createEntryId(): Promise<string> {
		return `e${this.entries.length + 1}`;
	}

	/** Called for every new entry. When it rejects, the run that was writing rejects with the same error. */
	async appendEntry(entry: SessionEntry): Promise<void> {
		this.table.push({ sessionId: this.sessionId, entry: JSON.stringify(entry) });
		this.remember(entry);
	}

	async getEntry(id: string): Promise<SessionEntry | undefined> {
		return this.byId.get(id);
	}

	/** The entries from the first one down to `leafId`, following parentId: one branch of the tree. */
	async getPathToRoot(leafId: string | null): Promise<SessionEntry[]> {
		const path: SessionEntry[] = [];
		for (let id = leafId; id !== null; ) {
			const entry = this.byId.get(id);
			if (!entry) throw new Error(`Entry ${id} is missing`);
			path.unshift(entry);
			id = entry.parentId;
		}
		return path;
	}

	/** Every entry of every branch, in the order they were appended. Return the same objects each time. */
	async getEntries(): Promise<SessionEntry[]> {
		return [...this.entries];
	}
}
```

用它打开一个 Agent。`SessionRecorder` 负责把消息变成条目写进存储，`restoreSession` 从存储里重建出到目前为止的对话：

<!-- snippet: examples/embed/compose-store.ts#open -->
```ts
/** An agent over the session `sessionId` of `table`: a new session when the table has no rows for it. */
async function openAgent(table: Table, sessionId: string, replies: ScriptedReply[]) {
	const store = new TableSessionStore(table, sessionId);
	// The recorder turns messages into entries and appends them to the store.
	const session = await SessionRecorder.open(store);
	// What the stored entries add up to: the conversation so far. Empty for a new session.
	const { messages } = await restoreSession(store);
	const transport = scriptedTransport(replies);
	const agent = new Agent({
		platform,
		model: { id: "scripted" },
		transport,
		systemPrompt: "Answer in one sentence.",
		session,
		initialMessages: messages,
	});
	return { agent, transport };
}
```

先用一个 Agent 提问并给会话起名，再模拟进程重启：用同一张表新建存储和 Agent，接着问。

```text
== First process ==
> What is the capital of France?
The capital of France is Paris.
row: chat-1 e1 <- none  message (system)
row: chat-1 e2 <- e1  message (user)
row: chat-1 e3 <- e2  message (assistant)
row: chat-1 e4 <- e3  session_info

== Second process: the same table, a new store and a new agent ==
restored: system, user, assistant
name: Capitals
> And of Italy?
Rome.
request: What is the capital of France? | The capital of France is Paris. | And of Italy?
rows: 6
```

每个方法要做的事：

| 方法 | 要求 |
| --- | --- |
| `getMetadata()` | 返回会话的 `id`、`cwd`（工作目录，没有就给一个固定字符串）和 `timestamp`（创建时间，ISO 字符串）。会话名也从这里读：`name` 要等于最近一个 `type` 为 `"session_info"` 的条目的 `name`，否则 `agent.setSessionName()` 写进去了，`sessionManager().getSessionName()` 仍然读不到。其余字段可选 |
| `getLeafId()` | 当前分支末端条目的 id。空会话返回 `null` |
| `setLeafId(leafId)` | 把末端移到另一个条目，会话切换分支时由内核直接调用。这是第二个写入方法，新的末端要持久化。例子把它记成一个 `type` 为 `"leaf"` 的条目，这样重新加载后还在同一条分支上 |
| `createEntryId()` | 返回一个在本会话里没用过的 id |
| `appendEntry(entry)` | 保存一个条目，每产生一个条目调用一次。新条目成为末端；`"leaf"` 条目则把末端指向它的 `leafId` |
| `getEntry(id)` | 按 id 取条目，没有返回 `undefined` |
| `getPathToRoot(leafId)` | 从第一个条目到 `leafId` 这一条分支上的全部条目，按从头到尾的顺序。`null` 返回空数组 |
| `getEntries()` | 所有分支的全部条目，按追加顺序 |

实现时要注意：

- **读取要快。** 标准日志在每次写入之后调用 `getEntries()` 和 `getMetadata()`，在每次模型请求之前调用 `getPathToRoot()`，校验 `agent.messages` 和从存储重建出来的对话一致。所以例子在内存里留了一份，数据库只承担写入和启动时的加载。
- **每次返回同一批条目对象，交出去之后不要改。** 日志靠对象是否相同判断“只是在末尾多了几条”，从而增量更新；每次都返回新解析的对象仍然正确，只是每次写入都要整体重建。
- **写入失败会让这次提问抛出。** `appendEntry` 被拒绝时，`prompt()` 以同一个错误拒绝，那条消息不算进对话。见[出错时](errors.md#哪些情况-prompt-会抛出)。
- 条目是纯 JSON 数据，可以直接 `JSON.stringify`。消息条目的 `type` 是 `"message"`，除此之外还有标签、模型切换、压缩记录等类型。存储只需要认识两种：移动末端的 `"leaf"` 和带会话名的 `"session_info"`，其余原样存取。
- **加载是异步的。** Agent 构造之后在后台从存储加载会话。刚构造完就读 `agent.sessionManager()` 可能还是空的，先 `await agent.flush()`。
- 给了 `session` 之后，模型看到的内容完全来自存储里的条目。`initialMessages` 只决定存储里的会话加载完成之前 `agent.messages` 显示什么。

打开最近一个会话、续接、分支这些用法见[会话存盘与续接](sessions.md)。

## 三样部件：`AgentCore`

```ts
import { AgentCore } from "@yophon/tau-kernel/compose";

new AgentCore(options: AgentOptions, parts: AgentParts);

interface AgentParts {
	readonly loop: LoopFactory;
	readonly session?: SessionFactory;
	readonly tools?: ToolExecutionFactory;
}
```

`options` 和默认 `Agent` 的构造选项完全相同，得到的对象也有相同的方法（`prompt()`、`steer()`、`abort()` 等）。`parts` 决定用哪些实现：

| 部件 | 管什么 | 省略时 | 标准实现 |
| --- | --- | --- | --- |
| `loop` | 一次提问怎么跑：请求模型、读流、安排工具批次、处理插话和后续消息 | 必填 | `createTurnLoop`，从 `@yophon/tau-kernel/standard` 导入 |
| `session` | 会话日志：消息怎么保存，`agent.messages` 从哪来 | 标准日志 `createSessionLog` | `createSessionLog`，从 `@yophon/tau-kernel/compose` 导入 |
| `tools` | 工具执行器：参数校验、审批前的检查、并行与串行、超时 | 不执行工具的 `noToolExecution` | `batchToolExecution`，从 `@yophon/tau-kernel/standard` 导入 |

默认的 `Agent` 就是 `{ loop: createTurnLoop, session: createSessionLog, tools: batchToolExecution }` 这个组合。分成两个入口是为了打包：`/compose` 本身不引用标准循环和工具调度的代码，你从 `/standard` 导入了哪一样，哪一样才进产物。

每个部件在构造 Agent 时创建一次，之后不能更换。

没有工具执行器的 Agent 不向模型声明任何工具。把工具交给它会在构造时被拒绝，而不是悄悄不生效：

<!-- snippet: examples/embed/compose-parts.ts#chat-only-tools -->
```ts
try {
	// Tools given to an agent that cannot run them are refused when it is built.
	new AgentCore({ platform, model, transport: scriptedTransport([]), tools: [add] }, { loop: createTurnLoop });
} catch (error) {
	if (error instanceof TauError) console.log(`${error.code}: ${error.message}`);
}
```

输出：

```text
unsupported: AgentOptions.tools (add): this agent runs no tools — its tool execution or loop declares none — so the model would never see them
```

模型在没有声明工具的情况下仍然发来工具调用时，这个调用得到一条错误结果 `This agent runs no tools: <工具名>`，对话保持完整。

## 换会话日志：`AgentLog`

`SessionStore` 换的是条目存在哪。如果你根本不要条目和分支，只想要“消息来了存一下、要的时候给出来”，就换掉日志本身：`parts.session` 是一个工厂函数，返回一个 `AgentLog`。

<!-- snippet: examples/embed/compose-parts.ts#array-log -->
```ts
/** A session log with the three required members: the messages, in an array. */
const stored: AgentMessage[] = [];
const arrayLog: SessionFactory = ({ seed }) => {
	// `seed` is AgentOptions.initialMessages.
	let messages: readonly AgentMessage[] = Object.freeze([...seed]);
	const log: AgentLog = {
		// A new frozen array after each write: a reader of the old one never sees it change.
		get messages() {
			return messages;
		},
		// Resolve once the message is stored and part of `messages`. Reject, and the run rejects.
		// Storing cannot fail halfway here, so the second argument (onRecorded) is not needed.
		async record(message) {
			stored.push(message);
			messages = Object.freeze([...messages, message]);
			return String(messages.length);
		},
		// Nothing is written in the background here, so there is nothing to wait for.
		async flushWrites() {},
	};
	return log;
};

const agent = new AgentCore(
	{
		platform,
		model,
		transport: scriptedTransport([{ toolCalls: [{ name: "add", arguments: { a: 2, b: 40 } }] }, "2 + 40 = 42."]),
		tools: [add],
	},
	{ loop: createTurnLoop, session: arrayLog, tools: batchToolExecution },
);
```

输出：

```text
> What is 2 + 40?
[tool result] 42
2 + 40 = 42.
stored: system, user, assistant, toolResult, assistant
```

工厂收到的参数是 `{ session, seed, platform, onBranchLoaded }`：`seed` 是构造选项里的 `initialMessages`，`session` 是构造选项里的 `session`（自己的日志可以不理它），`onBranchLoaded` 只有实现了分支的日志才需要调用。

必需成员只有三个，足够支持提问、回复、工具调用和取消：

| 必需成员 | 要求 |
| --- | --- |
| `messages` | 模型看得到的对话，只读。一条消息的 `record()` 兑现之后，它必须已经在这个数组里 |
| `record(message, onRecorded?)` | 按调用顺序保存一条消息，保存好之后兑现为这条消息的 id（任意字符串）。被拒绝时，正在进行的提问以同一个错误抛出。`onRecorded` 是给“消息已经存好，但 `record()` 之后还可能拒绝”的日志用的（比如存好之后还要再读一次，而读可能失败）：在消息存好的那一刻调用它。不调的话，内核把被拒绝的 `record()` 当作没存上，会把这条排队的输入放回队列，下次再交一遍，造成重复。`record()` 只在没存上时才拒绝的日志不用管它 |
| `flushWrites()` | 等所有还在进行的写入完成。没有后台写入的日志直接返回 |

其余十一个成员都是可选的，每个对应一组功能。日志没有某个成员时，需要它才能完成写入的入口抛出或拒绝 `TauError`，`code` 为 `"unsupported"`，消息里写明缺的是哪个成员，不会有写入被悄悄丢掉。少数入口不报错而是降级，下表逐个写明。

<!-- snippet: examples/embed/compose-parts.ts#unsupported -->
```ts
// What needs a member the log does not have is refused, by name, instead of being dropped.
try {
	agent.sessionManager();
} catch (error) {
	if (error instanceof TauError) console.log(`${error.code}: ${error.message}`);
}
await agent.setSessionName("Sums").catch((error: TauError) => console.log(`${error.code}: ${error.message}`));
// A model switch needs no entry: it takes effect, and this log just keeps no record of it.
agent.setModel("another-model");
console.log(`model: ${agent.model}`);
```

输出：

```text
unsupported: This agent's session log has no sessionManager (AgentLog)
unsupported: This agent's session log has no appendEntry (AgentLog)
model: another-model
```

| 可选成员 | 管什么 | 没有它时 |
| --- | --- | --- |
| `background(write)` | 接管一次没有人等待的写入，失败留到下一次 `flushWrites()` 抛出 | Agent 空闲时扩展调用 `api.sendMessage`、`api.appendEntry`、`api.setLabel` 抛出 `unsupported`。运行中的 `sendMessage` 走队列、带 `deliverAs: "nextTurn"` 的 `sendMessage` 只是暂存，都不受影响 |
| `appendEntry(draft)` | 写不是消息的条目：会话名、标签、用量、扩展的自定义数据 | `agent.setSessionName()`、`setLabel()`、`appendUsage()`、扩展的 `api.appendEntry` 抛出或拒绝 `unsupported`。扩展上下文里没有 `ctx.appendUsage` |
| `sessionManager()` | 给扩展和宿主的只读会话视图 | `agent.sessionManager()`、`setLabel()` 抛出或拒绝 `unsupported`。扩展上下文里没有 `ctx.sessionManager`，`api.getSessionName()` 返回 `undefined` |
| `entryIdOf(message)` | 一条消息对应的条目 id | `agent.entryIdOf()` 返回 `undefined`，不报错 |
| `sessionUsage` | 整个会话的累计用量 | `agent.getSessionUsage()` 抛出 `unsupported` |
| `appendCompaction(result)` | 写入一次压缩，让对话从摘要开始 | `agent.appendCompaction()` 拒绝 `unsupported`。扩展上下文里没有 `ctx.appendCompaction`，压缩扩展无法写入压缩结果 |
| `appendContextEdit(targetId, replacement)` | 把某个条目从模型上下文里拿掉或换掉内容 | `agent.appendContextEdit()` 拒绝 `unsupported`。扩展上下文里没有 `ctx.appendContextEdit`，重试扩展没有它不重试 |
| `moveLeaf(plan, signal)` | 切换会话分支 | `agent.moveLeaf()` 拒绝 `unsupported` |
| `activePath` | 当前分支的条目，日志调用 `onBranchLoaded` 时用来恢复分支记录的工具集 | 不恢复，沿用宿主给的工具 |
| `assertTranscriptMatchesLog()` | 每次请求前校验 `messages` 和从日志重建出来的对话一致 | 构造选项 `verifyTranscript` 默认变成 `false`。显式传 `true` 时构造 Agent 抛出 `unsupported` |
| `recoverInterruptedBatch()` | 上次运行被打断、留下没有结果的工具调用时补上结果 | 不报错。内核自己从 `messages` 里找出最后一批缺结果的调用，用 `record()` 补上“执行状态未知”的错误结果 |

还有一处不报错：日志没有 `appendEntry` 或 `background` 时，`setModel()` 和 `setThinkingLevel()` 照常生效，只是不留下切换记录。

只需要存消息的宿主，用三个必需成员就够了。常用的两个扩展对日志的要求更多：重试扩展需要 `appendContextEdit`；压缩扩展需要 `appendCompaction` 和 `sessionManager()`（它从会话视图读当前分支），溢出后的恢复还需要 `appendContextEdit`。要用它们，更省事的做法是保留标准日志、只换 `SessionStore`。

## 换工具执行器和循环

这两样很少需要换，这里只说明有这回事和去哪看。

**工具执行器**是一个 `ToolExecutionFactory`：收到平台、扩展注册表、调度选项和一个提交结果的函数，返回 `runSequential`、`runParallel`、`runNested` 三个方法和一个 `runsTools` 标志。`runsTools` 为 `true` 的执行器必须同时带上 `createNestedCalls`（从 `/compose` 导入），否则构造 Agent 时抛出 `invalid_options`。类型定义在 [`agent-parts.ts`](../../../packages/kernel/src/agent-parts.ts)，标准实现是 [`batch-tools.ts`](../../../packages/kernel/src/batch-tools.ts)。

**循环**是一个 `LoopFactory`：`(ports, settings) => LoopDriver`。`LoopDriver` 有 `prompt(input, signal)` 和 `resume(signal)` 两个方法，各自是一个产出 `AgentEvent` 的异步生成器。`ports` 是内核交给循环的一组窄接口（输入队列、会话、提交、模型、工具、扩展钩子、运行边界）；占用和释放 Agent、取消、收尾仍然由 `AgentCore` 负责。循环是受信任的宿主代码，内核不对它做隔离。契约在 [`loop-contract.ts`](../../../packages/kernel/src/loop-contract.ts)，标准循环是 [`turn-loop.ts`](../../../packages/kernel/src/turn-loop.ts)，一个只做单轮问答的小循环见 [`test-fixtures/mini-agent/mini.ts`](../../../test-fixtures/mini-agent/mini.ts)。

循环工厂可以带一个 `capabilities` 属性，声明这个循环支持什么：

| 成员 | 声明为 `false`（或列表里没有）时 |
| --- | --- |
| `steering` | `agent.steer()` 以 `unsupported` 拒绝，消息不入队 |
| `followUp` | `agent.followUp()` 以 `unsupported` 拒绝，消息不入队 |
| `tools` | 不向模型声明工具，构造选项里传了 `tools` 会被拒绝 |
| `events` | 一个事件名列表，说明这个循环会触发哪些扩展事件。宿主把同一份声明交给 `@yophon/tau-assembly` 的装配计划后，声明了需要列表之外事件的扩展条目无法装配：可选的条目被跳过，必需的条目让整个装配抛错 |

只有显式声明的成员才算数。没有声明的成员按“支持”处理。

## 打包体积

各入口打成一个文件后的大小见[三种入口怎么选](../guide/entry-points.md#各入口的打包体积)。那张表之外，自选部件多出一种组合：

| 组合 | 压缩（minify）后 | 再 gzip |
| --- | ---: | ---: |
| `AgentCore` 加自己写的最小循环、标准日志、不执行工具 | 46,867 | 14,583 |
| `AgentCore` 加标准循环、标准日志、不执行工具 | 58,430 | 18,028 |
| 默认 `Agent`（对照） | 74,548 | 23,016 |

单位是字节。数字随版本变化，在仓库根目录运行 `node scripts/review/kernel-size.mjs` 重新量。

## 相关

- [三种入口怎么选](../guide/entry-points.md)
- [会话存盘与续接](sessions.md)：存成文件、打开最近的会话、分支
- [轻量循环](loop.md)：不要 `Agent` 对象的用法
- [出错时](errors.md)：存储写入失败时宿主看到什么
- [标准组合](standard-assembly.md)：反方向，一次装齐审批、压缩、重试
