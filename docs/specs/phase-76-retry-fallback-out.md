# Phase 76：重试和备用模型搬出内核 规格书

> 状态：已完成（2026-12-11）。规格书确认于 2026-12-11。用户看了内核里剩下的 9 个"概念"后说「3、4、5、6我觉得可以处理」（第 3 项是重试表里的服务商报错原文，第 4 项是备用模型链）；听完第 7、8 项的解释后回「可以，按你的推荐来，选B，可以」，第 8 项里的重试按推荐并进本阶段。下面的设计选择按推荐定。另按协调方要求加一小项：`json.ts` 整个搬去 providers。
> 对应 roadmap 阶段：Phase 76。依赖 P74（`turn_end` 可以要求出错的一轮重跑；`appendContextEdit`）和 P75（权限外置；P75 正在实施，凡和它交叉的地方——`agent.ts`、`agent-internals.ts`、`tool-batch.ts`、`index.ts`、`ext-subagents/src/spawn.ts`、导出数、测试数——**以 P75 落地后的代码为准**）。本规格书读的代码一律是 `git show 5cdff94:`（P74 之后）。
> 和 P77 分开：P77 搬 provider 事件的桥、计价、图片处理、整个 `UiCapability`。本阶段不碰 `TransportRequest` 的 `headers`/`onPayload`/`onResponse`/`onStreamEvent`，也不碰 `supportsHeaders`/`supportsProviderEvents`。

## 目标

1. **内核里不再有重试、退避、备用模型的概念。** 删掉 `retry.ts`、`turn-recovery.ts` 里的重试和换模型、`AgentOptions.retry`、`AgentOptions.fallback`、`RunRoute`/`RunRouter`、`auto_retry_start`/`auto_retry_end` 两个内核事件和对应的两种 AgentEvent。重试次数的上限由外部包管，内核不兜底。
2. **错误分类交给协议包。** `retry.ts` 里从 pi 抄来的表（62 条可重试关键词、27 条上下文溢出正则、9 条额度类不重试关键词）搬去 `@yophon/tau-providers`。协议包抛错时把结论挂在错误上，包括溢出、可重试、换模型的理由，以及服务器给的 `Retry-After`。HTTP 状态码、错误类型字段这些协议包手里本来就有的信息，不再只剩一段文字。
3. **重试和换模型由新包 `@yophon/tau-ext-retry` 控制**，用 P74 已有的口子：出错的一轮在 `turn_end` 里由外部包判断，用 `context_edit` 移掉失败那条，可中止地等待，然后要求重跑；换模型经内核新增的一个中性钩子 `prepare_request` 切换这次请求的通道。
4. `auto_retry_start`/`auto_retry_end` 用 `defineEvent` 原名移交给 ext-retry（同 P72 的 `subagent_start/stop`）。CLI 的 `--json`、REPL、TUI、常驻服务里用户看到的东西和事件顺序不变。
5. `json.ts`（`repairJson`、`parseToolCallArguments`、`parseJsonWithRepair`）整个搬去 providers。内核自己一处都不用。

## 参照

| 来源 | 读后结论 |
|---|---|
| pi v1.4.0（本机 `D:/shidonglong/yophon/pi`）`packages/agent/src/agent-loop.ts` | agent 核心**没有重试循环**。`stopReason` 为 error/aborted 的回复直接 `turn_end` → `agent_end`，**不执行其中的工具调用**（254 行）。每次请求前有 `prepareRequest` 钩子，可以换这次请求的 `model`/`context`/`thinkingLevel`（228 行）。本阶段的终态和这个分层一致：内核只留"失败的尝试怎么结束"和"这次请求走哪个通道"的口子。 |
| pi `packages/coding-agent/src/core/agent-session.ts` | 自动重试、`auto_retry_start/end` 都在会话层。**成功的 `auto_retry_end` 在 `message_end` 时发出**（1179–1186 行）。重试前用 `_omitRecoveryAttempt` 把失败的尝试连同它的工具结果从上下文里移掉（1244 行起）。tau 的退避公式、次数和事件形状本来就逐字抄自这里（`retry.ts` 文件头），搬出去以后照旧。 |
| pi `packages/ai/src/api/openai-codex-responses.ts` 143–180 行 | `Retry-After` 的读法：先看 `retry-after-ms`，再看 `retry-after` 的秒数或 HTTP 日期。服务器要求等的时间超过 `maxRetryDelayMs` 时不重试，报 `Server requested Ns retry delay (max: Ms)`。**照抄**：读法放进 providers，上限判断放进 ext-retry。pi 是在协议层自己重试；tau 的协议层不重试，只把等多久交出去。 |
| 本仓库 P23d、P40c、P48、P54c、P62、P70、P74 | 现在的流程（`turn-recovery.ts`）：请求失败 → 先跑 `turn_end`（P74：处理器可以修好上下文后要求重跑，压缩包的溢出恢复就是这样做的）→ 没人要求重跑时，查表判断能否重试 → 发 `auto_retry_start` → 用 `context_edit` 移掉失败那条 → 用 `platform.sleep` 可中止地等待 → 重跑；重试用完后 `auto_retry_end(false)`，再问路由器（P70 `AgentOptions.fallback`）要不要换模型。外部实现必须保持这个顺序、这些文字和这些事件字段。 |

## 现状：流到一半断线时，谁来收拾（按 5cdff94 核对）

