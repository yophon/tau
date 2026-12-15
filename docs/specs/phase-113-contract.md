# Phase 113：收口公开契约 规格书

> 状态：已完成（2026-12-15）。2026-12-15 经用户确认开工（「可以，去搞吧」）
> 对应 roadmap 阶段：Phase 113

## 目标

宿主替换会话日志时，只需要实现它真正要改的那部分。现在 `AgentLog` 是从 `SessionCoordinator` 上 `Pick` 出来的 22 个成员（[agent-parts.ts](../../packages/kernel/src/agent-parts.ts)），里面有后台写、压缩、上下文编辑和内部刷新，等于把协调器的内部结构当成了公开契约。这个阶段把契约收窄到有明确语义的几组，并去掉内核与装配包之间重复的类型。能力不减：追踪、`api.plugin`、`registry.unload`、`ctx.tasks`、`compose`/`standard` 入口全部保留（用户 2026-12-15：没发布不能因为没人用就删，看有没有价值）。

## 参照

| 来源 | 读后结论 |
|---|---|
| pi 1.4.0 `packages/agent/src/agent.ts`、`coding-agent/src/core/session-manager.ts` | pi 的 Agent 不认识会话文件，持久化由上层 `AgentSession` 逐条追加。借鉴：替换持久化的宿主只面对"追加一条、读回来"，不面对压缩和投影的内部步骤 |
| DSH 0.2.2-rc.5 `dsh-agent` / `dsh-agent-loop`（P94 调研，见 [microkernel.md](../archive/2026-12-15/microkernel.md)） | 接口包只放契约，实现包注册工厂。借鉴：契约按职责分组，可选组缺席时对应功能明确报不支持 |
| tau `SessionRecorder`（[session.ts](../../packages/kernel/src/session.ts)） | 只想换存储的宿主应继续走 `AgentOptions.session`（一个包着自己 `SessionStore` 的 `SessionRecorder`），不需要实现 `AgentLog` |

## 接口草案

实现前先做成员分析，把结果填进下表再动代码（本节由实现者补全，主代理确认后进入实现）。

- 列出 `AgentLog` 22 个成员各自的调用方（agent-core、turn-loop、loop-commit、loop-input、nested-calls、navigation、扩展上下文）。
- 分成「必需」和若干「可选能力组」（候选：后台写入、压缩与上下文编辑、标签、用量、中断批次恢复）。可选组缺席时，依赖它的入口抛 `TauError("unsupported", …)` 或按现有降级路径走，不得静默丢写入。
- `createSessionLog` 仍返回全部成员，默认 `Agent` 行为和事件顺序不变。
- `packages/assembly/src/plan.ts` 的 `DriverCapabilities` 删除，改为引用内核的 `LoopCapabilities`（经 `@yophon/tau-kernel/compose` 导出）。未声明能力时的检查行为（现为放行）在类型注释和 [kernel.md](../zh/internals/kernel.md) 里写明。

### 成员分析（P113 之前的 22 个）

loop-input.ts 和 nested-calls.ts 不碰会话日志（它们只读队列和工具表），下表没有它们。

