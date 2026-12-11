# Phase 78：斜杠命令和 `/tree` 导航策略搬出内核 规格书

> 状态：已确认方向，细节待审（2026-12-11）。用户原话：「做1、2吧，3以后再说，按你建议来」（2026-12-11）。第 1 项是斜杠命令的解析、分发和命令表，第 2 项是 `/tree` 导航的策略，两项合成本阶段；第 3 项（`sse.ts`、token 估算）以后再说，不在本阶段。两项最初来自用户转来的另一个 agent（Codex）的意见，代码情况已按 HEAD 核对属实。
> 约束：**不删任何能力**，只按层定去向（用户定的原则：去留看属于哪一层，不看现在有没有人用）。内核只留机制（数据格式、执行流程、钩子），不留界面、交互语法这类上层概念。
> 对应 roadmap 阶段：Phase 78。依赖 P75（权限和审批外置）、P76（重试和备用模型外置）、P77a（provider 事件桥、计价、图片）、P77b（界面契约搬去 host-ext、新增 `hostContext`、过渡用的宿主动作 `commandOutput`）。都改 `agent.ts`、`extensions.ts`、`extension-types.ts`、`index.ts`，顺序实施：P75 → P76 → P77a → P77b → P78。本文的代码位置、行数、导出数都按 HEAD `5cdff94`（P74 之后）读，**凡和 P75–P77b 交叉的地方以 P75–P77b 落地后的代码为准**。

## 目标

做完后，内核里不再有"命令""以 `/` 开头的输入""选中一条消息意味着什么""编辑器里放什么"这些概念：

1. **斜杠命令 → `@yophon/tau-host-ext`**。命令表（`registerCommand`、`getCommands`、`RegisteredCommand`、重名后缀规则）、命令执行和结果处理、`command_prompt` 事件、"把一段文字当输入处理"（原 `sendUserMessage({ expandPromptTemplates })`）都归宿主扩展点。CLI 里四份重复的分发（内核 `runSentCommand`、headless、REPL、常驻服务的 `runCommand`）合成 host-ext 的一份。P77b 留下的过渡口子 `commandOutput` 一起删掉。
2. **`/tree` 导航策略 → `@yophon/tau-sessions`**。选中后去哪个节点、要不要给离开的分支做摘要（`session_before_tree` 钩子、摘要函数）、标签标在哪、编辑器里放什么（`editorText`），连同 `session_before_tree`/`session_tree` 两个事件，都归会话包。内核只留**移动叶子的机制**：在 Agent 的操作锁里读当前叶子、写入移动（可带一条 `branch_summary` 和一个标签）、刷新消息视图、恢复工具集。

检验标准（Codex 提的，采纳）：**一个没有编辑器、没有斜杠命令、只收结构化请求的宿主，也能完整使用会话分支能力**——切到任意节点、带或不带摘要、带标签、扩展收到树事件、恢复会话后路径正确。

## 参照