**一次尝试怎么作废**
1. 流式时，`turn-stream.ts` 的 `pullResponse` 把 `text_delta`、`reasoning_delta` 并进 partial 消息，发 `message_update` 和对应的 AgentEvent，界面上能看到半句话。`tool_call_delta`（半截工具调用）只发事件，**不进 partial 的 content**。只有完整的 `tool_call` 事件才把调用放进 content。
2. transport 抛错（D14 规定统一成 `TauError`）时，`pullResponse` 把错误当返回值交回，不往外抛。`agent.ts` 1705–1750 行进失败分支：partial 标成 `stopReason: "error"`（错误码是 `aborted` 时标 `"aborted"`），写上 `errorMessage`、`durationMs`，跑 `message_end` 处理器，`record()` 写成一条会话条目，发 `assistant_message`。
3. 失败分支不进工具执行：先 `finishTurn`，再跑 `turn_end`（P74 的重跑口子），然后进 `recoverFromFailure`，每条路都在工具批次之前 `continue` 或 `return`。所以失败消息里就算有已经完整流出的工具调用，也不会执行；半截的调用根本不在消息里。
4. 要重跑时，`turn-recovery.ts` 的 `omitFailed` 写一条 `context_edit(failedEntryId, null)`，失败那条从上下文里消失。会话日志里它还在，便于审计。恢复会话时，`restoreSession` 按投影应用这条编辑（`projection.ts` 306 行起），失败那条不会被重放。P74 还加了一道检查（`runTurnEndBoundary`，1879–1885 行）：处理器要求重跑一轮出错的回复时，如果上下文的最后一条还是那条失败回复，就报错、不重跑。也就是说，半句话不可能被带进重跑的请求。
5. 不再重跑（最终失败）时，失败那条留在上下文里。但 providers 的线上格式转换会跳过 error/aborted 的助手消息（`providers/src/shared/transform.ts` 63–66、121 行），半句话和其中的工具调用都不会发给模型。
6. 界面上：TUI 收到 `assistant_message` 时用 `dropStreamingCalls` 去掉正在流的工具调用块；已经流出来的半句话留在屏幕上，错误先记成 `pendingError`，由 `auto_retry_start` 清掉（`tui/model.ts` 670–690、802–815 行）。REPL 先打 `Error: …`，再打 `[retry n/m in Ns: …]`（`modes/repl.ts` 239–248 行）。这些是宿主怎么显示，本阶段不改。

**查出来的缺口（内核要补的中性改动）**
- **error/aborted 的回复里的工具调用，只在"抛错"这条路上保证不执行。** transport 也可以不抛错，而是用 `response_end` 交回一条 `stopReason: "error"` 的消息。这条消息走的是正常路径：`toolCallsOf` 不看 `stopReason`（`messages.ts` 286 行），里面的工具调用**会被执行**（`agent.ts` 1768–1790 行），和 pi（`agent-loop.ts` 254 行）不一致。tau 自带的四个协议都把 error 停止原因转成了抛错（`anthropic.ts` 888 行、`openai-compat.ts` 562 行、`openai-responses.ts` 649 行、`google.ts` 499 行），所以目前只有第三方 transport 会碰到。本阶段补上：**error/aborted 的回复里的工具调用一律不执行**。
- **外部包看不到失败的结构信息。** `TurnEndEvent` 只带消息，消息里只有 `errorMessage` 这段文字；transport 抛出的 `TauError`（`HttpError` 带状态码，以及本阶段要挂上的分类结论和 `Retry-After`）到不了扩展手里。本阶段在 `TurnEndEvent` 上加 `failure`，原样带上这次尝试抛出的错误。
- **外部包不能只改"这一次请求"的通道。** 换模型现在靠内核在每次运行开始时向路由器要 transport（`agent.ts` 1624–1631 行）。搬走以后，外部包要么调 `setModel`（会写 `model_change`、跑完也不会回到原模型，行为不对），要么让宿主把 transport 包一层（子 Agent、`/btw`、会话标题、`/handoff` 都直接拿 `agent.transport`，会共用这层路由的状态，见设计选择 2）。本阶段加中性钩子 `prepare_request`：每次请求前，处理器可以换这次请求的 transport 和 model，不动 Agent 自己的模型。

**分工（本阶段之后）**
- **内核**：失败的尝试结束成一条 error/aborted 消息，落盘，发 `assistant_message`；error/aborted 消息里的工具调用不执行（两条路都保证）；`turn_end` 带上 `failure`，处理器可以要求重跑，前提是失败回复已经不在上下文里；重跑不计入轮数上限；中止时照常 `endRun`。
- **ext-retry**：判断要不要重试、等多久、换不换模型；用 `ctx.appendContextEdit(messageEntryId, null)` 移掉失败那条；发 `auto_retry_start/end`；自己管次数上限。
- **providers**：说明错误是什么（溢出、可重试、换模型的理由、服务器要求等多久）。

## 接口草案

### 内核

```ts
// extension-events.ts
export interface TurnEndEvent extends BoundaryState {
	type: "turn_end";
	turnIndex: number;
	message: AssistantMessage;
	toolResults: ToolResultMessage[];
	messageEntryId: string;
	toolResultEntryIds: string[];
	/**
	 * P76: the error the transport threw for this attempt, as thrown (D14: a TauError; a
	 * protocol package may have annotated it). Absent when a response arrived — also for a
	 * response_end message that carries stopReason error. The message holds its text.
	 */
	failure?: TauError;
}

/** P76 (pi prepareRequest): once per request, after context handlers; may route this one request. */
export interface PrepareRequestEvent {
	type: "prepare_request";
	turnIndex: number;
	/** Where the request would go: the agent's transport and model, or an earlier handler's choice. */
	transport: ChatTransport;
	model: string;
	signal?: TauAbortSignal;
}
/** Handlers apply in order, each seeing the previous one's choice. Only this request; the agent's own model is untouched. */
export interface PrepareRequestEventResult {
	transport?: ChatTransport;
	model?: string;
}
```

- `ExtensionEventMap` 加 `prepare_request`，删 `auto_retry_start`、`auto_retry_end`；`KERNEL_EVENTS`（`extensions.ts` 122–123 行）删掉这两个名字，ext-retry 才能用 `defineEvent` 拿走。删 `notifyAutoRetryStart/End`（829–835 行），加 `runPrepareRequest`。
- `agent.ts`：
  - 删 `AgentOptions.retry`、`AgentOptions.fallback`（157–162 行）、`retrySettings`（406 行）、`fallback` 字段（314、405 行）、运行开始时的路由（1624–1631 行）、成功后的 `auto_retry_end`（1760–1766 行），以及 `endRun` 的 `retryAttempt` 参数和其中的"Retry cancelled"（1898–1915 行）。AgentEvent 联合删掉两种（241–242 行）。
  - 每次请求在 `context` 处理器之后、`message_start` 之前跑 `prepare_request`，用它给的 transport 和 model 发这次请求。partial 的 `model`/`provider`/`api` 仍按 Agent 自己的填（和现在一样：P70 的路由也只改发出去的 `model`，回复以 `response_end` 带回的为准）。请求头和 provider 回调照旧按 `this.currentTransport` 判断要不要算，算出来交给这次实际用的 transport，和 P70 路由的行为一致；这部分 P77 整个搬走。
  - 失败分支：`turn_end` 带上 `failure: streamFailure`。没人要求重跑时，内联现在 `recoverFromFailure` 的尾巴：`aborted` → `turnIndex++` + `endRun` → `"aborted"`；否则 `turnIndex++` + `flushWrites` + `agent_end` → `"error"`。`turn-recovery.ts` 删除。
  - 正常路径：`stopReason` 为 error/aborted 时，工具调用当作空（不执行、不发 `tool_start`），其余流程不变（`turn_end` 的 outcome 本来就是 error/aborted，追加消息和后续请求照旧）。
