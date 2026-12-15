# Phase 114：轻量循环公开入口 规格书

> 状态：已完成（2026-12-15）。2026-12-15 经用户确认开工（「可以，去搞吧」）
> 对应 roadmap 阶段：Phase 114

## 目标

已有消息存储的宿主可以不带 `AgentCore`、会话日志和扩展注册表，直接用 tau 的标准轮次循环跑一次问答或一段工具循环：`import { runLoop } from "@yophon/tau-kernel/loop"`。[P111](phase-111-loop-lab.md) 和 [P112](phase-112-loop-recovery.md) 的测试夹具转成正式入口，并解决 P112 留下的结束标记中断窗口。之后 tau 对外有两种主要用法（轻量循环、默认 `Agent`）和一个高级入口（`compose` / `standard` 自选部件）。

## 参照

| 来源 | 读后结论 |
|---|---|
| pi 1.4.0 `packages/agent/src/agent-loop.ts`（`agentLoop`、`agentLoopContinue`） | 拿：调用方每次传入历史和模型流函数，续接是单独的显式调用。偏离：tau 用 `input` 省略表示续接，一个函数；历史校验失败直接拒绝，不自动修复 |
| pi `coding-agent/src/core/session-manager.ts` | 拿：逐条追加。偏离：追加回调带"本条提交后本次运行是否结束"，让宿主在同一事务里落盘 |
| tau P111、P112 夹具与实测 | 复用 `createTurnLoop`、`LoopCommitter`、`LoopInput`、`ToolBatchRunner`，不写第二套循环 |

## 接口草案

```ts
// @yophon/tau-kernel/loop  —— 这条入口到 AgentCore、会话日志、扩展注册表、工具批次没有值依赖
export interface LoopOptions {
	model: string;
	transport: ChatTransport;
	/** 省略表示从未回答的历史续接。 */
	input?: UserContent;
	history?: readonly AgentMessage[];
	systemPrompt?: string;
	thinkingLevel?: ThinkingLevel;
	signal?: TauAbortSignal;
	/** 与 AgentOptions.maxTurnsPerPrompt 同义，省略为不限。 */
	maxTurns?: number;
	/** 来自 @yophon/tau-kernel/loop/tools 的 fixedTools()。省略时模型发来的工具调用得到配对的错误结果。 */
	tools?: LoopTools;
	/**
	 * 每条消息在发布事件和启动工具之前调用，拒绝则本次运行在此停止。
	 * info.final：本条落盘后这段历史不会再请求模型（无工具调用的助手消息，
	 * 或整批都要求结束时的最后一条工具结果），与本次运行怎么结束无关。
	 * 宿主把它和消息写进同一事务。
	 */
	append?: (message: AgentMessage, info: { readonly final: boolean }) => void | Promise<void>;
}
export function runLoop(options: LoopOptions): AsyncGenerator<AgentEvent>;
/** 宿主读回历史时用：最后一条消息和缺结果的工具调用。运行只接受配对完整的历史。 */
export function inspectHistory(history: readonly AgentMessage[]): { last?: AgentMessage; pending: ToolCall[] };

// @yophon/tau-kernel/loop/tools  —— 只有带工具的宿主导入
export function fixedTools(
	tools: readonly Tool[],
	options?: { timeoutMs?: number; sleep?: Platform["sleep"] },
): LoopTools;
```

- 实施时补充：`fixedTools` 的选项比最初的草案多一个 `timeoutMs`（即 `ToolScheduling.timeoutMs`）。调度器只在设了超时时才调用 `sleep`，只收 `sleep` 而没有超时的话这个参数永远用不到。设了 `timeoutMs` 却没给 `sleep` 时，`fixedTools()` 当场抛 `invalid_options`。
- 实施时补充：`final` 为 true 的助手消息包括失败和被取消的回复（`stopReason` 为 `error`、`aborted`），它们带的工具调用不会执行，运行在这条消息后结束。`final` 描述的是历史，不是运行怎么结束：整批都要求结束的批次，即使期间运行被取消或消费方已经离开，最后一条结果仍是 final。其余情况最后一条消息不是 final，这段历史可以续接：轮次上限、连续三次回复在工具调用中被截断、写入被拒绝，以及被取消或被放弃的批次留下中止错误结果（不带 terminate）。

