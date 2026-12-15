# Phase 119：按读者重写文档（中英双语） 规格书

> 状态：已完成（2026-12-15）。确认于 2026-12-15（用户：「继续文档和整理吧，中英都要有」「可以，到时候你直接开，去做吧」）
> 对应 roadmap 阶段：Phase 119

## 目标

2026-12-15 的易用性测试里，两名"外部开发者"各读了 6 份文档，之后分别被迫读了 14 个和 10 个源码文件才把任务做完。缺的东西很具体：没有一个自定义工具的完整例子，审批文档只讲 CLI 配置，会话存盘没有一行代码，没有"怎么写扩展"的页面，README 的链接多数直接落在源码上，27 个包没有一份 README。

本阶段把文档按读者重新组织并补齐，中英文各一套。完成后，嵌入方和扩展作者不读源码就能完成上面那两个测试任务；P120 用同样的任务复测来验收。

## 参照

| 来源 | 读后结论 |
|---|---|
| 易用性测试 A、B 的报告 | 缺口清单和页面优先级的来源。两份报告的"摩擦记录"逐条对应到下面的页面 |
| Astra 6.3 对文档的意见（2026-12-15） | 先写能跑的示例再写教程；网站要标明开发版；支持矩阵分验证层级 |
| pi 的 `packages/coding-agent/docs/` | 按主题一页一事、每页开头给最小可运行例子的写法 |
| 现有 `docs/migration.md` 第 4 节 | 扩展作者要用的内容（`ctx.writer`、`ctx.tasks`、交接、服务键）已经写过一遍，直接改写成指南 |

## 目录结构

```
docs/
  zh/  en/            两棵树，文件一一对应，是网站的全部内容
    index.md
    guide/            入门
    embed/            嵌入
    platforms/        平台
    extensions/       写扩展
    cli/              CLI
    reference/        参考
    internals/        内部
  images/             图片，中英文各一张的沿用现有 *.zh-CN.svg 命名
  specs/ archive/     历史资料，只有中文，不上网站
  decisions.md roadmap.md   同上
examples/             能直接运行的示例，文档里的代码取自这里
```

现有的顶层文档全部迁进 `zh/` 对应位置（见下表），顶层只留历史资料。`CLAUDE.md`、规格书和脚本里指向旧位置的链接同步改，由 P118 的链接检查兜底。

## 页面清单

每页中英文各一份。"来源"一列说明内容从哪来：迁=现有文档迁入并改写，新=新写。

| 分组 | 页面（文件名） | 来源 |
|---|---|---|
| guide | `what-is-tau` tau 是什么、不是什么 | 两份 README 的前半 |
| | `quickstart` 快速开始 | 迁 `quickstart*.md`，修掉错误处理 |
| | `entry-points` 三种入口怎么选，装配包在哪一层 | 迁 `kernel.md` 相应一节 |
| embed | `tools` 自定义工具：参数、返回值、进度、取消、风险标记 | 新 |
| | `approvals` 审批：策略、档位、`ask`、没人可问时 | 新（`permissions.md` 只有 CLI 部分可迁） |
| | `sessions` 会话存盘、续接、分支 | 新 |
| | `reliability` 重试、压缩、宿主怎么判断最终结果 | 新 |
| | `control` 取消、插话、后续消息、关掉窗口继续跑 | 迁 `kernel.md` 相应两节 |
| | `errors` 失败时内核怎么做、宿主看哪个事件 | 迁 `kernel.md` 相应一节 |
| | `testing` 不用密钥测试你的宿主 | 新（P117 的 `scriptedTransport`） |
| | `loop` 轻量循环 | 新 |
| | `compose` 换循环、换会话日志、换工具执行器 | 迁 `kernel.md` 相应两节 |
| | `standard-assembly` 标准组合：一次装齐审批、压缩、重试、子代理 | 新 |
| platforms | `support` 支持表，分"CI 验证""真机未验" | 新 |
| | `node` `browser` `react-native` `weapp` `quickjs` | 新，各页短 |
| extensions | `first-extension` 第一个扩展 | 新 |
| | `events` 事件一览：顺序、能返回什么 | 新（事实取自 `extension-events.ts`） |
| | `tools-and-commands` 注册工具和命令 | 新 |
| | `session-writes` 写会话：`ctx.writer` | 迁 `migration.md` 第 4 节 |
| | `background-tasks` 后台任务 | 同上 |
| | `services` 扩展间服务 | 同上 |
| | `lifecycle` 初始化、会话开始与结束、清理、关闭、重载 | 新 |
| | `handler-errors` 处理器抛错时的行为表 | 新（P117 第 1 条的表） |
| | `testing` 测试扩展 | 新 |
| | `built-in` 内置扩展包一览 | 新 |
| cli | `install` 安装与首次运行 | 新 |
| | `settings` `permissions` `hooks` `connectors` `subagents` `memory` `worktrees` `statusline` `audit` | 迁同名文档，去阶段号 |
| | `skills` 技能与指令文件 | 新 |
| | `automation` 程序化驱动：JSON、RPC、ACP | 迁 `rpc.md` |
| | `daemon` 常驻服务与 `tau/1` 协议 | 迁 `protocol.md` |
| | `troubleshooting` 排错 | 新 |
| reference | `events` 宿主事件与扩展事件总表 | 新 |
| | `errors` 错误码 | 新（取自 `errors.ts`） |
| | `packages` 包索引：27 个包各一行，说明用途和适用环境 | 新 |
| | `protocols` 协议支持一览：MCP、ACP、Skills、AGENTS.md 等各到什么程度 | 新（2026-12-15 的调研结果） |
| | `api/` API 参考 | P120 从源码注释生成，只有英文，中文站链接过去 |
| internals | `architecture` `kernel` `development` | 迁同名文档 |
| | `baseline` `device-acceptance` | 迁同名文档 |