- `agent-internals.ts`：删 `retrySettings`。
- `transport.ts`：删 `RunRoute`、`RunRouter`。`ChatTransport`、`TransportRequest` 不变（P77 以此为准）。
- `retry.ts`、`json.ts` 整个删除。

### `@yophon/tau-providers`（错误分类和单次请求的重试工具）

```ts
// src/shared/failure.ts（新）
/** What a protocol package says about a failure (P76). Every field optional: missing ones come from the tables. */
export interface FailureInfo {
	/** The request ran out of context: compaction's case, never retried or switched on. */
	overflow?: boolean;
	/** A transient failure worth repeating. */
	retryable?: boolean;
	/** Why it failed, for switching models (FallbackReason, unchanged from P54c). */
	reason?: FallbackReason;
	/** What the server asked to wait (retry-after-ms / Retry-After, pi's reading). */
	retryAfterMs?: number;
}
/** Attach a protocol's verdict to the error it throws (declaration merging adds TauError.failureInfo). */
export function annotateFailure<E extends TauError>(error: E, info: FailureInfo): E;
/** The verdict: what the transport attached, the rest from the tables as before P76. */
export function classifyFailure(failure: unknown, message?: AssistantMessage): Required<Pick<FailureInfo, "overflow" | "retryable">> & FailureInfo;
/** pi's Retry-After reading (openai-codex-responses.ts getRetryAfterDelayMs). */
export function retryAfterMs(headers: { get(name: string): string | null }): number | undefined;
```

- **判定结果和现在逐条一致**：`overflow` 是原样搬来的 `isContextOverflowError`，`retryable` 是原样搬来的 `isRetryableAssistantError`，`reason` 是 P70 已在 providers 的 `fallbackReasonOf`。transport 挂了结论的字段优先，没挂的按表算。本阶段四个协议只在抛 `HttpError` 的地方挂上 `retryAfterMs`：`throw new HttpError(...)` 改成 `throw httpFailure(response)`，内部读响应头。其余照旧按表判断，所以只有"等多久"这一处会和现在不同（见行为变化）。以后哪个协议要按错误类型字段直接给结论，在它的抛错处 `annotateFailure` 就行，不用再动内核或 ext-retry。
- 错误标签怎么从 transport 传出来：**挂在抛出的错误上**，不走 `TransportRequest` 的回调，`ChatTransport` 的形状不变。P77 的 provider 事件包装层包 transport 时，必须把抛出的错误原样往外传（`failureInfo` 不能丢）。
- 从内核搬来、名字不变：`isContextOverflowError`、`isRetryableAssistantError`、`RetrySettings`、`DEFAULT_RETRY_SETTINGS`、`DEFAULT_MAX_AGENT_RETRY_DELAY_MS`、`retryDelayMs`、`RetryCallbacks`、`retryAssistantCall`（`completion.ts` 的摘要请求本来就用它），以及 `repairJson`、`parseToolCallArguments`、`parseJsonWithRepair`。
- 搬去 ext-retry：`createFallback`、`createFallbackChain`、`FallbackChain`、`FallbackOptions`、`FallbackRoute`、`FallbackSwitch`（P70 时它们是"给内核的路由器"，现在由 ext-retry 用）。`FallbackReason`、`FALLBACK_REASONS`、`fallbackReasonOf` 是分类，留在 providers。

### `@yophon/tau-ext-retry`（新包，纯 ES，进纯度门禁）

```ts
export interface RetryOptions {
	/** Backoff knobs (default DEFAULT_RETRY_SETTINGS); enabled:false = no retries, fallback still applies. */
	retry?: Partial<RetrySettings>;
	/** The models after the agent's own, in order (P54c semantics). Omitted: no switching. */
	fallback?: { routes: readonly FallbackRoute[]; on?: readonly FallbackReason[]; onSwitch?: (event: FallbackSwitch) => void };
	/** The retry events, field for field the AgentEvents the kernel emitted until P76, in order with the agent's own. */
	onEvent?: (event: RetryEvent) => void;
}
export type RetryEvent =
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string };
export function createRetry(options?: RetryOptions | (() => RetryOptions)): { extension: Extension };
```

ext-retry 的扩展做的事（每个 Agent 一份状态，`agent_start` 时清零，对应现在"每次运行一条新路由链、重试计数从 0 开始"）：
- `defineEvent("auto_retry_start")`、`defineEvent("auto_retry_end")`，原名移交，别的扩展照样 `api.on(...)`。
- `prepare_request`：当前路由是备用模型时，返回那条路由的 transport 和 model。
- `message_update`，以及正常结束的助手 `message_end`：记下"这次运行已经有回复了"，有回复就不再换模型（对应 P70 链里的 `answered`）。正常结束的助手 `message_end` 同时收尾重试：上一轮在重试时发 `auto_retry_end(success)`，计数清零（pi 1179–1186 行）。
- `turn_end`，outcome 为 error 且带 `failure`：
  1. `classifyFailure(failure, message)`。溢出不管，交给 ext-compaction。
  2. 可重试、没超次数、`ctx.capabilities.platform.sleep` 存在（D15：没有 sleep 就不重试，绝不忙等）、`retry.enabled !== false`：计数 +1；延时取 `retryAfterMs ?? retryDelayMs(settings, attempt)`；如果 `retryAfterMs` 超过 `maxAgentDelayMs`，就当作不可重试（finalError 用 pi 的措辞）。依次：发 `auto_retry_start` → `ctx.appendContextEdit(messageEntryId, null)` → `sleep(delay, ctx.signal)`。被中止时发 `auto_retry_end(false, "Retry cancelled")`，返回 `{ continue: true }`，由内核按中止结束这次运行（同 ext-compaction 的写法）；正常等完返回 `{ continue: true }`。
  3. 不重试时：如果在重试过程中，先发 `auto_retry_end(false, finalError)`。然后看能不能换模型：还没有回复、有下一条路由、理由在 `on` 里，就切路由、调 `onSwitch`、移掉失败那条，返回 `{ continue: true }`。
