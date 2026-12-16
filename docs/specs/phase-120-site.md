# Phase 120：文档网站、API 参考、在线实验台与复测 规格书

> 状态：已完成（2026-12-16）。确认于 2026-12-15（用户：「顺便出个网站，直接githubpage就行」「可以，到时候你直接开，去做吧」；GitHub Pages 到部署时直接开通）
> 对应 roadmap 阶段：Phase 120

## 目标

P119 把文档写成了 `docs/en/` 和 `docs/zh/` 两棵树。本阶段把它们发布成网站 `https://yophon.github.io/tau/`，补上从源码注释生成的 API 参考，加一个不需要密钥、在浏览器里就能跑的实验台，然后用 2026-12-15 那两个易用性任务原样复测，看文档这一轮到底有没有用。

完成后，一个没见过 tau 的开发者从网站首页出发，不克隆仓库就能看到它怎么运行，不读源码就能把 Agent 嵌进自己的程序或写出一个带后台任务的扩展。

## 参照

| 来源 | 读后结论 |
|---|---|
| VitePress 1.6.4 文档（i18n、`rewrites`、本地搜索） | 根路径放英文、`/zh/` 放中文，用 `rewrites` 把 `en/` 映射到根；本地搜索自带，不接外部服务 |
| TypeDoc 0.28 与 `typedoc-plugin-markdown` 4 | 生成 Markdown 而不是独立的 HTML 站，才能和文档共用导航、搜索和样式。TypeDoc 0.28 支持仓库锁定的 TypeScript 5.9 |
| pi 的文档站 | 没有在线实验台。tau 的内核能在浏览器里跑是卖点，值得让人不装任何东西就看到 |
| P119 的事实核查结果（D116） | 新写的页面都要过一轮对着源码的核查；生成的 API 参考来自类型和注释，不算新写的陈述，但首页和实验台的说明文字算 |

## 设计

### 目录与构建

```
site/                       网站工程，自己的 package.json 和锁文件，不是工作区成员
  package.json              vitepress、typedoc、typedoc-plugin-markdown，版本钉死
  .vitepress/config.ts      两种语言的导航和侧边栏、搜索、开发版标记
  .vitepress/theme/         默认主题加一个实验台组件
  playground/               实验台在浏览器里运行的代码（打包成一个文件）
  .content/                 构建时生成，不进版本库
scripts/site-prepare.mjs    把 docs/en、docs/zh 复制进 site/.content，改写链接，生成首页
```

网站的依赖放在 `site/` 自己的 `package.json` 里，不进根目录的依赖树：根目录的 `npm ci`、依赖钉死检查和各包的零运行时依赖都不受影响，CI 的五个门禁任务也不用装它们。

`site-prepare` 做四件事：

1. 把 `docs/en/`、`docs/zh/`、`docs/images/` 复制进 `site/.content/`。
2. 改写链接。指向文档树以外的相对链接（源码、示例、各包 README、规格书）改成 GitHub 上对应提交的地址；文档树内部的链接不动。
3. 生成两种语言的首页（`index.md`），内容取自根 README 的同一批事实：一句话说明、完整例子、导航、现状。
4. 写入版本信息：提交号和构建日期，页脚和首页显示“开发版”。

VitePress 以 `site/.content/` 为内容目录，`rewrites` 把 `en/…` 映射到站点根，中文在 `/zh/`。`base` 是 `/tau/`。

### API 参考

TypeDoc 按包生成 Markdown，输出到 `site/.content/en/reference/api/`，只有英文；中文站的“参考”页链接过去。范围是 25 个库包的公开入口（`package.json` 的 `exports` 里列出的每一个，含内核的 `/loop`、`/loop/tools`、`/compose`、`/standard`、`/testing`）。`tau-cli` 和 `tau-web` 不是库，不生成。

生成的内容不进版本库，也不参加双语结构检查。`reference/index.md` 两种语言里“目前还没有生成”的说明改成指向它的链接。

### 在线实验台

