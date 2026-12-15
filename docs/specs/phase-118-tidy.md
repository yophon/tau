# Phase 118：按"它是什么"整理仓库 规格书

> 状态：已确认（2026-12-15，用户：「可以，到时候你直接开，去做吧」）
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

- [ ] 改名前后 `npm test` 的测试总数、通过数、跳过数一致（以 P117 完成时的数字为准）
- [ ] `packages/*/test/` 下不再有以阶段号命名的文件：`ls packages/*/test | grep -E '^(tui-)?p[0-9]'` 无输出
- [ ] `check:types` 新旧两种写法覆盖的 tsconfig 集合一致（脚本打印清单，逐项对照）
- [ ] `npm run check:docs` 零断链，并已接进 `npm run check`
- [ ] `docs/` 顶层不再有评审稿、实验报告、验证报告
- [ ] DoD 通用项（见 development.md）

## 风险与开放问题

- 改名会让 `git blame` 和按文件名搜索历史多一步（`git log --follow`）。用 `git mv` 且不同时改内容，保证 git 能识别为重命名。
- 历史文档（规格书、更新日志）里有两百多处按旧文件名的引用，全部机械替换。替换只动文件名，不动上下文文字。
- Windows 上 `node --test` 的通配由 Node 自己展开（引号内），三个 CI 环境都要确认测试数一致。

## 实施记录

（完成后填写）