| # | 成员 | 调用方 | 去向 |
|---|---|---|---|
| 1 | `messages` | `Agent.messages`、`ctx.messages`、`nextRequest`、Loop 会话端口（turn-loop、p94 mini、p111 loop） | **必需** |
| 2 | `record` | `Agent.appendMessage`、loop-commit（`commitMessageWithId`、`commitReply`）、Loop 会话端口（turn-loop 写系统声明） | **必需** |
| 3 | `flushWrites` | `Agent.flush`、`Agent.appendMessage`、Loop 会话端口（turn-loop 每次请求前、结束前）、navigation | **必需** |
| 4 | `enqueueBackground` | agent-core：空闲时的 `api.sendMessage`、导航结束后落地被扣住的消息 | 移出契约，换成可选的 `background(write)` |
| 5 | `appendAndRefresh` | 只和 4 搭配（写队列内部才能调，直接调会死锁） | 移出契约 |
| 6 | `appendInBackground` | agent-core：`api.appendEntry`、`api.setLabel`、`setModel`、`setThinkingLevel`；回调参数是 `SessionRecorder` | 移出契约，由 `background(appendEntry(draft))` 表达 |
| 7 | `appendEntry` | agent-core `setSessionName`、Loop 会话端口 `appendCustom`；回调参数是 `SessionRecorder` | 可选，改成收条目草稿 `appendEntry(draft)` |
| 8 | `setLabel` | `Agent.setLabel` | 移出契约：agent-core 用 `flushWrites` + `sessionManager().getEntry` + `appendEntry` 实现 |
| 9 | `appendUsage` | `Agent.appendUsage`、`ctx.appendUsage` | 移出契约：agent-core 用 `appendEntry({ type: "usage", … })` 实现 |
| 10 | `hasEntry` | agent-core `api.setLabel` 的存在性检查 | 移出契约：等价于 `sessionManager().getEntry(id)` |
| 11 | `metadata` | agent-core `api.getSessionName` | 移出契约：等价于 `sessionManager().getSessionName()` |
| 12 | `sessionManager` | `Agent.sessionManager`、`ctx.sessionManager` | 可选 |
| 13 | `entryIdOf` | `Agent.entryIdOf` | 可选（缺席时返回 `undefined`） |
| 14 | `sessionUsage` | `Agent.getSessionUsage` | 可选 |
| 15 | `appendCompaction` | `Agent.appendCompaction`、`ctx.appendCompaction` | 可选 |
| 16 | `appendContextEdit` | `Agent.appendContextEdit`、`ctx.appendContextEdit` | 可选 |
| 17 | `activePath` | agent-internals → tool-state `restoreToolsFromTranscript`（只在日志回调 `onBranchLoaded` 之后才读） | 可选 |
| 18 | `session` | agent-internals → navigation `runLeafMove`（`store`、`moveTo`、`appendLabel`、`currentLeafId`） | 移出契约，换成可选的 `moveLeaf(plan, signal)`；`runLeafMove` 的实现并入标准日志 |
| 19 | `enqueueWrite` | agent-internals → navigation | 移出契约（同 18） |
| 20 | `refresh` | agent-internals `refreshBranch` → navigation | 移出契约（同 18） |
| 21 | `assertTranscriptMatchesLog` | Loop 会话端口（turn-loop，`verifyTranscript` 开着时每次请求前） | 可选 |
| 22 | `recoverInterruptedBatch` | Loop 会话端口（turn-loop、p94 mini 的 `prompt`/`resume` 开头） | 可选 |

### 收窄后的 `AgentLog`

必需 3 个，可选 11 个（共 14 个；原 22 个里移出 10 个，新增 `background`、`moveLeaf` 两个）。它是一个独立的接口，不再从 `SessionCoordinator` 上 `Pick`；`SessionRecorder` 和写队列不再出现在契约里。

**必需**

| 成员 | 语义 |
|---|---|
| `messages` | 模型可见的对话，只读；`record` 兑现后包含那条消息 |
| `record(message, onRecorded?)` | 按调用顺序写入一条消息，返回条目 id。`onRecorded` 可以不调：`record` 兑现就算已落盘，内核自己确认一次。只有「已落盘但 `record` 仍会拒绝」（标准日志落盘后刷新投影失败，P82）时才需要日志主动调，免得同一条排队输入被再写一遍 |
| `flushWrites()` | 等所有写入落地；后台写入失败在这里抛出 |

**可选组与缺席行为**

