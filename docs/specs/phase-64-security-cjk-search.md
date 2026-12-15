# Phase 64：两个依赖的安全升级与 tool_search 的中文检索 规格书

> 状态：已完成（2026-12-09），已提交 `d7003e8`，push 后 CI 全绿。已确认（2026-12-09）。用户：「小阶段可以，fork去做」。实施记录见文末。
> 对应 roadmap 阶段：Phase 64。起因：项目停了约 40 天后重新盘点（2026-12-09），`npm audit` 报出 cross-spawn（严重）与 ws（高危）；对照 pi 1.5.0 的修复，发现 tau 的 `tool_search` 用中文查不到任何工具。用户同意把这三件做成一个小阶段。

## 目标

不加功能。修掉两个依赖的安全公告，让 `tool_search` 与 codemode 的 `searchTools()` 能用中文等不靠空格分词的文字检索：

1. `cross-spawn` 7.0.6 → 7.1.2（ext-mcp、ext-lsp）：GHSA-ghv9-86vm-4v8m（严重）、GHSA-m6qr-m48x-3xhh、GHSA-w3gc-668g-rf8f（高危），都是 Windows 上经 cmd.exe 启动 `.cmd`/`.bat` 时的命令或参数注入。
2. `ws` 8.22.0 → 8.23.0（cli）：GHSA-37g9-w4hg-h9qr（高危），对端狂发 Ping 又不读，自动回的 Pong 堆积到内存耗尽。
3. ext-tool-search 的分词：现在 `tokenize` 在小写之后按 `/[^a-z0-9]+/` 切，中文、日文、带重音的拉丁字母、西里尔字母等全部当成分隔符丢掉，`tool_search("搜索记录")` 一个工具也找不到。

## 参照

| 参照 | 读后结论 |
|---|---|
| 四条 GitHub 安全公告 | ws：8.23.0 起修复。cross-spawn：ghv9、m6qr 在 7.1.0 修复，w3gc 在 7.1.1 修复 |
| cross-spawn 7.1.0–7.1.2 的发布说明与 7.1.2 的 `lib/parse.js`、`lib/util/escape.js` | 7.1.2 修了 7.1.0 引入的回归：按名字在 PATH 里找到的批处理文件，`%~dp0` 变成当前目录（Gradle 这类靠它找自身文件的会坏；npm 生成的 `.cmd` 外壳也用 `%~dp0`）。所以取 7.1.2 而不是 7.1.1 |
| ws 8.23.0、8.23.1 的发布说明与 8.23.0 的 `lib/websocket-server.js` | 修复在 8.23.0：新选项 `maxPendingAutoPongs`，缺省 60，tau 不传选项即受保护。8.23.1 只是几处协议校验的加严，没有公告 |
| pi 1.5.0 changelog（#10816）与 pi v1.7.0 的 `coding-agent/src/extensions/tool-search/tool.ts` | pi 先 NFC 归一，把非字母数字（`\p{L}\p{M}\p{N}` 以外）换成空格，纯 ASCII 照旧按空格切，其余交给 `Intl.Segmenter` 按词切。tau 借鉴前两步；`Intl.Segmenter` 在 QuickJS 里没有（ext-tool-search 在纯度门禁里，要能在裸引擎跑），改用字符二元组（见下）。pi 同版对排序的改动（名字命中加权、整名命中加分）不在本阶段 |
| tau 现状 | ext-mcp 的 `StdioTransport`（`stdio.ts`）把 mcp.json 的 `command`、`args` 原样交给 cross-spawn；ext-lsp（`node.ts`）先用 `findExecutable` 在 PATH 里把 `command` 解析成文件路径，再交给 cross-spawn。ws 只在常驻服务的远程入口（`server/remote.ts`）用，`WebSocketServer` 不传 `maxPendingAutoPongs`；设备令牌在连上之后的 `initialize` 里才验，所以没配对的对端也能在验令牌前发 Ping |

## 设计

