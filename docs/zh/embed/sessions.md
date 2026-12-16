# 会话存盘与续接

会话是一次对话的完整记录。这一页讲怎样把会话存成文件、在程序重启后接着聊、回到之前的某个节点重新来，以及进程在工具执行中途退出之后重新打开会发生什么。

默认情况下，`Agent` 把会话保存在自己内部的内存里，进程退出就没有了。要保存下来，给 `Agent` 一个 `session`。下面的函数打开目录里最近的一个会话，没有就新建，取自便签助手示例 `examples/embed/session.ts`。`dataDir` 是宿主选的一个目录的绝对路径，`join` 来自 `node:path`，返回类型 `OpenedSession` 是示例自己定义的 `{ recorder, messages, resumed }`。其余的名字来自三个包：`NodeFileSystem` 来自 `@yophon/tau-host-node`，`JsonlSessionRepo` 来自 `@yophon/tau-sessions`，`SessionRecorder`、`restoreSession` 和 `Platform` 来自 `@yophon/tau-kernel`。

<!-- snippet: examples/embed/session.ts#open-session -->
```ts
/** Open the most recent session under `dataDir`, or start a new one. */
export async function openSession(dataDir: string, platform: Platform): Promise<OpenedSession> {
	// The repository reads and writes through a FileSystem; on Node that is host-node's. The third
	// argument is the directory the session files live in, the fourth is recorded in each file's
	// header as the session's working directory.
	const repo = new JsonlSessionRepo(new NodeFileSystem(dataDir), platform, join(dataDir, "sessions"), dataDir);
	// list() returns the sessions most recently active first, and an empty list when there are none.
	const [latest] = await repo.list();
	const store = latest ? await repo.open(latest) : await repo.create();
	// The recorder appends to the store; restoreSession() replays the store into the messages the
	// model is sent. That list starts with a system message, so it is not a count of turns.
	const recorder = await SessionRecorder.open(store);
	const { messages } = await restoreSession(store);
	return { recorder, messages, resumed: latest !== undefined };
}
```

然后把结果交给 `Agent`：

```ts
const session = await openSession(dataDir, platform);
const agent = new Agent({
	platform,
	model,
	transport,
	session: session.recorder,
	initialMessages: session.messages,
});
```

从这以后，每条消息在产生时就写进文件，下次启动时用同一个函数打开，对话接着上次继续。

## 三个对象

| 对象 | 来自 | 作用 |
|---|---|---|
| 仓库（`JsonlSessionRepo`） | `@yophon/tau-sessions` | 一个目录里的全部会话：列出、新建、打开、删除、复制 |
| 存储（`SessionStore`） | 仓库的 `create()` 或 `open()` 返回 | 一个会话的条目。在这里是一个 JSONL 文件，每行一个条目 |
| 记录器（`SessionRecorder`） | `@yophon/tau-kernel` | 往存储里追加条目。`Agent` 通过它写会话 |

另有一个函数 `restoreSession(store)`，它把存储里当前分支的条目重放成发给模型的消息列表，返回 `{ messages, name? }`。

## 仓库的构造参数

<!-- snippet: examples/embed/sessions-resume.ts#repo -->
```ts
// A repository is the sessions of one directory. Its arguments: the file system it reads and
// writes through (on Node, host-node's), the platform (for ids), the directory the session files
// go in, and the working directory recorded in each file's header.
const repo = new JsonlSessionRepo(new NodeFileSystem(dataDir), platform, sessionsDir, dataDir);
```

| 参数 | 含义 |
|---|---|
| `fs` | 读写文件用的文件系统能力。Node.js 上用 `@yophon/tau-host-node` 的 `NodeFileSystem`；浏览器里用 `@yophon/tau-host-browser` 的实现 |
| `platform` | 平台对象，用来生成会话 id 和条目 id |
| `sessionsDir` | 会话文件所在的目录。每个会话一个文件，文件名是 `<创建时间>_<会话 id>.jsonl` |
| `cwd` | 记在每个会话文件头里的工作目录。它只是一条记录，不影响文件存在哪里 |

仓库的方法：