- `turn_end`，outcome 为 aborted、且正在重试：发 `auto_retry_end(false, "Retry cancelled")`。
- `turn_start` 和 `agent_end`：被中止、且还有没收尾的重试时，发 `auto_retry_end(false, "Retry cancelled")`，保证每个 start 都有配对的 end（对应现在 `endRun` 里的收尾）。
- 只有 `failure` 存在时才重试，和现在一致：现在只有抛错才进 `recoverFromFailure`。第三方 transport 用 `response_end` 交回的 error 消息不重试。

### CLI

- 新 `retry-host.ts`（仿 `compaction-host.ts`）：每次加载扩展建一份 `createRetry(() => ({ retry, fallback, onEvent }))`，事件转给正在跑的模式。`HostAgentEvent` 改成 `AgentEvent | CompactionEvent | RetryEvent`；`events.ts` 的 `agentEventRecord`、`repl.ts`、`tui/model.ts`、`server/items.ts`、`wire.ts` 里 `auto_retry_*` 的处理不变，只是事件来源换了。
- **ext-retry 必须是注册表里最后一个扩展**：放在用户扩展、hooks、权限、状态栏，以及各模式自己加的输出扩展之后（`modes/json.ts` 35 行的 `sessionEventStream`、`server/thread.ts` 618 行）。`/reload` 后同样最后加。理由见设计选择 5。这条和 P74 的"压缩扩展注册在最前"一起，作为接线规则写进 architecture，以后的装配包也要遵守。
- 设置照旧：`retry.{enabled,maxRetries,baseDelayMs,maxAgentDelayMs}`，加上环境变量 `TAU_MAX_RETRIES`/`TAU_RETRY_BASE_DELAY_MS`（环境变量优先，`main.ts` 234–243 行），交给 `createRetry({ retry })`；同一份设置照旧交给 ext-compaction 的摘要请求重试。`agentOptionsFromSettings` 不再产出 `retry`。`settings.ts` 8 行的 `RetrySettings` 改从 providers 引。
- `--fallback-model`（优先）、设置里的 `fallbackModels`、`fallback.enabled`、`fallback.on` → `createRetry({ fallback: { routes, on, onSwitch } })`，替换现在的 `fallbackOption`（`workspace.ts` 801–830 行），解析、跳过和提示的文字都不变。
- 子 Agent：`childExtensions` 在压缩之外加一份 `createRetry({ retry }).extension`，不带 fallback。和现在一样：子 Agent 继承父的重试设置（`ext-subagents/src/spawn.ts` 43、116、177 行），从来不换模型。`spawn.ts` 删掉 `retry` 的继承。

## 数据/格式

会话格式不变：失败的尝试照旧是一条 error 消息，重试照旧是一条 `context_edit` 省略。`FailureInfo` 只挂在内存里的错误对象上，不落盘。`--json` 记录、常驻服务和 ACP 的条目、`wire.ts` 的事件字段都不变。

## 行为变化（要用户知道的）

- **不装 ext-retry 就不重试**，和 P74 之后"不装压缩就不压缩"一样。直接 `new Agent()` 的嵌入方（gopan、tau-freehand、测试夹具）原来靠内核的缺省（开、3 次、2 秒起），同步时要装 `createRetry().extension`，不然重试会悄悄消失。
- **服务器给了 `Retry-After` 时按它等**，不再固定 2、4、8 秒。要求等的时间超过 `maxAgentDelayMs`（缺省 60 秒）时不重试，直接给出 `Server requested Ns retry delay (max: Ms)`（pi 的做法），可以接着换备用模型。没给 `Retry-After` 时和现在一样。
- **第三方 transport 用 `response_end` 交回 error/aborted 消息时，其中的工具调用不再执行**（和 pi 一致）。tau 自带的四个协议不会这样交回，不受影响。
- 成功的 `auto_retry_end` 改在 `message_end` 时发出（pi 也是这样），早于 `assistant_message` 这个 AgentEvent。`--json` 里它照旧排在 `message_end` 记录之后；REPL、TUI、常驻服务对成功都不显示，所以看不出差别。
- 极小的时间窗：中止恰好落在退避等完、下一轮还没开始的那一刻时，`--json` 里 `auto_retry_end(cancelled)` 会排在 `agent_end` 记录之后（现在在之前）。start 和 end 照样配对。

## 范围内

- 内核：见接口草案。
- providers：`src/shared/failure.ts`（新）；`src/shared/retry.ts`（从内核搬来，表和函数一字不改）；`src/shared/json.ts`（见下节）；四个协议抛 `HttpError` 处改用 `httpFailure`；`fallback.ts` 只留分类；`index.ts`。
- 新包 `packages/ext-retry`：`src/index.ts`、`src/control.ts`、`src/routes.ts`（从 providers 搬来的链）、`package.json`、两个 tsconfig；进纯度门禁、发版脚本和根目录的包列表。
- ext-compaction：`control.ts` 14–18 行的 `DEFAULT_RETRY_SETTINGS`、`isContextOverflowError`、`RetrySettings` 改从 providers 引（它本来就依赖 providers），溢出恢复逻辑不改。
- ext-subagents：`spawn.ts` 删 `retry` 继承（以 P75 落地后的代码为准）。
- CLI：见上。
- 测试：
  - 内核 `retry-and-actions.test.ts` 的 40–187 行（分类、退避与成功收尾、用完、等待中中止、没有 sleep、不可重试）、`run-slot.test.ts` 的 95 行（中止的重试配对）和 175 行（退避上限）、`providers.test.ts`（P54c 三个用例）、`p70.test.ts` 的 116 行（每次运行一条新路由）→ ext-retry，改成"Agent + `createRetry`"装配，断言不改。分类相关的断言（`retry-and-actions` 40 行，`p48` 128–160 行的状态码、网关、413）→ providers。
  - providers `fallback.test.ts`：链和 `createFallback` 的用例 → ext-retry；`fallbackReasonOf` 留下。providers `p70.test.ts` 的路由部分 → ext-retry。
  - 内核新增 `p76.test.ts`，见验收清单。
  - `test-fixtures/quickjs` 加一个 ext-retry 的入口，`smoke:quickjs` 跑一次"断线 → 重试成功"。
