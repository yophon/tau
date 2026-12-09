# Phase 68：编码工具搬出内核，成为独立包 `@yophon/tau-tools` 规格书


> **2026-12-09 顺序重排（先于本规格书实施）**：用户同意「权限 → 压缩 → 工具」的顺序（「可以，按你建议来，直接开干」）：P66 搬权限、P67 把压缩做成扩展（含分支摘要）、P68 才搬工具。本规格书写于重排前，实施前要按 P66、P67 落地后的代码重写：权限与压缩都已出内核，内核里不再有用到 `patchTargets`、`escapeRegExp` 和按工具名认文件的地方，所以「依赖环」一节与方案 A/B 都不再需要，`apply-patch.ts` 整个进 tools 包，权限包与压缩扩展改从 tools 包引 `patchTargets`；`createCodingTools` 的 `mode` → `readOnly` 已在 P66 做掉；D65 已在 P66 做掉。下文其余的 P66 字样指本阶段（现为 P68）。
> 状态：待确认（2026-12-09 起草）。用户已定的方向：「2独立拆包」（独立新包，不用 kernel 的子路径入口）；「3同意」（P66 先搬工具，带上 context-files、prompt-shim 两个小件和压缩那处接缝，P67 再搬权限）；「4可以拆工厂」（导出单个工具的工厂函数，`createCodingTools` 保留）。内核缺省权限（用户：「直接全放行，用户想要权限就用分出去的权限包或自己搞」）属于 P67，本阶段不改权限行为。P67 另已定"档位整个搬进权限包"（用户：「可以，那就按你的建议来」）：P67 之后内核没有 `PermissionMode`，所以本阶段就让 tools 包不依赖它（见接口草案 `createCodingTools` 一条）。
> 对应 roadmap 阶段：Phase 68。起因：2026-12-09 用户决定精简内核，从"搬家"开始：只有 CLI 或宿主用的东西搬出 `@yophon/tau-kernel`。

## 目标

内核现在把 read/write/edit/grep/find/ls/bash/powershell/task_stop/apply_patch 这套编码工具和 Agent 循环放在同一个包里（`packages/kernel/src/coding-tools.ts`、`search-tools.ts`、`edit-diff.ts`、`apply-patch.ts`，共约 2,000 行）。它们只经公开接口（`Tool`、`FileSystem`、`Shell` 等）和内核打交道，内核自己从不调用它们（`coding-tools.ts` 在内核里只被 `index.ts` 引用）。另有两个只有 CLI 用的小件：读 AGENTS.md 的 `context-files.ts`、给不支持工具调用的模型用的 `prompt-shim.ts`。

做完以后：

1. 内核包只剩循环、会话、协议、权限（P67 再搬）和扩展系统，`packages/kernel/src` 约 16,776 → 14,760 行；公开导出少 31 个名字（427 → 396）。
2. 编码工具在独立包 `@yophon/tau-tools`（纯 ES、过纯度门禁、只用内核的公开导出）。边界由机制守住：kernel 的 `exports` 只开放 `.`，新包碰不到内核内部文件。
3. 嵌入方可以按需取单个工具：gopan 只要 read/write/edit，直接调三个工厂，打包时不再带上 grep/find/ls/bash/apply_patch。
4. CLI 用户看不出任何变化。

## 参照

本阶段只搬代码、不改工具行为和接口形状，不需要新的外部参照。单个工厂的命名（`createReadTool`、`createBashTool` 等）与 pi 一致（pi v1.4.0 `packages/coding-agent/src/core/tools/index.ts` 也逐个导出 `createBashTool` 等），这是 tau 内部函数本来的名字，不是为对齐 pi 新取的。若 D65（不跟 pi，见文末可选节）不放进本阶段，按现行规矩（development.md 硬规则 2）此节应列 pi 对照；放进本阶段则此节就是现在这样。

## 接口草案

### 新包 `@yophon/tau-tools`

