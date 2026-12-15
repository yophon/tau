# Phase 67：压缩做成扩展（内核只留机制）规格书

> 状态：已完成（2026-12-09）。已确认（2026-12-09）。用户：「两种都要，先按扩展的方式拆出去」（压缩既要做成可装可换的扩展，以后也要有给模型调用的改上下文工具；本阶段只做前者）；「可以，按你建议来，直接开干」（顺序"权限 P66 → 压缩 P67 → 工具 P68"，分支摘要跟着压缩一起搬出去）；「push，以后直接push即可；按你建议来」（下文「设计选择」九点全按推荐，含第 1 点用注入缝 `AgentOptions.compactor`）。
> 对应 roadmap 阶段：Phase 67。决策记为 D67（D65「不受 pi 限制」、D66 已由 P66 用掉）。
> 起草时读的代码是 `d3618f8`（P65），实施时按 P66（`1d69272`）落地后的代码做；标注「以 P66 落地后的代码为准」的地方都照实际代码处理。

## 目标

压缩现在是内核的一部分：何时压（阈值、手动、溢出）、从哪切、怎么写摘要、列出读写过的文件、切分支时的分支摘要，全在 `packages/kernel/src/compaction.ts`（947 行）、`compaction-run.ts`（161 行）、`branch.ts`（272 行）、`navigation.ts`（134 行）和 `agent.ts` 的主循环里。内核因此还得认识工具名和 apply_patch 的补丁格式（`compaction.ts:625–636`），只想自己管上下文的宿主得反过来挡它（tau-freehand 用 `session_before_compact` 返回 cancel，`../tau-freehand/packages/core/src/harness.ts:241`；上下文溢出时内核无视 `compaction.enabled` 照样压）。

做完以后：

1. 内核只留**机制**：压缩与分支摘要的条目格式和投影规则、主循环里的三个时机（每轮开始前、手动请求、上下文溢出后）、运行槽与中止、事件、发一次摘要请求的通道、写条目、token 估算与上下文用量。
2. **策略和实现**（阈值、切点、摘要提示词、迭代更新、拆分轮次、列文件、分支摘要、压缩设置、摘要模型）在新包 `@yophon/tau-ext-compaction`（纯 ES、过纯度门禁），经一个注入缝 `Compactor` 接进来，和 `ChatTransport`、`ToolPolicy` 同一种做法。
3. 不装压缩器的 Agent 不压缩：轮前什么都不做，溢出照常报错，`/compact` 明确报"没有压缩器"。tau-freehand 这类自己管上下文的宿主不用再去挡。
4. 装上压缩器（CLI 缺省装）时，行为、事件顺序、会话格式和现在一字不差；gopan 服务器上存的旧条目、tau 的旧会话照样能读。
5. 内核里不再有工具名表与补丁格式的读取（P66 搬走权限后，压缩是最后一处；`nested-calls.ts:38` 的名字表一并去掉，见设计第 6 节）。
6. 以后"给模型调用的改上下文工具"建在同一套条目和写入路径上（本阶段只把写入路径收成一处，不开放给工具，见范围外）。

## 参照

| 参照 | 读后结论 |
|---|---|
| pi v1.7.0 `packages/agent/src/types.ts:224–244`（pi-agent-core） | 核心循环不管压缩，只留 `transformContext`（每次请求前异步改消息、不得抛错）。压缩在 coding-agent 的会话层：`packages/coding-agent/src/core/compaction/{compaction,branch-summarization,utils}.ts`，由 `agent-session.ts` 的 `_checkCompaction`、`_runAutoCompaction` 触发。**借鉴**"循环不含压缩算法、算法在上层"的分层。**不照抄**：tau 的压缩要写进会话日志（日志即事实，D27），`transformContext` 那种每次请求现算、不落盘的钩子 tau 已有（`context` 事件），不够用；tau 用一个注入缝承接"何时、压什么"，循环保留时机与事件。 |
| tau 现有的 `ChatTransport`（D21）、`ToolPolicy`（D20，P66 后只剩审批通道） | 注入缝的样子：一个对象经 `AgentOptions` 传入，子代理继承，没有就退回最朴素的行为。`Compactor` 照这个形状。 |
| tau 现有的 `session_before_tree` 结果里的 `summary`（`extension-events.ts:453–465`） | 扩展本来就能替分支摘要；本阶段保留它，压缩器只是"没有扩展给摘要时"的那个生成者。 |

## 接口草案

### 内核：新文件 `packages/kernel/src/compactor.ts`（注入缝）

