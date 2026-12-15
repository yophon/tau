# Phase 68：编码工具搬出内核，成为独立包 `@yophon/tau-tools` 规格书

> 状态：已完成（2026-12-09）。已确认（2026-12-09）。用户：「2独立拆包」（独立新包，不用 kernel 的子路径入口）；「4可以拆工厂」（导出单个工具的工厂函数，`createCodingTools` 保留）；顺序「可以，按你建议来，直接开干」（权限 P66 → 压缩 P67 → 工具 P68）；「push，以后直接push即可；按你建议来」。
> 对应 roadmap 阶段：Phase 68（精简内核搬家的最后一步）。决策记为 D68。
> 本规格书初稿写于顺序重排之前（当时是"P66 搬工具"），已按 P66（`1d69272`）、P67（`0dde848`）落地后的代码重写：权限与压缩都已出内核，内核里不再有用到补丁解析、`escapeRegExp` 和按工具名认文件的地方，初稿的「依赖环」一节与方案 A/B 都不再需要；`createCodingTools` 的 `mode` → `readOnly`、D65 都已在 P66 做掉。

## 目标

内核现在仍把 read/write/edit/grep/find/ls/bash/powershell/task_stop/apply_patch 这套编码工具和 Agent 循环放在同一个包里（`packages/kernel/src/coding-tools.ts`、`search-tools.ts`、`edit-diff.ts`、`apply-patch.ts`，共约 2,000 行），另有两个只有 CLI 用的小件：读 AGENTS.md 的 `context-files.ts`、给不支持工具调用的模型用的 `prompt-shim.ts`。内核自己从不调用它们：这六个文件在内核里只被 `index.ts` 引用（它们之间互相引用）。

做完以后：

1. 内核包只剩循环、会话、协议、审批通道、压缩的注入缝和扩展系统。`packages/kernel/src` 14,338 → 12,038 行；公开导出 380 → 344（搬走 36 个名字）。内核里不再有工具名、补丁格式和档位（验收里 grep 守住）。
2. 编码工具在独立包 `@yophon/tau-tools`（纯 ES、过纯度门禁、只用内核的公开导出）。边界由机制守住：kernel 的 `exports` 只开放 `.`。
3. 嵌入方可以按需取单个工具：gopan 只要 read/write/edit，直接调三个工厂，打包时不再带上 grep/find/ls/bash/apply_patch。
4. 权限包与压缩包的 `patchTargets` 改从 tools 包引；依赖方向是 permissions、ext-compaction、ext-checkpoint、ext-lsp、cli → tools → kernel。
5. CLI 用户看不出任何变化。

## 参照（可选）

无。本阶段只搬代码、不改工具行为。单个工厂用的是内核里这些函数本来的名字（`createReadTool`、`createBashTool` 等）。

## 接口草案

### 新包 `@yophon/tau-tools`（`packages/tools/`）

照 `packages/ext-compaction` 的样子：`package.json`（`exports` 只开放 `.` 与 `./package.json`，`dependencies: { "@yophon/tau-kernel": "^0.2.0" }`）、`tsconfig.json`、`tsconfig.build.json`、`src/`、`test/`。`src/index.ts` 是唯一出口。源文件 `coding-tools.ts`、`search-tools.ts`、`edit-diff.ts`、`apply-patch.ts` 用 `git mv` 原样搬，只把内核内部的相对 import 改成 `@yophon/tau-kernel`（它们用到的 `encodeBase64`、`estimateStringTokens`、`ShellError`、`errorResult`、`optionalNumber`、`requireString`、`textResult`、`utf8CodePointLength`、`Tool`、`ToolResult`、`FileSystem`、`FileInfo`、`Shell`、`BackgroundShell`、`ImageProcessor`、`TauAbortSignal` 都已是内核公开导出）。

从内核搬来、名字不变的导出（29 个）：

