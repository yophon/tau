# P88 内核结构整理

> ✅ 实现完成（2026-12-12） · D88

## 目标与参照

`agent.ts` 超过两千行，运行生命周期、回合循环、会话写入与投影、工具调度细节混在一个类里。按职责拆成内部模块，`Agent` 只留装配、宿主动作、公开方法与扩展上下文。参照 pi 的 `agent.ts`（状态与订阅）、`agent-loop.ts`（回合循环）、`agent-session.ts`（会话）分层，以及 tau P50/P51 的 `agent-internals.ts` 拆分。

## 接口与范围

公开 API 与 barrel 不变，新模块全部登记为内部（`test/barrel.test.ts` 的 INTERNAL）。新模块经显式的宿主接口或构造参数拿依赖，不用类型断言读私有状态。

| 模块 | 职责 |
|---|---|
| `run-lifecycle.ts` | `AgentRun` 句柄（`startRun`，含 P85a 订阅语义）；操作占用与释放、当前中止句柄、`looping`；运行收尾与 `agent_settled`、结算期间推迟的启动 |
| `session-coordinator.ts` | 唯一写入者队列（`enqueueWrite`、后台写、`flush`）；投影刷新与原地追加；条目索引、会话用量、只读 `sessionManager`；转录校验；中断批次恢复；usage、compaction、context_edit、label、name 写入 |
| `turn-loop.ts` | 输入钩子、`before_agent_start`、加载声明、一次提问内的多个运行与回合、`turn_end` 边界、工具批次发布与结果提交 |
| `tool-scheduling.ts` | 从 `tool-batch.ts` 拆出的调度原语：选项校验、`ToolSlots`、`CallTimeout`、有界进度中继（P85a） |

`ToolBatchRunner` 与 `ExtensionRegistry` 仍是独立边界；`tool-batch.ts` 继续再导出 `ToolScheduling` 类型。

## 范围外

- 除 P85a 的语义变化外不改行为，不改公开类型，不改 `extensions.ts`、`extension-events.ts`、ext-compaction。

## 验收

- [x] `Agent` 公开成员不变；barrel 测试通过，新模块导出均登记为内部。
- [x] 新模块不经类型断言访问 `Agent` 私有成员。
- [x] `agent.ts` 回到结构门禁的默认上限 1000 行以内，新模块各管一件事。
- [x] 受影响的内核聚焦测试通过。
- [x] `npm run check` 通过。Windows 上按 `npm test` 的完整清单运行，并发上限 4。共 1773 项，1769 项通过、4 项跳过、0 项失败，包含真实 CLI 连接模拟服务的端到端测试。

## 风险

- 大量代码搬移，回归面大；以既有测试为准，逐模块迁移。

## 实施记录

- 行数（2026-12-12 实测）：`agent.ts` 2053 → 921，`tool-batch.ts` 727 → 530；新模块 `turn-loop.ts` 836、`session-coordinator.ts` 419、`run-lifecycle.ts` 219、`tool-scheduling.ts` 291。`scripts/check-structure.mjs` 不再给 `agent.ts` 单列上限。
- 依赖：`SessionCoordinator` 只收 `session`、`seed`、`platform` 与 `onBranchLoaded` 回调（恢复工具）；`RunLifecycle` 收 `extensions`、`extensionContext`、`released`（导航期间扣留的扩展消息落地）；`TurnLoop` 收 `TurnLoopHost`（模型、通道、思考级别用 getter 实时读）与 `TurnLoopSettings`。`ToolBatchRunner` 的 `commit` 指向 `TurnLoop.commitToolResult`；`AgentInternals` 与 `navigation.ts`、`tool-state.ts`、`turn-stream.ts` 的接口不变。
- 队列与扣留消息（`steering`/`followUp`、`holdForNextTurn`、`holdAfterTurn`）归 `TurnLoop`，`looping` 与 `busy` 判定归 `RunLifecycle`；`prompt()`/`resume()` 仍是惰性生成器，首次 `next()` 才占用 agent。
- 白盒演练：`transcript.test.ts` 与 `p42.test.ts` 模拟内核 bug 时，改为经 agent 的 `log` 直接伪造 `SessionCoordinator` 的私有 `projection`/`activeProjection`；`Agent` 不再保留转发访问器。
- 边界草稿提交的自定义消息改用角色判别，去掉一处 `as CustomMessage`。
- 聚焦测试：新增 `packages/kernel/test/agent-module-structure.test.ts`（公开成员、模块归属、无 `as any`/`as unknown as`）3/3 通过。`node --test --test-concurrency=1 packages/kernel/test/async-observers-and-timeouts.test.ts packages/kernel/test/tracing.test.ts packages/kernel/test/agent-module-structure.test.ts packages/kernel/test/barrel.test.ts packages/ext-compaction/test/context-tools.test.ts`：27/27 通过（P85a 7、P86 12、P88 3、barrel 1、P87 4）。