一个页面（`/playground`，中文 `/zh/playground`），在浏览器里运行真正的内核，模型是 `@yophon/tau-kernel/testing` 的 `scriptedTransport`，不发任何网络请求，不需要密钥。

- 左边选场景：直接回答、调用一个工具、请求失败后重试成功、需要审批的工具调用（页面上点允许或拒绝）、中途取消。
- 中间并排两栏，同一个场景分别用轻量循环（`runLoop`）和默认 `Agent` 跑，各自列出收到的事件。
- 右边是这次运行用的代码，取自 `site/playground/` 下的场景文件。

实验台的代码用 esbuild（仓库已有）打成一个文件，放进网站的静态资源。它同时是“内核在浏览器里能跑”的一个可见证据，体积显示在页面上。

### 部署

新增工作流 `.github/workflows/pages.yml`：推送到 `main` 时构建并用 `actions/deploy-pages` 发布。Pages 用“由工作流构建”的方式开通（`gh api`，用户已同意）。构建失败不影响 `ci` 工作流的结果。

### CLI 帮助文字里的文档地址

P119 迁移时，CLI 帮助文字和注释里的文档路径被机械改成了 `docs/zh/cli/…`。改成网站地址（英文页）。

### 复测

和 2026-12-15 相同的两个任务，各由一个不带项目上下文的子代理完成，只给仓库地址和“从 README 开始”：

- A：把 tau 嵌进一个 Node 程序做便签助手（两个自定义工具、删除前审批、流式输出、会话落盘续聊、取消、失败重试）。
- B：写一个带后台任务的扩展（注册工具、后台完成后写回会话、可取消、关闭时停下、处理器出错时宿主能知道）。

对比的指标和目标：

| 指标 | 上次 A | 上次 B | 目标 |
|---|---:|---:|---|
| 被迫读的源码文件数 | 14 | 10 | 各不超过 2 |
| 步数 | 39 | 约 49 | 各减半 |
| 悄悄出错的地方 | 重试不生效、审批提示吃掉输入等 | 处理器抛错中断运行等 | 已知的不再出现 |

复测报告里新出现的摩擦逐条记录，属于文档的当场改，属于代码的登记技术债。

## 范围内

- `site/` 工程、`scripts/site-prepare.mjs`、两种语言的导航和侧边栏、本地搜索、开发版标记。
- API 参考的生成配置；为了让生成结果可读而必须补的导出注释（只补缺失的，不重写已有的）。
- 实验台页面和五个场景。
- `pages.yml` 工作流、开通 GitHub Pages、首次部署并打开网站核对。
- CLI 帮助文字里的文档地址。
- 复测、对比表、复测暴露的文档问题。
- 根 README 加网站链接；`development.md` 写明网站怎么本地预览和构建。

## 范围外（明确不做，防蔓延）

- 发 0.3.0。复测通过后由用户决定。
- 技术债 #61–#74 里的代码问题（P121 及以后）。
- 自定义域名、访问统计、外部搜索服务、版本切换（只有一个开发版）。
- 文档内容的再次大改；只改复测和网站构建暴露的问题。
- 实验台接真实模型。

## 验收清单

- [x] `npm run site:build` 在本机通过，产物里两种语言的每一页都在
- [x] 网站上没有断链：站内链接由 VitePress 构建检查，指向 GitHub 的链接抽查
- [x] API 参考覆盖 25 个库包的全部公开入口
- [x] 实验台五个场景在 Chromium 里跑通，两栏的事件和预期一致；断网也能跑
- [x] `https://yophon.github.io/tau/` 能打开，英文在根路径、中文在 `/zh/`，搜索可用，页脚显示提交号
- [x] `tau --help` 等帮助文字里的文档地址指向网站且能打开
- [x] 复测完成，对比表写进实施记录；三项指标达到目标，或如实写出差在哪（步数没有减半，见实施记录）
- [x] DoD 通用项（见 development.md）

## 风险与开放问题