```ts
/** What started a compaction (moved here from extension-events.ts, re-exported there). */
export type CompactionReason = "manual" | "threshold" | "overflow";

/** One request outside the conversation (summaries). Nothing is recorded or added to the context. */
export interface CompleteRequest {
	systemPrompt: string;
	prompt: string;
	maxTokens: number;
	/** Error text prefix: "<label> failed: …" (today's "Summarization", "Turn prefix summarization", "Branch summarization"). */
	label: string;
	/** Another model (a summary model): its transport and id. Absent: the agent's model and thinking level. */
	route?: { transport: ChatTransport; model?: string };
}
/**
 * Runs one request through the agent's summary transport (no prompt-cache write, provider
 * header and event hooks, as summaryTransport does today), retried under the agent's
 * RetrySettings and reported as summarization_retry_* events of the operation in flight.
 * Throws TauError("aborted") on abort, TauError("compaction_failed") on a failed or truncated reply.
 */
export type Complete = (request: CompleteRequest) => Promise<{ text: string; usage: Usage }>;

/** What the kernel hands a compaction. */
export interface CompactorRequest {
	reason: CompactionReason;
	customInstructions?: string;
	signal?: TauAbortSignal;
	complete: Complete;
	/** The agent model's context window and output limit (config). */
	contextWindow?: number;
	maxOutputTokens?: number;
}

/** What the kernel hands a branch summary (navigation's TreePreparation, after session_before_tree). */
export interface BranchSummaryRequest {
	entries: readonly SessionEntry[];
	customInstructions?: string;
	replaceInstructions?: boolean;
	signal: TauAbortSignal;
	complete: Complete;
	contextWindow?: number;
	maxOutputTokens?: number;
}

/**
 * How the agent's context is kept within the window (P67). The kernel decides when to ask
 * and records what comes back; the compactor decides whether, where to cut and what to say.
 * Absent (the default): no compaction and no branch summaries.
 */
export interface Compactor<P = unknown> {
	/** Before each turn: compact now (reason "threshold")? Absent: only manual and overflow compactions. */
	shouldCompact?(usage: ContextUsage): boolean;
	/** Tokens a compaction keeps free at this window: getContextUsage().reserveTokens (read's allow_large). */
	reserveTokens?(contextWindow: number): number;
	/** What to summarize on this path; undefined = nothing to compact (no event fires). */
	prepare(path: readonly SessionEntry[], options: { contextWindow?: number }): P | undefined;
	/** Summarize a preparation. Never writes; the kernel records the result. */
	compact(preparation: P, request: CompactorRequest): Promise<CompactionResult>;
	/** Navigation's summary of the branch left behind. Absent: navigation moves without one. */
	summarizeBranch?(request: BranchSummaryRequest): Promise<{ summary: string; details?: unknown; usage?: Usage }>;
}
```

`ContextUsage` 是现在 `getContextUsage()` 的返回类型起个名：`ContextUsageEstimate & { contextWindow?: number; reserveTokens?: number }`。

### 内核：改动的公开面

| 位置 | 现在 | P67 后 |
|---|---|---|
| `AgentOptions`（`agent.ts:166–174`） | `compaction?`、`branchSummary?`、`summaryModel?` | 删掉这三项；加 `compactor?: Compactor` |
| `SummaryModel` 类型（`agent.ts:2188` 附近） | 内核导出 | 搬进新包 |
| `Agent.compact()`（`agent.ts:1372–1390`） | 跑内核压缩 | 签名不变；没有压缩器时 reject `TauError("unsupported", "No compactor: pass AgentOptions.compactor, e.g. createCompactor() from @yophon/tau-ext-compaction")` |
| `ExtensionContext.compact`（`extension-types.ts:231`） | 总有 | 只在 Agent 有压缩器时提供（能力可选，D4 的做法） |
| `getContextUsage()`（`agent.ts:1244–1252`） | `reserveTokens` 取内核压缩设置 | 取 `compactor.reserveTokens?.(window)`；没有就不带，read 的 `allow_large` 退回 `FALLBACK_RESERVE_TOKENS`（`coding-tools.ts:20`，P68 后在 tools 包） |
| `SessionBeforeCompactEvent.preparation`（`extension-events.ts:364`） | `CompactionPreparation`（内核类型） | `unknown`：压缩器自己的准备结果，原样转交；新包导出它的具体类型 `CompactionPreparation` 供需要的扩展断言 |
| `CompactionReason` | 在 `extension-events.ts:359` | 定义挪到 `compactor.ts`，`extension-events.ts` 再导出，名字不变 |
| `navigateTo()`（`agent.ts:1533`） | 没有扩展给摘要时内核生成 | 签名不变；没有扩展给摘要时问 `compactor.summarizeBranch`，没有压缩器就不写分支摘要、照常移动叶子 |

### 新包 `@yophon/tau-ext-compaction`（`packages/ext-compaction/`）

```ts
export interface CompactionSettings { enabled: boolean; reserveTokens: number; keepRecentTokens: number } // 原样搬
export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings;
export interface SummaryModel { transport: ChatTransport; model: string; maxOutputTokens?: number } // 原样搬
export interface CompactorOptions {
	/** Compaction thresholds (the old AgentOptions.compaction). */
	settings?: Partial<CompactionSettings>;
	/** pi's branchSummary.reserveTokens (the old AgentOptions.branchSummary). */
	branchSummary?: { reserveTokens?: number };
	/** Summaries go to this model (the old AgentOptions.summaryModel, P53c). */
	summaryModel?: SummaryModel;
}
export function createCompactor(options?: CompactorOptions): Compactor<CompactionPreparation>;
```

另外原样搬过来、照旧导出的（只有签名里"传 transport + retry"换成"传 `complete`"，见设计第 3 节）：`CompactionPreparation`、`CutPointResult`、`compactionSettingsForWindow`、`shouldCompact`、`findCutPoint`、`findTurnStartIndex`、`prepareCompaction`、`runCompaction`、`generateSummary`、`generateSummaryWithUsage`、`SUMMARIZATION_SYSTEM_PROMPT`、`serializeConversation`、`FileOperations`、`extractFileOpsFromMessage`、`computeFileLists`、`formatFileOperations`；分支摘要的 `BRANCH_SUMMARY_MAX_TOKENS`、`BRANCH_SUMMARY_PREAMBLE`、`BranchPreparation`、`BranchSummaryDetails`、`BranchSummaryResult`、`GenerateBranchSummaryOptions`、`generateBranchSummary`、`prepareBranchEntries`。

依赖：只依赖 `@yophon/tau-kernel` 的公开导出。读补丁文件名用内核的 `patchTargets`（P68 改从 tools 包引）。

### 公开导出的去留（内核 `index.ts`）

| 留在内核 | 搬进新包 |
|---|---|
| `CompactionResult`、`CompactionReason`、`ContextUsageEstimate`、`calculateContextTokens`、`estimateStringTokens`、`estimateTokens`、`estimateContextTokens`、`estimateProjectedContextTokens`（新文件 `context-usage.ts`）；`collectEntriesForBranchSummary`、`CollectEntriesResult`（切分支要收集的条目，挪进 `navigation.ts`）；新增 `Compactor`、`CompactorRequest`、`BranchSummaryRequest`、`CompleteRequest`、`Complete`、`ContextUsage` | 上一节列的 24 个名字，加 `SummaryModel`、`CompactionSettings`、`DEFAULT_COMPACTION_SETTINGS`（共 27 个）；`getSummarizationFailure`、`SummarizationRetry` 改为内核内部、不再导出 |