### 1. 依赖版本

- `packages/ext-mcp/package.json`、`packages/ext-lsp/package.json`：`cross-spawn` 7.1.2；`packages/cli/package.json`：`ws` 8.23.0。`npm install --ignore-scripts`，`npm run shrinkwrap:cli`。
- **两周规则**（development.md）：ws 8.23.0 是 2026-11-12 发的，已满两周，按常规规则取它（8.23.1 是 11-27，不满两周，也不含安全修复）。cross-spawn 7.1.0–7.1.2 都是 11-28、11-29 发的，不满两周，按安全例外取（同 P62h 的 undici）：修复 w3gc 的最早版本是 7.1.1，再取到修掉 7.1.0 回归的 7.1.2。

### 2. cross-spawn 7.1 在 Windows 上的行为变化（实测，Windows + Node 24，7.0.6 与 7.1.2 对比）

| 场景 | 7.0.6 | 7.1.2 |
|---|---|---|
| `command` 里带参数（`"node -e …"`、`"npx -y foo"`） | 经 cmd.exe 碰巧能跑 | 整串当成一个程序名，报 ENOENT（和 Linux、macOS 一样） |
| `command`、`args` 分开 | 能跑 | 能跑 |
| `.cmd` 外壳（路径带空格），参数含 `&`、`%PATH%`、`"`、`^` | `^` 被吃掉（`c^d` 变成 `cd`） | 原样到达 |
| `.cmd` 外壳，参数含换行 | 换行之后的部分丢掉（也是注入面） | 同步抛 `TypeError`（cmd.exe 无法安全转义换行） |
| PATH 里的 `npx` | 能跑 | 能跑 |

对 tau 的影响与处理：

- **ext-mcp**：mcp.json 里把参数写进 `command` 的配置，原来在 Windows 上碰巧能用，现在和其他系统一样连不上（服务器 offline）。Windows 上显示的原因是「MCP connection closed」：cmd.exe 起来了、找不到程序就退出，cross-spawn 的 ENOENT 走传输层的错误事件，cmd.exe 的「不是内部或外部命令」进了服务器的 stderr；这和以前 Windows 上任何找不到的命令一样（见技术债 #39）。文档（`docs/zh/cli/connectors.md`）的示例本来就是 `command` + `args`；在那里补一句「`command` 只写程序，参数放 `args`」。不替用户拆 `command`（拆了就要猜引号，这正是这次的漏洞）。
- 参数里带换行、要经 cmd.exe 启动（`.cmd`/`.bat` 或找不到的命令）时，`StdioTransport.start()` 因同步抛出的 `TypeError` 而失败，服务器 offline 并带上原因，不影响别的服务器。
- **ext-lsp**：`findExecutable` 已经要求 `command` 是 PATH 里的一个文件，带参数的写法本来就报「Executable not found」，不受影响；换行参数同上，启动失败时走现有的报错路径。
- 补测试（ext-mcp）：参数写进 `command` 的服务器 offline（所有平台）；Windows 上 `.cmd` 外壳收到的参数原样（含 `&`、`%PATH%`、`"`、`^`、空格）；Windows 上 `.cmd` 外壳的参数带换行时 offline、原因提到换行。

### 3. ws

- 不改代码：缺省的 `maxPendingAutoPongs: 60` 就挡住了这条攻击。

### 4. tool_search 的分词

`tokenize(text)` 签名与导出不变，ASCII 文字的结果与原来逐字相同。步骤：

1. `normalize("NFC")`（引擎没有 `String.prototype.normalize` 时跳过），所以 `café` 与 `café` 相同。
2. 照旧在 camelCase 边界插空格、转小写。
3. 按 `\p{L}\p{M}\p{N}` 以外的字符切成块（原来是 `[^a-z0-9]`；对 ASCII 两者等价，`_`、标点、空格照旧是分隔符）。
4. 块里不靠空格分词的文字（汉字、平假名、片假名、泰文、老挝文、高棉文、缅甸文）单独成段，切成**相邻两字一组**（「搜索记录」→ 搜索、索记、记录）；只有一个字的段保留这个字。其余部分照旧是一个词：纯 ASCII 的去停用词、按复数还原，别的（`café`、`поиск`、韩文）原样保留。