`packages/tools/`，照 `packages/ext-memory` 的样子：`package.json`（`exports` 只开放 `.` 与 `./package.json`，`dependencies: { "@yophon/tau-kernel": "^0.2.0" }`）、`tsconfig.json`、`tsconfig.build.json`、`src/`、`test/`。`src/index.ts` 是唯一出口。

从内核搬来、名字不变的导出（24 个）：

| 来源（内核现在的 `index.ts` 行） | 名字 |
|---|---|
| `coding-tools.ts`（`index.ts:48–59`） | `applyEdits`、`BASH_STRUCTURED_OUTPUT_MAX_BYTES`、`backgroundMovedText`、`backgroundStartedText`、`cleanReadPath`、`createCodingTools`、`imageMimeType`、`limitOutputBytes`、`mutationQueueKey`、`NON_VISION_IMAGE_NOTE` |
| `search-tools.ts`（`index.ts:387–394`） | `createFindTool`、`createGrepTool`、`createLsTool`、`globMatcher`、`globToRegExp`、`parseGitignore` |
| `edit-diff.ts`（`index.ts:95`） | `editDiff`、`LocatedEdit` |
| `apply-patch.ts` 的应用部分（`index.ts:10–22` 中的 6 个） | `AppliedFile`、`applyChunks`、`applyPatch`、`PatchApplyError`、`PatchResult`、`seekSequence` |

新导出的单个工厂（内部本来就有，`coding-tools.ts:280–776`，现在只是没导出）：

```ts
/** read 的图片选项（原内部的 ImageOptions，coding-tools.ts:216）。 */
export interface ReadToolOptions {
	images?: ImageProcessor;
	supportsImages?: () => boolean;
}
export function createReadTool(fs: FileSystem, options?: ReadToolOptions): Tool; // coding-tools.ts:280
export function createWriteTool(fs: FileSystem): Tool; // :364
export function createEditTool(fs: FileSystem): Tool; // :452
export function createApplyPatchTool(fs: FileSystem): Tool; // :543
export function createBashTool(shell: Shell, background?: BackgroundShell): Tool; // :620，固定 BASH_VARIANT
export function createPowerShellTool(shell: Shell, background?: BackgroundShell): Tool; // :620 + POWERSHELL_VARIANT（:610）
export function createTaskStopTool(background: BackgroundShell, options?: { powershell?: boolean }): Tool; // :747
// createGrepTool / createFindTool / createLsTool 已经是公开的（search-tools.ts:288/389/441），照旧
```

- `ShellToolVariant`（`coding-tools.ts:594`）留作内部，不导出；PowerShell 用单独的 `createPowerShellTool`，不让调用方拼 variant。
- `createTaskStopTool` 的第二个参数从位置参数 `powershell: boolean` 改成可选的 options，缺省 false（只影响描述文字里列几种 shell）。
- `createCodingTools`（`coding-tools.ts:776`）行为不变，内部照旧调这些工厂。**唯一的签名改动**：`options.mode?: PermissionMode` 换成 `options.readOnly?: boolean`。现在 `mode` 只用来判 read-only（`coding-tools.ts:785–787`，`const readOnly = options?.mode === "read-only"`），`coding-tools.ts:7` 也只为这一处引 `PermissionMode`。P67 会把档位整个搬进权限包，届时内核里没有 `PermissionMode`；若 tools 包还认它，就得反过来依赖权限包。改成布尔后 tools 包完全不知道档位，由调用方换算：

  ```ts
  export function createCodingTools(
  	capabilities: { fs?: FileSystem; shell?: Shell; background?: BackgroundShell; images?: ImageProcessor; powershell?: { shell: Shell; background?: BackgroundShell } },
  	options?: { readOnly?: boolean; supportsImages?: () => boolean },
  ): Tool[];
  ```

  调用方：CLI 两处（见清单）按档位换算后传 `readOnly`；gopan 只传 `{ supportsImages }`、tau-freehand 不用 `createCodingTools`，都不受影响。不保留 `mode` 作兼容别名：没有外部调用方传它。
- 同一文件写入排队的 `fileMutationQueues`（`coding-tools.ts:100`）是模块级的 Map，随文件搬进 tools 包，单个工厂和 `createCodingTools` 建出的工具共用同一个队列，行为不变。

