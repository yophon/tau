# Phase 78：斜杠命令和 `/tree` 导航策略搬出内核 规格书

> 状态：**已完成（2026-12-11）**，实施记录见文末。用户原话：「做1、2吧，3以后再说，按你建议来」（2026-12-11）。第 1 项是斜杠命令的解析、分发和命令表，第 2 项是 `/tree` 导航的策略，两项合成本阶段；第 3 项（`sse.ts`、token 估算）以后再说，不在本阶段。两项最初来自用户转来的另一个 agent（Codex）的意见，代码情况已按 HEAD 核对属实。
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

- [x] 内核源码（注释除外）grep 不到：`registerCommand`、`getCommands`、`RegisteredCommand`、`commandOf`、`runSentCommand`、`commandPromptContent`、`expandPromptTemplates`、`command_prompt`、`commandOutput`、`navigateTo`、`editorText`、`TreePreparation`、`session_before_tree`、`session_tree`、`BranchSummarizer`、`collectEntriesForBranchSummary`。
- [x] 内核 `p78.test.ts`（`moveLeaf`）：
  - plan 看到的是锁内、写入已落盘后的叶子；
  - plan 运行期间 `prompt()` 报 busy，扩展的 `sendMessage` 落在新路径上；
  - 中止时不移动、叶子不变，`moved: false`；
  - `branchSummary` 写成新位置上的 `branch_summary`（带 `fromId`、`fromHook`），`label` 缺省标在摘要条目上，给了 `entryId` 就标在那；
  - 移动后消息视图刷新、工具集按新路径恢复；
  - plan 抛错时错误原样抛出、锁释放；plan 返回 undefined 时什么都不写。
- [x] host-ext：
  - 搬来的命令用例断言不改：重名 `name:1`/`name:2`、同扩展替换、加载失败回滚、`hidden`、补全、`getCommands` 的 `source`；
  - `runCommand` 五种结果；`typed` 时 `command_prompt` 能拦下，不 `typed` 时不跑；
  - `runCommandText` 命中和不命中、图片并进提示词、`deliverAs` 传下去、文字结果走 `ctx.ui.notify(…, "info")`、出错走 `reportError("send_user_message", …)`。
- [x] 6 个扩展包：带 host-ext 宿主扩展点时命令照旧登记；不带宿主扩展点的注册表里照常加载、不登记命令、不报错。
- [x] tau-sessions：
  - 搬来的导航用例断言不改，只改调用：摘要、取消、指令覆盖、标签、`fromHook`、中止取消、摘要失败的错误；
  - 不注册 `extension` 时 `navigate` 照常工作，只是没有事件。
- [x] **结构化宿主**：测试里用不装 host-ext 的注册表、不碰 `editorText`，只调 `navigate(agent, id, { target: (entry) => ({ leafId: entry.id }) })` 和 `agent.moveLeaf`。要能切到任意节点（含用户消息本身）、带摘要、带标签，扩展收到 `session_before_tree`/`session_tree`，`restoreSession` 恢复后路径正确。
- [x] CLI 里命令和 `/tree` 相关测试（`modes`、`p36`、`p37`、`p41`、`p44-hooks`、`p44-loop`、`p45-lsp`、`p57-hub`、`p60-acp`、`statusline`、`tui-commands`、`tui-features`、`tui-p34`）断言不改。
- [x] e2e（真 CLI，mock 模型，临时 HOME）：
  - TUI 里 `/tree` 选中一条用户消息，回到它之前，原文进输入框；
  - REPL 的 `/tree <id>`、`/tree <id> --no-summary`；
  - 常驻服务的 `thread/navigate` 照旧返回 `editorText`，摘要失败时问要不要不带摘要；
  - 扩展命令在 TUI、REPL、headless、RPC、ACP 里的文字结果和提示词结果；
  - UserPromptExpansion 用户钩子拦下敲进来的命令；
  - `/loop` 定时触发一个 skill 命令（`/skill:x`）会展开，`/mcp__…` 原样发给模型。
- [x] 数字记入实施记录。
- [x] DoD 通用项（见 development.md）。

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

## 实施记录（2026-12-11）

