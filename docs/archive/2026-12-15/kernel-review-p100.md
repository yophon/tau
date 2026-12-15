# P100 之后的内核复审

2026-12-14。基准为 Tau `2afd81f`。对照 gopan `0e34316` 内置的 Tau P63（`e6bcfd1`）。本次只记录审查结论和可验证的方案，不改变现有接口，未同步 gopan。

> 后续进展见 [P101](../../specs/phase-101-scoped-services.md)。以下保留 P100 复审时的证据和建议。

## 先修复什么

在 Windows Node 24.18.1 下用独立进程做了三个最小复现。它们覆盖真实模块，未连接模型或启动完整常驻服务。按影响范围和恢复难度排序。

| 优先级 | 已复现的行为 | 影响与修复验收 |
| --- | --- | --- |
| 高 | 同一进程的两个 Agent 使用独立注册表，后绑定 B 后，A 的默认提示列出了 B 的工具名 | 模型看到的提示与 A 的实际工具不一致。按调用方取得工具目录，交错启动、切换和重载后各自只看自己的工具 |
| 高 | 工作区调度器装到候选注册表，候选被丢弃后，旧任务到期抛出 `stale_extension` | 一次性任务可能已经出队却没有发送。候选准备时不得改写当前回调，丢弃后旧任务仍发送一次，切换成功后只由新绑定发送 |
| 中 | 同一个注册表卸载导航后重新安装，加载成功，查询仍命中旧导航，切换前检查抛出 `stale_extension` | 影响独立卸载再装，不等同于 CLI 整表重载。卸载后查询应为空，新提供者发布后只返回新对象 |

### 复现与归属