- 文档：architecture（代码地图、接线规则）、decisions（D76；D54c、D70 里"路由器由内核调用"的部分标注被取代；D15 的出处改到 ext-retry）、roadmap、CHANGELOG、README 包表、development（包列表）。

## `json.ts` 搬去 providers（协调方加的小项）

- **现状**：内核 `json.ts` 117 行，是 pi v0.80.3 `json-parse.ts` 的移植。内核源码里没有任何地方 import 它，只在 `index.ts` 126 行导出。使用方只有 providers 的三个协议：`anthropic.ts` 823 行、`openai-compat.ts` 574 行、`openai-responses.ts` 581 行，都只用 `parseToolCallArguments`。只引入 Agent 的打包里它占 0 KB。
- **做法**：`git mv packages/kernel/src/json.ts packages/providers/src/shared/json.ts`，内容不改。三个协议改从 `./shared/json.ts` 引。providers `index.ts` 照原名导出这 3 个，给要自己解析工具参数的第三方 transport 用。内核 `index.ts` 删掉这 3 个导出。
- **测试**：内核 `p48.test.ts` 57–77 行的两个用例（`\u` 修复、`parseToolCallArguments` 报告非对象文本）搬到 providers 新文件 `test/json.test.ts`，断言不改。`p48.test.ts` 去掉这 3 个 import，其余用例留下。providers `openai-replay.test.ts` 10 行的 `../../kernel/src/json.ts` 改成 `../src/shared/json.ts`。
- **导出数**：内核 −3，providers +3。
- 不动 `sse.ts` 和 `token-estimate.ts`，那两个等用户定。

## 范围外（明确不做，防蔓延）

- provider 事件的桥、`supportsHeaders`/`supportsProviderEvents`、计价、图片处理、`UiCapability`：P77。
- `HttpError`、`TauErrorCode` 里的 `http_error` 等错误码仍在内核，另议。
- 改退避公式、次数缺省、事件字段、提示文字；让协议层自己重试（pi-ai 的做法）。
- 让第三方 transport 用 `response_end` 交回的 error 消息也能重试（pi 会这样做；本阶段保持"只有抛错才重试"）。
- gopan、tau-freehand 不改（见风险）。

## 验收清单

- [x] 内核源码（注释除外）grep 不到 `retry`、`Retry`、`fallback`、`RunRoute`、`RunRouter`、`auto_retry`、`backoff`、`repairJson`、`parseToolCallArguments`、`parseJsonWithRepair`；`retry.ts`、`turn-recovery.ts`、`json.ts` 已删。
- [x] 内核 `p76.test.ts`：
  - `prepare_request` 能把这一次请求换到另一个 transport/model，`agent.transport`、`agent.model`、`nextRequest()` 不变，不写 `model_change`；多个处理器按顺序生效。
  - `turn_end` 的 `failure` 在抛错时是原样的错误对象，`response_end` 交回 error 时没有。
  - `response_end` 交回 error/aborted、内含完整工具调用时，不执行、不发 `tool_start`。
  - 出错的一轮：处理器移掉失败那条后要求重跑会重跑，且不计入轮数上限；不移掉就报错、不重跑（P74 的检查还在）。
  - 不装 ext-retry 时，可重试的错误也不重试，直接 `agent_end`。
- [x] ext-retry：搬来的用例断言不改（指数退避、成功收尾、用完后 `auto_retry_end(false)`、等待中中止配对 cancelled、没有 sleep 不重试、额度和溢出不重试、退避上限、先重试本模型再换备用、401 立刻换、已有回复不换、`on` 之外的理由不换、下一次运行回到本模型）。新增：`Retry-After` 按服务器的值等；超过上限不重试且文字照 pi；成功的 end 在 `message_end` 时发出；子 Agent 只重试不换模型。
- [x] providers：分类断言不改；`retryAfterMs` 认 `retry-after-ms`、秒数、HTTP 日期；四个协议的 `HttpError` 带上 `retryAfterMs`；`json.test.ts` 通过。
- [x] **流出部分文字后断线**（mock 模型：先 `text_delta` 半句话，再抛 `socket hang up`，第二次成功）：重试成功后，`agent.messages` 和下一次请求的 messages 里没有那半句话；会话日志里有失败条目和一条 `context_edit` 省略；用同一会话恢复（`restoreSession` / `tau -c`）后，上下文和发出的请求都不含失败那次。
- [x] **流出半截工具调用后断线**：分两种，一种只流了 `tool_call_delta`，一种已经流出一个完整的 `tool_call`，然后抛错，第二次成功。没有 `tool_execution_start`、工具没被调用；重试成功后上下文里没有那个调用，也没有它的结果；恢复会话同上。
- [x] **事件顺序和改之前一样**：用 P75 落地后的提交跑同一个脚本录基线（`--json` 输出，时间戳和 id 归一化；REPL 输出），P76 之后逐行一致。覆盖上面两种断线、重试用完、等待中中止（Esc/SIGINT）、换备用模型这几个场景。唯一允许的差别是"行为变化"里写的那个极小时间窗，不在脚本覆盖内。
- [x] CLI：`--fallback-model`、`fallbackModels`、`fallback.on`、`retry.*`、`TAU_MAX_RETRIES=0` 的现有测试断言不改（`p54`、`modes`、`e2e`、`tui-render` 等）；常驻服务的 `auto_retry_start` 条目不变。
- [x] e2e（真 CLI，mock 模型，临时 HOME）：429 带 `Retry-After: 1` 时等约 1 秒后重试成功；503 连续失败后换到 `--fallback-model`，提示文字不变；`/reload` 后重试仍生效，且 ext-retry 仍在最后。
- [x] 数字记入实施记录。
- [x] DoD 通用项（见 development.md）。

## 决策（实现后记入 decisions.md）