| 来源 | 名字 |
|---|---|
| `coding-tools.ts` | `applyEdits`、`BASH_STRUCTURED_OUTPUT_MAX_BYTES`、`backgroundMovedText`、`backgroundStartedText`、`cleanReadPath`、`createCodingTools`、`imageMimeType`、`limitOutputBytes`、`mutationQueueKey`、`NON_VISION_IMAGE_NOTE` |
| `search-tools.ts` | `createFindTool`、`createGrepTool`、`createLsTool`、`globMatcher`、`globToRegExp`、`parseGitignore` |
| `edit-diff.ts` | `editDiff`、`LocatedEdit` |
| `apply-patch.ts`（整个文件） | `AppliedFile`、`applyChunks`、`applyPatch`、`PatchApplyError`、`PatchChunk`、`PatchHunk`、`PatchParseError`、`PatchResult`、`parsePatch`、`patchTargets`、`seekSequence` |

新导出的单个工厂（内部本来就有，现在只是没导出）与一个选项类型（8 个）：

```ts
/** read 的图片选项（原内部的 ImageOptions）。 */
export interface ReadToolOptions {
	images?: ImageProcessor;
	supportsImages?: () => boolean;
}
export function createReadTool(fs: FileSystem, options?: ReadToolOptions): Tool;
export function createWriteTool(fs: FileSystem): Tool;
export function createEditTool(fs: FileSystem): Tool;
export function createApplyPatchTool(fs: FileSystem): Tool;
export function createBashTool(shell: Shell, background?: BackgroundShell): Tool; // 固定 bash 变体
export function createPowerShellTool(shell: Shell, background?: BackgroundShell): Tool; // powershell 变体
export function createTaskStopTool(background: BackgroundShell, options?: { powershell?: boolean }): Tool;
// createGrepTool / createFindTool / createLsTool 已经是公开的，照旧
```

- `ShellToolVariant` 留作内部；PowerShell 用单独的 `createPowerShellTool`，不让调用方拼 variant。内部的 `createBashTool(shell, background, variant)` 改名为 `createShellTool`，两个公开工厂调它。
- `createTaskStopTool` 的第二个参数从位置参数 `powershell: boolean` 改成可选的 options，缺省 false（只影响描述里列几种 shell）。
- `createCodingTools` 签名与行为不变（P66 已是 `readOnly`），内部照旧调这些工厂。
- 同一文件写入排队的 `fileMutationQueues` 是模块级的 Map，随文件搬进 tools 包，单个工厂和 `createCodingTools` 建出的工具共用同一个队列。

tools 包导出合计 37 个。

### 内核

- 删除 `coding-tools.ts`、`search-tools.ts`、`edit-diff.ts`、`apply-patch.ts`、`context-files.ts`、`prompt-shim.ts`；`index.ts` 去掉这 36 个名字（上表 29 个，加 `CONTEXT_FILE_NAMES`、`ContextFile`、`loadProjectContextFiles`、`renderProjectContext`、`parseToolCallBlocks`、`toolsAsPrompt`、`withPromptToolShim`）。
- 不新增任何东西。

### 搬进 CLI 的两个小件

- `context-files.ts` → `packages/cli/src/context-files.ts`；`prompt-shim.ts` → `packages/cli/src/prompt-shim.ts`。只把相对 import 改成 `@yophon/tau-kernel`（用到的 `FileSystem`、`AgentMessage`、`AssistantMessage`、`JsonObject`、`SystemMessage`、`ToolCall`、`ToolDefinition`、`ChatTransport`、`collapseSystemMessages`、`getCurrentTools`、`getSystemMessageText` 都已公开）。
- 两者在 CLI 里是内部模块，不再是任何包的公开导出。

## 数据/格式

不涉及。会话文件、协议、工具的参数与结果都不变。

## 设计

### 依赖方向

```
cli ──────────────┐
permissions ──────┤
ext-compaction ───┼──▶ tools ──▶ kernel
ext-checkpoint ───┤
ext-lsp ──────────┘
```

