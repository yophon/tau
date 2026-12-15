# Phase 74：压缩完全外置 规格书

> **已完成（2026-12-10）**，实施记录见文末。

> 状态：已确认，待实施（2026-12-10）。用户对 P73–P75 三份规格书回「同意」（2026-12-10），设计选择都按推荐定了。用户原话：「压缩当然也是，外部包实时读上下文占用状态之类的，压缩由外部控制」「内核要保持纯净，就不该有什么安全、压缩、子代理的概念」。本阶段推翻 D67 里"什么时候压缩（轮前、手动、溢出后）、压缩的事件、请求通道、写入留在内核"那一半：这些全部搬进 `@yophon/tau-ext-compaction`，内核里不再有"压缩器""上下文占用""摘要请求"的概念。约束：不删能力——自动压缩、`/compact`、扩展排队的压缩请求、溢出后压缩并重跑一次、切分支时的分支摘要、PreCompact/PostCompact 用户钩子、摘要模型（P53c）、读大文件按剩余窗口给预算（P49），行为尽量不变，变了的在"行为变化"一节写清。
> 对应 roadmap 阶段：Phase 74。依赖 P73（`nextRequest`、`modelInfo`）。

## 目标

做完以后：

1. 内核里没有 `Compactor`、`compact()`、`getContextUsage()`、阈值判断、溢出恢复、摘要请求通道、压缩的三个扩展事件和四种压缩/摘要重试的 AgentEvent。
2. 内核保留数据层：`compaction` 和 `branch_summary` 条目的格式与投影、`context_edit` 条目；再加三样中性接口给外部用（见接口草案）：写压缩条目、写 `context_edit` 条目、`navigateTo` 接收调用方给的分支摘要函数；以及一处通用的循环语义扩展：**`turn_end` 处理器可以要求把一个失败（error）的轮次再跑一次**。
3. `@yophon/tau-ext-compaction` 是真正控制压缩的包：`createCompaction()` 返回一个扩展加几个宿主函数。扩展自己在 `turn_start` 读占用、决定压不压；在 `turn_end` 看到上下文溢出就省略失败的那次请求、压缩、要求重跑；`compact(agent)` 是原来的 `agent.compact()`；`usage(…)` 是原来的 `getContextUsage()`；`summarizer(agent)` 给 `navigateTo` 生成分支摘要；三个事件由它用 `defineEvent` 原名定义。
4. CLI 改接这个包，用户看到的 `/compact`、自动压缩、溢出恢复、`/tree` 摘要、页脚的占用、JSON/ACP/常驻服务里的 compaction 事件都和现在一样。

## 参照（可选）

| 来源 | 读后结论 |
|---|---|
| pi | pi-agent-core 的循环里本来就没有压缩（只有 `transformContext`），压缩在 coding-agent 的会话层（`_runAutoCompaction`、`_checkCompaction`）。本阶段和 pi 的分层一致：循环只给时间点和写入，压缩由上层控制。 |
| 本仓库 P67（`phase-67-compaction-extension.md`）、P22（日志即上下文） | 压缩结果必须写成 `compaction` 条目、经写队列、写完重建投影，`firstKeptEntryId` 必须在当前分支上、条目带当时的 system 消息检查点——这些是数据层的不变式，所以"写压缩条目"留在内核，校验也在写入时做。 |

## 接口草案

### 内核：写入（Agent 与 ExtensionContext 各一份）

```ts
/** A compaction's content (was the compactor's CompactionResult; now the compaction entry's data, session.ts). */
export interface CompactionResult {
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	usage?: Usage;
	details?: unknown;
}

// Agent
/**
 * Append a compaction entry after every queued write and rebuild the context (P74). Checks that
 * firstKeptEntryId is on the current branch (TauError("invalid_state") otherwise, nothing written),
 * attaches the current system message as the boundary's checkpoint, fills usage.cost from the host
 * pricing. `fromHook` marks content an extension supplied (pi). Returns the entry.
 */
appendCompaction(result: CompactionResult & { fromHook?: boolean }): Promise<SessionEntry>;
/** Append a context_edit entry (null omits the target from model context) and rebuild the context. */
appendContextEdit(targetId: string, replacement: { content: ContextEditableContent } | null): Promise<SessionEntry>;

// ExtensionContext
appendCompaction?: (result: CompactionResult & { fromHook?: boolean }) => Promise<SessionEntry>;
appendContextEdit?: (targetId: string, replacement: { content: ContextEditableContent } | null) => Promise<SessionEntry>;
```