### 内核保留的补丁解析（新文件 `packages/kernel/src/patch-parse.ts`）

`apply-patch.ts` 在第 243 行处干净地分成两半：1–242 行是解析（`PatchChunk`:20、`PatchHunk`:31、`PatchParseError`:37、`patchLines`:62、`parsePatch`:81、`patchTargets`:233），244–513 行是定位与应用。解析这一半留在内核，改名为 `patch-parse.ts`；应用那一半搬进 tools 包的 `apply-patch.ts`，从 `@yophon/tau-kernel` 引解析的类型和 `parsePatch`。内核继续公开 `PatchChunk`、`PatchHunk`、`PatchParseError`、`parsePatch`、`patchTargets`（5 个，名字不变）。理由见「设计 · 依赖环」。

### 搬进 CLI 的两个小件

- `context-files.ts` → `packages/cli/src/context-files.ts`（`CONTEXT_FILE_NAMES`、`ContextFile`、`loadProjectContextFiles`、`renderProjectContext`，原 `index.ts:89–94`）。只依赖 `FileSystem` 类型，从 `@yophon/tau-kernel` 引。
- `prompt-shim.ts` → `packages/cli/src/prompt-shim.ts`（`parseToolCallBlocks`、`toolsAsPrompt`、`withPromptToolShim`，原 `index.ts:376`）。依赖的 `collapseSystemMessages`、`getCurrentTools`、`getSystemMessageText`、`ChatTransport` 等都已是内核公开导出。
- 两者在 CLI 里是内部模块，不再是任何包的公开导出。

## 设计

### 依赖环：内核不能反过来依赖 tools 包

P66 时权限还在内核里，内核有四处用到要搬的代码：

| 位置 | 用了什么 |
|---|---|
| `policy.ts:12`、`:252` | `patchTargets`（apply_patch 改到的路径判保护路径与 accept-edits 的目录） |
| `permission-rules.ts:12`、`:300` | `patchTargets`（`Edit(...)` 规则管补丁里的每个路径） |
| `permission-rules.ts:14`、`:349`、`:615`、`:635`、`:675` | `escapeRegExp`（search-tools.ts:277，3 行，barrel 测试里列为 INTERNAL） |
| `compaction.ts:1`、`:625–636` | `patchTargets`；并按工具名认文件操作（read→读过，write→写过，edit/apply_patch→改过），给压缩与分支摘要列文件 |

另有两处按名字硬编码工具（`policy.ts:177–180` 的 READ_TOOLS / WRITE_TOOLS / ACCEPT_EDITS_TOOLS，`permission-rules.ts:66–68`、`:91–92`），那是字符串约定、不是代码依赖，搬家不受影响。

**方案 A（推荐）：补丁解析留在内核，`escapeRegExp` 各留一份。**
- 拆 `apply-patch.ts`：解析留内核（`patch-parse.ts`，约 240 行），应用进 tools 包（见接口草案）。`policy.ts`、`permission-rules.ts`、`compaction.ts` 的 import 改指 `./patch-parse.ts`，代码不变。
- `escapeRegExp`：`permission-rules.ts` 里放一份本地的 3 行函数，tools 包的 `search-tools.ts` 保留它自己那份；barrel 测试的 INTERNAL 去掉 `search-tools.ts:escapeRegExp`。不新增公开导出。
- 压缩、权限按工具名认文件的做法不动。
- 代价：内核里留着 apply_patch 的格式解析（约 240 行，只引入 Agent 的入口里约 3.6 KB）。P67 搬走权限后，权限包从内核引 `patchTargets`；压缩仍用它。