内核外现在用到要搬的名字的只有：CLI `handoff.ts`（`serializeConversation`、`compactionSettingsForWindow`、`DEFAULT_COMPACTION_SETTINGS`）、CLI `workspace.ts`（`SummaryModel`）；其余都只在测试里（逐个 `git grep -w` 过）。`estimateContextTokens`（ext-provider-anthropic）、`estimateStringTokens`/`estimateTokens`（CLI TUI、ext-codemode）留在内核，不受影响。

## 数据/格式

会话格式不变：`compaction`（`session.ts:79–90`）、`branch_summary`、`context_edit` 条目的字段一个不动，投影规则（`projection.ts`）不动，`COMPACTION_SUMMARY_PREFIX` 等线格式常量（`openai.ts:32` 起）不动。新包写出的 `details`（`readFiles`、`modifiedFiles`）与现在相同。旧会话、gopan 存的条目、pi 1.2 会话夹具（`test-fixtures/pi-1.2.0-session.jsonl`）照样投影。

## 设计

### 1. 内核留什么、搬什么（按文件）

| 文件 | 处理 |
|---|---|
| `compaction.ts`（947 行） | 拆三份：token 估算（63–233 行里除 `compactionSettingsForWindow`、`shouldCompact` 外，约 150 行）→ 内核新文件 `context-usage.ts`；`requestSummary`、`completeText`、`getSummarizationFailure`（约 100 行）→ 内核新文件 `completion.ts`（内部，`Agent.completeText()` 与 `Complete` 都用它）；其余（设置、切点、提示词、序列化、文件操作、准备、`runCompaction`，约 690 行）→ 新包 |
| `compaction-run.ts`（161 行） | 留内核，编排不变：flush → 取路径 → **`compactor.prepare`** → `session_before_compact` → cancel / 扩展给的 result / **`compactor.compact`** → 校验 → 计价 → 写条目（补 system 检查点）→ `session_compact`；失败 → `session_compact_failed`。只有加粗的两处从直接调算法改成经压缩器 |
| `branch.ts`（272 行） | `collectEntriesForBranchSummary` 与 `CollectEntriesResult`（约 30 行）挪进 `navigation.ts`；其余（准备、提示词、生成）→ 新包。`branch.ts` 删除 |
| `navigation.ts`（134 行） | 留内核。`generateBranchSummary(host.summaryTransport(), …)`（78 行）改成 `host.compactor?.summarizeBranch?.({ … complete })`；`reserveTokens` 不再由内核给（`branchSummary.reserveTokens` 随压缩器走） |
| `turn-recovery.ts`（133 行） | 留内核。溢出分支（56–87 行）前加"有压缩器"的条件，见第 4 节 |
| `agent.ts` | 删 `compactionSettings`、`branchSummaryReserveTokens`、`summaryModel` 字段与 `effectiveCompactionSettings()`；`summaryTransport()` 收进 `Complete` 的实现（`route` 取代 `summaryModel`）；轮前一步见第 2 节 |
| `agent-internals.ts`（31、33、40、72–78 行） | 去掉压缩设置相关成员，加 `compactor` 与 `complete(source, emit)` |
| `subagent-spawn.ts:119` | `compaction: host.compactionSettings` 换成 `compactor: host.compactor`（P49 的更小窗口照旧经 `config.contextWindow` 传，102–108 行不动）。同文件的权限部分以 P66 落地后的代码为准 |
| `nested-calls.ts:38`、`:95` | 见第 6 节 |

### 2. 三个时机（行为不变的写法）

- **轮前**（`agent.ts:1751–1782`）：先看手动请求（`pendingCompaction`，原样）；否则 `compactor?.shouldCompact?.(this.getContextUsage())` 为真时按 `"threshold"` 压。现在的条件 `config.contextWindow !== undefined && shouldCompact(...)` 整体挪进新包的 `shouldCompact`（没有窗口返回 false）。压缩仍在 `turn_start` 之前、仍是"失败只报告不抛"（D14），`compaction` / `compaction_failed` AgentEvent 原样发。
- **手动**：`Agent.compact()` 照旧占运行槽（`beginOperation("compact")`）、`abort()` 照旧取消；只是没有压缩器时直接 reject `unsupported`，不占槽。`ctx.compact()` 只在有压缩器时存在，排到下一轮前，同现在。
- **溢出**：见第 4 节。

### 3. 摘要请求的通道（`Complete`）

现在 `summaryTransport()`（`agent.ts:1203–1232`）+ `summarizationRetry()`（`agent.ts:1290–1306`）+ `completeText()`（`compaction.ts:814`）合起来就是"在当前模型上发一次摘要请求"。内核把三者收成一个 `Complete` 函数交给压缩器：

- 走 Agent 当前 transport 时：当前模型、当前思考档位、`cacheRetention: "none"`、`before_provider_headers` 与 provider 事件钩子——和现在逐字一样。
- `route` 给了（压缩器配了摘要模型）时：走那条 transport 和模型，不带思考档位，钩子照样过——和现在 `summaryModel` 的行为一样。
- 重试用 Agent 的 `RetrySettings` 与 `Platform.sleep`，`summarization_retry_*` 事件按调用方（`compaction` 带 reason / `branchSummary`）发——CLI 渲染不用改。
- 新包的 `runCompaction`、`generateSummaryWithUsage`、`generateBranchSummary` 的参数从 `(transport, …, retry)` 换成 `(complete, …)`；`maxTokens` 由压缩器按"摘要模型的上限 ?? `request.maxOutputTokens` ?? 0.8 × reserve"算，和现在 `summaryMaxTokens()` 的结果一样。