| 来源 | 读后结论 |
|---|---|
| pi v1.4.0（本机 `D:/shidonglong/yophon/pi`） | agent 核心（`packages/agent/src`）里**既没有命令也没有树导航**（grep `registerCommand`、`navigateTree`、`expandPromptTemplates`、`session_before_tree` 均无）。两者都在 coding-agent 的 `AgentSession`：`prompt()`/`sendUserMessage()` 的 `expandPromptTemplates` 与 `_tryExecuteExtensionCommand`（`agent-session.ts` 2097–2180、2427–2454），`navigateTree()` 返回 `editorText`/`summaryEntry`（4022–4027）。会话层只给原语：`branch(id)`、`resetLeaf()`、`branchWithSummary()`（`session-manager.ts` 1579–1600）。**拿来的**：分层——命令和树导航是产品层的事，核心只给"移动叶子（可带摘要）"的原语。**偏离的**：pi 的互斥由单一产品的 `AgentSession` 保证；tau 有多个宿主，"移动叶子时不能同时跑一轮"这条保证留在内核的操作锁里，由 `moveLeaf` 提供。 |
| 本仓库 P43、P44（`expandPromptTemplates`、`command_prompt`）、P38c（选中用户消息回到父节点、原文回编辑器）、P40d（摘要指令、标签）、P50（导航拆出 `agent.ts`）、P71（宿主扩展点、`defineEvent`）、P74（摘要函数由 ext-compaction 提供） | 现在的命令分发有四份：内核 `agent.ts` 937–971（扩展发的）、`cli/src/modes/headless.ts` 340–365、`cli/src/modes/repl.ts` 300–339、`cli/src/server/ui.ts` 322–342（TUI、RPC 经常驻服务的 `command/run` 走这里）。查表、执行、`command_prompt`、拼提示词四步各写了一遍，内核那份不跑 `command_prompt`（`command_prompt` 的定义是"用户敲的命令"，见 `extension-events.ts` 141 行注释）。导航：`navigation.ts` 全文 179 行，调用方只有 `cli/src/modes/repl.ts` 559 行和 `cli/src/server/control.ts` 138、148 行（TUI 经常驻服务的 `thread/navigate`）。 |
| Codex 会话（用户转来，2026-12-10） | 提出这两项和"结构化宿主"检验标准，采纳。它另提的"token 估算搬去 ext-compaction"不在本阶段（用户：「3以后再说」）。 |

## 接口草案

### 内核：移动叶子的机制（`agent.ts`；`navigation.ts` 缩成这一块，或并入 `agent.ts`，实施时定）

```ts
/** A move of the session's leaf (P78, D78): where it goes, and what is written with it. */
export interface LeafMove {
	/** The entry the leaf moves to; null = before the first entry. */
	leafId: string | null;
	/** Written at the new position as a branch_summary entry; the leaf then sits on it. */
	branchSummary?: { summary: string; details?: unknown; usage?: Usage; fromHook?: boolean };
	/** A label written after the move: on `entryId`, or on the branch_summary entry this move writes when absent. */
	label?: { text: string; entryId?: string };
}

export interface LeafMoveResult {
	/** False when `plan` returned undefined or the operation was aborted before the move was written. */
	moved: boolean;
	oldLeafId: string | null;
	newLeafId: string | null;
	/** The branch_summary entry the move wrote. */
	summaryEntry?: SessionEntry;
}

class Agent {
	/**
	 * Move the session's leaf (P78: the mechanism under /tree; was part of navigateTo). Holds the
	 * agent's "navigate" operation while `plan` runs and the move is written: prompt()/resume() and
	 * other moves are refused (busy), messages extensions send meanwhile land on the new path, and
	 * `signal`/abort() cancel. `plan` sees the leaf as it is under the lock (pending writes flushed)
	 * and returns the move, or undefined to leave the leaf where it is. A plan that throws fails the
	 * move; the operation is released either way. No events: the policy that calls this fires its own.
	 */
	moveLeaf(
		plan: (state: { oldLeafId: string | null; signal: TauAbortSignal }) => LeafMove | undefined | Promise<LeafMove | undefined>,
		options?: { signal?: TauAbortSignal },
	): Promise<LeafMoveResult>;
}
```

写入步骤照搬 `runNavigation` 的后半段（`navigation.ts` 154–176）：`session.moveTo(leafId, branchSummary)` → 有 `label` 时 `appendLabel(label.entryId ?? summaryEntry.id, text)` → `refresh()` → `restoreToolsFromTranscript()`，都在 `enqueueWrite` 里。`branchSummary.usage` 原样写入；现在的 `host.priced(...)` 随 P77a 计价外置已经不在内核（以 P77a 为准）。

`AgentOperation` 的 `"navigate"` 名字保留（`busy` 错误文字"while navigating"不变）。

### 内核：两处通用的小改（给宿主扩展点用，不含命令概念）

