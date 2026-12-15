# tau 复盘（2026-10-23，P52）

> 范围与方法见 [P52 规格书](../../specs/phase-52-retrospective.md)。这一阶段不改代码，只记录；后续做什么由用户从文末的候选里选。每条结论后面是它的出处，数据怎么得出的见附录。

## 一页概览

**现在是什么**：19 个包，源码约 70000 行、测试约 39700 行；其中 CLI 30100 行（TUI 占 15000），内核 15500 行。npm 上停在 2026-07-21 的 0.2.0。功能面已接近 Claude Code 的日常子集（MCP、LSP、钩子、子 agent、worktree、后台命令、定时、记忆……），参照的 pi（v1.4.0）与 Claude Code（2.1.308，最新 2.1.309）都是最新的。工程纪律在：纯度门禁、结构门禁、1372 个测试（覆盖率约九成）、38 个 TUI 冒烟场景、CI 自 P46 起全绿。

**最大的五个问题**：

1. **做得多，用得少，验证欠得多。** 真实会话 20 个、每个中位 1 轮，最近一次真实使用是 10-20；P34 之后加的功能几乎没有被真实用过。P34–P49 的真机验收 16 个阶段都没做。真端点验收屡次查出潜伏了好几个阶段的 bug，说明没被查出来的同类问题大概率还有。
2. **定位漂移。** 立项与主线计划都是「内核为主、产品层搁置」；P21 之后九天里 CLI 从 3400 行涨到 30100 行，内核从 6000 行涨到 15500 行，新增的内核代码多半是为 CLI 功能服务的。纯度门禁守住了「运行时无关」，但「内核项目」已经名不副实。
3. **发布停在三个月前。** 8 个包从没发过（技术债 #13 只登记了 4 个），已发的 11 个都是 0.2.0；`[Unreleased]` 有 1423 行。没有外部用户，也就没有外部反馈。
4. **节奏太快的痕迹。** 九天 32 个阶段、每天 21–34 个提交；CI 99 次运行失败 15 次（12 次在 P22–P45）；P35、P37、P39–P41 的验收清单基本没勾；P50 复查又查出 architecture.md 七处错；文档和给模型的提示里写着并不存在的 `--resume` 参数。
5. **依赖与安全。** `npm audit` 有 4 个高危：飞书 SDK 带进的 axios、follow-redirects 在已有的 ext-feishu、channel-feishu 依赖里；MCP SDK 只是开发依赖。TUI 的 Ink 落后三个大版本（5 → 8），React 18 → 19。

**建议先做**：停下加功能，先用起来、把真机验收补上（候选 A）；接着就定位和发布各做一个决定（候选 B、C）。52f 的 TUI 摘出若要做，先定接缝（候选 D）。

## 52a 定位与范围

