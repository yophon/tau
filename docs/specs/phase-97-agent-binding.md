# Phase 97 Agent 绑定与实现选择

> 2026-12-14，已授权连续实施。见 [微内核设计](../archive/2026-12-15/microkernel.md) 和 [路线图](../roadmap.md)。

## 目标与接口

构造时选择会话、工具执行工厂和驱动。分开每个 Agent 的动作与状态。提供静态无工具组合。

## 参照和范围

参照 [设计对照](../archive/2026-12-15/microkernel.md) 中 DSH 的生命周期、pi 的独立记录和 OpenCode 的批量发布。保留纯 ECMAScript、零运行时依赖及宿主静态装配。会话持久化格式不变。暂不引入文件监听、动态服务自动重启或多版本热切换。

## 验收清单

两实例交错使用不串用，重新绑定后旧动作失效。无工具组合能完成问答且包内没有工具调度实现。 同时执行 [开发指南](../zh/internals/development.md) 的通用检查。

## 风险

兼容性按未发布内核处理。默认入口行为变化必须有回归测试和迁移说明。跨阶段依赖统一验收。

## 实施记录

2026-12-14 实施，路径相对 `packages/kernel/src`。

**接口。** `agent-parts.ts` 只含类型，定义 `AgentParts { loop, session, tools }`。

- `session` 是 `SessionFactory`，产出 `AgentLog`，即 SessionCoordinator 中 Agent 实际使用的成员。
- `tools` 是 `ToolExecutionFactory`，产出 `ToolExecution`，包含 `runsTools`、`runSequential`、`runParallel` 和 `runNested`。
- `ToolExecutionHost` 只提供平台、注册表、调度参数、可选预检锁、工具上下文和提交方法。

`AgentCore` 的构造参数从 `(options, loopFactory)` 改为 `(options, parts)`，依次创建会话、输入、提交、工具执行与嵌套调用、驱动，最后建立绑定，每个工厂只调用一次。各部件的标准实现分别是：

- `createSessionLog`（session-coordinator.ts）
- `batchToolExecution`（新文件 batch-tools.ts，包装 ToolBatchRunner）
- `noToolExecution`（新文件 no-tools.ts，不导入调度器）

`normalizeToolOutcome`、`ToolOutcome` 和 `ToolBatch` 移到 tool-outcome.ts。tool-batch.ts 只改了导入与类型转出，避开 P98 的派发改动，提交对象从此不再经过 tool-batch.ts。端口组装移到 loop-ports.ts，agent-core.ts 回到 1,000 行以内。

**绑定。** `ExtensionRegistry.bindAgent(actions)` 位于 attachHostActions 旁边，挂接 Agent 的核心动作，并返回 `{ current, hostAction }`。后一个 Agent 绑定后，前一个绑定失效（G12）。

- Agent 发往宿主的命令改为经自身绑定取得，包括 sendUserMessage 的 submitPrompt、sendMessage 的 resumeTurn，以及 ctx.abort 和 ctx.shutdown。失效后抛出 `TauError("stale_extension")`。
- 导航期间暂存的消息仍写入旧 Agent 自己的日志。若绑定已失效，不触发 resumeTurn，并通过 reportError 报告。
- 注册表的 api 动作总是落到最新绑定的 Agent。宿主用 attachHostActions 挂接的动作跨绑定保留，CLI 按顺序复用注册表的方式（fork、resume、新会话）不变。

**行为。** 默认 `Agent` 用标准三件组合，行为与 P94 一致。`runsTools: false` 时有三条规则：

- 不向模型声明任何工具，`getDeclaredTools()` 为空。
- 模型仍发出的调用，按源序得到成对的错误结果（`NO_TOOLS_TEXT`），工具从不执行，循环照常继续。
- `options.tools` 保留在工具集中，但不声明，也不执行。

P94 的 MiniAgent 夹具改用 `noToolExecution`。

**限制。** 绑定只拦截发往宿主的命令。旧 Agent 写自己的日志、完成自己的结算仍然允许。注册表级的 `invalidate()` 照旧由宿主负责。`AgentLog` 是 SessionCoordinator 的成员子集，替换实现必须保持相同的写入与投影语义，现实做法是继承或包装默认实现。

**测试。** `test/p97-agent-binding.test.ts` 共 6 项：

- 新 Agent 接管绑定后，旧 ctx 的 shutdown 和 abort 报 stale，宿主计数不变，旧 Agent 仍能独立运行与记账。
- 导航中的暂存消息在绑定失效后不启动新运行。
- 两个各自持有注册表的 Agent 交错使用时，动作、日志和模型不串用。
- 标准 Loop 加无工具组合能完成问答并拒绝调用；换成批次执行后工具正常运行。
- esbuild metafile 确认无工具组合中 tool-batch.ts、tool-scheduling.ts、batch-tools.ts 输出均为 0 字节。

内核全部 418 项测试通过。

**来源。** 绑定标识随宿主动作传递，对应微内核文档 G12。工厂与实现分离借鉴 DSH 的 AgentRegistry.setFactory，但不设动态注册表。每扩展独立记录参照 pi 的 loader.ts。
