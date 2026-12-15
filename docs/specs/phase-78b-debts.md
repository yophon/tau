# Phase 78b：还四笔技术债（#43、#41、#45、#40）规格书

> 状态：2026-12-12 已实现并通过本地验证。
> 对应 roadmap 阶段：P78b。

## 目标

1. **#43**：有扩展订阅 `ui_prompt_*` 时，扩展拿到的 `ctx.ui` 和宿主给的一样全：`form` 也括上 `ui_prompt_start/end`，HostUi 的 `addAutocompleteProvider`、CLI 的 `expectSignIn` 以及别的成员原样带上；调用时 `this` 仍是宿主原来的 ui；宿主没给的成员照样没有（`"form" in ctx.ui` 不说谎）。
2. **#41**：TUI 测试在机器忙时不再因为等界面的时限太紧而红；每个等待仍有上限，断言一条不删不改弱。
3. **#45**：`syncAfterEdit` 读文件期间语言服务器退出时不再抛 `LSP server 'fake' is not running`；崩溃照旧由退出事件记下，下次使用照旧重启或报 failed。崩溃用例两种先后顺序都确定通过，另加一条强制"读完之前先退出"的回归测试。
4. **#40**：`smoke:quickjs:mcp` 通过后先等两个服务器真正关掉再结束，Windows 上不再在退出时撞 libuv 的 `UV_HANDLE_CLOSING` 断言。

## 参照

| 来源 | 读后结论 |
|---|---|
| pi v1.4.0 `packages/coding-agent/src/core/extensions/runner.ts` 577–616（`wrapUIPromptContext`） | pi 用 `{ ...ui, select, confirm, input, editor, custom }` 包装：其余成员靠展开带上，括上的方法用 `ui.select(…)` 调，`this` 是原 ui。**拿来的**：其余成员原样带上。**偏离的**：展开只带自有可枚举属性，类实例原型上的方法会丢，带上的方法被调用时 `this` 是包装对象；tau 沿原型链取全部成员、一律以原 ui 为 `this` 转调。pi 没有 `form`，tau 的 `form` 记成 pi 已有的 `input`（同 P40d 把 selectMany 记成 `select` 的做法），标题取 `form.title`。 |
| 本仓库 `scripts/smoke-quickjs.mjs`、`smoke-quickjs-legacy.mjs` | 同样用 esbuild 和 QuickJS 的 WASM，成功时不调 `process.exit`，自然结束，没出现过这个断言；只有 MCP 这份在 `llmServer.close()` 之后立刻 `process.exit(0)`。 |

## 接口草案

### host-ext `ui.ts`（新增导出，经 `@yophon/tau-host-ext/ui` 可见）

```ts
/** The ui_prompt kinds tau's dialogs are reported as (a subset of index.ts's UIPromptKind). */
export type UiPromptKind = "confirm" | "input" | "select" | "editor";

/** Runs one dialog between ui_prompt_start and ui_prompt_end (index.ts's decorateUi supplies it). */
export type UiPromptBracket = <T>(kind: UiPromptKind, title: string, run: () => Promise<T>) => Promise<T>;

/**
 * `ui` with its dialogs run through `around`: every member the ui has (own or inherited, not
 * Object's) is there; dialogs (confirm, input, select, editor, selectMany→select, form→input) are
 * bracketed, other methods forwarded, other members read and written through; all with `ui` as
 * `this`. A member the ui lacks stays absent.
 */
export function bracketDialogs<U extends UiCapability>(ui: U, around: UiPromptBracket): U;
```

`index.ts` 的 `decorateUi` 保留"没人订阅就原样给 ui"和 `around`（派发两个事件），返回值改成 `bracketDialogs(ui, around)`。

### ext-lsp

```ts
class LspClient {
	/** Whether the server runs with an open connection (what ensureStarted checks first). */
	get running(): boolean;
}
```

`LspManager.syncAfterEdit`：`ensureStarted()`、读文件之后，若服务器已不在运行（读文件期间退出或被关掉），就不发送、也不记同步时间，正常返回。`prepare()`（查询前）不变：查询需要运行中的服务器，照旧报错。

### CLI 测试 harness（`tui-harness.ts`，只被 TUI 测试用）

```ts
/** How long a TUI test waits for one step (P78b, debt #41); every wait in the harness derives from it. */
export const TUI_WAIT_MS = 30_000;
```