| 发现 | 证据 | 影响 | 建议 | 优先级 |
|---|---|---|---|---|
| 实际使用极少：155 个会话文件里 135 个是测试留下的临时目录；真实会话 20 个（`D:\shidonglong`），每个中位 1 轮、最多 20 轮；日期集中在 08-24、08-28、10-14、10-17、10-19；审计账本只有 10-19、10-20 两天，36 轮。用户：「还没怎么使用」 | 附录 A | 功能的价值、交互的毛病都没有经过真实使用检验 | 先用 tau 做一段真实工作（候选 A） | 高 |
| 真实用过的工具只有 bash（会话 161 次、审计 45 次）、write、read、todo_write，加上早期的 task、send_to_feishu、web_fetch 各几次；MCP、LSP、记忆、钩子、后台命令、定时、worktree、codemode、tool_search、`ask_user` 没有真实使用记录 | 附录 A | P35 之后的大部分功能只被测试和验收脚本跑过 | 真机验收优先覆盖这些 | 高 |
| 定位：D1–D12 与主线计划（2026-10-14）是「内核为主线，产品层搁置」；P25 用户改为先重写 TUI，P26 之后一路照 Claude Code 补产品功能 | `agent-mainline-plan`、roadmap 已完成阶段表 | 「运行时无关的 coding agent 内核」这个卖点和现在的工作重心对不上；README 的第一句仍是内核 | 明确一次：tau 是「内核 + 参考 CLI」，还是正式承认是产品（候选 B） | 中 |
| 规模：P21 前（10-15）CLI 3391 行、内核 6068 行；现在 CLI 30133（TUI 14980）、内核 15537；文档 3001 → 14997 行 | 附录 B | 维护面翻了几倍，一个人加一个助手维护 | 结构门禁已防继续长；更重要的是决定哪些不再维护 | 中 |
| 内核新增的大头里，为 CLI 功能服务的不少：`permission-rules.ts` 1017 行（Claude Code 规则）、`powershell-command.ts` 268、`ui-form.ts` 245、`coding-tools.ts` +569（PowerShell、后台转前台、`allow_large`）、`tool-state.ts`、`subagent-spawn.ts` 里 worktree 隔离用的 `toolOverrides`/`capabilities` | `git diff --numstat 75a9f24 HEAD -- packages/kernel/src` | 都是纯 ES、过纯度门禁，运行时无关没破；但内核的 API 面因产品功能变宽 | 记录即可；若定位回到内核，可考虑把规则引擎等挪到独立包 | 低 |
| 运行时无关仍成立：纯度门禁覆盖内核与 6 个纯包；QuickJS、QuickJS MCP、浏览器 bundle 与运行、小程序 bundle 冒烟都通过 | P51 验收 | — | 保持 | — |
| 搁置与示例的包仍在主线上：网关、两个渠道包、ext-feishu、Flutter/RN/小程序示例。网关的 e2e 是全量测试里最慢的一组（24.5 秒）；每个阶段都要为网关关掉新功能（`legacy` 配置、`withoutP40Keys`、钩子的旧格式） | 测试日志；settings.ts、hooks.ts | 维护成本持续，收益为零（搁置） | 决定归档、拆仓或保留（候选 B） | 中 |

## 52b 代码健康

| 发现 | 证据 | 影响 | 建议 | 优先级 |
|---|---|---|---|---|
| 没有 `TODO`/`FIXME`/`HACK` 标记 | 附录 C | 好处是干净；坏处是已知的权宜之计没有就地标记，只能靠技术债表 | 已知的绕过写进技术债表（本次已补几条） | 低 |
| 约 70 个函数名在多个文件里各自实现：内核里两份 `globToRegExp`（permission-rules、search-tools）、四份 `escapeRegExp`、四份 `firstLine`、CLI 里四份 `git()` 调用包装、`readGitBranch` 在 controller.ts 与 git-paths.ts 各一份、`installExitHook` 三份、`killProcessTree` 两份、`parseFrontmatter` 两份；anthropic 与 openai 的几个线格式函数同名是协议各一份，属正常 | 附录 C | 修一处漏一处；行为可能已有细微差异 | 清理阶段合并同包内的重复（跨包的先不动） | 低 |
| 约 230 个导出只在本文件里用（多余的 `export`）；真正没人用的只有 channel-weixin 的 4 个类型与 `commands.ts` 的 `builtinCommands` | 附录 C | 噪音，误导「这是接口」 | 清理时去掉 | 低 |
| 9 处空 `catch {}`、32 处 `as unknown as`/`as any`（最多在 ext-mcp-http client.ts 6 处、ext-feishu 5 处） | 附录 C | 吞掉的错误不好查 | 逐处看一遍，该记日志的记 | 低 |
| 结构：P51 之后 TUI 各部分与命令表都只收窄接口，内核一份 `AgentInternals`，结构门禁守行数与依赖方向；离上限最近的是 agent.ts 2457/2500、controller.ts 1490/1500、commands.ts 1487/1500、extensions.ts 2338/2350 | `npm run check:structure` | 下一个往这几个文件加东西的功能就会撞线 | 撞线时按 D54 先拆 | 中 |

## 52c 测试与验证