### 4. 溢出恢复

`turn-recovery.ts:58–87` 的语义保持："溢出 → 把失败的那次移出上下文 → 压一次 → 重跑这一轮；成功的请求复位；第二次溢出报 `Context overflow recovery failed after one compact-and-retry attempt…`"。改动只有一处：整个溢出分支加上 `host.compactor !== undefined` 条件。

- 有压缩器：完全同现在（`willRetry: true`、`reason: "overflow"`、事件同序）。
- 没有压缩器：不进分支，不发任何压缩事件，失败的那次也不移出上下文；溢出不在可重试之列（`retry.ts:231`），所以落到"重试用完 / 降级 / `agent_end`、返回 error"那条路，和别的不可重试错误一样。

### 5. 事件

| 事件 | P67 后 |
|---|---|
| `session_before_compact` | 内核照旧发、时机照旧（只在压缩器 `prepare` 返回非空后）；`preparation` 变成 `unknown`，其余字段（`customInstructions`、`reason`、`willRetry`、`signal`）与返回值（`cancel`、`result`）不变。扩展给的 `result` 照旧跳过 `compactor.compact` |
| `session_compact`、`session_compact_failed` | 不变 |
| `session_before_tree`、`session_tree` | 不变；扩展给了 `summary` 就不问压缩器 |
| AgentEvent `compaction`、`compaction_failed`、`summarization_retry_*` | 不变 |

`hooks.test.ts` 不涉及压缩；`loop-steps.test.ts:91`（"compaction runs before turn_start…"）与 `run-slot.test.ts` 的顺序断言在装上压缩器后应原样通过——这是本阶段"行为不变"的主要证据。

### 6. `nested-calls.ts` 里的工具名表

`nested-calls.ts:38` 的 `PATH_TOOLS = {read, write, edit}`：嵌套调用的参数太大被省略时，为这三个工具留下 `path`，好让压缩列出文件（D29，`:93–97`）。改成**对任何工具**：参数被省略时，若有字符串 `path` 就留（同样截到 `MAX_KEPT_PATH_CHARS`）。内核不再认工具名；多留的只是别的带 `path` 参数的工具（ls、grep、MCP 工具）的一个短字符串。列不列这些文件由新包按名字决定（它照旧只认 read/write/edit/apply_patch），结果不变。

### 7. 校验压缩结果

内核写 `compaction` 条目前检查 `firstKeptEntryId` 在当前路径上（`prepare` 拿到的那条路径），不在就按失败处理（`compaction_failed: firstKeptEntryId <id> is not on the current branch`，走 `session_compact_failed`，日志不动）。现在内核压缩器给的 id 总在路径上，扩展经 `session_before_compact` 给的 result 却没人查，投影会出错。这是新加的严格性（见待审第 5 点）。

### 8. 子代理

子代理继承父代理的压缩器（`compactor: host.compactor`），和 `transport`、`policy` 一样。P49 的"子代理按更小的窗口压缩"不变：更小的窗口照旧写进子代理的 `config.contextWindow`，压缩器的 `shouldCompact` 读的就是子代理自己的用量和窗口。父代理没有压缩器，子代理也没有。

### 9. 和现有 `context` 钩子的关系

`context` 事件（每次请求前改要发出的消息，不落盘）不动，是"临时改"；压缩是"落盘改"，经条目进日志、所有客户端看到同一份上下文。两者并存。以后"给模型调用的改上下文工具"要的是落盘改：本阶段把写 `compaction` 条目的路径收成 `compaction-run.ts` 里一个内部函数（校验、检查点、计价、刷新、事件），将来那个工具在它和 `context_edit` 之上开能力，本阶段不开放。

## 使用方跟着改的清单（以 grep 为准）

**本仓库**

| 位置 | 改法 |
|---|---|
| `packages/cli/src/workspace.ts:526–567` | `new Agent({...})` 里 `agentOptionsFromSettings` 不再给 `compaction`、`branchSummary`；`summaryModelOption`（`:727`）改成给压缩器；加 `compactor: createCompactor({ settings, branchSummary, summaryModel })` |
| `packages/cli/src/settings.ts:267–292` | `agentOptionsFromSettings` 的返回类型去掉 `compaction`、`branchSummary`；新增一个把 `settings.compaction`、`settings.branchSummary` 换成 `CompactorOptions`（不含模型）的函数；设置文件格式不变 |
| `packages/cli/src/handoff.ts:9`、`:36–38` | 三个名字改从新包引 |
| `packages/cli/package.json`、`npm-shrinkwrap.json` | 加依赖 `@yophon/tau-ext-compaction` |
| `packages/cli/src/hooks-extension.ts:247–267`、各 mode 的渲染（`repl.ts:229–237` 等）、`server/control.ts:108–144` | 不改（事件和 `Agent.compact()` 签名不变）；`control.ts` 已处理 `cancelled`，`unsupported` 在 CLI 不会出现（CLI 总装压缩器） |
| `packages/ext-subagents` | 源码不改（`agents.ts` 的 `autoCompactWindow` 经 spawn 的 `contextWindow` 传）；`test/p49.test.ts` 的 `SUMMARIZATION_SYSTEM_PROMPT` 改从新包引 |
| `packages/protocol`、`packages/web` | 不改（`thread/compact`、`TaskKind "compaction"` 是 CLI 层的） |
| 根 `package.json` | `check:types` 与 `test` 加 `packages/ext-compaction` |
| `scripts/check-kernel-purity.mjs:26` 一带 | 加 `{ dir: "ext-compaction", external: ["@yophon/tau-kernel"] }` |
| `scripts/release-lib.mjs:22` 一带 | 包清单加 `ext-compaction` |
| `scripts/smoke-dialects.mjs:82–83`、`:142` | `compaction: { keepRecentTokens: 1 }` 换成 `compactor: createCompactor({ settings: { keepRecentTokens: 1 } })` |
| `scripts/smoke-quickjs.mjs`、`smoke-quickjs-legacy.mjs` | 新入口 `test-fixtures/quickjs/vm-entry-compaction.ts`：裸 QuickJS 里装压缩器、mock 模型下 `agent.compact()` 出一条摘要（P64 的做法：独立入口，不进 `vm-entry.ts`，免得影响最小入口的体积基线） |
| `scripts/bench-long-session.mjs:186–188` | 不改（直接写 `recordCompaction`，内核接口不变） |
| 文档 | `architecture.md`（代码地图里 compaction/branch/compaction-run/navigation 几行、「Agent 的运行」里所有 LLM 请求一条、「会话日志是唯一事实」的压缩一条、扩展包一节加新包）、`docs/zh/cli/settings.md` 的 compaction 说明（若写了"内核"）、`decisions.md` 加 D67、roadmap 阶段行、README 两份的包列表、CHANGELOG |