- `packages/permissions/src/permission-rules.ts:12`、`policy.ts`（`patchTargets`），`packages/ext-compaction/src/compaction.ts`（`patchTargets`），`packages/ext-checkpoint/src/index.ts:7`（`mutationQueueKey`、`patchTargets`），`packages/ext-lsp/src/gitignore.ts:5`（`parseGitignore`）改从 `@yophon/tau-tools` 引，各自 `package.json` 加依赖。
- 纯度门禁里这四个包的 `external` 加 `@yophon/tau-tools`。
- 发版清单 `tools` 紧跟 `kernel`，排在 permissions 之前。

### 测试怎么分

规则：测工具本身的，搬进 `packages/tools/test`；测内核行为、只拿工具当夹具的，留在原处，夹具改引 tools 包。没有声明依赖 tools 包的包（kernel、host-node、host-browser）在测试里用相对路径 `../../tools/src/index.ts`（P66、P67 的先例）；声明了依赖的包按包名 `@yophon/tau-tools` 引。tools 包的测试按包名引内核，需要内核测试的假 Platform 时用相对路径 `../../kernel/test/helpers.ts`（CLI 测试的先例）。断言一字不改，只改 import 与所在文件。

| 文件（`packages/kernel/test/`） | 处理 |
|---|---|
| `search-tools.test.ts`、`edit-diff.test.ts`、`p39.test.ts` | 整个搬进 tools |
| `context-files.test.ts` | 整个搬进 `packages/cli/test` |
| `p36.test.ts` | P36a bash 后台与 task_stop、P36d read 的图片搬进 tools；扩展事件总线那组留 |
| `p40.test.ts` | P40b「the powershell tool」的前两个用例搬进 tools；"risk is bash's" 用的是权限包，留；其余（PowerShell 拆命令、权限规则、P40d）留 |
| `p49.test.ts` | read 的 `allow_large` 四个搬进 tools；"the agent's context estimate carries the compaction reserve" 留 |
| `providers.test.ts` | prompt shim（P54d）搬进 `packages/cli/test/prompt-shim.test.ts`；模型降级留 |
| `p55.test.ts` | 解析、定位与应用（含工具）搬进 tools；"permissions see every path"、"compaction counts patched files" 留（它们测的是权限包与压缩包，只用补丁字符串） |
| `tools.test.ts` | edit 字面替换、`mutationQueueKey` 两个、bash 超时搬进 tools（`coding-tools.test.ts`）；`validateToolArgs`、`truncateMiddle` 留 |
| `nested-calls.test.ts`、`parallel-tools.test.ts` | 留，`createCodingTools`、`limitOutputBytes` 改从 `../../tools/src/index.ts` 引 |

内核外：`cli/test/p36.test.ts`、`p40.test.ts`、`tui-rewind.test.ts`、`ext-checkpoint/test/checkpoint.test.ts`、`ext-lsp/test/lsp.test.ts`、`permissions/test/permissions.test.ts` 改从 `@yophon/tau-tools` 引；`host-node/test/host.test.ts`、`host-node/test/p55.test.ts`、`host-browser/test/browser.test.ts` 改用相对路径。新增 tools 包自己的测试：单个工厂与 `createCodingTools` 里同名工具一致、单个工厂建的 write 与 `createCodingTools` 建的 edit 对同一文件共用写入队列、跨包 `instanceof ShellError` 成立。测试总数 = 搬家前 + 新增，实施记录核对。

## 使用方跟着改的清单（以 grep 为准）

