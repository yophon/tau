# tau 开发指南（流程唯一事实源）

> 面向所有开发会话（人类与 agent）。**新会话按序读**：本文档 → [architecture.md](architecture.md)（含术语表）→ [roadmap.md](../../roadmap.md)（第一个非 ✅ 阶段 = 当前工作）→ 该阶段规格书 `docs/specs/`（若已有）→ [decisions.md](../../decisions.md)（改设计前查理由）。

## 环境与命令

- Node ≥ 22.19（原生 type-stripping，**开发期**零构建直接跑源码。发布物是 dist JS——Node 拒绝 strip node_modules 里的 .ts，见 D17）
- `npm install --ignore-scripts` — 安装依赖
- `npm run check` — biome lint/format + 全包 tsc + **内核纯度门禁** + **结构门禁**（`check:structure`，见硬规则 11）+ **文档检查**（`check:docs`，四项：Markdown 里每个相对链接指向的文件必须存在、带锚点的必须对得上目标文件的标题，`docs/archive/` 是挪出原位的快照，不检查；带 `<!-- snippet: 文件#片段 -->` 或 `<!-- excerpt: 文件 -->` 标记的代码块必须和所指的源文件一致，读者文档里没有标记的 ts、js 代码块不得超过 15 行；读者文档里不出现阶段号和决策号，`internals/` 除外；`docs/zh` 与 `docs/en` 文件一一对应，每对的标题层级、代码块、表格行数一致）+ 依赖钉死 + shrinkwrap 校验。类型检查由 `scripts/check-types.mjs` 发现 `packages/*/tsconfig.json`、`tsconfig.test.json` 和 `examples/tsconfig.json` 逐个跑，新加的包不用登记。改完代码必跑，全绿才算完
- `npm test` — node:test 全套，跑 `packages/*/test/*.test.ts` 和 `examples/*/*.test.ts`（文档里的测试写法取自后者）。测试文件按被测的行为或模块命名（`tracing.test.ts`、`session-log.test.ts`），不用阶段号；是哪个阶段加的写在文件头注释里。（内核假 Platform 测试 + host-node 真实 fs/shell 测试 + CLI e2e）
- `npm run tau` — 跑 CLI（需 TAU_BASE_URL / TAU_API_KEY / TAU_MODEL 环境变量或对应 flag）
- smoke 全家桶：`smoke:quickjs`（裸引擎门禁）· `smoke:quickjs:legacy`（flutter_js 同代老 QuickJS 门禁：载体真实性 + 无 polyfill 预期失败 + 有 polyfill 全绿，polyfill 单源 `test-fixtures/quickjs/polyfills.ts`；两者都另跑 tool_search 的中文检索与排序，P64、P65；以及压缩器的一次手动压缩与分支摘要，P67）· `smoke:quickjs:mcp`（裸引擎经桥接 fetch 调真实 MCP server）· `smoke:tui`（tmux 交互）· `smoke:web`（网页客户端在 headless Chromium 里配对、接上终端的会话、审批、服务重启后回来）· `smoke:browser`（bundle）· `smoke:browser:runtime`（headless Chromium，可用 `BROWSER_BIN` 指定）· `smoke:weapp`（内核加 host-weapp 打包，无 Node 泄漏）· `smoke:pack`（内核 tarball 在裸消费者项目安装/运行/类型检查，含 `./loop`、`./testing` 等子路径入口）· `demo:browser`（本地 demo 服务器 + CORS 转发 proxy）。`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:browser:runtime`、`smoke:weapp` 另跑各宿主共用的场景（`test-fixtures/scenarios`，P115），摘要与 Node 逐项比；`smoke:weapp` 把打包产物放进裸 QuickJS 经假 `wx.request` 运行
- `node scripts/bench-long-session.mjs [--sizes 2000,10000,30000]` — 长会话基准（P42，不进 CI，要几分钟）：每轮内核开销与一致性检查、冷加载、`/resume` 列表、全屏渲染与搜索、`/tree`。改了会话、投影、全屏渲染、搜索或会话树之后跑一次，与 P42 规格书「实施记录」里的数字比；机器忙时波动大，可疑的项把旧版文件放进同一进程交替对比
- `node scripts/baseline.mjs` — 基线（P62a，不进 CI）：启动、`-p` 一轮、常驻服务（起服务、接入、一轮、内存）、长会话、全量测试耗时，各跑几次取中位数，记进 [baseline.md](baseline.md)；TUI 首屏要 tmux（WSL 里量，见下）
- `npm run smoke:dialects` — 真实端点方言冒烟（P17，on-demand，不进必跑 gate）：`TAU_DIALECT_DEEPSEEK_KEY`/`TAU_DIALECT_OPENROUTER_KEY`/`TAU_DIALECT_OLLAMA_BASE_URL`/`TAU_DIALECT_OPENAI_COMPAT_BASE_URL`+`_KEY`+`_MODEL` 有哪个跑哪个，缺凭据明示 SKIP，任一 FAIL 退出非零；CI 有 secrets 驱动的可选 job（continue-on-error）
- **发布工程（P12）**：`npm run build`（tsc 出 dist，发布前置）· `npm run version:patch|minor|major`（锁步 bump + 内部依赖同步 + shrinkwrap 重生成）· `npm run publish:dry` / `publish:npm`（幂等，pack 校验；发布时临时把 manifest 改写为 dist 形态）· `npm run release -- patch`（bump → 门禁 → CHANGELOG 滚动 → commit+tag+push；发布仍手动）。CHANGELOG.md 的 `[Unreleased]` 段随改动随手记
- **文档网站（P120）**：`npm run site:build` 构建 `https://yophon.github.io/tau/`：`scripts/site-prepare.mjs` 把 `docs/en`、`docs/zh` 复制进 `site/.content`（指向源码的相对链接改成该提交的 GitHub 地址），`site/api.mjs` 用 TypeDoc 生成 API 参考，`scripts/site-playground.mjs` 打包实验台，最后 VitePress 构建到 `site/.vitepress/dist`。第一次先在 `site/` 里 `npm ci`（网站的依赖不进根目录的依赖树）。`npm run site:dev` 本地边改边看；`node scripts/site-serve.mjs` 按 GitHub Pages 的规则预览构建结果。手写的页面（首页、实验台）在 `site/pages/`。推送到 main 时 `.github/workflows/pages.yml` 构建并发布，构建失败不影响 `ci`。实验台由 `npm run smoke:site-playground` 在无头浏览器里冒烟（CI 的 smoke 任务里跑）。
- **CI（P11 起）**：push/PR 到 main 自动跑 gate（check + `git diff --exit-code` 防格式漂移 + test）与 smoke 全家桶。提交前本地跑过 check 可避免 CI 因 biome 自动修复而红。P62 起 gate 在三处跑：Ubuntu + Node 22、Ubuntu + Node 24、Windows + Node 22（smoke 只在 Ubuntu）。Windows 上跳过两个信号测试（REPL 的 SIGINT、被信号杀掉的命令）：改了信号、文件权限或 REPL，本地在 WSL 里跑一遍对应的测试文件，如 `wsl.exe -e bash -c 'cd "$(bash scripts/wsl-copy.sh)" && node --test packages/cli/test/e2e.test.ts'`
- **依赖选版本**（P59 起，P62 写定）：升级或新加依赖时取发布满两周的最新版（刚发布的版本被投毒或带明显 bug 时多在几天内撤下或补发），写成精确版本（`check:pinned-deps`）。例外：修安全漏洞的版本不用等，取修复它的那个版本（P62 的 undici 8.12.2，用户：「升吧」）
- **e2e 纪律（P11 事故教训）**：REPL 测试写命令前必须 `waitForIdle()`（运行中写入会变 steering）；一切等待必须有超时；spawn 的子进程必须有 `after()` 兜底击杀——无界等待都是 CI 定时炸弹