- `waitFor`：条件轮询不变；时限从等待开始或"会话最近一次有进展"（模型多收到一个请求）起算 `TUI_WAIT_MS`，总共不超过 `3 × TUI_WAIT_MS`。
- 挂载后等 Ink 接上输入监听：按墙钟计 `TUI_WAIT_MS`，超时抛错（原来数满 3000 次 5 ms 后悄悄往下走，第一次按键可能丢、到后面才以别的名目超时）。

## 范围内

- #43：`ui.ts` 加 `bracketDialogs` 和两个类型；`index.ts` 的 `decorateUi` 改用它（只动这一段、`./ui.ts` 的 import 一行、`UIPromptKind` 的注释一行）；新测试 `host-ext/test/p78b.test.ts`。
- #45：`client.ts` 加 `running`（`ensureStarted` 的首个判断改用它）；`manager.ts` 的 `syncAfterEdit` 如上；`lsp.test.ts` 加回归测试，原崩溃用例的断言不动。
- #41：harness 如上；`tui-rewind.test.ts`、`todo-memory.test.ts` 若有不按条件的等待一并改（实施时核对）。
- #40：`smoke-quickjs-mcp.mjs` 成功路径：杀掉 MCP 服务器子进程并等它的 `close`，`llmServer.close()` 加 `closeAllConnections()` 并等回调，`esbuild.stop()`，然后不调 `process.exit`、让 Node 自然结束；挂一个 `unref` 的看门狗，10 秒内没结束就报错退出 1。失败路径（`fail`）不变。

## 范围外（明确不做，防蔓延）

- TUI 渲染本身的开销另行跟踪。
- 改 `npm test` 的并发方式（根 `package.json`），让 TUI 文件不和别的文件同时跑。
- ext-mcp-http 的"每个宿主界面只加一次 `@` 补全"（按 `ctx.ui` 的对象身份去重）：本阶段不动，见"风险"。
- 确认 #40 在 P66 之前是否也有（要切旧提交，本阶段不动 git 状态）。

## 验收清单

- [x] host-ext `bracket-dialogs.test.ts`：有 `ui_prompt_*` 订阅时，包装后的 ui
  - `form` 括上（kind `input`、title 取 `form.title`），参数（表单、`signal`）原样传到、结果原样返回，表单抛错时 `ui_prompt_end` 照发；
  - confirm/input/select/editor/selectMany 照旧括上（select 的第三个参数原样传）；`notify`、`addAutocompleteProvider`、`expectSignIn` 不括、照样能调；
  - 类实例做 ui（方法在原型上、用私有字段）：每个成员都能调，`this` 是原 ui；
  - 宿主没给的成员仍然没有（`"form" in`、`"editor" in` 为 false，键集合和原 ui 一样）；数据成员读写都落到原 ui；
  - 经 `Agent` + `hostUiContext` 走一遍：扩展拿到的 `ctx.ui.form` 括上、`addAutocompleteProvider` 到达宿主。
- [x] host-ext 原有测试（`host-ext.test.ts`、`commands.test.ts`、`ui-form.test.ts`）全过，断言不改。
- [x] ext-lsp：新回归测试强制"重启后读文件期间服务器先退出"和"同步发出后才收到退出"两种顺序，`syncAfterEdit` 都正常返回，状态最后是 `failed`、`restarts` 为 1、错误是 `exited with code 3`，第三次使用报 `crashed`；原崩溃用例断言不动，连跑 5 遍通过；`lsp.test.ts` 全过。
- [x] CLI：`tui-rewind.test.ts`、`todo-memory.test.ts` 各跑两遍全过；用到 harness 的其他 TUI 测试文件跑一遍全过。
- [x] Windows 上 QuickJS MCP 冒烟连续 5 次正常退出。
- [x] 类型检查和 Biome 检查通过。
- [x] 本地综合验证通过。`npm run check`、全套测试（1,661 通过、4 跳过、0 失败）、`npm run smoke:pack` 和 Windows QuickJS MCP 冒烟（连续 5 次）均通过。

## 风险与开放问题

