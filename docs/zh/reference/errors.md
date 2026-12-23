# 错误码

这一页列出内核的 `TauError` 的全部错误码，说明每个码是什么操作抛的、调用方该怎么处理；后面几节是模型请求失败时的错误信息、工具调用被拒绝时的文字和其他错误类。需要按错误类型分支处理，或者在日志里看到一个不认识的 `code` 时查这一页。

`TauError` 带一个字符串 `code`，判断时比较 `code`，不要匹配 `message` 的文字。下面的片段让一次提问超过轮次上限，接住错误后接着跑完：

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

`TauError` 从 `@yophon/tau-kernel` 引入。`newAgent(回复脚本, 选项)` 是示例文件里的辅助函数：它用 `scriptedTransport`（按脚本回答的假模型）和一个叫 `crawl` 的工具创建 `Agent`，这里多传了 `maxTurnsPerPrompt: 2`。`crawlDocs` 是“调用一次 `crawl`”的回复，`transcript` 把对话打印成一行；完整文件是 [`examples/embed/control-runs.ts`](../../../examples/embed/control-runs.ts)，可以直接 `node` 运行。

先分清两类失败，它们到达宿主的方式不同：

- **模型请求失败**（网络不通、服务返回 4xx/5xx、流中断、无数据超时）不会从 `prompt()` 抛出。它变成一条 `stopReason` 为 `"error"` 的模型回复写进会话，运行正常结束。宿主在读事件的循环里记下最后一个 `assistant_message`，事件流读完之后看它的 `stopReason`。见下文“模型请求失败时的错误信息”和[失败时怎么办](../embed/errors.md)。
- **用法错误和运行限制**（Agent 正忙、超过轮次上限、选项不合法）由被调用的方法抛出 `TauError`，异步方法表现为返回的 Promise 被拒绝。

这一页不覆盖全部错误类。MCP 客户端（`McpError`、`McpTimeoutError` 等）和客户端协议（`JsonRpcError`）有自己的错误类，其中的 `code` 是 JSON-RPC 的数字错误码或者根本没有 `code`；个别辅助函数（比如 `decodeBase64`）抛出普通的 `Error`。

## `TauError` 的错误码

`TauError` 定义在 [`errors.ts`](../../../packages/kernel/src/errors.ts)，`code` 的类型是 `TauErrorCode`，一共 20 个取值。