| 组 | 成员 | 缺席时 |
|---|---|---|
| 后台写入 | `background(write)`：接管一次没人等的写入，失败留到下次 `flushWrites()` 抛出 | 同步入口抛 `unsupported`：空闲或导航期间的 `api.sendMessage`、`api.appendEntry`、`api.setLabel`。运行中的 `sendMessage` 走队列，不受影响 |
| 非消息条目 | `appendEntry(draft)`：`custom`、`label`、`session_info`、`model_change`、`thinking_level_change`、`usage` 六种草稿 | `setSessionName`、`setLabel`、`appendUsage`、`api.appendEntry`、`api.setLabel`、Loop 端口 `appendCustom` 抛或拒绝 `unsupported`；`ctx.appendUsage` 不出现在上下文里 |
| 会话视图 | `sessionManager()`、`entryIdOf(message)` | `Agent.sessionManager()`、`setLabel`、`api.setLabel` 抛 `unsupported`；`ctx.sessionManager` 不出现；`api.getSessionName()` 和 `Agent.entryIdOf()` 返回 `undefined`（两者原本就用 `undefined` 表示「不知道」） |
| 用量 | `sessionUsage`（用量条目走 `appendEntry`） | `Agent.getSessionUsage()` 抛 `unsupported` |
| 上下文改写 | `appendCompaction(result)`、`appendContextEdit(targetId, replacement)` | `Agent.appendCompaction` / `appendContextEdit` 拒绝 `unsupported`；`ctx` 上对应成员不出现（扩展按「能力可选」自行降级） |
| 会话树 | `moveLeaf(plan, signal)`、`activePath`，以及工厂选项里的 `onBranchLoaded` 回调 | `Agent.moveLeaf()` 拒绝 `unsupported`（不占用操作）；不回调 `onBranchLoaded` 就不恢复工具，沿用宿主给的工具 |
| 自检与恢复 | `assertTranscriptMatchesLog()`、`recoverInterruptedBatch()` | 自检：`verifyTranscript` 缺省值跟随日志（没有自检就不查），显式传 `true` 时构造抛 `unsupported`，自定义 Loop 直接调端口也拒绝 `unsupported`。恢复：内核按 `messages` 找出最后一批缺结果的工具调用，用 `record` 补上同样的错误结果（与标准日志共用一个函数） |

报错统一是 `TauError("unsupported", "This agent's session log has no <成员名> (AgentLog)")`，只写缺的成员名，不写入口名（入口看调用栈）。

一处例外，实施时请主代理确认：`setModel` 和 `setThinkingLevel` 的 `model_change` / `thinking_level_change` 条目只在日志同时有 `appendEntry` 和 `background` 时写，否则不写也不报错。理由：调用方要的是切换模型，切换本身照常生效；这两条是日志给自己恢复用的记录，只存消息的日志没地方放。若按「一律报错」处理，只存消息的宿主就不能切模型。类型注释里写明，测试覆盖。

### 其它类型

- `LoopSessionPort` 改成独立接口（成员不变），不再从 `SessionCoordinator` 上 `Pick`。Loop 驱动不用改。
- `SessionFactory` 的参数仍是 `SessionCoordinatorOptions`（`session`、`seed`、`platform`、`onBranchLoaded`）。
- `SessionCoordinator` 上不再被内核使用的方法删掉（`hasEntry`、`metadata`、`appendInBackground`、`setLabel`、`appendUsage`），写队列内部方法（`enqueueWrite`、`enqueueBackground`、`refresh`）改为 `private`，`appendAndRefresh` 并回 `record`；`AgentInternals` 只留工具表在读的三个成员（`activePath`、`baseTools`、`extensions`）。
- 新文件 `agent-log.ts` 放内核面对「不完整日志」时的做法：`logWith`（缺成员就报错）、`noteChange`（模型与思考级别记录）、`labelEntry`、`usageEntry`、`missingToolResults`（与标准日志共用）、`recoverFromMessages`。`navigation.ts` 只剩类型。
- `PlanEntry.driver`、`planExtensions`、`loadPlan`、`createAssembly().load` 的 `driver` 参数类型改为内核的 `LoopCapabilities`。未声明的成员既不承诺也不要求：内核照常排队输入、声明工具，装配照常加载条目。

## 数据/格式

不改会话 JSONL 格式，不改事件。

## 范围内

- 收窄 `AgentLog`，相应调整 agent-core、各 Loop 端口和调用点。
- 合并 `DriverCapabilities` 与 `LoopCapabilities`。
- `scripts/smoke-pack.mjs` 的独立消费者增加一个只实现必需成员的自定义会话日志，与自定义 Loop、自定义模型通道、自定义工具执行器组合运行一次问答。
- 内核单测：最小会话日志下的问答、取消、可选组缺席时的报错。

## 范围外（明确不做，防蔓延）

- 不删除、不搬走任何现有能力（追踪、子扩展、卸载、任务登记、服务键、交接）。
- 不改轻量 Loop（P114）。不动 gopan、tau-freehand、FreeHand 实验。
- 不改会话存储格式，不新增运行时依赖。

## 验收清单