**方案 B（不推荐本阶段做）：工具自己声明这次调用动了哪些文件。**
- `Tool` 上加可选的 `fileOps?(args)`（读了哪些、写了哪些、改了哪些），tool-batch 把结果带进 `ToolPolicyCall`，压缩、分支摘要、ext-checkpoint 都改问工具，内核不再认工具名、不再解析补丁。
- 代价：改 `Tool` 接口、tool-batch、`ToolPolicyCall`、`compaction.ts` 与 `branch.ts` 的签名（`extractFileOpsFromMessage` 是公开导出，要传工具查找函数），还要处理"会话历史里的工具当前没注册"（换宿主续跑、关了 apply_patch 再压缩），只能退回按 `args.path` 猜。这和 roadmap Backlog N 组「工具效果声明」是同一件事，影响面远超搬家。
- 只为在内核里省下约 240 行和 3.6 KB 不值得；放到 N 组做。

### 测试怎么分

规则：测的是工具本身的，搬进 `packages/tools/test`；测内核行为、只拿工具当夹具的，留在内核。跨包引用沿用现有先例（`kernel/test/search-tools.test.ts` 已用 `../../host-node/src/fs.ts`）：没有声明依赖 tools 包的包（kernel、host-node、host-browser）在测试里用相对路径 `../../tools/src/index.ts`；声明了依赖的包（cli、ext-checkpoint、ext-lsp）按包名 `@yophon/tau-tools` 引。Node 的 ESM 按真实路径解析，tools 包经 `@yophon/tau-kernel` 拿到的模块与内核测试经 `../src/*.ts` 拿到的是同一实例，`instanceof`（如 `ShellError`）不受影响；实现时用一个测试确认。

| 文件（`packages/kernel/test/`） | 处理 |
|---|---|
| `search-tools.test.ts`、`edit-diff.test.ts` | 整个搬进 tools |
| `context-files.test.ts` | 整个搬进 `packages/cli/test` |
| `p39.test.ts`（bash 转后台，4 个） | 整个搬进 tools |
| `tools.test.ts` | `validateToolArgs`、`limitToolText`、`truncateMiddle` 几个留（`tools.ts` 在内核）；edit 字面替换、`mutationQueueKey` 两个、bash 超时搬 |
| `p36.test.ts` | P36a bash 后台与 task_stop、P36d read 的图片搬；扩展事件总线那组留 |
| `p40.test.ts` | P40b powershell 工具那组搬；PowerShell 拆命令、PowerShell 权限规则、P40d 留（工具夹具改相对路径引） |
| `p49.test.ts` | read 的 `allow_large` 四个搬（tools 测试照样可以用内核的 `Agent`）；"agent 的上下文估计带 reserve"留 |
| `p54.test.ts` | prompt shim 的部分搬进 `packages/cli/test`；模型降级留 |
| `p55.test.ts` | 补丁解析四个（含 `patchTargets`）留；定位、应用、工具五个搬；权限两个、压缩一个留（夹具改相对路径引） |
| `nested-calls.test.ts`、`parallel-tools.test.ts`、`permissions.test.ts` | 留，工具夹具改相对路径引；`permissions.test.ts` 里"createCodingTools 的 read-only 只注册读类工具"搬进 tools |

四处传 `{ mode: "read-only" }` 的测试（`kernel/test/p36.test.ts:131`、`p40.test.ts:150`、`p55.test.ts:176`、`permissions.test.ts:158`）都随上表搬进 tools，改成 `{ readOnly: true }`。

内核外：`cli/test/p36.test.ts`、`p40.test.ts`、`tui-p55.test.ts`、`ext-checkpoint/test/checkpoint.test.ts`、`ext-lsp/test/lsp.test.ts` 改从 `@yophon/tau-tools` 引；`host-node/test/host.test.ts`、`host-node/test/p55.test.ts`、`host-browser/test/browser.test.ts` 改用相对路径。测试总数不变（只换位置），实施记录核对前后总数。

## 其他使用方跟着改的清单

照 P63 加 ext-memory 时改过的地方（`git show --stat e6bcfd1`）逐项核过：