```ts
/** The registry as its host's extension points see it (P71; P78: + hostAction, reportError). */
export interface ExtensionRegistryHandle {
	channel<K extends EventName>(event: K): EventChannel<K> | undefined;
	/** The attached agent's or host's action, if any (the registry's public hostAction). */
	hostAction<K extends keyof ExtensionHostActions>(name: K): ExtensionHostActions[K];
	/** Report a failure the way the kernel reports extension errors (the registry's public reportError). */
	reportError(event: string, message: string): void;
}

export interface ExtensionHostActions {
	// …existing…
	/** The extension context handlers get (P78; the Agent attaches it): host points that run extension code use it. */
	extensionContext?(): ExtensionContext;
}
```

两个方法 `ExtensionRegistry` 本来就公开（`extensions.ts` 505、851 行），这里只是放进句柄的类型；Agent 构造时挂 `extensionContext: () => this.extensionContext()`（和挂其他宿主动作在同一处，`agent.ts` 437 行）。

### host-ext：命令（`packages/host-ext/src/commands.ts`，从内核原样搬来的部分名字不变）

```ts
// moved from the kernel, unchanged: RegisteredCommand, RegisteredCommandResult, CommandCompletion,
// CommandPromptEvent, CommandPromptEventResult, commandPromptContent

/** The command members of the host api (P78: were the kernel's registerCommand/getCommands, and sendUserMessage's expandPromptTemplates). */
export interface CommandHostApi {
	/** Register a slash command. The same extension registering a name again replaces it; another extension's gets `name:N` (P44). */
	registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "invocationName">): void;
	/** Commands registered in this session (pi getCommands; `source` is the registering extension). */
	getCommands(): { name: string; description: string; source: string }[];
	/**
	 * Handle text like typed input (pi sendUserMessage's expandPromptTemplates): when it names a
	 * registered command, run it and return true — the prompt it returns is sent with the text's
	 * images and `deliverAs`, text it returns goes to ctx.ui.notify, a failure is reported as the
	 * kernel did ("send_user_message"). False when it names none: the caller sends it as a message.
	 */
	runCommandText(content: UserContent, options?: { deliverAs?: "steer" | "followUp" }): boolean;
}

export interface UiHostApi extends CommandHostApi { /* …P71 members unchanged… */ }

/** What running a command came to: hosts show `text`, send `content`, say `blocked`. */
export type CommandOutcome =
	| { kind: "unknown" }
	| { kind: "output"; text: string }
	| { kind: "prompt"; content: UserContent }
	| { kind: "blocked"; reason?: string }
	| { kind: "done" };

export interface UiHost {
	// …P71 members…
	readonly commands: ReadonlyMap<string, RegisteredCommand>;
	/**
	 * Run a registered command (P78: the one dispatch the kernel's runSentCommand, headless, the REPL
	 * and the hub's runCommand each had). `typed` input runs command_prompt handlers on the prompt a
	 * command returns (P44: only what the user typed); `images` join that prompt (a sent message's).
	 */
	runCommand(
		name: string,
		args: string,
		ctx: ExtensionContext,
		options?: { typed?: boolean; images?: ImageContent[] },
	): Promise<CommandOutcome>;
}

// UI_HOST_EVENTS gains "command_prompt" (host-defined, dispatched by runCommand); its types are
// merged into ExtensionEventMap as P71 did for user_bash.
```

- 重名规则、同一扩展重复注册替换、失败回滚，原样从 `extensions.ts` 279–306、320–329 搬来，回滚走 `HostStaging.onRollback`，冲突走 `staging.warn`（和 P71 搬快捷键、flag 一样）。
- `runCommandText` 的解析规则照内核 `commandOf`（`agent.ts` 937–948）：文本部分用 `\n` 拼起来，`/` 开头，名字到第一个空白为止。它用句柄的 `hostAction("extensionContext")` 拿上下文、`hostAction("sendUserMessage")` 发提示词、`reportError` 报错。
- 各宿主**解析敲进来的文字**的规则不动（headless 和 RPC 用正则 `^\/([\w:-]+)`，REPL 按第一个空格，TUI 用 `parseCommandLine`），因为它们和各自的内置命令交织在一起；统一的是解析之后的查表、执行、`command_prompt`、拼提示词。

### 扩展包怎么注册命令