- VitePress 把 Markdown 当 Vue 模板编译，正文里裸露的尖括号和双花括号会报错。P119 的页面没有为此写过，构建时逐个处理（放进行内代码，或在准备脚本里转义）。
- TypeDoc 对着 `.ts` 源码和 27 份 tsconfig 生成，可能有解析不了的导出；解析不了的记下来，不为它改公开接口。
- 复测用的子代理和上次不是同一个，步数只能粗略比较；源码文件数和悄悄出错的地方更可靠。
- GitHub Pages 首次开通后生效有延迟，部署工作流可能要重跑一次。

## 实施记录

完成于 2026-12-16。

### 做了什么

- **网站** `https://yophon.github.io/tau/`：英文在根路径，中文在 `/zh/`，本地搜索，页脚和导航栏显示“开发版”和构建所用的提交。内容由 `scripts/site-prepare.mjs` 从 `docs/en`、`docs/zh` 复制而来：指向文档树以外的相对链接（源码、示例、规格书、各包 README）改写成该提交的 GitHub 地址，`docs/images/` 下的图由网站自己提供，正文里会被 Vue 当成模板的尖括号和双花括号转义。首页和实验台两个手写页面在 `site/pages/`，可以用 `<!-- inject: 文件#片段 -->` 从示例取代码。
- **网站工程** `site/`：自己的 `package.json` 和锁文件（VitePress 1.6.4、TypeDoc 0.28.20、typedoc-plugin-markdown 4.14.1、TypeScript 5.9.3），不是工作区成员，根目录的依赖树和各包的零运行时依赖不受影响。
- **API 参考**（`site/api.mjs`）：25 个库包、34 个入口、39 页，只有英文。多入口包的页面按读者实际导入的名字命名（`@yophon/tau-kernel/loop`），主入口叫 `main`；API 参考有自己的侧边栏。
- **实验台**（`site/playground/`）：纯 TypeScript 加 DOM，不依赖第三方库，打包后 177,672 字节（gzip 57,801）。五个场景（直接回答、调用工具、失败后重试、需要审批、中途取消），每个场景并排用 `runLoop` 和默认 `Agent` 各跑一遍，右侧展示场景文件的源码。模型是 `scriptedTransport`，不发网络请求。打包目录叫 `playground-app/`：页面占了 `playground` 这个名字，同名目录在部分静态托管上会遮住页面。
- **部署**：`.github/workflows/pages.yml`，推送到 `main` 时构建并发布；和 `ci` 分开，网站构建失败不影响门禁。GitHub Pages 用“由工作流构建”的方式开通。
- **检查**：`npm run smoke:site-playground` 在无头浏览器里逐个跑五个场景（审批跑允许、拒绝、提问时取消三种，取消跑中途取消和不取消两种，另跑一遍中文页面），断言两栏的结局和请求数，并断言页面加载后断网也能跑、除了页面自身的两个文件没有任何网络请求；接进 CI 的 smoke 任务。实验台的 tsconfig 进了 `check:types`（现在 30 个工程），网站的脚本和代码进了 biome。链接检查把 `site/pages/<语言>/` 的页面按它在网站里的位置解析。
- **CLI 帮助文字**里的文档路径改成网站地址（`tau --help` 两处、`/hooks`、`/permissions`、`tau mcp` 的帮助，以及 `models.json` 格式说明原来写的“见 README”）。
- **参考首页**指向 API 参考；两份根 README 加了网站和实验台的入口；开发指南写明网站怎么构建和预览。
- `scripts/site-serve.mjs`：按 GitHub Pages 的规则（`/tau/x` 是 `x.html`）在本机预览构建结果。

### 复测

和 P119 前相同的两个任务各复测一次（A2、B2），另外各加一道文档里没有现成示例的新题（C：部署助手，审批按参数放行、运行中插话、`/undo`、重试后换备用模型、自动化测试；D：拦截类扩展，改写参数、截断结果、按会话计数并从日志恢复、扩展间通知、追加一轮、配置缺失时启动报错、自动化测试）。四个子代理都不带项目上下文，只从 README 出发，不能读兄弟目录。

