# Phase 78a：一轮怎么结束——失败回复只走一条路，流的收尾以最终消息为准 规格书

> 状态：2026-12-12 已实现并通过本地验证。
> 对应 roadmap 阶段：P78a。

## 目标

一轮失败有三种来法：transport **抛错**；流正常结束但 `response_end` 交回一条 `stopReason` 为 `error`/`aborted` 的消息；流结束了却**没有**最终消息。做完后三种走同一条路，每个观察者看到同一个结局：

1. `turn_end` 的 `outcome`、`agent_before_settle` 的 `outcome`（CLI 的 StopFailure 看它）、运行是否算取消、`agent_settled.aborted`（AgentEvent 和扩展事件）都一致；provider 自己报 aborted、中止信号根本没触发时，`agent_settled.aborted` 也是 `true`。
2. 中止时，已经从队列里取出、还没写进会话的 steering/follow-up 消息回到**原来的队列**，不被消费、不被发出、不被换队列；内核自己合成的"请继续"消息不进用户队列。
3. 流的收尾：`response_end` 带的消息就是最终结果。拿到它以后不再从 transport 取下一项，直接 `return()` 关掉迭代器，关闭时的报错不能覆盖最终结果。宿主提前停止迭代、`message_update` 处理器抛错时也关掉迭代器。

保持不变：`TurnEndEvent.failure` 的区分（抛错的原样带上，`response_end` 交回的没有）、`turn_end` 要求重跑（ext-retry、ext-compaction 的溢出恢复）、重跑不计轮数、`continueAfterLength`、失败回复里的工具调用一律不执行、事件顺序。

## 参照

| 来源 | 读后结论 |
|---|---|
| pi v1.4.0（本机 `../pi`）`packages/agent/src/agent-loop.ts` | `streamAssistantResponse`（390–479 行）用 `for await` 读流，见到 `done`/`error` 就 `return finalMessage`——`for await` 提前退出时会调迭代器的 `return()`，不会再取一项。`runLoop`（254–265 行）里 `stopReason` 是 error/aborted 的回复只有一条路：`finishTurn`（结果不看）→ `turn_end` → `agent_end` → 返回，不跑工具、不取队列。pi 的 transport 从不抛错（错误都变成 error 消息），所以只有这一条路。**拿来的**：失败回复一条路、最终消息到了就关流。**偏离的**：tau 的 transport 可以抛错（D14），抛错这条路原来就有（`turn_end` 带 `failure`、可重跑、不计轮数），本阶段让 `response_end` 交回的失败回复并进这条路，而不是反过来；`return()` 的报错 pi 不管（会从 `for await` 抛出），tau 吞掉，不让清理覆盖已经拿到的结果。 |
| 本仓库 P11（D14：流失败不抛出）、P23b（`finishTurn`、`afterTurnMessages`）、P53c（`continueAfterLength`）、P74（`turn_end` 重跑不计轮数）、P76（`failure`、失败回复的工具不执行） | P76 规格书"正常路径：`stopReason` 为 error/aborted 时，工具调用当作空……其余流程不变"——当时只补了工具，`response_end` 交回的失败回复仍走正常路径，于是下面的分叉都留了下来。 |

## 现状（按 HEAD `bed0e35` 核对）

`agent.ts` `runTurns` 1533–1663 行：

- **抛错**（`streamed.failure`）：partial 标成 error/aborted → `message_end` → 落盘 → `assistant_message` → `finishTurn`（结果不看）→ `turn_end`（带 `failure`）→ 要重跑就 `continue`（**不** `turnIndex++`）→ 否则 `turnIndex++`，aborted 走 `endRun` 返回 `"aborted"`，error 发 `agent_end` 返回 `"error"`。
- **`response_end` 交回 error/aborted**：走正常路径——工具调用当作空（P76），但 `finishTurn` 的 `{ action: "end" }` 照样生效（返回 `"completed"`）；`turn_end` 之后先 `turnIndex++` 再看要不要重跑（重跑**计轮数**，`maxTurnsPerPrompt: 1` 时重跑一次就抛 `max_turns`）；接着**取 steering 队列**继续这一轮运行、没有就取 follow-up；最后返回 `"completed"`。于是：
  - `agent_before_settle` 收到 `"completed"`，CLI 跑 Stop 钩子而不是 StopFailure；
  - aborted 的回复（信号没触发）不算取消：队列里的消息被取出、写进会话、**再发一次请求**；
  - error 回复之后排队的消息在同一次运行里接着跑，抛错那条路是先 `agent_end`、再由 `runLoop` 开续跑（`agent_start`）。