| 方法 | 作用 |
|---|---|
| `list()` | 目录里的全部会话，按最近活动时间从新到旧排列。目录不存在时返回空数组，读不了的文件被跳过 |
| `create(options?)` | 新建一个会话，返回它的存储。**这时还没有文件**：文件在第一条消息写入时才出现，在那之前写的条目（例如起名）先留在内存里，随第一条消息一起落盘。所以一个从未提过问的新会话不会留下文件，进程这时退出，之前起的名字也就没有了 |
| `open(metadata)` | 打开 `list()` 返回的某一项，返回它的存储 |
| `delete(metadata)` | 删除会话文件 |
| `fork(source, options?)` | 把一个会话复制成新的独立会话。不给选项时复制全部条目，包括所有分支。给 `entryId` 时只复制一条路径：默认（`position: "before"`）要求这个条目是一条用户消息，复制到它之前为止，不含这条消息；`position: "at"` 复制到这个条目为止，包含它 |
| `importFile(path)` | 把别处的一个会话文件复制进这个目录并打开 |

`list()` 返回的每一项（`SessionMetadata`）总有 `id`、`cwd`、`timestamp`（创建时间）、`modified`（最近活动时间）、`filePath` 和 `messageCount`（文件里的消息条目数，包含所有分支和系统消息）。另有三项可能是 `undefined`：`name`（会话名，没有起过名时没有）、`firstMessage`（第一条带文字的用户消息，去掉首尾空白后的前 500 个字符；没有这样的消息时没有）、`parentSession`（复制来源，只有 `fork()` 出来的会话有）。这些足够做一个“历史会话”列表。

不需要文件、只想在内存里管理多个会话时，用同一个包里的 `InMemorySessionRepo`。它有同样的 `create`、`open`、`list`、`delete`、`fork`，但有两点不同：没有 `importFile()`；`list()` 按创建的先后返回，不按最近活动排序，所以“取第一项就是最近的会话”这个写法对它不成立。

## 新建、续接、管理

下面的例子模拟程序的两次启动，取自 `examples/embed/sessions-resume.ts`。每次启动都用同一个函数从存储构造 Agent：

<!-- snippet: examples/embed/sessions-resume.ts#agent -->
```ts
async function agentOver(store: Awaited<ReturnType<typeof repo.create>>, replies: ScriptedReply[]): Promise<Agent> {
	// The recorder appends to the store. restoreSession() replays the store into the messages the
	// model is sent; a new store gives an empty list.
	const recorder = await SessionRecorder.open(store);
	const { messages } = await restoreSession(store);
	return new Agent({
		platform,
		model: { id: "scripted" },
		transport: scriptedTransport(replies),
		systemPrompt: "Answer in one short sentence.",
		// With `session`, every message is written to the store as it happens and each request is
		// built from the store. `initialMessages` only fills `agent.messages` until the first run.
		session: recorder,
		initialMessages: messages,
	});
}
```

第一次启动，新建会话并提两个问题：

<!-- snippet: examples/embed/sessions-resume.ts#create -->
```ts
// create() makes a store but no file: the file appears when the first message is written.
const created = await repo.create();
console.log(`files after create(): ${filesOnDisk()}`);
const first = await agentOver(created, ["Paris.", "About two million."]);
await print(first.prompt("What is the capital of France?"));
await print(first.prompt("How many people live there?"));
// A session can carry a name; list() reports it.
await first.setSessionName("Geography");
console.log(`files after two questions: ${filesOnDisk()}`);
```

第二次启动，打开最近的会话接着问。模型收到的请求里有之前的全部问答：

<!-- snippet: examples/embed/sessions-resume.ts#resume -->
```ts
// list() returns what the directory holds, most recently active first.
const [latest] = await repo.list();
console.log(
	`latest session: "${latest.name}", ${latest.messageCount} messages, first question: "${latest.firstMessage}"`,
);
const store = await repo.open(latest);
const second = await agentOver(store, [
	// A scripted reply can be a function of the request: this one reports what the model was sent.
	(request) => {
		const questions = request.messages.filter((message) => message.role === "user").map(messageText);
		return `You asked ${questions.length} questions; the first was "${questions[0]}".`;
	},
]);
// The restored messages start with a system message (the prompt and the tool declarations), so
// their count is not the number of turns.
console.log(`restored: ${second.messages.map((message) => message.role).join(", ")}`);
await print(second.prompt("What have I asked you so far?"));
```

复制和删除：

