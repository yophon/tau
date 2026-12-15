# Phase 95 扩展作用域和发布隔离

> 2026-12-14，已授权连续实施。见 [微内核设计](../archive/2026-12-15/microkernel.md) 和 [路线图](../roadmap.md)。

## 目标与接口

ExtensionRegistry 按扩展持有资源。setup 期间的工具、钩子、事件订阅、宿主登记全部暂存。api.plugin 组合子项，api.onDispose 登记清理。顶层写入忙时立即拒绝，子装配不走顶层队列。

## 参照和范围

参照 [设计对照](../archive/2026-12-15/microkernel.md) 中 DSH 的生命周期、pi 的独立记录和 OpenCode 的批量发布。保留纯 ECMAScript、零运行时依赖及宿主静态装配。会话持久化格式不变。暂不引入文件监听、动态服务自动重启或多版本热切换。

## 验收清单

A/B/C 卸载 B 不影响 A/C。异步半成品不可见，必需子失败无法吞掉，关闭幂等，迟到的资源回收，旧 API 失效。 同时执行 [开发指南](../zh/internals/development.md) 的通用检查。

## 风险

兼容性按未发布内核处理。默认入口行为变化必须有回归测试和迁移说明。跨阶段依赖统一验收。

## 实施记录（2026-12-14）

### 接口

- `ExtensionRegistry.add(entries)`：仍返回 `{ errors, warnings }`。已有 add/unload 在跑时不排队，立即返回，每个条目一条 `TauError("busy")`（匿名条目记为 `extension`），busy 不计入 `loadErrors`。宿主负责串行提交，setup 里对自身注册表 `await add()` 会拿到 busy，不会自等（G5）。
- `registry.unload(name): Promise<void>`：卸载同名的全部已发布扩展（后加载的先卸）。属于顶层写入：忙时 reject `busy`，名字未知 reject `invalid_options`，注册表已失效 reject `stale_extension`。清理失败只报告不抛出。
- `registry.dispose(): Promise<void>`：先失效，再释放资源：先处理 setup 中的扩展，再按加载逆序处理已加载的扩展。幂等。视图（tools、handlers）保持原样。`invalidate()` 仍同步失效，同时在下一个微任务开始同一次释放；需要等待清理完成时 `await dispose()`。
- `api.plugin(child, { optional? })`：只能在父 setup 中调用。子作用域命名为 `父名/子名` 或 `父名/#n`，与父一起按调用顺序发布，卸载时先于父释放。子项运行祖先自身的 setup 函数会被拒绝。未 await 的子任务也由父等待。
- `api.onDispose(cleanup, label?) => forget`：setup 之后也可登记。返回函数用于撤销登记。
- `api.replaceTools(tools)`：先校验全部 schema，再整体替换本扩展的工具目录。
- `HostStaging.publish(apply)`：宿主登记随扩展发布，`apply` 返回撤销函数。保留 `onRollback(undo)` 兼容旧宿主（立即可见，失败或卸载时撤销）。
- 新类型 `ExtensionPluginOptions` 从 index 导出；`extension-scope.ts` 的 `ExtensionScope`、`Contribution`、`ScopeState`、`ScopeOptions` 列为 INTERNAL（替代 `SetupScope`）。

### 行为