- D76：内核没有重试、退避、备用模型的概念。内核只保证：失败的尝试结束成一条 error/aborted 消息并落盘；error/aborted 消息里的工具调用不执行；`turn_end` 带上这次尝试抛出的错误（`failure`），处理器移掉失败回复后可以要求重跑，重跑不计入轮数；每次请求前，`prepare_request` 可以换这一次请求的通道。错误分类（pi 的表、`Retry-After`）在 `@yophon/tau-providers`，挂在抛出的错误上。重试和换模型的控制、`auto_retry_start/end` 在 `@yophon/tau-ext-retry`；不装就不重试。取代 D54c、D70 中"内核调用路由器、内核执行退避重试"的部分。

## 设计选择（按推荐定）

1. **新家放哪。按推荐定：分类进 providers，控制进新包 `@yophon/tau-ext-retry`。**
   - 分类是协议知识：报错原文、状态码、`Retry-After` 头。providers 的 `completeOver`（摘要请求的重试）和 ext-compaction（判断溢出）也要用它。如果放进 ext-retry，这两个就得反过来依赖 ext-retry，方向不对。
   - 控制是"出错以后怎么办"的策略，要用扩展接口（`turn_end`、`defineEvent`）。providers 现在一个扩展都没有，`sideEffects: false`，是纯协议包。拆成扩展包和 ext-compaction 的分法一致。
   - 另两种做法：全放 providers（协议包里混进扩展和运行策略），或全放 ext-retry（上面说的依赖方向问题）。都不推荐。
2. **换模型怎么接。按推荐定：内核加中性钩子 `prepare_request`（pi `prepareRequest`）。**
   - 另一种做法是宿主把 transport 包一层路由（P70 的 `createFallbackChain` 本来就是这个形状），内核什么都不加。问题是子 Agent 直接拿 `parent.agent.transport`（`spawn.ts` 179 行），`/btw` 拿 `nextRequest().transport`，会话标题和 `/handoff` 拿 `agent.transport`。这些都会走进父 Agent 这次运行的路由：父 Agent 换到备用模型后，子 Agent 和 `/btw` 也被换过去；它们的回复还会把"这次运行已经有回复"置上，让父 Agent 后面该换模型时换不了。要避免，就得让宿主在这几处都拆掉包装，等于又多一条接线规则。
   - 钩子只作用于主循环自己的请求，那几处不受影响，和现在完全一样。代价是内核多一个事件（约 30 行），但删掉了 `fallback` 选项、两个路由类型和运行开始时的路由代码。
3. **错误标签怎么带。按推荐定：挂在抛出的错误上（`failureInfo`），`TurnEndEvent.failure` 原样转交。**
   - 不加到 `AssistantMessage` 上：那会落盘，改动会话格式，而恢复会话时这些信息已经没用。
   - 不走 `TransportRequest` 回调：`ChatTransport` 的形状不变，P77 不受牵连。
   - 内核只转交，不解读。
4. **`Retry-After`。按推荐定：照抄 pi。** 有就按它等，超过 `maxAgentDelayMs` 就不重试并说明原因，没有就照旧指数退避。这是本阶段唯一的新能力。等待上限沿用现有的 `maxAgentDelayMs` 设置，不新增设置项。
5. **事件顺序怎么保住。按推荐定：ext-retry 注册在最后，在 `turn_end` 里等待。**
   - 现在内核的重试流程排在所有 `turn_end` 处理器之后。ext-retry 放在最后，它在 `turn_end` 里发 `auto_retry_start`、移掉失败那条、等待，时机就和现在一样：在 `--json` 的 `turn_end` 记录之后，在下一轮开始之前。
   - 等待期间用户插的话，照旧在下一轮开始前由内核从队列里取出，进入重跑的请求，内核不用改。
   - 另一种做法是 ext-retry 放在最前，把事件攒到下一个边界再发，在 `turn_start` 里等待。这要求内核在 `turn_start` 之后再取一次插话队列；中止发生在等待中时，还会多出一条 `turn_start` 记录。不推荐。
   - 嵌入方如果不把它放在最后，功能照样正常，只是 `auto_retry_*` 和后注册的处理器之间的先后会不同。
6. **error/aborted 回复里的工具调用。按推荐定：一律不执行**（pi `agent-loop.ts` 254 行）。只影响用 `response_end` 交回 error 的第三方 transport，tau 自带的协议不会这样交回。
7. **不装就不重试。按推荐定。** 这条直接来自用户原则「内核不牵扯……完全由外部负责」，和 P74 的压缩一致。内核不保留缺省重试。
8. **子 Agent。按推荐定：由宿主经 `childExtensions` 给一份只重试、不换模型的 ext-retry。** 和现在的行为一致：现在子 Agent 继承重试设置，从来不继承 `fallback`。
9. **包名。按推荐定：`@yophon/tau-ext-retry`，目录 `packages/ext-retry`。** 和 `tau-ext-compaction` 同一种命名。用户想换名字随时可以改。

**待用户拍板**：无。

## 风险与开放问题

- **别的扩展也为同一轮出错要求重跑时，ext-retry 看不到这个请求**：它只按分类行动。内置的只有 ext-compaction 会这样做，而它只管溢出，溢出不在重试和换模型的理由里，两者不会撞上。第三方扩展如果对可重试的错误也自己要求重跑，会和 ext-retry 叠加：两条 `context_edit` 指向同一个条目（后一条覆盖前一条，无害），外加一次多余的等待。现在内核看到有人要求重跑就跳过自己的重试。暂不为此加内核接口，实施时如果发现真实用例再议。
- **接线规则又多一条**（ext-retry 要最后注册），加上 P73 的"父子共用预检锁"、P74 的"压缩注册在最前"。这些规则只有 CLI 知道；装配包（已认可、未排期）要把它们收进去。
- **gopan**（只写影响，不改）：3.32.0 的三处运行时都靠内核的缺省重试，并且提供了 `platform.sleep`（`qjs-entry.ts` 145 行、`quickjs-entry.ts` 96 行）。同步时要在 `TAU_PACKAGES` 和别名里加 ext-retry，在 `agent.ts` 装 `createRetry().extension`（放最后），否则断线不再重试。`json.ts` 和它无关。runtime.js 体积大致不变：表从内核挪到 providers，多一个约 300 行的小包。
- **tau-freehand**（只写影响，不改）：`packages/cli/src/run.ts` 142 行按 AgentEvent 的 `auto_retry_start` 打印，P76 之后类型检查会报错，要改成接 ext-retry 的 `onEvent`。它现在也靠内核的缺省重试，要保留就得装 ext-retry。
- **第三方扩展订阅 `auto_retry_*`**：事件名和字段不变，用 `api.on(...)` 照样能收到，前提是装了 ext-retry。
- `ExtensionContext.appendContextEdit` 是可选成员（P74）。宿主没给会话写入能力时，ext-retry 不重试也不换模型（不能移掉失败那条，就不能重跑），并在 `onEvent` 之外用 `reportError` 说明一次。