## 借鉴来源（D65）

- tau 不受 pi 限制，接口可以按自己的取舍偏离 pi；但 pi 仍是主要的借鉴来源。本地快照放在本仓库同级目录 `../pi`（`git clone https://github.com/earendil-works/pi ../pi`），跟最新的 tag，不再锚定某个版本（D11、D23、D51 的锚定已被 D65 取代）
- 做新东西前先看 pi（以及 Claude Code、Codex、Gemini CLI 等同类项目）有没有好做法，好的拿来，按 tau 的写法改，在文件头注明来源；规格书的「参照」一节记下读过什么、拿了什么、为什么偏离
- pi 发版时过一遍它的 changelog，值得拿来的立小阶段（P64、P65 就是这样来的）
- 原来逐成员对照 pi 扩展面的 `pi-parity.md` 已归档到 [archive/2026-12-09/pi-parity.md](../../archive/2026-12-09/pi-parity.md)，不再维护

## 硬规则

1. **内核纯度**（D5）：`@yophon/tau-kernel` 不得引用任何宿主 API；平台能力一律经 `Platform` 缝隙。只有 `platform.ts` 可碰 WinterTC 全局。门禁会抓，但别指望门禁——写之前想清楚。
2. **先看别人怎么做**（D65，取代 D7）：新模块动手前先看 pi 与同类项目有没有好做法，好的拿来，按 tau 的取舍改写；拿来的地方在文件头注明来源，规格书的「参照」一节记下读了什么、拿了什么。不要求和 pi 的接口形状一致。
3. **可擦除 TS**（D6）：无 enum/namespace/参数属性/内联 `import()`。相对 import 必须带 `.ts` 扩展名（Node 运行时要求）。
4. **内核零依赖**：不给 `@yophon/tau-kernel` 加任何 npm 依赖。宿主包可以加，但先想想是否必要。
5. **能力可选**：任何代码不得假设 fs/shell/ui 存在，缺失时降级（少注册工具、扩展走无 UI 路径）。
6. **commit 与 push**：阶段 DoD（除「push 后 CI 全绿」）全绿后直接 commit 并 push，再看 CI（用户 2026-12-09：「以后直接push即可」，此前是 commit 前询问用户）；阶段之外的改动 commit 前仍先问用户。
7. **文档即接口**：行为与文档冲突时，要么改代码要么改文档，不允许悬置。发现文档间不一致，当场修。
8. **适配器信号桥接义务**（P10，原技术债 #7）：内核造的 `TauAbortSignal` 是结构子集，原生传输层普遍拒收（undici/expo fetch 要真 `AbortSignal`；wx 要 `RequestTask.abort()`）。写新 `Platform` 适配器必须按需双向桥接，且 abort 后 pending read 必须 reject（abort 才能传回内核转成 aborted 消息）。参照实现：kernel `platform.ts` 的 `bridgeSignal`、`host-rn`（正向）、`host-weapp`（反向）。
9. **扩展工具默认并发执行**（P18/D22）：多工具批次默认 parallel，工具 `execute` 可能与同批其他工具并发跑——execute 内部的共享状态与主动 `ctx.ui` 调用由工具作者自负并发安全；需要独占执行的工具声明 `effects: { exclusive: true }`（整批降级）。preflight（`tool_call`、`before_tool_execution` 钩子，权限包的审批就在后者里；P75）恒串行，无需担心审批并发；P24c 起这条覆盖工具经 `ctx.executeTool()` 发起的嵌套调用。P73 起内核不再派生子 Agent：宿主让子 Agent 或多个 Agent 共用一个审批 UI 时，要把同一把锁（`PreflightLock`）传给它们（`AgentOptions.preflightLock`；ext-subagents 的 `childAgentOptions` 把父 Agent 的锁传给子 Agent，CLI 每建一个 Agent 就新建一把给它和它的子 Agent）。
10. **扩展作者规则**（P21）：扩展工厂可以是 async，宿主逐个 await；工厂里只注册，不启动进程、socket、timer——连接与资源放进 `session_start`，在 `session_shutdown` 里关闭（含在途连接）。子项通过 `api.plugin` 装配，释放函数交给 `api.onDispose`。同一注册表忙时 `add()` 立即报告错误，宿主在外层串行追加并检查报告。必需扩展失败时释放候选注册表（`ExtensionRegistry.load(extensions, { strict: true })` 替宿主做这件事并抛错）。工具必须声明 `parameters` JSON Schema 对象，否则注册即抛 `invalid_tool`。`input`、`before_agent_start` 期间不要调 `sendUserMessage`（抛 `busy`），改用 `sendMessage({ deliverAs })`。`api.setSessionName` 返回 Promise，写入失败时拒绝。通知处理器异常由 error sink 接收，缺省保留在 `registry.unhandledErrors`，装不装 sink 都不改变运行的走向（分类见 architecture.md 的“错误隔离”）。工具预检失败拒绝本次调用，不能按通知忽略。
11. **文件大小与依赖方向**（P51，D54）：`scripts/check-structure.mjs` 让每个源文件不超过 1000 行，已经超过的文件各有上限（拆过的按拆后的行数加 200、取整到 50，P62）；CLI 根目录与 `modes/` 的模块静态 import 走下去不得到达 `tui/controller.ts`；TUI（`tui/`）与 ACP 适配层（`modes/acp.ts`、`modes/acp-updates.ts`）不 import 中枢（`server/`）与内核的 `Agent`、`ExtensionRegistry`，`tui-hub.ts` 与 `acp-hub.ts` 不读中枢一侧的对象（P57、P58、P60）。到线时先想能不能拆；确实要调高，在脚本里写上原因。TUI 的各部分与命令表只收自己的 host 类型（`Pick`），新用到控制器的成员就加进对应的 `Pick`。

