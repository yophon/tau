# Phase 79：会话切换、分叉、思考档位事件和 MCP 输出截断搬出内核

> 状态：2026-12-12 已实现并通过本地验证。
> 对应 roadmap 阶段：P79。

## 目标

做完后，内核里不再有"宿主切换会话前问扩展""交互宿主改思考档位时问扩展""把 MCP 输出截在中间"这三样东西。扩展的写法不变：`api.on("session_before_switch", …)`、`api.on("session_before_fork", …)`、`api.on("thinking_level_select", …)` 的事件名、字段、返回值和派发规则都不变，只是由别的包定义和派发（P71 的 `defineEvent`/宿主事件 + `ExtensionEventMap` 声明合并，和 P72、P74、P77a、P78 搬事件的做法一样）。

## 参照

| 来源 | 读后结论 |
|---|---|
| pi v1.4.0（本机 `../pi`） | agent 核心（`packages/agent`）没有这三个事件。`session_before_switch`、`session_before_fork` 由 coding-agent 的 `AgentSessionRuntime` 发（`agent-session-runtime.ts` 143、160 行），`thinking_level_select` 由 `AgentSession.setThinkingLevel` 发（`agent-session.ts` 2694 行）——都是产品层。**拿来的**：分层，事件归会话层/宿主层。核心 `Agent` 有 `clearSteeringQueue`/`clearFollowUpQueue`/`clearAllQueues`，产品层 `AgentSession` 只给一个 `clearQueue()`（两队一起清并交回内容），pi 的宿主（交互模式、RPC）都只用它。 |
| 本仓库 P78（`createTreeNavigation`）、P74（ext-compaction 的 `compactionChannels(events)`）、P71（host-ext 的宿主事件） | 会话事件跟着树导航放进 tau-sessions：同一个导航扩展再定义两个事件，CLI 每个注册表本来就装它（`extension-loading.ts`），CLI 不用改装配；按注册表找到它用事件总线做键，同 ext-compaction 的 `compactionChannels`。思考档位跟 `user_bash`、`project_trust` 一样是交互宿主发的事件，放进 host-ext 的 `UI_HOST_EVENTS`，CLI 的注册表都带 host-ext 插口。 |

## 接口草案

### tau-sessions（`navigation.ts`）

```ts
// moved from the kernel, unchanged: SessionBeforeForkEvent, SessionBeforeForkResult,
// SessionBeforeSwitchEvent, SessionBeforeSwitchResult (merged into ExtensionEventMap)

export interface TreeNavigation {
	/** P79: also defines session_before_fork and session_before_switch. */
	extension: InlineExtension;
	navigate(…): Promise<NavigateResult>; // unchanged
	/** session_before_fork (was ExtensionRegistry.runSessionBeforeFork): handlers in order, a cancel short-circuits; a throwing handler fails the fork. */
	runSessionBeforeFork(event: Omit<SessionBeforeForkEvent, "type">, ctx: ExtensionContext): Promise<NonNullable<SessionBeforeForkResult>>;
	/** session_before_switch (was ExtensionRegistry.runSessionBeforeSwitch): the first cancel wins (pi). */
	runSessionBeforeSwitch(event: Omit<SessionBeforeSwitchEvent, "type">, ctx: ExtensionContext): Promise<{ cancelled: boolean }>;
}

/** The TreeNavigation whose extension a registry loaded (keyed by its event bus, as ext-compaction's compactionChannels). */
export function treeNavigationOf(registry: { readonly events: EventBus }): TreeNavigation | undefined;
```

### host-ext（`index.ts`）

```ts
// moved from the kernel, unchanged: ThinkingLevelSelectEvent, ThinkingLevelSelectEventResult (merged into ExtensionEventMap)
// UI_HOST_EVENTS gains "thinking_level_select".
export interface UiHost {
	// …
	/** Run thinking_level_select before handlers (was the kernel registry's): rewrites chain; cancel short-circuits. */
	runThinkingLevelSelectBefore(event: { currentLevel?: ThinkingLevel; requestedLevel?: ThinkingLevel }, ctx: ExtensionContext): Promise<NonNullable<ThinkingLevelSelectEventResult> & { level?: ThinkingLevel }>;
	/** thinking_level_select after the switch (was the kernel registry's): every handler in order. */
	notifyThinkingLevelSelected(event: { previousLevel?: ThinkingLevel; requestedLevel?: ThinkingLevel; selectedLevel?: ThinkingLevel }, ctx: ExtensionContext): Promise<void>;
}
```