| 文件 | 改什么 |
|---|---|
| 根 `package.json` | `check:types` 加 `tsc -p packages/tools/tsconfig.json`；`test` 加 `packages/tools/test/*.test.ts`（workspaces 的 `packages/*` 自动收进新包）；跑 `npm install` 更新 `package-lock.json` |
| `scripts/check-kernel-purity.mjs:16–30` | 加 `{ dir: "tools", external: ["@yophon/tau-kernel"] }`；`ext-checkpoint`、`ext-lsp` 两行的 `external` 加 `@yophon/tau-tools` |
| `scripts/release-lib.mjs:8–30` | `PUBLISHABLE_PACKAGES` 在 `kernel` 后面加 `tools`（依赖顺序：ext-checkpoint、ext-lsp、cli 都在它后面） |
| `packages/cli/package.json` | `dependencies` 加 `@yophon/tau-tools`；`npm run shrinkwrap:cli` 重生成 `npm-shrinkwrap.json`（新包没发过 npm，和技术债 #13 的其余 11 个包同样处境） |
| `packages/cli/src/workspace.ts:20,382,489` | `createCodingTools` 改从 `@yophon/tau-tools` 引 |
| `packages/cli/src/workspace.ts:389` | `{ mode: workspaceMode ?? run.permissionMode ?? "supervised", supportsImages }` 改成 `{ readOnly: (workspaceMode ?? run.permissionMode ?? "supervised") === "read-only", supportsImages }` |
| `packages/cli/src/workspace.ts:488,504` | `const mode = workspaceMode ?? run.permissionMode;` 与 `{ mode, supportsImages }` 改成 `{ readOnly: (workspaceMode ?? run.permissionMode) === "read-only", supportsImages }`（`mode` 可能是 undefined，换算结果 false，与现在 `options?.mode === "read-only"` 相同）；`mode` 若别处不再用就删掉这个局部变量 |
| `packages/cli/src/workspace.ts:24,28,451,470` | `loadProjectContextFiles`、`renderProjectContext` 改从 `./context-files.ts` 引 |
| `packages/cli/src/file-args.ts:9,12` | `cleanReadPath`、`imageMimeType` 改从 `@yophon/tau-tools` 引 |
| `packages/cli/src/endpoint.ts:31,272` | `withPromptToolShim` 改从 `./prompt-shim.ts` 引 |
| `packages/ext-checkpoint/src/index.ts:7` 与 `package.json` | `mutationQueueKey` 改从 `@yophon/tau-tools` 引，加依赖；`patchTargets` 照旧从内核引 |
| `packages/ext-lsp/src/gitignore.ts:5` 与 `package.json` | `parseGitignore` 改从 `@yophon/tau-tools` 引，加依赖 |
| `examples/browser/src/app.ts:4,88` | `createCodingTools` 改从 `@yophon/tau-tools` 引（`smoke:browser`、`demo:browser` 打包它） |
| `scripts/smoke-browser-runtime.mjs:42,106` | 同上 |
| `packages/kernel/src/index.ts` | 删掉 31 个搬走名字的再导出；`apply-patch.ts` 那段改成从 `./patch-parse.ts` 导出留下的 5 个 |
| `packages/kernel/test/barrel.test.ts` | INTERNAL 去掉 `search-tools.ts:escapeRegExp` |

不用改的（核过）：`host-node`、`host-browser`、`host-weapp`、`host-rn` 的源码不引这些名字；`test-fixtures/quickjs/*` 不用编码工具；CLI 的 TUI 自有 `editDiff`（`tui/render/tool-views.ts:135`，和内核同名不同物），`smoke-pack` 拷进去的 TUI 与共享模块都不引要搬的名字，`scripts/smoke-pack.mjs` 不用改；`scripts/check-structure.mjs` 没有给这几个文件单列上限（新包按缺省 1000 行，`coding-tools.ts` 815 行）。

文档：`architecture.md`（分层图、内核代码地图里这六行、新增 `@yophon/tau-tools` 一节、CLI 代码地图加 `context-files.ts`、`prompt-shim.ts`）、`README.md:77,110,296–304` 与 `README.zh-CN.md:91,254–262`（内核那行描述去掉"tools"，加 tools 包一行，示例改从 `@yophon/tau-tools` 引 `createCodingTools`）、`development.md` 的包名角色列表加 `tools`、CHANGELOG `[Unreleased]`、roadmap 阶段行、decisions 新条目；`pi-parity.md:145`（`loadProjectContextFiles` 不在内核了）——若 D65 一并做则随它归档，不用改。