**gopan（只写说明，本阶段不改）**

gopan 现在传了 `contextWindow`（`gopan/web/src/assistant/agent.ts:223`；网页从 3.30.0 起传，安卓与服务器的运行时到 3.31.0 才重新生成，三处都有自动压缩是 3.32.0 起，据 gopan 会话 2026-12-09 更正），用的是 P63 的内核，所以**今天有自动压缩**。同步到 P67 之后的 tau，如果不装压缩器，自动压缩会**悄悄没掉**，长对话会以上下文溢出报错结束。同步时要：

- `web/scripts/vendor-tau.mjs:15` 与 `web/scripts/build-assistant-runtime.mjs:16` 两份 `TAU_PACKAGES` 加 `ext-compaction`；
- `web/vite.config.ts:24–29`、`web/tsconfig.json:22–27` 手写别名各加一行；
- 网页/桌面端 `agent.ts`、QuickJS 与服务器 qjs 用的 `runtime.ts` 建 Agent 时传 `compactor: createCompactor()`（新包纯 ES，四处都能跑）。

**tau-freehand（只写说明）**

`../tau-freehand/packages/core/src/harness.ts:241`（`session_before_compact` 返回 cancel）与 `:267`（`compaction: { enabled: false }`）都删掉：不传压缩器就不压缩。`AgentOptions.compaction` 不存在了，不删会编译失败。溢出时直接报错，和现在"压缩被取消 → 报错"的结果一样，只是少一条压缩失败事件。它的 `agentOptions()` 类型里的 `"compaction"`（`:69`）一并去掉。

## 测试怎么分

| 文件 | 处理 |
|---|---|
| `kernel/test/compaction.test.ts` | 拆：token 估算的用例留内核（改名 `context-usage.test.ts`）；切点、准备、设置按窗口缩放、`shouldCompact`、摘要的用例搬到 `ext-compaction/test/` |
| `kernel/test/compaction-log.test.ts` | 算法部分（`prepareCompaction`、`findCutPoint`、`runCompaction` 在日志上）搬新包；装上压缩器跑 Agent 的部分留内核 |
| `kernel/test/branch.test.ts` | `collectEntriesForBranchSummary` 的用例留内核；`prepareBranchEntries`、`generateBranchSummary`、`BRANCH_SUMMARY_PREAMBLE` 的搬新包；`navigateTo` 的用例留内核并装压缩器 |
| `kernel/test/p48.test.ts` | 摘要输出上限（算法）搬新包；Agent 层的留 |
| `kernel/test/nested-calls.test.ts`、`p55.test.ts` | 用 `extractFileOpsFromMessage`、`computeFileLists`、`prepareBranchEntries` 的用例搬新包；嵌套记录留 `path` 的用例留内核并按第 6 节改（新增"非 read/write/edit 的工具也留 `path`"） |
| `run-slot.test.ts`、`loop-steps.test.ts`、`p40.test.ts`、`hf-loop.test.ts`、`p42.test.ts`、`p53.test.ts`、`transcript.test.ts`、`wire-strict.test.ts`、`transport.test.ts`、`projection.test.ts`、`tool-surface.test.ts` | 留内核。凡传 `compaction: {…}`、`branchSummary`、`summaryModel` 的地方改成 `compactor: createCompactor({…})`，经相对路径 `../../ext-compaction/src/index.ts` 引（P68 规格书里内核测试引 tools 包的同一做法）；断言不动 |
| `barrel.test.ts` | 更新出口与 INTERNAL 清单 |
| CLI `test/p40.test.ts`、`p53.test.ts`、`hub-native-clients.test.ts`、`acp.test.ts`、`subcommands-and-small-modules.test.ts` | 经设置文件给压缩项的，走 workspace 自然装上；直接建 Agent 的改法同上 |
| `ext-subagents/test/p49.test.ts` | 改引用 |

**新增（内核）**，用一个测试里的假压缩器和"不装"两种：

1. 不装压缩器：有 `contextWindow` 也不会在轮前压；溢出结束本次运行并返回错误、不发任何压缩事件、失败的那次留在上下文；`Agent.compact()` reject `unsupported` 且不占槽；`ctx.compact` 不存在；`navigateTo` 移动叶子、不写分支摘要；`getContextUsage()` 不带 `reserveTokens`。
2. 假压缩器：`prepare` 返回 undefined 时不发 `session_before_compact`；`session_before_compact` 收到的 `preparation` 就是 `prepare` 的返回值；cancel 与扩展给的 result 照旧（后者不调 `compact`）；`firstKeptEntryId` 不在路径上 → `session_compact_failed`、日志不动；`reserveTokens` 进 `getContextUsage()`；子代理拿到同一个压缩器、`shouldCompact` 看到的是子代理更小的窗口；`complete` 走当前 transport 时带思考档位与 `cacheRetention: "none"`、给了 `route` 时走 route 且不带思考档位，两者都过 `before_provider_headers`；重试事件带正确的 `source`。