- [x] 「接口草案」的成员表填完，必需成员数明显少于 22，每个可选组写明缺席行为。（必需 3 个，可选 11 个）
- [x] 默认 `Agent` 的全部既有测试不改断言即通过（因契约收窄必须改的测试逐条在实施记录里说明）。
- [x] 独立安装 tarball 的消费者用最小会话日志加自定义 Loop、模型通道、工具执行器跑通问答（`npm run smoke:pack`）。
- [x] assembly 不再有自己的驱动能力类型定义。
- [ ] 默认 Agent、无工具组合的压缩体积不高于 P112 基线（`node scripts/review/kernel-size.mjs`）。**未达到**：首次交付时默认 Agent 73,426 / 22,619 字节（压缩 ESM / gzip 9），比基线 72,809 / 22,342 多 617 字节，约 0.85%，其中本阶段约 +514、P114 约 +103。独立审查后的正确性修复（两个阶段合计）再加约 960 字节，最终默认 Agent 74,387 / 22,942（比基线 +1,578，约 2.2%），标准循环无工具 58,269 / 17,954（基线 56,694 / 17,366），自定义循环无工具 46,706 / 14,511（基线 45,249 / 13,960）。2026-12-15 主代理裁定接受这个增量，不为回到基线砍行为，理由见「归档与裁定」。
- [x] DoD 通用项（见 development.md）。

## 风险与开放问题

- 收窄时可能漏掉某条写入路径，导致自定义日志下静默丢数据。对策：可选组缺席一律显式报错，并用测试覆盖。
- 与 P114 并行实施，两边都会碰 `loop-contract.ts`。P113 只动 `LoopCapabilities` 和会话端口相关类型，P114 只动提交与工具端口。

## 实施记录（2026-12-14）

### 做了什么

- `AgentLog` 从 22 个成员的 `Pick<SessionCoordinator, …>` 改成独立接口：必需 3 个（`messages`、`record`、`flushWrites`），可选 11 个，分组和缺席行为同上面的表。`createSessionLog` 实现全部 14 个。
- `SessionCoordinator`：加 `background`、`moveLeaf`；`appendEntry` 改收条目草稿；删 `hasEntry`、`metadata`、`appendInBackground`、`setLabel`、`appendUsage`；写队列方法改 `private`；中断批次恢复改用 `agent-log.ts` 的 `missingToolResults`。
- `agent-core.ts`：所有经日志的入口改走新契约；`ctx.appendUsage` / `appendCompaction` / `appendContextEdit` / `sessionManager` 在日志没有对应成员时为 `undefined`；`verifyTranscript` 缺省值跟随日志。
- `loop-contract.ts`：`LoopSessionPort` 改成独立接口（成员不变）；`LoopCapabilities` 的注释写明「只有声明了的成员才算数，未声明即放行」，并说明它同时是扩展对 Loop 的需求类型。
- `@yophon/tau-assembly`：删 `DriverCapabilities`，`PlanEntry.driver`、`planExtensions`、`loadPlan`、`createAssembly().load` 改用 `@yophon/tau-kernel/compose` 的 `LoopCapabilities`（type-only 导入）；包的入口不再导出 `DriverCapabilities`。
- 测试：新增 `packages/kernel/test/session-log.test.ts`（9 条）。`scripts/smoke-pack.mjs` 的 compose 消费者加了一段：三成员会话日志 + 自写 Loop + 脚本模型通道 + 自写工具执行器，跑一次带工具调用的问答；类型消费者加了 `AgentLog` / `SessionFactory` 的最小实现和 `Required<AgentLog>` 对 `createSessionLog` 的检查。

### 测试

| 命令 | 结果 |
|---|---|
| `node --test packages/kernel/test/*.test.ts` | 528 通过，0 失败（含 P113 新增 9 条和 P114 进行中的测试） |
| `node --test packages/assembly/test/*.test.ts` | 22 通过 |
| `node --test packages/{sessions,ext-compaction,ext-retry,ext-subagents,host-ext}/test/*.test.ts` | 55 / 117 / 21 / 42 / 32，全部通过 |
| `node --test packages/host-node/test/loop-recovery.test.ts` | 10 通过 |
| `tsc -p`：kernel（src、test）、assembly、cli、sessions、ext-compaction、ext-subagents、ext-retry、host-ext、examples | 无报错 |
| `biome check`（只对本阶段改过的文件）、`check-structure.mjs`、`check-kernel-purity.mjs` | 通过；`agent-core.ts` 993 行 |
| smoke 的 compose 消费者和类型消费者，对源码直接跑（从脚本里取出模板字符串） | 通过 |