`ThinkingLevel` 留在内核（Agent 的状态、请求字段）。`model_select` 留在内核：扩展的 `api.setModel` 由内核发它。

### ext-mcp-http（`result.ts`）

`truncateMiddle`、`limitToolText` 原样从内核 `tools.ts` 搬来（只有 `limitMcpContent` 用），从包的 index 导出。

### 内核删掉

- 类型 `SessionBeforeForkEvent`、`SessionBeforeForkResult`、`SessionBeforeSwitchEvent`、`SessionBeforeSwitchResult`、`ThinkingLevelSelectEvent`、`ThinkingLevelSelectEventResult` 和它们在 `ExtensionEventMap` 里的三行；`KERNEL_EVENTS` 去掉三个名字。
- `ExtensionRegistry.runSessionBeforeFork`、`runSessionBeforeSwitch`、`runThinkingLevelSelectBefore`、`notifyThinkingLevelSelected`。
- `truncateMiddle`、`limitToolText`。

### CLI

- `navigation-host.ts` 加 `beforeFork(extensions, event, ctx)`、`beforeSwitch(extensions, event, ctx)`：经 `treeNavigationOf(extensions)` 找注册表的导航（`extension-loading.ts` 每个注册表都装），找不到就当没有处理器（放行）。调用处：`modes/headless.ts` 的 `switchTo`、`modes/repl.ts` 的 `/fork`（两处）、`server/hub.ts` 的 `thread/fork`、`server/thread.ts` 的 `beforeSwitch`。
- `server/control.ts` 的 `setThinking` 改调 `uiOf(session.extensions).runThinkingLevelSelectBefore/notifyThinkingLevelSelected`。
- `ask-user.ts`、`hooks-extension.ts` 的订阅写法不变（类型来自 tau-sessions 的声明合并）。
- `extension-loading.ts`、`workspace.ts` 不改。

## Agent 的公开方法（逐个核对）

查了 `packages/**/src`、`packages/**/test`、`examples/`、`docs/`（不含 archive）、README；嵌入方只看文档里写到的用法（roadmap、decisions 记的 gopan、tau-freehand 只用内核部分：建 Agent、跑 `prompt`、读事件），不打开兄弟仓库。

| 成员 | 有人用吗 | 有别的公开成员做同样的事吗 | 结论 |
|---|---|---|---|
| `clearSteeringQueue()`、`clearFollowUpQueue()` | 仓库内未发现调用 | `clearQueue()` 同时清空两队，无法单独保留另一队 | **留** |
| `getActiveTools`/`getAllTools`/`setActiveTools`/`setDefaultTools`/`getDeclaredTools` | CLI、扩展包、测试 | 扩展 api 上的同名动作就是转调它们 | 留 |
| `getCallableTools()` | 内核测试 | 没有（`ctx.tools` 只在工具的上下文里） | 留 |
| `sessionManager()` | ext-compaction（`usage.ts`）、测试 | `extensionContext().sessionManager` 是同一个对象，但在用 | 留 |
| `hasQueuedMessages()` | CLI `server/native.ts` | `ctx.hasPendingMessages()` 转调它，但在用 | 留 |
| `entryIdOf()` | 内核测试 | 没有直接等价的（要从 `sessionManager().buildSessionProjection()` 反查） | 留 |
| `setHostContext()` | 内核测试 | 没有（构造后换宿主成员只有它） | 留 |
| `provider`（getter） | CLI `workspace.ts` | `modelInfo.provider ?? transport.provider ?? "unknown"` 能算出来，但在用 | 留 |
| `flush`、`appendMessage`、`extensionContext`、`model`、`modelInfo`、`transport`、`setModel`、`thinkingLevel`、`setThinkingLevel`、`getSessionUsage`、`setSessionName`、`setLabel`、`nextRequest`、`appendUsage`、`appendCompaction`、`appendContextEdit`、`steer`、`followUp`、`clearQueue`、`isIdle`、`signal`、`abort`、`prompt`、`resume`、`moveLeaf`、`messages` | 都在用 | — | 留 |

## 数据/格式

会话格式、常驻服务协议、RPC、ACP 都不变。

## 行为变化（要知道的）

CLI 用户看到的不变。嵌入方和第三方扩展：