| 文件 | 改什么 |
|---|---|
| 根 `package.json` | `check:types` 加 `tsc -p packages/tools/tsconfig.json`；`test` 加 `packages/tools/test/*.test.ts`；`npm install` 更新 `package-lock.json` |
| `scripts/check-kernel-purity.mjs` | 加 `{ dir: "tools", external: ["@yophon/tau-kernel"] }`；permissions、ext-compaction、ext-checkpoint、ext-lsp 的 `external` 加 `@yophon/tau-tools` |
| `scripts/release-lib.mjs` | `PUBLISHABLE_PACKAGES` 在 `kernel` 后面加 `tools` |
| `packages/cli/package.json` | `dependencies` 加 `@yophon/tau-tools`；`npm run shrinkwrap:cli` 重生成 |
| `packages/cli/src/workspace.ts` | `createCodingTools` 改从 `@yophon/tau-tools` 引；`loadProjectContextFiles`、`renderProjectContext` 改从 `./context-files.ts` 引 |
| `packages/cli/src/file-args.ts` | `cleanReadPath`、`imageMimeType` 改从 `@yophon/tau-tools` 引 |
| `packages/cli/src/endpoint.ts` | `withPromptToolShim` 改从 `./prompt-shim.ts` 引 |
| `packages/permissions/src/permission-rules.ts`、`policy.ts` 与 `package.json` | `patchTargets` 改从 `@yophon/tau-tools` 引，加依赖 |
| `packages/ext-compaction/src/compaction.ts` 与 `package.json` | 同上 |
| `packages/ext-checkpoint/src/index.ts` 与 `package.json` | `mutationQueueKey`、`patchTargets` 改从 `@yophon/tau-tools` 引，加依赖 |
| `packages/ext-lsp/src/gitignore.ts` 与 `package.json` | `parseGitignore` 改从 `@yophon/tau-tools` 引，加依赖 |
| `examples/browser/src/app.ts` | `createCodingTools` 改从 `@yophon/tau-tools` 引（`smoke:browser`、`demo:browser` 打包它） |
| `scripts/smoke-browser-runtime.mjs` | 同上 |
| `packages/kernel/test/barrel.test.ts` | INTERNAL 名单里属于搬走文件的条目随之去掉 |

不用改的（核过）：`host-*` 的源码不引这些名字；`test-fixtures/quickjs/*` 与 `smoke:quickjs`、`:legacy`、`:mcp` 的入口不用编码工具；CLI 的 TUI 自有 `editDiff`（`tui/render/tool-views.ts:135`，和内核同名不同物）；`smoke-pack` 只装内核、不碰工具。

文档：`architecture.md`（分层图、内核代码地图去掉这六行、新增 `@yophon/tau-tools` 一节、CLI 代码地图加 `context-files.ts`、`prompt-shim.ts`、术语表）、`README.md` 与 `README.zh-CN.md`（能力可选那段与嵌入示例改从 `@yophon/tau-tools` 引 `createCodingTools`，包表加一行）、`development.md` 的包名角色、CHANGELOG `[Unreleased]`、roadmap 阶段行与搬家一节、decisions D68。

## 范围内

- 新建 `packages/tools`，`git mv` 搬入四个文件；导出见接口草案（37 个）。
- `context-files.ts`、`prompt-shim.ts` 搬进 CLI。
- 导出 7 个单个工厂与 `ReadToolOptions`。
- 权限包、压缩包、ext-checkpoint、ext-lsp 改从 tools 包引。
- 测试按上表搬或改引用；清单里的脚本、配置、文档逐项改。
- 量体积，写一张 P66 前 → P68 后的总表进规格书与 roadmap 搬家一节。
- 「gopan 要怎么改」「tau-freehand 要怎么改」两节写成说明（本阶段不改这两个仓库）。

## 范围外（明确不做，防蔓延）

- 改任何工具的行为、描述、参数；`createCodingTools` 的签名。
- 工具自己声明碰了哪些文件（Backlog N 组「工具效果声明」）：权限包与压缩包照旧按工具名认 apply_patch，它们现在本来就在内核外。
- `fallback.ts`、`aside.ts`：`Agent` 直接调用，留到拆 `Agent` 时。
- 把留在内核里、测权限包与压缩包的用例（p40、p55 的几组）挪进那两个包的测试目录。
- 体积门禁（Backlog H 组）：本阶段只量一次记数，不进 `npm run check`。
- 改 gopan、tau-freehand 仓库；发 npm（技术债 #13 照旧）。