**新增（新包）**：`createCompactor()` 默认设置与 `DEFAULT_COMPACTION_SETTINGS` 一致；`shouldCompact` 没有窗口时 false；`reserveTokens` 按窗口缩放（同 `compactionSettingsForWindow`）；`summarizeBranch` 的 `reserveTokens` 取 `branchSummary.reserveTokens ?? settings.reserveTokens`。

## 范围内

- 内核新文件 `compactor.ts`、`context-usage.ts`、`completion.ts`；`compaction-run.ts`、`navigation.ts`、`turn-recovery.ts`、`agent.ts`、`agent-internals.ts`、`subagent-spawn.ts`、`nested-calls.ts`、`extension-events.ts`、`extension-types.ts`、`index.ts` 按上文改；`compaction.ts`、`branch.ts` 删除（内容分去三处）。
- 新包 `packages/ext-compaction`（纯 ES、进纯度门禁、`createCompactor` 与搬来的导出）。
- 第 7 节的 `firstKeptEntryId` 校验；第 6 节的 `path` 通用化。
- 清单里的 CLI、脚本、配置、测试、文档逐项改；`smoke:quickjs`、`:legacy` 加压缩入口。
- 「gopan 要怎么改」「tau-freehand 要怎么改」写成说明。
- 量体积并记进实施记录。

## 范围外（明确不做，防蔓延）

- 给模型调用的改上下文工具（"两种都要"的第二种）：之后单独立阶段，建在本阶段收好的写入路径与 `context_edit` 上。
- 新的压缩策略、改提示词、改切点算法、改任何默认值：搬家，行为不变。
- `ExtensionAPI.registerCompactor()`（见待审第 1 点，推荐不做）；给扩展开放 `ctx.complete()`（第 3 点，推荐不做）。
- 会话格式、投影规则、`context` 事件。
- `Agent.completeText()`（P34f 会话标题）：留内核，只改成用 `completion.ts`。
- 工具搬家（P68）、权限（P66）、fallback 与 aside。
- 改 gopan、tau-freehand 仓库；发 npm（技术债 #13 照旧）。
- 体积门禁（Backlog H）：只量一次。

## 验收清单

- [x] `packages/kernel/src` 里没有 `compaction.ts`、`branch.ts`；`git grep -nE '"(read|write|edit|apply_patch)"' packages/kernel/src` 除 P68 前仍在内核的编码工具文件外无结果（P66 搬走权限后的口径）。
- [x] 不装压缩器的 6 条行为（测试第 1 组）通过。
- [x] 假压缩器的契约（测试第 2 组）通过。
- [x] 装上 `createCompactor()` 后，`loop-steps.test.ts`、`run-slot.test.ts`、`p40.test.ts`、`hf-loop.test.ts` 等原有顺序与行为断言不改即通过。
- [x] `npm run check`、`npm test` 全绿；`smoke:quickjs`、`smoke:quickjs:legacy`（含新的压缩入口）、`smoke:quickjs:mcp`、`smoke:web` 通过。
- [x] 真 CLI e2e（mock 模型、临时 HOME）：小 `--context-window` 的长会话触发自动压缩、TUI 或 REPL 显示 `[compacted: …]`；mock 先返回上下文溢出再返回正常，溢出恢复压一次并重跑成功；`/compact` 出摘要；`/tree` 切分支写出分支摘要（`summarize` 开）。
- [x] 体积：只引入 `Agent` 的入口、"gopan 那样"的入口各量一次（P66 后的数由 P66 记），P67 后再量；新包单独打包量一次。估算：压缩与分支摘要现在约占 16.7 KB（compaction 12.2、compaction-run 1.5、branch 3.0），留在内核的 token 估算、摘要通道与编排约 4–5 KB，预计只引入 `Agent` 的入口降 11–13 KB（估算，没实测）。
- [x] DoD 通用项（见 development.md）：文档逐条对代码、decisions.md 记 D67、roadmap 阶段行；提交 `0dde848`，push 后 CI run 48280453174 全绿：三路 gate、smoke（含 `smoke:pack`）、dialects。

## 风险与开放问题

- **gopan 会悄悄丢掉自动压缩**：它现在靠"传 `contextWindow`"拿到压缩，P67 后不装压缩器就没有。实施记录与 gopan 说明里要写醒目；建议 gopan 下次同步时把"装压缩器"和同步放在同一个提交。
- **扩展给的压缩结果多了校验**（第 7 节）：以前能写进去的坏 `firstKeptEntryId` 现在会失败。仓库里没有这样的扩展；对外是更正而非退化。
- **`preparation` 变成 `unknown`**：读它字段的扩展要自己断言成新包的 `CompactionPreparation`。仓库内外现在没有读它的扩展（只有内核自己）。
- **内核测试经相对路径引新包**：靠 Node ESM 按真实路径去重保证同一份模块；实现时先写一个跨包 `instanceof TauError` 的测试确认（P68 规格书同一条）。
- **与 P66 的交叉**：两阶段都改 `agent.ts`、`subagent-spawn.ts`、`extension-types.ts`、`index.ts` 与 CLI `workspace.ts`；P67 在 P66 合入后再动手，冲突按 P66 之后的代码解。`AgentSpawnOptions` 与 `createAgent` 的权限字段以 P66 落地后的代码为准。
- **用户钩子 PreCompact/PostCompact**（`hooks-extension.ts:247–267`）只在装了压缩器时才会触发；CLI 总装，所以不变。若以后 CLI 允许关掉压缩器，要在文档里写明钩子随之不触发。

## 设计选择（已定：九点全按推荐，用户「按你建议来」）