| 指标 | A（上次） | A2 | C（新题） | B（上次） | B2 | D（新题） |
|---|---:|---:|---:|---:|---:|---:|
| 结果 | 6/6 | 6/6 | 7/7 | 7/7 | 7/7 | 8/8 |
| 被迫读的源码文件 | 14 | 0 | 3 | 10 | 1 | 1 |
| 工具调用（做完） | 39 | 36 | 约 39 | 约 49 | 约 38 | 约 42 |
| 其中读文档到第一个例子跑通 | — | 14 | 15 | — | 14 | 15 |
| tau 行为上悄悄出错的地方 | 重试不生效、审批提示吃掉输入等 | 0 | 4 | 处理器抛错中断运行等 | 1 | 3 |

对照规格书的三个目标：

- **被迫读的源码不超过 2 个**：A2、B2、D 达到；C 读了 3 个（`messages.ts`、`permissions/src/policy.ts`、`types.ts`），起因是“自己写的策略交给标准组合”类型不匹配和“撤销上一次提问”，两处都已补进文档。
- **步数减半：没有达到。** A 从 39 到 36，B 从约 49 到约 38。原因之一是文档变长了：四个人都花了 14 到 15 次调用读文档才开始写代码；之二是这次每个人都写了更完整的验证（A2 的验证代码 429 行，多于程序本身）。这个指标和上次的可比性有限，源码文件数和悄悄出错更可靠。
- **已知的悄悄出错不再出现：达到。** 上次的重试不生效、审批提示吃掉输入、处理器抛错中断运行都没有再出现。新题暴露了新的一批（见下），都已写进文档或登记。

B2 指出它的任务就是文档的贯穿示例（`build-watch`），测不到迁移能力；C、D 两道新题正是为此加的，它们的结果说明换一个陌生需求时文档基本够用，主要缺口在少见的组合（运行中途换模型、`finishTurn` 与扩展要求继续的交互、插话和撤销）。

### 复测发现、已改进文档的

由两个子代理按复测报告逐条对源码核实后修改，中英文同步。复测者报告的现象全部属实。

**嵌入（A2、C 的发现，8 条全部属实）**

- `approvals.md`：`ApprovalHandler`、`TauAbortSignal` 的导入来源；按参数匹配的规则只能用于 `deny` 和 `ask`（写成 `allow` 时的报错原文），“参数满足条件就放行”要自己写策略；标准组合的 `permissions.policy` 要的是 `PermissionPolicy`（只写 `assess` 的策略类型不过，运行时不用子代理能跑，用子代理会在 `forChild` 处出错），可行的写法是 `permissions: false` 再把 `createToolPermissions({ policy, ask })` 放进 `load()`（新示例 `approvals-custom.ts`，核实过它在加载顺序里的位置和自带审批等价）。`standard-assembly.md` 的选项表同步。
- `standard-assembly.md`「关闭」、`sessions.md`、`platforms/node.md`：关闭之后让事件循环自然结束（`process.exitCode`），不要紧接着 `process.exit()`。复测里两次在 Windows 上遇到退出时的 libuv 断言崩溃；补文档时本机跑 6 次没有复现，文档用的是“曾出现”。
- `testing.md`：新测试文件 `testing-http.test.ts` 起一个本机假的 OpenAI 兼容服务（流式文字、工具调用、非 2xx、中途断开、缺 `finish_reason`），写明通道对响应的最低要求和 `baseUrl` 的写法；“流到一半断开”的两种复现办法；剧本里哪些错误文字算可重试，按重试判断的顺序列全。
- `control.md`：Node 命令行里接 Ctrl+C（`terminal.ts` 加片段标记；readline 只有终端模式才拦截，按源码核实）；新示例 `control-cli.ts`：一行输入在回答审批、运行中插话、新提问之间分流，运行结束后用 `clearQueue()` 取出没送出的插话。核实中纠正了一处：请求失败后刚排进队列的插话不会留着，会接着开一次新运行，所以文档只说“取消时会留在队列里”。
- `sessions.md`：新增“撤销上一次提问”。插话和后续消息进会话后也是 `role: "user"`，原来“筛出用户消息再 `navigate()`”的写法遇到插话会退到插话之前、留下一条悬着的工具结果，不报错（示例里两种写法都跑出来）；可靠做法是每次提问前 `flush()` 后记下 `getLeafId()`，撤销时 `moveLeaf()`。
- `reliability.md`：备用模型只在这次运行还没收到任何流事件时切换，模型先调了一轮工具之后才失败时一次都不会请求（写成大白话，进选项表）；新增“运行中途失败后换模型续答”：`prepare_request` 返回 `{ transport, model }` 换掉单次请求，再 `agent.resume()`（示例跑通，和已配的备用模型可以同时存在）；`onSwitch` 的 `from` 格式。
- `reference/events.md`：`tool_result` 的 `durationMs` 只算 `execute`，不含等审批（实测等 400 ms 审批时它是 61），没有执行的调用没有这个字段；`tool_start` 不能用来计时。
- `reference/packages.md`：“我该装哪些包”加一行“自定义工具加标准组合”。

