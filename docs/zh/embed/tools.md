# 自定义工具

工具是模型用来做事的手段：查数据、改文件、调用你的业务接口。这一页讲怎样写一个工具并交给 Agent：它的形状、参数怎么声明和校验、返回值怎么构造、怎样报告进度和响应取消、一批调用怎样并发，以及怎样使用现成的文件和命令工具。

一个工具是一个普通对象，类型是内核导出的 `Tool`。下面这个工具列出全部便签，取自便签助手示例 `examples/embed/notes.ts`。它用到的导入是：

```ts
import { errorResult, type Tool, textResult } from "@yophon/tau-kernel";
import type {} from "@yophon/tau-permissions";
```

第二行不导入任何值，它的作用是让 `Tool` 类型认识 `risk` 字段，原因见[风险标记](#风险标记)。片段里的 `store` 和 `format()` 属于示例自己：`store` 是保存便签的对象，`format()` 把便签排成每行一条的文字。

<!-- snippet: examples/embed/notes.ts#tool-basic -->
```ts
const listNotes: Tool = {
	name: "list_notes",
	description: "List every note with its id.",
	// `parameters` is a JSON Schema object. A tool without arguments still declares an empty one.
	parameters: { type: "object", properties: {} },
	// Read-only, so "low": the default policy runs low-risk calls without asking.
	risk: "low",
	async execute() {
		const notes = store.all();
		// textResult() builds the result the model reads.
		return textResult(notes.length > 0 ? format(notes) : "There are no notes.");
	},
};
```

把它放进 `AgentOptions.tools`，模型就可以调用它：

```ts
const agent = new Agent({ platform, model, transport, tools: [listNotes] });
```

一个可以直接运行的最小例子见[快速开始](../guide/quickstart.md)。

## 工具的形状

| 字段 | 必填 | 含义 |
|---|---|---|
| `name` | 是 | 工具名，模型按这个名字调用。`tools` 里重名时后一个覆盖前一个，扩展注册的工具覆盖 `tools` 里同名的工具 |
| `description` | 是 | 给模型看的说明。模型根据它决定什么时候用这个工具 |
| `parameters` | 是 | 参数的 JSON Schema，必须是一个对象。没有参数时写 `{ type: "object", properties: {} }` |
| `execute` | 是 | 执行函数，见下 |
| `executionMode` | 否 | 写 `"sequential"` 表示这个工具不能和别的调用同时运行，见[并发与顺序](#并发与顺序) |
| `risk` | 否 | 风险标记，由权限包添加，见[风险标记](#风险标记) |

`execute` 的签名：

<!-- excerpt: packages/kernel/src/tools.ts -->
```ts
execute(
	args: Record<string, unknown>,
	signal?: TauAbortSignal,
	onUpdate?: (partialOutput: string, stream?: ToolUpdateStream) => void,
	ctx?: ExtensionToolContext,
): Promise<ToolResult>;
```

| 参数 | 含义 |
|---|---|
| `args` | 模型给的参数，已经按 `parameters` 校验过。它是一份副本，改它不影响别处 |
| `signal` | 取消信号。运行被取消或这次调用超时时触发 |
| `onUpdate` | 报告进度的回调 |
| `ctx` | 这次调用的上下文：当前的消息（`ctx.messages`）、取消信号（`ctx.signal`）、调用其他工具的函数（`ctx.executeTool`）。Agent 接了扩展注册表时还有写会话的入口（`ctx.writer`）和登记后台任务的入口（`ctx.tasks`）；没有注册表的 Agent 上这两项是 `undefined`，类型上它们也都是可选的，用之前要判断。普通工具很少用到 `ctx`，它主要服务于扩展注册的工具，见[写会话](../extensions/session-writes.md)和[后台任务](../extensions/background-tasks.md) |

`Tool` 还有一些控制工具怎样向模型展示的字段（`exposure`、`namespace`、`promptSnippet` 等），见[注册工具和命令](../extensions/tools-and-commands.md)。

构造 Agent 时，`parameters` 不是对象的工具会让构造函数抛出 `TauError("invalid_tool")`。

## 参数

`parameters` 用 JSON Schema 描述参数。下面的工具有一个必填的字符串参数：

<!-- snippet: examples/embed/notes.ts#tool-risk -->
```ts
const deleteNote: Tool = {
	name: "delete_note",
	description: "Delete one note by its id.",
	parameters: {
		type: "object",
		properties: { id: { type: "string", description: "The note id, e.g. n2" } },
		required: ["id"],
	},
	// Destructive, so "high": in the default (supervised) mode the user is asked before it runs.
	// A tool that declares no risk counts as "medium", which is also asked about.
	risk: "high",
	async execute(args) {
		// The arguments were already checked against `parameters`, so `id` is a string here.
		const id = String(args.id);
		// errorResult() reports a failure without throwing: the model reads the text and can try again.
		if (!store.delete(id)) return errorResult(`There is no note with id ${id}.`);
		return textResult(`Deleted ${id}.`);
	},
};
```

**校验由内核做，在 `execute` 之前。** 模型给的参数不符合 `parameters` 时，`execute` 不会被调用，模型收到一条说明哪里不对的错误结果，可以改正后重新调用。内核只实现了 JSON Schema 的一个子集：

| 检查 | 不检查 |
|---|---|
| `type`（包括类型数组）、`properties`、`required`、`enum`、`items` | 其余关键字，例如 `minimum`、`pattern`、`format`、`additionalProperties`。这些可以写，模型能看到，但内核不据此拒绝调用 |

两个关键字的检查比标准简单：`enum` 用严格相等（`===`）比较，所以只适合列举字符串、数字、布尔值这类基本值；`items` 只支持给一个 Schema（数组的每个元素都按它检查），不支持按位置给一组 Schema。`properties` 里没有列出的多余属性会被放行。需要更严格的检查时，在 `execute` 里自己做。

模型给的参数连 JSON 都不是的时候（例如输出被截断），调用同样不会执行，错误文字是 `Invalid arguments for tool "<工具名>": <解析错误>`。

`args` 的类型是 `Record<string, unknown>`，取值时要自己转换。内核导出两个小函数：`requireString(args, key)` 返回字符串，缺失或为空字符串时抛错；`optionalNumber(args, key)` 在参数缺失（`undefined` 或 `null`）时返回 `undefined`，给了但不是有限数字时抛错。

## 返回值

`execute` 返回一个 `ToolResult`。多数情况用两个辅助函数构造：

| 函数 | 结果 |
|---|---|
| `textResult(text, details?)` | 一段文字的成功结果 |
| `errorResult(message)` | 一段文字的错误结果（`isError: true`） |
| `toolResultText(result)` | 反方向：把一个结果的 `content` 取成文字，宿主打印结果时用 |

`ToolResult` 的全部字段：

| 字段 | 含义 |
|---|---|
| `content` | 模型看到的内容：一组文字块 `{ type: "text", text }` 和图片块 `{ type: "image", data, mimeType }`（`data` 是 base64） |
| `details` | 给宿主的结构化数据：出现在宿主的 `tool_result` 事件里，并随结果保存在会话里，用于日志和界面。不发给模型。必须能序列化成 JSON |
| `isError` | 为 `true` 表示这个结果是一次失败。宿主的 `tool_result` 事件和会话记录里都带着这个标记。发给模型时，Anthropic 和 Gemini 两种协议会带上失败标记，OpenAI 的两种协议只发送 `content`。所以要让模型知道失败了，`content` 的文字本身要说清楚 |
| `terminate` | 为 `true` 时，这一批调用之后不再为了把工具结果交给模型而发下一次请求，运行就此结束。只有这一批的每个结果都设置了它才生效。如果这时有排队的插话或后续消息，或者有扩展要求继续，运行仍然会接着走 |
| `usage` | 工具自己调用模型产生的用量（例如工具内部运行了另一个 Agent）。计入会话总用量 |
| `structuredContent` | 给程序读的结果，配合工具上的 `outputSchema`（描述它的 JSON Schema）使用。读它的是通过 `ctx.executeTool()` 调用这个工具的其他工具，以及扩展的 `tool_result` 处理器。不发给模型，一般的工具不需要它 |

三个都能放数据的字段可以这样记：`content` 给模型，`details` 给宿主的界面和日志，`structuredContent` 给调用这个工具的其他代码。

下面三个工具分别演示写全的结果、抛出错误和 `terminate`，取自 `examples/embed/tools-results.ts`：

<!-- snippet: examples/embed/tools-results.ts#results -->
```ts
const lookupOrder: Tool = {
	name: "lookup_order",
	description: "Look up an order by its number.",
	parameters: {
		type: "object",
		properties: {
			number: { type: "integer", description: "The order number" },
			format: { type: "string", enum: ["short", "full"] },
		},
		required: ["number"],
	},
	async execute(args): Promise<ToolResult> {
		const order = ORDERS.get(Number(args.number));
		// A failure the model can act on: an error result. The run goes on and the model reads the text.
		if (!order) return errorResult(`There is no order ${args.number}.`);
		// The result written out. `content` is what the model reads; `details` stays with the result
		// for the host's logs and UI and is never sent to the model.
		return {
			content: [{ type: "text", text: `Order ${args.number}: ${order.item}, ${order.status}.` }],
			details: { carrier: order.carrier },
		};
	},
};

const checkStock: Tool = {
	name: "check_stock",
	description: "Check how many of an item are in stock.",
	parameters: { type: "object", properties: { item: { type: "string" } }, required: ["item"] },
	async execute(args) {
		// requireString() throws when the argument is missing or empty. Whatever execute throws
		// becomes an error result carrying the error's message: the run does not fail.
		const item = requireString(args, "item");
		throw new Error(`The warehouse service did not answer for "${item}".`);
	},
};

const handOff: Tool = {
	name: "hand_off",
	description: "Hand the conversation to a human agent.",
	parameters: { type: "object", properties: {} },
	// `terminate` asks the run to end after this batch of calls, without another model request.
	// It takes effect only when every result of the batch sets it.
	execute: async () => ({ ...textResult("A human agent takes over from here."), terminate: true }),
};
```

让模型在一次回复里发出五个调用（其中一个参数不合法，一个调用了不存在的工具），再调用 `hand_off`，得到：

```text
[lookup_order ok] Order 12: desk lamp, shipped.  details: {"carrier":"DHL"}
[lookup_order error] There is no order 99.
[lookup_order error] Invalid arguments for lookup_order: number: expected integer, got string; format: must be one of "short", "full"
[check_stock error] The warehouse service did not answer for "desk lamp".
[refund_order error] Unknown tool: refund_order
[hand_off ok] A human agent takes over from here.
model requests: 2, last message: toolResult
```

从输出可以读出几条规则：

- **报告失败有两种方式，效果相同。** 返回 `errorResult()`，或者直接抛出错误：`execute` 抛出的任何错误都会变成一条错误结果，文字是错误的 `message`。两种情况下运行都继续，模型读到这段文字后可以换一种做法。工具的失败不会让 `agent.prompt()` 抛出异常。
- **参数不合法和工具不存在由内核回答。** 参数不符合 `parameters` 时文字是 `Invalid arguments for <工具名>: <问题列表>`，工具不存在时是 `Unknown tool: <工具名>`。
- **`terminate` 结束了运行。** 模型只被请求了两次，对话的最后一条消息是工具结果。
- 返回的对象没有 `content` 数组时，模型收到的是 `Tool <工具名> returned an invalid result (expected { content })`。返回的是 `{ output: "…" }` 这种写法时文字不同，以 `Tool <工具名> returned { output }` 开头，后面给出正确的形状。

结果在记入会话时会被复制成 JSON 并冻结。工具返回之后再修改自己持有的那个对象，不会改变已经记录的内容。

## 报告进度与响应取消

耗时较长的工具应该做两件事：通过 `onUpdate` 报告进度，并在 `signal` 触发后尽快返回。

<!-- snippet: examples/embed/notes.ts#tool-progress -->
```ts
const searchNotes: Tool = {
	name: "search_notes",
	description: "Find the notes whose text contains a word.",
	parameters: {
		type: "object",
		properties: { query: { type: "string", description: "Word to look for, case-insensitive" } },
		required: ["query"],
	},
	risk: "low",
	// The second argument fires when the run is cancelled; the third reports progress to the host.
	async execute(args, signal, onUpdate) {
		const query = String(args.query).toLowerCase();
		const notes = store.all();
		const matches: Note[] = [];
		for (const [index, note] of notes.entries()) {
			await pause(10);
			// Check the signal wherever the work can stop. What the tool returns is still recorded as
			// its result, so say that it was cancelled.
			if (signal?.aborted) return errorResult(`Search cancelled after ${index} of ${notes.length} notes.`);
			if (note.text.toLowerCase().includes(query)) matches.push(note);
			// The host receives this as a tool_update event. It is display only: the model never sees it.
			onUpdate?.(`searched ${index + 1} of ${notes.length} notes`);
		}
		if (matches.length === 0) return textResult(`No note mentions "${query}".`);
		// The optional second argument is `details`: structured data kept with the result for logs
		// and UIs, not sent to the model.
		return textResult(format(matches), { matches: matches.map((note) => note.id) });
	},
};
```

**进度。** 每次调用 `onUpdate(text)`，宿主就收到一个 `tool_update` 事件，`partialOutput` 是你传的文字。进度只用于显示，模型看不到，也不写进会话。第二个参数可以是 `"stdout"` 或 `"stderr"`，供执行命令的工具区分两路输出。

**取消。** 用户取消运行（宿主调用 `agent.abort()`）时，`signal` 触发。内核不能强行停止一段正在执行的 JavaScript，所以：

- 工具需要自己检查 `signal.aborted`，或用 `signal.addEventListener("abort", …)` 监听，然后尽快返回。
- 取消之后工具返回的内容仍然作为它的结果记入会话，所以最好返回一条说明“做到哪一步被取消”的错误结果。
- 运行要等到正在执行的工具全部返回才算结束。不响应取消的工具会让取消迟迟不生效。
- 同一批里还没有开始执行的调用不会再执行。它们的结果一般是 `Operation aborted`；取消时正在等待审批的那个调用，结果是 `Denied by policy: approval cancelled (…)`；取消之前已经被拒绝的调用保持原来的错误结果。

`signal` 的类型是 `TauAbortSignal`。它的形状和标准的 `AbortSignal` 一样（`aborted`、`reason`、`addEventListener`、`removeEventListener`），但不保证是 `AbortSignal` 的实例，因此不要把它直接传给要求真正 `AbortSignal` 的接口，例如 Node.js 的 `fetch` 或 `readline`。在 Node.js 和浏览器里可以自己建一个 `AbortController`，在 `signal` 触发时调用它的 `abort()`。

## 并发与顺序

模型在一次回复里可以发出多个工具调用。每个调用都要经过检查（校验参数，让扩展决定是否放行，审批就在这里）、执行、记录结果三件事。默认的并行模式下，一批里有两个以上的调用时，这三件事是整批分阶段做的：

1. **检查**，按模型给出的顺序逐个进行。逐个进行是为了让审批提示一次只出现一个。
2. **执行**：通过检查的调用同时开始。
3. **记录**，按模型给出的顺序：即使后面的调用先完成，结果也按原来的顺序写进会话并交给宿主。

逐个执行的模式下（怎样开启见下文的表），内核对一个调用做完检查、执行、记录，再处理下一个。两种模式下，审批提示都是一次只出现一个，结果的顺序也都和模型给出的顺序一致。

所以默认情况下，你的工具可能和同一批里的其他调用同时运行，包括对同一个工具的另一次调用。下面的工具用不同的耗时保存文件，取自 `examples/embed/tools-scheduling.ts`：

<!-- snippet: examples/embed/tools-scheduling.ts#tool -->
```ts
const saveFile: Tool = {
	name: "save_file",
	description: "Save a file. Takes a while.",
	parameters: {
		type: "object",
		properties: { file: { type: "string" }, ms: { type: "number", description: "How long the save takes" } },
		required: ["file", "ms"],
	},
	async execute(args, signal) {
		console.log(`  start ${args.file} (${args.ms} ms)`);
		await pause(Number(args.ms), signal);
		console.log(`  end   ${args.file} (${args.ms} ms)`);
		// A timeout fires the call's own signal. Whatever the tool returns after that, the recorded
		// result is the timeout error.
		if (signal?.aborted) return errorResult("stopped");
		return textResult(`saved ${args.file}`);
	},
};
```

让模型一次发出三个调用（`a.txt` 耗时 90 毫秒、`b.txt` 耗时 10 毫秒、`a.txt` 耗时 40 毫秒），在几种设置下各运行一遍：

<!-- snippet: examples/embed/tools-scheduling.ts#scheduling -->
```ts
// Default: the calls of one reply start together. The results are still recorded in call order.
await run("parallel (default)", {});

// At most this many calls of a batch run at once; the rest wait in call order.
await run("maxConcurrency: 1", { toolScheduling: { maxConcurrency: 1 } });

// Calls that return the same key run one at a time, in call order. Others stay parallel.
await run("resourceKey: one save per file", {
	toolScheduling: { resourceKey: (_toolName, args) => String(args.file) },
});

// Each execution gets this long. Then its signal fires, and once the tool has returned its result
// is replaced by a timeout error. Needs Platform.sleep, which the default platform has.
await run("timeoutMs: 60", { toolScheduling: { timeoutMs: 60 } });

// The whole agent runs tools one at a time.
await run('toolExecution: "sequential"', { toolExecution: "sequential" });

// One tool asks for it: a batch that contains a call to such a tool runs one call at a time.
await run('executionMode: "sequential" on the tool', {}, { ...saveFile, executionMode: "sequential" });
```

`run()` 是示例里的辅助函数，它用给定的选项建一个 Agent，让模型发出上面那三个调用。六种设置下的开始、结束顺序和最终结果：

```text
parallel (default)
  start a.txt (90 ms)
  start b.txt (10 ms)
  start a.txt (40 ms)
  end   b.txt (10 ms)
  end   a.txt (40 ms)
  end   a.txt (90 ms)
  results: saved a.txt | saved b.txt | saved a.txt
maxConcurrency: 1
  start a.txt (90 ms)
  end   a.txt (90 ms)
  start b.txt (10 ms)
  end   b.txt (10 ms)
  start a.txt (40 ms)
  end   a.txt (40 ms)
  results: saved a.txt | saved b.txt | saved a.txt
resourceKey: one save per file
  start a.txt (90 ms)
  start b.txt (10 ms)
  end   b.txt (10 ms)
  end   a.txt (90 ms)
  start a.txt (40 ms)
  end   a.txt (40 ms)
  results: saved a.txt | saved b.txt | saved a.txt
timeoutMs: 60
  start a.txt (90 ms)
  start b.txt (10 ms)
  start a.txt (40 ms)
  end   b.txt (10 ms)
  end   a.txt (40 ms)
  end   a.txt (90 ms)
  results: Tool save_file timed out after 60 ms | saved b.txt | saved a.txt
toolExecution: "sequential"
  start a.txt (90 ms)
  end   a.txt (90 ms)
  start b.txt (10 ms)
  end   b.txt (10 ms)
  start a.txt (40 ms)
  end   a.txt (40 ms)
  results: saved a.txt | saved b.txt | saved a.txt
executionMode: "sequential" on the tool
  start a.txt (90 ms)
  end   a.txt (90 ms)
  start b.txt (10 ms)
  end   b.txt (10 ms)
  start a.txt (40 ms)
  end   a.txt (40 ms)
  results: saved a.txt | saved b.txt | saved a.txt
```

限制并发的手段有三层：

| 手段 | 写在哪里 | 效果 |
|---|---|---|
| `toolExecution: "sequential"` | `AgentOptions` | 这个 Agent 的所有工具调用都逐个执行。默认是 `"parallel"` |
| `executionMode: "sequential"` | 工具上 | 一批调用里只要有一个调用了这样的工具，整批就逐个执行 |
| `toolScheduling` | `AgentOptions` | 在并行的前提下加限制，见下表 |

`toolScheduling` 有四个字段，都可以不写：

| 字段 | 作用 |
|---|---|
| `maxConcurrency` | 一批调用里最多同时执行多少个（正整数）。超出的按顺序等待 |
| `resourceKey(toolName, args)` | 返回一个字符串作为这次调用的资源键。同一批里键相同的调用按顺序逐个执行，键不同或返回 `undefined` 的照常并行。适合“同一个文件不能同时写”这类约束 |
| `timeoutMs` | 每次执行的时限（毫秒）。到时间后这次调用的 `signal` 触发；等工具返回之后，它的结果被换成 `Tool <工具名> timed out after <N> ms`。不影响同一批的其他调用。需要平台提供 `sleep`，`defaultPlatform()` 有 |
| `maxPendingUpdates` | 宿主还没有读走的 `tool_update` 事件最多保留多少条（正整数）。超出时丢弃最旧的进度，工具结果不会被丢 |

超时和取消一样是协作式的：不理会 `signal` 的工具会一直占着它的并发名额和资源键，直到自己返回。字段的值不合法时（例如 `maxConcurrency: 0`，或者平台没有 `sleep` 却设置了 `timeoutMs`），构造 Agent 时抛出 `TauError("invalid_options")`。

## 风险标记

工具上的 `risk` 字段声明这个工具的风险：`"low"`、`"medium"` 或 `"high"`。审批扩展用它决定一次调用是直接执行、先问用户还是拒绝，见[审批](approvals.md)。上面的 `delete_note` 声明了 `"high"`，`list_notes` 声明了 `"low"`。

关于这个字段有三点要知道：

- **它不是内核的字段。** `risk` 由权限包 `@yophon/tau-permissions` 通过 TypeScript 的声明合并加到 `Tool` 类型上。在一个只导入了内核的文件里写 `risk`，会得到类型错误 `TS2353: … 'risk' does not exist in type 'Tool'`。在程序的任意一个文件里加一行只导入类型的语句就可以解决：

  ```ts
  import type {} from "@yophon/tau-permissions";
  ```

  程序里已经导入了 `@yophon/tau-permissions`、`@yophon/tau-tools` 或 `@yophon/tau-assembly` 的话，不需要这一行。
- **不装审批扩展时它不起作用。** 只构造 `Agent` 而没有审批时，不管 `risk` 写什么，调用都不经询问地执行。
- **你自己的工具不写就是 `"medium"`。** 默认的权限策略先按工具名判断：`@yophon/tau-tools` 里的工具它都认识，不看它们的 `risk`。它不认识的工具（也就是你写的工具）才读 `risk`，没写时按中风险处理，而默认档位下中风险的调用要先问用户。所以只读的自定义工具应当明确写 `risk: "low"`，否则每次调用都会触发审批。

## 现成的工具包

`@yophon/tau-tools` 提供一组现成的编码工具。它们不直接访问文件系统和进程，而是通过宿主给的**能力**工作。在 Node.js 上，能力的实现来自 `@yophon/tau-host-node`。下面的片段取自 `examples/embed/tools-coding.ts`，其中 `workspace` 是一个目录的绝对路径：模型给的相对路径（例如 `notes.txt`）相对这个目录解析，命令也在这个目录里执行。

<!-- snippet: examples/embed/tools-coding.ts#coding-tools -->
```ts
// The tools work through capabilities the host provides. On Node they come from host-node: a
// FileSystem rooted at a directory (relative paths resolve against it) and a Shell.
const fs = new NodeFileSystem(workspace);
const shell = new NodeShell(workspace);

// Which tools you get follows from what you pass. A file system gives read, grep, find, ls, write,
// edit and apply_patch; a shell adds bash. `readOnly` leaves out everything that changes something.
const everything = createCodingTools({ fs, shell });
const readOnly = createCodingTools({ fs, shell }, { readOnly: true });
```

<!-- snippet: examples/embed/tools-coding.ts#use -->
```ts
const agent = new Agent({
	model: { id: "scripted" },
	transport: scriptedTransport([
		{ toolCalls: [{ name: "read", arguments: { path: "notes.txt" } }] },
		"The note says to ship the release on Friday.",
	]),
	// A bare Agent has no approval step: every call runs. Give it only the tools it may use
	// unasked, or install the approval step before adding write, edit or bash.
	tools: readOnly,
});
```

示例先打印两组工具的名字，再让模型读一个文件：

```text
fs + shell: read, grep, find, ls, write, edit, apply_patch, bash
read only:  read, grep, find, ls
[tool] read({"path":"notes.txt"})
[tool result] 1	Ship the release on Friday.
The note says to ship the release on Friday.
```

给了哪些能力，就得到哪些工具：

| 传入的能力 | 得到的工具 |
|---|---|
| `fs`（文件系统） | `read`、`grep`、`find`、`ls`，以及 `write`、`edit`、`apply_patch` |
| `shell` | `bash` |
| `shell` 加 `background` | 另有 `task_stop`，并且 `bash` 可以把命令放到后台 |
| `shell` 加 `powershell` | 另有 `powershell` |
| `images`（图片处理） | 不增加工具；`read` 读图片时用它缩小图片 |

`background` 和 `powershell` 要和 `shell` 一起给，单独给时抛出 `TauError("invalid_options")`。

第二个参数的 `readOnly: true` 去掉所有会改动东西的工具，只留下 `read`、`grep`、`find`、`ls`。只想要其中几个工具时，用各自的工厂函数，例如 `createReadTool(fs)`、`createBashTool(shell)`。

这些工具能读写文件、执行任意命令。**在给 Agent 加上 `write`、`edit`、`apply_patch`、`bash` 之前，先装上[审批](approvals.md)。** 默认的权限策略按工具名认识它们：读类工具是低风险，写文件和执行命令是中风险，写入 `.git`、`.env` 这类受保护的路径和 `rm -rf` 这类危险命令是高风险。完整的清单见 [CLI 的权限页](../cli/permissions.md#保护路径与危险命令)。

在浏览器里，文件系统能力来自 `@yophon/tau-host-browser`，没有 Shell，见[浏览器](../platforms/browser.md)。

## 相关

- [审批](approvals.md)
- [运行控制](control.md)
- [注册工具和命令](../extensions/tools-and-commands.md)
- [事件总表](../reference/events.md)
- [错误码](../reference/errors.md)