## 数据/格式

不涉及。会话文件、协议、工具的参数与结果都不变。

## 范围内

- 新建 `packages/tools`，搬入 `coding-tools.ts`、`search-tools.ts`、`edit-diff.ts` 与 `apply-patch.ts` 的应用部分；导出见接口草案。
- 内核新建 `patch-parse.ts`（`apply-patch.ts` 1–242 行原样），`permission-rules.ts` 放本地 `escapeRegExp`。
- `context-files.ts`、`prompt-shim.ts` 搬进 CLI。
- 导出 7 个单个工厂与 `ReadToolOptions`。
- `createCodingTools` 的 `options.mode` 换成 `options.readOnly`，CLI 两处调用按档位换算。
- 测试按上表搬或改引用；清单里的脚本、配置、文档逐项改。
- 量体积并记进实施记录（见验收）。
- 「gopan 要怎么改」一节写成说明（本阶段不改 gopan）。

## 范围外（明确不做，防蔓延）

- 权限（`policy.ts`、`permission-rules.ts`、`shell-tokens.ts`、`powershell-command.ts`）与内核缺省策略：P67。
- 方案 B 的工具效果声明：Backlog N 组。
- 改任何工具的行为、描述、参数；`createCodingTools` 除 `mode` → `readOnly` 之外的签名。
- `fallback.ts`、`aside.ts`：`Agent` 直接调用，留到拆 `Agent` 时。
- 体积门禁（Backlog H 组）：本阶段只量一次记数，不进 `npm run check`。
- 给 tools 包另写一份 barrel 测试；改 gopan 仓库。
- 发 npm（技术债 #13 照旧）。

## 验收清单

- [ ] `packages/kernel/src` 里没有 `coding-tools.ts`、`search-tools.ts`、`edit-diff.ts`、`apply-patch.ts`、`context-files.ts`、`prompt-shim.ts`；有 `patch-parse.ts`；`grep -rn "coding-tools\|search-tools\|edit-diff\|context-files\|prompt-shim" packages/kernel/src` 为空。
- [ ] 内核公开导出 427 → 396：搬走的 31 个名字逐个不在 `@yophon/tau-kernel` 里，留下的 5 个补丁解析名字还在（barrel 测试与一个导出名单测试守住）；tools 包导出 24 + 8 个。
- [ ] 纯度门禁覆盖 tools 包；tools 包只从 `@yophon/tau-kernel` 引内核（相对路径越界 `../../kernel` 不出现在 `packages/tools/src`）；`packages/tools/src` 里不出现 `PermissionMode`。
- [ ] `createCodingTools(caps, { readOnly: true })` 只给读类工具（read/grep/find/ls），与现在 `{ mode: "read-only" }` 的结果相同；CLI 在 read-only 档下起会话，模型看到的工具列表与搬家前相同（e2e 或 CLI 测试守住）。
- [ ] 单个工厂：`createReadTool` 等建出的工具与 `createCodingTools` 里同名工具的名字、描述、参数、行为一致（一个对照测试）；单个工厂建的 write 与 `createCodingTools` 建的 edit 对同一文件仍排队（同一个 `fileMutationQueues`）。
- [ ] 测试总数与搬家前相同，`npm run check`、`npm test` 全绿。
- [ ] `smoke:quickjs`、`smoke:quickjs:legacy`（内核最小入口，应不受影响）、`smoke:browser`、`smoke:browser:runtime`（示例改引 tools 包）通过。
- [ ] e2e：真 CLI + mock 服务器，在临时目录里一轮 read → edit → bash；`--tools +apply_patch` 跑一个补丁；目录里放 AGENTS.md，确认它进了系统提示（context-files 在 CLI）；一个走 prompt shim 的端点跑通一次工具调用。
- [ ] 体积（esbuild `platform: "neutral"`、`format: "esm"`、`minify`、`target: "es2022"`、metafile；搬家前在 `d3618f8` 量）：

  | 入口 | 搬家前 | 搬家后 |
  |---|---|---|
  | 只引入 `Agent` | 143.4 KB | 记录（预计几乎不变：权限还在，补丁解析留着；这一项要 P67 才降） |
  | gopan 那样：`Agent`、`createCodingTools`、`InMemorySessionStore`、`defaultPlatform`、`restoreSession`、`ExtensionRegistry` | 174.2 KB | 记录（`createCodingTools` 改从 tools 包引，预计基本不变） |
  | 同上但只用 `createReadTool`、`createWriteTool`、`createEditTool` | — | 记录（本阶段体积收益看这一项：不再带上 grep/find/ls/bash/apply_patch） |