## 阶段执行流程（每个 Phase 依此走完）

**1. 规格（动码之前）**
- 复制 `docs/specs/TEMPLATE.md` 为 `docs/specs/phase-<N>-<slug>.md`，填写：目标、参照（读了哪些别家的实现、拿了什么；没有可写「无」）、接口草案、范围内/范围外、验收清单、风险
- 规格书完成后向用户过一遍再动手（新会话若发现规格书已存在且被确认过，直接进入实现）

**2. 实现**
- 按规格书写码；偏离规格时先改规格书再改代码
- 测试与实现同步写，不留到最后

**3. 验证（Definition of Done，全部满足才算完成）**
- [ ] `npm run check` 全绿（lint + 全包类型 + 纯度门禁）
- [ ] `npm test` 全绿，新功能有内核单测（假 Platform，不碰宿主 API）
- [ ] 至少一条 e2e 路径实测通过（mock 服务器 + 真 CLI；交互路径用 tmux）
- [ ] push 后 GitHub Actions（gate + smoke）全绿
- [ ] 规格书的验收清单逐项勾掉

**4. 归档（完成才算数）**
- [ ] 规格书的「实施记录」：完成记录（测试数、e2e 方式、与规格的偏差）
- [ ] roadmap.md：阶段从进行中移进「已完成阶段」表（链接规格书、一句内容、日期、决策），下一阶段成为当前工作
- [ ] architecture.md：按包和模块把代码地图与相关小节改成现状（不追加按阶段的段落），"最后更新"改日期
- [ ] decisions.md：新决策/推翻追加（不删旧条目）
- [ ] 规格书顶部标注"已完成 (日期)"
- [ ] README 的 docs 链接与描述如受影响则同步
- [ ] 技术债：本阶段产生或发现的债记入 roadmap.md 的技术债登记表