| 发现 | 证据 | 影响 | 建议 | 优先级 |
|---|---|---|---|---|
| 1372 个测试，1367 通过、5 跳过（都是 Windows 上做不了的信号、文件权限、无 PowerShell 场景，CI Linux 跑）；全量约 147 秒 | 测试日志 | — | 保持 | — |
| 覆盖率（Node 自带、按代码块，偏高）：总体约 92%；内核 98%、CLI 90%、ext-feishu 67%、host-node 84%。低的文件：inline 界面的 `tui/app.ts` 44%（smoke 覆盖但不计入）、`tool-commands.ts` 51%（`tau credentials`/`mcp`/`audit`）、ext-feishu 两个文件 56%、67%、EXIF 方向 28% | 附录 D | `tau credentials`/`mcp`/`audit` 子命令几乎靠手测 | 给子命令补 e2e（随清理阶段） | 中 |
| 最慢的测试组：网关 e2e 24.5 秒、P46c 24 秒、P41b 16.8 秒、P40c 15.7 秒、P37d 13.8 秒 | 测试日志 | 都是起 CLI 子进程的 e2e | 若网关归档，最慢的一组随之移走 | 低 |
| 两个偶发失败（p41、tui-p38）原因没查到，P50 加了诊断与更宽的等待 | P50 实施记录 | 再出现时能看到原因 | 观察 | 低 |
| **真机验收欠 16 个阶段（P34–P49）**：P35、P37 的验收清单各列了 14、20 条手工场景，都没勾；P34、P36、P38 各 1 条；P39–P49 的规格书写着「真机验收待用户执行」 | 各规格书验收清单 | 自动化测不到的交互（输入法、真实终端、Windows Terminal 按键、剪贴板、桌面通知、MCP 网页登录）完全没人试过 | 合并成一份真机验收清单，按功能分组，一次走完（候选 A） | 高 |
| 真端点验收的命中率很高：P31（定时检查每次都要审批）、P36（工具结果图片）、P40（smoke 抓到 TDZ）、P46（隔离的子 agent 继承了父会话的 PowerShell 与 monitor）、P47（P24 起就有的 SSE 崩溃、启动等待残留 10 秒）、P48（P41 起 rpc 启动遇信任问题就挂住）、P46（P25 起 REPL 退出码 13）——多个是潜伏了好几个阶段的 bug | 各规格书实施记录 | 单元测试与 mock e2e 抓不到的，真实使用能抓到；没有真实使用就意味着还有 | 真实使用 + 真机验收（候选 A） | 高 |
| 没实测过的路径：`web_search`（没有搜索密钥）、Flutter iOS、RN Android、飞书（渠道与扩展）、网关真机（P30/P31 之后）、Anthropic 官方端点（只经网关测过）；真端点只有 DeepSeek | 规格书、记忆 | 「支持」只是代码就位 | 文档里标清「未实测」 | 中 |

## 52d 依赖、发布与外部对照

| 发现 | 证据 | 影响 | 建议 | 优先级 |
|---|---|---|---|---|
| `npm audit` 4 个高危：`@larksuiteoapi/node-sdk`（直接依赖，经 axios、follow-redirects：NO_PROXY 绕过致 SSRF、原型污染认证绕过、跨域不清凭据头）；`@modelcontextprotocol/sdk`（只是根目录开发依赖，Flutter 示例服务器与测试用） | `npm audit --json` | ext-feishu、channel-feishu 的使用者会装上有漏洞的 axios；MCP SDK 不进发布物 | 发布前升级飞书 SDK 或锁定修复版的 axios（候选 C） | 中 |
| Ink 5.2.1（最新 8.0.0）、React 18.3（19.3）、string-width 7（8）、wrap-ansi 9（10）、highlight.js 10.7（11，pi 同版本，属有意）；TypeScript 5.9（7.0 是原生实现、没有 tsserver，P45 已知，不跟） | `npm outdated` | Ink 跨三个大版本，越晚升越难；TUI 的 `wrap.ts` 是 wrap-ansi 9 的逐字节移植 | 单独一个阶段升级 Ink/React，跑全部 smoke（候选 E） | 中低 |
| 发布：11 个包在 npm 上是 0.2.0（2026-07-21）；ext-codemode、ext-lsp、ext-tool-search、ext-web、ext-feishu、gateway、channel-weixin、channel-feishu 从没发过；`[Unreleased]` 1423 行，其中破坏性变更 45 条，集中在 P21–P26（P23 一个阶段 19 条） | `npm view`、CHANGELOG | 「发布工程」做好了但两次推迟；npm 上的 `tau` 是三个月前的东西 | 发 0.4.0，或明确「不对外发布」并在 README 写明（候选 C） | 中 |
| 外部参照没有落后：pi 上游最新 tag 就是 v1.4.0；Claude Code 最新 2.1.309，P49 照的是 2.1.308 | `git ls-remote`、`npm view` | — | 保持 | — |

