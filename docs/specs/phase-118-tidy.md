# Phase 118：按"它是什么"整理仓库 规格书

> 状态：已完成（2026-12-15）。用户确认：「可以，到时候你直接开，去做吧」
> 对应 roadmap 阶段：Phase 118

## 目标

仓库里的东西现在多按"哪个阶段做的"组织：244 个测试文件里 142 个用阶段号命名，`docs/` 顶层把使用文档、评审稿、实验报告并排放着。外人打开仓库看到的是施工记录，找不到该从哪读，也找不到某个行为的测试在哪。

本阶段不改任何运行时行为，只改名字、位置和检查脚本，让读者按主题就能找到东西，并给 P119 的文档工作准备好链接检查。

## 参照

| 来源 | 读后结论 |
|---|---|
| 仓库现有约定 `docs/archive/<日期>/` | 已有五批归档按日期放在这里（最近一批 `2026-12-09`）。过程稿沿用这个位置，不另建 `docs/history/` |
| Astra 6.3 的仓库核查（2026-12-15） | `kernel.md` 源码地图的统计停在旧提交；README 与 `kernel.md` 对"三种接入方式"数的不是同一组东西；根 `package.json` 手写 27 个包路径；两个同名的 `baseline.mjs` |

## 接口草案

不涉及运行时接口。脚本入口的变化：

```jsonc
// package.json
"test": "node --test \"packages/*/test/*.test.ts\"",
"check:types": "node scripts/check-types.mjs",   // 发现 packages/*/tsconfig.json、tsconfig.test.json 和 examples/tsconfig.json，逐个跑 tsc
"check:docs": "node scripts/check-doc-links.mjs" // 并入 npm run check
```

`check-doc-links.mjs`：扫描仓库里受版本管理的 `.md`，每个相对链接指向的文件必须存在；指向 `.md` 且带锚点的，锚点必须是目标文件里某个标题按 GitHub 规则生成的 id。外部链接不检查。`docs/archive/` 和 `docs/specs/` 里的历史文档只检查文件是否存在，不检查锚点。

## 数据/格式

不涉及。

## 范围内

1. **过程稿归档**。挪进 `docs/archive/2026-12-15/`：`microkernel.md`、`p94-validation.md`、`kernel-review-p100.md`、`kernel-review-p102.md`、`kernel-lab-p104.md`、`kernel-design-p106.md`。全仓库指向它们的链接同步改。`docs/specs/`、`decisions.md`、`roadmap.md`、`CHANGELOG.md` 位置不动。
2. **测试文件按主题命名**。142 个阶段号命名的测试文件改名（映射表先拟好再执行，用 `git mv` 保留历史），同目录里按阶段号命名的辅助文件一并改。全仓库按文件名引用它们的地方同步改，包括历史文档里的链接。文件内容不动，测试标题里的阶段号不动。
3. **脚本从工作区发现包**。`npm test` 改用通配；`check:types` 改成发现式脚本。两者覆盖的文件集合必须和改之前一致。
4. **文档链接检查进门禁**。新增 `check:docs`，先把现存的断链修完再接进 `npm run check`。
5. **修已知的文档错误**。
   - `kernel.md` 的"源码地图"：删掉以旧提交为准的手写文件数和行数，文件与职责以 `architecture.md` 的代码地图为唯一出处，`kernel.md` 只保留按职责分组的导读并链接过去。
   - README 与 `kernel.md` 统一"接入方式"的说法：内核包有三种入口（轻量循环、默认 `Agent`、自选部件）；装配包是在默认 `Agent` 之上的标准组合，不算第四种入口。
6. **同名脚本改名**。`scripts/review/baseline.mjs`（量内核）改成 `scripts/review/kernel-baseline.mjs`，引用处同步。

## 范围外（明确不做，防蔓延）

- 源码注释里的阶段号（两千多处）。对维护者有追溯价值，改动面大，这一轮不动。
- 测试文件的合并、拆分和内容修改。
- `architecture.md`、`kernel.md` 等读者文档去阶段号、改结构、双语化（P119）。
- 拆包、并包、删包。
- 仓库之外的东西（上级目录里 Codex 留下的日志和工作树）。

## 验收清单

