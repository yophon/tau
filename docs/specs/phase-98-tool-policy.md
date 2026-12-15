# Phase 98 工具执行与错误语义

> 2026-12-14，已授权连续实施。见 [微内核设计](../archive/2026-12-15/microkernel.md) 和 [路线图](../roadmap.md)。

## 目标与接口

参数先变换再校验固定，守卫只能拒绝，授权来源由宿主控制。决策失败阻断对应调用，通知失败只报告。

## 参照和范围

参照 [设计对照](../archive/2026-12-15/microkernel.md) 中 DSH 的生命周期、pi 的独立记录和 OpenCode 的批量发布。保留纯 ECMAScript、零运行时依赖及宿主静态装配。会话持久化格式不变。暂不引入文件监听、动态服务自动重启或多版本热切换。

## 验收清单

父级限制在子级、顶层和嵌套调用中生效。改参和守卫异常不能放行。保留结果扣留及源序提交。 同时执行 [开发指南](../zh/internals/development.md) 的通用检查。

## 风险

兼容性按未发布内核处理。默认入口行为变化必须有回归测试和迁移说明。跨阶段依赖统一验收。

## 实施记录（2026-12-14）

### 接口

| 位置 | 变化 |
|---|---|
| `kernel/src/tool-batch.ts` | 预检顺序：改写 → 校验并固定参数 → 守卫与审批 → 重查取消 → 执行副本 → tool_result → 源序提交。新增文件内私有 `fixedArguments`、`deepFreeze`，不导出 |
| `kernel/src/extensions.ts`（下半部） | `runToolCall`、`runBeforeToolExecution` 校验处理器返回值（文件尾私有 `checkedVerdict`）。非法返回抛 `TauError("invalid_extension")`。`{ block: true }` 不带 reason 时仍然拒绝，原因为 `Tool call blocked by extension` |
| `kernel/src/extension-events.ts` | `BeforeToolExecutionEvent.inherited?: boolean`：祖先注册表为后代调用运行该事件时置位。`input` 注明已深冻结 |
| `permissions` | 新增 `createPermissionVoter()`、`PermissionVoter`、`ToolPermissionsOptions.allowVotesFrom` 和 `inheritedApprovalGate()`。`votePermission`、`permissionVote` 保留 |
| `ext-subagents/src/spawn.ts` | 子注册表转发父的 `before_tool_execution`（`inherited: true`），并在宿主 childExtensions 之后追加 `inheritedApprovalGate()` |
| `cli/src/hooks-extension.ts` | `createHooksExtension(runner, { voter? })`：给了 voter 就用它投票，否则仍用 `votePermission` |

### 行为

- **预检失败只影响本次调用。** tool_call 或 before_tool_execution 处理器同步抛错、Promise 拒绝、返回非法结果，或 tool_call 把 `input` 换成非对象或不可序列化的值，本次调用都会得到错误结果且不执行。批次中其他调用照常结算，运行继续。错误经 `reportError` 上报，事件名为 `tool_call` 或 `before_tool_execution`；其他意外的预检异常记为 `tool_preflight`。有无 error sink 行为一致。顺序、并行和嵌套调用走同一路径。
- **参数固定。** tool_call 链结束后，参数复制成新的纯 JSON 对象，校验后深冻结。守卫、审批请求、`tool_execution_*`、resourceKey 和 `tool_result.input` 读到的是同一个值。工具拿到的是一份副本，所以工具改自己的 args 不影响钩子看到的内容。tool_call 处理器在返回后通过保留的引用继续修改，也不会影响实际执行。守卫试图修改冻结参数会抛错，按守卫失败拒绝。
- **重查取消。** before_tool_execution 之后再查一次中止信号。审批在运行中止后才返回时，调用不会启动，结果为 `Operation aborted`。
- **通知不依赖 sink。** `tool_execution_start/update/end` 沿用 P92 的隔离：失败只上报，结果不变。tool_result 改写失败仍按 P92 扣留输出。
- **祖先守卫。** 子 Agent 的调用依次经过：父的 tool_call（已有）→ 子自己的 tool_call → 校验并固定 → 父的 before_tool_execution（inherited）→ 子的扩展 → 门。孙 Agent 经子的注册表逐级转发，所以每一级祖先的守卫都生效。子的嵌套调用同样如此。父守卫抛错时，子的这次调用失败，子的运行继续。
- **继承的审批只能收紧。** `createToolPermissions` 收到 `inherited` 事件时：策略拒绝就拒绝；会询问且策略拒绝询问（ci）就拒绝；其余询问不在祖先处弹出，而是记到该调用上，由后代自己的审批步骤接手。接手方必须询问（带子级 marks），allow 票不能跳过。后代没有审批步骤时，`inheritedApprovalGate` 以 `Denied by policy: approval required (…), but no approval handler is available` 拒绝。一次人工审批覆盖所有祖先的延后询问，不会重复弹出。
- **可放宽来源。** 任何人都可以投 `"ask"`。给了 `allowVotesFrom` 的审批步骤只认该 voter 的 `"allow"`，`votePermission(call, "allow")` 和其他 voter 的票都不算。未指定来源时，任何 allow 票都不能跳过风险审批。