纯 ES 扩展包不能假定宿主有 host-ext。照 ext-resources 用 `registerDiagnostic?.()` 的先例（`ext-resources/src/index.ts` 47–51、619 行），只 `import type`，可选调用：

```ts
import type { CommandHostApi } from "@yophon/tau-host-ext"; // types only: nothing is bundled

const commands = api as ExtensionAPI & Partial<CommandHostApi>;
commands.registerCommand?.("memory", { description: "…", handler: … });
```

涉及 6 个包、12 处：ext-loop-detection（1）、ext-lsp（1）、ext-mcp-http（`prompts.ts` 2、`servers.ts` 1）、ext-memory（2）、ext-resources（3）、ext-subagents（2）。CLI 自己的 7 处（`background`、`hooks-extension`、`loop`、`permission-commands` ×2、`statusline`、`todo`）类型上就是 `ExtensionAPI<UiHostApi>`，写法不变。

`/loop`（`cli/src/loop.ts` 144 行）改成：

```ts
const expand = !job.prompt.startsWith("/mcp__");
if (!(expand && api.runCommandText(job.prompt))) api.sendUserMessage(job.prompt);
```

### tau-sessions：`/tree` 导航（`packages/sessions/src/navigation.ts`）

```ts
// moved from the kernel, unchanged: BranchSummarizer, CollectEntriesResult, collectEntriesForBranchSummary,
// TreePreparation, SessionBeforeTreeEvent, SessionBeforeTreeResult, SessionTreeEvent
// (the two events merged into ExtensionEventMap, as ext-compaction does for its own)

/** Where selecting an entry takes the leaf, and what goes back to the editor. */
export interface NavigationTarget {
	leafId: string | null;
	editorText?: string;
}

/** pi's choice (P38c): a user or custom message moves the leaf to its parent and its text goes back to edit; anything else is the leaf itself. */
export function editTarget(entry: SessionEntry): NavigationTarget;

export interface NavigateOptions {
	summarize?: boolean;
	customInstructions?: string;
	replaceInstructions?: boolean;
	label?: string;
	signal?: TauAbortSignal;
	/** Writes the summary when no session_before_tree handler supplied one (@yophon/tau-ext-compaction's Compaction.summarizer). Absent: no summary. */
	summarizer?: BranchSummarizer;
	/** Where the selected entry takes the leaf; default editTarget. A host may continue after the message instead. */
	target?: (entry: SessionEntry) => NavigationTarget;
}

export interface TreeNavigation {
	/** Register in the agent's registry: owns session_before_tree and session_tree (names unchanged). Without it navigate still works, without events. */
	extension: InlineExtension;
	/** /tree (was Agent.navigateTo): same steps, results and errors, on Agent.moveLeaf. */
	navigate(
		agent: Agent,
		entryId: string,
		options?: NavigateOptions,
	): Promise<{ cancelled: boolean; editorText?: string; summaryEntry?: SessionEntry }>;
}

/** One per registry (like createCompaction): the events it dispatches are that registry's. */
export function createTreeNavigation(): TreeNavigation;
```

`navigate` 把 `runNavigation`（`navigation.ts` 86–178）整段放进 `agent.moveLeaf` 的 `plan` 里：找目标条目、收集离开的条目、跑 `session_before_tree`（合并规则、取消即停、处理器出错就让导航失败，原样照 `extensions.ts` 795–811，不 guarded）、按需调摘要函数（中止即取消）、按 `target` 定叶子和 `editorText`、按"有摘要标在摘要上、没有标在目标上"给出 `label`。移动成功后在锁外发 `session_tree`（和现在一样在移动之后发）。`oldLeafId === entryId` 时 plan 返回 undefined，结果 `{ cancelled: false }`，和现在一样。

### CLI