两者都是原 `compaction-run.ts` / `turn-recovery.ts` 里写入那几行原样搬出来，任何时候可调（写队列保证顺序）；在被循环 await 的处理器里调，写入落在下一次请求之前。

### 内核：导航的分支摘要由调用方给

```ts
export type BranchSummarizer = (request: {
	entries: readonly SessionEntry[];
	customInstructions?: string;
	replaceInstructions?: boolean;
	signal: TauAbortSignal;
}) => Promise<{ summary: string; details?: unknown; usage?: Usage }>;

navigateTo(entryId, options?: {
	summarize?: boolean;
	customInstructions?: string;
	replaceInstructions?: boolean;
	label?: string;
	signal?: TauAbortSignal;
	/** P74: generates the summary when no session_before_tree handler supplied one (was the compactor's summarizeBranch). */
	summarizer?: BranchSummarizer;
}): Promise<{ cancelled: boolean; editorText?: string }>;
```

调用时机、合并 `session_before_tree` 覆盖的说明文字/label、中止即取消导航、出错就抛、写入时 `fromHook` 不置位（文件列表照常被嵌套摘要继承）——全部和现在 `compactor.summarizeBranch` 那条路一样，只是函数换成调用方给的。`onEvent` 选项去掉（它只用来转发分支摘要的重试事件，现在由 summarizer 自己报）。

### 内核：`turn_end` 可以要求重跑失败的轮次（通用语义）

现在失败轮次（stopReason `error`）的 `turn_end` 结果里的 `continue` 被忽略（D14：错误是硬出口）。改成：失败轮次的 `turn_end` 处理器返回 `continue: true`，且此时上下文可以继续（`canContinue()`：最后一条非 system 消息不是 assistant，即处理器已用 `appendContextEdit` 省掉了失败的那条），循环就把这一轮再跑一次——走现在溢出恢复的 `"again"` 路径：不计入轮次预算、不发 `agent_end`、先于自动重试和备用链。`aborted` 轮次不变。处理器跑完若 run 已被中止，按中止结束（`agent_end`，outcome `aborted`）。

这是给"出错后修好上下文再试一次"的通用口子，压缩扩展的溢出恢复就挂在这上面，不需要内核知道"溢出"或"压缩"。

### 内核删除

- 文件：`compactor.ts`、`compaction-run.ts`、`completion.ts`（搬家，见设计选择 1）；`context-usage.ts` 里"占用"的部分（`ContextUsage`、`estimateProjectedContextTokens`、`reserveTokens` 相关）搬到 ext-compaction，纯估算函数去哪见设计选择 2。
- `AgentOptions.compactor`；`Agent.compact()`、`getContextUsage()`；私有的 `summaryTransport`、`summarizationRetry`、`complete`、`pendingCompaction` 和主循环里的轮前压缩块；`AgentOperation` 的 `"compact"`（`heldMessages` 只剩导航用）。
- `ExtensionContext.compact`、`ExtensionContext.getContextUsage`。
- `AgentEvent` 的 `compaction`、`compaction_failed`、`summarization_retry_scheduled`、`summarization_retry_attempt_start`、`summarization_retry_finished`。
- `turn-recovery.ts` 的溢出分支和 `RecoveryState.overflowRecoveryAttempted`（只剩自动重试和备用链）。
- `navigation.ts` 里的 `compactor`/`complete`/`modelInfo` 读取。
- 扩展事件 `session_before_compact`、`session_compact`、`session_compact_failed`（类型、事件表、`KERNEL_EVENTS`、注册表的 `runSessionBeforeCompact`/`notifySessionCompact`/`notifySessionCompactFailed`）和 `CompactionReason`，原名交给 ext-compaction。
- `AgentInternals` 的 `compactor`、`complete`。

### ext-compaction（`src/index.ts` 重写入口，新 `src/control.ts`；`branch.ts`、`compaction.ts` 的策略函数不动）