1. **`session_before_fork`、`session_before_switch` 只在装了 tau-sessions 导航扩展（`createTreeNavigation().extension`）的注册表里派发**，宿主改调 `navigation.runSessionBeforeFork/runSessionBeforeSwitch`（或 `treeNavigationOf(registry)?.…`）。CLI 每个注册表都装。原来也只有宿主调 `registry.runSessionBefore…` 时才有这两个事件。
2. **`thinking_level_select` 只在带 host-ext 插口（`createUiHost().points`）的注册表里派发**，宿主改调 `uiHostOf(registry).runThinkingLevelSelectBefore/notifyThinkingLevelSelected`。CLI 每个注册表都带。
3. 没有定义者的注册表里，订阅这三个名字的扩展照常加载，名字列进 `undefinedEvents()`（P71 的规则）。
4. `limitToolText`、`truncateMiddle` 改从 `@yophon/tau-ext-mcp-http` 引。

## 范围内

- 上面的搬迁和删除、CLI 调用处、过时注释（内核 `errors.ts` 的 `cancelled`、`ExtensionEventMap` 的说明、CLI `ui-host.ts`、`navigation-host.ts`、sessions 和 host-ext 的文件头）。
- 测试：
  - 内核 `extensions.test.ts` 的 thinking_level_select 一例搬进 host-ext（断言不改，只改装配）；`retry-and-actions.test.ts` 的 session_before_switch 一例搬进 tau-sessions（断言不改）；`tools.test.ts` 的 truncateMiddle 一例搬进 ext-mcp-http。
  - 内核新增 `kernel-exclusions.test.ts`，验证事件所有权、截断函数导出和两种队列的独立清理。
  - tau-sessions 新增：fork 的取消短路、不装扩展时放行、`treeNavigationOf`。host-ext 新增：宿主事件里有 `thinking_level_select`，没有插口的注册表不派发。
  - CLI：`p44-hooks` 的 SessionEnd 一例改经导航派发（断言不改）；`p57-hub` 和 TUI 测试的工作区装上导航扩展（和 CLI 的 `extension-loading.ts` 一样），断言不改。
- 同步更新 roadmap、架构说明、决策记录和 CHANGELOG。

## 范围外（明确不做，防蔓延）

- 自动续跑、队列语义、SSE、token 估算、工具能力、`model_select`（内核自己发）。
- 改三个事件的名字、字段、合并规则；让 `Agent.setThinkingLevel` 或扩展的 `api.setThinkingLevel` 发 `thinking_level_select`（P71 记过的不对称，照旧）。
- `extension-loading.ts`、`workspace.ts` 的装配；gopan、tau-freehand。

## 验收清单

- [x] 内核源码（注释除外）grep 不到：`SessionBeforeFork`、`SessionBeforeSwitch`、`session_before_fork`、`session_before_switch`、`ThinkingLevelSelect`、`thinking_level_select`、`runSessionBefore`、`runThinkingLevelSelectBefore`、`notifyThinkingLevelSelected`、`truncateMiddle`、`limitToolText`。
- [x] 搬走的三例断言不改，在新包里通过；新增用例通过。
- [x] CLI 的 `p44-hooks`、`p57-hub`、`tui-features` 断言不改，通过。
- [x] 新旧包均通过类型、纯度、结构和格式检查。
- [x] 数字记入实施记录。
- [x] 本地综合验证通过。`npm run check`、全套测试（1,661 通过、4 跳过、0 失败）、`npm run smoke:pack` 和 Windows QuickJS MCP 冒烟（连续 5 次）均通过。

## 风险与开放问题

- **技术债 #42**：内核的测试工程看不到别的包对 `ExtensionEventMap` 的声明合并，内核测试经 `test/navigate.ts` 引到 tau-sessions 的 `navigation.ts`，所以新定义的两个事件和树事件一样用带类型转换的 `define`；被搬走的事件的内核测试搬去各自的包，不留在内核里写 `api.on("session_before_switch", …)`。
- **CLI 的测试工作区**（`p57-hub`、`tui-harness`）自己装注册表，没有导航扩展就不派发这两个事件，所以要装上，和真 CLI 一致。
- **第三方宿主**：调过 `registry.runSessionBefore…`、`runThinkingLevelSelectBefore` 的要改（见"行为变化"）。

## 实施记录（2026-12-12）

