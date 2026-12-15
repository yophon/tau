# Phase 86：进程内追踪（opt-in tracing）

> ✅ 实现完成（2026-12-12） · D86

## 目标

宿主可选地给一个 Agent 打开进程内追踪：一次提问（含续跑）、每个运行、每轮、每次模型请求（流消费完才结束）、每个工具调用（含 `ctx.executeTool()` 的嵌套调用）、每次处理器调用，各成一个带 traceId / spanId / parentSpanId、耗时与结局的 span，结束后交给宿主的 sink。默认不追踪。span 不带参数、提示词、结果、凭据和错误消息。sink 抛错或拒绝不影响 Agent，提前退出不留未关的 span。纯 ECMAScript，零依赖。

## 参照

| 来源 | 结论 |
|---|---|
| pi `packages/telemetry/src/index.ts`（StoredSpan、属性的 `sensitive` 元数据） | 拿：结束后才交出的 span 快照，属性只放低基数、非敏感的值。不做 `startSpan(callback)` 式的上下文传播（内核没有异步上下文）、metrics、links、存储与查询。错误不留 message（pi 的 `error.message` 会带出路径和参数） |
| pi `packages/durable/src/harness/` 的 span 名（pi.generation、pi.tool） | 拿分层：模型请求与工具各一层，tau 再加 prompt / run / turn / extension，对上自己的生命周期事件 |
| tau `ExtensionRegistry`、P76 `prepare_request` | 追踪挂在注册表上，模型请求在 `runPrepareRequest` 最后一步包住，不改 Agent |

不做成普通扩展：普通扩展受处理器顺序影响（前面的处理器抛错后可能看不到结束事件），也看不到别的扩展的每次调用，`prepare_request` 的包装还必须排在最后。

## 接口

```ts
// packages/kernel/src/tracing.ts，经 extensions.ts 再导出，index.ts 公开 createTracer 与 8 个类型
export type TraceSpanKind = "prompt" | "run" | "turn" | "model_request" | "tool" | "extension";
/** cancelled：中止或消费者提前停；incomplete：没看到自己的结束，由父 span 或 close() 收尾 */
export type TraceOutcome = "ok" | "error" | "cancelled" | "incomplete";
export type TraceAttributes = Readonly<Record<string, string | number | boolean>>;
export interface TraceSpan {
	traceId: string; spanId: string; parentSpanId?: string;
	kind: TraceSpanKind; name: string;
	startTime: number; endTime: number; durationMs: number;
	outcome: TraceOutcome;
	errorCode?: string; // 见下「错误码白名单」
	attributes: TraceAttributes;
}
export type TraceSink = (span: TraceSpan) => void | PromiseLike<void>;
export interface TracerOptions { sink: TraceSink; now?: () => number; newId?: () => string }
export interface RegistryTracer { /* 注册表调用的观察点：agentStart、agentStartFailed、agentEnd(aborted?)、
	beforeSettle、settled、turnStart、turnEnd、toolStart、toolExecuted、toolEnd、request、handler、shutdown */ }
export interface Tracer extends RegistryTracer { close(): void } // 还开着的 span 以 incomplete 交出
export function createTracer(options: TracerOptions): Tracer;

// ExtensionRegistry
setTracer(tracer: RegistryTracer | undefined): void;
```

用法：`registry.setTracer(createTracer({ sink }))` 后交给 `new Agent({ extensions: registry })`。没有扩展的 Agent 用 `ExtensionRegistry.load([])`。

### span 层次

| kind | 开始 | 结束 | 父 | 属性 |
|---|---|---|---|---|
| prompt | 一次 prompt()/resume() 的第一个 agent_start | agent_settled 处理器跑完 | 无（新 traceId） | — |
| run | 每个 agent_start（续跑也算） | agent_end 之后 | prompt | `index`、`continuation` |
| turn | turn_start 之前 | turn_end 处理器跑完 | run | `turnIndex` |
| model_request | 调用最终通道 | 流读完、抛错或被 `return()` | turn | `model`、`turnIndex`、`provider`/`api`（有则带）、`events`、`stopReason`、`inputTokens`/`outputTokens` |
| tool | tool_call 之前 | tool_result 处理器之后；被拦时当场；其余未执行的（参数不合法、中止）在 turn_end 按结果关 | 嵌套调用 → 父工具；否则 turn | `toolName`、`toolCallId`、`nested`、`parentToolCallId`、`executeMs`、`blocked` |
| extension | 每次处理器调用 | 返回或其 Promise 落定 | 带 toolCallId → 该工具；message_update → 当前请求；agent_start/agent_end → run；其余 → 当前 turn / run / prompt；都没有 → 根 | `extension`、`event` |