- 每个扩展一条记录（`ExtensionScope`）。setup 期间的工具、`on` 处理器、`defineEvent`、`api.events` 订阅、宿主登记，以及子项（按调用位置）全部暂存。setup 与全部子任务结束后，在一个同步步骤里按调用顺序发布，期间不调用扩展代码。失败的 setup 从不发布：先失效，再等待子任务，撤回已应用项，最后执行它的 onDispose。
- 准备期总线：订阅在发布时生效；`emit` 缓存到发布后再发出，失败则丢弃。`defineEvent` 在调用时就占用名字（后来者冲突），发布后才对外可见（`eventOwner`），返回的 channel 在发布前不可用。
- 宿主动作（sendMessage……setActiveTools、get* 读取）在发布前调用直接报 `invalid_extension`。`defineEvent` 和 `plugin` 只限 setup 期间（G2 静态部分）。`on`、工具、总线订阅、宿主登记和资源在发布后仍可增加，归属该扩展，卸载时移除。
- 工具视图由各扩展目录的认领序重建：同名先认领者生效，后来者告警并保留为后备。卸载胜者后后备接管，与“只装 A/C”一致。同一扩展重复注册即替换。`registry.tools` 原地更新，下一请求生效。
- G1：必需子项失败时，即使父捕获了异常，父仍以 `Required child extension "…" failed` 失败，并整树释放。可选子项失败会撤回并以子名写入报告/loadErrors。
- G2：作用域失效（失败、卸载、注册表失效或正在释放）后再 `onDispose`：立即运行释放器（不在 invalidate 同步栈里运行扩展代码），并抛出 `stale_extension`。
- 释放顺序：子项逆序在前，自身逆序在后，每项至多一次。失败经 `reportError("extension_dispose", …)` 记录扩展名、label 和“未释放”说明，不重试（G9）。
- host-ext：每条登记作为重放函数随扩展发布。卸载时按存活登记顺序重放各表，因此命令后缀（`deploy:1/2`）、flag 首占和 widget 覆盖都与“该扩展从未加载”一致。`CommandTable.api(extension, register)` 改为接收重放登记函数。

### 限制

- 卸载事件所有者后该事件变为未定义：曾因冲突没拿到 channel 的后来者不会自动接管。
- 释放前不等待在途处理器或工具调用（P99 空闲切换负责）。迟到释放器的 Promise 不并入 `dispose()` 的等待。
- `dispose()` 不撤回视图；在途旧运行仍能读到原工具和处理器，直到宿主换掉 Agent。
- 发布后追加的 `on` 处理器排在末尾（按时间），P96 的显式顺序不覆盖它们。
- busy 改变了 D93 的排队契约：CLI 和 assembly 现有调用都是串行 await，不受影响。`cli/src/modes/events.ts` 的 `subscribeSessionEvents` 回退路径若与其他 add 并发会拿到 busy，并且不检查返回值，迁移归 P96。

### 测试

- `packages/kernel/test/extension-scopes.test.ts`（18 例）：卸载 B 与只装 A/C 等价（工具、处理器、总线、宿主登记、事件所有者），卸载冲突胜者后后备接管，卸载后 api 失效且退订仍可用，unload 忙/失效，异步半成品不可见，setup 期间宿主动作被拒，defineEvent/plugin 封闭，动态工具与 replaceTools，子项顺序与释放序，G1 父捕获仍失败，可选子失败，祖先递归，父失败带走子项，失败 setup 的资源回收与 label 报错，G2 迟到资源，dispose 幂等与 invalidate 不同步执行扩展代码，setup 中 dispose，旧 onRollback 宿主兼容。
- `packages/kernel/test/extension-lifetime.test.ts` 按新语义更新：并发 add 改为 busy；新增 setup 内自调 add 得到 busy；准备期不可见；总线 emit 延迟到发布后，失败时丢弃。
- `packages/host-ext/test/host-staging.test.ts`（3 例）：卸载后命令后缀、flag、widget、shortcut 与只装 A/C 一致；失败 setup 运行期间和结束后都不可见，冲突告警丢弃；发布后的登记随卸载移除。
- 已跑：kernel 与 host-ext 全部测试 450/450，kernel/host-ext 类型检查，相关文件 biome，纯度脚本。

### 外部来源

- pi 1.4.0 `coding-agent/src/core/extensions/loader.ts`：每扩展独立记录工具和处理器，按扩展检测冲突。
- Cordis 4.1.0 `src/registry.ts` plugin、`src/fiber.ts` _unload：子实例由父持有并先于父关闭。tau 改为显式子作用域、逆序清理，不做服务等待。
- OpenCode `packages/core/src/plugin.ts` activate：准备完成后批量发布。
- DeepSeek Harness CLI 0.2.2-rc.5 的生命周期仅作对照，未引入其 `node:async_hooks` 做法。