- `LoopTools` 是不透明类型，宿主不接触 `LoopCommitter`、`LoopToolPort` 这些内部类型。
- 事件沿用 `AgentEvent`，与默认 `Agent` 同场景下的请求、历史、事件类型顺序一致。
- 工具调度器只在设了超时时需要计时，`ToolBatchRunner` 对平台的要求收窄为它实际用到的成员，去掉 P111 夹具里三个抛错的占位函数。
- 无工具时的拒绝逻辑与 [no-tools.ts](../../packages/kernel/src/no-tools.ts) 合并成一份。
- `final` 的实现细节由实现者读 [loop-commit.ts](../../packages/kernel/src/loop-commit.ts)、[turn-loop.ts](../../packages/kernel/src/turn-loop.ts) 后定；如果在提交点算不出来，先改本规格书再改代码。

## 数据/格式

不规定宿主的存储格式。内核不引入 SQLite 或任何存储依赖。

## 范围内

- `packages/kernel/src/loop.ts`、`loop-tools.ts`（名称可调），`package.json` 的 `exports` 增加 `./loop`、`./loop/tools`，构建和发布清单同步。
- P111、P112 的测试改为对着正式入口；`test-fixtures/p111` 删除，`test-fixtures/loop-host` 的 SQLite 宿主保留为测试夹具并改用 `info.final`（去掉另写空行标记的做法）。
- 新增崩溃点：最后一条工具结果落盘后立即退出，重启后不得再请求模型；混合批次（部分结果要求结束）继续请求模型；补录的结果不算 `final`。
- `scripts/review/kernel-size.mjs`、`loop-quickjs.mjs` 改测正式入口；`scripts/smoke-pack.mjs` 的独立消费者增加一段轻量循环问答和一次工具调用。
- 打包断言：无工具产物不含 AgentCore、会话日志、注册表、工具批次；体积不高于 P111 的 22,501 字节（带固定工具 35,323 字节）。

## 范围外（明确不做，防蔓延）

- 外部副作用的幂等键、回执查询、自动重试：归宿主和业务系统。内核只保证提交顺序、未配对检测、拒绝盲目续接。
- 审批插件、嵌套调用、动态工具集、后台任务、steering 和 follow-up 队列：需要这些的宿主用 `Agent`。
- 不改默认 `Agent` 的恢复策略，不改会话 JSONL。不动 gopan、tau-freehand。极端并发不测。

## 验收清单

- [x] `runLoop` 与默认 `Agent` 的对照测试（请求、历史、事件类型顺序）通过，覆盖有无工具、续接、取消、流失败、提前退出、无效工具、未配对历史、轮次上限、并行提交。
- [x] 跨进程崩溃测试四个退出点全部通过，工具实际执行次数分别为 0、1、1、1，且最后一个点重启后模型请求数为 0。
- [x] 裸 QuickJS 用正式入口跑通一次工具调用加后续回答，没有平台占位函数。
- [x] 打包断言和体积上限通过。
- [x] 独立安装的消费者从 `@yophon/tau-kernel/loop` 导入并通过类型检查和运行。
- [x] DoD 通用项（见 development.md）。

## 风险与开放问题

- 出现第二套循环语义。对策：只做装配，轮次控制、流读取、提交、调度全部复用现有实现，对照测试守住。
- `final` 判断依赖"整批是否都要求结束"，顺序执行时最后一条提交前才能确定。实现者确认提交点可得到批次大小。
- 与 P113 并行实施：本阶段只动提交与工具端口，不动 `AgentLog` 和 `LoopCapabilities`。

## 实施记录

2026-12-15 实施，与 P113 在同一检出目录并行。

### 做了什么