- **流结束了没有最终消息**：1585 行 `throw new TauError("stream_error", "Stream ended without a final message")`，`prompt()` 直接抛异常，没有失败回复、没有 `turn_end`。
- **`agent_settled.aborted`**：`prompt()`/`resume()` 只看 `handle.signal.aborted`（1213、1254 行）；transport 自己抛 `TauError("aborted")` 或交回 aborted 回复、信号没触发时是 `false`。
- **中止时的队列**：
  - 运行"本该停下"时先取 follow-up 放进 `pending`，循环顶上看到中止，`endRun` 把它们**放回 steering 队列**（1666–1670、1464–1466、1730 行）；
  - 长度截断后合成的"请继续"消息（`continue_after_length`）也在 `pending` 里，中止时同样被放进 steering 队列，宿主 `clearQueue()` 会把这段内核文字还给编辑器；
  - `turn_start` 处理器里中止：`pending` 先写进会话、再结束运行（1478–1488 行），消息没被回答却进了上下文，宿主也拿不回来；
  - `max_turns` 抛出时 `pending` 直接丢掉（1468–1470 行）。
- `turn-stream.ts`：
  - 收到 `response_end` 后置 `ended`，**再取一项**才退出（42、76 行）。这一取会跑 transport 在最终消息之后的代码；这一取如果 reject（清理出错、恰好赶上中止），`failure` 也被置上，`agent.ts` 先看 `failure`，**最终消息被丢掉**，换成标成 error 的 partial。
  - 迭代器从不 `return()`：宿主提前停止迭代、`message_update` 处理器抛错时，transport 的流（HTTP 读取）没人关。

## 接口草案

公开类型不变。内部：

```ts
// turn-stream.ts
/** The final message, or why there is none — never both (P78a: response_end is final). */
export interface StreamedResponse {
	message?: AssistantMessage;
	failure?: TauError;
}
// 拿到 response_end 立即返回；finally 里 iterator.return?.()（吞掉它的报错）——除非迭代器自己已结束
// （next() reject 或 done，和 for-await 一样不再 return）。流结束而没有最终消息：返回
// failure = TauError("stream_error", "Stream ended without a final message")。

// agent.ts（模块内）
/** How a reply ends its turn: one rule whether the transport threw or answered (P78a). */
function replyOutcome(message: AssistantMessage, failure: TauError | undefined): ActivityOutcome;
// aborted ← stopReason "aborted"；error ← stopReason "error" 或有 failure；否则 completed。
// 按 message_end 处理器之后的消息判断（和现在的工具判断、turn_end 的 outcome 一致）。
```

`agent.ts`：

- `runTurns`：拿到回复（`response_end` 的，或失败时的 partial）→ `message_end` → 落盘 → `assistant_message` → `replyOutcome`。不是 `completed` 的都进**同一个失败分支**（原抛错分支）：`finishTurn`（结果不看）→ `turn_end`（`failure` 只在抛错时有）→ 边界消息 → `afterTurnMessages` 落地 → 要重跑：中止了就 `endRun`，否则 `continue`、不计轮数 → 不重跑：`turnIndex++`，aborted 走 `endRun` 返回 `"aborted"`，error 发 `agent_end` 返回 `"error"`。失败分支不取队列，排队的消息由 `runLoop` 开续跑（和抛错时一样）。
- `pending` 记住取自哪个队列（`pendingQueue`）；`endRun(ctx, pending, queue)` 把它放回那个队列，去掉合成的"请继续"消息。`turn_start` 之后的中止检查挪到写入 `pending` **之前**（写入之后的那次检查保留，管 `message_start/end` 处理器里中止的情况）；运行"本该停下"时先看中止再取 follow-up；`max_turns` 抛出前同样放回。
- `runLoop` 返回最后一次运行的结局；`prompt()`/`resume()` 收尾用 `signal.aborted || outcome === "aborted"`。
- `runTurnEndBoundary` 的 `outcome` 改用 `replyOutcome`。

## 行为变化（要知道的）

1. `response_end` 交回 error 的回复：`agent_before_settle` 收到 `"error"`（CLI 跑 StopFailure，不再跑 Stop）；`finishTurn` 的 `end` 不再生效；`turn_end` 要求的重跑不计轮数；这一轮之后排队的消息由续跑（新的 `agent_start`）处理。
2. `response_end` 交回 aborted 的回复：这次运行算取消——不取队列、不再发请求、不跑 `agent_before_settle`，`agent_settled.aborted` 为 `true`。transport 抛 `TauError("aborted")`、信号没触发时同样 `aborted: true`。
3. 流结束却没有最终消息：不再让 `prompt()` 抛异常，变成一条 error 回复（"Stream ended without a final message"），`turn_end.failure` 是这个 `TauError("stream_error")`（ext-retry 照常判断要不要重试）。
4. 失败回复那一轮里 `sendMessage({ triggerTurn: false })` 发来的消息，在这一轮的 `turn_end` 之后落地（和正常的一轮一样；以前抛错时要等整个运行结束）。
5. 中止时，follow-up 回到 follow-up 队列；"请继续"消息不进队列；`turn_start` 里中止时已取出的消息回到队列、不写进会话；`max_turns` 抛出时已取出的消息回到队列。
6. 拿到 `response_end` 后不再取下一项：transport 在最终消息之后写的代码不再运行（`finally` 照样经 `return()` 运行）；`return()` 的报错被忽略。宿主提前停止迭代、`message_update` 处理器抛错时 transport 的迭代器被关闭。