```ts
declare module "@yophon/tau-kernel" {
	interface ExtensionEventMap {
		session_before_compact: { event: SessionBeforeCompactEvent; result: SessionBeforeCompactResult };
		session_compact: { event: SessionCompactEvent; result: undefined };
		session_compact_failed: { event: SessionCompactFailedEvent; result: undefined };
	}
}
// 三个事件类型、CompactionReason：从内核原样搬来，字段一个不改。

/** The events hosts showed from the agent stream (the old AgentEvent shapes, field for field). */
export type CompactionEvent =
	| { type: "compaction"; result: CompactionResult; reason?: CompactionReason }
	| { type: "compaction_failed"; reason: CompactionReason; errorMessage?: string; aborted: boolean }
	| { type: "summarization_retry_scheduled"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "summarization_retry_attempt_start"; source: "compaction"; reason: CompactionReason }
	| { type: "summarization_retry_attempt_start"; source: "branchSummary" }
	| { type: "summarization_retry_finished" };

/** The policy (was the kernel's Compactor seam; same shape minus what the kernel used to hand it). */
export interface Compactor<P = unknown> { shouldCompact?; reserveTokens?; prepare; compact; summarizeBranch? }

export interface CompactionOptions extends CompactorOptions {
	/** Another policy; default pi's (what createCompactor() returned). */
	policy?: Compactor;
	/** Auto-compaction before a turn (default true; settings.enabled false turns it off as before). */
	auto?: boolean;
	/** Summary requests' retry (default the kernel's DEFAULT_RETRY_SETTINGS; hosts pass the agent's). */
	retry?: Partial<RetrySettings>;
	/** Live progress and outcomes, in order with the agent's own events (handlers run inside the loop). */
	onEvent?: (event: CompactionEvent) => void;
}

/** One per agent (it keeps the agent's pending request and overflow state). */
export interface Compaction {
	/** Register it in the agent's registry: defines the three events, turn_start / turn_end / message_end handlers. */
	extension: Extension;
	/** Was Agent.compact(): same errors (cancelled, aborted, compaction_failed), undefined when there is nothing to compact; rejects busy when the agent is not idle. */
	compact(agent: Agent, options?: { customInstructions?: string; reason?: "manual" | "threshold"; signal?: TauAbortSignal; onEvent?: (event: CompactionEvent) => void }): Promise<CompactionResult | undefined>;
	/** Was ctx.compact(): compact before the next request. */
	request(customInstructions?: string): void;
	/** Was getContextUsage(): the estimate, the window and the reserve this policy keeps free. */
	usage(source: Agent | ExtensionContext): ContextUsage;
	/** For navigateTo({ summarizer }). */
	summarizer(agent: Agent, options?: { onEvent?: (event: CompactionEvent) => void }): BranchSummarizer;
}
export function createCompaction(options?: CompactionOptions): Compaction;
```

扩展的三个处理器（时间点对着原内核的位置）：

| 原内核位置 | 外部做法 |
|---|---|
| 每轮前（`turn_start` 之前）：先看排队的手动请求，再问 `shouldCompact(getContextUsage())` | `turn_start` 处理器（被循环 await）：同样的顺序和判定；压缩经 `ctx.nextRequest({ context: false })` 拿通道发摘要、`ctx.appendCompaction` 写入；失败照旧只报 `session_compact_failed` 和 `compaction_failed`，这一轮不压缩照常发 |
| 请求失败且是上下文溢出：省掉失败的那次（`context_edit`）、压缩（reason `overflow`、`willRetry: true`）、本轮重跑；成功的请求之后才允许下一次 | `turn_end` 处理器：outcome `error` 且 `isContextOverflowError(message)`（内核仍导出）→ `ctx.appendContextEdit(messageEntryId, null)` → 压缩 → 返回 `{ continue: true }`；第二次溢出发"Context overflow recovery failed after one compact-and-retry attempt…"那条 `compaction_failed` + `session_compact_failed`，不重跑；`message_end` 看到成功回复就复位 |
| `agent.compact()` 占住 Agent、可中止 | `compaction.compact(agent, { signal })`：先 `agent.flush()`，读 `agent.sessionManager()`、`agent.modelInfo`，同一套流程；宿主用自己的 signal 中止（CLI 的 hub 任务本来就这样） |