## 验收清单

- [x] `packages/kernel/src` 里没有那六个文件；`grep -rnE '"(read|write|edit|bash|powershell|apply_patch|grep|find|ls|task_stop)"' packages/kernel/src` 与 `grep -rn "PermissionMode\|parsePatch\|patchTargets" packages/kernel/src` 为空（有残留要列出并说明）。
- [x] 内核公开导出 380 → 344；tools 包导出 37 个；`packages/tools/src` 不出现 `../kernel` 之类的相对越界与 `PermissionMode`。
- [x] 纯度门禁覆盖 tools 包。
- [x] 单个工厂建的工具与 `createCodingTools` 里同名工具的名字、描述、参数一致；单个工厂建的 write 与 `createCodingTools` 建的 edit 对同一文件仍排队；跨包 `instanceof ShellError` 成立（tools 包新测试）。
- [x] 测试总数 = 搬家前 + 新增，`npm run check`、`npm test` 全绿。
- [x] `smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:quickjs:mcp`（Windows 上的退出码问题是技术债 #40，看断言）、`smoke:web`、`smoke:browser` 通过。
- [x] e2e：真 CLI + mock 服务器，在临时目录里 read、edit、bash 各一次；`--tools +apply_patch` 跑一个补丁；read-only 档下写被拒；目录里放 AGENTS.md，它进了系统提示（context-files 在 CLI）。
- [x] 体积（esbuild `platform: "neutral"`、`format: "esm"`、`minify`、`target: "es2022"`、metafile）：

  | 入口 | P67 后 | P68 后 |
  |---|---|---|
  | 只引入 `Agent` | 108.9 KB | 108.8 KB |
  | gopan 那样：`Agent`、`createCodingTools`、`InMemorySessionStore`、`defaultPlatform`、`restoreSession`、`ExtensionRegistry` | 143.4 KB | 143.4 KB |
  | 同上加 `createCompactor` | 156.1 KB | 156.2 KB |
  | gopan 同步后的形态：同上但用 `createReadTool`、`createWriteTool`、`createEditTool` 代替 `createCodingTools`，加 `createCompactor` | — | **136.9 KB**（比上一行少 19.3 KB：grep/find/ls/bash/powershell/task_stop/apply_patch 与补丁解析不再打进来） |
- [x] DoD 通用项（见 development.md）：都已满足（见实施记录），push 后 CI 全绿（run 48285567639）。

## gopan 要怎么改（说明，本阶段不改 gopan）

gopan 按 tau 的某个提交编译进自己仓库（`web/src/vendor/tau/SOURCE.md`，现在是 P63 的 `e6bcfd1`）。同步到 P68 之后的提交时：

1. 包清单**两处**都要改：`web/scripts/vendor-tau.mjs:15` 与 `web/scripts/build-assistant-runtime.mjs:16` 的 `TAU_PACKAGES`，加 `tools`、`ext-compaction`（P67）；gopan 自己实现 `ToolPolicy`，不用 `permissions`。`build-assistant-runtime.mjs` 的 esbuild 别名由这张表生成。
2. 手写的别名**两处**：`web/vite.config.ts:21–29` 与 `web/tsconfig.json:22–27` 各加 `@yophon/tau-tools`、`@yophon/tau-ext-compaction`。
3. **压缩**：gopan 已传 `contextWindow`（3.30.0 起；三处运行时都带上是 3.32.0 起）（`web/src/assistant/agent.ts:223`），P67 以后只传窗口不再自动压缩，必须同时装 `compactor: createCompactor()`，否则长对话的自动压缩会悄悄消失；网页、安卓 QuickJS、服务器 qjs 三处装配都要装。
4. `web/src/assistant/files.ts`：`cleanReadPath`、`NON_VISION_IMAGE_NOTE` 改从 `@yophon/tau-tools` 引；`createCodingTools({ fs }, …).filter((t) => names.includes(t.name))` 改成 `[createReadTool(fs, supportsImages ? { supportsImages } : undefined), createWriteTool(fs), createEditTool(fs)]`；`FILE_TOOLS` 若别处不用可以删。
5. P66：`ToolPolicy.assess` 不再收档位参数，gopan 的 `assess(call)` 本来就不看档位，不用改。
6. 重跑两个脚本，安卓与服务器两份运行时一起重打；对照验收表最后一行看运行时体积。