- [loop.ts](../../packages/kernel/src/loop.ts) 是 `@yophon/tau-kernel/loop`，导出 `runLoop`、`inspectHistory`、`LoopOptions`、`LoopTools`。[loop-tools.ts](../../packages/kernel/src/loop-tools.ts) 是 `@yophon/tau-kernel/loop/tools`，导出 `fixedTools`。`package.json` 的 `exports` 加了两项，发布清单由 `release-lib.mjs` 按现有规则改写到 dist，纯度门禁自动覆盖新入口。根入口 `index.ts` 没有改动。
- `LoopTools` 是只带一个 `unique symbol` 成员的接口，宿主造不出来也看不到里面。内部的装配类型 `LoopToolSource` 放在 `loop-contract.ts`，不从任何入口导出。
- `final` 在提交点算出：[LoopCommitter](../../packages/kernel/src/loop-commit.ts) 剥掉 `terminate` 之前，先算出「这条结果和本批此前已提交的结果是否都要求结束」，作为 `record` 的第三个参数随写入传给日志（新类型 `LoopCommitLog`，默认 `Agent` 的 `SessionCoordinator.record` 不读这个参数，行为不变）。`loop.ts` 的 `record` 记下最近一条助手消息有几个会执行的调用，每提交一条结果减一：助手消息没有会执行的调用时 final 为 true；工具结果在计数归零且提交器给出「整批要求结束」时为 true。批次大小来自助手消息本身，没有改 `ToolBatch` 和 `turn-loop.ts`。
- `maxTurns` 省略为不限，小于 1 或不是数字时在写入任何消息前抛 `invalid_options`。新增 `thinkingLevel`。
- `ToolBatchHost.platform`、`validateScheduling`、`CallTimeout` 对平台的要求收窄为 `Pick<Platform, "sleep">`，夹具里三个抛错的占位函数没有了。
- 无工具时的拒绝逻辑合并为 [no-tools.ts](../../packages/kernel/src/no-tools.ts) 的 `refuseToolCalls`，`noToolExecution` 和 `loop.ts` 都用它。
- `test-fixtures/p111` 删除。`test-fixtures/loop-host` 的 SQLite 宿主把 final 存成消息行上的一列，和消息同一条 INSERT 写入，不再另写空行标记；补录的结果一律写成非 final。
- `scripts/review/kernel-size.mjs`、`loop-quickjs.mjs`、`loop-cost.mjs` 改测正式入口。`scripts/smoke-pack.mjs` 增加 `loop.mjs`（一次问答、一次工具调用加后续回答）和 `loop.ts`（类型检查，含「工具列表不能当 `LoopTools` 传」的反例）。

### 测试

定向 35 项全部通过：`standalone-loop.test.ts` 10 项（原九项对照加 P112 的写入失败一项，改对正式入口）、新增 `loop-entry.test.ts` 11 项、`crash-reopen.test.ts` 4 项、`loop-recovery.test.ts` 10 项（其中 3 项新增）。

- 跨进程崩溃四个退出点：调用落盘后、外部写入后、结果落盘后、要求结束的工具的结果落盘后。工具实际执行次数为 0、1、1、1。最后一个点重启后宿主读到已结束，续接被拒绝，模型请求数为 0，之后的新提问正常回答且不重放工具。
- 整批要求结束时只有最后一条结果是 final；混合批次（任一条不要求结束）全部非 final，模型被再次请求；补录的结果非 final，续接时模型回答一次。
- 整批结束的场景与默认 `Agent` 对照了请求、历史和事件类型顺序。`thinkingLevel` 与 `Agent` 发出的请求一致。
- 裸 QuickJS（无 fetch、定时器、AbortController、TextDecoder、crypto）跑通一次工具调用加后续回答，产物里没有平台占位函数。
- `tsc` 对 kernel、kernel 测试、host-node 三个工程通过；纯度门禁和结构门禁通过。

### 体积

`node scripts/review/kernel-size.mjs`，esbuild 0.28.2，压缩 ESM，字节。

| 入口 | 压缩 ESM | gzip 9 | 上限 |
| --- | ---: | ---: | ---: |
| `@yophon/tau-kernel/loop` | 22,471 | 7,744 | 22,501 |
| 加 `@yophon/tau-kernel/loop/tools` | 35,218 | 11,465 | 35,323 |