摘要请求：`completeText`（新家见设计选择 1）+ 本包的 `retry` 设置 + `ctx.capabilities.platform.sleep`；通道是 `nextRequest({ context: false })` 给的 transport、模型、思考档位、请求头、provider 回调，加 `cacheRetention: "none"`；有摘要模型（P53c）就发给它的 transport 和模型、不带思考档位——和原 `summaryTransport` 一样。摘要的 usage 交给 `appendCompaction`，由内核按计价补 cost（和原来一样）。

### tools：读大文件的预算

`createReadTool(fs, options)` 加 `contextUsage?: (ctx: ExtensionContext | undefined) => { tokens: number; contextWindow?: number; reserveTokens?: number } | undefined`；原来读 `ctx.getContextUsage?.()`。不给就按"窗口未知"的字符预算（和现在没有窗口时一样）。CLI 传 `(ctx) => compaction.usage(ctx)`。

### CLI

- `workspace.ts`：`compactor: createCompactor(…)` → `const compaction = createCompaction({ …原选项, retry: 同 AgentOptions.retry, onEvent: 转给当前模式 })`，`compaction.extension` 加进注册表；读大文件工具传 `contextUsage`。
- `agent.compact(…)` 的 3 处（`modes/headless.ts`、`modes/repl.ts`、`server/control.ts`）→ `compaction.compact(agent, …)`；`navigateTo` 的调用处加 `summarizer: compaction.summarizer(agent)`。
- `agent.getContextUsage()` / `ctx.getContextUsage` 的 3 处（`handoff.ts`、`server/native.ts`、`hooks-extension.ts`）→ `compaction.usage(…)`。
- 消费 `compaction`/`compaction_failed`/`summarization_retry_*` AgentEvent 的地方（`modes/events.ts`、`modes/repl.ts`、`modes/acp.ts`、`server/items.ts`、`server/thread.ts`、`tui/model.ts`）改成同时接 `onEvent` 来的同名事件，输出的 JSON 行、ACP 通知、hub 条目形状不变。
- `hooks-extension.ts` 的 `session_before_compact`/`session_compact` 订阅不改（类型经 ext-compaction 的声明合并进来）。

## 数据/格式

不变。`compaction` 条目（含 `systemMessage` 检查点、`fromHook`、priced `usage`）、`branch_summary` 条目、`context_edit` 条目的写法和字段与现在逐字相同；旧会话照常读。`fromHook` 的含义不变：只有 `session_before_compact`/`session_before_tree` 处理器给的内容才置位。

## 行为变化（要用户知道的）

- **轮前压缩发生在 `turn_start` 处理器里**，不再在 `turn_start` 之前：比 ext-compaction 先注册的 `turn_start` 处理器会先看到这一轮开始、后看到压缩。CLI 没有挂 `turn_start` 的用户钩子；挂了 `turn_start` 的是 JSON 模式（`modes/events.ts` 输出 `turn_start` 行）和 ext-loop-detection——CLI 要把 ext-compaction 注册在它们之前，`tau -p --json` 里 compaction 行仍在 `turn_start` 行之前（验收项覆盖）。
- **轮前压缩中途被中止**：原来是"排着的插话放回队列、本轮结束"；现在 `turn_start` 之后内核先提交排着的插话再检查中止，所以插话会进会话，run 照样以中止结束。
- **手动 `/compact` 不再占住 Agent**：压缩期间 `agent.isIdle` 为真、扩展 `sendMessage` 立刻落盘（落在切点之后，会被保留）、宿主自己保证不同时开跑（CLI 的 hub 任务本来就串行）。`compaction.compact` 开头检查 `isIdle`，不空闲就抛 `busy`。
- 第三方扩展原来用 `ctx.compact()`、`ctx.getContextUsage()` 的要改成拿宿主给的 `Compaction`；仓库内没有别的用户。

## 范围内