`migration.md` 整份挪到 `docs/archive/2026-12-15/`：扩展作者和嵌入方要用的内容已经写进各页，但 gopan 对照清单（第 8 节）在 gopan 同步时还要用，它引用前面各节，所以不拆开。

## 写法规则

1. **先讲怎么用，再讲为什么。** 每页开头一段话说明这页解决什么问题，紧接一个最小可运行的例子。
2. **读者文档里不出现阶段号和决策号**（P、D 加数字）。要讲原因就写原因。`internals/` 可以保留决策号并链接到 `decisions.md`。
3. **事实以代码为准。** 写每一页时对着源码核对签名、默认值和报错原文，不从旧文档转述。
4. **文档里的代码取自 `examples/`。** 代码块前用一行 HTML 注释标明出处，检查脚本核对它和示例文件里对应片段逐字一致：

   ````md
   <!-- snippet: examples/embed/notes.ts#tools -->
   ```ts
   ...
   ```
   ````

   示例文件里用 `// #region tools` 和 `// #endregion` 圈出片段。没有出处标记的代码块只允许是命令行、配置片段和类型签名。
5. **指向源码的链接照常写相对路径**，在 GitHub 上能点；网站构建时改写成指向对应提交的 GitHub 地址（P120）。
6. **中文先写，定稿后译成英文。** 英文不是逐字翻译，但结构（标题层级、代码块、表格行数）必须一致。

## 示例

`examples/` 新增，全部用 `scriptedTransport` 能无密钥运行，也能换成真模型：

| 目录 | 内容 |
|---|---|
| `examples/loop/` | 轻量循环：宿主自己存消息，跑一次问答和一段工具循环 |
| `examples/embed/` | 便签助手：自定义工具、审批、流式输出、会话存盘与续接、取消、重试（取自易用性测试 A 的代码并整理） |
| `examples/extension/` | 后台构建扩展和查询它的第二个扩展（取自易用性测试 B 的代码并整理） |
| `examples/browser/` | 现有，保留 |
| `examples/extensions/guard.ts` | 现有，保留 |

`npm run smoke:examples` 逐个运行并核对输出，接进 CI 的 smoke 任务。`examples/tsconfig.json` 覆盖全部示例。

## 检查脚本

| 脚本 | 检查什么 |
|---|---|
| `scripts/check-docs-i18n.mjs` | `docs/zh/` 与 `docs/en/` 的文件集合相同；每对文件的标题层级序列相同、代码块数量相同且内容逐字一致、表格行数相同 |
| `scripts/check-doc-snippets.mjs` | 每个带出处标记的代码块和示例文件里的片段逐字一致；标记指向的文件和片段存在 |
| `scripts/check-doc-phase-refs.mjs` | `docs/zh/`、`docs/en/`（`internals/` 除外）、两份 README 和各包 README 里没有阶段号、决策号 |

三个都接进 `npm run check`。

## 各包 README

27 个包各一份 `README.md`（英文）和 `README.zh-CN.md`，结构固定：一句话说明、适用环境、安装、最小用法（10 行以内，取自示例）、导出一览、完整文档链接。发布脚本把 `README.md` 带进 npm 包。

## 范围内

- 上面的目录迁移、页面、示例、检查脚本、各包 README。
- 两份根 README 改成入口页：是什么、30 秒例子、文档导航、支持表摘要。
- `CLAUDE.md` 和 `development.md` 里的"必读"路径同步。

## 范围外（明确不做，防蔓延）

- 网站本身、API 参考生成、在线实验台、部署（P120）。
- 历史资料的翻译和去阶段号。
- 源码注释里的阶段号。
- 新功能。写文档时发现的接口问题记进路线图的技术债；只有"文档无法如实描述"的才当场修，并在实施记录里列出。

## 验收清单