实施前夹具已是 22,635 和 35,457（P112 加了 `append` 和历史检查）。压回上限以内靠的是直接用 `TurnLoop` 类而不经 `createTurnLoop` 工厂：工厂挂着的能力声明只有 `AgentCore` 读，轻量循环用不到，省约 460 字节。循环实现是同一个类。无工具入口离上限只剩 30 字节，以后往 `turn-loop.ts`、`loop-commit.ts`、`loop-input.ts` 加东西会先撞到这条断言。

### 与规格的偏差

- `fixedTools` 多了 `timeoutMs` 选项，原因见「接口草案」的补充。
- 复用的是 `TurnLoop` 类而不是 `createTurnLoop` 函数，原因见上。
- 连续三次回复在工具调用中被截断时，标准循环会正常结束本次运行，这时最后一条工具结果不是 final（提交点看不到截断计数）。宿主重启后会续接并再请求一次模型，不会丢消息。
- 本阶段给默认 `Agent` 和「标准循环无工具」两个产物各增加 103 字节（提交器传递终止信息、拒绝逻辑改成共享函数），会计入 P113 的体积验收。

### 未完成

- `npm run smoke:pack` 跑了两次。第一次在全仓构建阶段失败（P113 当时改到一半的 `navigation.ts`、`session-coordinator.ts` 有类型错误）；等类型检查恢复干净后重跑通过，独立消费者从 tarball 安装后运行了 `loop.mjs` 并对 `loop.ts` 做了类型检查。P113 收尾后的最终状态需要再跑一次确认。
- 没有运行 `npm run check` 和全量 `npm test`（并行约束）。验收清单里的「DoD 通用项」和文档归档由主代理统一处理。

### 归档（2026-12-15）

- `npm run check` 通过。
- 两阶段落定后重新量的体积（`node scripts/review/kernel-size.mjs`，esbuild neutral ESM、ES2020、minify，字节 / gzip 9）：

  | 组合 | 压缩 ESM | gzip 9 |
  | --- | ---: | ---: |
  | 默认 Agent | 73,426 | 22,619 |
  | 扩展注册表 | 31,663 | 10,202 |
  | Agent 加注册表 | 100,933 | 30,538 |
  | MiniAgent（P94 夹具） | 50,198 | 15,536 |
  | 标准循环无工具 | 57,311 | 17,635 |
  | 自定义循环无工具 | 45,867 | 14,241 |
  | 轻量循环无工具 | 22,471 | 7,744 |
  | 轻量循环带固定工具 | 35,218 | 11,465 |

  默认 Agent 比 P110 基线（72,809 / 22,342）多 617 字节，其中本阶段约 +103、P113 约 +514。这一项的裁定记在 [P113 规格书](phase-113-contract.md)。这张表是首次交付时的数字，审查修复后的最终值见文末「收尾验证」。
- 既有测试里因本阶段改动的断言：`kernel-surface.test.ts` 的 `exports` 清单加 `./loop`、`./loop/tools` 两项，`barrel.test.ts` 的内部导出清单加 `refuseToolCalls`、`LoopCommitLog`、`LoopToolSource`，并把 `loop.ts`、`loop-tools.ts` 列为独立入口。
- `final` 的口径以 [loop.ts](../../packages/kernel/src/loop.ts) 的 `LoopOptions.append` 注释为准：它描述历史，不描述运行怎么结束。整批都要求结束的批次，即使期间被取消或消费方已离开，最后一条结果仍是 final；被取消或放弃的批次留下中止错误结果时不是 final。「接口草案」补充里「工具执行期间取消、消费方提前退出」两项按这个口径理解。
- 技术债 #51（工具结果与结束标记分两次落盘）还清：`final` 随消息一次写入，第四个崩溃点覆盖。回执身份和幂等归宿主，见 D114。新登记 #52（无工具入口的体积断言只剩 30 字节余量）。
- 文档已归档：[architecture.md](../zh/internals/architecture.md)、[kernel.md](../zh/internals/kernel.md)、[decisions.md](../decisions.md) 的 D114、[roadmap.md](../roadmap.md)、[CHANGELOG.md](../../CHANGELOG.md)、两份 README。

### 审查修复（2026-12-15）

独立审查提出五条，逐条先写复现测试再改，全部落在 [loop.ts](../../packages/kernel/src/loop.ts)。

