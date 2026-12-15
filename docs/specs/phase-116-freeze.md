# Phase 116：冻结与交付 规格书

> 状态：已完成（2026-12-15）
> 对应 roadmap 阶段：Phase 116

## 目标

这一轮内核改造（P78a–P115）到此为止。下游宿主拿到一个可以对着同步的候选提交，和一份从它们现在停留的版本迁到这个提交要改什么的说明。gopan 停在 P63 的内核，这之间内核的公开接口变了很多次，记录散在五十多份规格书和 CHANGELOG 里。tau-freehand 自 2026-12-15 起停止维护（用户：它最重要的模型自主管理上下文已经做成扩展），不在本阶段范围内，gopan 是唯一要同步的下游。

## 参照

无。这是收尾阶段，依据是本仓库的 CHANGELOG `[Unreleased]`、P64–P115 的规格书和 gopan 实际 import 的符号。

## 接口草案

不新增、不修改公开接口。本阶段只允许修文档与代码不一致的地方，以及候选提交验证中暴露的缺陷（先写复现测试）。

## 数据/格式

无。

## 范围内

- **迁移说明** `docs/migration.md`：面向嵌入方，按「你现在这样写 → 现在要这样写」组织，不按阶段流水。覆盖从 P63 到本提交的破坏性变化：包的拆分和符号搬家（providers、tools、sessions、permissions、host-ext、ext-compaction、ext-retry、ext-subagents、assembly）、`AgentOptions` 的 `model` 与 `transport`、不装就没有的能力（压缩、重试、权限）、`registry.handover` 与 `ctx.writer`、消息与事件冻结、`AgentLog`、三个入口怎么选。每条给出处（规格书或 CHANGELOG 条目）。
- **gopan 对照清单**（`docs/migration.md` 的一节）：只读 gopan 仓库，列出它 `web/src/assistant/` 等处从 tau 导入的每个符号现在在哪个包、叫什么、行为有没有变，以及 `vendor-tau.mjs` 要多打哪些包。不改 gopan。
- **发布物验证**：`npm run build` 后用 `smoke:pack` 从 tarball 安装，三个入口（轻量循环、默认 Agent、自选部件）和四种替换（循环、模型通道、会话日志、工具执行器）都运行并通过类型检查。`smoke:pack:host-node`（如适用）一并跑。
- **全套门禁**：`npm run check`、全量 `npm test`、全部 smoke（quickjs、quickjs:legacy、quickjs:mcp、browser、browser:runtime、weapp、web、pack；tui 两种模式在 WSL），push 后 CI 全绿。
- **文档对齐**：`docs/zh/internals/kernel.md`、`architecture.md`、两份 README、`roadmap.md` 与代码一致；roadmap 标明本轮结束、候选提交号、下一步是同步 gopan（等用户发话）；暂缓项（多版本热切换、沙箱、自动重启、极端并发、FreeHand 式上下文后续）原样保留在路线图。
- **技术债登记**：本轮留下的已知限制集中列一次（例如 `tool_result` 事件的 `content` 与结果消息共用数组、RN 和小程序真机未验、轻量循环体积贴线）。

## 范围外（明确不做，防蔓延）

- 不发 npm 版本，不打 tag。是否发版、版本号怎么定由用户决定。
- 不改 gopan、FreeHand。tau-freehand 已停止维护，不核对、不迁移；`docs/migration.md` 里只留一句说明。
- 不做新功能，不动暂缓项。

## 验收清单

- [x] `docs/migration.md` 写完，gopan 实际导入的每个符号都能在里面查到去向。
- [x] 从 tarball 安装的消费者跑通三个入口和四种替换。
- [x] 全套门禁本地通过，CI 全绿。
- [x] roadmap 写明候选提交号和本轮结束。
- [x] DoD 通用项（见 development.md）。

## 风险与开放问题

- 迁移说明漏项：gopan 同步时才发现。对策：清单从 gopan 的实际 import 反推，而不是从 CHANGELOG 正推。
- 候选提交号在提交后才知道，roadmap 里的提交号要在下一次提交里补（或写成「P116 的提交」并在实施记录里给出）。