## 52e 文档与流程

| 发现 | 证据 | 影响 | 建议 | 优先级 |
|---|---|---|---|---|
| 节奏：P21–P51 九天 32 个阶段；10-16 至 10-23 每天 21–34 个提交；修复类提交 30 个；P50 一个阶段 21 个提交 | `git log` | 规格书写得快、确认得快，验收集中在自动化；问题在后续阶段才暴露 | 下一个功能阶段之前先补验收；一个阶段只做一件事 | 高 |
| CI：99 次运行 15 次失败、1 次取消；P22–P45 失败 12 次，多是 Windows 本地过、Linux CI 才暴露（路径长度导致的折行、后台子进程 unref 后测试提前结束、pack smoke 漏复制新模块、Ink 在 CI 环境变量下不渲染）；P46 起全绿 | `gh run list` | 本地与 CI 的差异已被逐个补上 | 保持；新的平台相关代码先想 Linux | 低 |
| 验收清单的执行不一致：P35、P37、P39、P40、P41 的清单基本没勾（实施记录写着完成），P42 起才逐项勾；P50 曾把没达到的项勾上，复查时改回 | 各规格书 | 规格书的「已完成」不等于清单逐项过 | DoD 加一条：清单与实施记录对得上才算完成；本次不倒补勾选（避免没核实就勾） | 中 |
| 文档与代码不一致还会出现：P50 复查查出 architecture.md 七处错；这次又查出 subagents.md、worktrees.md 写着不存在的 `--resume`（已改为 `--continue`、`--session` 或 TUI 的 `/resume`）；D47 与 `loop.ts` 给模型的说明里也写着 `--resume`（D47 是历史记录不改，代码里的提示留给后续） | 本阶段的扫描 | 模型会照提示建议用户用一个不存在的参数 | 后续阶段二选一：照 pi 加 `-r/--resume`，或改掉提示文字 | 中 |
| 技术债表逐条：#9、#10 仍成立，属设计取舍；#13 登记过时（实为 8 个包未发，见上）；#18 仍成立；#19、#20 依附于搁置的网关 | roadmap 技术债表 | 表不可信就没人看 | 本次已更新 #13，新增 #24–#28 | — |

## 52f 对照 yo-agent 的 TUI

yo-agent 最后一次提交是 2026-10-14，tau 的 TUI 在 P25（10-17）照它的 `packages/surface-cli` 重写，所以 yo-agent 的 TUI 就是 tau 起步时的样子。yo-agent 的 TUI 约 4000 行，tau 现在约 15000 行。

### yo-agent 有、tau 没有的

| 功能 | yo-agent 里的位置 | 依赖 yo-agent 特有的运行时吗 | 评估 |
|---|---|---|---|
| 子 agent 任务面板的详情：运行中选中一个子 agent，看它事件流的最后 18 行 | `src/tui/tasks.ts`、`src/tui/render/tasks.ts`，经 `TuiKernel.events.read(childId)` | 需要能读子会话的事件；tau 有 P46 的子 agent 记录文件，可以实现 | tau 的 `/tasks` 对子 agent 只显示状态与最后结果，进度只在对话里逐行显示。真实缺口 |
| 启动参数 `--resume [id]`（不带 id 打开会话选择器）、`-r` | `apps/yo-agent/src/args.ts:121` | 否 | tau 只有 `--continue`、`--session <文件>` 和 TUI 内的 `/resume`；pi 也有 `-r/--resume`。而且 tau 的文档和提示里已经在说 `--resume`（见 52e）。真实缺口 |
| `/cwd` 显示工作目录 | `src/tui/commands.ts:375` | 否 | tau 在状态栏和 `/session` 里显示；价值低 |
| `ci` 权限档位（无人值守，待审操作一律拒绝） | `src/tui/commands.ts` 的 `ALL_MODES` | 是（yo-agent 内核的档位） | tau 无界面运行时没有审批者，效果相同；不需要 |
| Plan 区块（协议里的 Plan 事件） | `src/tui/model.ts:416` | 是 | tau 没有计划模式（P35 用户裁决不做）；不算缺口 |
| 演示态提示（FakeProvider 时状态栏醒目标出） | `CliAppProps.demo` | 是 | 不需要 |