## 范围内

- `turn-stream.ts`：上面的收尾规则。
- `agent.ts`：失败分支合一、`replyOutcome`、`pendingQueue` 与放回规则、`runLoop` 的返回值、`prompt()`/`resume()` 的 `aborted`。
- 新测试 `packages/kernel/test/turn-outcomes.test.ts`；断言因本阶段改动而变的现有用例只改那一条（预计没有）。

## 范围外（明确不做，防蔓延）

- transport 函数**同步**抛错（调用 `transport(request)` 本身就抛）照旧从 `prompt()` 抛出：仓库里大量测试用"脚本用完就同步抛"来抓多余的请求，改它要动别的包。
- 信号已触发、transport 却抛了不带 `aborted` 码的普通错误时，回复照旧标 `error`（协议包负责把中止转成 `aborted`，硬规则 8）；运行照旧因为信号而算取消。
- 工具批次、预检、嵌套调用；hook 抛错之外的运行异常（照旧抛出，`agent_settled` 照旧补发）。
- `TurnEndEvent`、`AgentOptions.finishTurn` 等公开类型的注释（`extension-events.ts` 归 P79 同时在改；现有注释与新行为不冲突）。

## 验收清单

- [x] `turn-outcomes.test.ts`，每条先在改动前跑出失败（例外见实施记录）：
  - 抛错和 `response_end` 交回 error 两种失败，扩展看到的事件序列（`agent_start`、`turn_start`、`turn_end` 的 outcome、`agent_end`、`agent_before_settle` 的 outcome、`agent_settled`）完全一样，`agent_before_settle` 是 `error`，`finishTurn` 的 `end` 不改变结局；`turn_end.failure` 一个是抛出的错误、一个没有；
  - 两种失败之后排队的 steering 都由续跑处理（中间有 `agent_end`、`agent_start`）；
  - 抛 `TauError("aborted")` 和交回 aborted 回复两种、信号都没触发：只发一次请求，`agent_settled.aborted`（AgentEvent 和扩展事件）为 `true`，不跑 `agent_before_settle`，steering 和 follow-up 原样留在各自队列；
  - `response_end` 交回 error、`turn_end` 移掉后要求重跑，在 `maxTurnsPerPrompt: 1` 下跑完，两次 `turn_start` 的 `turnIndex` 都是 0；
  - 流结束没有最终消息：`prompt()` 不抛，最后一条是 error 回复，`turn_end.failure` 是 `stream_error`；
  - 中止时 follow-up 留在 follow-up 队列（运行本该停下时、`turn_start` 里中止时两种）；"请继续"消息不进队列；`turn_start` 里中止时 steering 不写进会话、回到队列；`max_turns` 抛出后 steering 还在队列；
  - 收到 `response_end` 后不再 `next()`、调了 `return()`，`return()` reject 时最终消息照旧是 `stop`；transport 是 async generator 时 `yield` 之后的代码不运行、`finally` 运行；
  - 宿主在第一个 `text_delta` 处 `break`，transport 的迭代器被 `return()`，Agent 回到空闲；
  - `message_update` 处理器抛错：`prompt()` 抛出的是处理器的错误（不是 `return()` 的），迭代器被 `return()`。
- [x] 邻近内核测试（agent、agent-errors、p74、p76、p77a、hooks、run-slot、abort-preflight、parallel-tools、loop-steps、transport、retry-and-actions）与 ext-retry、ext-compaction 的测试全过。
- [x] 内核源码、测试类型检查和纯度、结构、格式检查通过。

## 风险与开放问题

- 第三方 transport 若在 `response_end` 之后还有要执行的代码（不在 `finally` 里），本阶段之后不再执行。仓库里四个协议和 `withPricing`、`withPromptToolShim`、provider 事件的包装在最终消息之后都没有代码。
- `return()` 若挂住（transport 的 `finally` 等一个不返回的 Promise），收尾会等它；以前那次多取一项同样会等，`for await` 也一样。
- ext-retry 只重试抛错（`failure` 有值）；本阶段后"流没有最终消息"带 `failure`，按 `classifyFailure` 判断。它的文字命中 pi 可重试表里的 `ended without`（`providers/src/shared/retry.ts` 71 行），装了 ext-retry 时会退避重试——和 pi 对"流提前结束"的处理一致；以前是 `prompt()` 直接抛异常、不重试。