## 实施记录

2026-12-15，Windows 11，Node 24.18.1。本阶段没有改公开接口。

**迁移说明。** [docs/archive/2026-12-15/migration.md](../archive/2026-12-15/migration.md) 按「以前这样写，现在这样写」分十节：包的拆分和符号搬家、构造 Agent、不装就没有的能力、扩展作者要改的、事件和消息、会话日志与恢复、三个入口怎么选、gopan 对照、tau-freehand、已知限制。每条对着工作区的代码核对过并标了出处。gopan 一节从它的实际 import 反推：39 个符号、13 个文件，其中 3 个文件要改 import，要改调用方式的只有 `new Agent` 的选项和扩展列表两处；`vendor-tau.mjs` 的包清单和另外三处配置要一起改；审批、自动压缩、重试三样不装扩展就没有，而且类型检查不会提醒。gopan 仓库只读，没有改动，重新 vendor 之后的编译和运行没有验证。

**tau-freehand。** 用户 2026-12-15 决定停止维护（它最重要的模型自主管理上下文已经做成扩展）。它的 README 顶部已写明并指向 `createEditableContext`，仓库保留。本阶段不再核对它。

**发布物验证。** `npm run smoke:pack` 通过：27 个包构建，独立消费者从 tarball 安装后通过类型检查并运行，覆盖轻量循环（问答和一次工具调用）、默认 Agent、自选部件（自定义循环、模型通道、只实现必需成员的会话日志、工具执行器）。

**门禁。** `npm run check` 通过。全量测试 2,138 项，2,134 通过，4 跳过，0 失败。本机通过的冒烟：`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:quickjs:mcp`、`smoke:weapp`、`smoke:browser:runtime`、`smoke:browser`、`smoke:pack`。`smoke:web` 和 TUI 两种模式本机没有跑，CI 的 smoke 任务覆盖。

**P113–P115 的提交（`f115755`）在 CI 上**：Ubuntu 的 Node 22、Node 24、smoke、dialects 通过，Windows 的 Node 22 有两项失败，都在 `packages/ext-compaction/test/editable-context-branches.test.ts`，与这一轮的改动无关。那条测试断言请求里没有 `r3`，而系统提示词带着临时目录的路径，这次随机出的目录名是 `tau-p90-rr3z3P`；日志里正则的两处匹配都落在路径上。第二项是连带失败（两个用例共用模块级的脚本列表）。断言已改成匹配带引号的 `"three"`、`"r3"`，随本阶段提交。同一轮里还放宽了 `tracing.test.ts` 一条断言耗时恰为 0 的写法（时钟跨毫秒时是 1）。

**文档对齐。** [architecture.md](../zh/internals/architecture.md) 的代码地图补了 `tool-outcome.ts`、`batch-tools.ts`、`loop-ports.ts`、`turn-stream.ts` 四行；[kernel.md](../zh/internals/kernel.md) 的源码地图补了 11 个此前没点到名的文件。现在 `packages/kernel/src` 的每个文件在两份文档里都能查到。

**本轮留下的已知限制**（技术债登记表）：#52 轻量循环体积贴着断言上限；#53 上游信号解绑抛错时不发 `agent_settled`；#54 取消监听器的异常没有上报出口；#55 RN 和小程序真机未验。多版本热切换、插件沙箱、服务自动重启、极端并发和 FreeHand 式上下文的后续仍是暂缓项。

**候选提交。** 本阶段的提交 `8356e1a` 就是给下游同步用的候选提交，[CI 运行 49458637577](https://github.com/yophon/tau/actions/runs/49458637577) 五项全绿：Windows Node 22、Ubuntu Node 22、Ubuntu Node 24、smoke（含 `smoke:web` 和 TUI 两种模式）、dialects。已记到 [roadmap.md](../roadmap.md) 的「本轮收尾」。没有发 npm 版本，没有打 tag。