**写扩展（B2、D 的发现，7 条全部属实）**

- `lifecycle.md`「宿主换会话」：`InMemorySessionStore` 的导入和构造（示例新增片段）；不带参数构造不报错，到第一次装入会话（`flush()` 或第一次提问）才以 `TypeError` 出现；不传 `session` 的 Agent 有一份私有内存会话、id 各不相同，但第一次写入之前读到的是空串，`flush()` 也改变不了（B2 和 D 的观察看似矛盾，其实是同一行为的前后两段）；`handover` 的回调必须同步构造 Agent，写了 async 时的报错原文；handover 之后先 `await agent.flush()` 再读 id；Agent 没有关闭方法，关的是注册表。
- `background-tasks.md`：开头给出 `build-watch` 的真实导入行。
- `tools-and-commands.md`：宿主一侧支持命令要装 `@yophon/tau-host-ext`，补上导入行。
- `events.md`：`continue: true` 不生效的第四种情况（宿主的 `finishTurn` 返回结束时被丢弃，条目照常写入，没有任何报告）；有工具结果的一轮里 `continue` 不起作用；`turn_end` 和 `agent_before_settle` 各适合什么（后者在 `finishTurn` 返回结束时仍然有效）；“每次提问只做一次”改为在 `before_agent_start` 里复位，并警告在 `agent_start` 里复位配合 `agent_before_settle` 会无限续跑（`maxTurnsPerPrompt` 默认无上限）。
- `session-writes.md`：运行中 `ctx.writer.appendEntry` 立即进写入队列、落在调用那一刻日志的末尾（从工具执行里调用时夹在工具调用回复和工具结果之间），以及它和 `turn_end`、`agent_before_settle` 返回 `entries` 怎么选。
- `extensions/testing.md`：新增“测换会话和恢复”，代码取自新测试文件 `examples/extension/testing-sessions.test.ts`。
- `first-extension.md`：链接 `examples/extensions/guard.ts`（确认仍能用，只检查 `bash` 不检查 `powershell`）。
- `examples/extension/events-effects.test.ts` 新增 4 条测试覆盖上面 `events.md`、`session-writes.md` 的四个行为。

**复测暴露的代码问题**（文档按现状如实写了，登记为技术债 #75）

- `InMemorySessionStore` 构造时不校验参数，错误到第一次装入会话才在内核深处以 `TypeError` 出现。
- `handover` 收到 async 回调时，报错 `Handover must build one agent on this registry` 不提回调必须同步；回调里先 `await` 再 `new Agent` 时，构造在回调的 Promise 里抛 `busy`，没人捕获就成了未处理的拒绝。
- 宿主的 `finishTurn` 返回结束时，`turn_end` 的 `continue: true` 被悄悄丢弃，没有任何报告。
- 扩展分不出“会话还没装入”和“全新的空会话”：两者的会话 id 都是空串、条目都是 0。
- 标准组合的 `permissions.policy` 要求 `PermissionPolicy`，`createToolPermissions` 却接受 `ToolPolicy`；只写 `assess` 的策略不用子代理时能跑，用子代理时在 `forChild` 处出错。`@yophon/tau-permissions` 里已有 `childPolicy()` 可以兜底。
- 备用模型切换：HTTP 500 无论状态码还是文字都认不出原因，永远不切换；按文字判断时认不出 502、504，剧本或自写通道报 `HTTP 502` 不切换、真实的 502 响应却会切换。
- 一次提问的用户消息和插话、后续消息在会话里没有区别（都是 `role: "user"`，没有来源标记），宿主要自己记条目 id 才能可靠地撤销。