- **内核**（只删，不加）：`extension-events.ts` 删掉 6 个类型和事件表里的 3 行，`ThinkingLevel` 和 `ExtensionEventMap` 的注释改成现在谁定义哪些事件；`extensions.ts` 删掉 `KERNEL_EVENTS` 里的 3 个名字和 4 个派发方法；`tools.ts` 删掉 `truncateMiddle`、`limitToolText`（连同用不着了的 `utf8CodePointLength` 引用）；`index.ts` 少 8 个导出；`errors.ts` 的 `cancelled` 注释改举 ext-compaction 的 `session_before_compact`。
- **tau-sessions**：`navigation.ts` 收下 4 个类型和声明合并；`createTreeNavigation()` 的扩展多定义两个事件（同树事件用带类型转换的 `define`，技术债 #42），`TreeNavigation` 加 `runSessionBeforeFork`、`runSessionBeforeSwitch`（规则一字不改）；新导出 `treeNavigationOf(registry)`，按注册表的事件总线记下它第一个加载的导航。
- **host-ext**：`index.ts` 收下 `ThinkingLevelSelectEvent`、`ThinkingLevelSelectEventResult` 和声明合并，`UI_HOST_EVENTS` 加 `thinking_level_select`，`UiHost` 加 `runThinkingLevelSelectBefore`、`notifyThinkingLevelSelected`（规则一字不改：after 阶段逐个 await，不走错误汇）。
- **ext-mcp-http**：`result.ts` 收下两个函数（原样），包的 index 导出。
- **CLI**：`navigation-host.ts` 加 `beforeFork`、`beforeSwitch`（经 `treeNavigationOf` 找注册表的导航，找不到就没有处理器、放行）；`modes/headless.ts`、`modes/repl.ts`（两处）、`server/hub.ts`、`server/thread.ts` 改调它们；`server/control.ts` 改调 `uiOf(...).runThinkingLevelSelectBefore/notifyThinkingLevelSelected`；`ui-host.ts` 注释。`extension-loading.ts`、`workspace.ts` 没动：每个注册表本来就装 `createTreeNavigation().extension` 和 host-ext 插口。没有新的包依赖。
- **测试**：内核三例搬走（`extensions.test.ts` → `host-ext/test/host-ext.test.ts`，`retry-and-actions.test.ts` → `sessions/test/navigation.test.ts`，`tools.test.ts` → 新文件 `ext-mcp-http/test/result.test.ts`），断言不改；内核新增 `kernel-exclusions.test.ts`（3 例：三个名字不是内核事件、没人定义时列进 `undefinedEvents`、包能 `defineEvent` 它们、注册表没有派发方法；内核出口没有两个截断函数；`Agent` 能单独清空每个队列，也能取回两队内容）；tau-sessions 新增 2 例（fork 的顺序、取消短路、处理器抛错；`treeNavigationOf`、两个导航时第一个拥有、没装扩展时放行）；host-ext 新增 1 例（有插口时归宿主、没插口时列进 `undefinedEvents`、没挂注册表的 UiHost 原样放行）。CLI：`p44-hooks` 的 SessionEnd 一例改经导航派发；`p57-hub` 和 `tui-harness.ts` 的测试工作区装上导航扩展（和 `extension-loading.ts` 一样），断言都不改。`barrel.test.ts` 顺手改掉一句 P78 留下的过时注释（`navigateTo` → `moveLeaf`）。
- **跑过的命令和结果**（都是 `node --test --test-concurrency=1`）：
  - 内核 `extensions`、`tools`、`retry-and-actions`、`barrel`、`p78`、`p79`、`p71`、`p73`：39 个全过。
  - `sessions/test/*`、`host-ext/test/*`、`ext-mcp-http/test/*`：132 个全过。
  - CLI `p44-hooks`、`p57-hub`、`tui-features`：44 个全过（含 `session_before_switch`/`session_before_fork` 拒绝、SessionEnd、`/thinking`、`/new`）。
  - CLI `modes`、`p58-hub`、`p62`、`tui-commands`、`tui-p37`、`tui-p38`、`p78`：86 个全过；`p58-tui`、`tui-p34`：26 个全过。
  - e2e（真 CLI、mock 模型）：`e2e.test.ts --test-name-pattern=fork`（REPL `/fork` 经真工作区的导航问两个事件）1 个过。
  - 内核 `tool-surface`、`run-slot`、`p74`、`p77b` 与 `ext-compaction/test/*`（都经 tau-sessions 的导航）：84 个全过。
  - 兼容性复核后保留了单独清理两类队列的接口。
- **数字**：本阶段减少 151 行。含 P78a 的 48 行净增，内核共 7,266 行、26 个文件、216 个公开导出。只引入 `Agent` 时压缩后为 53,182 字节。
- **和规格书的出入**：没有。