为什么用二元组而不是 `Intl.Segmenter`：QuickJS 没有 `Intl`，ext-tool-search 要在裸引擎里跑（纯度门禁）；字典分词要带词典，体积不划算。二元组是中日文全文检索的常见做法（Lucene 的 CJKAnalyzer），BM25 照常按词频与稀有度打分：查询与工具描述共享的二元组越多，排得越前。局限：一个字的查询（「图」）匹配不到只出现在双字词里的这个字（「图片」只产生「图片」）。

只用到 ES2018 的 Unicode 属性转义（`\p{…}` 与 `\p{scx=…}`，`u` 标志）与 `normalize`；新旧两个 QuickJS 都支持（本阶段先用探针确认过，冒烟里固定下来）。

## 范围内

- 上面三项及测试；`smoke:quickjs`、`smoke:quickjs:legacy` 加一段 tool-search 检查。新建独立的冒烟入口 `test-fixtures/quickjs/vm-entry-tool-search.ts`，不放进 `vm-entry.ts`：后者在 roadmap Backlog H 里被当作内核的最小入口量体积。
- `docs/zh/cli/connectors.md` 补「参数放 `args`」一句；CHANGELOG `[Unreleased]`；roadmap、architecture 按 development.md 归档。

## 范围外

- pi 1.5.0 对 tool_search 排序的改动（名字命中加权、整名命中加分、服务器说明不压低分数）。
- 升到 cross-spawn 8（ES 模块、Node ≥ 22.13、更多 Windows 限制）。
- 改 `pi-parity.md`、`decisions.md`、CLAUDE.md 里和「跟不跟 pi」有关的内容：用户 2026-12-09 决定不再跟 pi，这部分另行处理。
- 本阶段不提交、不推送（硬规则 6）；DoD 里「push 后 CI 全绿」留到用户决定提交时。

## 验收清单

- [x] `npm ls cross-spawn ws` 只有 7.1.2 与 8.23.0；`npm audit` 0 个漏洞；`check:pinned-deps`、`check:shrinkwrap` 通过。
- [x] ext-mcp：参数写进 `command` 的服务器 offline；Windows 上 `.cmd` 外壳收到的特殊字符参数原样；Windows 上换行参数让该服务器 offline、原因提到换行，别的服务器照常。
- [x] ext-tool-search：`tokenize` 对 ASCII 的结果不变（原有测试）；中文出二元组、单字保留、中英混排各自成词、NFC 归一、西里尔字母保留；`Bm25Ranker` 用中文、中英混合查询排出对的工具；`tool_search` 工具用中文查询能激活对应的 deferred 工具。
- [x] `smoke:quickjs`、`smoke:quickjs:legacy` 跑过新加的 tool-search 检查。
- [x] `npm run check`、`npm test` 全绿。
- [x] DoD 通用项：都已满足（见实施记录）；push 后 CI 全绿（run 48259426559，含 `smoke:pack`）。

## 风险与开放问题

- Windows 上原来把参数写进 `command` 的 mcp.json 会连不上：显示的原因只有「MCP connection closed」（#39），文档写明了写法；用户本机的 `~/.tau` 里没有配 MCP 服务器，不受影响（提交前查过）。
- 二元组让中文文档的词数变多，BM25 的长度归一会让中文描述长的工具略吃亏；工具描述通常一两句，影响小。
- Hermes（React Native）对 Unicode 属性转义与 `normalize` 的支持没实测（仓库里没有 Hermes 冒烟）；`normalize` 做了存在性判断，正则不行的话模块加载就会报错。

## 实施记录（2026-12-09）