- [x] `docs/` 顶层只剩 `zh/`、`en/`、`images/`、`specs/`、`archive/`、`decisions.md`、`roadmap.md`
- [x] 页面清单里的每一页中英文都存在，`check-docs-i18n` 通过
- [x] `check-doc-snippets` 通过；`npm run smoke:examples` 在本机和 CI 通过
- [x] `check-doc-phase-refs` 通过
- [x] `check:docs`（链接）通过
- [x] 27 个包都有两份 README
- [x] 易用性测试两份报告"摩擦记录"里的每一条，都能指出现在由哪一页解决（对照表写进实施记录）
- [x] DoD 通用项（见 development.md）

## 风险与开放问题

- 篇幅大（约 50 页乘以两种语言，加 54 份 README）。按分组并行写，每组写完由主代理对着源码抽查事实，再统一译成英文。
- 迁移现有文档会让规格书和更新日志里的大量链接失效，全部机械替换，由链接检查兜底。
- 双语检查要求代码块逐字一致，代码注释因此只能用英文。

## 实施记录

完成于 2026-12-15。

### 做了什么

- **文档树**：`docs/zh/` 与 `docs/en/` 各 60 页，一一对应：入门 4、嵌入 11、写扩展 11、平台 7、CLI 16、参考 5、内部 6。原有文档全部迁入并改写，仓库里 378 处链接随之改写。
- **示例**：`examples/embed/`、`examples/extension/`、`examples/loop/` 共 40 个 TypeScript 文件。25 个入口带标准输出样本，`npm run smoke:examples` 逐个运行并逐字比对；4 个测试文件 46 条用例并入 `npm test`。读者文档里的代码块取自这些文件（`snippet`）或真实源码（`excerpt`），由脚本保证一致。示例默认用按剧本回复的假模型，真模型分支必须显式传 `--live`。
- **各包 README**：27 个包各两份，结构固定；最小用法逐个运行过（`host-rn`、`host-weapp` 用替身在 Node 里跑，README 里写明没有真机验证；`web` 没有运行）。
- **根 README**：两份都改成入口页。
- **检查脚本**：`check-docs-i18n`、`check-doc-snippets`、`check-doc-phase-refs` 三个新脚本和原有的链接检查一起接进 `npm run check` 的 `check:docs`。链接检查改为也查未跟踪的文件，标题锚点按 GitHub 的规则保留行内代码的文字。
- **各包在 npm 上显示的一句话描述**：27 个全部重写，去掉内部用语和开发历史。

### 事实核查

每一组中文页面写完后，交给 Astra 6.3 对着源码做一轮只读的事实核查，再由原作者逐条对源码核实后修改（要求作者自己判断，核查者说错的要指出来）。

| 组 | 核查指出 | 其中“错” | 核实后成立 |
|---|---:|---:|---|
| 写扩展 | 71 | 27 | 全部（1 条是当时目标页还没写出的链接，不处理） |
| 参考与平台 | 118 | 41 | 全部 |
| CLI | 90 | 41 | 全部；另对只被抽查的 9 页补查并修 |
| 入门与嵌入上半 | 62 | 21 | 全部 |
| 嵌入下半 | 51 | 18 | 全部 |
| 合计 | 392 | 148 | |

初稿的事实错误率比预期高得多：子代理各自跑过示例、读过源码，仍有约 150 处照着做会失败或得到相反结果的陈述。P120 的 API 参考和以后新增的页面都应保留这一步。英文版由中文定稿翻译而来，没有单独再做事实核查。

### 和规格书不一致的地方

- **`migration.md` 没有拆散后删除，整份挪到 `docs/archive/2026-12-15/`。** gopan 对照清单在 gopan 同步时还要用，它引用前面各节。
- **“宿主怎么读最终结果”的说法改过一次。** P117 定的是“看 `agent_end` 的最后一条消息”，核查指出它不稳（整批工具都要求结束时最后一条是工具结果，扩展可以追加自定义消息，一次提问可能有多次 `agent_end`）。现在统一为“循环里记下最后一个 `assistant_message`，事件流结束后看它的 `stopReason`，取消看 `agent_settled.aborted`”。D115、更新日志、P117 规格书和回归测试已同步。
- **各包 README 的最小用法按 15 行以内做**，规格书写的是 10 行。内核的例子 26 行，取自示例并带标记。
- **页面普遍比计划长。** 嵌入组的 `control`、`testing`、`loop` 在 400 行上下，多出来的主要是片段和输出块。
- **`reference/` 下的 API 参考还没有**（P120 生成）。`reference/index.md` 里写明了这一点，没有留打不开的链接。
- **页面清单里没有的页面**：各组的 `index.md`，`extensions/` 下的 `session-writes`、`background-tasks`、`services`、`handler-errors`、`testing`，`embed/` 下的 `compose`、`standard-assembly`，`internals/` 下的 `baseline`、`device-acceptance`（迁入的旧文档）。

### 当场改的代码

规格书只允许改“文档无法如实描述”的地方。实际改了这些：