- **重复的工具调用 ID**：助手回复在落盘前过一遍 `inspectHistory`，同一条回复里 id 重复就抛 `invalid_state`，回复不落盘、不发布，工具一个都不执行。夹具宿主里的重复校验去掉。
- **事件对象与执行对象是同一个**：助手回复改为原地冻结后落盘，事件带的、落盘的和后续执行用的是同一个冻结对象，消费方往里加调用或改 id 会抛 `TypeError`。其余消息仍存冻结的副本，工具和调用方自己的对象不被冻结。夹具宿主对事件做 `structuredClone` 的绕法去掉。
- **取消与 final**：行为不变，`LoopOptions.append` 的注释和上面「接口草案」的补充改成和行为一致，两条测试钉住。
- **消费者提前退出会卡住**：不再用 `yield*` 委托，改为手动迭代，消费者退出或运行抛错时先取消、再关闭内部迭代器。
- **`maxTurns` 类型**：显式要求是数字，`"1"`、`true`、`[3]` 都抛 `invalid_options`。

默认 `Agent` 有第二条和第四条的同类问题，临时脚本实测：消费方往 `assistant_message.content` 里加一个调用，工具多执行一次，日志里的回复仍只有一个调用，下一次请求带着两条工具结果；模型通道在 `finally` 里等取消信号时，消费者 `return()` 一直挂着（`RunLifecycle.run` 也是 `yield*`，且流式阶段退出不触发取消）。这次没有改默认 `Agent`。

`loop-entry.test.ts` 新增 6 项，共 17 项。定向测试 `p111`、`p114`、`p112` 共 41 项，40 项通过，失败的 1 项是体积断言。

| 入口 | 审查修复后 | 其中共享模块以外 | 上限 |
| --- | ---: | ---: | ---: |
| `@yophon/tau-kernel/loop` | 22,643 | 22,486 | 22,501 |
| 加 `@yophon/tau-kernel/loop/tools` | 35,386 | 35,231 | 35,323 |

五条修复本身让两个入口各多 15 和 13 字节，仍在上限内（第三列，`turn-loop.ts` 和 `loop-input.ts` 取提交时的版本量出）。超出的 142 和 63 字节来自同时进行的 P113 修复：`turn-loop.ts` 多 110 字节、`loop-input.ts` 多 47 字节（写入失败时把未落盘的消息放回队列）。体积断言的上限没有改，等裁定。

### 审查修复第二轮（2026-12-15）

上一节里留给默认 `Agent` 的两条和 `landAfterTurn` 一并修掉，每条先写修前失败的测试（[agent-events.test.ts](../../packages/kernel/test/agent-events.test.ts)，5 项）。

- **回复事件不能被改成多执行工具**：[LoopCommitter.commitReply](../../packages/kernel/src/loop-commit.ts) 在 `message_end` 处理器跑完之后把回复原地冻结，再落盘和返回。日志存的副本、`assistant_message` 事件带的对象、循环取工具调用的对象内容一致，后两者是同一个冻结对象。处理器照旧可以就地改或整条替换。轻量循环走同一个提交器，`loop.ts` 自己的冻结函数换成 `message-copy.ts` 的 `deepFreeze`。
- **丢弃生成器先取消再关闭**：P83 规格写的是「提前关闭时取消未开始的工具，等待已开始的调用收尾，阻止下一轮请求」，丢弃 `prompt()`、`resume()` 的生成器本来就是取消，只是此前只有在工具批次里退出才真的取消。[RunLifecycle.run](../../packages/kernel/src/run-lifecycle.ts) 改为手动迭代：消费者 `break`、`return()`、`throw()` 时先取消本次运行，再关闭驱动，批次里已开始的调用照旧收尾并落盘。运行自己抛错不算取消。`startPrompt()`、`startResume()` 的退订不经过这条路径，退订后运行照常跑完。
- **`landAfterTurn`**：确有同样的丢消息场景。循环运行中用 `triggerTurn: false` 发的两条消息，在轮末落盘时第一条写失败，两条都已从队列取出，第二条再没有机会提交。按 P113 对 `nextTurn` 的写法改：逐条确认后才离开，失败时剩下的经新增的 `LoopInput.restoreAfterTurn` 放回队首，由本次运行离开循环时的最后一次落盘或下一次运行的轮末提交，顺序不变。