- **命令**：
  - `workspace.ts`：注册表已经用 `createUiHost().points`，命令自然落到 host-ext。
  - `modes/headless.ts`、`modes/repl.ts`、`server/ui.ts` 的分发改调 `uiHostOf(registry).runCommand(name, args, agent.extensionContext(), { typed: true })`，各自按 `CommandOutcome` 打印、开一轮、报 blocked。`server/ui.ts` 前后的 `agent.flush()`、`syncMessages()` 留在宿主。
  - 读命令表的地方（`server/ui.ts` 307、362 行，`server/native.ts` 62 行，`modes/acp.ts` 391 行，`modes/repl.ts` 309 行的 `/help`）改读 `uiHostOf(registry).commands`。
  - `hooks-extension.ts` 订阅 `command_prompt` 写法不变，类型改从 host-ext 来。
  - 去掉 P77b 挂的宿主动作 `commandOutput`。
  - 协议（`protocol` 的 `command/run`、命令列表）不变；TUI、RPC 走常驻服务，不用改分发。
- **导航**：每个 Agent 建一个 `createTreeNavigation()`，`extension` 放进注册表（和压缩扩展同处装配）；`modes/repl.ts` 559 行、`server/control.ts` 138、148 行改调 `navigation.navigate(agent, …)`，参数和对结果的处理不变（`editorText` 照旧回到 `thread/navigate` 的结果里）。`todo.ts` 订阅 `session_tree` 写法不变。`compaction-host.ts` 的 `BranchSummarizer` 改从 tau-sessions 引。
- **ext-compaction**：`Compaction.summarizer` 的返回类型 `BranchSummarizer` 改从 tau-sessions `import type`，`package.json` 加依赖。

## 数据/格式

会话格式不变：`branch_summary`（含 `fromId`、`fromHook`）、`label` 条目照旧由内核写。常驻服务的协议、ACP 的可用命令列表、RPC 的命令都不变。

## 行为变化（要知道的）

CLI 用户看到的都不变。变的是嵌入方和第三方扩展：

1. **`Agent.navigateTo` 删掉**。宿主改用 tau-sessions 的 `createTreeNavigation().navigate(agent, …)`，结果和错误一样；只想移动叶子的宿主直接调 `agent.moveLeaf`。直接调 `moveLeaf` 不发树事件；要事件就走 `navigate` 并注册它的 `extension`。
2. **`session_before_tree`、`session_tree` 只在注册了导航扩展的注册表里有**。CLI 每个 Agent 都注册；没注册的宿主原来也只有在调 `navigateTo` 时才有这两个事件。
3. **没有 host-ext 宿主扩展点的宿主里，扩展的命令不再登记**。原来登记了也没人分发，看不出区别。仓库里的扩展包都改成可选调用；第三方扩展如果无条件调 `api.registerCommand(...)`，在这种宿主里会加载失败（回滚并记进 `loadErrors`），要改成 `registerCommand?.(...)`。这和 P71 搬快捷键、flag 时一样。
4. **`sendUserMessage` 不再有 `expandPromptTemplates` 选项**。改用 host-ext 的 `api.runCommandText(…)`。第三方扩展还传这个选项的，那段文字会被当普通消息发给模型。仓库里只有 `/loop` 用，已改。
5. **扩展发出的命令照旧不跑 `command_prompt`**（保持现状），敲进来的命令照旧跑。

## 范围内

- 内核：删命令和导航策略（见下"验收清单"第一条的 grep 名单）；加 `moveLeaf`、`LeafMove`、`LeafMoveResult`，句柄加 `hostAction`、`reportError`，宿主动作加 `extensionContext`；删 P77b 的 `commandOutput`。
- host-ext：`commands.ts`（命令表、`runCommand`、`runCommandText`、`command_prompt` 事件和类型），`UiHostApi`、`UiHost`、`UI_HOST_EVENTS` 跟着加。
- tau-sessions：`navigation.ts`（`createTreeNavigation`、`editTarget`、搬来的类型和 `collectEntriesForBranchSummary`）。
- 6 个扩展包改可选调用；CLI 和 ext-compaction 见上。
- 测试：
  - 内核里命令相关的用例（`p43`、`p44`、`p71`、`registry`）搬进 host-ext，断言不改，只改装配。
  - 导航相关的用例（`branch`、`p40`、`p42`、`p74`、`run-slot` 中导航部分，`barrel`、`tool-surface` 的导出名单）搬进 tau-sessions 或改成 `moveLeaf`。
  - 内核新增 `p78.test.ts`，覆盖 `moveLeaf`。
  - 6 个扩展包和 CLI 里读 `registry.commands` 的测试改读 `uiHostOf(registry).commands`。
  - ext-compaction 的 `control`、`run-slot` 改走 tau-sessions 的 `navigate`。
  - 粗数：命令相关测试文件 27 个，导航相关 9 个。