- **内核**：
  - `navigation.ts` 缩成移动叶子的机制：`runLeafMove`（先落盘待写、读当前叶子、跑 `plan`、在写入队列里 `moveTo` 并写标签、`refresh`、恢复工具集）和 `LeafMove`、`LeafMoveResult`、`LeafMoveState`；`agent.ts` 的 `navigateTo` 换成 `moveLeaf`（`"navigate"` 操作，`busy` 文字不变），删掉 `commandOf`、`runSentCommand` 和 `sendUserMessage` 里 `expandPromptTemplates` 那一支，构造时多挂宿主动作 `extensionContext`。
  - `extensions.ts` 删掉命令表（`commands`、`commandOwners`、`commandOccurrences`、`addCommand`、快照里的这几项）、api 的 `registerCommand`/`getCommands`、`runCommandPrompt`、`runSessionBeforeTree`、`notifySessionTree`、`commandPromptContent`，`KERNEL_EVENTS` 去掉 `command_prompt`、`session_before_tree`、`session_tree`。`extension-events.ts`、`extension-types.ts` 删掉对应类型和 `expandPromptTemplates`、`commandOutput`；`ExtensionRegistryHandle` 加 `hostAction`、`reportError`，`ExtensionHostActions` 加 `extensionContext`。
- **host-ext**：新文件 `commands.ts`（命令表、重名后缀和"同一扩展替换"原样照搬；`createCommandTable` 给 `createUiHost` 用；`runCommand`、`runCommandText`、`command_prompt` 的派发、`commandPromptContent` 和搬来的类型），`package.json` 加导出 `./commands`；`index.ts` 里 `UiHostApi extends CommandHostApi`，`UI_HOST_EVENTS` 加 `command_prompt`（声明合并进 `ExtensionEventMap`），`UiHost` 加 `commands`、`runCommand`，命令表的三个 Map 进 setup 失败的回滚快照。
- **tau-sessions**：新文件 `navigation.ts`（`createTreeNavigation`、`editTarget`、`collectEntriesForBranchSummary`、`BranchSummarizer`、两个树事件的类型与声明合并；`defineEvent` 按名字用带类型转换的 `define`，同 P77a 的 provider-events，技术债 #42）。`navigate` 把 `runNavigation` 整段放进 `moveLeaf` 的 `plan`，移动之后发 `session_tree`。
- **扩展包**：ext-loop-detection、ext-lsp、ext-mcp-http（`prompts.ts` 2 处、`servers.ts` 1 处，`commandsOf` 从 `prompts.ts` 共用）、ext-memory、ext-resources、ext-subagents 的 12 处改 `commandsOf(api).registerCommand?.(…)`，只 `import type` `@yophon/tau-host-ext/commands`；ext-lsp 的 `package.json` 加 host-ext 依赖。ext-compaction 的 `BranchSummarizer` 改从 tau-sessions 引（只引类型，`package.json` 加依赖），注释改指 tau-sessions。示例 `guard.ts` 和 README 的示例同样改成可选调用。
- **CLI**：
  - 命令：`modes/repl.ts` 的 `runCommand`、`modes/headless.ts` 的 `command`、`server/ui.ts` 的 `runCommand` 改调 `uiOf(registry).runCommand(name, args, agent.extensionContext(), { typed: true, … })`，按结果打印、开一轮、报 blocked；读命令表的地方（`/help`、REPL 的"extensions loaded"、`server/ui.ts` 的列表和补全、`server/native.ts` 的计数）改读 UiHost。`loop.ts` 定时触发时 `runCommandText`，返回 false 再 `sendUserMessage`；`/mcp__` 照旧原样发。工作区去掉 `commandOutput`。
  - 导航：新文件 `navigation-host.ts`（`attachNavigation`、`navigateTree`）；`extension-loading.ts` 每次加载建一个 `createTreeNavigation()`，扩展注册在压缩和 provider 事件之后；工作区建 Agent 时 `attachNavigation`。REPL 的 `/tree` 和 `server/control.ts` 的 `thread/navigate` 改调 `navigateTree`，参数和对结果的处理不变。
  - `hooks-extension.ts`、`loop.ts`、`permission-commands.ts`、`statusline.ts` 的扩展类型是 `Extension`（不带宿主成员），也改成可选调用。CLI 的 shrinkwrap、`package-lock.json` 随两个新依赖更新。