两边都有、做法相同的：Shift+Tab 循环档位、审批面板与 1–9 数字键、「拒绝并告诉它怎么做」（yo-agent 叫引导输入）、轮中排队与插话、todo 区块、Ctrl+O 展开、输入历史、`@` 补全、粘贴折叠、markdown、diff、按工具的视图、`/resume` 回放、`/fork`、`/tree`。

### tau 有、yo-agent 没有的

大类：全屏模式（鼠标、拖选复制、Ctrl+F 搜索、只重画变化的行）；32 个内置命令对 16 个（`/btw`、`/diff`、`/handoff`、`/export`、`/import`、树形 `/tree`、`/keybindings`、`/hotkeys`、`/settings`、`/context`、`/usage` 等），外加扩展命令（`/todos`、`/memory`、`/agents`、`/tasks`、`/skills`、`/mcp`、`/lsp`、`/permissions`、`/loop` 等）；扩展的界面面（widget、消息与条目渲染器、快捷键、页眉页脚、表单、多选）；按键协议（kitty、Windows Terminal 的 win32-input-mode）与 `keybindings.json`；图片与文件粘贴；会话标题；自定义状态栏；桌面通知与 OSC 7501；后台命令与 Ctrl+B；LSP 诊断块；MCP 表单与网页登录。

### 把 tau 的 TUI 摘出来覆盖 yo-agent：可行性

**两边的根本差别在接缝**。yo-agent 的 TUI 只依赖一个窄接口 `TuiKernel`（`src/tui/types.ts`）：订阅带游标的事件流、带幂等键提交输入、对审批请求做决定，外加十几个可选接缝（切模型、切档位、压缩、列会话、恢复、分叉、读事件），缺省时对应功能降级——所以它天然可替换。tau 的 TUI 直接拿着 tau 的对象：

| 依赖 | 数量 | 内容 |
|---|---|---|
| 内核导入 | 44 个名字 | `Agent` 类本身、`ExtensionRegistry`、会话类（`JsonlSessionRepo`、`restoreSession`、`SessionRecorder`）、表单函数、各种类型 |
| `Agent` 的方法与属性 | 24 个 | `prompt`（拉取它的事件生成器）、`steer`、`followUp`、`compact`、`navigateTo`、`askAside`、`setModel`、`setUi`、`extensionContext`、`messages`、用量与上下文…… |
| 扩展注册表的成员 | 20 个 | 命令、widget、快捷键、渲染器、页眉页脚，以及 `runSessionBeforeSwitch`、`notifySessionStart`、`runModelSelectBefore` 等钩子的触发 |
| main.ts 交给 TUI 的选项 | 30 个 | `buildAgent`、`resolveModelSwitch`、`sessionRepo`、`saveSetting`、`saveTrust`、`reloadExtensions`…… |
| CLI 根目录模块 | 9 个 | 会话标题、handoff、未提交改动检查、git 路径、`/diff` 数据、状态栏输入、打开链接、push 通知、设置 |

而且两边驱动方式相反：tau 的 TUI 调 `agent.prompt()` 拉事件，yo-agent 的内核是订阅事件流、审批作为事件发出再回调决定；事件形状也不同（tau 的 `AgentEvent` 对 yo-agent 的 `EventEnvelope`）。

**接缝建议**：照 yo-agent 的 `TuiKernel` 的思路给 tau 的 TUI 定一个 `TuiBackend`：会话（列出、打开、新建、分叉、树与标签）、运行（提交、插话、排队、中止、压缩、跳转）、状态（消息、用量、上下文、模型、思考、档位、工具）、事件订阅（统一的事件形状）、反向的界面请求（审批、选择、输入、表单）、可选的扩展面（命令、widget、渲染器、快捷键、钩子通知）。tau 侧写一个基于 `Agent` + `ExtensionRegistry` 的实现，yo-agent 侧写一个基于 `TuiKernel` 的适配；CLI 根目录那 9 个模块改成经选项注入。工作量大，是一个多步阶段。