### 和规格书不一致的地方

- 复测除了原样的两个任务，还加了两道新题，见上。
- 网站的依赖用了 `npm ci` 加 `--ignore-scripts`；esbuild 的平台二进制由 npm 作为可选依赖装上，安装脚本只做校验，不跑也能用（本机和 CI 都验证过）。
- 规格书写“为了让生成结果可读而必须补的导出注释”：没有补。TypeDoc 对 25 个包只给出“被引用但没有导出”的警告（比如 `DistributiveOmit`、`LoopCommitter`），不影响页面；没有为它改公开接口。

### 验证

提交前在本机（Windows，Node 24.18.1）跑的结果：

- `npm run check` 通过：格式与静态检查 724 个文件；类型检查 30 个工程（新增实验台）；纯度、结构、依赖钉死（33 个 `package.json`，含 `site/`）、shrinkwrap；文档链接 2,507 个全部能解析；360 个带标记的代码块与源文件一致；164 份读者文档没有阶段号；双语 60 页结构一致。
- `npm test`：2,275 项，2,271 通过，4 跳过，0 失败。
- `npm run smoke:examples`：27 个入口全部通过。
- `npm run smoke:site-playground`（Edge 无头）：五个场景两栏全部符合预期，加载后断网，页面只请求了自己的两个文件。
- `npm run site:build`：164 个页面，VitePress 构建时没有断链；用 `scripts/site-serve.mjs` 按 GitHub Pages 的规则起服务，首页、实验台、API 参考、图片、404 都核对过，并截图看了首页（中文）、实验台和 API 参考页。指向 GitHub 的 202 个链接抽查 12 个，都能打开。
- 全程没有向真实模型发请求。

### 部署

- GitHub Pages 用“由工作流构建”的方式开通（2026-12-16，用仓库所有者的账号，只在那一条命令里用了它的凭据）。
- 第一次发布（提交 `359135e`，工作流 `pages` 运行 49696734529）构建和部署都成功。线上核对：首页、`/zh/`、两种语言的实验台、快速开始、API 参考首页和 `@yophon/tau-kernel/loop`、CLI 帮助文字里指向的五个页面（`cli/daemon`、`cli/permissions`、`cli/hooks`、`cli/connectors`、`cli/install`）、图片和实验台的包都返回 200，不存在的页面返回 404；页脚和导航栏显示 `359135e`；本地搜索在；无头浏览器打开中文实验台，加载正常。
- 同一次推送的门禁 `ci` 三个 gate 任务失败：实验台引用一个构建时才生成的模块（`site/playground/.generated/sources.ts`），本机因为构建过而存在，干净检出里没有，`check:types` 找不到它。改为 `scripts/check-types.mjs` 检查这个工程前先运行 `scripts/site-playground.mjs --sources-only`；本机删掉生成目录复现了失败，修后通过。smoke 任务（含实验台冒烟）这一次已经通过。
- 修复后的第二次推送（`a17c450`）：Ubuntu Node 22、Windows Node 22 的 gate 和 smoke 通过，Ubuntu Node 24 的 gate 有一条 CLI 测试失败（`approval-cancel.test.ts`“the next line typed steers the turn”）。原因是测试看到第三条回复后立刻读审计账本，而账本是异步写入的，慢的机器上读到空的；这是 P117 写这条测试时留下的竞态，和 P120 的改动无关。改为等到记录出现再断言，和同文件里另一条测试的写法一致。修后（`8498863`，运行 49699273092）门禁五个任务全部通过。
