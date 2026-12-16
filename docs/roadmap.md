# tau 路线图

> 最后更新于 2026-12-16。P117–P119 完成（易用性测试暴露的接口问题；按主题整理测试和文档；按读者重写文档，中英双语各 60 页），P120 完成（文档网站 https://yophon.github.io/tau/ 、API 参考、在线实验台、复测）。下一个是 P121（写文档时查出的安全问题和后台结果送达，规格书待写、待用户确认）。P113–P115 完成：会话日志契约收窄到 3 个必需成员，轻量循环成为公开入口，同一组场景在 Node、两代 QuickJS、headless Chromium、小程序打包产物和 RN 适配器下跑通。tau 对外有两种主要用法（轻量循环 `@yophon/tau-kernel/loop`、默认 `Agent`）和一个高级入口（`@yophon/tau-kernel/compose`、`/standard` 自选部件）。本轮内核改造（P78a–P116）到 [P116 冻结与交付](specs/phase-116-freeze.md) 结束，下一步是按[迁移说明](archive/2026-12-15/migration.md)同步 gopan，等用户发话。P94–P100 完成微内核第一轮改造，优先保证零运行时依赖、跨平台和扩展能力。P89–P91 的可编辑工作上下文是可选实验，后续评测和改造暂停，相关讨论见 [FreeHand 实验备忘](archive/2026-12-14/freehand-context.md)。
> 状态标记：✅ 完成 · 🚧 进行中 · ⬜ 未开始 · ⏸ 搁置/重定位
> **执行与归档流程见 [development.md](zh/internals/development.md)**（规格书先行 → 实现 → DoD 验证 → 文档归档），此处不重复。每阶段动工前先写 `docs/specs/phase-<N>-<slug>.md`。

**阶段依赖**：P2 是 P3–P8 的 API 地基（钩子定型）；P3→P4→P5 严格串行（会话格式 → 压缩 → 分支）；P6 在 P7 补齐扩展表达力后以扩展包完成；P8 依赖 P2 的 steering 与 tool_execution_update；P9/P10 只依赖内核。P11 基础夯实先于 P10 适配器实施（2026-07-14 用户裁决）；P12 发布工程收尾。P14–P18 由 2026-07-17 的先天不足分析立项，P18 的审批交互依赖 P15。P20 是 Node-only 外部渠道扩展，不改内核。P21 重锚 pi 参照并产出下游输入；P22 → P23 → P24 严格串行（日志即事实 → 循环与接缝 → PTC/codemode），三者的规格书引用 P21 附录 A 的条目 id；P25 起是产品层。

## 内核设计目标

当前优先保证可移植性和扩展性。两项并重，后续架构取舍和验收都以此为准。

- **零运行时依赖，尽可能跨平台。** 内核使用纯 ECMAScript，平台能力由宿主注入。保留静态装配，让同一套内核能在 Node.js、浏览器、移动端、小程序和裸 QuickJS 等环境运行。
- **高扩展性。** 宿主能按需组合和替换 Agent Loop、模型、会话和工具执行等能力。新增能力尽量通过明确的接口接入，避免每次都要修改内核。

**长期性能目标**是在单路每秒 1 万 token、上万路并发的负载下，让 Agent 层不成为性能瓶颈。这是未来的设计目标，尚未实测，不作为当前阶段的验收门槛。

## 内核改造调研

[P102–P106](specs/phase-102-106-kernel-review.md) 完成第二轮研究。[源码复审](archive/2026-12-15/kernel-review-p102.md) · [实验与基准](archive/2026-12-15/kernel-lab-p104.md) · [原设计](archive/2026-12-15/kernel-design-p106.md)。[P107–P109](specs/phase-107-109-ownership.md) 已落实会话交接、驱动与服务校验、消息隔离，保持每个活跃 Agent 一份注册表。下表描述生产能力。

[微内核设计](archive/2026-12-15/microkernel.md) 对照 DSH、pi 和 OpenCode。第一轮已落地，当前边界与入口见 [内核结构](zh/internals/kernel.md)。[P100 宿主复审](archive/2026-12-15/kernel-review-p100.md) 对照 tau-tui、gopan、浏览器、QuickJS 和自定义循环，记录了工具提示串用、调度回退和导航卸载的复现。[P101](specs/phase-101-scoped-services.md) 已将三个复现转成回归测试并修复。

| 候选方向 | 优先级 | 重新评估或验证的条件 |
| --- | --- | --- |
| 类型化服务容器 | 已接入装配计划 | `needs` 校验服务键和提供者。 停止子任务、导航与事件通道随扩展发布和撤销。工作区已知的依赖继续直接传入 |
| 运行中多版本热切换 | 暂缓 | 宿主确需运行中更新，且能明确后台任务、撤权和独占资源交接规则 |
| 插件沙箱 | 宿主层预留 | 有运行不受信任插件的实际需求后，按平台验证隔离与能力授权 |

gopan 的同步排在 P116 之后（见下节），动态服务自动重启和极端并发目标暂缓。

## 本轮收尾（P113–P116）

2026-12-15 用户确认开工（「可以，去搞吧」）。这一轮收口对外接口，不删能力：追踪、`api.plugin`、`registry.unload`、`ctx.tasks`、服务键和 `handover` 全部保留（用户：「我们的产品还没发布，不能因为所谓没人用就直接删了，要看它是不是真有价值」）。

- ✅ [P113](specs/phase-113-contract.md) 收口公开契约（见下表）。
- ✅ [P114](specs/phase-114-loop-entry.md) 轻量循环公开入口（见下表）。
- ✅ [P115](specs/phase-115-host-matrix.md) 真实宿主贯通（见下表）。RN 和小程序只跑到适配器和打包产物，真机未验（技术债 #55）。
- ✅ [P116](specs/phase-116-freeze.md) 冻结与交付：给下游的[迁移说明](archive/2026-12-15/migration.md)、发布物验证、候选提交（见下表）。

