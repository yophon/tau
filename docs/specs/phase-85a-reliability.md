# P85a 可靠性审计

> ✅ 实现完成（2026-12-12） · 承接 P83、P84 · D85a

## 目标与参照

补齐 P83 运行句柄与 P84 工具调度留下的三处缺口：异步订阅者失败、扩展进度钩子慢时的积压、无视取消信号的超时工具。参照 pi agent-loop 的 `executePreparedToolCall`（进度各自通知，执行结束前统一等待）。tau 只在宿主设了 `maxPendingUpdates` 时给钩子通知设上界，未设时行为同 pi。

## 接口与范围

不新增公开接口，只收紧语义：

- **异步订阅者**（`AgentRun.subscribe`）：监听器同步抛错或返回被拒的 Promise，只移除它自己，不影响运行和其他订阅者，不产生未处理的拒绝。运行不等监听器。`done` 在运行结束（含运行抛错）并释放信号监听、清空订阅者之后，等已返回的监听器 Promise 全部落定，再以运行错误拒绝；运行成功时以第一个监听器错误拒绝，否则兑现。永不落定的监听器会让 `done` 一直挂起，由宿主负责。
- **进度钩子上界**（`ToolScheduling.maxPendingUpdates`）：未设时每条进度立即通知 `tool_execution_update`，执行结束前全部等完。设了以后每个调用的钩子通知串行，最多一条在途，排队超过 `maxPendingUpdates` 条丢最旧的（扩展只保证看到较新的进度）。`tool_update` 事件仍按 P84 的上界丢最旧未读。`tool_execution_end`、`tool_result` 钩子与结果不丢，在所有进度通知落定后才发出。钩子失败记下第一个错误，在执行收尾时抛出，位置与旧实现相同。
- **不配合的超时工具**：超时只中止调用自己的信号；工具无视信号时，名额与资源键保留到它真正退出，计时器与上游监听在退出时释放。现有实现已满足，只补测试。

## 范围外

- 不改 `extensions.ts`、`extension-events.ts`、ext-compaction，不新增扩展事件字段（如被合并的条数）。
- 不强行终止任意 JavaScript。

## 验收

- [x] 异步订阅者拒绝：被移除，其他订阅者收到 `agent_settled`，`done` 以该错误拒绝，无 `unhandledRejection`，信号监听已释放。
- [x] 运行抛错时 `done` 仍等待在途的监听器 Promise，最后以运行错误拒绝。
- [x] 慢进度钩子：设 `maxPendingUpdates` 时在途与排队的通知有上界，只保留最新进度，`tool_execution_end` 在最后一条进度之后；未设时每条进度都到达钩子。
- [x] 进度钩子抛错（有上界、无上界两种）不产生未处理的拒绝。
- [x] 不配合的超时工具：名额与键保留至退出，退出后排队调用才开始，计时器与上游监听清零，结果为超时错误。
- [x] 既有 P83、P84 测试不变。
- [x] `npm run check` 通过。Windows 上按 `npm test` 的完整清单运行，并发上限 4。共 1773 项，1769 项通过、4 项跳过、0 项失败，包含真实 CLI 连接模拟服务的端到端测试。

## 风险

- 设了 `maxPendingUpdates` 时钩子串行，依赖钩子并发的扩展会变慢，这是上界的代价。
- `done` 等待异步监听器是语义变化：此前不等，监听器拒绝会成为未处理的拒绝。

## 实施记录

- 订阅者：`run-lifecycle.ts` 的 `startRun` 检测监听器返回的 thenable，拒绝时移除该监听器并记下第一个错误。`done` 在 `finally` 释放信号与订阅者后 `await Promise.all(pending)`，运行抛错时也等，再按「运行错误优先，其次观察者错误」决定结果。
- 进度钩子：`tool-scheduling.ts` 的 `ProgressRelay` 取代 `executePreparedToolCall` 里无界的通知数组。无扩展时同步投递，无上界时逐条立即通知，有上界时一条在途、排队至多 `maxPendingUpdates` 条、丢最旧。`close()` 停止接收，等在途与排队的通知落定后重抛第一个失败，位置仍在 `tool_execution_end` 之前，所以失败语义不变（并行批次变成该调用的错误结果，串行批次抛出）。
- 超时：实现未改，测试覆盖完全无视信号的工具同时受 `maxConcurrency` 与 `resourceKey` 约束的情形。
- 聚焦测试：`node --test --test-concurrency=1 packages/kernel/test/async-observers-and-timeouts.test.ts` 7/7 通过。与 P86–P88 的聚焦文件合跑结果见 P88 实施记录。