## 估算（未实测，接 P75 落地后的数字）

| | 变化（估） |
|---|---|
| 内核源码 | 约 −480 行。删掉 `retry.ts` 235、`turn-recovery.ts` 103、`json.ts` 117；`agent.ts`、`extensions.ts`、`extension-events.ts`、`transport.ts` 里约 −110；新增 `prepare_request`、`failure`、工具调用的判断，加上内联的失败尾巴，约 +85。文件数 −3。 |
| 内核公开导出 | −15 +2 = **−13**。删：`retry.ts` 的 8 个，`json.ts` 的 3 个，`RunRoute`、`RunRouter`、`AutoRetryStartEvent`、`AutoRetryEndEvent`。加：`PrepareRequestEvent`、`PrepareRequestEventResult`。 |
| 只引入 `Agent` 的打包 | 约 −3.5 KB：`retry` 3.2 KB、`turn-recovery` 1.1 KB 去掉，新增约 0.5–0.8 KB；`json.ts` 原来就不在这个打包里。 |
| providers | 约 +380 行（表和函数 235、`json.ts` 117、`failure.ts` 约 60），减去搬走的链约 −80。 |
| ext-retry | 约 300 行（控制约 200，从 providers 搬来的链约 100）。 |

以 P74 实测（9,044 行 / 275 个 / 63.2 KB）减去 P75 实际的变化，再减上表，就是 P76 的目标数，实施记录里写实测值。

## 实施记录（2026-12-11）