- 文档：architecture、decisions（D78；P43、P44、P38c、P50 的相关条目标注）、roadmap、CHANGELOG、README（包表和"扩展能注册命令"的描述）。

## 范围外（明确不做，防蔓延）

- 统一各宿主解析敲进来的文字的规则、合并内置命令。
- 改命令的重名规则、`/help` 的样子、补全、协议字段。
- 改 `/tree` 的交互（选中用户消息回父节点、原文回编辑器照旧）。
- `session_before_switch`、`session_before_fork`：也是宿主层的会话操作，按同样的道理可以去 tau-sessions，本阶段不动，记一笔留给以后。
- 第 3 项（`sse.ts`、token 估算）：用户说以后再说。
- gopan、tau-freehand 不改（见"风险"一节的影响）。

## 验收清单

- [ ] 内核源码（注释除外）grep 不到：`registerCommand`、`getCommands`、`RegisteredCommand`、`commandOf`、`runSentCommand`、`commandPromptContent`、`expandPromptTemplates`、`command_prompt`、`commandOutput`、`navigateTo`、`editorText`、`TreePreparation`、`session_before_tree`、`session_tree`、`BranchSummarizer`、`collectEntriesForBranchSummary`。
- [ ] 内核 `p78.test.ts`（`moveLeaf`）：
  - plan 看到的是锁内、写入已落盘后的叶子；
  - plan 运行期间 `prompt()` 报 busy，扩展的 `sendMessage` 落在新路径上；
  - 中止时不移动、叶子不变，`moved: false`；
  - `branchSummary` 写成新位置上的 `branch_summary`（带 `fromId`、`fromHook`），`label` 缺省标在摘要条目上，给了 `entryId` 就标在那；
  - 移动后消息视图刷新、工具集按新路径恢复；
  - plan 抛错时错误原样抛出、锁释放；plan 返回 undefined 时什么都不写。
- [ ] host-ext：
  - 搬来的命令用例断言不改：重名 `name:1`/`name:2`、同扩展替换、加载失败回滚、`hidden`、补全、`getCommands` 的 `source`；
  - `runCommand` 五种结果；`typed` 时 `command_prompt` 能拦下，不 `typed` 时不跑；
  - `runCommandText` 命中和不命中、图片并进提示词、`deliverAs` 传下去、文字结果走 `ctx.ui.notify(…, "info")`、出错走 `reportError("send_user_message", …)`。
- [ ] 6 个扩展包：带 host-ext 宿主扩展点时命令照旧登记；不带宿主扩展点的注册表里照常加载、不登记命令、不报错。
- [ ] tau-sessions：
  - 搬来的导航用例断言不改，只改调用：摘要、取消、指令覆盖、标签、`fromHook`、中止取消、摘要失败的错误；
  - 不注册 `extension` 时 `navigate` 照常工作，只是没有事件。
- [ ] **结构化宿主**：测试里用不装 host-ext 的注册表、不碰 `editorText`，只调 `navigate(agent, id, { target: (entry) => ({ leafId: entry.id }) })` 和 `agent.moveLeaf`。要能切到任意节点（含用户消息本身）、带摘要、带标签，扩展收到 `session_before_tree`/`session_tree`，`restoreSession` 恢复后路径正确。
- [ ] CLI 里命令和 `/tree` 相关测试（`modes`、`p36`、`p37`、`p41`、`p44-hooks`、`p44-loop`、`p45-lsp`、`p57-hub`、`p60-acp`、`statusline`、`tui-commands`、`tui-features`、`tui-p34`）断言不改。
- [ ] e2e（真 CLI，mock 模型，临时 HOME）：
  - TUI 里 `/tree` 选中一条用户消息，回到它之前，原文进输入框；
  - REPL 的 `/tree <id>`、`/tree <id> --no-summary`；
  - 常驻服务的 `thread/navigate` 照旧返回 `editorText`，摘要失败时问要不要不带摘要；
  - 扩展命令在 TUI、REPL、headless、RPC、ACP 里的文字结果和提示词结果；
  - UserPromptExpansion 用户钩子拦下敲进来的命令；
  - `/loop` 定时触发一个 skill 命令（`/skill:x`）会展开，`/mcp__…` 原样发给模型。