- **测试**：
  - 内核新增 `p78.test.ts`（5 个，`moveLeaf`：锁内的叶子、运行期间 busy 和扩展消息落在新路径、中止不移动、摘要和标签的写法与刷新、plan 抛错和返回 undefined）；`test/navigate.ts` 给只移动不看事件的用例（`p42`、`p74`、`run-slot`、`tool-surface`）用 tau-sessions 的导航。
  - `branch.test.ts` 整个 `git mv` 成 `packages/sessions/test/navigation.test.ts`，`p40` 的 P40d 两例、`p74` 的摘要函数两例并进去，断言不改；新增结构化宿主两例（不装 host-ext、自定 `target`、`moveLeaf`、树事件、`restoreSession` 后路径；不注册扩展时没有事件也能导航）。
  - 命令：`p43` 的两例、`p44` 的两例（`p44.test.ts` 删掉）、`registry` 的 `getCommands` 搬进 host-ext 新建的 `commands.test.ts`，断言不改（命令文字原来经 `commandOutput`，现在经 `ctx.ui.notify`，记下的 notices 前面多了级别）；新增 `runCommand` 五种结果、`typed` 与 `command_prompt`、`afterHandler` 的顺序，`runCommandText` 的出错、图片、`deliverAs`、未命中和没有 Agent。`registry.test.ts` 里命令的那部分删掉（P71 起 host-ext 的测试里就有同样的断言）；`host-ext.test.ts` 改读 `registry.ui.commands`。
  - 内核 `p71` 的"没有宿主插口时只有内核成员"一例，期望从 `registerCommand`、`registerTool` 改成只剩 `registerTool`（这正是本阶段的变化）；`p77b` 的"宿主成员到达命令"改成看 `agent.extensionContext()`（命令在 host-ext 了），`commandOutput` 两例删掉。
  - 6 个扩展包和 CLI 里读 `registry.commands` 的测试改成带 host-ext 插口加载、读 UiHost；ext-compaction 的两例和 QuickJS 冒烟夹具改走 `createTreeNavigation().navigate`；`p44-hooks` 的 UserPromptExpansion 一例经注册表的 `command_prompt` 通道派发（断言不改）。CLI 新增 `p78.test.ts`（3 个：8 个扩展带插口时照旧登记命令、不带时照常加载不登记不报错；`/loop` 定时触发 `/skill:demo` 经 host-ext 展开、`/mcp__…` 原样发出）。