<!-- snippet: examples/embed/sessions-resume.ts#manage -->
```ts
// A copy that continues separately; the original is untouched.
const fork = await repo.fork(latest);
await (await SessionRecorder.open(fork)).setName("Geography (copy)");
const names = (await repo.list()).map((session) => session.name);
console.log(`sessions: ${names.sort().join(", ")}`);
await repo.delete(await fork.getMetadata());
console.log(`after delete: ${(await repo.list()).length} session`);
```

整个例子的输出如下。注意 `create()` 之后目录里没有文件，以及第二次启动时模型看到了三个问题（前两个来自文件）：

```text
== first start ==
files after create(): 0
Paris.
About two million.
files after two questions: 1

== second start ==
latest session: "Geography", 5 messages, first question: "What is the capital of France?"
restored: system, user, assistant, user, assistant
You asked 3 questions; the first was "What is the capital of France?".

== other operations ==
sessions: Geography, Geography (copy)
after delete: 1 session
```

## 给了 `session` 之后 `initialMessages` 起什么作用

这是容易弄错的一点。

- **给了 `session` 时，发给模型的内容只来自会话。** 每次请求都从存储里当前分支的条目重建，`initialMessages` 不参与。不传它，模型照样能看到之前的对话。
- **`initialMessages` 这时只决定一件事**：Agent 刚构造出来的那一刻，`agent.messages` 里有没有内容。Agent 构造之后会在后台从会话装入消息，这是异步的，所以不传 `initialMessages` 时，紧接着读 `agent.messages` 得到的是空数组；等 `await agent.flush()` 完成，或者第一次运行开始之后，里面才是会话里的消息。宿主如果要在启动时立刻把历史对话显示出来，就把 `restoreSession()` 返回的消息传进去，或者先 `await agent.flush()` 再读。
- **没有给 `session` 时**，`initialMessages` 是内存会话的起始内容，会被写进那份内存日志。这时传的应该是普通的对话消息；把 `restoreSession()` 的结果原样传进来，会让其中的系统消息和之后运行时新记的系统消息同时存在。

## 四个层次

“会话里的内容”“`agent.messages`”和“模型看到的内容”不是一回事。从完整到精简共四层：

| 层次 | 是什么 | 从哪里读 |
|---|---|---|
| 会话的全部条目 | 存储里的每一个条目：所有分支上的消息，以及起名、压缩、当前节点移动等记录 | `agent.sessionManager().getEntries()` |
| 当前分支 | 从第一个条目到当前节点这一条路径上的条目 | `agent.sessionManager().getBranch()` |
| 当前分支的消息 | 把当前分支重放成消息列表：被压缩的部分由摘要代替，系统消息以及失败、被取消的回复都在里面 | `agent.messages`，或 `restoreSession(store).messages` |
| 发给模型服务的请求 | 模型通道把上一层转成协议要求的格式，其间会略过失败和被取消的回复 | 宿主一般不需要读 |

渲染对话界面用第三层。做“历史记录”“分支树”这类功能用前两层。

## 恢复出来的消息里有系统消息

`restoreSession().messages` 和 `agent.messages` 的第一条通常是一条 `role` 为 `"system"` 的消息。它记录了那次运行使用的系统提示词和向模型声明的工具，是会话的一部分。所以：

- 消息的条数不等于对话的轮数。要数用户问了几次，筛选 `role === "user"` 的消息。
- 渲染历史对话时跳过 `role` 为 `"system"` 的消息。
- 取一条消息的文字用内核导出的 `messageText(message)`。

还有一种会留在会话里、但模型看不到的消息：被取消或者失败的回复。它们的 `stopReason` 是 `"aborted"` 或 `"error"`，保留在记录里供界面和日志使用；`@yophon/tau-providers` 的模型通道在发送请求时会略过它们。所以用户取消了一段回答之后再问“你刚才说到哪了”，模型并不知道自己说过半截话。

## 什么时候写入