1. **压缩器经 `AgentOptions.compactor` 注入（推荐），还是加 `ExtensionAPI.registerCompactor()`？** 推荐前者：和 `transport`、`policy` 同一种注入缝，子代理继承一行就够，宿主（CLI、gopan）建 Agent 时本来就在拼选项。用户说的"按扩展的方式"指可装可换、不进内核，这个缝满足；扩展照旧能经 `session_before_compact` 返回 `result` 接管某一次压缩。代价：放在 `.tau/extensions` 里的用户扩展不能整个换掉 CLI 的压缩器，只能逐次接管。要支持整个换掉，再加 `registerCompactor` 不迟。
2. **压缩器分两步 `prepare` / `compact`（推荐），还是一步 `compact()`？** 推荐两步：内核才能在"有东西可压"之后、真正花钱之前发 `session_before_compact`（取消、接管），事件语义和顺序与现在一致，用户钩子 PreCompact 不变。一步的写法更简单，但要么 `session_before_compact` 在不知道有没有东西可压时就发，要么挪进压缩器、由各压缩器自己守约，顺序测试都要改。
3. **分支摘要放在 `Compactor.summarizeBranch?`（推荐），还是改由扩展在 `session_before_tree` 里给摘要、为此给 `ExtensionContext` 开一个 `complete()`？** 推荐前者：不新增扩展 API，`session_before_tree` 的"扩展给摘要就不生成"原样保留，摘要模型、重试、事件都走同一个 `Complete`。后者更通用，但多一个对所有扩展开放的发请求能力，还要定它和别的 `session_before_tree` 处理器的先后。
4. **`session_before_compact.preparation` 改成 `unknown`（推荐），还是内核保留一个通用的准备结果类型？** 推荐 `unknown`：准备结果的形状是压缩策略的一部分，内核不该规定；新包导出具体类型。
5. **内核校验 `firstKeptEntryId` 在当前路径上（推荐）？** 推荐：压缩器从内核外来，写坏会破坏投影；成本是几行。
6. **`nested-calls.ts` 对任何工具保留 `path`（推荐），还是留着名字表、或者干脆不保留？** 推荐对任何工具保留：内核不认工具名，压缩列文件的结果不变，多留的只是短字符串。不保留会让大参数的嵌套 write 在摘要里漏掉文件（D29 修过的问题）。
7. **没有压缩器时 `Agent.compact()` reject `unsupported`、`ctx.compact` 不提供（推荐），还是静默不做？** 推荐明确报错：静默会让宿主以为压过了。
8. **包名 `@yophon/tau-ext-compaction`（推荐），还是 `@yophon/tau-compaction`？** 推荐前者：`ext-provider-*` 提供的也是注入缝对象（transport）而不是 `(api) => void`，`ext-` 前缀在 tau 里本来就指"内核之外、按需装的能力"。
9. **内核里那些装压缩器的旧测试经相对路径引真压缩器（推荐），还是改写成假压缩器？** 推荐引真的：断言一字不改，就是"行为不变"最直接的证据；假压缩器只用来测新契约。

## 实施记录（2026-12-09）

- **内核**：新文件 `compactor.ts`（注入缝 `Compactor` 与 `CompactorRequest`、`BranchSummaryRequest`、`CompleteRequest`、`Complete`，`CompactionReason`、`CompactionResult` 搬到这里，`extension-events.ts` 照旧导出 `CompactionReason`）、`context-usage.ts`（token 估算与 `ContextUsage`）、`completion.ts`（摘要请求的通道，`completeText`、`getSummarizationFailure`、`SummarizationRetry` 改为内部，列进 barrel 测试的 INTERNAL）；`compaction.ts`、`branch.ts` 删除，`collectEntriesForBranchSummary` 挪进 `navigation.ts`。`compaction-run.ts` 经 `compactor.prepare` / `compactor.compact`，写条目前查 `firstKeptEntryId` 在当前分支上；`navigation.ts` 经 `compactor.summarizeBranch`；`turn-recovery.ts` 的溢出分支加上"有压缩器"；`agent.ts` 去掉 `compaction`、`branchSummary`、`summaryModel` 三个选项与 `SummaryModel` 类型，加 `compactor`，`summaryTransport(route)` 取代摘要模型那条路，`complete(source, emit, signal)` 交给压缩器，`compact()` 没有压缩器时 reject `unsupported` 且不占槽，`ctx.compact` 只在有压缩器时提供，`getContextUsage().reserveTokens` 取 `compactor.reserveTokens`；子代理继承压缩器；`nested-calls.ts` 对任何工具保留 `path`。内核里除 P68 前仍在的编码工具文件外，没有工具名和补丁读取（验收的 `git grep` 只剩 `coding-tools.ts` 与 `index.ts` 的 `patchTargets` 导出）。
- **新包 `@yophon/tau-ext-compaction`**（`packages/ext-compaction`，纯 ES，进纯度门禁与发版清单）：`src/compaction.ts`（设置、阈值、切点、提示词、序列化、文件操作、准备、`runCompaction`）、`src/branch.ts`（分支摘要）、`src/index.ts`（`createCompactor`、`CompactorOptions`、`SummaryModel` 与 26 个原样搬来的导出）。
- **CLI**：`workspace.ts` 给每个 Agent 装 `createCompactor({ ...compactorOptionsFromSettings(settings), summaryModel })`；`settings.ts` 的 `agentOptionsFromSettings` 不再给 `compaction`、`branchSummary`，新增 `compactorOptionsFromSettings`（设置文件格式不变）；`handoff.ts` 改从新包引三个名字；依赖与 shrinkwrap 加新包。
- **和规格的出入**：
  1. 内核多导出一个 `completeOver(transport, signal?)`：在 Agent 之外（测试、工具）给压缩器的函数一个 `Complete`（不重试、不过钩子、`route` 照用）。新包的测试靠它调 `runCompaction`、`generateBranchSummary`。
  2. 新包的 `generateSummaryWithUsage`、`generateSummary`、`runCompaction`、`generateBranchSummary` 第一个参数是 `Complete`，不再收 `signal` 与 `retry`（都绑在 `Complete` 里）；`runCompaction` 的参数是 `(complete, preparation, customInstructions?, summaryMaxTokens?)`。
  3. 子代理继承的压缩器带着摘要模型，所以子代理的压缩摘要也走摘要模型；以前子代理只继承压缩设置，摘要用子代理自己的模型。
  4. 不装压缩器又有窗口时，`read` 的 `allow_large` 按 16384 的固定保留量算（以前缺省设置按窗口缩小）；CLI 总装压缩器，行为不变。
  5. 测试没按规格书拆成 `context-usage.test.ts`：内核的 `compaction.test.ts` 留 token 估算与 Agent 层用例；只看算法的用例（切点、迭代摘要、拆分轮次、序列化、两条 P48 输出上限、四条 `prepareBranchEntries`）搬到 `ext-compaction/test/compaction.test.ts`、`branch.test.ts`，断言不改；`nested-calls.test.ts`、`p55.test.ts`、`run-slot.test.ts`、`transport.test.ts` 只把 import 改指新包。