## 实施记录（2026-12-12）

- **`turn-stream.ts`**：读流的循环包进 `try/finally`，迭代器"没读完就离开"时 `finally` 里 `close()`（`iterator.return?.()`，吞掉它的报错）；`next()` reject 或 `done` 时不再 `return()`（和 `for await` 一样）。`response_end` 到了直接返回 `{ message }`，去掉 `ended` 标记和那次多取。流结束而没有最终消息时返回 `failure: TauError("stream_error", "Stream ended without a final message")`。`StreamedResponse` 改成二选一的联合类型（模块内部类型，不在公开导出里）。82 → 92 行。
- **`agent.ts`**：
  - `runTurns`：拿到回复后（`response_end` 的，或失败时标好的 partial）统一 `message_end` → 落盘 → `assistant_message` → `replyOutcome`；不是 `completed` 的进原来的抛错分支，分支里多了一步：边界消息之后落地 `afterTurnMessages`。`throw new TauError("stream_error", "Stream ended without a final message")` 删掉（`pullResponse` 返回失败）。正常路径不再判断 `failedReply`。
  - `pendingQueue` 记录 `pending` 的来源，在四处取队列的地方赋值；`endRun(ctx, pending, queue)`、`max_turns` 抛出前都经 `restorePolled` 放回（滤掉 `continue_after_length`）。`turn_start` 之后的中止检查挪到写入 `pending` 之前，写入之后那次保留。运行"本该停下"时，已中止就不取 follow-up。
  - `runLoop` 返回最后一次运行的结局，`runPrompt` 把它传上来；`prompt()`/`resume()` 收尾用 `signal.aborted || outcome === "aborted"`。`runTurnEndBoundary` 的 `outcome` 改用 `replyOutcome`。
  - 新增模块函数 `replyOutcome`、`restorePolled`。改动都在运行/轮次/收尾逻辑里，没有动 P79 同时在删的方法；合入时 `agent.ts` 是 1,871 行（含 P79 的删减，上限 2,450）。
- **测试**：新增 `packages/kernel/test/turn-outcomes.test.ts`，3 组 14 个。改动前跑了其中 13 个，**13 个全部失败**，失败原因逐条核对过就是要修的问题（`before_settle:completed`、少了中间的 `agent_end`/`agent_start`、`settled:false`、`max_turns`、`prompt()` 抛 `stream_error`、follow-up 进了 steering 队列、"请继续"消息进了队列、steering 被写进会话、`max_turns` 后队列为空、多取一次 `next()`、`yield` 之后的代码运行了、提前停止和处理器抛错时没有 `return()`）。第 14 个（follow-up 被取出后在 `turn_start` 里中止）是实现之后补的，覆盖 `pendingQueue`；它走的是改动前"先写入、再检查中止"那段代码，和改动前失败的 steering 那例同一条路径，没有单独跑出改动前的失败。改动后 14/14 通过。**现有测试的断言一条都没改。**
- **跑过的命令与结果**（都是 `node --test`）：
  - 改动前基线，邻近 12 个内核测试文件（agent、agent-errors、p74、p76、p77a、hooks、run-slot、abort-preflight、parallel-tools、loop-steps、transport、retry-and-actions）：95/95 通过。
  - 改动后同一组：94/94 通过（少的 1 个是别的负责人同时改了 `retry-and-actions.test.ts`）。
  - 改动后整个 `packages/kernel/test/*.test.ts`：244/244 通过。
  - `packages/ext-retry/test/*.test.ts` + `packages/ext-compaction/test/*.test.ts`：80/80 通过。
  - `packages/providers/test/wire-strict.test.ts`（"最终消息之后的东西不能到达 Agent"）：11/11 通过。
- [x] 本地综合验证通过。`npm run check`、全套测试（1,661 通过、4 跳过、0 失败）、`npm run smoke:pack` 和 Windows QuickJS MCP 冒烟（连续 5 次）均通过。
- **和规格书的出入**：无。验收清单里"follow-up 回到 follow-up 队列"拆成两例：运行本该停下时已中止（不取 follow-up，它一直在自己的队列里），和取出后在 `turn_start` 里中止（经 `pendingQueue` 放回）。
- **公开类型**：不变。`extension-events.ts` 里 `TurnEndEvent.failure` 的注释（"the error the transport threw"）在"流没有最终消息"时说的是内核合成的 `stream_error`；该文件归 P79，本阶段没改，建议合入时补半句。
