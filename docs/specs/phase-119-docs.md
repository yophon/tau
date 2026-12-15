# Phase 119：按读者重写文档（中英双语） 规格书

> 状态：已确认（2026-12-15，用户：「继续文档和整理吧，中英都要有」「可以，到时候你直接开，去做吧」）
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

`migration.md` 的内容分进各页后删除，gopan 对照清单（第 8 节）挪到 `docs/archive/2026-12-15/`。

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

- [ ] `docs/` 顶层只剩 `zh/`、`en/`、`images/`、`specs/`、`archive/`、`decisions.md`、`roadmap.md`
- [ ] 页面清单里的每一页中英文都存在，`check-docs-i18n` 通过
- [ ] `check-doc-snippets` 通过；`npm run smoke:examples` 在本机和 CI 通过
- [ ] `check-doc-phase-refs` 通过
- [ ] `check:docs`（链接）通过
- [ ] 27 个包都有两份 README
- [ ] 易用性测试两份报告"摩擦记录"里的每一条，都能指出现在由哪一页解决（对照表写进实施记录）
- [ ] DoD 通用项（见 development.md）

## 风险与开放问题

- 篇幅大（约 50 页乘以两种语言，加 54 份 README）。按分组并行写，每组写完由主代理对着源码抽查事实，再统一译成英文。
- 迁移现有文档会让规格书和更新日志里的大量链接失效，全部机械替换，由链接检查兜底。
- 双语检查要求代码块逐字一致，代码注释因此只能用英文。

## 实施记录

（完成后填写）