- [ ] 数字记入实施记录。
- [ ] DoD 通用项（见 development.md）。

## 决策（实现后记入 decisions.md）

- D78：内核没有"命令"和"树导航策略"的概念。命令表、执行、`command_prompt`、"把文字当输入处理"在 `@yophon/tau-host-ext`；`/tree` 的策略（去哪个节点、摘要、标签、`editorText`）和两个树事件在 `@yophon/tau-sessions`。内核只提供：`Agent.moveLeaf`（在操作锁里移动叶子，可带 `branch_summary` 和标签），以及给宿主扩展点用的句柄方法 `hostAction`、`reportError` 和宿主动作 `extensionContext`。取代 P43 里"内核解析 `/`"、P50 里"导航在内核"的部分；P77b 的 `commandOutput` 作废。

## 设计选择（按推荐定，2026-12-11 用户「按你建议来」）

1. **命令表放哪**。按推荐定：**host-ext**。命令和快捷键是同一类东西（扩展登记、宿主呈现给用户），P71 已经把快捷键、flag 放在这。不另开新包：注册表只收一组宿主扩展点（`ExtensionRegistry.load({ host })`），新包要么并进 UiHost，要么让内核改成收多组，徒增接线。
2. **纯 ES 扩展包怎么注册**。按推荐定：**可选调用**，只引 host-ext 的类型，照 `registerDiagnostic?.()` 的先例。不选"内核留一个什么都不做的 `registerCommand`"：那样内核里还是有命令的概念。
3. **扩展发命令（pi 的 `expandPromptTemplates`）**。按推荐定：**host-ext 的 api 成员 `runCommandText`**，内核删掉这个选项。不选"内核留选项、转交宿主动作"：那样内核还得认识 `/`。也不选"不给扩展入口、只让 CLI 给 `/loop` 注入分发函数"：第三方扩展就没了这个能力。
4. **host-ext 怎么拿到上下文和发消息**。按推荐定：句柄加 `hostAction`、`reportError`（注册表本来就公开），Agent 挂宿主动作 `extensionContext`。不选经 P77b 的 `hostContext` 绑上下文：那只给了上下文，发消息还得另走一条路。
5. **分发合成一份**。按推荐定：`UiHost.runCommand(…)` 返回结果，显示和发送由宿主自己做；解析敲进来的文字的规则不统一（见"范围外"）。
6. **扩展发的命令跑不跑 `command_prompt`**。按推荐定：**不跑**，保持现状（这个事件的定义是用户敲的命令）。
7. **导航策略放哪**。按推荐定：**tau-sessions**。列出、打开、分叉会话已经在这，树导航是同一类宿主级会话操作；它是纯 ES，CLI 和 host-browser 本来就依赖它。不另开新包（一百多行）。不放 CLI：第三方宿主就没有现成的 pi 式 `/tree` 了，等于删能力。不放 ext-compaction：不带摘要的导航和压缩无关。
8. **内核机制的形状**。按推荐定：**回调式 `moveLeaf(plan)`**，在锁里读旧叶子、跑策略（可能要等摘要）、写入，锁的范围不外泄。不选"公开 `beginOperation`/`endOperation`"：宿主忘了释放就卡死。不选"只给一步写入 `moveLeaf(target, summary)`"：摘要就在锁外算了，期间用户发的消息会让旧叶子变掉，摘要和实际离开的分支对不上。
9. **标签标在哪**。按推荐定：`LeafMove.label = { text, entryId? }`，缺省标在这次写的摘要条目上。"有摘要标摘要、没有标目标"这条规则由策略按这个写法给出，内核不知道。
10. **两个树事件**。按推荐定：原名移交 tau-sessions（`defineEvent`，像 P72 的 `subagent_start/stop`、P74 的压缩事件），合并规则和"出错即失败"原样搬。CLI 的订阅不用改。
11. **`BranchSummarizer` 归谁**。按推荐定：归调用它的 tau-sessions，ext-compaction `import type` 并加依赖（只引类型，不进打包）。
12. **选中消息后去哪**。按推荐定：缺省 pi 的做法（`editTarget`），`target` 选项可以换，比如"从这条之后继续"。
13. **`navigateTo` 留不留兼容别名**。按推荐定：**不留**。留着它内核里就还有 `editorText`；tau 不受 pi 接口限制。