- 内核：上面列的删除、`appendCompaction`/`appendContextEdit`/`BranchSummarizer`、`turn_end` 失败轮次重跑；`index.ts`。
- ext-compaction：`createCompaction`、`Compaction`、`CompactionEvent`、三个事件的定义与派发函数、`Compactor` 类型移入、`createCompactor` 去掉（它返回的是内核接缝的对象，接缝没了；策略对象改由 `createCompaction({ policy })` 接收）；依赖按设计选择 1 加 `@yophon/tau-providers` 或不加。
- tools：`createReadTool` 的 `contextUsage` 选项。
- CLI：见上。
- 测试：内核里涉及压缩的 16 个测试文件——压缩行为的用例照 P67 的做法搬进 ext-compaction（经 `createCompaction` + 注册表 + Agent 跑，断言不改，只改装配）；内核只留数据层与新接口的用例（`appendCompaction` 校验分支/检查点/计价、`appendContextEdit`、`navigateTo({ summarizer })` 与 `session_before_tree` 的合并、失败轮次 `turn_end` continue 的重跑与预算/中止语义）；事件顺序测试（`loop-steps` 等）里压缩相关的期望按"行为变化"一节改，实施记录逐条写明；ext-compaction 现有测试改用新入口。
- 文档：architecture、decisions（D74；D14 补一句"失败轮次可由 `turn_end` 要求重跑"；D67 标注被 D74 取代的部分）、roadmap、CHANGELOG、README 包表。

## 范围外（明确不做，防蔓延）

- 改压缩策略本身（切点、摘要提示词、文件列表、阈值算法）。
- 给模型调用的改上下文工具（`draft-model-context-tool.md`）——它以后用本阶段的 `appendContextEdit` 和 `turn_end` 口子。
- 重试/溢出的错误分类（`retry.ts` 留内核，P70 定的）。
- gopan：同步时 `compactor: createCompactor()` 改成 `createCompaction()` 并把 `.extension` 放进它已有的注册表（一行影响，用户说不急）。
- tau-freehand：不装压缩，溢出时以错误结束——不受影响；它的 `harness.test.ts` 里"装了压缩器就会压缩"那条对照测试用了内核的 `Compactor` 类型和 `AgentOptions.compactor`，要改成用 `createCompaction()` 注册扩展做对照（P74 推送后按惯例直接适配）。

## 验收清单

- [x] 内核 grep 不到 `Compactor`、`compactor`、`getContextUsage`、`summarization_retry`、`session_before_compact`、`CompactionReason`、`.compact(`。
- [x] ext-compaction：自动压缩（超阈值的下一轮前压缩，事件顺序 `session_before_compact` → `session_compact`，请求用压缩后的上下文）；排队的手动请求先于阈值；溢出 → `context_edit` 省掉失败那次 → 压缩（`willRetry: true`）→ 同一 run 重跑一次、不计轮次预算、中间没有 `agent_end`；第二次溢出报 recovery failed 并以错误结束；成功回复后复位；`compact(agent)` 的四种结果（压了、没什么可压、被扩展取消、被中止）与原 `agent.compact` 的错误码一致；`usage()` 与原 `getContextUsage()` 数值一致（含 `reserveTokens`）；`summarizer` 生成的分支摘要 `fromHook` 不置位、嵌套摘要继承文件列表；`onEvent` 收到的事件和原 AgentEvent 逐字段相同且时序正确；摘要模型路由照旧。
- [x] 内核：`appendCompaction` 拒绝不在当前分支的 `firstKeptEntryId`、带检查点、补 cost；失败轮次 `turn_end` continue：上下文不可继续时忽略（报错误汇）、可继续时重跑、run 被中止时按中止结束。
- [x] 读大文件：给了 `contextUsage` 按剩余窗口给预算，没给按字符预算。
- [x] CLI：`/compact`（TUI、headless、hub）、自动压缩、`/tree` 摘要（含"摘要失败要不要不带摘要移动"）、PreCompact/PostCompact 钩子、`tau -p --json` 输出里的 compaction 行、ACP 的 compaction 通知、hub 的 compaction 条目，相关测试断言不改。
- [x] e2e（真 CLI，mock 模型，临时 HOME）：小窗口下连续对话触发自动压缩；mock 回一次上下文溢出 → 压缩后重跑成功；`/compact` 手动；`/tree` 带摘要切分支；会话文件里的条目与改前同一脚本产出的逐字段一致（时间戳、id 除外）。
- [x] 数字记入实施记录。
- [x] DoD 通用项（见 development.md）。