### 迁移说明

- tool_call 或 before_tool_execution 处理器抛错，原先会让整次运行失败，现在只让本次调用失败。依赖运行失败的宿主改为读取错误结果，或读取 `unhandledErrors` / error sink。
- 处理器返回值必须是 `undefined`、`null`，或字段类型正确的 `{ block?, reason?, terminate? }`。其他返回值会拒绝调用。
- before_tool_execution 的 `event.input` 和 tool_execution_*、tool_result 的参数现在是冻结的，原地修改会抛错。
- 父注册表里的 before_tool_execution 处理器现在也会作用于子 Agent 的调用，带 `inherited: true`。只想处理本级调用的守卫可以检查这个字段。

### 限制

- 上报的错误只带事件名，不带扩展 id。处理器在 `on()` 中登记时没有记录拥有者，那部分属于 P95 的注册上半部。
- 撤权（按授权标识禁止新调用、取消在途调用）没有实现，归 P99。目前只重查取消。
- 后代审批步骤是否存在要等它运行时才知道，所以祖先的延后询问依赖 spawn.ts 追加的门。宿主自己拼装子注册表、没有使用 `childAgentOptions` 时，需要自行在末尾加 `inheritedApprovalGate()`。
- 同进程插件属于可信代码，冻结只防止意外修改，不是隔离手段。

### 宿主接线

CLI 为工作区创建一个 voter，交给 PreToolUse 和 assembly 的父子审批步骤。未指定 `allowVotesFrom` 时任何 allow 票都不能跳过风险询问。普通扩展仍可要求询问。子项加载失败关闭候选。继承检查按创建该子任务的父 Agent 选择策略，工作目录沿用工具的实际执行上下文。

### 测试

- `packages/kernel/test/tool-preflight-failures.test.ts`（36 项）：七种失败方式 × 顺序/并行 × 有无 sink；不带 reason 的 block；参数固定与守卫改参；取消重查；嵌套调用守卫失败（有无 sink）；执行通知失败（有无 sink）。
- `packages/permissions/test/votes-and-inherited-decisions.test.ts`（7 项）：可信 voter、其他 voter、默认拒绝放宽、permissionVote；继承拒绝、延后询问由后代接手且不能被 allow 跳过、门拒绝、ci 立即拒绝。
- `packages/ext-subagents/test/ancestor-guards.test.ts`（4 项）：父守卫基于最终参数拒绝子调用且子扩展不能放宽；子嵌套调用与孙 Agent；子无审批步骤时拒绝；父守卫抛错不影响子运行。
- 集成回归覆盖 CLI hooks、权限规则、父子策略和嵌套调用，结果汇总见 P100。

### 外部来源

- pi `packages/agent/src/agent-loop.ts` 的 `prepareToolCall`：预检整体放在 try/catch 中，异常变为错误结果；`beforeToolCall` 之后重查 abort。tau 还增加了返回值校验和参数冻结。
- DSH `dsh-tools/src/pipeline.ts`（见 docs/archive/2026-12-15/microkernel.md §2）：先过策略和审批，允许之后仍检查守卫，再复核。tau 的顺序是先守卫后审批，审批之后复核取消。