- `createAssembly().createAgent()` 不传 `extensions` 时默认用 `load()` 返回的注册表；既没 `load()` 过、也没传、又有标准扩展开着时抛 `TauError("invalid_options")`。此前忘传就悄悄得到一个没有审批也没有重试的 Agent（实测高风险工具直接执行）。
- 两条用户看得到的文字里带阶段号：工具返回 `{ output }` 时的报错、`tau gateway` 的提示。已去掉。
- 三处与行为不符的源码注释：`MessageStartEvent`、`ModelSelectEvent`、`host-rn` 与 `host-weapp` 里的“kernel auto-retry”。
- `packages/ext-retry/test/host-final-outcome.test.ts` 改成新的判断方式，补了“工具要求结束”一条。
- `packages/assembly/test/assembly.test.ts` 加 3 条覆盖上面第一项。
- 27 个 `package.json` 的 `description`。

### 摩擦记录对到哪一页

易用性测试 A（嵌入）和 B（写扩展）的摩擦记录，逐条对应现在的页面。路径相对 `docs/zh/`。

| 条 | 当时卡在哪 | 现在 |
|---|---|---|
| A1 | 没有密钥时怎么测 | `guide/quickstart.md` 全程用假模型；`embed/testing.md` |
| A2 | 自定义工具怎么定义 | `embed/tools.md`；`guide/what-is-tau.md` 开头就是一个完整例子 |
| A3 | 审批怎么接到自定义工具上 | `embed/approvals.md`（`ask` 的签名、风险从哪里来、档位和风险的表、规则） |
| A4 | 会话存盘和恢复 | `embed/sessions.md` |
| A5 | 重试扩展的选项 | `embed/reliability.md` 的“重试扩展的选项”；`packages/ext-retry/README.md` |
| A6 | 失败的尝试先报给宿主 | `embed/reliability.md` 的“宿主怎么判断最终结果”；`embed/errors.md` |
| A7 | 审批提示挂着时取消 | P117 给 `ask` 加了取消信号；`embed/approvals.md` 的“`ask`：问用户的函数” |
| A8 | README 的链接落在源码上 | 根 README 的导航表指向各组文档；27 个包都有 README |
| A9 | `architecture.md` 密度过高 | 读者文档不带阶段号，一页一事；`architecture.md` 留在 `internals/` |
| A10 | Node 24 在 Windows 上退出时偶发崩溃 | 不是 tau 的问题，没有处理 |
| B-F1 | 找不到“怎么写扩展” | `extensions/first-extension.md` |
| B-F2 | 拿得到名字、拿不到形状 | `extensions/events.md`、`extensions/tools-and-commands.md`、`reference/events.md` |
| B-F3 | 自己的项目里跑不起来 | `guide/quickstart.md` 的“在自己的项目里使用”；`extensions/first-extension.md` 的“自己项目的最小配置” |
| B-F4 | 没有公开的假模型通道 | P117 的 `@yophon/tau-kernel/testing`；`extensions/testing.md`、`embed/testing.md` |
| B-F5 | 消息形状靠猜，类型检查没人教 | `embed/testing.md` 的“构造消息：`assistantMessage`”；类型检查配置同 B-F3 |
| B-F6 | 写会话和登记后台任务只有一张表 | `extensions/session-writes.md`、`extensions/background-tasks.md` |
| B-F7 | `api.sendMessage` 交接后失效 | `extensions/session-writes.md`；`extensions/handler-errors.md` 的“stale_extension 的四种情况”；P117 改了报错文字 |
| B-F8 | “关闭 Agent”调什么 | `extensions/lifecycle.md` 的“关闭注册表”；`extensions/background-tasks.md` 的“宿主关闭时发生什么” |
| B-F9 | 错误接收器的方法名查不到 | `extensions/handler-errors.md` 的“宿主怎么拿到被隔离的错误” |
| B-F10 | 文档说隔离、实际不隔离 | P117 改了行为；`extensions/handler-errors.md` 的“每个事件的行为” |
| B-F11 | `agent_end` 里发消息无限续跑 | `extensions/events.md` 的“容易踩的坑”；`extensions/session-writes.md` |
| B-F12 | 最有用的内容藏在迁移说明里 | 那一节的内容写进了 `extensions/` 各页 |
| B-F13 | 裸内核上没有 `session_start`，会话标识起初是空串 | `extensions/lifecycle.md` 的“会话开始与结束”、`embed/standard-assembly.md` 的“通知会话开始和结束”如实写了；设计上的缺口见下面的“后台结果送达” |

### 写文档时发现的代码问题

写文档和核查的过程中，作者们对着源码和实际运行发现了一批代码问题。除上面“当场改的代码”之外都没有动，文档按现状如实写。路线图的技术债 #61–#74 是它们的归并，这里是全量。标“实测”的跑出来确认过，其余是读代码得出的。

**安全相关（技术债 #61–#65）**