## 决策（实现后记入 decisions.md）

- D74：压缩完全由外部控制。内核没有压缩器、占用、摘要请求、压缩事件的概念，只留数据层（`compaction`/`branch_summary`/`context_edit` 条目及其投影）和中性接口：`appendCompaction`（写入时校验分支、加检查点、计价）、`appendContextEdit`、`navigateTo({ summarizer })`；循环语义扩展一处：失败轮次的 `turn_end` 可要求重跑（上下文已修好时），取代内核自带的溢出恢复。`@yophon/tau-ext-compaction` 的 `createCompaction()` 负责读占用、定时机、溢出恢复、手动压缩、分支摘要，三个事件由它原名定义。取代 D67 中"时机、事件、请求通道留内核"的部分。

## 设计选择（已定，2026-12-10 用户「同意」，按推荐）

1. **`completeText`/`completeOver`（一次对话外的文本请求：发、重试、判截断）搬到哪。** 用的有 ext-compaction（摘要）和 CLI（会话标题、`/handoff`）。
   - **已定：`@yophon/tau-providers`**（推荐项）：它就是"在任意 ChatTransport 上发一次请求拿文本"，和协议工具箱同层；ext-compaction 因此多依赖 providers（gopan、CLI 本来就装着它）。
   - 或者放 **ext-compaction**：不加依赖，但会话标题、`/handoff` 要从"压缩"包里取一个和压缩无关的函数。
2. **纯 token 估算函数（`estimateStringTokens`、`estimateTokens`、`estimateContextTokens`、`calculateContextTokens`，约 110 行）放哪。** 占用的计算（`getContextUsage`、`reserveTokens`、"压缩/context_edit 之后不信旧 usage"）无论如何都搬进 ext-compaction；这几个纯函数除了 ext-compaction，还有 tools（读大文件计数）、ext-codemode（输出截断）、providers（Anthropic 的输出上限）、CLI（`/context`、流式计数）在用。
   - **已定：留在内核当纯 ES 工具**（推荐项）（和 SSE、UTF-8、Base64 同类，P70 留 SSE 的先例）：内核自己不再用它们，但它们不是"压缩"或"占用"的概念，五个包都不用多依赖。
   - 或者**新建小包 `@yophon/tau-tokens`**：内核更干净，代价是多一个包、五个包各加一条依赖。

## 风险与开放问题

- 失败轮次可重跑是对 D14"错误是硬出口"的放宽：只在处理器明确要求且上下文已不以失败的 assistant 消息结尾时才生效，其余失败照旧以错误结束。现有 `turn_end` 处理器都不在错误轮次返回 `continue`（实施时 grep 核对）。
- CLI 把 `onEvent` 来的事件并进各模式的事件流：处理器在循环内被 await，所以回调发生的时刻正好落在流里该在的位置；但 CLI 各模式是从 `for await` 消费 AgentEvent 的，要确保回调直接写到同一个出口（JSON 行、TUI reducer、hub 条目），不另起队列。
- 估算数字（见末节）以实施记录为准。

## 估算（未实测）

| | P73 后（估） | P74 后（估） |
|---|---|---|
| 内核源码 | 约 9,770 行 | 约 9,050 行（选择 2 选新包则约 8,940） |
| 内核公开导出 | 约 286 | 约 273（选新包约 268） |
| 只引入 `Agent` 的打包 | 约 86.8 KB | 约 79 KB |

## 实施记录（2026-12-10）