- **`ctx.ui` 的对象身份**：包装是按扩展上下文建的（P40d 起就这样），有人订阅 `ui_prompt_*` 时每个上下文拿到的是不同对象。ext-mcp-http 用 `WeakSet` 按 `ctx.ui` 身份做"每个宿主界面只加一次 `@` 补全"，包装带上 `addAutocompleteProvider` 后，同一注册表再收到一次 `session_start` 会再加一次。CLI 里同一注册表第二次收到 `session_start` 只在常驻服务 `/reload` 失败、恢复旧扩展时，那时线程的补全已被 `resetAutocomplete()` 清空，再加一次反而对；没人订阅时（不包装）这个 `WeakSet` 会让旧扩展不再加回去，`@` 补全就丢了——读代码推断，记作新债候选，本阶段不动。
- **#41 的根因只能改善不能根除**：等待依赖的是本进程分到的 CPU。实测（本机 Windows，空闲时）：一个工具跑 3 秒期间，事件循环大约三分之二的时间在同步渲染（5 ms 的计时器 3 秒里只转了约 68 次，空闲的 TUI 约 190 次、即 Windows 计时器 15.6 ms 的粒度）；而那一步真正的工作（写文件、检查点、会话记录）只要几毫秒。全量测试几十个进程抢 CPU 时，每一次异步 I/O 都要排在渲染块后面，几毫秒的写工具就显示成"Running write… 10s"。所以本阶段给的是按进展计的宽时限，TUI 渲染开销登记为新债。
- **#40 只能本机复现**：CI 只在 Ubuntu 跑这个冒烟。

## 实施记录（2026-12-12）

- **#43（host-ext）**：
  - 根因：P40d 的 `decorateUi` 按固定的六个成员重建 ui（confirm/input/select/notify，再按有无带上 editor、selectMany），别的成员都丢了；P77b 原样搬进 host-ext。只在有扩展订阅 `ui_prompt_*` 时才包装，所以 CLI 自己看不出来。丢的不止 `form` 和 `addAutocompleteProvider`：CLI 常驻服务的 `threadUi` 还有 `expectSignIn`（P49，MCP 登录页前的提示）。
  - 改法：`ui.ts` 新增 `bracketDialogs(ui, around)` 和类型 `UiPromptKind`、`UiPromptBracket`。沿原型链取 ui 的全部成员（不含 `Object.prototype` 的和 `constructor`，近的优先）：等用户回答的方法（confirm、input、select、editor、selectMany→select、form→input）经 `around` 括上，别的方法原样转调，非方法成员用 getter/setter 读写到原 ui；转调一律用时再取、以原 ui 为 `this`；原 ui 没有的成员不出现。`index.ts` 的 `decorateUi` 保留"没人订阅就给 ui 本身"和派发事件的 `around`，返回值改成 `bracketDialogs(ui, around)`；另改 `./ui.ts` 的 import 一行、`UIPromptKind` 的注释一行（form 记作 input）。P79 同时在改这个文件，三处都不和它的改动重叠。
  - 测试：新文件 `host-ext/test/p78b.test.ts` 3 个——全部对话框括上与参数、结果原样（含 form 抛错时照发 end）；类实例做 ui（原型上的方法、私有字段、原型上的 getter）时 `this` 是原 ui、缺的成员仍然缺、数据成员读写落到原 ui；经 `Agent` + `hostUiContext` 时扩展的 `ctx.ui.form` 括上、`addAutocompleteProvider` 到达宿主，没给 `form` 的宿主 `"form" in ctx.ui` 为 false。host-ext 四个测试文件 29 个全过（其余 26 个含 P79 正在加的，断言我没动）。CLI 里经 `hostUiContext` 建 `ctx.ui` 的 `p56-hub`、`p57-hub`、`p58-hub` 23 个全过。
- **#45（ext-lsp）**：
  - 根因（读代码加复现确认）：崩溃后第二次 `syncAfterEdit`，重启的 `start()` 先把崩溃前打开的 a.ts 重新打开，`crash-on-open` 的假服务器收到 `didOpen` 就退出；`syncAfterEdit` 接着读文件，读完之前退出事件先到，`crashed()` 清掉连接，`syncDocument` 抛 `LSP server 'fake' is not running`。
  - 改法：`LspClient` 加 getter `running`（`ensureStarted` 的第一行改用它，判断不变）；`syncAfterEdit` 读完文件后服务器已不在运行就直接返回，不发送、不记同步时间。崩溃照旧由退出事件记下，下次使用照旧重启或报 failed。`prepare()`（查询前）不变。
  - 测试：`lsp.test.ts` 新增 1 个，两种顺序都强制：一是注入的 `readFile` 让第二次同步的读文件等到退出处理完才返回（CI 碰到的顺序）；二是包一层 `spawn`，把重启后那个进程的退出事件扣到第二次同步完成后才交给客户端。两种都断言同步正常返回、状态最后 `failed`、`restarts` 1、错误 `exited with code 3`、第三次使用报 `crashed`。去掉修复的那一行再跑，新用例以 `LSP server 'fake' is not running` 失败（与 CI 一致），恢复后通过。原崩溃用例一字不改。`lsp.test.ts` 16 个全过；两个崩溃用例连跑 5 遍全过。