- CLI：没设 `TAU_API_KEY` 时，`OPENAI_API_KEY` 会被发到 `TAU_BASE_URL`；`--base-url` 不带 `--api-key` 同理（`packages/cli/src/endpoint.ts:182-187`）。
- 常驻服务里权限档位跨会话串用：在没带档位打开的会话里 `/mode bypass` 之后，新开的、没指定档位的会话直接以 `bypass` 开始；项目的 `permissions.defaultMode` 也会成为别的目录的起始档位（`workspace.ts:865-868`、`main.ts:405`、`thread.ts:223`）。同一连接上实测；跨连接、跨目录按代码判断。`cli/daemon.md`、`cli/permissions.md` 已写明并给了规避办法，修掉后这两处要删。
- 常驻服务里 worktree 记录全进程共用：一个会话 `exit_worktree` 带 `remove` 可能删掉另一个会话的 worktree（`workspace.ts:256-267,628`）。`cli/worktrees.md` 有提醒小节，修掉后要删。
- 符号链接的扩展不计入信任摘要：`digestDirectory` 跳过符号链接，`loadExtensionsFromDir` 却会加载指向普通文件的符号链接，这类扩展内容变了不会重新要求确认（`host-node/src/digest.ts:27-32`、`extension-loader.ts:31-37`）。
- `PreToolUse` 钩子返回 `allow` 会跳过高风险询问，在 `ci` 档位下还能让本该拒绝的调用执行（`permissions/src/extension.ts:193-212`）。可能是有意的，要确认。
- `apply_patch` 的 `Edit(…)` 允许规则命中一个文件就放行整个补丁。
- 项目信任会被悄悄记成“不信任”：ACP 客户端没声明 `elicitation.form`、自写客户端不处理 `ui/request`、RPC 的标准输入已关闭时，确认得到 `false` 并写进 `trust.json`。
- 密钥拦截按命令文字匹配，别的项目里叫 `credentials.json` 的文件也被拦。
- `settings.json` 不合法时，写入操作会把它清空（读取时当空对象，`/settings`、`/statusline off`、`tau serve remote on|off` 写回后只剩新键）。

**后台结果送达（技术债 #66）**

- 扩展无法得知 `sendMessage` 是否写入：它返回 `void`，只是排队；存储失败之后由宿主下一次 `prompt()` 或 `flush()` 抛出（实测抛 `disk full`），那次无关的提问因此失败。
- REPL 每轮结束清空队列并丢弃扩展排队的消息（`modes/repl.ts:297`，只打印一行）；常驻服务的 `clearQueue` 同样。
- 换会话时内核不发任何事件。`session_start`、`session_shutdown` 只由宿主调用注册表的方法发出，全仓只有 CLI 调；标准组合不替宿主发。
- `ctx.sessionManager.getSessionId()` 在第一次写入前返回空串（`session_start`、第一次提问的 `input` 和 `before_agent_start` 里都是）。
- `registry.unload(name)` 不取消该扩展登记的后台任务。
- `finish()` 返回 `true` 之后写入仍可能抛 `stale_extension`，内核不提供去处。稳妥的写法（每个结果带回执，发送后不删记录，下次运行开始时扫日志，见到回执才删、见不到且队列为空就补送）要每个后台扩展各写一遍，示例 `examples/extension/build-watch.ts` 是这样写的。
- `sendMessage({ triggerTurn: true })` 在宿主没提供 `resumeTurn` 时悄悄不生效。

**一次提问的结局不一致（技术债 #67）**

- `input` 处理器返回 `handled` 时，宿主只收到 `agent_end`，没有 `agent_settled`，扩展的 `agent_start`、`agent_end`、`agent_settled` 处理器都不运行（实测）。
- 模型通道在返回流之前同步抛错时，`prompt()` 直接抛出，没有 `agent_end`、`agent_settled`，用户消息已写入会话，重试扩展看不到这次失败（技术债 #47 的延伸，实测）。
- 提前退出迭代不等于 `abort()`：回复流出途中 `break`，半截回复完全不进对话，扩展收不到 `turn_end` 和 `agent_end`（实测）。
- 不理会取消信号的通道会留下一组矛盾的结果：回复记成 `stop`，`agent_settled.aborted` 是 `true`（实测）。
- 流出完整工具调用后被取消的回复，会在对话里留下没有结果的调用；内置通道会丢掉这条回复，自写通道会看到。
- `agent.prompt()` 是惰性的，只调用不迭代什么都不发生，也没有提示。`busy` 在第一次读取时才抛。
- 失败的一轮可以带着失败回复重跑：检查只看最后一条非系统消息是不是助手回复，边界处理器追加一条自定义消息就能通过（实测）。内核自己拒绝时的文字是 `failed reply still in context`，本意应是禁止。
- 一个扩展的 `input` 处理器抛错：另一个扩展在运行中调 `sendUserMessage()` 时，异常留到稍后从 `prompt()` 抛出；宿主自己调 `steer()` 遇到同一个异常只是那次调用被拒绝。
- `finishTurn` 的注释写“这一轮出错或被取消时忽略”，实际出错的轮次仍会调用它，只是忽略返回值；它抛错会让 `prompt()` 抛出。
- 写入失败时回复已经流给宿主，但不在对话里。