- **数字**（同一个测量脚本在 `bc67562` 上量出 7,763 / 26 / 234 / 54.3 KB，和 P77b 记录一致）：`packages/kernel/src` 7,763 → 7,369 行（26 个文件不变），公开导出 234 → 224（删 13、加 3），只引入 `Agent` 54.3 → 51.7 KB。
- **输出基线**（脚本在临时目录，不入库）：改动前在 `bc67562` 上录 2 个场景，归一化后改动后逐文件比对，全部一致——REPL：`/help`（含重名的 `dup:1`/`dup:2`、隐藏命令不列出）、文字结果、提示词结果、提示模板 `/greet`、技能 `/skill:demo`、被 `command_prompt` 拦下、命令出错、扩展发出的文字命令和提示词命令、隐藏命令照样能敲、未知命令、`/tree` 列表、`/tree <id>`（带摘要，`session_before_tree` 给标签）、`/tree <id> --no-summary`，以及会话文件里写下的 `branch_summary`、标签条目；RPC（经常驻服务）：同样的命令、`get_commands`、出错的命令。
- **DoD**：`npm run check` 通过。`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:web` 通过；`smoke:quickjs:mcp` 打印 passed 后退出时报 libuv 断言、退出码 127（技术债 #40）；`smoke:pack` 本地通过。`npm test` 1634 个：1625 过、4 跳过、5 失败——`p71` 那一例（上面说的期望改动，改后通过）和 4 个 TUI 等待超时（技术债 #41：todo-memory、tui-app、tui-p34-view、tui-p55 各 1 个），逐个单独重跑全部通过。
- **e2e 覆盖**：扩展命令、提示模板、技能、`command_prompt` 拦截、扩展发出的命令、`/tree` 两种走法由上面的基线（真 CLI + mock 模型）覆盖；`/loop` 由 CLI `p78.test.ts`（真 Agent、host-ext 插口、假时钟）覆盖；TUI 里 `/tree` 回到用户消息、原文进输入框由 `tui-p38`（经常驻服务的 `thread/navigate`）覆盖；摘要失败时导航报 `compaction_failed` 由 ext-compaction 的 `run-slot` 覆盖，常驻服务据此再问"不带摘要"的代码没改。
- **和规格书的出入**：
  1. **`plan` 拿到的状态多一个只读的 `store`**（`getEntry`/`getPathToRoot`/`getEntries`）：策略要在锁里读条目、算离开的分支，Agent 没有公开的存储；类型 `LeafMoveState` 也导出（barrel 规则：公开签名里的类型都要导出），所以导出是删 13、加 3（净 −10，估算 −11）。
  2. **`navigate` 的结果不带 `summaryEntry`**，和 `navigateTo` 一样只有 `cancelled`、`editorText`：搬来的断言不改；摘要条目在 `session_tree` 和 `moveLeaf` 的结果里。
  3. **`runCommand` 多一个 `afterHandler` 选项**：REPL 和常驻服务原来在命令的处理器返回之后、`command_prompt` 之前落盘（常驻服务还同步给原生客户端），用它保持这个顺序。
  4. **`session_tree` 在锁外发**（规格书的做法）：导航期间扩展发来的消息现在在 `session_tree` 处理器运行时就开始追加，以前要等处理器跑完。
  5. **CLI 自己的 4 个扩展也改成可选调用**（`hooks-extension`、`loop`、`permission-commands`、`statusline`）：它们的类型是不带宿主成员的 `Extension`，测试里也装在没有插口的注册表上；规格书以为它们都是 `ExtensionAPI<UiHostApi>`。
  6. **`runCommandText` 在没有 Agent 挂上时返回 false**（拿不到上下文），调用方照旧 `sendUserMessage`。
  7. ext-mcp-http 的 `servers.ts` 为了守住 1000 行上限，从 `prompts.ts` 共用 `commandsOf`；ext-lsp 新增 host-ext 依赖、ext-compaction 新增 tau-sessions 依赖（都只引类型）。
  8. CLI 的导航接线放在新文件 `navigation-host.ts`，不在 `compaction-host.ts`。
- **提交与 CI**：功能提交 `05a418e`（硬规则 6）推送后，CI run 48800749198：gate（ubuntu node 22、ubuntu node 24）、dialects（真端点）、smoke 通过；gate（windows node 22）的 `npm test` 1635 个里 2 个失败，都是 `cli/test/tui-p55.test.ts` 的 `/rewind` 用例等回复超时（写工具跑了约 11 秒，技术债 #41，本机全量时也是这个文件超时、单独重跑通过），本阶段没碰 `/rewind` 和写工具。仓库权限不够在 CI 上 rerun（要管理员），推送这条记录（`b38ccbb`）触发的 CI run 48802304616 就是重跑：gate（ubuntu node 22、ubuntu node 24、windows node 22）、dialects、smoke 全绿。再下一条只改记录的提交 `22d210d`（代码与 `b38ccbb` 相同）的 CI run 48803767352 里，gate（ubuntu node 24）的 ext-lsp 崩溃重启用例失败一次（`LSP server 'fake' is not running`），登记为技术债 #45；本阶段没碰这条用例和 ext-lsp 的 `client.ts`、`manager.ts`，本机单独跑三次通过。
- **嵌入方**（只写影响，不改）：tau-freehand 对着 P78 之后的 tau 跑了类型检查，通过。gopan、tau-freehand 不分发命令、不调 `navigateTo`、不订阅树事件；它们装的 ext-memory、ext-mcp-http 在没有 host-ext 插口的注册表里不再登记命令，原来也没人分发。
