# Phase 99 空闲重载与资源回收

> 2026-12-14，已授权连续实施。见 [微内核设计](../archive/2026-12-15/microkernel.md) 和 [路线图](../roadmap.md)。

## 目标与接口

在宿主互斥区准备候选，验证通过后切换。失败保留有效旧绑定及补全，回收候选资源。明确独占资源和撤权语义。

## 参照和范围

参照 [设计对照](../archive/2026-12-15/microkernel.md) 中 DSH 的生命周期、pi 的独立记录和 OpenCode 的批量发布。保留纯 ECMAScript、零运行时依赖及宿主静态装配。会话持久化格式不变。暂不引入文件监听、动态服务自动重启或多版本热切换。

## 验收清单

重载与运行互斥，失败可继续使用，成功释放旧资源。测试补全、撤权和清理异常。并存版本留待实际需求。 同时执行 [开发指南](../zh/internals/development.md) 的通用检查。

## 风险

兼容性按未发布内核处理。默认入口行为变化必须有回归测试和迁移说明。跨阶段依赖统一验收。

## 实施记录（2026-12-14）

### 接口

- `workspace.prepareReload(ui): Promise<ReloadCandidate>` 取代 `reloadExtensions`。`ReloadCandidate = { registry, commit(), discard() }`：候选在旧扩展旁加载，`commit()` 前工作区的信任、设置、提示词来源、AGENTS.md、shell 设置和语言服务器都不变；`discard()` 恢复 `prepareReload` 之前的快照（含 hook 配置、builtins 进程状态、`currentAgent`/`sessionAgent`），再 `registry.dispose()`。
- `HeadlessSession.hold(): () => void`：持有期间扩展经 `submitPrompt`/`resumeTurn` 提交的运行进入 pending，最后一次释放后按序在当时的 agent 上启动。`stop()` 在 `session_shutdown` 后 `dispose()` 注册表。
- `ThreadCompletion.reset()` / `HubThread.resetAutocomplete()` 返回恢复函数。
- `extension-loading.ts`：`appendExtensions(registry, extensions)` 为宿主侧按注册表串行的追加队列（P95 起注册表并发写入报 busy，不再排队）；`requireLoaded(errors, what)` 对必需项抛错。
- `builtins.ts`：`snapshotBuiltins(): () => void`。
- ext-lsp、ext-mcp-http 通过 `api.onDispose` 释放资源，且释放后不再启动语言服务器、不再连接或懒重连 MCP（`clientFor` 也拒绝）。

### 行为

1. `thread/reload` 先 `session.hold()`，再取作业槽（`runTask` 同步判忙，运行中返回 busy），即先关闭新运行入口再判断空闲。
2. 准备：`prepareReload` → `commit` → `buildAgent`。任一步失败则 `discard`，旧扩展不收 `session_shutdown`，补全不清，报 `Reload failed`。
3. 切换：清补全（保留恢复函数）→ 旧 `session_shutdown`（语言服务器、MCP 连接视作独占资源，先停后启）→ 换 agent、`adoptRegistry` → 新 `session_start("reload")`。切换中抛错则换回旧 agent 和注册表、恢复补全、丢弃候选，旧扩展收 `session_start("resume")`；重启失败以 error 通知明确报告。
4. 成功后 `extensionsVersion++`，`await` 旧注册表 `dispose()`：旧 api/ctx 失效（撤权），旧工具不在新 agent 中，onDispose 逆序执行；清理失败经错误汇报为线程通知，不撤销切换。
5. 必需与可选：CLI 自身扩展（审计、标准扩展、内建、宿主、语言服务器、hooks、工作区的权限/状态栏/审批/会话流）失败即整次加载失败并释放已加载部分；用户、项目、MCP 扩展失败只报告并跳过。首批由 P96 的 `loadPlan` 负责必需判定。启动时必需项失败从"报告后继续"变为工作区打不开（迁移说明：此前会在缺审计或 hooks 的情况下继续运行）。
6. 技术债 49：失败候选不再先清补全，切换中途失败时恢复补全表；回归测试覆盖。

### 限制

- 候选加载期间 hook 配置和 builtins 状态是进程对象，旧扩展在准备窗口内读到的是候选值；作业槽和 hold 保证此时没有运行，失败时恢复。
- `session_start` 处理器出错按 HF-12 报告后继续，不触发回退；回退只覆盖切换步骤本身（模型重选、会话流挂接等）抛错。
- 空闲判定不含后台子 Agent 和后台命令；旧注册表释放时由各扩展的 onDispose 决定是否取消（ext-subagents 不在本阶段范围）。扩展参数解析错误会拒绝候选并保留旧会话。
- 并存版本未实现。print、JSON、REPL 正常退出时在 `session_shutdown` 后等待注册表释放。

### 测试

- `packages/cli/test/idle-reload.test.ts`：失败候选不触旧扩展且补全保留（债 49）；切换后旧扩展 shutdown→disposed、新扩展 reload、旧 api 失效、旧工具撤出、清理失败被报告；新扩展 session_start 抛错被报告且切换保留；切换中途失败恢复旧扩展与补全；运行中 reload 返回 busy、reload 期间扩展提交的 prompt 等到作业结束后在新 agent 上运行；必需扩展失败抛错并释放、用户扩展失败跳过；宿主追加串行。
- `packages/ext-mcp-http/test/mcp-http.test.ts`：dispose 后不重连、工具调用不发请求，连接中被 dispose 的连接到达后关闭且不注册。
- `packages/ext-lsp/test/lsp.test.ts`：dispose 关闭语言服务器（shutdown/exit），manager 不再恢复。
- 已更新 `p57-hub`、`p58-hub`、`tui-harness` 的工作区桩为 `prepareReload`。初次并行测试的两项 TUI 计时失败在单独运行和整仓复跑时均通过。

### 外部来源

- pi 1.4.0 `runtime invalidate` 与 `bindExtensions` 顺序（旧注册表在新注册表接管后失效，宿主动作先于 session_start）。
- OpenCode `c4e2265c8a` 的 `plugin.ts`/`state.ts`：准备成功才替换，失败时尝试恢复旧版且恢复可能失败——tau 改为候选失败不触旧实例，仅切换中途失败才恢复并显式报告。
- DSH / Cordis 的逆序清理和迟到资源立即释放（G2、G9），由 P95 的 `dispose`/`onDispose` 提供。