**队列与续接（技术债 #68）**

- 取消后队列里的消息保留，下一次 `prompt()` 时悄悄进入对话；空闲时 `steer()`、`followUp()` 只入队，不报错也不启动（实测）。
- `clearSteeringQueue()`、`clearFollowUpQueue()` 不返回被清掉的内容，只有 `clearQueue()` 返回。
- `resume()` 不检查对话末尾，在空对话或已回答完的对话上调用会发一次没有新内容的请求。
- `maxTurnsPerPrompt` 限制的是轮次，被重跑的轮次不计，名字和注释容易读成请求数上限；它是构造选项，之后改不了。

**会话存储（技术债 #69）**

- 构造带 `session` 的 Agent 后立刻读 `agent.sessionManager()` 得到空会话（会话 id 是空串、条目为空、`entryIdOf()` 返回 `undefined`），不报错；要先 `await agent.flush()`（实测）。
- 起名在第一条消息之前不落盘：`JsonlSessionRepo` 等第一条消息才建文件，新会话先 `setSessionName()` 再退出，名字就丢了。
- 自定义 `SessionStore`：必须自己从 `session_info` 条目维护元数据里的 `name`，否则 `setSessionName()` 成功但读不回来；`getEntries()`、`getMetadata()` 每次写入后都被调用，`getPathToRoot()` 每次请求前被调用；增量更新靠条目对象是否是同一个。这些在接口上都看不出来。
- `SessionMetadata.messageCount` 把系统消息和所有分支都算进去。
- 没有 `session` 时把 `restoreSession()` 的消息当 `initialMessages` 传进去，下一次运行会再记一条系统消息。
- 轻量循环补未配对的工具结果要手写六个字段的 `ToolResultMessage`，没有辅助函数；`inspectHistory` 不告诉上次是否结束。

**报错与校验（技术债 #70）**

- `TauErrorCode` 的 `no_session`、`ShellErrorCode` 的 `shell_unavailable` 没有任何抛出点。
- `invalid_state` 一个码两种含义：内核缺陷，和 `runLoop()` 收到的坏历史。
- `assembly.load(…, { strict: true })` 抛的是普通 `Error`，没有 `code`；内核同类错误是 `TauError("invalid_extension")`。它只管数组里直接写的扩展。
- `registry.close()` 的期限参数不是 Promise 时，先把注册表置为失效再同步抛 `invalid_options`，清理函数没跑（实测，再调一次能清理）。
- `extension-tasks.ts` 里 `Task "…" was refused…` 这条文字从公开入口到不了，前面的有效性检查先抛了（技术债 #60 的一部分）。
- `hostContext` 成员重名不在构造时报错，第一次 `prompt()` 才抛（实测）。
- `runLoop` 不校验 `tools`：传别的函数得到 `TypeError: this.ports.tools.clearPending is not a function`，传 `null` 悄悄变成无工具。
- `createCodingTools` 单给 `background` 或 `powershell` 而没有 `shell` 时，静默不注册任何工具。
- `createRetry()` 忘了取 `.extension` 直接放进 `load([...])`：非 strict 不抛，`loadErrors` 里是 `undefined: factory is not a function`。返回 `{ extension }` 的工厂有四个，其余直接返回扩展，形状不统一。
- 宿主 `tool_result` 事件的 `isError`：不传 `extensions` 时成功结果是 `undefined`，传了（哪怕是空的）是 `false`（实测）。
- `ExtensionRegistry.load` 允许顶层扩展同名且不警告，`unload(name)` 会把同名的一起卸掉。
- `createAgent({ extensions })` 只检查有没有注册表，不检查里面有没有标准扩展。
- 标准组合的 `permissions` 给函数时，`ask` 和 `allowVotesFrom` 在 `load()` 时就定下，运行中能换的只有 `policy()`。
- 一个标准组合对同一个注册表只能建一个 Agent，第二次要走 `registry.handover()`；装配包的类型注释没提。
- `resolvePolicyAction("ci", "medium")` 返回 `"ask"`，实际效果是拒绝。

**扩展接口的手感（技术债 #71）**