## tau-freehand 要怎么改（说明，本阶段不改）

它经 `file:` 链着本地 tau 的 kernel、host-node、ext-provider-openai-responses：

- P66：`packages/core/src/harness.ts:69` 的 `Pick<AgentOptions, …>` 去掉 `"permissionMode"`，`:265` 的 `permissionMode: "bypass"` 删掉（内核不传策略本来就全放行）。
- P67：`Pick` 里的 `"compaction"` 也已不在 `AgentOptions` 上；它用 `session_before_compact` 返回 cancel 挡内核压缩的那段可以删掉（不装压缩器就不会压缩）。
- P68：它不用 `createCodingTools`，不受影响。

## 决策（实现后记入 decisions.md）

D68：编码工具独立成包 `@yophon/tau-tools`（用户「2独立拆包」：边界由 `exports` 机制守住，内核包本身变小）；导出单个工厂（「4可以拆工厂」）；补丁解析整个随 apply_patch 进 tools 包，权限包与压缩包改从 tools 包引 `patchTargets`（顺序重排后内核里已没有用它的地方，初稿的方案 A/B 都不需要）；context-files、prompt-shim 搬进 CLI（只有 CLI 用，以后有纯 ES 宿主要用再挪出）。

## 风险与开放问题

- context-files、prompt-shim 搬进 CLI 后只在 Node 上可用。现在没有嵌入方用它们（gopan、tau-freehand 都不引）。
- 内核测试经相对路径引 tools 包、tools 包又经包名引内核：靠 Node ESM 按真实路径去重保证是同一份模块（P66、P67 已这样用）；tools 包加一个 `instanceof ShellError` 的测试守住。
- 新包没发过 npm，CLI 的 shrinkwrap 里会多一个指向不存在版本的 `@yophon/tau-tools`，与技术债 #13 的其余包同样处境。

## 实施记录（2026-12-09）