每条消息在产生时就追加到存储，不是等运行结束再一起写。`for await` 循环正常结束时，这次运行的写入都已经完成，不需要再等什么数据才落盘。结束程序时仍按[标准组合](standard-assembly.md#关闭)里的写法：关闭注册表，然后让事件循环自然结束，不要紧接着调用 `process.exit()`。

`agent.setSessionName(name)` 给会话起名，名字会出现在 `list()` 的结果里。`agent.sessionManager()` 返回会话的只读视图，可以读会话 id（`getSessionId()`）、文件路径（`getSessionFile()`）、当前分支的条目（`getBranch()`）和全部条目（`getEntries()`）。

**构造之后要先等装入完成，才能读会话视图。** Agent 是在后台从会话装入内容的。刚构造出来的 Agent，`agent.sessionManager()` 读到的是一个空会话：`getSessionName()` 是 `undefined`，`getEntries()` 是空数组，`getSessionId()` 是空字符串；`agent.entryIdOf(message)` 也返回 `undefined`。传了 `initialMessages` 也一样，它只填 `agent.messages`。要在第一次提问之前读这些（例如程序重启后在标题栏显示会话名），先 `await agent.flush()`。第一次运行开始之后就不用再等。只是要会话名的话，也可以直接用 `repo.list()` 那一项的 `name` 或 `restoreSession()` 返回的 `name`。只是要会话 id 的话，`await agent.sessionManager().ready()` 在装入完成后兑现为 `{ id }`，`id` 不会是空字符串。

## 分支与回到之前的节点

会话不是一条线，而是一棵树。每个条目记着自己的上一个条目，会话有一个**当前节点**，表示对话接下来从哪里继续。发给模型的内容是从根到当前节点这一条路径上的消息。把当前节点移回之前的某个条目再提问，新的消息就接在那个条目后面，形成一条新分支。原来的分支不会被删除。

下面的片段取自 `examples/embed/sessions-branch.ts`。在它之前，`agent` 已经回答过两个问题（法国的首都、那里有多少人）。`print()` 和 `conversation()` 是示例里的辅助函数：前者读完一次运行并打印回答，后者把 `agent.messages` 排成一行，用来显示当前分支。

<!-- snippet: examples/embed/sessions-branch.ts#navigate -->
```ts
// Every message of the conversation is an entry of the session, and each entry has an id.
const secondQuestion = agent.messages.filter((message) => message.role === "user")[1];
const entryId = agent.entryIdOf(secondQuestion);
if (!entryId) throw new Error("The message is not in the session");
const oldLeaf = agent.sessionManager().getLeafId();

// Selecting a user message moves the conversation to just before it and hands its text back, so
// the user can edit and send it again. Selecting any other entry continues right after that entry.
// `summarize: false`: no summary of the branch being left is written.
const navigation = createTreeNavigation();
const { editorText } = await navigation.navigate(agent, entryId, { summarize: false });
console.log(`back before: "${editorText}"`);
console.log(`branch: ${conversation()}`);

// The next question starts a new branch. The old one stays in the session.
await print(agent.prompt("Which river is it on?"));
console.log(`branch: ${conversation()}`);
console.log(`entries in the session: ${agent.sessionManager().getEntries().length}`);
```

`createTreeNavigation()` 来自 `@yophon/tau-sessions`。`navigate(agent, entryId, options?)` 的规则是：

- 选中一条**用户消息**（或者扩展写进对话的自定义消息）：当前节点移到它的上一个条目，并把这条消息的文字通过 `editorText` 交还。这对应“回到这个问题之前，改一改重新问”。
- 选中**其他条目**（例如一条回复）：当前节点就是这个条目，对话从它之后继续。
- 返回 `{ cancelled, editorText? }`。选中的就是当前节点时什么都不做。

`options` 里常用的字段：

| 字段 | 含义 |
|---|---|
| `summarize` | 写 `false` 表示不调用 `summarizer` 为离开的那条分支生成摘要 |
| `summarizer` | 生成分支摘要的函数。压缩扩展提供一个：`compaction.summarizer(agent)`，见[重试与压缩](reliability.md)。不给时 `navigate()` 自己不生成摘要 |
| `customInstructions` | 给摘要的额外要求 |
| `label` | 给目标条目（有摘要时是摘要条目）加一个标签 |
| `signal` | 取消这次导航 |
| `target` | 自定义“选中一个条目后当前节点去哪里”，替换上面的规则 |

分支摘要的作用是让模型在新分支里仍然知道另一条分支上发生过什么。没有 `summarizer` 时，导航只是移动当前节点。有一种情况例外：导航对象作为扩展装进了注册表（标准组合就是这样），并且有别的扩展在 `session_before_tree` 事件的处理器里直接给出了摘要。这份摘要总会被写入，`summarize: false` 和不给 `summarizer` 都拦不住它。

`navigate()` 底下的机制是 `agent.moveLeaf()`，可以直接用它把当前节点移到任意条目：

<!-- snippet: examples/embed/sessions-branch.ts#move-leaf -->
```ts
// The mechanism under navigate(): move the leaf, the entry the conversation continues from.
// Here it goes back to the end of the first branch.
if (oldLeaf) await agent.moveLeaf(() => ({ leafId: oldLeaf }));
console.log(`branch: ${conversation()}`);
await print(agent.prompt("Is that everything I asked?"));
```

到这里为止的输出：

```text
Paris.
About two million.
branch: user: What is the capital of France? / assistant: Paris. / user: How many people live there? / assistant: About two million.
back before: "How many people live there?"
branch: user: What is the capital of France? / assistant: Paris.
It lies on the Seine.
branch: user: What is the capital of France? / assistant: Paris. / user: Which river is it on? / assistant: It lies on the Seine.
entries in the session: 7
branch: user: What is the capital of France? / assistant: Paris. / user: How many people live there? / assistant: About two million.
Yes: two questions.
```

输出里的 7 个条目是两条分支上的 6 条消息，加上一个记录“当前节点移动过”的条目。因为移动本身也写进了会话，重新打开一个存成文件的会话时，当前节点还在上次停留的分支上。

三点说明：

- 导航和提问不能同时进行。Agent 正在运行时调用 `navigate()` 或 `moveLeaf()` 会抛出 `TauError("busy")`。
- 条目 id 用 `agent.entryIdOf(message)` 从 `agent.messages` 里的消息取得，或者从 `agent.sessionManager().getEntries()` 读。
- 用[标准组合](standard-assembly.md)时，导航对象已经建好，在 `assembly.navigation` 上，扩展还能订阅导航前后的事件。

想保留原会话不动、另起一个会话继续时，用仓库的 `fork()`。

### 撤销上一次提问

“撤销上一次提问”要回到那次提问之前。不要用“对话里最后一条用户消息”去找那次提问：插话（`steer()`）和后续消息（`followUp()`）进入对话后也是 `role` 为 `"user"` 的消息。下面的对话里，用户在第二次提问的工具执行期间插了一句话，最后一条用户消息就是这句插话：

<!-- snippet: examples/embed/sessions-branch.ts#undo-wrong -->
```ts
// Wrong: the last user message is not always the last prompt. A steering message (and a follow-up
// message) enters the conversation as a user message too.
const lastUserMessage = other.messages.filter((message) => message.role === "user").at(-1);
const wrongTarget = lastUserMessage && other.entryIdOf(lastUserMessage);
if (wrongTarget) await navigation.navigate(other, wrongTarget, { summarize: false });
console.log(`back before the last user message: ${otherBranch()}`);
```

导航到它，当前节点退到插话之前：第二次提问还在，分支末尾留着一条工具结果，而且不报错：

```text
branch: user: What is the capital of France? / assistant: Paris. / user: How many people live there? / assistant:  / toolResult: 2.1 million / user: Count the suburbs too. / assistant: About 12 million with the suburbs.
back before the last user message: user: What is the capital of France? / assistant: Paris. / user: How many people live there? / assistant:  / toolResult: 2.1 million
```

可靠的做法是宿主在每次提问之前自己记下当前节点，撤销时用 `moveLeaf()` 回到那里：

<!-- snippet: examples/embed/sessions-branch.ts#undo -->
```ts
/** Where the conversation stood before each prompt, the latest last. Undo goes back there. */
const undoPoints: (string | null)[] = [];

async function send(input: string): Promise<void> {
	// The session view is empty until the agent has loaded the session; flush() waits for that.
	await other.flush();
	undoPoints.push(other.sessionManager().getLeafId());
	for await (const event of other.prompt(input)) {
		// The user adds a remark while the tool runs.
		if (event.type === "tool_update") await other.steer("Count the suburbs too.");
	}
}

async function undo(): Promise<void> {
	const point = undoPoints.pop();
	// null: the prompt was the first of the session; the conversation goes back to empty.
	if (point !== undefined) await other.moveLeaf(() => ({ leafId: point }));
}
```

```text
after undo(): user: What is the capital of France? / assistant: Paris.
```

`getLeafId()` 要在会话装入之后读，所以先 `await agent.flush()`；会话还是空的时它返回 `null`，回到 `null` 就是回到空对话。被撤销的提问的文字由宿主自己保存，`moveLeaf()` 不像 `navigate()` 那样交还 `editorText`。这份记录只在内存里，程序重启后就没有了。

## 进程在工具执行中途退出之后

进程可能在工具已经产生副作用、结果还没有写进会话的那一刻退出。这时会话文件的结尾是一次没有结果的工具调用。下面的例子让第一个进程在工具内部直接退出，再重新打开会话，取自 `examples/embed/sessions-interrupted.ts`：

<!-- snippet: examples/embed/sessions-interrupted.ts#reopen -->
```ts
const agent = await open(dataDir, [
	(request) => {
		const result = request.messages.findLast((message) => message.role === "toolResult");
		return `I do not know whether the transfer went through. The tool reported: "${result ? messageText(result) : "nothing"}"`;
	},
]);
// Opening only reads the file. The log still ends with a tool call that has no result.
console.log(`after opening: ${agent.messages.map((message) => message.role).join(", ")}`);

// The next run first gives that call an error result, so the model learns the outcome is
// unknown. The tool is not run again.
for await (const event of agent.prompt("Did the transfer go through?")) {
	if (event.type === "text_delta") process.stdout.write(event.delta);
}
console.log();
console.log(`after the run: ${agent.messages.map((message) => message.role).join(", ")}`);
```

`open()` 是示例里的函数，做的事和本页开头的 `openSession()` 一样，并用剧本里的回复构造 Agent。输出：

```text
first process exited with code 1
after opening: system, user, assistant
I do not know whether the transfer went through. The tool reported: "Execution status unknown after interruption. Check for side effects before retrying."
after the run: system, user, assistant, toolResult, user, assistant
```

规则是：

- **打开会话只读文件，不做任何修补。** 这时 `agent.messages` 的最后一条是那次没有结果的调用。
- **下一次提问（或续跑）开始时，内核先给这些调用各补一条错误结果**，文字是 `Execution status unknown after interruption. Check for side effects before retrying.`，然后才处理新的输入。
- **内核不会自动重新执行这些工具。** 它不知道退出之前副作用发生了没有。上面的文字是给模型的提示，让它有机会先核对实际状态再决定要不要重做；模型是否这样做没有保证。会产生副作用的工具最好做成可以安全重复调用的，或者提供一个查询状态的工具。

文件的最后一行如果只写了一半（进程在写入中途退出），打开时会跳过这一行，后续的写入从新的一行开始。

## 出错时

| 情况 | 表现 |
|---|---|
| 会话文件的第一行不是合法的文件头，或者当前分支上的条目链断了 | `repo.open()` 抛出 `SessionError`，`code` 是 `"invalid_session"` |
| 某一行是合法的 JSON 对象，但缺少条目必须有的字段（没有 `id` 或 `timestamp`、`parentId` 不对、消息条目里没有消息） | `SessionError`，`code` 是 `"invalid_entry"` |
| 某一行根本不是 JSON，或者不是一个带 `type` 的对象 | 不报错，这一行被跳过。如果被跳过的行正好在当前分支上，后面的条目找不到上一个条目，结果是上面的 `"invalid_session"` |
| 要打开或删除的会话没有文件路径；`navigate()` 的目标条目不存在 | `SessionError`，`code` 是 `"not_found"` |
| `fork()` 的切分点不合法（默认要求是一条用户消息） | `SessionError`，`code` 是 `"invalid_fork_target"` |
| 运行中写入失败（例如磁盘已满、目录没有写权限） | 存储抛出的错误原样从读事件的 `for await` 抛出，见[出错时](errors.md) |

## 自己实现存储

会话不一定存成文件。`SessionRecorder` 可以包住任何实现了 `SessionStore` 接口的对象，例如数据库里的一张表。这个接口有八个方法，写法和要遵守的约定见[自选部件](compose.md)。只是想换存储位置的话，不需要替换内核的会话日志，实现 `SessionStore` 并照常传 `session` 就可以。

## 相关

- [重试与压缩](reliability.md)
- [运行控制](control.md)
- [自选部件](compose.md)
- [标准组合](standard-assembly.md)
- [包索引](../reference/packages.md)