- `api.plugin(child, { optional: true })` 失败时返回的 Promise 仍然拒绝，父扩展 `await` 时不捕获会一起失败。
- 空闲时的 `sendMessage` 绕过 `message_start`、`message_end`，运行中发的同一种消息却会经过（实测）。
- 宿主看不到扩展改写后的工具参数：`tool_start`、`tool_result` 两个宿主事件里的 `toolCall.arguments` 始终是模型的原始参数（实测）。
- `promptSnippet` 全仓没有地方读取。
- `tool_search` 和 `codemode` 注册后默认不激活，不调 `agent.setActiveTools()` 就悄悄不生效。
- `ext-resources` 的选项形状不一致：`includeDefaults` 是布尔值，`noSkills`、`noPrompts` 必须是函数，传 `true` 在加载时抛 `TypeError`。
- `compaction.compact(agent, { onEvent })` 的 `onEvent` 只收摘要请求的重试事件，收不到压缩结果；一次压缩可能发两次摘要请求；压缩容易切在一轮中间。
- `turn_end` 的 `entries` 是整体替换，忘了展开 `event.entries` 会悄悄丢掉前面扩展的条目。
- `tool_call` 的拦截文字加前缀、缺省 `blocked by extension`，`before_tool_execution` 原样用 `reason`、缺省 `Tool call blocked by extension`；一个 `reason` 可选、一个必填。
- `ctx.writer`、`ctx.tasks` 类型上可选，每处都得判空；工具上的 `risk` 字段由三个包各自用声明合并加上，只导入内核的文件里写它是类型错误。
- `scriptedTransport` 的回复函数里断言失败会被当成一次请求失败，测试照样通过；它表达不了 `stopReason: "length"`。
- `childAgents()` 建出的子 Agent 默认不带审批、压缩、重试。
- 被隔离的处理器错误默认完全不可见（没装接收器时只进 `registry.unhandledErrors`）。
- 不带系统提示词时系统消息的 `content` 是空串，扩展加的内容要用 `getCurrentSystemPrompt(messages)` 才读得到。
- 两个扩展注册同名命令时，先注册的也被改名成 `名字:1`。

**包与发布（技术债 #72）**

- npm 上只有 10 个包（kernel、cli、ext-mcp、ext-mcp-http、ext-resources、ext-subagents、host-browser、host-node、host-rn、host-weapp），都是 2026-07-21 的 0.2.0；其余 17 个从未发布。仓库的版本号也是 0.2.0，同号不同码；npm 上的 kernel 只有主入口。
- 包导出的是 `.ts` 源码，使用方的 tsconfig 被迫 `strict: true`、`allowImportingTsExtensions`、`noEmit`，否则内核自己的源码报错（实测）。
- CLI 的 `exports["."]` 指向 `main.ts`，运行时引入会直接启动 CLI。
- `host-ext` 的 `./ui` 入口不完整：`UiForm`、`UiFormResult` 只从主入口导出，`bracketDialogs` 只在 `./ui`。
- 从克隆安装后做类型检查，`ext-mcp` 和 `ext-lsp` 的源码报 `cross-spawn` 缺声明。
- `ext-compaction`、`ext-mcp-http` 主入口导出过多（约 60 和约 90 个名字）；`ext-compaction` 一个包里有三个扩展，其中两个互斥。
- MCP 客户端自报版本写死 `"0.4.0"`。
- `ext-subagents` 标称纯 ES，却直接用全局 `AbortController`（`index.ts:622`）；`BrowserMemoryFileSystem` 直接用全局 `TextEncoder`（`memory-fs.ts:95,145`）。
- `createHttpMcpExtension()` 只有 4 个选项，没有协商、征询、根目录、OAuth（技术债 #56 的延伸）；MCP“用网址当客户端身份”留了接口没接通。

**模型协议（技术债 #73）**

- `isError` 在 OpenAI 两种协议下不传，模型只能靠文字判断工具失败。
- 只写 `ECONNRESET` 的错误不重试（重试的匹配里没有它），但它在备用模型那边算网络类失败。
- 配了备用模型后，主模型密钥失效（`auth`、`billing`）也会悄悄换模型。
- `Retry-After` 超过上限时的 `Server requested …` 文字只在已经重试过时出现，第一次失败就超限时用户看不到原因。
- `auto_retry_end(success)` 在重试的回答流完之后才到，排在那条 `assistant_message` 之前；不可重试的失败不发任何重试事件。
- Anthropic 通道估算输入量用的是过滤前的对话，包含已被丢弃的出错和取消回复。
- 小程序适配器发现不了迟到的非 2xx：通道读到 `[DONE]` 后停读（`host-weapp/src/weapp.ts:190-196`）。
- 浏览器示例页不显示请求失败。

**CLI 的行为（技术债 #74）**

常驻服务与同进程运行不一致：

- `TAU_MODEL`：连常驻服务的 TUI 和 ACP 把它当 `-m`，且优先于会话上次的模型；同进程运行时忽略。
- 常驻服务下 `--session <文件路径>` 和接回已加载的会话都不应用 `-m`、`--permission-mode`，没有提示。
- 常驻服务里的会话，审计入口一律记 `repl`、`user`。
- `--mode acp` 走常驻服务与自己进程运行时工具集不同。
- 连常驻服务的 TUI 看不到启动时的 `mcp:`、`lsp:`、权限诊断，它们只进 `~/.tau/daemon/serve.log`。
- `tau mcp list` 用终端的环境展开 `${VAR}`，会话用服务启动时的环境；`/mcp reconnect` 不重读 `mcp.json`；`tau mcp list --check` 不带 OAuth 令牌。
- `tau serve remote on|off` 重启服务时丢掉原来的启动选项。
- 常驻服务里状态栏的 `provider` 不随会话实际模型变；`afterSeq` 分不清会话是否被重新加载过。
- ACP `session/close` 在还有排队的 `session/prompt` 时无条件中断当前这一轮。
- `TauClient` 的 `resumeThread()`、`readThread()` 没有 `cwd` 参数。