- **#41（CLI 测试）**：
  - 查到的依赖（临时探针测试，量完删掉，不入库；本机 Windows、没跑别的测试时）：`/rewind` 第一步里写工具本身只要 5–6 ms（`tool_call` 到 `tool_result`），从回车到界面出现回复约 360 ms，其中模型回了工具调用之后事件循环被同步工作堵住约 200 ms、回复出现前又约 150 ms；打字时每个字约 80–90 ms。让一个工具挂 3 秒、测试不去轮询界面：5 ms 的计时器 3 秒里只转了 59–76 次（每圈 39–51 ms），空闲的 TUI 转了 185 次（每圈约 16 ms，就是 Windows 计时器的粒度），即任务进行中事件循环约六到七成的时间在忙渲染。全量测试时几十个进程抢 CPU，写工具那几次异步 I/O 每次都排在渲染后面，几毫秒的工具就显示成"Running write… 10s"，原来每步 10 秒的时限先到。测试里没有逻辑上的竞态：按键直接进控制器（`filterInput`，同步改状态），`/rewind` 的提示和输入框内容在同一段同步代码里设置。
  - 改法（`tui-harness.ts`，25 个 TUI 测试文件共用，只有 TUI 测试引用）：新导出 `TUI_WAIT_MS = 30_000`，harness 里的等待都从它来。`waitFor` 仍按条件轮询，时限从开始或从会话最近一次进展（`requests` 多一个模型请求）起算 `TUI_WAIT_MS`，总共不超过三倍；超时信息带上等了几秒。挂载后等 Ink 接上输入监听改成按墙钟等 `TUI_WAIT_MS`，到时先 `cleanup()` 再抛错（原来数满 3000 次 5 ms 就悄悄往下走）。P79 同时在改这个文件的注册表装配部分，不重叠。`tui-rewind.test.ts`、`todo-memory.test.ts` 核过没有不按条件的等待，没有改动。
  - 测试：`tui-p55` + `todo-memory` 15 个跑两遍全过；用 harness 的其余 23 个文件 272 个：271 过、1 跳过、0 失败；`p56-hub`、`p57-hub`、`p58-hub` 23 个全过。没在全量负载下复现原来的超时（同一台机器上另有三个会话在跑，没去压满它）。
- **#40（冒烟脚本）**：
  - 改法：MCP 服务器子进程起来时就挂上 `close` 的 promise；成功路径上 `mcpServer.kill()`、`llmServer.close(回调)` 加 `closeAllConnections()`（fetch 的 keep-alive 连接不断，`close` 的回调不来）、`esbuild.stop()`，三者都等到，然后不调 `process.exit(0)`、让 Node 自然结束（另外两个 QuickJS 冒烟一直是自然结束，没出现过这个断言）。收尾前挂一个 `unref` 的 10 秒看门狗，关不掉或结束不了就报错退出 1。失败路径（`fail` 里的 `process.exit(1)`）不变。
  - 未在旧版本复现偶发崩溃。修改后在本机连续跑 5 次，退出码均为 0。
- **和规格书的出入**：没有。
- **新发现的问题（建议登记）**：
  1. TUI 任务进行中自身的渲染开销（上面的数字，测的是 ink-testing-library 下的 TUI）：这是 #41 的根，属 `packages/cli/src`，本阶段不动；真实终端里的开销没量。
  2. ext-mcp-http 的 `@` 补全按 `ctx.ui` 的对象身份去重、关会话时不清（`servers.ts` 的 `completing`）：常驻服务 `/reload` 失败、恢复旧扩展时，线程的补全已被 `resetAutocomplete()` 清空，旧扩展的 `session_start` 却因为同一个 `ui` 已在集合里而不再加回去，`@` 补全就没了。读代码推断，没写测试复现。