- [x] 改名前后 `npm test` 的测试总数、通过数、跳过数一致（以 P117 完成时的数字为准）
- [x] `packages/*/test/` 下不再有以阶段号命名的文件：`ls packages/*/test | grep -E '^(tui-)?p[0-9]'` 无输出
- [x] `check:types` 新旧两种写法覆盖的 tsconfig 集合一致（脚本打印清单，逐项对照）
- [x] `npm run check:docs` 零断链，并已接进 `npm run check`
- [x] `docs/` 顶层不再有评审稿、实验报告、验证报告
- [x] DoD 通用项（见 development.md）

## 风险与开放问题

- 改名会让 `git blame` 和按文件名搜索历史多一步（`git log --follow`）。用 `git mv` 且不同时改内容，保证 git 能识别为重命名。
- 历史文档（规格书、更新日志）里有两百多处按旧文件名的引用，全部机械替换。替换只动文件名，不动上下文文字。
- Windows 上 `node --test` 的通配由 Node 自己展开（引号内），三个 CI 环境都要确认测试数一致。

## 实施记录

2026-12-15 完成。

- **过程稿归档**：6 份挪进 `docs/archive/2026-12-15/`，双向共改写 89 处链接（指向它们的，和它们自己往外指的）。`docs/` 顶层剩 21 份文档。
- **测试改名**：143 个测试文件（规格书写的 142 个，另有一个 `anthropic-p48.test.ts` 不符合当初的匹配规则）和 2 个夹具目录（`test-fixtures/p94` 改为 `mini-agent`，`test-fixtures/p112` 改为 `loop-host`）。新名字由一个子代理读每个文件的内容后拟定，映射表经脚本校验（同目录无重名、不和现有文件冲突）。全仓库 72 个文件里的 182 处引用同步改掉。`test-fixtures/tau-p68-session.jsonl` 没改，那里的 p68 是会话格式的版本标记。
- **没有机械替换的引用**：历史规格书和少数测试注释里有 16 个裸文件名（如 `p40.test.ts`）在多个包里重名，无法判断指的是哪一个，保持原样。它们都不是链接。
- **脚本**：`npm test` 改用通配；`check:types` 由 `scripts/check-types.mjs` 发现 29 个工程，和原来手写的清单逐项相同；`scripts/check-doc-links.mjs` 接进 `npm run check`，现在检查 150 份 Markdown 里的 529 个相对链接。接入前修了 5 处断链（`rpc.md` 指向仓库外的 pi 文档，两份规格书指向已删除的 `test-fixtures/p111/`）。
- **文档错误**：`kernel.md` 的源码地图去掉以旧提交为准的文件数和行数，改成按职责分组的阅读入口，文件职责以 `architecture.md` 的代码地图为准。两份 README 改成“内核包有三种入口，装配包是默认 Agent 之上的标准组合”。
- **同名脚本**：`scripts/review/baseline.mjs` 改名 `kernel-baseline.mjs`。

### 验证

| 项目 | 结果 |
|---|---|
| `npm run check` | 通过，含新接入的 `check:docs` |
| `npm test`（新写法，Windows，Node 24.18.1） | 2,215 项，2,211 通过，4 跳过，0 失败，和 P117 完成时一致 |
| 冒烟 | `smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:weapp`、`smoke:browser:runtime`（Edge）、`smoke:pack` 本机通过 |

### 与规格书的偏差

- **归档位置**：最初向用户说的是 `docs/history/`，查到仓库已有 `docs/archive/<日期>/` 的约定后改用它，已告知用户。
- **链接检查不查归档目录**：`docs/archive/` 和根目录的 `archive/` 是挪出原位的快照，里面有 149 处因搬动而失效的链接，属于历史状态，不修也不查。规格书原写“只检查文件是否存在”。
- **改名后有一处脚本没覆盖到**：`loop-contract.test.ts` 用 `join(ROOT, test-fixtures, p94, mini.ts)` 分段拼路径，文本替换找不到，第一次全量测试因此失败 1 项，改掉后通过。
- **顺手修的**：`ext-subagents` 的两个测试文件各要约 120 秒才退出（通道默认的 120 秒停顿超时配上测试里不可取消的定时器），给测试用的通道配置加 `stallTimeoutMs: 0` 后各 1 秒。本机全量测试从约 250 秒降到约 87 秒（两次并发设置不同，不能全算在这一处上）。