结局：ActivityOutcome completed/error/aborted → ok/error/cancelled。模型请求看到 `response_end` 即算完成（Agent 拿到它就关流），按 stopReason 定结局；没看到 `response_end` 时流读完记 error（`stream_error`），被 `return()` 记 cancelled，抛 `TauError("aborted")` 记 cancelled。运行在第一轮之前或两轮之间被中止时，`notifyAgentEnd` 在分派前读 `ctx.signal?.aborted` 传给 `agentEnd`，run 记 cancelled，不沿用上一轮的结局。父 span 结束时还开着的子孙以 incomplete（父为 cancelled 时也为 cancelled）先交出。只出现在 turn_end 结果里的顶层工具（未知工具、参数解析失败）补一个零时长的 tool span。

### 错误码白名单

`code` 与 `name` 都是可写字符串，可能被塞进路径或密钥，所以只交出认得的值：`code` 属于内核错误码（`TauErrorCode | FileErrorCode | SessionErrorCode | ShellErrorCode`，用 `Record<联合, true>` 列出，errors.ts 加码而这里漏掉时 tsc 报错）就用 code；否则 `name` 属于内建 Error 类、`AbortError`、`TimeoutError` 或内核五个错误类就用 name；否则 `"unknown"`。读属性抛错也记 `"unknown"`。turn_end 的 `failure` 走同一函数。

## 范围

- 范围内：`tracing.ts`；`extensions.ts` 的 `setTracer`、各分派点的观察、处理器调用包装、`runPrepareRequest` 末尾包通道；`index.ts` 导出；`test/p86.test.ts`。
- 默认关：未挂追踪器时处理器与通道原样调用。
- sink 同步抛错或拒绝、`now`/`newId` 抛错或返回异常值都被吞掉或回退。
- 提前退出：父 span 收尾子孙；agent_settled 收尾整个提问；agent_start 时上一个运行未结算先收尾；首个 agent_start 抛错收尾提问；session_shutdown 与 `close()` 收尾全部。
- 范围外：OpenTelemetry 导出、采样、metrics、存储；子 Agent 的父子链接；Agent 循环外的请求（压缩摘要、`nextRequest`、`/btw`），宿主可用 `tracer.request()` 自己包。

## 验收

- [x] 不挂追踪器时不产生 span，现有测试不变
- [x] 含工具与嵌套调用的提问：各层次同一 traceId、父链接都指向已交出的 span、耗时 ≥ 0、结局 ok
- [x] 续跑：一个 prompt 下两个 run，第二个 `continuation: true`
- [x] 模型请求按流消费计时并记 events、stopReason、用量；通道抛错 → error 与 errorCode，turn 也是 error
- [x] 中止 → model_request 与 prompt 为 cancelled；消费者提前停 → 所有 span 都交出
- [x] 第一轮前被中止的运行：run 与 prompt 为 cancelled，没有 turn 与 model_request span，每个 span 只交出一次
- [x] 处理器抛错 → extension span 为 error，errorCode 是名字不是消息
- [x] 任意 code、伪造 code 的 TauError、自定义错误类名 → 只出现 `Error` / `TauError` / `unknown`，JSON 里找不到原串
- [x] 被拦的工具 → tool span 为 error 且 `blocked`
- [x] span 里找不到提示词、参数、结果、凭据、错误消息
- [x] sink 同步抛错或异步拒绝：Agent 结果与不追踪时相同
- [x] barrel 导出 `createTracer` 与类型
- [x] `npm run check` 通过。Windows 上按 `npm test` 的完整清单运行，并发上限 4。共 1773 项，1769 项通过、4 项跳过、0 项失败，包含真实 CLI 连接模拟服务的端到端测试。

## 风险与限制

- 一个追踪器对应一个注册表和一个 Agent；共用注册表的多个 Agent 同时跑会串。
- 扩展名是宿主给的名字，可能是文件路径。
- message_update、tool_execution_update 处理器多时 span 多，只在开追踪时付这个代价。
- `input` 与 `before_agent_start` 处理器早于 prompt span，成为根 span（技术债 #50）。
- 嵌套调用在到达扩展点之前失败（未知工具、参数解析失败）没有 span，顶层的由 turn_end 补（技术债 #50）。

## 实施记录

- `tracing.ts`：一个追踪器记当前 prompt / run / turn / 模型请求，按 toolCallId 记开着的工具 span；`end()` 只交一次，先收尾子孙。`errorCode()` 按白名单取值，整体包 try/catch。
- `extensions.ts`：有追踪器时 `on()` 注册的处理器经 `invokeTraced` 调用，返回值、抛错与 Promise 结果原样透传；各分派点报告；`runPrepareRequest` 在所有处理器之后包住最终通道；`notifyAgentEnd` 只在挂了追踪器时读 `ctx.signal?.aborted`。
- `index.ts` 按字母序导出 `createTracer` 与 8 个类型。
- 聚焦测试：`node --test --test-concurrency=1 packages/kernel/test/tracing.test.ts` 12/12 通过（真 Agent + 假通道）。与 P85a、P87、P88 合跑结果见 P88 实施记录。