## 测试模式

- **内核测试**：注入假 `Platform`（scripted SSE responses），全程不碰宿主 API——这既是测试也是运行时无关的持续证明。共用工具在 `packages/kernel/test/helpers.ts`（假 Platform、SSE 响应、各种轮的脚本）。不关心线上格式的测试（宿主怎么读事件、扩展怎么反应）用 `@yophon/tau-kernel/testing` 的 `scriptedTransport`，直接按剧本给回复，示例和嵌入方的测试也用它。
- **e2e 验证**：本地 mock OpenAI 服务器（node:http 返回 SSE）+ 真 CLI 全链路。mock 脚本放 scratchpad/临时目录，不入库；固定复用的场景应沉淀为入库的 test fixture。交互路径用 tmux 驱动（`tmux new-session -d` → `send-keys` → `capture-pane`）。
- **host-node 测试**：真实 tmpdir 上跑 fs/shell。
- **TUI 测试**：CLI 的 TUI 基于 Ink（D31）；TUI 的单测和集成测试用 ink-testing-library（`packages/cli/test/tui-*.test.ts`），真终端行为由 `npm run smoke:tui`（tmux）覆盖。Windows 本机在 WSL 里跑：`wsl.exe -e bash scripts/smoke-tui-wsl.sh`（P48，原技术债 #22：`scripts/wsl-copy.sh` 先把仓库 rsync 到 WSL 自己的 `~/.cache/tau-smoke/tau`，并把 `node_modules/@yophon/*` 的工作区链接改指副本内部（P62：否则按包名的导入仍经 `/mnt/d`），再跑；环境变量这样带进去：`wsl.exe -e env SMOKE_TUI_MODE=inline SMOKE_ONLY=p47 bash scripts/smoke-tui-wsl.sh`）
- **故障模拟（P127）**：`packages/assembly/test/fault-simulation.test.ts` 用种子驱动假模型、假网络、假磁盘和虚拟时钟（`test-fixtures/simulation/`），随机断流、卡住、限流、写盘失败、中止、进程退出，检查会话不丢、工具不重复执行、连接放开。改了协议、重试、压缩、会话写入或循环，另跑一次 `node scripts/simulate-faults.mjs --seeds 2000`（约一分钟，不进 CI）；出错时用它给出的 `--seed N` 重放并打印过程。改动会让同一个种子走出另一段过程，所以查出的每个错误另写一条单独的回归测试。
- **提示词缓存（P127）**：`packages/cli/test/prompt-cache.test.ts` 比较相邻两次请求的开头，四种协议各跑一遍；`prompt-cache-cli.test.ts` 对整个 CLI 做同样的检查。有意改变开头时，改断言并更新 `reference/protocols.md` 里会变化的操作。
- 新功能 = 内核单测 + 至少一条 e2e 路径；bug 修复 = 先写复现测试。

## 代码风格与约定

- biome 管格式（tab 缩进、120 列），`npm run check` 自动修
- 错误：内核用类型化错误类（TauError/FileError/ShellError，稳定 code 字段）；工具执行失败返回 `errorResult(message)`（即 `{ content: [文本块], isError: true }`，P23b）而不是抛出
- 事件命名 snake_case；能力接口 PascalCase 名词；包名 `@yophon/tau-<role>`（kernel / tools / sessions / permissions / providers / host-* / ext-* / cli）
- 注释只写代码本身表达不了的约束；借鉴外部实现处在文件头注明来源；有意偏离来源处注明原因