没跑：`npm run check`、全量 `npm test`、CLI 的测试、`npm run smoke:pack`（它会临时改写 `packages/kernel/package.json` 并构建全部包，与 P114 并行时会互相干扰，留给主代理在两边都落定后跑）。

既有测试的改动只有一处：`packages/kernel/test/barrel.test.ts` 的内部导出清单加 `agent-log.ts` 的 7 个名字、去掉已不存在的 `navigation.ts:NavigationHost` 和 `navigation.ts:runLeafMove`。`packages/assembly/test/plan.test.ts` 把类型导入从 `DriverCapabilities` 换成 `LoopCapabilities`。没有改任何断言。

### 与规格的偏差

1. **体积验收项没达到。** 本阶段的改动让三个组合各多约 514 字节（压缩后约 +204 到 +221）。同一棵工作树里把本阶段的内核文件换回 HEAD 再量（含 P114 进行中的改动）：

   | 组合 | 之前（min / gzip） | 之后 | P112 基线（HEAD） |
   |---|---|---|---|
   | 默认 Agent | 72912 / 22405 | 73426 / 22619 | 72809 / 22342 |
   | 标准 Loop、无工具 | 56797 / 17431 | 57311 / 17635 | 56694 / 17366 |
   | 自定义 Loop、无工具 | 45352 / 14020 | 45867 / 14241 | 45249 / 13960 |

   多出来的是新行为本身：缺成员时的检查与报错、按 `messages` 恢复中断批次、`verifyTranscript` 跟随日志、上下文成员按日志裁剪。已经做过的压缩：报错不带入口名、删协调器里不再用的方法、`AgentInternals` 去掉没人读的成员、`runLeafMove` 并入协调器省掉一层转发。要回到基线只能砍行为或从别处找补，没有擅自做。
2. **`setModel` / `setThinkingLevel` 不按「一律报错」。** 日志没有 `appendEntry` + `background` 时不写 `model_change` / `thinking_level_change`，也不报错（理由见接口草案）。要改成报错，只需改 `agent-log.ts` 的 `noteChange`。
3. **读取类入口有两个返回 `undefined` 而不是报错**：`Agent.entryIdOf()`、`api.getSessionName()`。它们的返回类型原本就含 `undefined`。
4. **中断批次恢复缺席时由内核代做**，不是报错也不是跳过：只存消息的日志在消费者中途停止后，下一次提问仍能得到配对完整的请求。
5. `navigation.ts` 的 `runLeafMove` 并进了 `SessionCoordinator.moveLeaf`（能力没变，`Agent.moveLeaf` 行为不变），文件只剩 `LeafMove*` 类型。
6. 规格里写的「在 kernel.md 写明未声明能力时放行」没做：本阶段约定 `docs/zh/internals/kernel.md` 由主代理统一更新。类型注释已写。

### 留给主代理

- 文档：`docs/zh/internals/kernel.md`（`AgentLog` 的必需与可选成员、`LoopCapabilities` 未声明即放行）、`docs/zh/internals/architecture.md`（代码地图加 `agent-log.ts`，`navigation.ts`、`session-coordinator.ts`、`agent-internals.ts` 的描述）、`CHANGELOG.md`、roadmap。
- 跑 `npm run check`、`npm test`、`npm run smoke:pack`。
- 决定上面偏差 1、2 怎么处理。

### 归档与裁定（2026-12-15）

- **偏差 1（体积）接受。** 多出来的字节是可选成员的缺席检查和按 `messages` 恢复中断批次的实现，属于本阶段要交付的行为。验收清单里这一项保持未勾选，如实记为未达到。两阶段落定后的实测见 [P114 规格书](phase-114-loop-entry.md)的「归档」。
- **偏差 2（`setModel` / `setThinkingLevel`）按现状定稿。** 日志缺 `appendEntry` 或 `background` 时，切换照常生效，不写 `model_change` / `thinking_level_change`，也不报错。只存消息的宿主也要能切模型。
- **偏差 6 已补。** [kernel.md](../zh/internals/kernel.md) 的「装配与重载」写明了必需成员、可选成员缺席时的行为，以及驱动未声明能力时计划层放行。
- `npm run check` 通过。
- 文档已归档：[architecture.md](../zh/internals/architecture.md)、[kernel.md](../zh/internals/kernel.md)、[decisions.md](../decisions.md) 的 D113、[roadmap.md](../roadmap.md)、[CHANGELOG.md](../../CHANGELOG.md)。