1. **工具提示属于 Agent。** [tau-tui](../../../packages/cli/src/tui-hub.ts#L40) 通过协议接入 [HubThread](../../../packages/cli/src/server/thread.ts#L209)。在同一进程分别加载 [toolPrompt](../../../packages/cli/src/builtins.ts#L305)，A 仅提供 toolA，B 仅提供 toolB。按 [workspace 的做法](../../../packages/cli/src/workspace.ts#L831) 在构造后调用 attachPromptAgent。A、B、A 依次执行 runBeforeAgentStart，实际为 toolA、toolB、toolB。这里只确认提示串用。记忆目录、技能路径和子任务隔离也读 [模块状态](../../../packages/cli/src/builtins.ts#L34)，需分别做双工作区测试，尚未证明数据或权限串用。
2. **计时器属于工作区，发送动作属于当前绑定。** [workspace](../../../packages/cli/src/workspace.ts#L245) 创建一次调度器，候选重复使用同一个扩展工厂。[工厂](../../../packages/cli/src/loop.ts#L164) 在准备时覆盖闭包里的 api。用可控时钟和手动 tick，让旧表收到 startup，先触发一次任务，随后用同一工厂建候选并直接 dispose，再触发一次。前一次送达，后一次使用已失效的 API。无需让 session_start 抛错。建议每个候选有独立的发送端，提交时交接，工作区退出时由拥有者停止计时器。
3. **导航属于注册表中一次成功的扩展安装。** [treeNavigationOf](../../../packages/sessions/src/navigation.ts#L244) 以 registryKey 查找，[首次安装](../../../packages/sessions/src/navigation.ts#L292) 写入后没有随卸载清掉。装 A，卸载 A，再装新导航 B，查询结果仍为 A，调用 runSessionBeforeSwitch 失败。加测 setup 失败、重名提供者和整表释放。检查 [压缩事件](../../../packages/ext-compaction/src/events.ts#L79) 与 [子任务事件](../../../packages/ext-subagents/src/run.ts#L105) 的同类缓存，不能仅凭写法认定也有故障。

另一个实测边界是 [装配计划](../../../packages/assembly/src/plan.ts#L112) 的 requires 只管加载。让消费者依赖导航，单独卸载导航后发事件，消费者仍能收到。当前约定允许这种情况。未来若提供可调用的服务，首版建议拒绝单独卸载尚有必需消费者的提供者，列明依赖路径。整组关闭时先关闭消费者。

## 哪些地方值得用类型化服务

**首选试点是停止子任务。** 同一提供者已有两个实际调用方。[模型的 task_stop](../../../packages/cli/src/workspace.ts#L730) 和 [用户的 /tasks](../../../packages/cli/src/background.ts#L199) 都向事件总线发送请求，由 [子任务扩展](../../../packages/ext-subagents/src/index.ts#L692) 把 Promise 填进可变的 reply。调用方需要一个返回值，也关心任务是否归这个提供者处理。任务进度仍适合广播。

先对照两种方案。第一种由工作区把同一个带类型的 stop 函数直接交给两处。第二种由契约模块导出带类型的键，提供者声明能力，装配层在当前注册表内解析，调用方只得到 stop。用相同测试比较接线量、可选安装、重载和错误处理。若直接传参就能同时解决这两处问题，保留显式传参。若还需在导航等独立安装的扩展间反复实现查找和撤销，再提取共用机制。

| 约束 | 首版验收 |
| --- | --- |
| 返回值 | 区分未安装、未命中、已处理和失败。只有未安装或未命中才可继续找后台命令。保留 user 和 model 的停止语义 |
| 发布 | 强依赖缺失、重复提供和环在发布前报错。候选可在内部解析，外部只能看见已提交的组合 |
| 生命周期 | 服务随拥有者发布和撤销。旧调用不能误投到新实例。消费者无权关闭提供者。失败候选不得污染当前组合 |
| 范围 | 工作区持有配置与调度器，注册表持有插件服务，Agent 持有运行状态。子 Agent 只接收显式传入的能力 |
| 可移植性 | 保持纯 ECMAScript 和零运行时依赖。无需反射、异步上下文或全局容器。未使用服务的宿主仍可独立打包 |

## 其他宿主给出的约束

| 宿主与证据 | 对设计的要求 |
| --- | --- |
| gopan 对话助手。其 `web/src/vendor/tau/SOURCE.md` 记录 P63，`web/src/assistant/agent.ts` 第 164、190、209、219 行分别涉及工具元信息、文件适配、扩展与 Agent | 先区分版本迁移和现有需求。旧 config、policy、onApproval 和分散的 provider 包需对照当前 model、transport、权限扩展与 providers。自定义 ToolPolicy 仍可注入，不必把网盘业务规则放进内核 |
| gopan 的 `assistant/policy.ts` 用工具元信息决定审批，`assistant/gopan-fs.ts` 第 35 行直接调用无状态 MCP，助手同时安装了 HTTP MCP 扩展 | 现有 [HttpMcpHandle](../../../packages/ext-mcp-http/src/index.ts#L181) 只有 extension 和 connect。优先验证能否共用只读工具目录，确保列表刷新后审批元信息同步。文件适配层与模型调用的权限边界不同，不默认共享可执行客户端 |
| gopan 的 `web/src/composables/chatActions.ts` 第 169 行及 [无工具组合](../../../packages/kernel/test/kernel-surface.test.ts#L319) | 单次问答不需要插件协作。未来迁移可比较标准循环加 noToolExecution 与现有调用，核对请求次数和产物。MiniAgent 是测试夹具 |
| [浏览器示例](../../../examples/browser/src/app.ts#L76)、[QuickJS 记忆示例](../../../test-fixtures/quickjs/vm-entry.ts#L137) | 宿主已经知道文件系统、传输和记忆存储的来源，显式注入即可。保留不引入 CLI 和服务机制的路径 |
| [自定义循环](../../../packages/kernel/test/kernel-surface.test.ts#L235) 和多会话常驻服务 | 保持工具视图不暴露执行对象。额外验证两个注册表、候选丢弃、旧回调迟到和子任务跨轮完成。服务查找不应扩大驱动权限 |

gopan 仅做源码对照。未运行同步脚本、修改依赖、测试产品或测量迁移后的体积。上述 MCP 需求仍需用真实宿主验证。

## 后续顺序

1. 先把三个复现写成回归测试，修复当前归属与释放问题。与类型化服务试点共用隔离测试。
2. **优先验证类型化服务容器**。以停止子任务为首例，导航为独立验证例。用显式传参与按注册表解析做对照，暂不建设动态重启、自动扫描或全局服务目录。
3. **运行中多版本热切换暂缓**。先明确后台任务、审批等待者、撤权和独占资源的处理。出现确需不中断更新的宿主后，再验证新旧运行固定版本、最后使用者退出和回收失败。
4. **插件沙箱留在宿主层研究**。同进程插件默认可信，类型和作用域不提供恶意代码隔离。出现必须运行不受信任插件的宿主后，再定义可序列化的能力边界、取消和资源配额，分别验证平台保证。

复审时重跑装配、P97、P100、P99、P44 调度和会话导航的相关测试，66 项通过。三个新复现为单独的内存实验，未合入测试套件。完整目标与现有实现边界见 [微内核设计](microkernel.md) 和 [P99 记录](../../specs/phase-99-idle-reload.md)。