## 风险与开放问题

- **第三方扩展**：无条件调 `registerCommand`、传 `expandPromptTemplates` 的要改（见"行为变化"3、4）。仓库内已全部覆盖。
- **一个注册表一个导航实例**：`createTreeNavigation()` 和 `createCompaction()` 一样按注册表建；拿 A 注册表的实例去导航 B 的 Agent，事件会发错地方。CLI 在同一处装配，验收的 e2e 覆盖常驻服务的多线程。
- **gopan**（本机 e7d55ab，仍在 P70 之前的包上，用户说不急同步）：不分发命令、不调 `navigateTo`。它装的 ext-memory、ext-mcp-http 会登记命令，P78 之后在它没有 host-ext 的注册表里不再登记，原来也没人分发，看不出区别。同步时 P78 不需要额外改动。
- **tau-freehand**（29f639b）：不用命令、不用导航、不订阅树事件，不受影响。
- **host-browser**：不用命令和导航，不受影响。
- 实施时发现 P75–P77b 改过的接口（`ExtensionRegistryHandle`、`ExtensionHostActions`、`index.ts`）和本文不一样，以落地代码为准，规格书里记下差异。

## 估算（未实测，按 HEAD 5cdff94 量，P75–P77b 的增减另算）

| | 内核源码 | 内核公开导出 | 只引入 `Agent` 的打包 |
|---|---|---|---|
| 命令 | 约 −250 行：`agent.ts` 约 45、`extensions.ts` 约 75、`extension-types.ts` 约 45、`extension-events.ts` 约 20、`index.ts` 约 6；外加 P77b 的 `commandOutput` | −6（`CommandCompletion`、`CommandPromptEvent`、`CommandPromptEventResult`、`commandPromptContent`、`RegisteredCommand`、`RegisteredCommandResult`） | 约 −0.8 KB |
| 导航 | 约 −190 行：`navigation.ts` 179 行剩约 40；`navigateTo` 约 33 行换成 `moveLeaf` 约 45；`extensions.ts` 树事件派发约 22；`extension-events.ts` 树事件类型约 50；`index.ts` 约 7 | −7（`BranchSummarizer`、`CollectEntriesResult`、`collectEntriesForBranchSummary`、`TreePreparation`、`SessionBeforeTreeEvent`、`SessionBeforeTreeResult`、`SessionTreeEvent`） | 约 −1.5 KB |
| 新增 | 约 +60 行（`moveLeaf` 机制、两个类型、句柄两项、一个宿主动作） | +2（`LeafMove`、`LeafMoveResult`） | — |
| **合计** | **约 −380 行** | **净 −11** | **约 −2 KB** |

内核之外：host-ext 约 +220 行，tau-sessions 约 +200 行（多数是原样搬来的）。

改动面：源文件约 28 个（内核 6、host-ext 2、tau-sessions 2、CLI 约 12、扩展包 7），测试文件约 36 个，文档约 8 份，合计约 70 个文件。P74 是 95 个文件，所以**不拆**。命令和导航两半互不依赖，实施时如果轮数吃紧，可以按 P78a（命令）、P78b（导航）分两次提交、各自验收。