### 审查修复（2026-12-15）

每条先写了修之前失败的测试（都在 `session-log.test.ts`，共新增 7 条）。

1. **不调 `onRecorded` 的日志会让同一条输入反复写入。** `agent-log.ts` 加 `recordConfirmed`：给了回调的写入，日志调过就算数，没调而 `record` 兑现时由内核补调，且只确认一次（日志多调也不会跳过下一条）。提交器用的日志和 Loop 会话端口的 `record` 都走它。smoke-pack 的两个最小日志示例都不调回调。
2. **两条 `nextTurn` 消息，第一条写入失败时全丢。** `turn-loop.ts` 改成逐条提交、确认一条移出一条，失败时剩下的经新加的 `LoopInput.restoreNextTurn` 放回队首（`LoopInputPort` 多了这个成员）。
3. **日志工厂在返回前同步调 `onBranchLoaded` 会抛 TypeError。** `agent-core.ts` 记下这次回调，日志赋值后再恢复工具；`SessionCoordinatorOptions.onBranchLoaded` 的注释写明两种时机都可以。
4. **导航排队期间取消仍然切了叶节点。** `SessionCoordinator.moveLeaf` 进到写队列里、`moveTo` 之前再查一次信号，已取消就返回 `moved: false`。

修复后的体积（`kernel-size.mjs`）：默认 Agent 73890 / 22789，标准 Loop 无工具 57774 / 17804，自定义 Loop 无工具 46276 / 14384。

遗留：第 2 条给轻量循环（P114）的包多了 102 字节（`turn-loop.ts` +55，`loop-input.ts` +47），`loop-entry.test.ts` 的体积断言因此失败（22588 > 22501；带工具 35333 > 35323）。轻量循环没有 `nextTurn` 的来源，这段对它是死代码。两个办法请主代理定：放宽 P114 的上限，或把放回逻辑挪到 `loop-ports.ts`（只在 AgentCore 一侧，按消息身份拦截提交，轻量循环零增量但写法隐晦）。`landAfterTurn`（`triggerTurn: false` 的消息）有同样的「一起取出」写法，这次没动。

## 收尾验证

2026-12-15，Windows 11，Node 24.18.1。P113、P114、P115 的改动合在一起验证，独立审查的三轮修复都已包含。

- `npm run check` 通过。
- 全量测试 2,138 项：2,134 通过，4 跳过，0 失败（`node --test --test-concurrency=3`，约 7 分钟）。此前一遍在同样的代码上有两项失败，都是满负载下的时序偶发，单独重跑三次全过：`tui-search-and-selection.test.ts` 的双击选词，和 `tracing.test.ts` 里断言未知工具的 span 耗时恰为 0 的一条（时钟跨毫秒时是 1，断言已放宽为 0 或 1）。
- 冒烟：`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:quickjs:mcp`、`smoke:weapp`、`smoke:browser:runtime`（Edge）、`smoke:browser`、`smoke:pack` 全部通过。TUI 两种模式没有在本机跑，由 CI 覆盖。
- 最终体积（`node scripts/review/kernel-size.mjs`，字节 / gzip 9）：默认 Agent 74,387 / 22,942；扩展注册表 31,663 / 10,195；两者一起 101,894 / 30,841；MiniAgent 51,038 / 15,803；标准循环无工具 58,269 / 17,954；自定义循环无工具 46,706 / 14,511；轻量循环无工具 22,721 / 7,785；带固定工具 35,467 / 11,530。
- 独立审查由 gpt-6.3-astra 做了三轮（只读）：第一轮 9 个问题，第二轮确认 9 个都已修好并另外复现 3 个边界问题，第三轮确认其中两个已修、第三个按裁定写进 `ChatTransport` 契约，结论是可以提交。审查另指出的两处没有在本轮处理，登记为技术债 #53、#54。
- push 后的 CI：`f115755`（P113–P115）在 Windows Node 22 上有两项失败，都是 `editable-context-branches.test.ts` 一条断言被随机临时目录名 `tau-p90-rr3z3P` 误伤，与本轮改动无关，Ubuntu 两个版本、smoke、dialects 通过。断言修正后的 `8356e1a`（P116）[CI 运行 49458637577](https://github.com/yophon/tau/actions/runs/49458637577) 五项全绿。