对外行为的变化：

- `assistant_message` 事件里的消息、`tool_start` 里的 `toolCall` 是冻结对象，就地修改会抛 `TypeError`。模型通道交出的 `content` 随回复一起被冻结。
- 消费者在运行结束前丢弃生成器，`agent_settled` 处理器收到的 `aborted` 为 true，运行的取消信号会触发。此前只有在工具批次中退出才是这样，流式阶段退出是 false。`loop-capabilities.test.ts` 里对应的一条断言从 `[false]` 改为 `[true]`。
- `LoopInputPort` 多一个成员 `restoreAfterTurn`。

没有处理的一处：`tool_result` 事件的 `result.content` 与提交器手里的结果消息共用数组，消费方改它会影响 `finishTurn` 和 `turn_end` 处理器看到的 `toolResults`，不影响日志和下一次请求。工具自己的返回对象没有冻结。

体积上限按实测向上取整到 50 改了：

| 入口 | 原上限 | 实测 | 新上限 |
| --- | ---: | ---: | ---: |
| `@yophon/tau-kernel/loop` | 22,501 | 22,701 | 22,750 |
| 加 `@yophon/tau-kernel/loop/tools` | 35,323 | 35,447 | 35,450 |

相对首次交付的 22,471 和 35,218，无工具入口多 230 字节、带工具入口多 229 字节，都来自正确性修复：P113 的 `nextTurn` 逐条提交和放回（约 157）、第一轮审查的五条（15 和 13）、本轮的回复冻结和 `afterTurn` 放回（约 58 和 61）。

验证：kernel 测试目录 550 项全过（其中一次整目录运行里 `tracing.test.ts` 的「a blocked tool call ends its span as a blocked error」失败，它断言 `durationMs` 恰为 0，单独跑六次和整目录重跑都通过，与本轮改动无关）；`p112` 14 项、`p57-hub` 12 项通过；三个 `tsc` 工程、裸 QuickJS、纯度和结构门禁通过。另外跑了 assembly、tools、sessions、permissions、providers 和各扩展包共 626 项，以及 CLI 里读 `agent_settled` 的九个测试文件共 76 项，全部通过。没有运行 `npm run check`、全量 `npm test` 和 `smoke:pack`。

### 审查修复第三轮（2026-12-15）

复审又复现出三个边界问题，两条修、一条只改注释。每条先写修前失败的测试：`agent-events.test.ts` 新增 5 项，`loop-entry.test.ts` 新增 2 项。

- **取消监听器抛错时漏记工具结果**：[AbortHandle.abort](../../packages/kernel/src/abort.ts) 逐个隔离监听器的异常，一个抛错不影响其余监听器，也不从 `abort()` 抛出。`AbortHandle` 没有错误出口，异常直接丢弃，注释里写明了。`RunLifecycle.run` 和 `runLoop` 的「先取消再关驱动」改成 `try/finally`：取消这一步即使抛了（例如宿主信号的 `removeEventListener` 抛错），驱动也一定被关闭，进行中的批次照常落盘。
- **`tool_result` 事件与已提交的结果共用引用**：[LoopCommitter.commitToolResult](../../packages/kernel/src/loop-commit.ts) 在 `message_end` 处理器跑完之后，把结果消息做一次 JSON 形式的复制并冻结，再落盘。日志、`finishTurn`、`turn_end` 的 `toolResults` 和 `tool_result` 事件拿到的 `content`、`details` 都来自这份冻结副本；工具自己返回的对象不被冻结，事后改它不影响历史。复制放在处理器之后而不是之前：`@yophon/tau-tools` 的 `createToolResultImages` 靠对象身份记住 `tool_result` 钩子已经处理过的图片，先复制会让每张图被处理两次（`p77a.test.ts` 的断言会失败）。
- **只改注释**：自定义模型通道返回带访问器的工具参数时，冻结挡不住，落盘值和执行值可能不同。裁定是模型通道属于受信任的宿主代码，不为它在每条回复上加一次深拷贝。[ChatTransport](../../packages/kernel/src/transport.ts) 的契约注释写明：通道产出的消息必须是普通数据，不含访问器、代理或还会被改动的共享引用，内核按此假定原地冻结并复用。

