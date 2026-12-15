# Phase 116：冻结与交付 规格书

> 状态：已确认（2026-12-15，用户「可以，去搞吧」）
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
- **文档对齐**：`docs/kernel.md`、`architecture.md`、两份 README、`roadmap.md` 与代码一致；roadmap 标明本轮结束、候选提交号、下一步是同步 gopan（等用户发话）；暂缓项（多版本热切换、沙箱、自动重启、极端并发、FreeHand 式上下文后续）原样保留在路线图。
- **技术债登记**：本轮留下的已知限制集中列一次（例如 `tool_result` 事件的 `content` 与结果消息共用数组、RN 和小程序真机未验、轻量循环体积贴线）。

## 范围外（明确不做，防蔓延）

- 不发 npm 版本，不打 tag。是否发版、版本号怎么定由用户决定。
- 不改 gopan、FreeHand。tau-freehand 已停止维护，不核对、不迁移；`docs/migration.md` 里只留一句说明。
- 不做新功能，不动暂缓项。

## 验收清单

- [ ] `docs/migration.md` 写完，gopan 实际导入的每个符号都能在里面查到去向。
- [ ] 从 tarball 安装的消费者跑通三个入口和四种替换。
- [ ] 全套门禁本地通过，CI 全绿。
- [ ] roadmap 写明候选提交号和本轮结束。
- [ ] DoD 通用项（见 development.md）。

## 风险与开放问题

- 迁移说明漏项：gopan 同步时才发现。对策：清单从 gopan 的实际 import 反推，而不是从 CHANGELOG 正推。
- 候选提交号在提交后才知道，roadmap 里的提交号要在下一次提交里补（或写成「P116 的提交」并在实施记录里给出）。