**另一条路**：yo-agent 按主线计划已在收割模式、不再加阶段。如果目标只是「有一个最好的 TUI」，可以把 yo-agent 剩下的两个真实缺口（子 agent 详情、`--resume`）补进 tau，yo-agent 的界面不再维护，就不用做摘出。两条路怎么选取决于 yo-agent 还要不要作为独立产品存在。

## 后续阶段候选

| 候选 | 内容 | 收益 | 代价 | 建议先后 |
|---|---|---|---|---|
| A 用起来 + 真机验收 | 合并 P34–P49 的手工场景成一份清单，按功能分组；用 tau 做一段真实工作；把发现的问题修掉 | 最大：现在最缺的是真实使用的检验 | 需要用户的时间；修复量未知 | 1 |
| B 定位收敛 | 决定 tau 是「内核 + 参考 CLI」还是产品；搁置的网关、两个渠道包、ext-feishu、示例是归档、拆仓还是保留 | 维护面变小，最慢的测试与「为网关关掉新功能」随之消失 | 需要用户决定；拆仓要处理发布与 CI | 2（决定先做，执行可后） |
| C 发布或明确不发 | 发 0.4.0（含 8 个首发包、飞书 SDK 的安全升级、CHANGELOG 整理），或在 README 写明不对外发布 | 有外部用户才有外部反馈；或者至少不再挂着一个过时版本 | 发布要用户本人登录 npm、跑发布流程 | 3 |
| D TUI 摘出 | 照 `TuiBackend` 接缝把 tau 的 TUI 抽成包，再写 yo-agent 的适配；或走「另一条路」只补两个缺口 | 一个 TUI 两处用（若 yo-agent 继续存在） | 大；先定走哪条路 | 视 yo-agent 的去留 |
| E 依赖升级 | Ink 5 → 8、React 18 → 19，及相关的 string-width、wrap-ansi | 越早越便宜 | TUI 回归风险高，要跑全部 smoke 与真机 | A 之后 |
| F 代码清理 | 合并同包内的重复函数、去掉多余导出、补 `tau credentials`/`mcp`/`audit` 的 e2e、`--resume`（加参数或改提示） | 小而确定 | 小 | 随时，可并入 A 的修复 |

## 附录：数据怎么来的

脚本在本阶段的 scratchpad（不入库），方法如下，可照做复现：

- **A 使用痕迹**：遍历 `~/.tau/sessions/*/*.jsonl` 与 `~/.tau/audit/*.jsonl`，只数条目类型、工具名、模型、日期与目录（临时目录合并计数），不读内容。
- **B 规模**：`git diff --numstat <空树> <提交> -- packages/<包>/src` 累加新增行，取 2026-07-15、10-15、10-17、10-19、10-21、10-22、10-24 之前最后一个提交。
- **C 代码扫描**：TypeScript 源码里的 `export` 声明逐个查其他文件是否提到；同名顶层函数；`TODO|FIXME|HACK|XXX`；空 `catch`；`as unknown as`/`as any`。
- **D 覆盖率**：`node --test --experimental-test-coverage --test-coverage-include='packages/*/src/**' --test-reporter=lcov …`（与 `npm test` 同一组文件），按包汇总 lcov。
- **其他**：`npm outdated --workspaces`、`npm audit --json`、`npm view @yophon/tau-<包> version`、`git ls-remote --tags https://github.com/earendil-works/pi`、`npm view @anthropic-ai/claude-code version`、`gh run list --limit 200`、`git log --since=2026-10-15`；yo-agent 对照读 `packages/surface-cli/src/` 与 `apps/yo-agent/src/args.ts`；tau 的 TUI 依赖用 TypeScript 语法树统计 `packages/cli/src/tui/` 的内核导入与 `agent.*`、`extensions.*`、`options.*` 访问。