- [ ] DoD 通用项（见 development.md）。

## gopan 要怎么改（说明，本阶段不改 gopan）

gopan 按 tau 的某个提交编译进自己仓库（`web/src/vendor/tau/SOURCE.md`），tau 改了接口，要等 gopan 下次同步才会碰到。同步到 P66 之后的提交时：

1. 包清单加 `tools`，**两处**：`web/scripts/vendor-tau.mjs:15` 与 `web/scripts/build-assistant-runtime.mjs:16` 的 `TAU_PACKAGES`（后者是前者的手抄副本，见它第 15 行的注释）。`build-assistant-runtime.mjs` 的 esbuild 别名由这张表生成。
2. 别名**手写的两处**也要加一行：`web/vite.config.ts:21–29` 加 `'@yophon/tau-tools': …/src/vendor/tau/tools/index.js`；`web/tsconfig.json:22–27` 的 `paths` 加 `"@yophon/tau-tools": ["src/vendor/tau/tools/index.d.ts"]`。
3. `web/src/assistant/files.ts`：
   - 第 1 行：`cleanReadPath`、`NON_VISION_IMAGE_NOTE` 改从 `@yophon/tau-tools` 引；`errorResult`、`requireString`、`Tool`、`ToolResult` 照旧从内核引。
   - 第 20–25 行：`createCodingTools({ fs }, …).filter((t) => names.includes(t.name)).map(…)` 改成 `[createReadTool(fs, supportsImages ? { supportsImages } : undefined), createWriteTool(fs), createEditTool(fs)].map(…)`；`FILE_TOOLS`（第 11 行）若别处不用可以删。
4. 重跑两个脚本，安卓与服务器两份运行时一起重打；对照本阶段验收表第三行，看运行时体积少了多少。

## 决策（实现后记入 decisions.md）

本阶段的条目取 decisions.md 的下一个空号（D64 之后；若 D65 一并做，D65 给"不跟 pi"，本阶段取 D66）：编码工具独立成包 `@yophon/tau-tools`，不用 kernel 子路径入口（用户「2独立拆包」：边界由 `exports` 机制守住，内核包本身变小，gopan 加一个包名即可跟上）；导出单个工厂（用户「4可以拆工厂」）；`createCodingTools` 用 `readOnly` 布尔代替档位，tools 包不认 `PermissionMode`（为 P67"档位整个搬进权限包"铺路）；补丁解析留在内核、按名字认文件操作不动（方案 A，方案 B 归 Backlog N 组）。

## 可选：D65「不再跟 pi」放不放进本阶段

用户 2026-12-09 原话：「直接放弃，不跟pi了，咱们要有自己的性格，不过可以继续借鉴，好的抄过来」。仓库里的规矩还写着"照抄 pi"，要改的地方（都只改文档和一个脚本，不碰代码）：