悄悄被忽略的输入：

- 项目设置的 `loopDetection`；HTTP 钩子的 `async: true`；`PermissionRequest` 的顶层 `decision: "block"`；子代理定义里写错的 `mode`、`isolation`、`background`；`tau audit --since=7d`；`--mode rpc` 下的 `-p`；设置里类型不对的键；不受信任目录里的 `.tau/lsp.json`；RPC 的数字 id。
- 子代理定义的 `model` 写 `provider/id` 不换服务，原样当模型 id 发出。
- 技能 frontmatter 不支持多行 YAML 且不报错；提示词模板的 `argument-hint` 解析了没有地方用；钩子的 `statusMessage` 同样。
- `--skill path/SKILL.md` 必然因默认名 `SKILL` 校验失败。
- 提示词模板和 TUI 内置命令重名时被静默遮住。
- `-c` 在当前目录没有会话时静默开新会话；`--no-session` 与 `-c`、`--session` 同用时 TUI 仍恢复并继续写原会话，`-p` 和 REPL 忽略恢复参数。
- 只有 `.tau/agents/` 的项目加载不到项目级子代理（信任清单不含它）；`.pi/settings.json` 在信任清单里但没有代码读；信任询问沿上级找 `.agents/skills` 到文件系统根，加载只到 Git 仓库根。
- 用设置的 `defaultMode` 进入 `read-only` 时，`monitor` 和 worktree 工具仍会注册；无界面会话 `/reload` 后新加的 `PermissionRequest` 钩子可能不生效（`hooks-extension.ts:426`）。
- `--extension` 给目录时每个 `.ts` 都被当成扩展，共用的模块会报 `must default-export`。
- 恢复会话后子代理的名字不可用，只能按 `sub-N` 找；`exit_worktree` 带 `discard_changes: true` 时 worktree 干净也要确认。
- `ext-lsp` 只跟踪 `write` 和 `edit` 的结果，不含 `apply_patch`。

帮助文字与行为不符：

- `--help` 说 `read-only` 只注册 `read`，实际还有 `grep`、`find`、`ls`。
- `/mode` 和 ACP 对 `bypass` 的描述写 `policy rules included`，实测 `deny` 仍拒绝、`ask` 仍询问。
- `--help` 说 `TAU_MAX_TOKENS` 默认 8192，Claude 3.7 和 4 以后默认 32000。
- `--help` 说 `models.json` 的格式见 README，README 里已经没有；帮助文字里的文档路径是 `docs/zh/cli/…`，P120 改成网站地址。
- `--help` 缺 `tau serve --remote`、`tau serve pair --json`。
- `tau audit --help` 列着已不产生记录的选项和取值（`--schedule`、`--channel`、`user_session`）。
- `--mode rpc` 多余参数的提示、`--listen` 不认识的地址提示 `WebSocket comes later`，都已过时。
- `tau credentials --help` 说 headers 可用 `${cred:}`，但 `models.json` 里的 `"Bearer ${cred:x}"` 原样发出。
- 密钥打码的标签写死中文。
- 没有办法在别的目录运行仓库里的当前版本（`npm run tau` 的工作目录固定在仓库根）。

**没有验证的文档陈述**

- `cli/settings.md` 的“`tui.notify: off` 同时关掉 `push_notification`”在常驻服务下可能不成立。
- Zed 的 `agent_servers` 配置键名仓库里无可对照。
- Node 22.19 上不写 `"type": "module"` 的行为、是否打印 `ExperimentalWarning`，本机只有 Node 24。
- React Native、微信小程序页面里的接法没有在真机或真实工程里运行；远程设备、Zed 互操作、Windows 命名管道监听没有实测。
- 文档里的输出块是从样本输出里摘的，没有机器检查，示例输出变了会漂移。

### 验证

提交前在本机（Windows，Node 24.18.1）跑的结果：

- `npm run check` 通过：格式与静态检查 702 个文件；类型检查 29 个工程；纯度、结构、依赖钉死、shrinkwrap；文档链接 2,456 个（305 份 Markdown）全部能解析；316 个带标记的代码块与源文件一致；164 份读者文档里没有阶段号；双语 60 页结构一致。
- `npm test`：2,265 项，2,261 通过，4 跳过，0 失败。
- `npm run smoke:examples`：25 个入口全部通过。
- `smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:weapp`、`smoke:pack` 通过；`smoke:browser:runtime` 用 Edge 通过。
- 全程没有向真实模型发请求。

验收清单里“易用性任务不读源码能做完”这一条，本阶段只做到“摩擦记录逐条对到页面”，真正的验证是 P120 的复测。