- **搬家**：`git mv` 把 `coding-tools.ts`、`search-tools.ts`、`edit-diff.ts`、`apply-patch.ts` 搬进 `packages/tools/src`，内核内部的相对 import 改成 `@yophon/tau-kernel`（用到的名字都已公开，没有给内核加导出）；`context-files.ts`、`prompt-shim.ts` 搬进 `packages/cli/src`。`coding-tools.ts` 导出 7 个单个工厂与 `ReadToolOptions`（原内部的 `ImageOptions`），内部的 `createBashTool(shell, background, variant)` 改名 `createShellTool`，`createTaskStopTool` 的第二个参数改成 `{ powershell? }`；两处注释里的"内核"改成"tau""纯 ES"。工具行为一行没改。
- **依赖**：权限包（`permission-rules.ts`、`policy.ts`）、压缩包（`compaction.ts`）、ext-checkpoint（`mutationQueueKey`、`patchTargets`）、ext-lsp（`parseGitignore`）改从 `@yophon/tau-tools` 引并加依赖；CLI 的 `workspace.ts`、`file-args.ts` 改从 tools 包引，`endpoint.ts`、`workspace.ts` 改从本地的 `prompt-shim.ts`、`context-files.ts` 引；`examples/browser/src/app.ts`、`scripts/smoke-browser-runtime.mjs` 改从 tools 包引。根 `package.json` 的 `check:types`、`test`，纯度门禁（tools 一行，四个包的 `external` 加 `@yophon/tau-tools`），发版清单（`tools` 紧跟 `kernel`），CLI shrinkwrap 都跟着改。
- **内核里的痕迹**：`grep -rnE '"(read|write|edit|bash|powershell|apply_patch|grep|find|ls|task_stop)"' packages/kernel/src`、`grep -rnE "PermissionMode|parsePatch|patchTargets|apply_patch" packages/kernel/src`、以及搬走的模块名与 `createCodingTools`、`withPromptToolShim`、`loadProjectContextFiles` 都为空。`packages/tools/src` 不出现 `../kernel` 与 `PermissionMode`。
- **数字**：内核 14,338 → 12,038 行（各文件行数之和），公开导出 380 → 344（运行时的值 143 → 113）；tools 包 2,087 行、37 个导出。体积见验收表。P66 前 → P68 后的总表写在 roadmap 的「精简内核：搬家」一节。
- **测试**：按「测试怎么分」一表搬或拆，断言一字没改。整个搬的：`search-tools`、`edit-diff`、`p39` 进 tools，`context-files` 进 CLI；拆开的：`p36`（事件总线留内核）、`p40`（powershell 工具两个用例进 tools，"risk is bash's" 留在内核、describe 改名为 "the powershell tool's risk"）、`p49`（`allow_large` 四个进 tools）、`p54`（prompt shim 进 `cli/test/prompt-shim.test.ts`）、`p55`（解析、定位与应用、工具进 tools；权限与压缩两组留内核）、`tools.test.ts`（四个进 tools 的 `coding-tools.test.ts`）。新增 `tools/test/p68.test.ts` 三个：单个工厂与 `createCodingTools` 建的工具同名同描述同参数（逐个比 `name`、`description`、`parameters`、`promptSnippet`、`promptGuidelines`、`risk`、`executionMode`、`defaultActive`）；单个工厂的 write 与整套里的 edit 对同一文件排队；tools 包经包名拿到的 `ShellError` 与内核源码里的是同一个类。全量 1503 → 1506（+3，搬走的一个没少），1502 通过、4 跳过、0 失败。
- **DoD**：`npm run check` 通过（biome 整理了 12 个文件的 import 顺序；`kernel/test/tools.test.ts` 删掉一个不再用的 `toolResultText` 引入）；`npm test` 同上；`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:quickjs:mcp`（这次退出码 0）、`smoke:web`、`smoke:browser`（309,496 字节）、`smoke:browser:runtime`（本机要 `BROWSER_BIN` 指向 Edge：脚本的候选路径里没有 `Program Files (x86)` 下的 Edge，`smoke-web.mjs` 有，本阶段没改脚本）通过。
- **e2e**（脚本放临时目录，没入库）：真 CLI + `test-fixtures/mock-openai.ts`，临时 HOME。一次 `-p`（bypass）：read 读到文件、edit 改了文件、bash 跑了 `echo`，目录里的 AGENTS.md 出现在第一次请求的系统提示里（context-files 在 CLI 里），缺省声明的工具里没有 apply_patch；`--tools +apply_patch` 时声明了它，补丁新建了文件；read-only 档不声明 write/edit/bash，模型硬调 write 得到 `Unknown tool: write`，文件没写出。
- **和规格书的出入**：无设计上的出入。规格书目标里估的"约 11,900 行"实为 12,038。
- **提交与 CI**：提交 `3520b9e`（用户：「push，以后直接push即可」，硬规则 6）已推送。push 后 CI run 48285567639 全绿：三路 gate（Ubuntu Node 22/24、Windows Node 22）、smoke（含 `smoke:pack`）、dialects。（fork 等 CI 的后台命令因本机内存不足被停掉，CI 结果由主会话另行等到后补记。）