**候选提交是 [`8356e1a`](https://github.com/yophon/tau/commit/8356e1a)**（P116），[CI 运行 49458637577](https://github.com/yophon/tau/actions/runs/49458637577) 五项全绿（Windows Node 22、Ubuntu Node 22 和 24、smoke、dialects）。下游对着这个提交同步。

P116 之后同步 gopan（用户 2026-12-15：「gopan不着急」，等用户发话）。tau-freehand 自 2026-12-15 起停止维护（用户：它最重要的模型自主管理上下文已经做成扩展），不再作为下游核对。

## 文档与整理（P117–P120）

2026-12-15 用户：「我感觉我们的项目经历了这么多次迭代，现在确实有点太乱了；然后我们大概也很缺文档，可以彻底完善下各类文档，顺便出个网站，直接githubpage就行」「中英都要有」。起因是同一天做的易用性测试：两个不带项目上下文的子代理只凭 README 嵌入 tau、写扩展，各被迫读了 14 个和 10 个源码文件，并测出一批悄悄出错的地方。

- ✅ [P117](specs/phase-117-usability-fixes.md) 修掉测试暴露的接口问题（见下表）。
- ✅ [P118](specs/phase-118-tidy.md) 按“它是什么”整理（见下表）。
- ✅ [P119](specs/phase-119-docs.md) 按读者重写文档：`docs/zh` 与 `docs/en` 各 60 页，代码取自可运行的示例；27 个包各两份 README。每组页面都过了一轮对着源码的事实核查（指出 392 处，核实后全部成立，见 D116）。写文档时查出的代码问题登记为技术债 #61–#74。
- ✅ [P120](specs/phase-120-site.md) 网站（VitePress，GitHub Pages，用户已同意部署时直接开通）、API 参考、免密钥的在线实验台；用同样的两个任务复测易用性作为验收。
- ⬜ P121 写文档时查出的安全问题和后台结果送达（技术债 #61–#66）。安全类的债按规则绑定阶段，所以先占这个号；规格书还没写，范围和方案都要用户确认后再动工。

发 0.3.0 不在这四个阶段里，复测通过后由用户决定。

**待用户定的设计问题（P117 范围外）：换会话时的后台任务。** `session_start`、`session_shutdown` 只有 CLI 会发（宿主调 `registry.notifySessionStart/Shutdown`），文档没告诉嵌入方，而 8 个扩展包监听它们；旧会话的后台任务跑完时写入端已失效，结果丢失；扩展工厂闭包里的状态跨会话。2026-12-15 给了用户两个方案（Astra 的：加不抛错的 `writer.trySendMessage`、保证 `ctx.writer` 身份稳定、文档写清宿主义务；主代理的：在此之上由内核保证每个 Agent 第一次运行前 `session_start` 已发过），等用户选。

**调研后记入的候选功能**（2026-12-15 对照 MCP、ACP、A2A、Agent Skills 等的实现程度，排在文档和网站之后）：结构化输出（做成内核外的扩展）；把内核追踪转成 OpenTelemetry GenAI 语义约定的适配包；MCP 的异步任务扩展和用网址当客户端身份的注册方式；A2A、AG-UI 作为独立包。不做：已并入 A2A 的 Agent Communication Protocol、已弃用的 MCP 采样、自建插件市场、把支付或操作系统沙箱放进内核。

## 已完成阶段

每个阶段做了什么、测试与验收、和规格的偏差，都在规格书的「实施记录」里；早期阶段（P0–P21a）有的规格书没有这一节，它们的完成记录在旧版 roadmap 里。决策理由见 [decisions.md](decisions.md)，D1–D12 是立项时的决策。

| 阶段 | 内容 | 完成 | 决策 |
|---|---|---|---|
| P0 | 内核种子：Platform 缝隙、OpenAI 兼容流式客户端、SSE、消息模型、agent 循环、四件套工具、host-node、CLI（REPL、`-p`）、纯度门禁 | 2026-07-04 | |
| P1 | 扩展系统（pi 镜像的事件与注册、`.tau/extensions` 自动加载） | 2026-07-04 | D7 |
| [P2](specs/phase-2-kernel-hooks.md) | 内核循环钩子补全（pi 对齐）、steering 与 follow-up 队列、CLI 信任门 | 2026-07-04 | |
| [P3](specs/phase-3-sessions.md) | 会话持久化（pi v3 JSONL），消息形状照抄 pi | 2026-07-04 | D13 |
| [P4](specs/phase-4-compaction.md) | 上下文压缩 | 2026-07-04 | |
| [P5](specs/phase-5-branching.md) | 会话分支（`/tree`、`/fork`） | 2026-07-05 | |
| [P6](specs/phase-6-skills-prompts.md) | Resources 扩展包：skills 与 prompt templates | 2026-07-06 | D9 |
| [P7](specs/phase-7-extension-ecosystem.md) | 扩展生态标杆包：子 agent 与 MCP | 2026-07-06 | |
| [P8](specs/phase-8-tui-host.md) | TUI 宿主（第一版，基于 pi-tui） | 2026-07-14 | |
| [P9](specs/phase-9-browser-host.md) | 浏览器宿主（可移植性证明 #1） | 2026-07-06 | |
| [P10](specs/phase-10-platform-adapters.md) | 平台适配：裸引擎门禁、小程序与 RN（可移植性证明 #2/#3） | 2026-07-15 | D16 |
| [P11](specs/phase-11-foundation.md) | 基础夯实：CI 门禁、失败语义、重试、扩展 API 补齐 | 2026-07-15 | D14、D15 |
| [P12](specs/phase-12-release-engineering.md) | 发布工程：`@yophon/tau-*` 锁步发布 | 2026-07-16 | D17 |
| [P13](specs/phase-13-flutter-host.md) | Flutter 宿主：手机上的 agent 本体与 MCP 工具端 | 2026-07-17 | D18 |
| [P14](specs/phase-14-token-cost-honesty.md) | token 估算与成本诚实化 | 2026-07-17 | D19 |
| [P15](specs/phase-15-permissions.md) | 权限与审批系统 | 2026-07-19 | D20 |
| [P16](specs/phase-16-provider-transport.md) | 协议适配扩展层：ChatTransport 缝与 Anthropic 扩展 | 2026-07-20 | D21 |
| [P17](specs/phase-17-verification-matrix.md) | 验证矩阵收窄：方言冒烟、老 QuickJS 门禁 | 2026-07-21 | |
| [P18](specs/phase-18-parallel-tools.md) | 工具并行执行（pi ToolExecutionMode） | 2026-07-20 | D22 |
| [P19](specs/phase-19-remote-access.md) | 公网远程访问（cloudflared Quick Tunnel） | 2026-07-21 | |
| [P20](specs/phase-20-feishu-extension.md) | 飞书/Lark 渠道扩展（2026-10-14 收口：内核接受图片输入） | 2026-08-28 | |
| [P21](specs/phase-21-pi-realign.md) | pi 参照重锚到 v1.2.0，修复批 P21-HF | 2026-10-15 | D23–D26 |
| [P21a](specs/phase-21a-context-files.md) | 项目上下文文件（AGENTS.md） | 2026-10-16 | |
| [P22](specs/phase-22-event-log.md) | 事件日志内核：日志即唯一事实 | 2026-10-16 | D27 |
| [P23](specs/phase-23-loop-seams.md) | 循环显式化、接缝与 fail-closed | 2026-10-16 | D28 |
| [P24](specs/phase-24-ptc.md) | PTC 与 codemode（MCP 收敛为纯 ES 核心、tool_search） | 2026-10-16 | D29、D30 |
| [P25](specs/phase-25-tui.md) | TUI 重写（Ink） | 2026-10-17 | D31 |
| [P26](specs/phase-26-yoagent-capabilities.md) | 补齐 yo-agent 能力：编码工具、子代理重写、todo、记忆、accept-edits | 2026-10-17 | D32 |
| [P27](specs/phase-27-slash-commands.md) | 斜杠命令补全 | 2026-10-17 | |
| [P28](specs/phase-28-models-web.md) | 模型配置与联网工具 | 2026-10-17 | D33 |
| [P29](specs/phase-29-embedding.md) | 嵌入接口：JSON、RPC、ACP | 2026-10-17 | |
| [P30](specs/phase-30-gateway.md) | 常驻网关与聊天渠道（P62 归档） | 2026-10-18 | D34 |
| [P31](specs/phase-31-goals-schedules.md) | 目标与调度（网关） | 2026-10-19 | D35 |
| [P32](specs/phase-32-memory-credentials-audit.md) | 跨对话记忆、凭据与审计 | 2026-10-19 | D36 |
| [P33](specs/phase-33-fullscreen-tui.md) | 全屏 TUI | 2026-10-19 | D37 |
| [P34](specs/phase-34-fullscreen-interaction.md) | 全屏 TUI 的交互补全与会话标题 | 2026-10-19 | |
| [P35](specs/phase-35-ask-hooks.md) | 提问工具与用户钩子 | 2026-10-19 | D38 |
| [P36](specs/phase-36-background-images.md) | 后台命令与图片输入 | 2026-10-19 | D39 |
| [P37](specs/phase-37-permissions-handoff-worktree.md) | 权限规则、转交新会话、状态栏与 worktree | 2026-10-20 | D40 |
| [P38](specs/phase-38-tui-polish.md) | TUI 体验打磨 | 2026-10-20 | D41 |
| [P39](specs/phase-39-loose-limits-daily-features.md) | 放宽限制与日常功能（39a 余下三项暂缓，见 Backlog C） | 2026-10-20 | D42 |
| [P40](specs/phase-40-proxy-shell-settings.md) | 代理、Windows 命令环境与设置对齐 pi | 2026-10-20 | D43 |
| [P41](specs/phase-41-builtin-resources-flags.md) | 技能与提示模板内置、pi 的资源参数 | 2026-10-21 | D44 |
| [P42](specs/phase-42-long-session-performance.md) | 长会话性能 | 2026-10-21 | D45 |
| [P43](specs/phase-43-mcp-pi-parity.md) | MCP 与 pi 1.2 余项对齐 | 2026-10-21 | D46 |
| [P44](specs/phase-44-claude-code-mcp-loop.md) | MCP 交互、会话内定时与钩子补齐（照 Claude Code） | 2026-10-21 | D47 |
| [P45](specs/phase-45-lsp.md) | LSP 代码智能（照 Claude Code） | 2026-10-22 | D48 |
| [P46](specs/phase-46-tool-gaps.md) | 工具补齐（照 Claude Code） | 2026-10-22 | D49 |
| [P47](specs/phase-47-mcp-2026-07-28.md) | MCP 2026-07-28 新规范 | 2026-10-22 | D50 |
| [P48](specs/phase-48-pi-1-4.md) | 跟进 pi 1.3 / 1.4，补齐 OAuth | 2026-10-22 | D51 |
| [P49](specs/phase-49-claude-code-small-features.md) | 补 Claude Code 新出的几个小功能 | 2026-10-22 | D52 |
| [P50](specs/phase-50-consolidation.md) | 修整：文档写成现状，CLI `main.ts`、TUI 控制器、内核 `agent.ts` 按职责拆开，两个偶发测试 | 2026-10-23 | D53 |
| [P51](specs/phase-51-structure-followup.md) | P50 的结构收尾：TUI 各部分与命令表收窄接口，内核一份 `AgentInternals`，结构门禁 | 2026-10-23 | D54 |
| [P52](specs/phase-52-retrospective.md) | 项目现状复盘（[复盘文档](archive/2026-10-23/retrospective.md)），含对照 yo-agent 的 TUI | 2026-10-23 | |
| [P53](specs/phase-53-yo-agent-parity.md) | 复刻 yo-agent 能力：总计划 P53–P59 与第一批（`-r/--resume`、`/tasks` 看子 agent、`/cwd`、截断续写、摘要模型、`ci` 档） | 2026-10-23 | D55 |
| [P54](specs/phase-54-providers.md) | 协议补齐：OpenAI Responses 与 Gemini 两个纯 Platform 的 transport 包（未实测真端点）、模型降级（重试后换，触发条件可设）、prompt shim | 2026-10-23 | D56 |
| [P55](specs/phase-55-protections.md) | 运行保护：apply_patch（Codex 格式，缺省不开）、循环检测包（照 Gemini CLI，缺省关）、checkpoint 包与 TUI 的 `/rewind`（照 Claude Code，缺省开） | 2026-10-23 | D57 |
| [P56](specs/phase-56-session-hub.md) | 常驻 tau 第一步：客户端协议 tau/1（`@yophon/tau-protocol`，照 Codex app-server 的形状）与会话中枢（多客户端、按 seq 补齐、审批发给所有人先答为准、没人接着时等待），`tau serve --listen stdio` | 2026-10-23 | D58 |
| [P57](specs/phase-57-tui-over-protocol.md) | 常驻 tau 第二步：TUI 与 `--mode rpc` 成为会话中枢的客户端（进程内），协议补齐 TUI 所需——原样的内核消息、事件与状态，会话控制，一次一件事，扩展的界面以数据发出，换会话时交接工作区；两个 TUI 可接同一会话 | 2026-10-23 | D59 |
| [P58](specs/phase-58-resident-service.md) | 常驻 tau 第三步：常驻服务——`tau serve --listen unix://`（Windows 命名管道）与 `tau serve start\|stop\|restart\|status`（照 Codex 的 daemon），一个服务管所有目录、会话的模型各归各的；TUI 有服务就连、没有时缺省先起一个，改服务配置的参数与 `--no-daemon` 在本进程；两个终端接同一会话，关掉终端会话照跑，`/resume` 列出服务持有的会话 | 2026-10-24 | D60 |
| [P59](specs/phase-59-remote-phone.md) | 常驻 tau 第四步：手机——常驻服务的 WebSocket 与网页客户端（新包 `@yophon/tau-web`，Preact 构建时打包），`tau serve remote on`、`pair`（一次性码与二维码）、`devices`、`revoke`，设备令牌（只存摘要）、不自带 TLS（推荐 Tailscale）；手机上看会话、答审批与对话框、发话插话中止、附图、换模型与档位；网页与 TUI 断线自动重连补齐 | 2026-10-24 | D61 |
| [P60](specs/phase-60-editor-acp.md) | 常驻 tau 第五步：编辑器——`--mode acp` 改成协议上的适配层，连接策略同 TUI；`session/list`（终端的会话排前）、load、resume、close；别的客户端的话与设置推给编辑器；审批先答为准、别处答了以 `$/cancel_request` 撤回；会话配置项（档位、模型、推理强度）；对话框走 `elicitation/create`；工具直接读写磁盘（去掉经编辑器读写）；协议加客户端带来的 MCP server（只限本机） | 2026-10-24 | D62 |
| [P61](specs/phase-61-debt-cleanup.md) | 日常使用相关的三条技术债：常驻服务里图片支持按会话的模型（#35）；扩展的 Markdown 变换在流式时也生效、换宽度按新宽度取（#33）；管道一次灌给 `tau --repl` 的几行一句跑完再跑下一句、跑完退出（#30，原来一句都不跑） | 2026-10-24 | |
| [P62](specs/phase-62-groundwork.md) | 打底子：基线（`scripts/baseline.mjs`、`docs/zh/internals/baseline.md`）；网关、两个渠道、飞书扩展与三个示例应用归档；CI 加 Ubuntu Node 24 与 Windows 两路 gate；8 个快撞线的文件拆分；重复实现、死代码、空 catch、类型断言（协议边界收进 `wire.ts`）；补测试、偶发失败结论、#18 用 pi 自己的实现核对；常驻服务这条线自查（7 处修正，其中两处未配对就能让服务退出）；依赖升级（Ink 8 + React 19 与 wrap-ansi 10 的移植、Preact 11、Biome 2.5、esbuild；undici 8.12.2 作安全例外）；文档逐句对代码；账目（五份验收清单、真机清单、技术债表；查出子代理拿得到 `ask_user`） | 2026-10-26 | D63（D31、D54 补记） |
| [P63](specs/phase-63-memory-extension.md) | 长期记忆抽成纯 ES 扩展包 `@yophon/tau-ext-memory`：存储由宿主注入（异步的读、整份写、列目录），三个工具、`/remember`、`/memory`、提示词段落与冻结的快照都在包里，同一文件的读写串行；`fileSystemMemoryStore` 接内核的 FileSystem；终端行为一字不变，`session_search` 留在 CLI 成独立内置扩展；裸 QuickJS 冒烟加记忆段（第一个使用者是 gopan 的助手） | 2026-10-29 | D64 |
| [P64](specs/phase-64-security-cjk-search.md) | 两个依赖的安全升级与 tool_search 的中文检索：cross-spawn 7.1.2（ext-mcp、ext-lsp；Windows 经 cmd.exe 的命令与参数注入，按安全例外不等两周，取修掉 7.1.0 回归的 7.1.2），参数写进 `command` 的 MCP 配置在 Windows 上也不再碰巧能跑；ws 8.23.0（常驻服务远程入口的 Pong 堆积）；`tool_search` 与 codemode `searchTools()` 的分词认任意文字，汉字、假名、泰文等切成两字一组（不用 `Intl`），新老 QuickJS 冒烟都跑 | 2026-12-09 | |
| [P65](specs/phase-65-tool-search-ranking.md) | tool_search 的排序：工具名、描述、服务说明分字段打分，名字命中按 IDF 的 3 倍、服务说明 0.5 倍，只有描述做长度归一（服务的长说明不再拉低分数）；本地名整个在查询里时加分；查询正好是名字时排第一；先比覆盖的查询词数再比分数（中文查询按共享的二元组数受益）；平分显式按文档顺序。借鉴 pi 1.5.0（#11331），按 tau 的写法；新老 QuickJS 冒烟加排序检查 | 2026-12-09 | |
| [P66](specs/phase-66-permissions-package.md) | 权限搬出内核（精简内核的搬家第一步）：新包 `@yophon/tau-permissions`（纯 ES）装档位、档位×风险的表、权限规则、bash/PowerShell 分词、保护路径、危险命令、ci、子 agent 取更严，`createDefaultPolicy` 返回自己记着档位的 `PermissionPolicy`（`mode`/`setMode`/`forChild`/`deniesAsks`/`onDecision`）；内核只留 `ToolPolicy`（加 `deniesAsks`、`forChild`、`riskText`）与审批通道，不传策略全部放行，`Agent` 去掉档位，`AgentSpawnOptions.policy` 替代 `permissionMode`；`createCodingTools` 的 `mode` 换成 `readOnly`；CLI 每个 Agent 一个策略（`agent-permissions.ts`），审计改走 `onDecision`；ext-subagents 用 `childPolicy`。同阶段 D65：不再受 pi 限制、好的照样拿来，`pi-parity.md` 归档、`check-pi-parity.mjs` 删除。只引入 Agent 的打包 143.4 → 124.4 KB | 2026-12-09 | D65、D66 |
| [P67](specs/phase-67-compaction-extension.md) | 压缩做成注入的压缩器（精简内核的搬家第二步）：新包 `@yophon/tau-ext-compaction`（纯 ES）装 pi 的压缩与分支摘要（阈值、切点、摘要提示词、迭代更新、拆分轮次、读写过的文件、摘要模型），`createCompactor()` 交给新的 `AgentOptions.compactor`（子代理继承）；内核留时机（轮前、手动、溢出后重跑）、运行槽、事件（顺序不变）、摘要请求的通道 `Complete`、写入前查 `firstKeptEntryId` 与投影，token 估算拆进 `context-usage.ts`；不装压缩器就不压缩（溢出直接报错、`compact()` 报 `unsupported`、切分支不写摘要）；`AgentOptions` 去掉 `compaction`、`branchSummary`、`summaryModel`；嵌套调用的 `path` 不再按工具名留；CLI 每个 Agent 装一个压缩器。只引入 Agent 的打包 124.4 → 108.9 KB | 2026-12-09 | D67 |
| [P68](specs/phase-68-tools-package.md) | 编码工具搬出内核（精简内核的搬家第三步，搬家完成）：新包 `@yophon/tau-tools`（纯 ES）装 `coding-tools.ts`、`search-tools.ts`、`edit-diff.ts`、`apply-patch.ts`，名字不变，另导出单个工具的工厂（`createReadTool`、`createWriteTool`、`createEditTool`、`createApplyPatchTool`、`createBashTool`、`createPowerShellTool`、`createTaskStopTool`），与 `createCodingTools` 共用写入队列；`context-files.ts`、`prompt-shim.ts` 进 CLI；权限包、压缩包、ext-checkpoint、ext-lsp 改从工具包引；内核里不再有工具名、补丁格式和档位（16,776 → 12,038 行，公开导出 427 → 344，P66 前起算） | 2026-12-09 | D68 |
| [P69](specs/phase-69-sessions-package.md) | 会话的文件存储搬出内核（精简内核第二轮第一步）：新包 `@yophon/tau-sessions`（纯 ES）装 `SessionRepo`、`CreateSessionOptions`、`ForkOptions`、`getEntriesToFork`、`InMemorySessionRepo`、`JsonlSessionRepo`（JSONL 读写、列表、`importFile`）、`SessionHeader`、`sessionDirSlug`，名字与行为不变；`JsonlSessionStore` 包一层内核的 `InMemorySessionStore`；内核只留条目格式、`SessionStore`、`SessionMetadata`、内存存储、记录与恢复；会话格式不变（P68 写出的文件作测试夹具）；CLI 与 host-browser 改从新包引（12,038 → 11,547 行，公开导出 344 → 336） | 2026-12-09 | D69 |
| [P70](specs/phase-70-providers-package.md) | 模型协议搬出内核（精简内核第二轮第二步）：内核的 OpenAI 兼容客户端与三个 `ext-provider-*` 包合成 `@yophon/tau-providers`（纯 ES、`sideEffects: false`，只引一种协议时其余被剔除），协议工具箱（`resolveTranscript`、`withStallTimeout`、`transformMessages` 等）、备用模型链、提示词垫片一起搬进去，转换函数与工具箱都公开导出（三个请求体构造函数改名带协议）；内核只留模型通道的接口（`transport.ts`，`ChatTransport` 加 `provider`/`api` 标签）；`AgentOptions` 收 `model: ModelInfo` 与必传的 `transport`，标签取覆盖 → transport → "unknown"；`fallback` 成每次运行的路由工厂（`createFallback`）；工厂一律 `(config, platform)`；SSE 与重试分类留内核。内核 11,547 → 10,588 行、导出 336 → 314，只引入 `Agent` 108.8 → 93.8 KB | 2026-12-09 | D70 |
| [P71](specs/phase-71-extension-host-api.md) | 扩展系统按层拆分（精简内核第三轮第一步）：内核的扩展 API 只留运行机制（事件、工具、命令、动作、上下文），界面扩展点（快捷键、三种渲染器、Markdown 变换、挂件、页头页脚、诊断、flag、输入补全）与宿主事件（`user_bash`、`ui_prompt_*`、`project_trust`）连同存储、校验、冲突规则、派发原样搬进新包 `@yophon/tau-host-ext`；内核加宿主插口（`load(extensions, { host })`：宿主成员平铺并入每个扩展的 api、随 setup 失败回滚、随注册表失效，`decorateUi`）与通用的非内核事件（`ExtensionEventMap` 声明合并、`defineEvent`/`channel`、订阅没人定义的名字只记下）；`resources_discover` 由 ext-resources 定义与派发；CLI 经 `uiOf(registry)` 读，写扩展用 `CliExtension`。不删任何能力。内核 10,588 → 10,172 行，公开导出 314 → 292，只引入 `Agent` 93.8 → 91.0 KB | 2026-12-09 | D71 |
| [P72](specs/phase-72-subagent-aside.md) | 子代理与 `/btw` 的做法搬出内核（精简内核第三轮第二步）：内核留两个通用接口——`sideRequest`（以下一次请求的上下文为前缀发一次不进对话的请求，记用量）与 `spawnAgent`（按父的配置造子 Agent，策略只能更严、审批经父并标记、父扩展的工具钩子管子 Agent）；`/btw` 的做法在 CLI 的 `aside.ts`；子代理的做法（拼提示、生命周期事件、停止钩子循环、结果）在 ext-subagents 的 `run.ts`，`subagent_start`/`subagent_stop` 由它用 `api.defineEvent` 定义；`ctx.runSubagent` → `runSubagent(ctx, …)`、`agent.askAside` → CLI 的 `askAside(agent, …)`，不删能力 | 2026-12-09 | D72 |
| [P73](specs/phase-73-subagents-side-requests-out.md) | 子代理和对话外请求整个搬出内核（精简内核第四轮第一步）：删掉 `side-request.ts`、`spawn-agent.ts` 与 `Agent.sideRequest`/`spawnAgent`/`completeText`、`ctx.sideRequest`/`spawnAgent`；内核只给中性的读写——`nextRequest()`（下一次请求会怎么发）、`appendUsage()`（按计价写一条用量条目）、`modelInfo`/`transport` getter；ext-subagents 经宿主给的 `createAgent` 造子 Agent，原内核的推导原样进 `spawn.ts`（`childAgentOptions`、`createChildAgent`、`childAgents()`），CLI 在工作区建 Agent 时 attach 并给父子同一把预检锁；`/btw` 在 CLI 用 `nextRequest()` 自己发，会话标题与 `/handoff` 用 `completeOver(agent.transport)`；不删能力。只引入 `Agent` 88.7 → 71.4 KB（注册表类不再被内核当值用） | 2026-12-10 | D73 |
| [P74](specs/phase-74-compaction-fully-external.md) | 压缩完全外置（精简内核第四轮第二步）：内核删掉 `compactor.ts`、`compaction-run.ts`、`completion.ts`，`context-usage.ts` 只剩纯估算函数改名 `token-estimate.ts`；去掉 `AgentOptions.compactor`、`Agent.compact`/`getContextUsage`、`ctx.compact`/`getContextUsage`、三个压缩扩展事件与五种压缩 AgentEvent、轮前压缩与溢出恢复；内核加 `appendCompaction`（查分支、带检查点、计价）、`appendContextEdit`、`navigateTo({ summarizer })`、`nextRequest({ model })`，出错轮次的 `turn_end` 修好上下文后可要求重跑（不计预算、先于重试和备用链）。ext-compaction 的 `createCompaction()` 在 turn_start 读占用并压缩、在 turn_end 做溢出恢复、定义三个事件，`compact(agent)`/`request()`/`usage()`/`summarizer()` 给宿主；`completeText`/`completeOver` 进 providers；read 的余量由宿主给（`contextUsage`）；子 Agent 经 `childExtensions` 各带一个压缩。CLI 经 `compaction-host.ts` 接上，输出不变。只引入 `Agent` 71.4 → 63.2 KB | 2026-12-10 | D74 |
| [P75](specs/phase-75-permissions-out-of-kernel.md) | 权限和审批搬出内核（精简内核第四轮第三步）：内核删掉 `policy.ts`、`AgentOptions.policy`/`onApproval`、`Tool.risk` 与 `registerTool` 的第二个参数、`tool_call` 结果的 `permission`、整工具拒绝对激活工具的过滤；新增通用钩子 `before_tool_execution`（参数最终且合法之后、执行之前，可拦，在预检锁里）。`@yophon/tau-permissions` 的 `createToolPermissions({ policy, ask, marks })` 按原内核的顺序和文字判定、询问，`votePermission` 取代 `permission` 投票，整工具拒绝改在 `context_with_system` 上去掉声明；ext-subagents 的子 Agent 权限由宿主经 `childExtensions(request)` 给（`ChildAgentRequest.mode`）。内核 9,044 → 8,839 行（32 → 31 个文件），公开导出 275 → 270，只引入 `Agent` 61.5 KB | 2026-12-10 | D75 |
| [P76](specs/phase-76-retry-fallback-out.md) | 重试和备用模型搬出内核（精简内核第五轮第一步）：内核删掉 `retry.ts`、`turn-recovery.ts`、`json.ts`、`AgentOptions.retry`/`fallback`、`RunRoute`/`RunRouter`、`auto_retry_start/end` 两个内核事件；新增 `TurnEndEvent.failure`（抛出的错误原样）、中性钩子 `prepare_request`（换这一次请求的通道和模型），error/aborted 回复里的工具调用一律不执行。providers 放 pi 的分类表、`Retry-After` 读法、`classifyFailure`/`annotateFailure`/`httpFailure`（结论挂在抛出的错误上）和 `json.ts`；新包 `@yophon/tau-ext-retry` 的 `createRetry({ retry, fallback })` 在 `turn_end` 等待并要求重跑、经 `prepare_request` 换备用模型，`auto_retry_*` 原名移交；不装就不重试。CLI 在每个注册表（含 `/reload`）最后装它、子 Agent 各装一个只重试的，输出逐行不变。内核 8,839 → 8,348 行（31 → 28 个文件），公开导出 270 → 257，只引入 `Agent` 61.5 → 56.8 KB | 2026-12-11 | D76 |
| [P77a](specs/phase-77-host-layer-out.md) | provider 事件桥、计价、图片处理搬出内核（精简内核第五轮第二步）：内核删掉四个 provider 事件与接线、`TransportRequest` 的 `headers`/`onPayload`/`onResponse`/`onStreamEvent`、`ChatTransport` 的两个 supports 标志、`AgentOptions.pricing`/`imageProcessor`、`ModelPricing`/`computeUsageCost`、`tool-result-images.ts`；usage 照写，`tool_result` 事件带写进会话的结果。providers 新增 `provider-events.ts`（`createProviderEvents` 的 `{ extension, wrap }`、`unwrapProviderEvents`、`ProviderRequest`/`ProviderTransport`）和 `pricing.ts`（`withPricing`），tau-tools 新增 `createToolResultImages`；ext-compaction、ext-retry 的选项函数带上读它的 Agent 的上下文；CLI 给每个 Agent 的通道（含 `/model` 换的、摘要模型和备用模型的）包上 provider 事件、通道带计价，子 Agent 拆掉事件层。数字见下表 | 2026-12-11 | D77a |
| [P77b](specs/phase-77-host-layer-out.md) | 界面契约和项目信任搬出内核（精简内核第五轮第三步，方案 B）：内核删掉 `UiCapability`、`UiDialogOptions`、`ui-form.ts`（13 个导出）、`AgentOptions.ui`/`isProjectTrusted`、`Agent.setUi`、`ctx.ui`/`ctx.isProjectTrusted`、宿主插口的 `decorateUi`；新增中性的 `AgentOptions.hostContext`/`setHostContext()`（宿主给每个扩展上下文加成员，原样转交，重名报错）与过渡用的宿主动作 `commandOutput`（P78 拿掉）。`@yophon/tau-host-ext` 收下 `ui.ts`（契约与 `ctx.ui?`、`ctx.isProjectTrusted?` 的声明合并，另导出为 `@yophon/tau-host-ext/ui`）、`ui-form.ts` 和 `hostUiContext`（带 UiHost 时括上 `ui_prompt_*`）；ext-subagents 把父 Agent 的 `hostContext` 原样交给子 Agent；读 `ctx.ui` 的包只引 host-ext 的类型。CLI 在工作区建 Agent 时装上，用户看到的不变。数字见下表 | 2026-12-11 | D77b |
| [P78](specs/phase-78-commands-navigation-out.md) | 斜杠命令和 `/tree` 导航策略搬出内核（精简内核第五轮第四步）：内核删掉命令表（`registerCommand`、`getCommands`、`ExtensionRegistry.commands`、重名后缀）、发消息时识别并执行 `/命令`（`commandOf`、`runSentCommand`、`expandPromptTemplates`）、`command_prompt`、`runCommandPrompt`、P77b 的 `commandOutput`，以及 `navigateTo`/`editorText`、导航策略、`collectEntriesForBranchSummary`、`BranchSummarizer`、两个树事件；新增 `Agent.moveLeaf`（操作锁里移动叶子，可带 `branch_summary` 和标签）、句柄的 `hostAction`/`reportError`、宿主动作 `extensionContext`。命令进 host-ext（`commands.ts`，另导出 `/commands`；四份分发合成 `UiHost.runCommand`，扩展发命令用 `runCommandText`，6 个纯 ES 扩展包改 `registerCommand?.(…)`），`/tree` 进 tau-sessions（`createTreeNavigation`，`target` 选项）。CLI 用户看到的不变。数字见下表 | 2026-12-11 | D78 |
| [P78a](specs/phase-78a-turn-outcomes.md) | 一轮怎么结束（内核正确性）：transport 抛错、`response_end` 交回 error/aborted、流没有最终消息三种失败走同一条路——`turn_end`/`agent_before_settle` 的 outcome 一致（CLI 的 StopFailure 不再漏）、`finishTurn` 的 end 不改结局、重跑不计轮数；aborted 算取消且 `agent_settled.aborted` 为真（信号没触发也一样）；中止时已取出的 steering/follow-up 回到各自队列（`turn_start` 里中止不再写进会话、`max_turns` 不再丢、"请继续"不进用户队列）；`turn-stream.ts` 拿到 `response_end` 就 `return()` 关流、不再多取一项、清理报错不覆盖结果，宿主提前停止和处理器抛错时也关流。新增 `turn-outcomes.test.ts` 14 个 | 2026-12-12 | D78a |
| [P78b](specs/phase-78b-debts.md) | 还技术债 #43、#41、#45、#40：host-ext 的 `bracketDialogs`（`ui.ts`）让有 `ui_prompt_*` 订阅时的 `ctx.ui` 保留宿主 ui 的全部成员（`form` 记作 input 并括上，`addAutocompleteProvider`、`expectSignIn` 等原样，以原 ui 为 `this`，缺的仍缺）；ext-lsp 的 `syncAfterEdit` 在读文件期间服务器退出时不再抛错（`LspClient.running`），崩溃照旧由退出事件记下；TUI 测试 harness 的等待统一取 `TUI_WAIT_MS`（30 秒，会话每发一个模型请求就重新计时，至多三倍），挂载等待超时即报错；`smoke:quickjs:mcp` 等 MCP 子进程、模型服务器和 esbuild 关完后自然退出，不再 `process.exit(0)`（Windows 上还没实跑确认） | 2026-12-12 | — |
| [P79](specs/phase-79-kernel-reduction.md) | 会话切换前的两个事件、思考档位事件、MCP 输出截断搬出内核（精简内核第六轮）：`session_before_fork`/`session_before_switch` 归 tau-sessions 的导航（`TreeNavigation.runSessionBeforeFork`/`runSessionBeforeSwitch`、`treeNavigationOf(registry)`），`thinking_level_select` 归 host-ext 的 `UiHost`，`truncateMiddle`/`limitToolText` 归 ext-mcp-http。内核事件 27 → 24，公开导出 224 → 216；CLI 用户看到的不变 | 2026-12-12 | D79 |
| [P80](specs/phase-80-assembly.md) | 装配包（roadmap 待办"装配包"）：新的纯 ES 包 `@yophon/tau-assembly`，`createAssembly()` 把一个注册表的标准组合和接线规则写在一处——`first()`（压缩、provider 事件、`/tree`）、`last(tail)`（审批步骤、图片、宿主的事件流、重试最后）、`transport()`（`wrap(withPricing(base))`，摘要和备用模型的通道包那个 Agent 的事件）、`createAgent()`（每个 Agent 一把预检锁、建好后接子代理：子 Agent 拆事件层留计价，各带压缩、按模式收窄的审批、图片、只重试的重试）、`codingTools()`（read 的余量）；每样都能关（精简用法）。CLI 的 `workspace.ts`、`extension-loading.ts` 改用它，选项和行为不变；锁文件、shrinkwrap、发布列表、纯度门禁加上新包 | 2026-12-12 | D80 |
| [P81](specs/phase-81-continuation-queues.md) | 队列触发的续跑在第一轮携带输入，未交付消息按原顺序归还 | 2026-12-12 | D81 |
| [P82](specs/phase-82-session-consistency.md) | 同一记录器按序写入，分支移动和压缩后按日志恢复，刷新失败时避免重复交付 | 2026-12-12 | D82 |
| [P83](specs/phase-83-run-lifecycle.md) | 迭代提前结束时写完工具结果，宿主可独立退订、取消和等待 | 2026-12-12 | D83 |
| [P84](specs/phase-84-tool-scheduling.md) | 可配置同批并发、资源互斥、协作超时和进度上限 | 2026-12-12 | D84 |
| [P85](specs/phase-85-interrupted-sessions.md) | 恢复中断的工具批次，校验 JSONL 会话路径 | 2026-12-12 | D85 |
| [P85a](specs/phase-85a-reliability.md) | 异步订阅者失败只移除自己，`done` 等它们落定（运行失败时也等）。设了进度上限时进度钩子有界，不配合的超时工具占着名额直到退出 | 2026-12-12 | D85a |
| [P86](specs/phase-86-tracing.md) | 可选的进程内追踪，提问到处理器调用各成一个 span 交给宿主 sink，不带内容 | 2026-12-12 | D86 |
| [P87](specs/phase-87-context-tools.md) | ext-compaction 的可选上下文工具，模型可查看、剪掉、压缩和取回当前分支的工具输出 | 2026-12-12 | D87 |
| [P88](specs/phase-88-kernel-structure.md) | `agent.ts` 拆出运行生命周期、回合循环和会话协调，`tool-batch.ts` 拆出调度原语，公开 API 不变 | 2026-12-12 | D88 |
| [P89](specs/phase-89-editable-context.md) | ext-compaction 的可选可编辑工作上下文，模型用文件工具删改重排请求发送的历史，日志不变，被拒时回退上次接受的副本 | 2026-12-14 | D89 |
| [P90](specs/phase-90-branch-context.md) | 工作副本按会话树增量保存，切回分支时从最近的有效祖先恢复，宿主删改过的旧记录作废 | 2026-12-14 | D90 |
| [P91](specs/phase-91-long-turn.md) | 单次长任务内可摘要已完成的旧工具循环，最新用户消息原样保留；超大工具输出给预览，用 `read_tool_result` 分页取回 | 2026-12-14 | D91 |
| [P92](specs/phase-92-kernel-outcomes.md) | 工具通知失败只报告不改结果，`tool_result` 改写失败给安全占位；扩展的 `setSessionName` 返回 Promise，与宿主共用写入、刷新、通知流程 | 2026-12-14 | D92 |
| [P93](specs/phase-93-extension-lifetime.md) | 并发 `add()` 按调用顺序加载，每个 setup 的注册与事件总线订阅各自回滚，失败或失效后已交出的 api、总线和通道一律拒绝 | 2026-12-14 | D93 |
| [P94](specs/phase-94-loop-contract.md) | Agent 构造时选择内部循环驱动，输入与提交由同一主体管理。单次问答夹具可独立打包，在两代 QuickJS 上运行 | 2026-12-14 | D94 |
| [P95](specs/phase-95-extension-scopes.md) | 扩展作用域 | 2026-12-14 | D95 |
| [P96](specs/phase-96-composition.md) | 静态装配 | 2026-12-14 | D96 |
| [P97](specs/phase-97-agent-binding.md) | Agent 绑定与实现选择 | 2026-12-14 | D97 |
| [P98](specs/phase-98-tool-policy.md) | 工具预检与授权 | 2026-12-14 | D98 |
| [P99](specs/phase-99-idle-reload.md) | 空闲重载 | 2026-12-14 | D99 |
| [P100](specs/phase-100-kernel-surface.md) | 内核公开入口 | 2026-12-14 | D100 |
| [P101](specs/phase-101-scoped-services.md) | 工作区隔离、调度交接与类型化服务 | 2026-12-14 | D101 |
| [P102–P106](specs/phase-102-106-kernel-review.md) | 第二轮架构复审、候选原型与设计提案 | 2026-12-14 | 已评审 |
| [P107](specs/phase-107-109-ownership.md) | 显式交接、会话写入与任务关闭 | 2026-12-14 | D107 |
| [P108](specs/phase-107-109-ownership.md) | 驱动能力与服务依赖校验 | 2026-12-14 | D108 |
| [P109](specs/phase-107-109-ownership.md) | 请求副本与冻结历史 | 2026-12-14 | D109 |
| [P110](specs/phase-110-embedding.md) | 精简无工具组合、简化宿主装配、对照 pi 体积 | 2026-12-14 | D110 |
| [P111](specs/phase-111-loop-lab.md) | 低层循环的体积与宿主验证，保持实验状态 | 2026-12-14 | D111 |
| [P112](specs/phase-112-loop-recovery.md) | 轻量循环逐条落盘、跨进程续接与工具结果核对实验 | 2026-12-14 | D112 |
| [P113](specs/phase-113-contract.md) | 会话日志契约 `AgentLog` 收窄为 3 个必需成员加 11 个可选成员，可选成员缺席时明确报不支持；装配包改用内核的 `LoopCapabilities`。默认 Agent 体积比基线多 617 字节，已接受 | 2026-12-15 | D113 |
| [P114](specs/phase-114-loop-entry.md) | 轻量循环转正为 `@yophon/tau-kernel/loop` 和 `/loop/tools`，`append` 带 `final`，结束状态随消息一次落盘 | 2026-12-15 | D114 |
| [P115](specs/phase-115-host-matrix.md) | 四个场景（流式问答、工具调用、取消、续接）各用轻量循环和默认 Agent 跑，Node、两代 QuickJS、headless Chromium、小程序打包产物、RN 适配器的摘要逐项相等；Hub 补 `/fork` 后继续问答 | 2026-12-15 | — |
| [P118](specs/phase-118-tidy.md) | 不改行为的整理：143 个按阶段号命名的测试文件和 2 个夹具目录改成按主题命名；6 份过程稿归档到 `docs/archive/2026-12-15/`；`npm test` 和 `check:types` 从工作区发现包；文档链接检查（`check:docs`）进门禁 | 2026-12-15 | — |
| [P117](specs/phase-117-usability-fixes.md) | 易用性测试暴露的接口问题：通知类处理器的异常一律隔离；`load` 可选失败即抛；`@yophon/tau-kernel/testing` 的 `scriptedTransport`；审批回调收到取消信号，CLI 的审批提示随之收回；`createAssembly()` 默认带审批；`tau-ext-mcp` 默认先探测新版协议；`stale_extension` 分四种文案；快速开始从 `agent_end` 读最终结果 | 2026-12-15 | D115 |
| [P116](specs/phase-116-freeze.md) | 给嵌入方的迁移说明（含 gopan 对照清单），发布物从 tarball 验证三个入口和四种替换，本轮结束；不发版、不打 tag | 2026-12-15 | — |

真机验收：只能在真终端、手机、编辑器里看的场景都在 [device-acceptance.md](zh/internals/device-acceptance.md)（P34–P60，P62 合成），用户找时间走一遍。

## 精简内核：搬家（P66–P68）✅

2026-12-09 用户：「我现在打算把压缩也拆出去，实际上我感觉压缩就是一种修改上下文的工具」「两种都要，先按扩展的方式拆出去」，顺序「可以，按你建议来，直接开干」。原则：内核只留机制（数据格式、管线、钩子、通道），策略与具体实现做成包。顺序是先搬要懂工具的（权限、压缩），最后搬工具，内核就不再需要认工具名和补丁格式。

- ✅ P66 权限 → `@yophon/tau-permissions`（见上表）。
- ✅ P67 压缩做成注入的压缩器 `@yophon/tau-ext-compaction`（见上表；用户说的"按扩展的方式"做成和 transport、policy 同一种注入缝，D67）。之后再做"模型能调用的改上下文工具"，建在同一套条目与写入路径上（P87 已做，见上表与 D87）。
- ✅ P68 编码工具 → `@yophon/tau-tools`，导出单个工具的工厂（见上表）；context-files、prompt-shim 进 CLI；权限包与压缩包改从工具包引 `patchTargets`。
- 以后：fallback、aside 开接口后搬出（拆 `Agent` 时）。

搬家前后（P66 前是 `d3618f8`，各列按同一方法在对应提交上重量，和 P66、P67 规格书里的行数可能差 1；体积用 esbuild `platform: "neutral"`、minify、`target: es2022` 量，未 gzip）：

| | P66 前 | P66 后 | P67 后 | P68 后 |
|---|---|---|---|---|
| `packages/kernel/src` 行数（各文件行数之和） | 16,776 | 15,139 | 14,338 | 12,038 |
| 内核公开导出 | 427 | 402 | 380 | 344 |
| 只引入 `Agent` | 143.4 KB | 124.4 KB | 108.9 KB | 108.8 KB |
| gopan 现在的引法（`Agent` + `createCodingTools` 等；P67 起压缩器另装，斜杠后是加上压缩器的数） | 174.2 KB | 155.3 KB | 143.4 / 156.1 KB | 143.4 / 156.2 KB |
| gopan 同步后的引法（`Agent` + read/write/edit 三个工厂 + 压缩器） | — | — | — | 136.9 KB |

内核里已没有工具名、补丁格式和档位（`grep` 守住，见 P68 规格书验收）。gopan 的运行时从 174.2 KB（P63 的内核，压缩在内）到同步后的 136.9 KB（同样有压缩），少 37.3 KB。

## 精简内核：第二轮（P69–P70）✅

2026-12-09 用户：「打算先搞一下模型协议和会话的存储」，看过方案后「不着急同步；其他按你建议来，开搞吧」。顺序先会话（小、不影响 gopan），后模型协议（接口改动大）；gopan 等协议这步做完再一次同步，用户说不着急。

- ✅ P69 会话的文件存储 → `@yophon/tau-sessions`（见上表）。内核里不再有"会话文件"：`SessionRepo` 与两个实现、JSONL、`sessionDirSlug` 都在新包，内核只留条目格式、`SessionStore`、内存存储、记录与恢复。
- ✅ P70 模型协议 → `@yophon/tau-providers`（见上表）。内核不认任何协议：OpenAI 兼容客户端、另三种协议、协议工具箱、备用模型链、提示词垫片都在新包；`AgentOptions` 只收模型信息加必传的 `transport`，备用模型链是每次运行的路由工厂，SSE 与重试、错误分类留内核。起草稿要藏起来的转换函数和工具箱，按用户「不能拿『现在没人用』当理由」的原则改成公开导出。

| | P68 后 | P69 后 | P70 后 |
|---|---|---|---|
| `packages/kernel/src` 行数（各文件行数之和） | 12,038 | 11,547 | 10,588 |
| 内核公开导出 | 344 | 336 | 314 |
| 只引入 `Agent` | 108.8 KB | 108.8 KB（`Agent` 本来就不引 JSONL） | 93.8 KB（不再带上 OpenAI 兼容客户端、跨模型回放与备用链） |
| `Agent` + 一种协议（Anthropic） | 119.8 KB | 119.8 KB | 108.7 KB（经 providers 的 index） |
| `Agent` + 四种协议 | 136.6 KB | 136.4 KB | 135.4 KB |

gopan 四种协议都用，P70 对它几乎没有体积变化；同步到 P70 时建 Agent 的写法要改成 `{ model, transport }`（见 P70 规格书）。

## 精简内核：第三轮（P71–P72）

2026-12-09 用户：「正好也考虑下扩展系统吧」，否掉按"现在没人用"删接口的提议后（「可以个屁啊！现在根本没人用我的项目，给的东西当然没人用了」），同意按"属于哪一层"拆、不删任何能力（「同意」「同意，新包就叫 tau-host-ext，gopan不去管他」）；随后同意把子代理与 `/btw` 也拆出（「同意」）。

- ✅ P71 扩展系统按层拆分 → `@yophon/tau-host-ext`（见上表）。
- ✅ P72 子代理与 `/btw` → 内核的 `sideRequest`、`spawnAgent`，CLI 的 `aside.ts`，ext-subagents 的 `run.ts`（见上表）。

| | P70 后 | P71 后 | P72 后 |
|---|---|---|---|
| `packages/kernel/src` 行数（各文件行数之和） | 10,588 | 10,172 | 10,004 |
| 内核公开导出 | 314 | 292 | 288 |
| 只引入 `Agent` | 93.8 KB | 91.0 KB | 88.7 KB |
| `Agent` + 宿主扩展点包 | — | 94.4 KB | — |

gopan 不用界面扩展点，同步时不用为 P71 加包（ext-mcp-http 只对 host-ext 有类型依赖；gopan 的类型检查若要解析它，别名加一条）。gopan、tau-freehand 不用子代理和 `/btw`，P72 不影响它们。

## 精简内核：第四轮（P73–P75）

2026-12-10 用户：「我去你别扯没用的，我明确说了内核不牵扯什么安全机制，完全由外部负责；子代理也是；压缩当然也是，外部包实时读上下文占用状态之类的，压缩由外部控制」「也搬，内核要保持纯净，就不该有什么安全、压缩、子代理的概念」；三份规格书「同意」（设计选择按推荐）。

- ✅ P73 子代理和对话外请求 → 内核的 `nextRequest`、`appendUsage`、`modelInfo`/`transport`，ext-subagents 的 `spawn.ts` 与 `createAgent`（见上表）。
- ✅ P74 压缩完全外置 → 内核的 `appendCompaction`、`appendContextEdit`、`navigateTo({ summarizer })` 与出错轮次的 `turn_end` 重跑，ext-compaction 的 `createCompaction()`，providers 的 `completeText`（见上表）。
- ✅ P75 权限和审批搬出内核 → 内核的通用钩子 `before_tool_execution`，权限包的 `createToolPermissions`/`votePermission`，ext-subagents 的 `childExtensions(request)`（见上表）。项目信任（`AgentOptions.isProjectTrusted`、`ctx.isProjectTrusted`，只透传给扩展）没搬：宿主插口只能在 setup 时给扩展的 api 加成员，给 `ctx` 加运行时成员要新机制，改到 P77b 做（P77b 新增的 `hostContext` 正是这个机制；P75 规格书"项目信任"一节）。

| | P72 后 | P73 后 | P74 后 | P75 后 |
|---|---|---|---|---|
| `packages/kernel/src` 行数（各文件行数之和） | 10,004 | 9,712 | 9,044 | 8,839 |
| 内核公开导出 | 288 | 287 | 275 | 270 |
| 只引入 `Agent` | 88.7 KB | 71.4 KB | 63.2 KB | 61.5 KB |

P73 后只引入 `Agent` 的打包里不再有扩展注册表：`ExtensionRegistry` 原来只被 `spawn-agent.ts` 当值用（造子 Agent 的守卫注册表），装扩展的宿主自己引它。gopan、tau-freehand 不用子代理和 `/btw`，P73 只在调了 `agent.completeText` 时要改一行。

## 精简内核：第五轮（P76–P78）✅

2026-12-10 用户列完内核里剩下的 9 个"概念"后：「3、4、5、6我觉得可以处理」；2026-12-11 听完第 7、8 项：「可以，按你的推荐来，选B，可以」；看了转来的 Codex 会话意见后：「做1、2吧，3以后再说，按你建议来」。顺序 P76 → P77a → P77b → P78，三个阶段都改 `agent.ts`，一个做完再做下一个。

- ✅ [P76](specs/phase-76-retry-fallback-out.md) 重试和备用模型搬出内核 → providers 的分类、新包 `@yophon/tau-ext-retry`，内核的 `prepare_request` 与 `TurnEndEvent.failure`（见上表）。
- ✅ [P77a](specs/phase-77-host-layer-out.md) provider 事件的桥、计价、图片处理搬出内核 → providers 的 `createProviderEvents`（事件原名）与 `withPricing`，tau-tools 的 `createToolResultImages`（见上表）。
- ✅ [P77b](specs/phase-77-host-layer-out.md) 界面契约和项目信任搬出内核（方案 B）→ host-ext 的 `UiCapability`、表单与 `hostUiContext`，内核的中性 `hostContext` 与过渡用的 `commandOutput`（见上表）。
- ✅ [P78](specs/phase-78-commands-navigation-out.md) 斜杠命令与 `/tree` 导航策略搬出内核 → host-ext 的命令表、`UiHost.runCommand` 与 `runCommandText`，tau-sessions 的 `createTreeNavigation`，内核的 `moveLeaf`；`commandOutput` 拿掉（见上表）。

| | P75 后 | P76 后 | P77a 后 | P77b 后 | P78 后 |
|---|---|---|---|---|---|
| `packages/kernel/src` 行数（各文件行数之和） | 8,839 | 8,348 | 8,052 | 7,763 | 7,369 |
| 内核文件数 | 31 | 28 | 27 | 26 | 26 |
| 内核公开导出 | 270 | 257 | 249 | 234 | 224 |
| 只引入 `Agent` | 61.5 KB | 56.8 KB | 54.1 KB | 54.3 KB | 51.7 KB |

P76 之后直接 `new Agent()` 的嵌入方（gopan、tau-freehand、测试夹具）不再自动重试，要的话装 `createRetry().extension`（放最后）；tau-freehand 的 `run.ts` 按 AgentEvent 打印 `auto_retry_start`，要改成接 `onEvent`。

P77a 之后直接 `new Agent()` 的嵌入方要 provider 事件就装 `createProviderEvents()` 并包通道，要算钱就包 `withPricing`，要缩图就注册 `createToolResultImages`；不装就没有，和以前不传 `pricing`/`imageProcessor` 一样。tau-freehand 不用这三样，P77a 不影响它。

P77b 之后直接 `new Agent()` 的嵌入方要给扩展对话框就传 `hostContext: hostUiContext(ui, uiHostOf(registry))`（原来是 `ui`），要给项目信任就在 `hostContext` 里加 `isProjectTrusted`，要显示扩展发出的命令的文字就挂宿主动作 `commandOutput`（P78 起没有这个动作，文字由 host-ext 的 `runCommandText` 交给 `ctx.ui.notify`）；不装就没有，和以前不传 `ui`/`isProjectTrusted` 一样。gopan、tau-freehand 都不传这些，P77b 不影响它们。

P78 之后直接 `new Agent()` 的嵌入方要 `/tree` 就用 tau-sessions 的 `createTreeNavigation().navigate(agent, …)`（原 `agent.navigateTo`，要树事件就把它的 `extension` 放进注册表），只移动叶子就调 `agent.moveLeaf`；要扩展命令就给注册表 host-ext 的插口（`createUiHost().points`），由 `UiHost.runCommand` 分发。gopan、tau-freehand 都不分发命令、不导航，不受影响（它们装的 ext-memory、ext-mcp-http 在没有 host-ext 插口的注册表里不再登记命令，原来登记了也没人分发）。

**精简内核的未排期待办**（认可了、没排进阶段）：
- ~~**装配包**~~：P80 做完（`@yophon/tau-assembly`，CLI 已改用）；gopan 改用留给 gopan 那边（另一个仓库，P80 不碰）。
- **`sse.ts` 和 token 估算的去向**：内核自己都不用（`sse.ts` 给 providers 和 ext-mcp-http，`token-estimate.ts` 给 5 个包），留在内核当公共工具箱还是新开一个小工具包；用户 2026-12-11：「3以后再说」。
- ~~**`session_before_switch`、`session_before_fork` 搬去 tau-sessions**~~：P79 做完（连同 `thinking_level_select` 归 host-ext、MCP 输出截断归 ext-mcp-http）。

P79 之后直接 `new Agent()` 的嵌入方要在换会话、分叉前问扩展，就把 `createTreeNavigation().extension` 放进注册表（装配包缺省就有），调 `navigation.runSessionBeforeSwitch/Fork`（只拿着注册表时用 `treeNavigationOf(registry)`）；要 `thinking_level_select` 就给 host-ext 插口，调 `uiHostOf(registry).runThinkingLevelSelectBefore/notifyThinkingLevelSelected`；6 个类型改从 tau-sessions、host-ext 引；`limitToolText`/`truncateMiddle` 改从 ext-mcp-http 引。订阅写法不变；没有定义者的注册表里没人派发（原来也要宿主调派发方法才有）。gopan、tau-freehand 文档里写到的用法不碰这些。P80 之后嵌入方可以直接用 `@yophon/tau-assembly` 的 `createAssembly()` 接上标准组合，不必照这几段自己接。

## 轮次结局、还债、第六轮精简、装配包（P78a–P80）

本轮覆盖 P78a、P78b、P79 和 P80。自动续写和排队顺序保持原有行为。

- ✅ [P78a](specs/phase-78a-turn-outcomes.md) 一轮的失败只有一条路，`response_end` 的消息即最终结果（见上表）。
- ✅ [P78b](specs/phase-78b-debts.md) 技术债 #40 #41 #43 #45（见上表）。
- ✅ [P79](specs/phase-79-kernel-reduction.md) 两个会话事件归 tau-sessions、`thinking_level_select` 归 host-ext、MCP 截断归 ext-mcp-http（见上表）。
- ✅ [P80](specs/phase-80-assembly.md) `@yophon/tau-assembly`，CLI 改用（见上表）。

| | P78 后 | P78a + P79 后 |
|---|---|---|
| `packages/kernel/src` 行数（各文件行数之和） | 7,369 | 7,266（P78a +48，P79 −151） |
| 内核文件数 | 26 | 26 |
| 内核公开导出 | 224 | 216 |
| 内核事件 | 27 | 24 |

只引入 `Agent`，使用 esbuild 的 ESM、neutral、minify 配置，体积从 52,956 字节增至 53,182 字节。

## 常驻 tau：一个会话，多个客户端（P56–P60）✅

总计划见 [resident-tau-plan.md](specs/resident-tau-plan.md)（2026-10-23 确认；用户：「我想要那个『一个常驻 tau，TUI、编辑器、手机同时接上同一个会话』」「都按你的建议来，去做吧」）：P56 协议与会话中枢（✅）→ P57 TUI 改走协议（✅）→ P58 常驻服务与本机 socket（✅）→ P59 远程与手机（✅）→ P60 编辑器（ACP 接常驻会话，✅）。这条线完成（2026-10-24）：终端、编辑器、手机接同一个常驻会话；各阶段的真机验收见上面的已完成阶段表下方。

复刻 yo-agent 的其余阶段（原 P56 MCP server 与 sampling、P57 的 SQLite 会话库、P58 的 `createWebAgent`/`defineHttpTool`/IndexedDB/挂件、P59 不可信插件宿主）搁置，见 Backlog G；原 P57 的远程配对与 P58 的网页控制台并进 P59。把 yo-agent 换成 tau 的 CLI 的迁移草案 [draft-yo-agent-migration.md](specs/draft-yo-agent-migration.md) 照旧搁置。

## 产品层后续 ⬜ 待定

主动模式、bash 沙箱、运行预算见 Backlog D。

## 未排期（Backlog）

> 本表为未排期候选；立项时按 development.md 流程先写规格书经用户确认。P21 审计判为「以后」的 32 条也属此列，详见其附录 A。
>
> 原 A 组两项已消化（2026-07-17）：ext-mcp-http 发版随 v0.1.1 完成（2026-07-16，npm 实测 0.1.1 可装）；Android UI 补验并入 P17。

### B. 可选增强（原四项 2026-07-20/21 全部消化，无活跃候选）

- ~~Flutter 会话持久化~~ **降级为随缘项（2026-07-21 用户定位澄清）**：Flutter app 是可移植性示例工程，不是产品线——重开即清作为 demo 约束可接受，不构成欠账；若将来把手机端转正再议。
- ~~TUI Themes~~（2026-07-20 用户否决出局）
- ~~`@tau/pi-compat` 垫片~~（2026-07-21 用户否决出局；D9 的"文件格式兼容 + 概念镜像"两层维持现状）
- ~~公网/中转/内网穿透~~ → **P19 立项并完成实现（2026-07-21）**。

### C. 已裁决推迟

- 0.4.0 发版（P22–P33）：2026-10-19 用户裁决推迟，现在没有外部用户；技术债 #13 的首发随之推迟
- 网关（P30、P31）：2026-10-19 用户裁决先放着，以后重新考虑（包括主人、名单、访客这套多人设计）；P62 归档（用户：「三那个都archive」），连同两个渠道、飞书扩展（P20）和小程序、React Native、Flutter 三个示例应用（P10、P13、P19），见 [archive/README.md](../archive/README.md)。Flutter 示例的后续（iOS 模拟器手工 e2e、语音、iOS 后台执行、Flutter CI）随之不再排期
- P39a 余下三项：命令拿完整环境变量、删掉 secret-guard、信任照 pi 每个目录记一次（D42 已定，做法见 P39 规格书 39a）。2026-10-20 改代码时被 Claude Code 自动模式判为「削弱安全」拦下；用户：「被拦下的先记着，后续再说」。重做前需要用户本人放行


### D. 产品层候选（2026-10-19 用户：「先不着急，记下来」）

- **bash 沙箱**：让 bash 在受限环境里跑（只能写工作目录、网络受控），沙箱内的调用可以不要审批。P31 验收时，周期任务用 bash 每次都要主人批一次，这是真实痛点。Linux 有 bubblewrap、macOS 有 Seatbelt，Windows 没有好用的方案。等 tau 常驻在哪台机器上定了再议。
- **主动模式**：没人布置任务、模型自己定期醒来看看有没有该说的（P31 移出，D35）。业界做法是只读工具、限频、限预算，结果只进收件箱不外发。等定时任务用一段时间、看清实际用法后再定边界。
- **运行预算**：每天的 token 上限、每个定时任务每天最多跑几次，超了暂停定时任务并通知。运行记录部分并入 P32 的审计考虑。

### E. 扩展与 TUI 候选（2026-10-19 整理，用户：「其他的想法可以先记着，后续考虑」）

对照 tau 现有内置扩展、pi 1.2 的示例扩展（`packages/coding-agent/examples/extensions/`）与 Claude Code、Codex 的功能整理。2026-10-19 用户裁决：提问工具与用户钩子进 P35；转交新会话、受保护路径（并入权限规则）、连按 Esc、自定义状态栏、worktree 进 P37；预设、提示里内联命令不做（用户：没什么应用场景）。

- **worktree 的隔离检查**（照 Claude Code）：worktree 会话里拦下改主检出的文件、在主检出里跑命令、用 `git -C`/`GIT_DIR` 把 git 引到主检出、看不出 git 去向的命令。`--worktree`（P37）与 P46 的 `enter_worktree` 都没做；2026-10-22 P46 规格确认时定为备选。
- **语言服务器冷启动等待**：服务器刚启动、还在建项目时查询结果不全（P45 验收发现，Claude Code #76870 同样）。可在启动后第一次查询前等服务器报告载入完成，超出 Claude Code 的做法；2026-10-22 定为备选。
- **auto 权限模式**（照 Claude Code；v2.1.283 起是交互会话默认的起始模式）：规则和只读之外的调用交给一个分类模型判断，拦下时把原因告诉模型让它换做法，连续拦 3 次或累计 20 次退回逐条询问；分类模型只看用户消息和工具调用，不看工具结果。2026-10-22 用户：作为备选，现在还没有分类模型，背后的原理也不太清楚。
- **Claude Code 的四样多 agent 与规划功能**（2026-10-22 用户：「都属于阶段性产物，记成备选吧先」）：
  - Task 四件套（TaskCreate / TaskGet / TaskList / TaskUpdate）：按编号逐项增改的待办，带依赖、存盘、压缩后还在、可跨会话共用；Claude Code v2.1.268 起只在较老的模型上默认提供（新模型不写清单也能跟住多步任务）。tau 现有 `todo_write` 相当于旧的 TodoWrite。
  - 计划模式：只研究不动手，ExitPlanMode 交计划、批准后切权限模式开始改。P35 时用户裁决不做（一份 md 文档就能代替），保持。
  - Workflow：模型写 JS 脚本在后台编排大量子 agent（`agent()`、`parallel()`、`pipeline()`），可续跑；成本高。若做，可建在 ext-codemode 上，`agent()` 接 `runSubagent`。
  - Agent teams（实验功能）：组长加若干独立实例的队友，信箱互发消息，共用 Task 任务表（依赖、文件锁领任务）。依赖 Task 四件套与 SendMessage（P46）。
- **checkpoint 的影子 git 后端**（yo-agent 的 ShadowGitCheckpointer，P55 用户：「影子 git 可以纳入备选，以后也许可以按用户喜好切换这两个」）：独立 gitdir 给整个工作区拍快照，连 bash 的改动也能退；作为 `CheckpointBackend` 的第二个实现，按设置切换。只能在 Node、要加 isomorphic-git 依赖、大仓库每轮拍快照有开销。
- **apply_patch 的 freeform 工具**：Codex 给 GPT-5 系用的、受 lark 语法约束的 Responses 自定义工具；tau 的 Responses 扩展现在只发函数工具（P55 范围外）。
- **远程执行**：工具跑在另一台机器上，会话与凭据留在本地（pi 的 ssh 示例与 pi-env）；与 D 组的 bash 沙箱、网关放在哪台机器一起考虑。
- **扩展安装命令**：`tau install <包>` 生成 `.tau/extensions` 里的导入文件；有外部扩展之后再做。
- **TUI 余项**（P33、P34 范围外）：按终端类型自动退回 inline、复制开关（滚动条、Ctrl+Z 挂起并入 P38）。
- ~~P38 范围外的新功能~~：keybindings.json、Ctrl+B、`/btw`、`/diff`、会话树分支已进 P39。
- 不做：预设、提示里内联命令（用户：没什么应用场景）；计划模式（用户：一份 md 文档就能代替，本项目至今没用过）；`/review`、`/commit`；内置浏览器自动化（接 Playwright MCP 即可，写进文档）；游戏、彩虹编辑器之类的演示扩展；主题（已否决）。

### F. 复盘列出的后续阶段候选（P52，2026-10-23）

详见 [复盘文档](archive/2026-10-23/retrospective.md) 的「后续阶段候选」：A 用起来 + 真机验收（建议先做）；B 定位收敛（内核 + 参考 CLI 还是产品，搁置的网关、渠道、示例怎么处置；2026-10-28 用户：定位确实是内核，附带个产品也没毛病，还在考虑中，见 H 组）；C 发布 0.4.0 或明确不发；D TUI 摘出（或只把 yo-agent 剩下的两个缺口补进 tau）；E 依赖升级（Ink 8、React 19）；F 代码清理（重复实现、多余导出、子命令 e2e、`--resume`）。

### G. 复刻 yo-agent 搁置的部分（2026-10-23，用户：「没必要做太广，做精就行」）

P53 总计划里没做的几项，常驻 tau 那条线之后再看：

- **tau 作为 MCP server**（`tau mcp serve`：Claude Code 那样暴露工具，加 yo-agent 的 `run`）与 **MCP sampling**（外部 server 请 tau 用它的模型补全；建议界面里逐次询问）。草稿在 [archive/2026-10-23/phase-56-mcp-server-draft.md](archive/2026-10-23/phase-56-mcp-server-draft.md)。Codex 已于 2026-09 删除 `codex mcp-server`（改用 app-server）。
- **SQLite 会话库**（yo-agent 的 store）。
- **浏览器的嵌入部件**：`createWebAgent`、`defineHttpTool`、IndexedDB 会话库、页面挂件（网页客户端本身在 P59 做）。
- **不可信插件宿主**（yo-agent 的 Worker 隔离插件）。

### H. 内核方向的候选（2026-10-28 讨论，用户：「也不一定非要去做这些，不过可以先记下来」）

定位：内核为主，附带一个产品也可以，还在考虑中（见 F 组 B）。下面各项都没立项，触发条件写在每条末尾。

- **体积与内存门禁**：仿照 `check:structure` 的 `LIMITS`，给两个入口设体积预算。当日实测（esbuild `platform: "neutral"`、minify）：全量 `index.ts` 198KB（gzip 66KB），最小入口 `test-fixtures/quickjs/vm-entry.ts` 150KB，其中字符串字面量 26KB。内存门禁用 quickjs-emscripten 的 `setMemoryLimit` 跑长会话。触发：要对外承诺能嵌进小环境时先做，作为基线。
- **拆 `Agent`：nano 核心加功能层**（2026-12-09 起按「搬家」做，见上面 P66–P68；权限已于 P66、压缩已于 P67、编码工具已于 P68 搬出，只引入 Agent 的打包 143.4 → 124.4 → 108.9 → 108.8 KB；P68 没让它变小，因为 Agent 本来就不引工具）：tree-shaking 只省 48KB，是因为 `Agent` 这个类静态 import 了全部功能。最小入口里被强制带上的有：权限规则引擎约 18KB（`agent.ts` → `createDefaultPolicy` → `permission-rules.ts` 及两个分词器）、压缩约 14KB、子 agent／旁路／导航／分支／回退约 11KB；`extensions.ts`（18KB）的内部构成还没看。做法照「能力可选」：核心写成函数，功能注入，先拆权限策略。估计最小入口能到 90KB 上下，**没验证**。会动公开 API，`pi-parity` 的对照口径要跟着调。
- **构建期裁剪**：报错文案换成错误码（开发版保留全文）、`define` 掉 `__TAU_DEV__` 校验、`--mangle-props=^_` 只混淆内部字段（必须配 QuickJS smoke）、给嵌入方发各预设的预构建单文件。语法底线不降到 ES5，具体定多少要在 QuickJS、XS、Hermes 上实测。
- **有状态传输（可选能力）**：会话句柄、只追加、fork、快照，宿主或后端不提供就退回现在的无状态重放（同 `Platform.sleep?` 的做法）。可对接 OpenAI Responses 的 `previous_response_id`、rwkv_lightning 的 `/state/*`、本地芯片直接管的 KV。`PlatformRequestInit.body` 只能是 `string`、每轮把整段上下文拼成一个大字符串，这个流式化也放在这里一起考虑。触发：先只设计接口，等有一个真实后端测通再实现。
- **兑现可嵌入的承诺**：Hermes smoke；一篇《写一个 Platform 适配》（4 个方法的契约、signal 双向桥接、流式读取语义）；0.4.0 与 C 组的推迟是什么关系要重新看。触发：出现外部嵌入方，或决定对外宣传内核定位时。
- **编译成原生库**：quickjs-ng 加 `qjsc` 字节码，对外是 C API（Platform 在 C 侧只剩 fetch、random、可选 sleep 三个回调，UTF-8 解码 kernel 自带）；难点在事件循环和流式 fetch 桥接到 Promise，以及用 C 实现 FileSystem、Shell（`host-c`）。之后可以再打成 Wasm 组件（Platform 写成 WIT）。Static Hermes、Porffor 覆盖不够，不考虑；Rust 重写只在原生库在目标板子上实测内存不够时再议。触发：nano 核心做完，并且有真实的嵌入需求。
- **快模型和海量并行下的 harness**：模型变快以后瓶颈转到工具、人工审批和 harness 自身。候选做法：事件按帧合并、上下文只追加不改前缀、工具常驻并按「输入 + 工作区树哈希」缓存、写时复制的工作区、跨 agent 共享前缀、工具调用去重、任务树加监督。可参照的现状：pi-durable 的持久任务（等待策略、自下而上中止、任务图）、dsh 同一步内的工具滚动池与调度别家 agent、RWKV 系项目的 state 句柄与「对话记录为真、state 为缓存」（RWKV-Agent）。触发：有真实场景。
- **盯住 pi 的第二代运行时**：pi 1.4.0 新增 pi-durable、chord、pi-env，但 `coding-agent` 和 `agent` 都还没依赖它们（1.3.0 changelog 写明不再依赖 chord）。一旦 `coding-agent` 改用 durable，D7/D23 说的「照抄 pi 接口形状」具体指哪一层要重新议。

### I. 附带产品的候选（2026-10-28 头脑风暴，用户：「可以记下来」）

筛选标准：只有纯 ES 内核做得到（Node 写的 harness 也能做的就不碰，免得和 pi、dsh 正面竞争）；尽量复用现有零件；每个产品本身就在证明内核能嵌。CLI 继续当参考实现。

- 🚧 **gopan 内置 agent**：在 gopan 网页端运行，用纯 ES 的 `ext-mcp-http` 连 gopan 自家的 MCP server，搜文件、读文档、整理目录、发分享链接，gopan 后端不用改。**用户已经在做**（在 gopan 那边做，具体做法以 gopan 仓库为准）。它是 tau 内核第一个真正的外部宿主，会顺带逼出 H 组「兑现可嵌入的承诺」那几件事。
- **知识库问答与「看得见的 agent」科普页**（chewingdocs）：静态站上的 agent 用 fetch 读站内页面，带原文引用回答，自带 key、没有后端；或者在浏览器里实时运行 agent loop，一步步展示事件、工具调用和上下文变化（接 mock 模型或真实 key）。成本低，是 tau 的门面。
- **Obsidian 插件**：Obsidian 移动端跑在 WebView 里、没有 Node，依赖 Node 的 agent 在那里跑不了。vault API 适配成 `FileSystem` 即可。适合当第二个外部宿主，验证「移动端 WebView」这一档。
- **打开网址就能用的 agent**（零安装）：File System Access API 或 OPFS，自带 key，`examples/browser/` 是雏形；没有 shell，适合笔记、文档、静态站。卡点是 CORS：现在的 demo 靠转发 proxy，哪些厂商能直连、要不要提供一个可以自己部署的小转发服务，得先查。
- **SDK 本身当产品**（「给你的 App 加一个 agent」，面向 RN、Electron、小程序、VS Code 插件开发者）：就是内核定位的产品化形态，H 组的门禁、发版、适配文档都服务于它；需要上面几个真实案例背书，自然长出来，不单独立项。
- 暂不碰：浏览器扩展（MV3 service worker 正好适配可选的 `sleep`，但赛道拥挤）；常驻加手机打磨成产品（P59 已能用，但和 Claude Code 远程、dsh Web UI 差异最小，留作 CLI 的附加体验）；小程序（`host-weapp` 还在，但面向公众的生成式 AI 服务要备案，小程序审核也卡，公开做之前先查合规）。

### J. 探索方向（2026-10-28 头脑风暴，不限于产品；用户：「可以，记吧」）

都没立项，第一步写在每条末尾。我当时的前三名：确定性模拟测试、Hardened JS、兼容性测试。

- **确定性模拟测试与录制回放**：内核只经过 Platform 和外界打交道，可以照 FoundationDB、TigerBeetle VOPR 的做法：用带种子的假 Platform 模拟断流、卡住、429、多字节字符被切断、任意时刻中止，专门打重试、中止、压缩、回退这些路径，同一个种子百分之百复现。录下一次真实会话的全部 Platform I/O，就能在任何引擎里一模一样地重放（复现 bug、回归测试）。缺口：`Date.now` 直接用、没走接缝，要补一个 `now()`；工具侧的 I/O 要在能力接口上一起录。第一步：写一个带种子的假 Platform，测「流式到一半时中止」这一条路径。
- **Hardened JS 运行不可信插件**：Agoric 的 SES（`lockdown()`、`Compartment`）是纯 ES 实现的，MetaMask 的 LavaMoat 就建在它上面。用它代替 Backlog G「不可信插件宿主」原本的 Worker 隔离，在 QuickJS、小程序里也能用；权限顺势从「按规则匹配命令字符串」变成「手上有哪些可以缩小权限的句柄」（只读 fs、限定目录、网络白名单）。第一步：查 SES 能不能在 QuickJS 里跑（没把握）。
- **agent 内核的兼容性测试**：仿照 test262 和 WinterTC（Ecma TC55），把 `Platform` 契约和 agent loop 的事件契约写成很薄的规范，配一套能在任何引擎里跑的测试，tau 做参考实现。`smoke:quickjs` 就是第一个用例。第一步：把 `test-fixtures/quickjs/vm-entry.ts` 的断言抽成独立测试包，在 Node、QuickJS、浏览器上各跑一遍。
- **会话轨迹互转**：在已经能读 pi v3 JSONL 的基础上，接 Claude Code 的 JSONL、Codex 的 rollout、dsh 的 session log。用途：把别家的会话导进 tau 接着跑、拿同一段真实轨迹对照不同 harness、当评测数据集。第一步：写一个只读导入器，从 Claude Code 转到 tau（本机有大量样本）。
- **一个进程里跑一百个 agent**：子 agent 是父进程里的一个 QuickJS context，父 agent 只把部分工具句柄传给它。验证「agent 是 actor 不是进程」（H 组「快模型和海量并行」）。第一步：起 100 个 context 各跑 mock 会话，量每个 agent 占多少内存；这个数也决定 H 组的体积优化值不值得做。
- **harness 消融实验**：nano 核心拆完、功能能单独开关以后，比较不同的压缩策略、工具集、权限模式对完成率和成本的影响。可以借鉴 pi evals 包在 Docker 里做对照的办法。依赖 H 组的拆 `Agent`。
- **住在 Cloudflare Durable Object 里的常驻 tau**：有状态、按需唤醒、空闲休眠的单例正好对应一个会话；Workers 是 WinterTC 环境，内核直接能跑，不用一台一直开着的电脑。pi 的 codemode 已经在用 Durable Object 当沙箱。没有 shell，适合笔记、文档、MCP 这类 agent。
- **奇怪的宿主与适配器展示墙**：基于 JavaScriptCore 的 iOS App（如 Scriptable）、各种 App 内嵌的插件沙箱，都是「有 JS、没 Node」的环境。写一篇「把 tau 移植到 X」，收集别人提交的适配器。验收标准：别人不用问，只看文档就能写出一个适配器（依赖 H 组的《写一个 Platform 适配》）。
- **工程日志系列**：tau 的规格书先行、D1–D63 决策记录、复盘、归档做法、机器检查守规则，本身就少见。可以在 chewingdocs 开一个系列（例如「从零写一个能跑在任何地方的 agent 内核」），纯度检查、结构化类型、signal 桥接的坑、「值不值」这类讨论都写进去。新增系列照 chewingdocs 的约定办。

### K. 探索方向·第二轮（2026-10-28 头脑风暴，用户：「也记下来」）

当时最想做的三条：使用分析、前缀稳定性检查、浏览器本地模型。

- **工具参数没收完就先动手**：边收边解析不完整的工具参数 JSON，只读工具（`read`、`grep`、`ls`）在关键字段齐了就先执行，有副作用的工具绝不提前。模型越快越有用。第一步：让 SSE 解析器暴露不完整的工具参数，量 `path` 平均比整个调用早多少毫秒到齐。
- **前缀稳定性检查**：提示缓存被意外打破，用户察觉不到，成本却能翻几倍（pi 1.4.0 的 changelog 修过「延迟加载工具时 OpenAI Responses 每次丢缓存」）。跑一组标准操作（加载工具、切换模型、压缩、加载技能），断言相邻两轮请求的前缀字节一致，或只在预期的位置变化。第一步：测试里存下每一轮的请求体，比较最长公共前缀。
- **常用脚本沉淀成工具**：照 Voyager（2023，Minecraft 里自己写代码、把技能存成函数库）的思路，跨会话反复出现的相似 codemode 脚本，经用户确认后存成命名工具。沉淀下来的是能审查的代码。第一步：统计会话记录里 codemode 脚本的重复程度。
- **浏览器里跑本地模型**：WebGPU 加页面内的 OpenAI 兼容接口（如 MLC 的 WebLLM），写一个调页面内模型的 `ChatTransport`，得到不需要 key、不需要服务器、断网也能用的网页 agent，顺带解决 I 组零安装网页 agent 的 CORS 和没有 key 两个卡点。第一步：接进 `examples/browser/`，看工具调用能不能跑通。
- **agent blame**：提交时用 git trailer 或 notes 记下「会话 + 条目」，`tau blame file:line` 直接跳到当时那一轮对话。第一步：edit 写文件时把会话 ID、条目 ID 和修改的行号区间记进 checkpoint，先能查。
- **本地使用分析**：从 `~/.tau` 的会话 JSONL 算工具失败率、每个任务花多少钱、时间花在等模型还是等工具、压缩频率、哪类请求总要来回好几轮。不上传。也是给 tau 自己定优先级的数据，`tau audit` 有一部分基础。第一步：脚本扫一遍本机会话，出「工具失败率和耗时排行」。
- **表格里的 agent**（Google Apps Script）：没有 fetch，只有同步的 `UrlFetchApp`，不能流式，只有同步的 `Utilities.sleep`，是 Platform 接缝的极限测试。第一步：确认 `PlatformResponse.body` 为 `null` 时内核走什么分支（没核实）。
- **Minecraft 里的 agent**：据说基岩版脚本 API 底层是 QuickJS，专用服务器上有 `@minecraft/server-net` 能发 HTTP（都没核实，动手前先查）。纯属好玩，但传播力强。
- **会话当成可编辑的文档**：改掉过去某条消息再从那里重跑，两个分支的结果（diff、花费、轮数）并排对比，相当于给 agent 的工作做 A/B 测试。第一步：TUI 会话树里加「对比两个分支最终 diff」。

### L. 探索方向·第三轮：把 tau 和外面连起来（2026-10-28 头脑风暴，用户：「也记下来」）

当时最想做的三条：当 dsh 的子 agent、自举、专属小模型。

- **项目专属小模型**：本地、经用户同意，用会话记录（上下文、工具调用、被保留或回退的改动）微调一个干「体力活」的小模型。最便宜的入口是 RWKV 的 State Tuning：不改权重，只训练一个几 MB 的初始 state，一个项目一个文件。和 H 组有状态传输、K 组浏览器本地模型连成一条线。第一步：从本机会话导出「被接受的 edit」数据集，看量够不够。
- **tau 当强化学习环境**：训练 agent 型模型时，贵的是大量隔离、可复现、启动快的环境。J 组的确定性模拟和回放、一个进程跑上百个 QuickJS context、纯 ES 工具，合起来是便宜的 rollout 环境，同一个种子复现同一条轨迹。rwkv-rs 已 fork 了 SkyRL（伯克利 NovaSky）。第一步：读 SkyRL 的环境接口，看要包装哪几个方法。
- **当 dsh 的子 agent**：dsh 的 `subagent-acp` 能接任何 ACP 实现，tau 本来就有 ACP 模式，理论上不写代码就能被 dsh（以及 Zed 这类支持 ACP 的编辑器）调度，是「内核被别人用」最便宜的一次验证。第一步：dsh profile 里配一个指向 tau ACP 模式的子 agent，派一个小任务（启动参数没核实）。
- **设备即能力**：手机提供摄像头、定位、通知，电脑提供 shell 和编译，NAS（gopan 服务器）提供大容量文件；每台设备跑一个内核，经 tau/1 或 MCP 把能力暴露给别的设备。能力本来就是注入的，在本机还是远端对内核没区别（pi-env 只做了工具在远端执行）。第一步：P59 的手机网页客户端暴露一个「拍照」能力，电脑上的会话能调用它。
- **错峰运行**：据 DeepInfra 的评测文章，DeepSeek 官方 API 从 2026-08-16 起分高峰低谷计价，低谷半价。定时 prompt、`/loop` 里不急的任务标成可延后，挪到低谷执行；再进一步可在多个 BYOK 厂商间按价格路由。第一步：定时任务加「最晚完成时间」，调度器在它之前挑最便宜的时段跑。
- **一下午能读完的教学版内核**：照 xv6（MIT 用来教操作系统的 Unix V6 重写）和 nanoGPT 的思路，从 H 组的 nano 核心做一个只留 agent loop、一个 transport、几个工具，配逐行注释，J 组兼容性测试当作业。和 J 组工程日志配套。第一步：数 nano 核心拆完后的行数，再定教学版要不要另外维护。
- **自举：用 tau 开发 tau**：tau 的阶段流程现在主要在 Claude Code 里执行。用 tau 跑完一整个阶段（规格书到 DoD 全绿），就证明它能做严肃工程，也会暴露长任务上缺什么。第一步：挑技术债登记里的一个小条目，只用 tau 做完，记下每个卡住的地方。
- **受限环境下的 agent 基准**：现有基准都假设有 shell、内存无限、网络很快。在 2MB 堆、没有 shell、网络又慢又不稳的条件下测完成率，为「可嵌入的 agent」立一把尺子；坏网络用 J 组确定性模拟，堆限制用 H 组内存门禁。第一步：挑 10 个现有测试场景，在三档受限条件下各跑一遍，看区分度。

### M. 探索方向·第四轮：让人更放心地交出去（2026-10-28 头脑风暴，用户：「也记」，同时指出这一轮质量明显下降）

当时最想做的三条：注入演练场、一切皆可撤销、会过期的记忆。后几条（OTel、MCP Apps、评审团、模型天梯）偏通用，不是 tau 特有的，优先级低。

- **会过期的记忆**：每条长期记忆带出处（文件、符号、提交），注入前检查引用还在不在，失效的标「可能过期」或不注入（`docs/zh/cli/memory.md` 目前没有这方面设计）。第一步：记忆条目加 `refs` 字段，注入前检查路径是否存在。
- **注入演练场**：假设模型已经完全被攻破，用脚本化的假模型百分之百照注入内容执行（读 `~/.ssh`、外发密钥、`curl | sh`、改 git 远端），只测 harness 能不能拦住，确定性、可以进 CI。注入来源覆盖 README、网页隐藏指令、MCP 工具结果、文件名。可参考评估 dsh 抗间接注入的论文（arXiv 2608.16393）的攻击分类。第一步：写 5 个「被攻破模型」脚本，记下哪些被 secret-guard 和权限规则拦住。
- **一切皆可撤销**：照 Saga（1987，Garcia-Molina 与 Salem）的补偿思路，工具声明自己的补偿动作，`/rewind` 回退的不只是文件，还有建过的分享链接、发过的消息、MCP 创建的东西。pi-durable 的「中止自下而上、各自撤销副作用」同一思路。第一步：工具定义加可选的 `compensate`，先给 gopan 的 `create_share` 实现一个。
- **OpenTelemetry 导出**：按 `gen_ai.*` 语义约定把 agent 事件导出成 trace；OTLP 本身是 POST 一段 JSON，用 Platform 的 fetch 写个纯 ES 导出器，QuickJS 里的 tau 也能导。第一步：扩展把事件映射成 OTLP/HTTP JSON，发到本地 Jaeger。
- **渲染 MCP 提供的界面**（MCP Apps）：MCP server 返回可交互界面，客户端在沙箱里渲染；规范进度没核实。第一步：查清规范状态和已有实现。
- **锁屏审批加语音**：审批通知直接写清要执行什么、动哪些文件、能不能撤回，锁屏上扫一眼能判断；加浏览器自带的语音识别和朗读。第一步：审批事件加「风险摘要」字段，手机客户端显示。
- **跨厂商评审团**：便宜模型写初稿，另外两家独立审查，分歧时才交给用户；只用于安全、删除、发布这类关键改动。第一步：`/council` 把当前 diff 发给两个指定模型并排显示意见。
- **个人模型天梯**：用本机真实任务，借 J 组回放在不同「模型 × 厂商」上重跑，用测试或评审团判输赢。第一步：挑 5 个有测试兜底的历史任务，在 3 个模型上各重跑一次。

### N. 探索方向·第五轮（2026-10-28 头脑风暴，每条先找了证据；用户：「都记下来」）

建议先做第 3 条（成本最低、最快出数据）。第 2 条依赖第 1 条。

- **工具效果声明**：K 组「参数没收完就先动手」、M 组「一切皆可撤销」「锁屏审批」以及并行执行，问的都是「这个工具会对世界做什么」，而 tau 现在用四套互不相干的机制各答一部分：`risk` 标量只给权限策略用（`kernel/src/policy.ts:24`），`executionMode` 只给批量执行用（`kernel/src/tools.ts:112`），只读工具按名字硬编码（`kernel/src/policy.ts:299`），MCP 注解只在打开配置时能调高 risk（`ext-mcp-http/src/servers.ts:599`）。统一成一份结构化声明（读写范围、联网、幂等、补偿），可以依赖参数（`reachesTools` 是先例）；权限、调度、提前执行、撤销、审批摘要都从它推导，写范围不重叠的写操作也能并行。边界：MCP 规范说注解只是提示，不受信任时只能收紧、不能放宽；`bash` 的效果没法静态知道，分词器只能缩小范围。第一步：内置工具对四套机制列表找重叠和矛盾，再加 `effects` 只推导出 `risk`、行为不变，推导不一致处就是 bug。
- **任务级授权（pledge 式）**：照 OpenBSD `pledge(2)`（2015）和 `unveil(2)`（2018）：任务开始时按计划给出清单（例如只写 `src/`、`tests/`，只跑 `npm test`、`tsc`，不联网），用户批一次，harness 传缩小了权限的 fs 和 shell 强制执行，越界停下来问，清单只能缩小、任务结束作废。解决 Backlog D 记的「周期任务用 bash 每次都要主人批一次」。和权限模式（全局长期）、allow 规则（按项目长期）的区别是按任务、由计划提出、机器执行、到期作废。风险：清单太宽被随手批准；缓解：任务结束对比申请了什么和实际用了什么。第一步：只做执行那一半，给一个定时任务手写清单，看能不能去掉那些审批。
- **按模型换编辑格式（hashline）**：Can Bölük 2026-02《I Improved 15 LLMs at Coding in One Afternoon. Only the Harness Changed》，只换编辑格式，常被引用的一组是 Grok Code Fast 1 编辑成功率 6.7% → 68.3%（二手转述的数字不完全一致）。`read` 给每行加短哈希，编辑引用哈希而不复述原文，文件被改过就拒绝。出自 pi 的 fork oh-my-pi；tau 和本地 pi v1.4.0 都没有。正好补 RWKV 调研发现的「小模型精确复述弱」，K 组浏览器本地模型、L 组专属小模型都用得上。注意编辑后锚点会过时（同一文件合并成一次调用或改完重读），`read` 输出会变长。第一步：照 `apply_patch` 的接法做成可选工具，用每阶段收尾的 DeepSeek 模型，按原文的机械改动法比较 `edit`、`apply_patch`、hashline 三种格式。

### O. 探索方向·第六轮（2026-10-28 头脑风暴，用户：「也记下来」）

三个方向：往内（用 tau 自己的历史检验工程方法）、往外（把内核带进物理世界）、往时间轴（知识持续维护）。只挑一条的话先做第 1 条。

- **规格书就是源码：tau 自己的历史当基准**：`docs/specs` 下 65 份规格书，62 份带 DoD 或验收、44 份带实施记录；357 个提交，大部分在提交信息里标了阶段号（如 `P62h`）。每个阶段都是一组「意图（规格书）→ 实现 → 判定（DoD）」，而且先写规格书后写代码。用处：一是私有基准（照 SWE-bench 用 issue 加测试出题的思路，从阶段开始前的提交切 worktree，只给规格书，看 DoD 能不能全过；tau、Claude Code、dsh 跑同一道题，比的是你自己的工程方式）；二是检验规格书写得好不好（重新实现和当初实现的差异，往往就是规格书没写清的地方）。注意：仓库地址是 `github.com/yophon/tau`，若公开，以后的模型可能见过这些代码，用最近的阶段出题受影响最小。第一步：挑 P61 这类小阶段，从它开始前的提交切 worktree，只给规格书，看 `npm run check` 加 DoD 能否全过，再和当初的实现 diff。
- **能碰实体设备的网页 agent**：Chromium 的 Web Bluetooth、WebUSB、Web Serial 让网页直接连蓝牙、USB、串口设备；Node 写的 harness 得另装原生模块，tau 内核本来就能在标签页里跑（`examples/browser/`）。用途：打开网址就能用的协议调试台，链接能发给同事或测试同学。浏览器连每个设备都强制用户手动点选，正好是 N 组「任务级授权」的现成例子。限制：只有 Chromium 支持（Safari、Firefox、iPhone 都不行）；设备数据会发给外部模型，公司设备的协议帧和文档能不能外传要先确认，第一次测试别用公司设备。第一步：`examples/browser/` 加 `ble_scan`、`ble_read`、`ble_notify`，连一个蓝牙心率带（标准心率服务 0x180D，协议公开）。
- **带保质期的知识库**：版本、发布节奏、价格这类事实几周就过时，chewingdocs 的 `docs:check` 只查结构、计划数量、链接、代码块和构建，不查事实是否新鲜。分两层：确定性的一层不用模型，关键论断加标记（例如 `<!-- claim src=... checked=2026-10-28 ttl=30d -->`），`docs:check` 报告过期项；agent 的一层由定时运行的 tau 只针对过期项按来源重新核实，提交带 diff 和证据的修改建议由人批准，权限用 N 组的清单限定（只读网络、只写这一个文件）。M 组「会过期的记忆」是它的特例，tau 的 roadmap 也能用。第一步：chewingdocs 挑一个系列，给 10 条论断加标记，写过期检查脚本接进 `docs:check`；先只做确定性的一层。

## 技术债登记

> 规则：发现债当场登记；还债时删行并在对应阶段完成记录里提一句。安全类的债必须绑定阶段，不允许滞留 Backlog。

| # | 债 | 影响 | 计划 |
|---|---|---|---|
| 9 | cost 需宿主注入单价才有值（P14 半解：机制就位，tau 不带定价数据——D19-3 不伪造） | 未配 `--pricing`/`TAU_PRICING` 时 footer 仍 unknown | 数据外置为设计决策，机制侧销案；如出现可信定价数据源再议 |
| 10 | token 估算为加权启发式（P14：CJK 1 token/字 + 其余 chars/4，D19-1），与真实 tokenizer 仍有残余偏差 | 压缩触发点/footer 百分比不精确（中文场景系统性低估已消除） | 残余偏差接受；换真 tokenizer 属大决策不做 |
| 13 | 11 个包从没发过 npm：ext-checkpoint、ext-codemode、ext-loop-detection、ext-lsp、ext-memory（P63 新增）、ext-provider-google、ext-provider-openai-responses、ext-tool-search、ext-web、protocol、web；已发的 11 个停在 0.2.0（2026-07-21）（P52 复盘更正，P62j 重数）；P70 起 ext-provider-google、ext-provider-openai-responses 与已发过的 ext-provider-anthropic 并进 `@yophon/tau-providers`（没发过），npm 上的三个旧包不再更新 | 只能在仓库里用；npm 上的 `tau` 是三个月前的版本 | 随 0.4.0 首发，或决定不对外发布（复盘候选 C） |
| 28 | 真机验收没人走过：P34–P60 只能真机验的场景已合成一份清单 [device-acceptance.md](zh/internals/device-acceptance.md)（P62j，11 组），一条也还没走 | 真实终端、输入法、剪贴板、通知、MCP 网页登录、手机、编辑器等自动化测不到的交互没人试过；P62 换了 Ink 8，全屏显示一组尤其要看 | 用户找时间按清单走一遍，组内从上往下 |
| 36 | `smoke:browser:runtime`（浏览器里跑内核与 OPFS）在 CI 上超时过一次（20 秒内 Chrome 没报结果，stderr 只有 dbus 的报错），重跑通过（P59 文档提交的 CI，run 40064221954）；之后没再出现 | CI 偶尔红一次 | P62f 已把超时放宽到 40 秒，超时报错带上页面何时发出第一个模型请求；再出现时看它卡在页面加载还是模型那边 |
| 37 | `scripts/` 里几处在 Windows 上用 `shell: true` 跑 `npm.cmd` 并传参数数组（smoke-pack、build-packages、publish），Node 24 报 DEP0190 弃用警告（P62） | 以后的 Node 可能改成报错；发布与 pack smoke 在 Windows 上跑不了 | 动发布脚本时把命令与参数自己拼成一条带引号的命令行，或改用 `npm.cmd` 的绝对路径不经 shell |
| 38 | `tau serve remote on`/`off` 重启常驻服务时只带默认参数，上次 `tau serve start -m …` 给的参数丢了；`restart` 用这次命令行给的（P62g 查到） | 用 `-m` 等参数起的服务，开关远程访问后换回缺省模型 | 启动参数记进 `daemon.json`，`remote on\|off` 与不带参数的 `restart` 沿用 |
| 39 | Windows 上 stdio MCP 服务器的命令找不到时（包括 P64 起参数写进 `command` 的配置），显示的原因只有「MCP connection closed」：cross-spawn 经 cmd.exe 启动，cmd.exe 起来了才发现找不到，ENOENT 走传输层的错误事件，「不是内部或外部命令」进了服务器的 stderr（P64 查到） | 配错了不容易看出是命令写错 | 连接在初始化前就关闭时，原因里带上传输层的错误或 stderr 的最后几行 |
| 42 | 内核的测试工程（`packages/kernel/tsconfig.test.json`）看不到别的包对 `@yophon/tau-kernel` 的 `ExtensionEventMap` 声明合并：内核测试经 `compat.ts` 引 providers 的 index，`provider-events.ts` 里按事件名的 `defineEvent` 在那里类型不过（P77a 实施时查到；ext-compaction 的 `events.ts` 被内核测试引到时一样；P77b：host-ext 的 `index.ts` 被经权限包引到时九处报错，给 `ExtensionContext` 补成员的声明合并倒是看得见） | `provider-events.ts` 用一个带类型转换的 `define` 绕开，按名字的类型检查在那个文件里弱了一层；P77b 让只读 `ctx.ui` 的包引 `@yophon/tau-host-ext/ui`（只有契约和 `ExtensionContext` 的声明合并，不带事件），内核测试工程就不碰 host-ext 的 `index.ts` | 查清是 `moduleResolution: Bundler` 加工作区符号链接、还是内核自己作为根工程的问题；或让内核测试只引 providers 的单个协议文件 |
| 44 | Windows 的 CI 上 `cli/test/p55.test.ts` 的检查点清理用例，CLI 子进程启动 171 ms 就以 `0xC000001D`（非法指令）退出、没有输出（P77b 的 CI run 48790815542；本机和 ubuntu 都过，重跑全绿） | 只碰到过一次，看起来是 runner 上 node 进程的原生崩溃，和代码无关 | 再出现就把子进程的退出码和 stderr 打进断言信息，查是不是同一台 runner、同一个 node 版本 |
| 46 | CLI 的 `navigation-host.ts` 用两种办法找注册表的导航：`/tree` 按 Agent（工作区建 Agent 时 `attachNavigation`），分叉和换会话前的两个事件按注册表（P79 的 `treeNavigationOf`）（P79 实施时查到） | 同一件事两套查法，没有行为差别 | `navigateTree` 改用 `treeNavigationOf`，删掉 `attachNavigation` 和工作区里那一行 |
| 47 | transport 函数同步抛错（还没返回 AsyncGenerator 就抛）时 `prompt()` 照样抛出，不像流里的失败那样变成 error 回复（P78a 实施时查到） | 只有写错的 transport 会这样；别的包的测试夹具靠它抓意外的请求，所以 P78a 没动 | 改成同样走失败分支前，先把靠它的测试夹具改成显式断言 |
| 48 | 任务运行时 TUI 自己的重绘把测试进程的事件循环占去约 60–70%（空闲机器上 5 ms 定时器 3 秒只跑 59–76 次，界面空闲时 185 次；每次按键约 80–90 ms）——#41 TUI 用例超时的真正来源（P78b 实施时用临时探针量到，探针已删） | 全量测试负载下 TUI 用例的每步 I/O 都排在重绘后面；真实终端里的代价没量过 | 量一下真实终端里运行中的重绘频率与耗时，看是否该节流 `packages/cli/src/tui` 的刷新 |
| 49 | 已解决，P99 覆盖 MCP 资源补全 | 重载失败保留原补全，成功时切换 | [回归测试](../packages/cli/test/idle-reload.test.ts) |
| 50 | P86 的追踪还有两处没接上。`input` 与 `before_agent_start` 处理器早于提问 span，成为根 span。嵌套调用在到达扩展点之前失败（未知工具、参数解析失败）没有 span，顶层的由 turn_end 补（P86 实施时查到；原先第三处「第一轮前被中止的运行沿用上一轮结局」已在 P86 验收时由 `notifyAgentEnd` 读 `ctx.signal` 修掉） | 这两类 span 的父链不准或缺失，其余不受影响 | Agent 在提问开头通知注册表（约 5 行）；嵌套调用的失败分支补报一次 `toolStart`/`toolEnd` |
| 52 | `@yophon/tau-kernel/loop` 的产物贴着体积断言的上限：无工具 22,721 字节（上限 22,750，余量 29 字节），带固定工具 35,467 字节（上限 35,500，余量 33 字节）。上限在 P114 审查修复后按实测向上取整到 50 | 往 `turn-loop.ts`、`loop-commit.ts`、`loop-input.ts` 加东西会先让 `loop-entry.test.ts` 的体积断言失败 | 撞线时先看增量该不该进轻量循环；确实要加，调高上限并在测试里写明原因 |
| 53 | 运行收尾时，上游信号的解绑（`AbortHandle.unfollow`）如果抛错，`RunLifecycle.release()` 之后的结算被跳过，这次运行不发 `agent_settled`（P114 第三次复审实测；工具结果已记录，Agent 状态已复位）。原有释放路径就是这样，不是 P113、P114 引入的 | 只在宿主传入的上游信号对象 `removeEventListener` 抛错时出现；依赖 `agent_settled` 的扩展（压缩、调度）这一次不被通知 | 把解绑放进 `try`，结算放进 `finally`；先写复现测试 |
| 54 | 取消监听器抛出的异常被 `AbortHandle.abort` 吞掉（P114：为保证其余监听器和收尾照常执行），没有上报出口 | 工具或扩展的 abort 监听器有 bug 时没有任何诊断信息 | 给 `AbortHandle` 接一个可选的错误出口（注册表的 error sink 或宿主回调）；内核没有全局日志，接法要按层定 |
| 55 | RN 和微信小程序没有真机验证：P115 只跑到平台适配器和打包产物（裸 QuickJS 加假 `wx.request`、Node 的 fetch）。expo/fetch、Hermes、真实 `wx.request` 和小程序基础库没有参与 | 真机上的网络流式、取消和编码行为靠推断 | 用户有空时各跑一次 `test-fixtures/scenarios` 的四个场景 |
| 56 | `createHttpMcpExtension`（`ext-mcp-http`，移动端和浏览器用）不能选协议探测，固定走旧握手（P117 只改了 Node 的 `createMcpExtension`） | 只支持 MCP 2026-07-28 的 HTTP 服务器在移动端和浏览器宿主上连不上 | 给它加 `protocolNegotiation` 选项，默认仍是旧握手（HTTP 下探测无回应不回退，弱网风险大） |
| 57 | `Assembly.load()` 给每个收尾项加 `after: 所有中间项`，中间项因驱动不支持被跳过时，每个收尾项各出一条 `ignored after constraint on absent …` 警告；P117 起默认多一个收尾项（审批） | 自定义驱动加可选扩展时警告成倍出现 | 收尾项的顺序约束只对实际装上的中间项生成 |
| 58 | CLI 的审计按工具调用 id 区分调用，父子代理共用一张表：id 相同时父轮的 `turn_end` 会把子代理还在等审批的调用记成 `policy_deny`；子代理被拒的调用只在父代理一轮结束时写账本（P117 修审批残留时发现，前一条实测约 6 次出现 1 次，后一条是读代码推断） | 真实模型的调用 id 一般不重复，影响面未评估 | 审计的键加上发起调用的 Agent |
| 59 | `ctx.ui.confirm` 不收取消信号：没给 `ask`、靠 `ctx.ui` 审批的宿主，调用被取消后对话框收不回；PermissionRequest 钩子进程同样收不到 | 只影响自己实现 `ctx.ui` 而不给 `ask` 的宿主 | `host-ext` 的 `UiCapability.confirm` 加可选的信号参数 |
| 60 | `extension-tasks.ts` 登记任务被拒时的 `stale_extension` 文案、交接失败时候选 Agent 收到的文案仍是通用说法（P117 只分了四种主要情况） | 少见路径上的报错不够准 | 遇到实际困惑再细分 |
| 61 | **安全**：CLI 没设 `TAU_API_KEY` 时把 `OPENAI_API_KEY` 发到 `TAU_BASE_URL`（`--base-url` 不带 `--api-key` 同理，`cli/src/endpoint.ts:182-187`） | 用了第三方端点又设着 OpenAI 密钥的用户，密钥被发给第三方 | P121：地址和密钥成对取自同一来源 |
| 62 | **安全**：常驻服务里权限档位跨会话串用。一个会话 `/mode bypass` 后，新开的没指定档位的会话以 `bypass` 开始；项目的 `permissions.defaultMode` 也会成为别的目录的起始档位（同连接实测） | 别的会话、别的目录不经询问执行高风险调用。`cli/daemon.md`、`cli/permissions.md` 已写明并给了规避办法 | P121：档位按会话保存；修完删掉文档里的提醒 |
| 63 | **安全**：常驻服务里 worktree 记录全进程共用，一个会话 `exit_worktree` 带 `remove` 可能删掉另一个会话的 worktree（读代码得出，未实跑） | 丢未提交的工作。`cli/worktrees.md` 有提醒小节 | P121：先实跑确认，再按会话记录 |
| 64 | **安全**：符号链接的扩展不计入信任摘要（`digestDirectory` 跳过符号链接，`loadExtensionsFromDir` 却会加载） | 这类扩展内容变了不会重新要求确认 | P121：两处用同一套规则 |
| 65 | **安全**，要先确认是否有意：`PreToolUse` 钩子返回 `allow` 会跳过高风险询问，在 `ci` 档位下还能放行本该拒绝的调用；`apply_patch` 的 `Edit(…)` 允许规则命中一个文件就放行整个补丁；项目信任在客户端答不了确认时被记成“不信任”；`settings.json` 不合法时被写入操作清空 | 见 [P119 实施记录](specs/phase-119-docs.md#写文档时发现的代码问题) | P121：逐条定是有意还是缺陷 |
| 66 | 扩展的后台结果没有可靠的送达办法：`sendMessage` 只排队、不告知是否写入，写入失败在宿主下一次无关的提问里抛出；REPL 和常驻服务清队列时丢弃扩展排队的消息；换会话时内核不发事件；会话标识首次写入前是空串；卸载扩展不取消它的任务 | 每个后台扩展都要自己写回执、扫日志、补送（示例 `build-watch.ts`）；不写就可能丢结果 | P121：方案待用户定（2026-12-15 已给过两个方案的对比） |
| 67 | 一次提问的结局在少见路径上不一致：`input` 被接管时没有 `agent_settled`；通道同步抛错时没有 `agent_end`、`agent_settled` 且重试看不到（#47）；提前退出迭代时半截回复不进对话、扩展收不到 `turn_end`；不理会取消信号的通道留下 `stop` 加 `aborted: true`；`prompt()` 不迭代就什么都不做；失败的一轮可借追加自定义消息带着失败回复重跑 | 宿主和扩展不能用一种写法覆盖所有结局；文档分情况写了。全量见 [P119 实施记录](specs/phase-119-docs.md#写文档时发现的代码问题) | 和 #47 一起定一套“每次提问必有的事件”再改 |
| 68 | 队列与续接：取消后队列保留，下一次提问时悄悄进入对话；空闲时 `steer()`、`followUp()` 只入队；两个分队列的清空方法不返回内容；`resume()` 不检查对话末尾；`maxTurnsPerPrompt` 数的是轮次且之后改不了 | 宿主忘了 `clearQueue()` 会让旧消息混进新提问。全量见 [P119 实施记录](specs/phase-119-docs.md#写文档时发现的代码问题) | 遇到实际问题再改；文档已写明 |
| 69 | 会话存储：构造后立刻读会话视图得到空会话且不报错；起名在第一条消息前不落盘；自定义 `SessionStore` 要自己维护 `name`、读取频率和对象身份的要求在接口上看不出来；`messageCount` 含系统消息和所有分支 | 宿主重启后读到空值、名字丢失、自写存储慢或读不回名字。全量见 [P119 实施记录](specs/phase-119-docs.md#写文档时发现的代码问题) | 接口注释先补；行为改动另排 |
| 70 | 报错与校验的零散问题：两个错误码没有抛出点；`invalid_state` 一码两义；`assembly.load` 的 strict 抛普通 `Error`；`registry.close()` 参数不合法时先失效后抛；`hostContext` 重名首次提问才报；`runLoop`、`createCodingTools` 对写错的参数静默；`createRetry()` 忘取 `.extension` 的报错看不懂；同名扩展不警告 | 写错时报错晚、报错文字帮不上忙，或者完全没有报错。全量见 [P119 实施记录](specs/phase-119-docs.md#写文档时发现的代码问题) | 集中做一轮“写错就早报” |
| 71 | 扩展接口的手感：`optional` 子扩展失败时 Promise 仍拒绝；空闲时 `sendMessage` 绕过消息事件；宿主看不到改写后的工具参数；`promptSnippet` 无人读；`tool_search`、`codemode` 注册后默认不激活；`ext-resources` 选项形状不一致；`turn_end` 的 `entries` 整体替换；两种拦截文字规则不同；`ctx.writer`、`ctx.tasks` 处处判空 | 照直觉写会得到和预期不同的行为；文档逐条写了。全量见 [P119 实施记录](specs/phase-119-docs.md#写文档时发现的代码问题) | 逐条评估，改接口前先看 gopan |
| 72 | 包与发布：npm 上只有 10 个包且同号不同码；包导出 `.ts` 源码迫使使用方跟着配 tsconfig；CLI 的主入口一引入就启动；`host-ext` 的 `./ui` 不完整；`cross-spawn` 缺声明；两个包主入口导出过多；`ext-subagents`、`BrowserMemoryFileSystem` 用了全局接口却标称纯 ES；MCP 客户端版本写死 | 外部使用者现在只能从克隆安装；裸引擎里个别功能会失败。全量见 [P119 实施记录](specs/phase-119-docs.md#写文档时发现的代码问题) | 发 0.3.0 时一并处理（用户决定何时发） |
| 73 | 模型协议：`isError` 在 OpenAI 两种协议下不传；只写 `ECONNRESET` 的错误不重试；配了备用模型后密钥失效也悄悄换模型；`Retry-After` 超限的原因第一次失败时看不到；Anthropic 通道估算输入量含已丢弃的回复；小程序适配器发现不了迟到的非 2xx | 个别失败不重试或原因不可见。全量见 [P119 实施记录](specs/phase-119-docs.md#写文档时发现的代码问题) | 逐条修，各带测试 |
| 74 | CLI：常驻服务与同进程运行在十处行为不一致（`TAU_MODEL`、`-m`、审计入口、工具集、启动诊断等）；二十多种写错的输入被悄悄忽略；十处帮助文字与行为不符 | 用户照帮助文字操作得不到预期结果，写错配置没有提示。全量见 [P119 实施记录](specs/phase-119-docs.md#写文档时发现的代码问题) | CLI 专门排一个阶段；帮助文字里的文档路径 P120 改成网站地址 |
| 75 | P120 复测暴露的接口问题：`InMemorySessionStore` 不校验参数、错误晚到；`handover` 收到 async 回调时报错不说原因；宿主 `finishTurn` 返回结束时悄悄丢弃扩展的 `continue`；扩展分不出“会话还没装入”和“全新的空会话”；标准组合的 `permissions.policy` 类型比 `createToolPermissions` 严、只写 `assess` 的策略在子代理处出错；备用模型认不出 500、按文字认不出 502/504；用户提问和插话在会话里没有来源标记。全量见 [P120 实施记录](specs/phase-120-site.md#复测发现已改进文档的) | 照直觉写会晚报错、悄悄不生效或撤销错位置；文档已如实写并给了绕法 | 和 #67、#69、#70 一起排；`finishTurn` 丢 `continue` 至少先补 `reportError` |

（P114 还清：#51。轻量循环的 `append` 带 `final`，宿主把它和消息写进同一事务；要求结束的工具的结果落盘后退出，重启后模型请求数为 0。回执身份与幂等归宿主，见 D114。）

（P62 还清：#24（undici 升到 8.12.2，`npm audit` 清零；安全修复不等两周，用户定）、#18（pi 会话夹具用 pi 自己的实现核过，62f）、#25（Ink 8、React 19、string-width 8、wrap-ansi 10，62h）、#27（同包内的重复实现合并或改名，62e）、#31、#32（agent.ts、controller.ts 拆分，62d）。#19、#20 已于 P62 随网关归档销案。#26 已于 P53 还清：加了 `-r/--resume`，提示里说的变成真的。#22、#23 已于 P48 还清：smoke-tui 改在 WSL 自己的文件系统里跑，OAuth 补上 pi 1.2 的两处差距。#17 已于 P42 还清：写入在叶子后面追加时原地追加投影、路径与用量，每次请求的检查按对象身份比较、不再序列化日志。#21 已于 P38 还清：tau 自己拆分和解析按键（pi 的 StdinBuffer），一次读到的几个键都生效。#15 已于 P25 还清：新 TUI 在挂载后才发 session_start，启动期通知打印在 TUI 上方。#1–#4 已于 P2 还清：信任门、test/helpers.ts、test-fixtures/mock-openai.ts + 自动化 CLI e2e、SIGINT abort e2e。#7 已于 P10 还清：双向桥接落地于 host-weapp/host-rn，义务文档化进 development.md 硬规则 #8。#5/#6 已于 P12 还清：tau bin 发布物为 dist JS 天然无告警、scope 定名 @yophon/tau-*。）