- **内核**：`json.ts`、`retry.ts` 原样 `git mv` 进 providers 的 `src/shared/`，`turn-recovery.ts` 删掉；`transport.ts` 去掉 `RunRoute`/`RunRouter`；`extension-events.ts` 去掉两个重试事件，加 `TurnEndEvent.failure` 和 `PrepareRequestEvent`/`PrepareRequestEventResult`；`extensions.ts` 加 `runPrepareRequest`（按注册顺序，各自看到前一个的选择），`KERNEL_EVENTS` 去掉 `auto_retry_*`、加 `prepare_request`；`agent.ts` 去掉 `retry`/`fallback` 选项、两种 AgentEvent 和恢复状态，运行开始时取定通道，每次请求前跑 `prepare_request`，失败分支把 `streamFailure` 交给 `turn_end` 后内联收尾（重跑、中止或 `agent_end`），`stopReason` 为 error/aborted 的回复不取工具调用；`agent-internals.ts` 去掉 `retrySettings`。
- **providers**：新文件 `shared/failure.ts`（`FailureInfo` 经声明合并挂在 `TauError.failureInfo`；`annotateFailure`、`classifyFailure`、`retryAfterMs`、`httpFailure`）；四个协议的非 2xx 改抛 `await httpFailure(response)`；`parseToolCallArguments` 改从 `shared/json.ts` 引；`fallback.ts` 只留 `FALLBACK_REASONS`/`fallbackReasonOf`；`completion.ts` 的单次重试改从 `shared/retry.ts` 引；index 加 failure、json、retry 的导出，去掉 `createFallback` 和链的类型。
- **ext-retry**（新包，进纯度门禁、发版列表、根脚本的类型检查和测试通配）：`control.ts`（`createRetry`，两个事件经 `defineEvent` 原名定义，`ExtensionEventMap` 声明合并）、`routes.ts`（P70 的 `createFallbackChain` 原样搬来，`fallBack(failure, reason?)` 先用协议挂上的原因）。
- **ext-compaction**：溢出判断改用 `classifyFailure(event.failure, event.message).overflow`；摘要请求的重试设置改从 providers 引。**ext-subagents**：`ParentAgentConfig.retry` 和继承去掉。
- **CLI**：新文件 `retry-host.ts`（`createHostRetry`、`attachRetry`、`listenToRetries`）；`workspace.ts` 在初始注册表和 `/reload` 的新注册表最后加 `sessionEventTap` 和 ext-retry（`lastExtensions`），`--fallback-model`/`fallbackModels`/`fallback.on` 成为它的 `fallback`，子 Agent 的 `childExtensions` 最后加一个只带 `retry` 的；`modes/events.ts` 加 `sessionEventTap`/`subscribeSessionEvents`，`json.ts` 和常驻服务的 `ensureSessionEvents` 改为订阅这个流，不再往注册表后面加；`json.ts`、`repl.ts`、`headless.ts` 经 `listenToRetries` 接重试事件；`compaction-host.ts` 的 `HostAgentEvent` 加上 `RetryEvent`；`settings.ts` 加 `retrySettingsFrom`（环境变量优先），`agentOptionsFromSettings` 不再产出 `retry`；CLI 依赖加 ext-retry，shrinkwrap 重生成。
- **脚本**：`smoke-dialects.mjs` 给真端点的 Agent 装上 `createRetry()`（以前靠内核缺省重试）；`smoke-quickjs.mjs` 加一个 QuickJS 场景（`test-fixtures/quickjs/vm-entry-retry.ts`：流出半句话后断线，ext-retry 退避后重跑成功，失败那次移出上下文）。
- **测试**：内核新增 `p76.test.ts`（5 个：`prepare_request` 只改这一次请求、多个处理器按序生效、不改 Agent 的通道/模型/`nextRequest()`、不写 `model_change`；`failure` 只在抛错时有；`response_end` 交回带工具调用的 error 时不执行、不发 `tool_start`；失败回复还在上下文里时要求重跑被拒，移掉后重跑且不计轮数（`maxTurnsPerPrompt: 1`）；不装扩展不重试）。ext-retry 新增 `retry.test.ts`（8 个：`retry-and-actions` 的重试用例与 `run-slot` 的 race B 搬来，断言不改；加了等待中中止和 `enabled: false`）、`fallback.test.ts`（6 个：内核 `providers.test.ts` 整个、`p70.test.ts` 的路由用例、providers 的链用例搬来）、`p76.test.ts`（7 个：三种断线——流出半句话、只流了 `tool_call_delta`、流出完整 `tool_call` 后抛错——都不执行工具、重试后上下文和恢复的会话里没有失败那次、日志留着并有 `context_edit` 省略；`Retry-After: 1` 等 1 秒；超上限不等、文字照 pi；注册在最后时事件顺序 `turn_end → auto_retry_start`、`message_end → auto_retry_end`；子 Agent 只重试不换模型）。providers 新增 `classification.test.ts`（分类表与退避上限的用例搬来）、`json.test.ts`（`p48` 的 JSON 用例搬来），`p70.test.ts` 加四个协议的 `HttpError` 带 `Retry-After` 和 `retryAfterMs` 的三种读法。内核 `providers.test.ts` 删除，`retry-and-actions`、`run-slot`、`p48`、`p70` 删掉搬走的部分；`loop-steps`、`p53`、`p58-session-name`、`transport`、ext-loop-detection 的测试去掉 `retry: { enabled: false }`；ext-compaction 的测试辅助改为单独收摘要请求的 `retry`；CLI 的 `p40`、hub、TUI、常驻服务测试改装配，断言不改（`p40` 的设置换算改断言 `retrySettingsFrom`）。
- **数字**（esbuild `platform: "neutral"`、minify、`target: es2022`，未 gzip；同一脚本在 `bede56e` 上量出 8,839 / 31 / 270 / 61.5 KB，和 P75 记录一致）：`packages/kernel/src` 8,839 → 8,348 行（31 → 28 个文件）；公开导出 270 → 257（−15 +2，和估算一致）；只引入 `Agent` 的打包 61.5 → 56.8 KB。
- **输出基线**（脚本在临时目录，不入库）：改动前在 `bede56e` 上录 11 个场景——流出半句话后断线、只流了 `tool_call` 增量后断线、Anthropic 流出完整 `tool_use` 后断线（各 `--json` 和 REPL）、重试用完（`TAU_MAX_RETRIES=2`，各两种）、`--fallback-model` 接手（各两种）、RPC 里等待中 `abort`——时间戳、id、端口、临时路径、耗时归一化后，改动后逐文件比对，11 个全部一致。
- **e2e**（真 CLI，mock 模型，临时 HOME，脚本不入库）：`--json` 下 429 带 `Retry-After: 1`，`auto_retry_start.delayMs` 为 1000，两次请求相隔 1030 ms，随后成功；设置 `retry.maxAgentDelayMs: 2000` 时先 503（重试一次）再 429 带 `Retry-After: 120`，不再发第三次请求，`auto_retry_end.finalError` 为 `Server requested 120s retry delay (max: 2s)`，退出码 1；503 连续失败后 `--fallback-model` 接手、提示 `Model fallback: busy/m → spare/s (overloaded): …` 和中止打断等待（`Retry cancelled`）由上面的基线覆盖；`tau serve --listen stdio` 上 `thread/reload` 之后发一轮，第一次 503：照样重试成功，事件顺序 `turn_end → auto_retry_start → message_end → auto_retry_end → turn_end → agent_end`（ext-retry 仍在最后）。
- **DoD**：`npm run check` 通过（biome、类型、纯度——ext-retry 已进门禁、结构、依赖钉版本、shrinkwrap）。`smoke:quickjs`（含新的重试场景）、`smoke:quickjs:legacy`、`smoke:quickjs:mcp`（这次退出码 0，没碰到技术债 #40）、`smoke:web` 通过；`smoke:dialects` 本机没有凭据全部跳过，由 CI 跑。`npm test` 1593 个：1583 过、4 跳过、6 失败——全是 TUI 的等待超时（技术债 #41：todo-memory 1、tui-app 1、tui-p34-view 1、tui-p55 3）；这 4 个文件单独重跑全部通过（10 + 14 + 10 + 5）。
- **和规格书的出入**：
  1. 服务器要求的等待超过上限时，pi 的那句话只在已经开了重试周期时作为 `auto_retry_end.finalError` 出现；第一次失败就超上限时没有周期可关，失败回复的 `errorMessage` 照旧是服务器的原文，那句话不出现（扩展不能改已落盘消息的 `errorMessage`，也不该凭空发一对 start/end）。
  2. transport 用 `response_end` 交回 error 消息时，如果正处在重试周期里，周期按失败关闭（`auto_retry_end` 的 `success: false`，`finalError` 是那条消息的 `errorMessage`）；以前内核把它记成 `success: true`。tau 自带的四个协议都抛错，不会走到这里。
  3. 验收第一条的 grep 在内核里还能命中 `sse.ts` 的 SSE `retry:` 字段（`onRetry`）：那是 SSE 协议字段，`sse.ts` 的去向用户说以后再说，本阶段不动。
  4. 风险一节说没有 `appendContextEdit` 时 ext-retry 要"用 `reportError` 说明一次"：扩展拿不到 `reportError`（它是注册表给宿主的方法，不在 api 或 ctx 上），所以静默不重试。`Agent` 给的上下文总有 `appendContextEdit`，只有宿主自己拼的上下文会碰到。
  5. CLI 的会话事件流（`--json` 的 pi 线格式记录）以前由各模式在运行前、常驻服务在第一次订阅时往注册表后面加；为了让 ext-retry 排在它之后，改成工作区在每个注册表里统一加一个 `sessionEventTap`、各处订阅（规格书只写了"放在输出扩展之后"）。不是工作区建的注册表照旧现加。
  6. 示例 `examples/browser` 没装 ext-retry（P74 也没给它装压缩），它不再自动重试；`smoke-dialects.mjs` 装了。
- **提交与 CI**：提交 `e544250`（硬规则 6，带上了 P77、P78 两份规格书）已推送；CI run 48776378998 全绿：gate（ubuntu node 22、ubuntu node 24、windows node 22）、dialects（真端点，装了 ext-retry）、smoke。
- **嵌入方**（只写影响，不改）：gopan 同步时在 `TAU_PACKAGES` 和别名里加 ext-retry、装 `createRetry().extension`（放最后）；tau-freehand 的 `run.ts` 按 AgentEvent 打印 `auto_retry_start`，P76 之后类型检查报错，要改成接 `createRetry({ onEvent })`。