| 位置 | 现在 | 改成 |
|---|---|---|
| `CLAUDE.md:3` | "设计大量照抄 pi（`../pi`，MIT）" | "早期设计大量借鉴 pi（MIT）；2026-12-09 起不再跟随 pi（D65），好的做法照样可以借鉴" |
| `CLAUDE.md:12` | 必读第 6 项 `pi-parity.md` | 删掉 |
| `CLAUDE.md:17` | 第二条"新模块设计先读 pi … 照抄接口形状（D7/D23）" | "借鉴外部项目（pi、Claude Code、Codex 等）时按 tau 自己的取舍改写，在文件头注明来源（D65）" |
| `docs/decisions.md` | — | 顶部加 D65；D7（:31）、D11（:49）、D23（:602）、D51（:364）末尾各补一句"被 D65 取代（2026-12-09）"，旧文不删（归档规则） |
| `docs/architecture.md:37` | 不变量 #5"设计先抄 pi" | 改成"借鉴注明来源"；代码地图里各处"照抄 pi"是来历说明，保留 |
| `docs/development.md:20–26` | "pi 参照系"一节：快照以 tag 为准、升级快照要记决策并跑 `check-pi-parity.mjs` | 缩成一句"`../pi` 是可选的参考，不再锚定版本"；第 25 行 TUI 与 WSL 的说明不属于 pi，挪到测试一节 |
| `docs/development.md:31` | 硬规则 2"设计先抄 pi（D7）" | 改成"借鉴注明来源（D65）" |
| `docs/development.md:63` | 归档清单"pi-parity.md：涉及的 pi 特性状态更新" | 删掉 |
| `docs/development.md:80–81` | "事件命名 snake_case 照抄 pi"、"接口照抄 pi 处在文件头注明镜像来源" | "事件命名 snake_case"、"借鉴外部实现处在文件头注明来源" |
| `docs/specs/TEMPLATE.md` | "## pi 参照"一节 | 改成"## 参照（可选）" |
| `docs/pi-parity.md`（198 行） | 维护中的对照表 | **推荐归档**到 `docs/archive/2026-12-09/pi-parity.md`：表里"tau 独有的扩展面"等几节仍是有用的来历，删了可惜；以后不再维护 |
| `scripts/check-pi-parity.mjs`（83 行） | 手动跑的对照脚本（不在 `npm run check`、不在 CI） | **推荐删除**：它只为维护上面那张表、还依赖 `../pi` 快照，git 历史里找得回 |

推荐放进本阶段，作为第一个只改文档的提交：不放的话，本阶段按现行规矩还得更新 `pi-parity.md:145` 并补 pi 对照，等于为一张马上要归档的表多做一次维护。`CREDITS.md` 里对 pi 的致谢保留（代码来历与 MIT 许可要求）。

## 待用户确认

1. **依赖环用方案 A**（补丁解析约 240 行留在内核，`escapeRegExp` 两边各留一份，按工具名认文件的做法不动）？推荐 A：改动只落在搬家上，行为不变；方案 B（工具自己声明动了哪些文件）要改 `Tool` 接口、压缩与分支摘要的公开函数，还要处理历史里的工具已不在的情况，影响面配不上省下的 240 行，归 Backlog N 组。
2. **D65 放不放进本阶段**，以及 `pi-parity.md` 归档、`check-pi-parity.mjs` 删除？推荐放进来、作为第一个提交，理由见上一节。

## 风险与开放问题

- context-files、prompt-shim 搬进 CLI 后只在 Node 上可用。现在没有嵌入方用它们（gopan、tau-freehand 都不引）；以后有纯 ES 宿主要用，再挪进 tools 包或单独成包。
- 内核测试经相对路径引 tools 包、tools 包又经包名引内核：靠 Node ESM 按真实路径去重保证是同一份模块。实现时第一件事写一个 `instanceof ShellError` 的跨包测试确认；不成立就改成内核测试也按包名引。
- 新包没发过 npm，CLI 的 shrinkwrap 里会有一个指向不存在版本的 `@yophon/tau-tools`，与技术债 #13 的其余 11 个包同样处境，发版时一并解决。
- P67 的连带：本阶段已把 `createCodingTools` 的 `mode` 换成 `readOnly`，P67 搬档位时 tools 包不受影响；`policy.ts` 的 READ_TOOLS 等名字表随权限包走。
- `readOnly` 是建工具时定死的：会话中途用 `setPermissionMode` 切到 read-only，工具列表不会变，靠策略拒绝写操作。这是现在的行为（`mode` 也只在建工具时读一次），本阶段不改。