- **内核**：删掉 `compactor.ts`、`compaction-run.ts`、`completion.ts`；`context-usage.ts` 只剩纯估算函数（`estimateStringTokens`/`estimateTokens`/`estimateContextTokens`/`calculateContextTokens`），改名 `token-estimate.ts`。`agent.ts`：去掉 `compactor`、`pendingCompaction`、`summaryTransport`、`summarizationRetry`、`complete`、`compact()`、`getContextUsage()`、轮前压缩块与五种压缩 AgentEvent，`AgentOperation` 去掉 `"compact"`；加 `appendCompaction`（写队列里查 `firstKeptEntryId` 在当前分支上，否则 `invalid_state`；字段顺序和原 `recordCompaction` 调用一样；补检查点、计价）、`appendContextEdit`、`nextRequest({ model })`；出错轮次的 `turn_end` 重跑（`runTurnEndBoundary` 对 error 轮次查"最后一条非 system 消息不是 assistant"，否则报错误汇；重跑前 run 已中止就 `endRun` 按中止结束）。`navigation.ts` 加 `BranchSummarizer`、`navigateTo({ summarizer })`，去掉 `onEvent`。`turn-recovery.ts` 去掉溢出分支。扩展：三个压缩事件从 `KERNEL_EVENTS`、事件表、注册表派发里删掉；`ExtensionContext` 去掉 `getContextUsage`/`compact`，加 `appendCompaction`/`appendContextEdit`。`CompactionResult` 移到 `session.ts`。
- **ext-compaction**：`control.ts`（`createCompaction`、`Compaction`、`CompactionEvent`、`CompactionOptions`）、`events.ts`（三个事件的类型与声明合并、`defineCompactionEvents`、`compactionEvents()`、`compactionChannels`、派发函数）、`policy.ts`（`Compactor`、`CompactorRequest`、`BranchSummaryRequest`、`createCompactor`）、`usage.ts`（`estimateProjectedContextTokens`、`ContextUsage`、`contextUsage(source, reserveFor?)`）。摘要请求的通道是每次请求时取的 `ctx.nextRequest({ context: false, model? })`（请求头与 provider 回调每次新算，和原 `summaryTransport` 一样），加 `cacheRetention: "none"`，有 route 时不带思考档位。依赖加 `@yophon/tau-providers`。
- **providers**：`completion.ts`（`completeText`、`completeOver`、`getSummarizationFailure`、`Complete`、`CompleteRequest`、`SummarizationRetry`），原样搬来。
- **tools**：`ReadToolOptions.contextUsage`、`ReadContextUsage`，`createCodingTools` 透传。
- **ext-subagents**：`ParentAgentConfig.compactor` 换成 `childExtensions?: () => Extension[]`（和父的工具守卫一起装进子 Agent 的注册表），`parentAgentConfig`、`childAgents().attach` 加第三个参数。
- **CLI**：新文件 `compaction-host.ts`（`createHostCompaction`、`HostAgentEvent`、`listenToCompactions`、`compactAgent`、`branchSummarizer`、`compactionOf`）。`extension-loading.ts` 每次加载建一个，扩展放在审计之后、内置扩展之前；`workspace.ts` 的压缩选项（设置的压缩项、摘要模型、重试）按设置对象缓存，读大文件给 `contextUsage`，子 Agent 给 `childExtensions`。headless、JSON、REPL 在每次运行时接压缩事件到同一出口；`/compact`（REPL、headless、常驻服务）走 `compactAgent`，`/tree` 带 `branchSummarizer`；handoff 用 `agent.modelInfo`，会话标题与 handoff 的 `completeOver` 改从 providers 引；hooks 的 `context_tokens` 用 ext-compaction 的 `contextUsage(ctx)`；native 的 `contextUsage` 用该 Agent 的压缩。
- **测试**：内核新增 `compaction-data-layer.test.ts`（12 个：不压缩、溢出以错误结束、无摘要的导航、`appendCompaction` 的检查点/计价/拒绝离枝、`appendContextEdit`、摘要函数与 `session_before_tree` 的合并和中止、出错轮次重跑的三种情形、`nextRequest({ model })`）。压缩行为的用例照 P67 的做法搬进 ext-compaction，断言不改只改装配（`test/agents.ts` 的 `compactingAgent`/`drain`：压缩注册在最前，事件按顺序并进同一个数组）：`control.test.ts`（原 p67 的策略契约、导航摘要，p53 的摘要模型，新加 `request()` 在 turn_start 里压缩）、`agent-compaction.test.ts`（原内核 compaction.test.ts，p48 的输出上限，transport 的手动压缩）、`overflow.test.ts`（原 p40 的溢出恢复，新加事件顺序、第二次溢出、压缩中止三个）、`run-slot.test.ts`（原 run-slot 的压缩部分和 hf-loop 的两个；"手动压缩占住 Agent"改成"不占住、用自己的 signal 中止"）、`usage.test.ts`（原 compaction-log 的占用估算与 /compact 之后，p49 的保留量）。内核里引 ext-compaction 纯函数的测试（nested-calls、p55、p42、branch）改从 `compaction.ts`/`branch.ts` 直接引（它的 index 做声明合并，在以内核源码为根的程序里不生效）；loop-steps 的顺序用例改成 turn_start 处理器的异步工作；p40 的分支摘要用例改用调用方的摘要函数；transcript 用 `appendCompaction`；registry 的失效用例改查 `appendContextEdit`。其他包：providers `wire-strict`、ext-subagents `p49`/`p73`、tools `p49`、CLI `p44-hooks`/`p57-hub`/`tui-commands`/`tui-render` 改装配。QuickJS 冒烟入口与方言冒烟改用 `createCompaction`。
- **数字**：`packages/kernel/src` 9,712 → 9,044 行（35 → 32 个文件）；公开导出 287 → 275；只引入 `Agent` 的打包 71.4 → 63.2 KB。
- **e2e**（真 CLI，mock 模型，临时 HOME，脚本不入库）：`--mode json` 小窗口连续三问——第二问前阈值压缩，记录顺序 `compaction_end(threshold) → turn_start → turn_end → agent_end`；大窗口、`keepRecentTokens: 100` 时 mock 回一次溢出——`turn_start → turn_end[error] → compaction_end(overflow) → turn_start → turn_end[stop] → agent_end`，和改前同序；REPL 管道 `/compact keep the goal`（两次摘要请求，拆分轮次）与 `/tree <id>`（4096 的分支摘要请求），会话文件里依次是 `compaction`、`leaf`、`branch_summary`。
- **DoD**：`npm run check` 通过（biome、类型、纯度、结构、依赖钉版本、shrinkwrap）。`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:quickjs:mcp`、`smoke:web` 通过。`npm test` 1563 个：1552 过、4 跳过、7 个失败都是 TUI 用例等界面超时（本机全量并发时负载高，技术债 #41），三个文件单独重跑 33 个全过；以 CI 为准。
- **和规格书的出入**：
  1. `createCompactor` 没去掉：它现在返回本包的 `Compactor`（策略），是 `createCompaction` 默认用的策略，测试和要包一层策略的宿主用得上。
  2. `createCompaction(options)` 的 `options` 可以是函数，每次压缩时读（CLI 的 `/reload` 会换设置）；规格书写的是对象。
  3. `summarizer(agent)` 在策略没有 `summarizeBranch` 时返回 `undefined`。
  4. 溢出恢复的结果事件（`compaction`/`compaction_failed`，reason `overflow`）推到这一轮结束才报（下一个 turn_start 或 agent_end）：这样 `--json`、常驻服务、REPL 看到的顺序和改前一样（`turn_end` 行在前）。代价写进 D74 的行为变化：比 ext-compaction 后注册的 `turn_end` 处理器，在 `session_compact` 之后才收到这一轮的 `turn_end`。
  5. 溢出压缩被中止时，扩展照样返回 `continue`，由内核按"run 已中止"结束，和改前一样以中止收尾。
  6. 子 Agent 不再自动继承压缩：ext-subagents 的 `ParentAgentConfig.childExtensions`（规格书只说去掉 `compactor` 字段）；CLI 给每个子 Agent 一个新的压缩，P49 的 `autoCompactWindow` 照旧生效。
  7. `nextRequest` 多了 `model` 选项：摘要模型的 provider 回调按它命名，和原 `summaryTransport` 一样。
  8. headless 的 `compact` 有了自己的 AbortController，`abort()` 一并中止（原来靠 Agent 的运行槽）。
- **提交与 CI**：提交 `9907cdd`（硬规则 6）已推送；CI run 48464104703 三路 gate 和 dialects 全绿，smoke 的 `smoke:pack` 红：打包冒烟的 TUI 消费者只装了内核与 protocol，而会话标题和 `/handoff` 改从 providers 引 `completeOver`。补提交 `2272e72` 让它也装 providers 的 tarball（本机 `smoke:pack` 通过），CI run 48465721565 全绿：三路 gate（Ubuntu Node 22/24、Windows Node 22）、smoke（含 `smoke:pack`）、dialects。