| 错误码 | 含义 | 什么操作会抛 | 调用方怎么办 |
|---|---|---|---|
| `platform_missing` | 运行环境缺少内核需要的全局对象 | `defaultPlatform()`：环境里没有 `fetch` 或 `TextDecoder` | 自己提供一个 `Platform`，或者用对应环境的适配器包。见[平台支持](../platforms/support.md) |
| `http_error` | 模型服务返回了非 2xx 状态 | 模型通道。实际类型是 `HttpError`，多出 `status` 和 `bodyText` 两个字段 | 不会从 `prompt()` 抛出，见下文。401/403 检查密钥。会不会自动重试由重试扩展按错误内容判断，不是按状态码一概而论：限流的 429 和 5xx 会重试，额度用尽的 429 不会 |
| `network_error` | 请求没有发出去或连接失败 | 模型通道（`Network request failed: …`）；小程序适配器（`wx.request failed: …`） | 同上。`message` 末尾带底层原因，比如连接被拒绝 |
| `stream_error` | 响应流中断、提前结束或内容不合规 | 模型通道（流在结束标记之前断开、服务端在流里报错、响应没有正文）；内核在流结束却没有最终消息时，以及通道在流里抛出的不是 `TauError` 时；`scriptedTransport` 的 `{ error }` 回复 | 同上。是否重试也看错误文字：`Stream ended without finish_reason` 这类中断会重试，`Response has no body stream` 不会 |
| `timeout` | 等待超过了时限 | 模型通道的停滞检测（默认 120 秒没有收到数据，`… timed out: no data for 120000ms`）；工具执行超过 `toolScheduling.timeoutMs` 时，作为该调用取消信号的原因；`registry.close()` 等待后台任务或清理超过期限时，记在报告的 `errors` 里；`registry.unload(name, { drainDeadline })` 等这个扩展的后台任务超过期限时，交给错误接收器（事件名 `extension_unload`） | 模型请求超时同 `network_error`。工具超时只是触发那个调用的取消信号，内核仍然等工具的 `execute` 退出，退出之后这个调用得到一条出错的结果。不理会取消信号的工具会一直占着执行名额 |
| `aborted` | 操作被取消 | 取消信号触发后：模型通道（`Request aborted`）、`Platform.sleep`（`Sleep aborted`）、`compaction.compact()`（`Compaction aborted`） | 通常不用处理：取消一次运行不会让 `prompt()` 抛出，运行以 `agent_settled.aborted === true` 结束。自己调用的 `sleep` 或 `compact` 要捕获它 |
| `max_turns` | 一次提问用完了轮次上限还没结束 | `agent.prompt()`、`agent.resume()`、`runLoop()`，在设置了 `maxTurnsPerPrompt`（`runLoop` 是 `maxTurns`）时 | 从 `for await` 捕获。上限之前的消息都在会话里。上限是构造 `Agent` 时定的，之后改不了；`agent.resume()` 不加新消息，从现有对话接着跑，轮次重新从零计数 |
| `no_host` | 扩展调用了一个需要 Agent 或宿主配合的动作，而对方不在 | 注册表上还没有创建 Agent 时调用 `api.sendMessage()`、`api.appendEntry()`、`api.setModel()` 等动作（`sendMessage() requires a host that provides this action`）；Agent 空闲时调用 `api.sendUserMessage()`，而宿主没有提供 `submitPrompt` | 宿主用 `registry.attachHostActions({ submitPrompt, resumeTurn })` 提供这两个动作，或者扩展改在处理器里用 `ctx.writer`。空闲时调用 `sendMessage(消息, { triggerTurn: true })`（或 `trySendMessage`）而宿主没有提供 `resumeTurn` 不会抛错：消息照常写入，不启动运行，一条 `no_host` 错误交给宿主的错误接收器，说明宿主缺 `resumeTurn`。见[写会话](../extensions/session-writes.md) |
| `no_session` | 会话没有可用的 id | `ctx.sessionManager.ready()`（或 `agent.sessionManager().ready()`）被拒绝：会话存储报告的 id 是空字符串 | 检查宿主创建会话存储时给的 `id` |
| `busy` | 目标正被另一个操作占用 | 运行还没结束时再次调用 `agent.prompt()`（`prompt() while prompt holds the agent`）；运行中调用 `agent.appendMessage()`；另一个 `add()` 或 `unload()` 还没完成时调用 `registry.unload()`；`registry.handover()` 时 Agent 不空闲；一个注册表绑定第二个 Agent；`compaction.compact()` 时 Agent 正在运行 | 等当前操作结束再调用。要在运行中加入消息用 `agent.steer()` 或 `agent.followUp()`。见[取消与插话](../embed/control.md)。注意 `registry.add()` 在同样的情况下不抛出：它正常返回，返回值的 `errors` 里每个扩展各有一条 `code` 为 `busy` 的错误 |
| `unsupported` | 某个可替换的部件不支持被要求的功能 | 模型请求事件（`before_provider_headers` 等）有处理器，而被包装的模型通道没有声明支持，这时错误出在请求过程里，成为一条出错的模型回复，不从 `prompt()` 抛出；自定义会话日志缺少被用到的成员；自定义循环不接受插话或后续消息；轻量循环里调用需要会话日志的 `ctx` 方法；没有 Agent 上下文时请求压缩或摘要 | 换用支持该功能的部件，或者不使用这个功能。见[替换内核部件](../embed/compose.md) |
| `cancelled` | 扩展的处理器取消了这个操作，或者宿主丢掉了扩展排队的消息 | `compaction.compact()`：`session_before_compact` 的处理器返回了 `{ cancel: true }`；扩展用 `trySendMessage` 排队的消息被宿主用 `agent.clearQueue()` 取走，宿主没有用 `agent.appendMessage()` 把它写回会话就开始了下一次提问，这条消息的 `recorded` 以它被拒绝（同时交给错误接收器） | 压缩被取消时当作正常结果处理，不是故障。消息被丢掉时，扩展留着结果，之后补送，见[后台任务](../extensions/background-tasks.md#结果送不回去的情况) |
| `compaction_failed` | 压缩或摘要请求失败 | `compaction.compact()`（先触发 `session_compact_failed` 事件）；`completeText()` 这类对话之外的单次请求失败或被截断 | 手动压缩时提示用户。循环里自动发起的压缩失败不抛出：接近上限时的压缩失败，这一轮不压缩照常请求；上下文超限后的恢复压缩失败，这一轮不再重跑，运行以那条出错的回复结束 |
| `not_running` | 要插话或追加消息，但没有正在进行的运行 | Agent 空闲时调用 `agent.steer()`、`agent.followUp()`（`steer() needs a run in flight; nothing was queued. Start one with prompt()`）；调用时还在运行、等 `input` 处理器的过程中运行结束了也算 | 消息没有入队，改用 `agent.prompt()` 发送。见[取消与插话](../embed/control.md) |
| `invalid_response` | 模型服务返回了无法解析或不成立的内容 | `request()`（`@yophon/tau-ext-output`）的 `StructuredOutputError` 也用这个代码：次数用完，仍没有合格的答案。模型通道：流里的数据不是合法 JSON（`Failed to parse stream event: …`，OpenAI 兼容协议是 `Failed to parse stream chunk: …`）；Anthropic 和 OpenAI Responses 协议遇到不认识的结束原因。`runLoop()`：模型的一条回复里有两个编号相同的工具调用（`Invalid reply: duplicate tool call …`） | 模型通道的不会从 `prompt()` 抛出，见下文，多半是接口地址或协议选错了。`runLoop()` 的从 `for await` 抛出，那条回复不会交给 `append` |
| `invalid_tool` | 工具定义不合法 | `new Agent()`、`api.registerTool()`、`fixedTools()`：工具的 `parameters` 不是 JSON Schema 对象 | 修正工具定义。见[自定义工具](../embed/tools.md) |
| `invalid_options` | 传入的选项不合法 | 构造 `Agent` 时没有 `transport`；`hostContext` 的成员和内核成员重名（构造 `Agent` 或调用 `setHostContext()` 时抛出）；`runLoop()` 的 `maxTurns` 不合法，或 `tools` 不是 `fixedTools()` 的返回值；`runLoop()` 收到的历史里有工具调用缺结果（`Invalid history: missing tool result`）；`runLoop()`、`inspectHistory()` 收到的历史不成立：结果找不到对应的调用（`unpaired tool result`）、两个都还没有结果的调用用了同一个编号（`duplicate tool call`）；`toolScheduling` 取值不合法或需要 `Platform.sleep` 而平台没有；`createServiceKey()` 的名字为空；`createCodingTools()` 只给了 `background` 或 `powershell`、没给 `shell`；`assembly.createAgent()` 没有注册表可用，或者传入的注册表里没有这个标准组合的扩展；`registry.unload()` 的目标不存在或被别的扩展依赖；`registry.close()`、`registry.unload()` 的期限不是 Promise；`registry.handover()` 的回调返回了 Promise；`scriptedTransport` 的脚本写错 | 修正调用代码。`message` 说明了是哪个选项 |
| `invalid_extension` | 扩展注册了不合法的东西，或者扩展没能加载 | `ExtensionRegistry.load(exts, { strict: true })` 有扩展加载失败；`assembly.load()` 有必需的扩展加载失败；扩展声明依赖的扩展不存在；扩展和已加载的扩展同名；传进来的不是扩展，比如漏写了 `.extension`；`api.onDispose()` 收到的不是函数；`ctx.tasks.register(label, cancel)` 的 `label` 不是非空字符串，或者给了 `cancel` 却不是函数；`api.provide()` 没有给值；命令没有处理函数 | 修正扩展。不带 `strict` 时加载失败不抛出，记在 `registry.loadErrors` 里。`tool_call`、`before_tool_execution` 处理器返回了不合法的结果时内核内部也用这个码，但它不会抛给调用方：那次工具调用被拦下，错误交给宿主的错误接收器 |
| `stale_extension` | 用了一个已经失效的 `api` 或 `ctx` | 扩展把初始化时收到的 `api` 或某次处理器收到的 `ctx` 存了下来，在它失效之后继续使用 | 见表后的说明 |
| `invalid_state` | 当前状态做不了这个操作 | `agent.resume()` 时没有要回答的内容（`Nothing to resume: the conversation is empty or already answered`）；`scriptedTransport` 的脚本用完后还有请求；`registry.handover()` 的回调没有在这个注册表上恰好创建一个 Agent；写入压缩结果时，`firstKeptEntryId` 不在当前分支上；自定义循环在提问之外调用 `enterLoop()`；内核发现请求内容和会话日志不一致 | 前几种修正调用代码或测试脚本。最后一种是内核缺陷，请报告 |

`stale_extension` 的背景：`api` 和 `ctx` 都绑定在“这个注册表上的当前 Agent”上，不是永久有效的。四种情况会让存下来的引用失效：注册表被关闭或被新的注册表替换（比如重新加载扩展）；这个扩展被卸载；这个扩展初始化失败；宿主把注册表交接给了另一个 Agent（`registry.handover()`，宿主新建、恢复或分叉会话时会这样做，注册表和扩展都还在，只是换了 Agent）。`message` 会说明是哪一种。避免的办法是在处理器里只用这次调用收到的 `ctx`；其中的 `ctx.writer` 是写会话的入口，始终指向当前的 Agent。后台工作晚些才写时，用 `ctx.writer.trySendMessage`：写入端失效时它不抛 `stale_extension`，而是返回 `{ status: "stale" }`。见[写会话](../extensions/session-writes.md)和[处理器抛错](../extensions/handler-errors.md)。

## 模型请求失败时的错误信息

模型通道是一个函数：被调用时返回一个事件流，内核边读边产出事件。失败在哪一步发生，结果不同：

- **读取流的过程中抛错**，或者流结束了却没有最终消息：内核接住，转成一条出错的模型回复，`prompt()` 不抛出。下表讲的是这种情况。
- **通道函数被调用时直接抛错**，还没有返回流：异常原样从 `prompt()` 抛出，用户消息留在会话里；扩展在此之前收到带 `error` 的 `agent_end` 和 `agent_settled`。`@yophon/tau-providers` 的四种通道不会这样；`scriptedTransport` 的脚本用完或脚本里的函数抛错时属于这种。

| 位置 | 内容 |
|---|---|
| `assistant_message` 事件和会话里的那条消息 | `stopReason` 是 `"error"`（被取消时是 `"aborted"`），`errorMessage` 是错误的 `message` |
| 扩展的 `turn_end` 事件 | `event.failure` 是流里抛出的那个错误。抛出的是 `TauError` 时就是它本身；抛出的是别的东西时，内核把它包成一个 `code` 为 `stream_error` 的 `TauError`，原错误在 `cause` 里。服务端通过正常结束的流报告错误（最终消息自己标着 `stopReason: "error"`）时没有这个字段 |

宿主从事件流里只能拿到 `errorMessage` 字符串，拿不到错误对象。要按错误码统计，可以给注册表装追踪器（`registry.setTracer()`），每一轮的跨度上有 `errorCode`。`errorMessage` 常见的形状：

| `errorMessage` 的形状 | 来自 |
|---|---|
| `HTTP 401: {…响应体，最多 2000 个字符…}` | `HttpError`：服务返回了非 2xx 状态 |
| `Network request failed: fetch failed (ECONNREFUSED …)` | `network_error`：括号里是最内层的底层原因 |
| `Response stream timed out: no data for 120000ms` | `timeout`：停滞检测 |
| `Stream ended without finish_reason` 等 | `stream_error`：流提前结束 |
| `Failed to parse stream event: …`、`Failed to parse stream chunk: …` | `invalid_response` |

扩展要读错误对象，订阅 `turn_end`。下面是示意，把每次失败的分类打印出来：

```ts
import type { Extension } from "@yophon/tau-kernel";
import { classifyFailure } from "@yophon/tau-providers";

const failureLog: Extension = (api) => {
	api.on("turn_end", (event) => {
		if (!event.failure) return undefined;
		const verdict = classifyFailure(event.failure, event.message);
		console.log(event.failure.code, verdict.retryable, verdict.overflow, verdict.reason);
		return undefined;
	});
};
```

错误对象上有两层信息。`code`、`message`、`cause` 是内核的 `TauError` 自带的，`HttpError` 再多两个字段。`failureInfo` 是 `@yophon/tau-providers` 的模型通道附加上去的判断，内核不认识它：

```ts
class HttpError extends TauError {
	readonly status: number;
	readonly bodyText: string;
}

interface FailureInfo {
	overflow?: boolean; // the request ran out of context
	retryable?: boolean; // a transient failure worth repeating
	reason?: "rate_limit" | "overloaded" | "network" | "auth" | "billing";
	retryAfterMs?: number; // what the server asked to wait
}
```

`failure.failureInfo` 的字段都可能缺失。`classifyFailure(failure, message)` 把缺的按内置规则补齐（主要靠匹配错误文字），返回的 `overflow` 和 `retryable` 一定有值。重试扩展和压缩扩展就是靠它决定重试、压缩还是换模型。自己写模型通道时，用 `annotateFailure(error, info)` 附上判断；用 `await httpFailure(response)` 得到带 `Retry-After` 的 `HttpError`（它要读响应正文，所以是异步的）。

需要给用户看一条带底层原因的错误文字时，用内核的 `describeError(error)`。

## 工具结果里的拒绝文字

工具调用被拦下时不抛错，模型收到一条出错的工具结果，宿主在 `tool_result` 事件里看到 `result.isError === true`。

权限扩展（`@yophon/tau-permissions`）拦下的调用以 `Denied by policy:` 开头：

| 文字 | 情况 |
|---|---|
| `Denied by policy: <原因>` | 策略直接拒绝：命中了拒绝规则，或者当前档位不允许这个风险等级的调用 |
| `Denied by policy: approval required (<原因>), but no approval handler is available. Only the host can change this: give the approval step an ask handler, declare what the tool changes (effects), or use a more permissive mode.` | 需要审批，但宿主没有提供 `ask`，也没有界面可问 |
| `Denied by policy: approval required (<原因>), and <说明>` | 需要审批，而当前档位不允许询问（`ci` 档位的说明是 `ci mode never asks`） |
| `Denied by policy: approval declined (<原因>)` | 问了，用户拒绝 |
| `Denied by policy: approval cancelled (<原因>)` | 审批提示还挂着时运行被取消，没有人回答 |
| `Denied by policy: approval failed (<错误文字>)` | `ask` 自己抛了错 |
| `Denied by policy: approval required (<原因>), but no approval handler is available` | 子 Agent 的调用被上级的策略要求审批，而子 Agent 自己没有审批步骤 |

`<原因>` 是策略给的说明，比如 `Bash(rm *) (deny rule in settings.json)`；没有说明时是 `medium-risk tool call in supervised mode` 这样的“风险等级加档位”描述。审批的完整流程见[审批](../embed/approvals.md)。

内核和其他扩展产生的拒绝文字：

| 文字 | 情况 |
|---|---|
| 处理器给的 `reason`，原样，没有前缀 | 扩展的 `tool_call` 或 `before_tool_execution` 处理器返回了 `{ block: true, reason }`。上面 `Denied by policy:` 的那些就是权限扩展从 `before_tool_execution` 给出的 |
| `Tool call blocked by extension` | 同上，处理器没给 `reason` |
| `Tool call blocked: a tool_call handler failed (<错误文字>)` | `tool_call` 处理器抛了错或返回了不合法的结果，调用按拦截处理 |
| `Tool call blocked: a before_tool_execution handler failed (<错误文字>)` | `before_tool_execution` 处理器抛了错或返回了不合法的结果 |
| `Operation aborted` | 模型回复里的工具调用还没开始，运行就被取消了 |

## 其他错误类

文件、会话和 Shell 相关的失败用各自的错误类，同样带字符串 `code`，都从 `@yophon/tau-kernel` 导出：

| 错误类 | `code` 的取值 | 谁抛出 |
|---|---|---|
| `FileError` | `not_found`、`permission_denied`、`is_directory`、`not_directory`、`invalid`、`unknown` | 文件系统能力的实现（`NodeFileSystem`、`OpfsFileSystem` 等）。多一个 `path` 字段 |
| `SessionError` | `invalid_session`、`invalid_entry`、`invalid_fork_target`、`not_found` | 会话存储和会话仓库：会话文件损坏、条目不合法、分叉的目标不是用户消息、找不到条目 |
| `ShellError` | `spawn_error`、`timeout`、`aborted` | Shell 能力的实现（`NodeShell`）：进程起不来、命令超时、被取消 |

内置的文件和命令工具会接住这些错误，转成出错的工具结果交给模型；宿主直接调用这些能力时要自己捕获。

## 相关

- [失败时怎么办](../embed/errors.md)
- [重试与压缩](../embed/reliability.md)
- [审批](../embed/approvals.md)
- [处理器抛错](../extensions/handler-errors.md)
- [事件总表](events.md)