- **测试里改了什么**：
  - 原有顺序与行为断言一字未改。传 `compaction: {…}` 的改成 `compactor: createCompactor({ settings: {…} })`（内核 13 个文件、CLI `p57-hub`、`scripts/smoke-dialects.mjs`）；`p53` 的 `summaryModel` 挪进 `createCompactor`。
  - 靠内核缺省压缩的用例加 `compactor: createCompactor()`：内核 `branch.test.ts` 的 `twoTurnAgent`、`p40.test.ts` 的 tree 夹具、`p49.test.ts` 的保留量用例、`registry.test.ts` 的过期 ctx 用例（`ctx.compact` 只在有压缩器时存在）、`run-slot.test.ts` 的"没东西可压"那个 Agent、`compaction.test.ts` 的取消用例；ext-subagents `p49.test.ts` 的父代理（子代理继承它才会压缩）。
  - `compaction.test.ts` 的接管用例：`event.preparation.firstKeptEntryId` 改成先断言成新包的 `CompactionPreparation`（`preparation` 现在是 `unknown`）。
  - CLI 两处断言随接口改：`p40.test.ts` 的 `agentOptionsFromSettings` 期望值去掉 `compaction`、`branchSummary`，同样的值改由 `compactorOptionsFromSettings` 断言；`p53.test.ts` 的 `agentOptionsFromSettings(settings).compaction` 换成 `compactorOptionsFromSettings(settings).settings`，期望值不变。
  - 新增：内核 `p67.test.ts` 13 个（不装压缩器 4 个：不按阈值压、溢出结束运行且失败的那次留在上下文、`compact()` 报 `unsupported` 不占槽且没有 `ctx.compact`、切分支不写摘要不发请求；契约 8 个：没东西可压不发事件、`session_before_compact` 拿到的就是 `prepare` 的返回值、扩展给的结果跳过 `compact`、`firstKeptEntryId` 不在分支上则失败且日志不动、保留量来自压缩器、`complete` 走自己的摘要路径或 `route`（思考档位、`cacheRetention`、请求头钩子）、重试事件带 `source`、子代理拿到同一个压缩器且阈值检查看到子代理更小的窗口；切分支问 `summarizeBranch` 1 个）；新包 `compactor.test.ts` 5 个。
- **冒烟**：新入口 `test-fixtures/quickjs/vm-entry-compaction.ts`（老引擎经 `vm-entry-compaction-legacy.ts` 先加 polyfills）：两轮对话、一次手动压缩（拆分轮次，两次摘要请求）、一次切分支的分支摘要；`smoke:quickjs`、`smoke:quickjs:legacy` 各跑一遍，期望 `checkCompaction` 两边相同。
- **e2e**（真 CLI `--repl`，mock 模型与临时 HOME，脚本放临时目录不入库）：`-w 2000` 时第二轮前按阈值压缩（`[compacted: ~1915 tokens summarized]`）；设置文件 `compaction.keepRecentTokens: 100`、`-w 100000` 时 mock 先回一次上下文溢出，压缩（两次摘要请求）后重跑这一轮拿到回答；`--continue` 后 `/compact` 出 `Compacted: ~1910 tokens summarized.`；`/tree <q3>` 回到 q3 之前，mock 收到分支摘要请求，会话文件末尾是 `branch_summary`。
- **DoD**：`npm run check` 通过（biome 格式化 27 个文件，shrinkwrap 重生成）；`npm test` 1503 个，1499 通过、4 跳过、0 失败（P66 后 1485 个）；`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:web` 通过；`smoke:quickjs:mcp` 两次断言都通过，第二次退出时报技术债 #40 的 libuv 断言（退出码 127）。`smoke:pack` 在 Windows 跑不了（#37），由 push 后 CI 的 smoke 补上，已通过。
- **数字**：`packages/kernel/src` 15,138 → 14,337 行；内核公开导出 402 → 380 个；新包源码 1,006 行、29 个导出。打包体积（esbuild `platform: "neutral"`、minify、`target: es2022`）：

  | 入口 | P66 后 | P67 后 |
  |---|---|---|
  | 只引入 `Agent` | 124.4 KB | 108.9 KB |
  | gopan 那样引入（Agent、createCodingTools、会话、平台、扩展注册表） | 155.3 KB | 143.4 KB |
  | `Agent` + `createCompactor` | — | 125.2 KB |
  | gopan 那样 + `createCompactor`（gopan 同步后实际的形态） | — | 156.1 KB |

  只引入 `Agent` 的入口降了 15.5 KB，比规格书估的 11–13 KB 多：`apply-patch.ts` 的解析部分随压缩一起不再被带上（P66 后只剩压缩在用 `patchTargets`）。
- **提交与 CI**：`0dde848`（用户：「push，以后直接push即可」）；push 后 CI run 48280453174 全绿：三路 gate（Ubuntu Node 22/24、Windows Node 22）、smoke（含 `smoke:pack`）、dialects。