- 提交 `d7003e8`（用户：「push」）；push 后 CI run 48259426559 全绿：三路 gate（Ubuntu Node 22/24、Windows Node 22）、smoke（含 `smoke:pack`）、dialects。
- **依赖**：ext-mcp、ext-lsp 的 `cross-spawn` 7.0.6 → 7.1.2；cli 的 `ws` 8.22.0 → 8.23.0；`package-lock.json` 与 `packages/cli/npm-shrinkwrap.json` 重新生成。`npm audit` 0 个漏洞（原来 1 个严重、1 个高危）。
- **cross-spawn 的行为变化**：在 Windows + Node 24 上把 7.0.6 与 7.1.2 放在一起实测（设计第 2 节的表）。ext-mcp 新加三个测试，在 7.1.2 上通过；临时把 `node_modules/cross-spawn` 换回 7.0.6 跑，三个都失败（参数写进 `command` 时连上了；`c^d` 到达时是 `cd`；换行参数没被拒），证明测到了。7.0.6 那次还顺带复现了注入本身：参数 `x|y>z` 被 cmd.exe 当成重定向，在仓库根目录建了一个空文件 `z`（已删）。
  - 参数写进 `command` 的测试用 `node mock-mcp-server.mjs` 加 `cwd`：写成带盘符的绝对路径时 7.0.6 也连不上（它会把命令规整成 `.
ode …`），测不出差别。
  - 测试用的 mock 服务器加了 `MOCK_ARGV_TOOL=1` 时的 `argv` 工具（返回自己的启动参数），其他测试看不到它。
- **分词**：照设计第 4 节。和设计的出入：脚本类用 Script_Extensions（`p{scx=…}`）而不是 Script，这样长音符「ー」、叠字符「々」（Script 是 Common，Script_Extensions 含假名、汉字）留在所在的段里，「サーバー」不会被拆成单字。用到的 `p{L}p{M}p{N}`、`p{scx=…}`、`normalize` 先在新旧两个 QuickJS 里用探针确认过，再写进冒烟。
- **冒烟**：新入口 `test-fixtures/quickjs/vm-entry-tool-search.ts`；`smoke:quickjs` 在新的 context 里跑它，`smoke:quickjs:legacy` 在老引擎里不加垫片直接跑（分词没用到需要垫片的内置）。两个脚本各有一份同样的 `checkToolSearch` 期望。把分词临时换回旧版，两个冒烟都失败（terms 只剩 `git,hub,issue`、中文查询没有结果）。
- **测试**：全量 1466 个，1462 通过、4 跳过、0 失败（阶段开始前 1460 个、1456 通过）；新增 6 个：ext-tool-search 3 个（分词、中文与中英混合排序、`tool_search` 用中文查询激活 deferred 工具），ext-mcp 3 个（见上，其中两个只在 Windows 跑）。
- **其余验证**：`npm run check` 通过（biome 格式化了 1 个文件）；`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:quickjs:mcp`、`smoke:web`（网页客户端经常驻服务的 WebSocket 配对、接会话、审批、重启后回来）通过。e2e：真 CLI 在临时 HOME 下 `tau mcp list --check`，mcp.json 里一个放在带空格目录里的 `.cmd` 外壳（参数含 `&`、`%PATH%`、`^`）连上、报 7 个工具；参数写进 `command` 的那个失败，原因「MCP connection closed」。
- **本地没跑的**：`smoke:pack`（技术债 #37，Windows 上跑不了；shrinkwrap 变了），由 push 后 CI 的 smoke 补上，已通过。
- **文档**：`docs/zh/cli/connectors.md` 补「参数放 `args`」与 Windows 的说明；`architecture.md` 的 ext-tool-search 一条与裸 QuickJS 一段、`development.md` 的 smoke 说明；CHANGELOG `[Unreleased]`；roadmap 阶段行与技术债 #39。`pi-parity.md`、`decisions.md` 没动（用户决定不再跟 pi，相关文档另行处理）。