对外行为的变化：

- `tool_result` 事件里 `result.content`、`result.details` 是冻结的，就地修改抛 `TypeError`；`finishTurn` 和 `turn_end` 处理器拿到的 `toolResults` 同样是冻结对象。
- 事件和日志里的工具结果是处理器跑完后的 JSON 副本：`details` 里非 JSON 的值（`Date`、`Map`、类实例、值为 `undefined` 的字段）按 `JSON.stringify` 的规则归一，和默认日志落盘的内容一致；与工具返回的对象不再是同一个引用。
- 取消监听器抛出的异常不再从 `abort()`、`agent.abort()` 或消费者的 `return()` 里冒出来。

带工具入口的体积上限再调一次，无工具入口仍在上限内：

| 入口 | 上一轮上限 | 实测 | 新上限 |
| --- | ---: | ---: | ---: |
| `@yophon/tau-kernel/loop` | 22,750 | 22,721 | 22,750 |
| 加 `@yophon/tau-kernel/loop/tools` | 35,450 | 35,467 | 35,500 |

两个入口各多 20 字节，来自监听器隔离和关闭保证的 `try/finally`、工具结果的复制冻结。

验证：kernel 测试目录 557 项、`p112` 14 项、`p57-hub` 12 项、tools 加 ext-compaction 加 ext-subagents 共 218 项，全部通过；三个 `tsc` 工程、裸 QuickJS、纯度和结构门禁通过。另外跑了 assembly、sessions、permissions、providers、其余扩展包和 CLI 里九个读事件的测试文件共 484 项，全部通过。没有运行 `npm run check`、全量 `npm test` 和 `smoke:pack`。

## 收尾验证

2026-12-15，Windows 11，Node 24.18.1。P113、P114、P115 的改动合在一起验证，独立审查的三轮修复都已包含。

- `npm run check` 通过。
- 全量测试 2,138 项：2,134 通过，4 跳过，0 失败（`node --test --test-concurrency=3`，约 7 分钟）。此前一遍在同样的代码上有两项失败，都是满负载下的时序偶发，单独重跑三次全过：`tui-search-and-selection.test.ts` 的双击选词，和 `tracing.test.ts` 里断言未知工具的 span 耗时恰为 0 的一条（时钟跨毫秒时是 1，断言已放宽为 0 或 1）。
- 冒烟：`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:quickjs:mcp`、`smoke:weapp`、`smoke:browser:runtime`（Edge）、`smoke:browser`、`smoke:pack` 全部通过。TUI 两种模式没有在本机跑，由 CI 覆盖。
- 最终体积（`node scripts/review/kernel-size.mjs`，字节 / gzip 9）：默认 Agent 74,387 / 22,942；扩展注册表 31,663 / 10,195；两者一起 101,894 / 30,841；MiniAgent 51,038 / 15,803；标准循环无工具 58,269 / 17,954；自定义循环无工具 46,706 / 14,511；轻量循环无工具 22,721 / 7,785；带固定工具 35,467 / 11,530。
- 独立审查由 gpt-6.3-astra 做了三轮（只读）：第一轮 9 个问题，第二轮确认 9 个都已修好并另外复现 3 个边界问题，第三轮确认其中两个已修、第三个按裁定写进 `ChatTransport` 契约，结论是可以提交。审查另指出的两处没有在本轮处理，登记为技术债 #53、#54。
- push 后的 CI：`f115755`（P113–P115）在 Windows Node 22 上有两项失败，都是 `editable-context-branches.test.ts` 一条断言被随机临时目录名 `tau-p90-rr3z3P` 误伤，与本轮改动无关，Ubuntu 两个版本、smoke、dialects 通过。断言修正后的 `8356e1a`（P116）[CI 运行 49458637577](https://github.com/yophon/tau/actions/runs/49458637577) 五项全绿。
