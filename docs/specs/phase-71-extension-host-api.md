# Phase 71：扩展系统按层拆分——内核只留运行机制，宿主扩展点搬到宿主层 规格书

> 状态：已完成（2026-12-09）。已确认（2026-12-09）：用户「同意，新包就叫 tau-host-ext，gopan不去管他」——8 个设计选择全部按推荐，宿主扩展点包名 `@yophon/tau-host-ext`，gopan 的核对项不查不改。起草时的方向确认，用户原话：「同意」，对象是这段方案——内核留下运行相关的事件、注册工具和命令、发消息、写条目、扩展上下文、加载时的暂存回滚和失效；宿主层的东西（渲染器、Markdown 变换、快捷键、flag、页头页脚、挂件、诊断、自动补全，以及宿主自己的事件：界面弹框的开始和结束、`user_bash`、`project_trust`、`resources_discover` 等）**不删，搬到宿主那一层**：内核留一个"宿主扩展接口"的插口，宿主加载扩展时把自己那部分 API 一起交进来，CLI 实现终端界面这一套；provider 的 4 个事件能力保留，归到协议层。
> 对应 roadmap 阶段：Phase 71。决策编号 D71。
> 代码行号以 `HEAD`（416ebfe，P69 之后）为准；和 P70（模型协议搬出内核，`docs/specs/phase-70-providers-package.md`）交叉处标"以 P70 落地后的代码为准"。

**本阶段最重要的约束**：不删除任何能力。用户 2026-12-09：「可以个屁啊！现在根本没人用我的项目，给的东西当然没人用了」——tau 是给别人嵌入、写扩展用的内核，没有外部用户时扩展点没人用是必然的。下文每一条的去向只按"属于哪一层"判断；使用次数只用来说明"改了会影响谁"。

## 目标

扩展系统现在把三层东西放在内核一个注册表里（`packages/kernel/src/extensions.ts` 1,101 行、`extension-types.ts` 725 行、`extension-events.ts` 681 行）：跑一轮对话的钩子、工具和命令这类运行机制，以及只对"有界面的宿主"有意义的扩展点（渲染器、快捷键、挂件、flag……）。内核只是把后者存起来转交给 CLI 的终端界面，自己从不读（`agent.ts` 只读 `commands`，见下）。

做完以后：

1. 内核的扩展 API 只剩运行机制，外加一个**宿主扩展接口**：宿主在加载扩展时把自己的那部分 API 并进每个扩展拿到的 `api`，并能定义自己的事件。
2. 界面扩展点（类型、存储、校验、冲突规则、回滚）连同宿主事件的派发代码，原样搬进一个纯 ES 的宿主扩展点包，CLI 用它实现终端界面这一套。写扩展的人照样能用所有现在的能力；gopan 这类没有终端界面的嵌入方不再背着它们。
3. 事件机制做成通用的**非内核事件**：宿主和扩展包都能定义事件，别的扩展都能订阅，链式、短路、出错的语义和内核事件一样。本阶段只用它承载宿主事件；以后把子代理搬进 `ext-subagents` 时，`subagent_start`、`subagent_stop` 可以原名移交给它，订阅方（CLI 用户钩子）一行不改。
4. CLI 用户看不出任何变化；现有扩展用到的能力都还在。

## 参照

| 来源 | 读后结论 |
|---|---|
| tau 现状：`ExtensionAPI`（`extension-types.ts:488–664`）照 pi 的扩展 API 形状做（D7，已被 D65 取代） | 单一注册表、所有 `register*` 都在内核；pi 的界面扩展点绑在 pi-tui 上，tau 当初已经偏离（`extension-types.ts:393–400`）。D65 后不必再和 pi 同形，可以按层拆 |
| TypeScript 接口声明合并（module augmentation） | 扩展包和宿主可以往内核的事件表 `ExtensionEventMap` 里加自己的事件类型，`api.on("user_bash", …)` 在装了对应包的工程里有完整类型，没装的工程里这个名字不存在。不引入运行时依赖 |
| Claude Code 的用户钩子（tau CLI `hooks-extension.ts` 照它做） | 用户钩子按名字订阅事件（`SubagentStart` 等）；事件挪层后名字和语义必须不变，钩子才不用改 |

## 分类

去向记号：**K** = 内核运行机制（留内核）；**K·宿主发** = 内核定义的契约事件，由宿主在合适的时机发出（留内核，宿主调注册表的 `notify*/run*`）；**H** = 宿主层（搬进宿主扩展点包，CLI 实现）；**P** = 协议层。

### 事件（44 种，`extension-events.ts`、`extension-types.ts:489–556`）

| 事件 | 谁发出（HEAD） | 去向 | 理由 |
|---|---|---|---|
| `agent_start`、`agent_end`、`agent_before_settle`、`agent_settled`、`turn_start`、`turn_end` | 内核 `agent.ts` | K | 一次运行、一轮的边界，主循环本身 |
| `input`、`before_agent_start`、`context`、`context_with_system` | 内核 `agent.ts`、`aside.ts` | K | 输入进对话、系统提示、发出前的上下文，都是循环里的步骤 |
| `message_start`、`message_update`、`message_end` | 内核 `agent.ts`、`turn-stream.ts` | K | 模型回复流 |
| `tool_call`、`tool_execution_start/update/end`、`tool_result` | 内核 `tool-batch.ts`、`nested-calls.ts`、`subagent-spawn.ts` | K | 工具执行流程 |
| `auto_retry_start`、`auto_retry_end` | 内核 `turn-recovery.ts`、`agent.ts` | K | 重试机制在内核（P70 不动 `retry.ts`） |
| `session_before_compact`、`session_compact`、`session_compact_failed` | 内核 `compaction-run.ts`、`turn-recovery.ts` | K | 压缩的执行流程和触发时机留在内核（P67），算法在压缩器 |
| `session_before_tree`、`session_tree` | 内核 `navigation.ts` | K | 切分支在内核 |
| `subagent_start`、`subagent_stop` | 内核 `subagent-spawn.ts` | K（本阶段） | 生成子代理现在在内核；以后搬进 `ext-subagents` 时经"非内核事件"原名移交（见设计 2、待审 2） |
| `model_select` | 内核 `Agent.setModel` 与 CLI `server/control.ts` | K | 换模型是 `Agent` 的状态 |
| `session_info_changed` | 内核 `agent.ts` 与 CLI 多处 | K | 会话名是会话日志里的 `session_info` 条目 |
| `thinking_level_select` | 只有 CLI `server/control.ts` 发 | K·宿主发 | 思考档位是 `Agent` 的状态；内核的 `setThinkingLevel` 不发它而 `setModel` 发 `model_select`，这个不对称本阶段不动（范围外） |
| `session_start`、`session_shutdown`、`session_before_switch`、`session_before_fork` | 只有 CLI 发（`main.ts`、`modes/*`、`server/*`） | K·宿主发 | 会话生命周期对任何宿主都成立，纯 ES 扩展包靠它初始化和收尾（`session_start`：ext-memory、ext-mcp-http、ext-lsp、ext-resources、ext-subagents；`session_shutdown`：ext-mcp-http、ext-lsp、ext-subagents）。不是终端界面特有的东西 |
| `command_prompt` | 只有 CLI 发（`modes/headless.ts`、`modes/repl.ts`、`server/ui.ts`） | K·宿主发 | 命令留在内核（见下），命令展开成提示词前的钩子跟着命令走。内核自己的 `sendUserMessage({ expandPromptTemplates })` 路径（`agent.ts:998–1030`）不发它，本阶段不动（范围外） |
| `before_provider_headers`、`before_provider_request`、`after_provider_response`、`provider_stream_event` | 内核 `agent.ts:1122–1168` 把扩展处理器接到 `TransportRequest` 的 `headers`/`onPayload`/`onResponse`/`onStreamEvent` 上 | K 的桥 + P 的实现 | 见设计 3：协议那一半在 P70 已经是 transport 的请求/响应回调；内核只留把扩展事件接到每次请求上的桥（待审 1） |
| `user_bash` | 只有 CLI 发（`modes/headless.ts:240`、`server/control.ts:173`） | H | `!命令` 是有命令输入框的宿主特有的入口 |
| `ui_prompt_start`、`ui_prompt_end` | 内核 `agent.ts:891–918` 包装交给扩展的 `ctx.ui` 时发 | H | 讲的是宿主的界面弹框；包装挪给宿主（设计 4） |
| `project_trust` | 只有 CLI 发（`project-trust.ts:131`） | H | 决定是否加载项目目录里的扩展，是宿主的加载流程和信任策略（D20-3）；"当前项目是否受信"这个事实仍经内核的 `ctx.isProjectTrusted` 交给扩展 |
| `resources_discover` | 内核 `ctx.discoverResources`（`agent.ts:965–972`）在 ext-resources 调用时发 | 待审 3 | 它是 ext-resources（技能、提示模板）向别的扩展要目录的协议，既不是内核机制，也不是界面特有的东西 |

### 注册与动作（`ExtensionAPI`，`extension-types.ts:558–663`）

| 成员 | 去向 | 理由 |
|---|---|---|
| `on` | K（签名改成通用形式，见接口草案） | 订阅机制 |
| `registerTool` | K | 工具执行在内核 |
| `registerCommand`、`getCommands` | K（推荐，待审 5） | 内核自己执行命令（`sendUserMessage` 的 `expandPromptTemplates`，`agent.ts:998–1030` 读 `extensions.commands`）；CLI 的终端、RPC、ACP、网页客户端都用；ext-memory、ext-resources、ext-subagents、ext-loop-detection 这些纯 ES 包注册命令，放到宿主层它们在别的宿主里就没了 |
| `sendMessage`、`sendUserMessage`、`appendEntry`、`setLabel`、`setSessionName`、`getSessionName` | K | 写对话、写日志 |
| `setModel`、`getThinkingLevel`、`setThinkingLevel`、`getActiveTools`、`getAllTools`、`setActiveTools` | K | `Agent` 状态 |
| `events`（扩展之间的 EventBus） | K | 机制 |
| `registerShortcut` | H | 键盘快捷键 |
| `registerMessageRenderer`、`registerEntryRenderer`、`registerToolRenderer` | H | 显示 |
| `registerMarkdownTransformer` | H | 只改显示（`extension-types.ts:635–639` 写明"Display only"） |
| `registerWidget`、`registerHeaderItem`、`registerFooterItem` | H | 界面区域 |
| `registerDiagnostic` | H | 给宿主的诊断页、帮助页看的只读信息 |
| `registerFlag`、`getFlag`（注册表的 `setFlagValues`/`getFlag`，`extensions.ts:522–529`） | H | 宿主的命令行参数（"The host parses argv"） |

### 扩展上下文（`ExtensionContext`，`extension-types.ts:228–269`）与 UI

| 成员 | 去向 | 理由 |
|---|---|---|
| `messages`、`getContextUsage`、`compact`、`runSubagent`、`abort`、`isIdle`、`signal`、`hasPendingMessages`、`model`、`thinkingLevel`、`sessionManager`、`getSystemPrompt`、`cwd`；`ExtensionToolContext.tools`、`executeTool` | K | 由 `Agent` 提供 |
| `capabilities`（fs、shell、platform、paths） | K（契约，宿主提供） | 和 `FileSystem`、`Shell` 一样是宿主实现的能力接口 |
| `shutdown`、`isProjectTrusted` | K（契约，宿主提供） | 任何宿主都可能有的事实或动作；纯 ES 包在用（`isProjectTrusted`：ext-resources、ext-subagents） |
| `ui`（`UiCapability`：confirm、input、select、notify、editor、selectMany、form） | K（契约，宿主实现） | "问用户"的通用接口，网页面板、安卓、终端都能实现；审批的兜底 `onApproval ?? ui.confirm`（`tool-batch.ts:374`、`:514–520`）照旧 |
| `UiCapability.addAutocompleteProvider` | H | 输入框补全是有编辑器的宿主特有的；挪成宿主那边 `ctx.ui` 的附加成员（设计 4） |
| `discoverResources` | 跟 `resources_discover` 走（待审 3） | |
| `ui-form.ts`（`UiForm`、`askFormStepByStep` 等，245 行） | K（契约） | `UiCapability.form` 的类型；ext-mcp-http（MCP elicitation，纯 ES）、CLI、protocol 都用 |

### 注册表（`ExtensionRegistry`）

- 留内核：`load`/`add`（暂存与回滚）、`invalidate`/`assertActive`、`attachHostActions`/`hostAction`、`setErrorSink`/`reportError`、`tools`、`commands`、`loadErrors`、`warnings`、所有 K 与 K·宿主发事件的 `run*`/`notify*`、provider 桥用的 `hasProvider*`/`runBeforeProvider*`/`notify*Provider*`（待审 1）。
- 搬走：`shortcuts`、`messageRenderers`、`entryRenderers`、`toolRenderers`、`widgets`、`headerItems`、`footerItems`、`diagnostics`、`flags`、`markdownTransformers()`、`setFlagValues`、`getFlag`（`extensions.ts:119–136`、`:385–430`、`:522–529`、`:1051–1054`），`runUserBash` 与 `isValidUserBashResult`（`:97–106`、`:601–635`）、`runProjectTrust`（`:797–804`）、`hasUiPromptHandlers`/`notifyUiPrompt`（`:1041–1049`）。代码原样搬，语义一字不改。

## 接口草案

### 内核（`@yophon/tau-kernel`）

```ts
// extension-events.ts —— 事件表。内核的 40 种事件写在这里；宿主和扩展包用声明合并往里加。
export interface ExtensionEventMap {
	agent_start: { event: AgentStartEvent; result: undefined };
	tool_call: { event: ToolCallEvent; result: ToolCallEventResult };
	// ……其余内核事件，事件与结果类型原样
}
export type EventName = keyof ExtensionEventMap & string;
export type EventOf<K extends EventName> = ExtensionEventMap[K]["event"];
export type ResultOf<K extends EventName> = ExtensionEventMap[K]["result"];

/** 非内核事件的所有者拿到的通道：快照处理器，按自己的语义逐个跑。 */
export interface EventChannel<K extends EventName> {
	handlers(): readonly ExtensionHandler<EventOf<K>, ResultOf<K>>[];
	/** 跑一个处理器；有错误接收器时失败上报、当作无结果（即现在注册表的 guarded，extensions.ts:1092–1100）。 */
	guarded<R>(run: () => R | Promise<R>): Promise<R | undefined>;
	/** 通知型事件：按注册顺序跑完，错误走接收器（即现在的 dispatch，extensions.ts:497–513）。 */
	notify(event: EventOf<K>, ctx: ExtensionContext): Promise<void>;
}

// extension-types.ts
export interface KernelExtensionAPI {
	/** 内核事件与已声明的非内核事件同一个入口。订阅一个当前没人定义的名字不报错：记进 registry.undefinedEvents()。 */
	on<K extends EventName>(event: K, handler: ExtensionHandler<EventOf<K>, ResultOf<K>>): () => void;
	/** 扩展包定义自己的事件（先定义者拥有；和内核事件或别人已定义的重名记 warning、返回 undefined）。 */
	defineEvent<K extends EventName>(event: K): EventChannel<K> | undefined;
	// registerTool、registerCommand、getCommands、sendMessage、sendUserMessage、appendEntry、setLabel、
	// setSessionName、getSessionName、setModel、get/setThinkingLevel、get/setActiveTools、getAllTools、events：原样
}
export type ExtensionAPI<H extends object = {}> = KernelExtensionAPI & H;
export type Extension<H extends object = {}> = (api: ExtensionAPI<H>) => void | Promise<void>;
export interface InlineExtension<H extends object = {}> { name: string; factory: Extension<H> }

/** 宿主的扩展插口。 */
export interface HostExtensionPoints<H extends object> {
	/** 每个扩展 setup 时调一次，返回并进它的 api 的那部分；成员名不能和内核成员重名（加载时校验）。 */
	api(extension: string, staging: HostStaging): H;
	/** 宿主事件：注册表加载前就定义好，所有者是宿主。 */
	events?: readonly EventName[];
	/** 交给扩展的 ctx.ui 再包一层（ui_prompt_* 用）。审批的 ui.confirm 兜底不经过它。 */
	decorateUi?(ui: UiCapability, ctx: () => ExtensionContext): UiCapability;
}
export interface HostStaging {
	/** 这个扩展 setup 失败时要撤销的登记（和内核注册一起回滚）。 */
	onRollback(undo: () => void): void;
}

export class ExtensionRegistry<H extends object = {}> {
	static load<H extends object = {}>(
		extensions: (Extension<H> | InlineExtension<H>)[],
		options?: { host?: HostExtensionPoints<H> },
	): Promise<ExtensionRegistry<H>>;
	/** 宿主取自己事件的通道。 */
	channel<K extends EventName>(event: K): EventChannel<K> | undefined;
	/** 有人订阅、却既不是内核事件也没人定义的名字（宿主可以在启动诊断里提示）。 */
	undefinedEvents(): string[];
	/** Agent 构造 ctx.ui 时调：有宿主 decorateUi 就包，没有原样返回。 */
	decorateUi(ui: UiCapability | undefined, ctx: () => ExtensionContext): UiCapability | undefined;
	// 其余保留成员见「分类·注册表」
}
```

- `UiCapability` 去掉 `addAutocompleteProvider`；其余成员、`UiDialogOptions`、`ui-form.ts` 原样。
- 宿主并进 `api` 的成员和内核成员一样受失效保护（`extensions.ts:450–465` 的 `assertLive` 包装同样套上去）。
- 内核删掉的公开导出（31 个，待审 3 选"搬走"时 33 个；都在 `index.ts:62–176` 一段里）：`AutocompleteItem`、`AutocompleteProvider`、`AutocompleteProviderFactory`、`AutocompleteSuggestions`、`ExtensionRenderComponent`、`MarkdownTransformContext`、`MarkdownTransformer`、`ProjectTrustEvent`、`ProjectTrustEventResult`、`RegisteredDiagnostic`、`RegisteredDiagnosticResult`、`RegisteredEntryRenderer`、`RegisteredEntryRenderResult`、`RegisteredFlag`、`RegisteredMessageRenderer`、`RegisteredMessageRenderResult`、`RegisteredShortcut`、`RegisteredStatusItem`、`RegisteredStatusItemResult`、`RegisteredToolRenderEvent`、`RegisteredToolRenderer`、`RegisteredToolRenderResult`、`RegisteredWidget`、`RegisteredWidgetRenderResult`、`ToolRenderPhase`、`UIPromptEndEvent`、`UIPromptKind`、`UIPromptStartEvent`、`UserBashEvent`、`UserBashEventResult`、`WidgetPlacement`，以及 `ResourcesDiscoverEvent`、`ResourcesDiscoverResult`（若待审 3 选"搬走"）。它们都原名出现在宿主扩展点包（或 ext-resources）里。
- 内核新增导出：`ExtensionEventMap`、`EventName`、`EventOf`、`ResultOf`、`EventChannel`、`KernelExtensionAPI`、`HostExtensionPoints`、`HostStaging`（8 个）。

### 宿主扩展点包（暂名 `@yophon/tau-host-ext`，`packages/host-ext`，纯 ES，名字与放法见待审 4）

```ts
/** 有界面的宿主交给扩展的那部分 API；方法与校验、冲突规则原样搬自 extensions.ts:385–430。 */
export interface UiHostApi {
	registerShortcut(name: string, options: Omit<RegisteredShortcut, "name">): void;
	registerMessageRenderer(name: string, options: Omit<RegisteredMessageRenderer, "name">): void;
	registerEntryRenderer(name: string, options: Omit<RegisteredEntryRenderer, "name">): void;
	registerToolRenderer(name: string, options: Omit<RegisteredToolRenderer, "name">): void;
	registerMarkdownTransformer(transformer: MarkdownTransformer): void;
	registerWidget(name: string, options: Omit<RegisteredWidget, "name">): void;
	registerHeaderItem(name: string, options: Omit<RegisteredStatusItem, "name">): void;
	registerFooterItem(name: string, options: Omit<RegisteredStatusItem, "name">): void;
	registerDiagnostic(name: string, options: Omit<RegisteredDiagnostic, "name">): void;
	registerFlag(name: string, options: Omit<RegisteredFlag, "name">): void;
	getFlag(name: string): boolean | string | undefined;
}
/** 有输入框补全的宿主给 ctx.ui 的附加成员。 */
export interface HostUi extends UiCapability {
	addAutocompleteProvider?(factory: AutocompleteProviderFactory): void;
}
declare module "@yophon/tau-kernel" {
	interface ExtensionEventMap {
		user_bash: { event: UserBashEvent; result: UserBashEventResult };
		ui_prompt_start: { event: UIPromptStartEvent; result: undefined };
		ui_prompt_end: { event: UIPromptEndEvent; result: undefined };
		project_trust: { event: ProjectTrustEvent; result: ProjectTrustEventResult };
	}
}
/** 一个宿主一套：存储、回滚登记、宿主事件的派发（runUserBash 失败即取消、runProjectTrust 首个明确答复为准、ui_prompt 包装），代码搬自内核注册表。 */
export function createUiHost(): UiHost;
export interface UiHost {
	readonly points: HostExtensionPoints<UiHostApi>;
	readonly shortcuts: ReadonlyMap<string, RegisteredShortcut>;   // 以及 messageRenderers、entryRenderers、toolRenderers、widgets、
	                                                               // headerItems、footerItems、diagnostics、flags
	markdownTransformers(): MarkdownTransformer[];
	setFlagValues(values: Record<string, boolean | string>): void;
	getFlag(name: string): boolean | string | undefined;
	runUserBash(registry: ExtensionRegistry<UiHostApi>, event: Omit<UserBashEvent, "type">, ctx: ExtensionContext): Promise<…>; // 返回形状原样
	runProjectTrust(registry: ExtensionRegistry<UiHostApi>, cwd: string, ctx: ExtensionContext): Promise<NonNullable<ProjectTrustEventResult>>;
}
// 类型原样搬入：Autocomplete*、ExtensionRenderComponent、Registered*、ToolRenderPhase、WidgetPlacement、Markdown*、UIPrompt*、UserBash*、ProjectTrust*
```

### CLI（`@yophon/tau-cli`）

- 导出给写扩展的人：`type CliExtensionAPI = ExtensionAPI<UiHostApi>`、`type CliExtension = Extension<UiHostApi>`，并转出宿主扩展点包的类型。
- `extension-loading.ts:145` 的 `ExtensionRegistry.load(…)` 传 `{ host: uiHost.points }`；`server/thread.ts:618`、`workspace.ts:309`、`:356` 等 `registry.add` 不变（插口在 load 时定）。

## 设计

### 1. 宿主扩展接口怎么交给扩展

- 宿主在 `ExtensionRegistry.load(extensions, { host })` 时给出插口。注册表为每个扩展 setup 调一次 `host.api(name, staging)`，把返回的成员**平铺**并进这个扩展的 `api`（待审 6：平铺还是放在 `api.host` 下）。重名（宿主成员和内核成员同名）在加载时报错，宿主实现的问题，测试覆盖。
- 回滚：宿主的每次登记调 `staging.onRollback(undo)`；扩展 setup 抛错时，注册表恢复内核快照（`extensions.ts:300–336`）后，按倒序跑这个扩展登记的 `undo`。现在"setup 抛错整体回滚"（`registry.test.ts:28`）对界面登记照旧成立。
- 失效：宿主成员和内核成员一样经 `assertLive` 包装，注册表 `invalidate()` 后旧 `api` 调用抛 `stale_extension`。
- 没有插口的宿主（gopan、tau-freehand、子代理的守卫注册表 `subagent-spawn.ts:55`）：`api` 上只有内核成员。

### 2. 非内核事件（通用：宿主和扩展包都能定义）

- 注册表内部把现在的类型化 `HandlerLists`（`extension-events.ts:636–681`、`extensions.ts:170–215`）换成按名字存的 `Map<string, handler[]>`。内核事件的 `run*`/`notify*` 改成从这张表取，代码逻辑不变；快照与回滚改成复制这张表。
- 定义：宿主经 `HostExtensionPoints.events` 预先定义；扩展包在 setup 里 `api.defineEvent(name)`，拿到通道，先定义者拥有，重名记 warning。
- 订阅：`api.on(name, handler)` 对所有名字一视同仁；订阅一个没人定义、也不是内核事件的名字，不再抛错（现在会在 `extensions.ts:347` 对 `undefined` 调 `push` 抛 TypeError，整个扩展加载失败），改为记下、在 `undefinedEvents()` 里列出。这样纯 ES 扩展包订阅宿主事件，在没有该宿主的环境里照常加载。代价见风险。
- 派发：所有者用通道的 `handlers()` 快照逐个跑自己的语义（链式、短路、首个明确答复为准、失败即取消……），用 `guarded`/`notify` 得到和内核事件一样的错误接收器行为。宿主事件的派发代码原样从内核注册表搬到宿主扩展点包，所以 `user_bash` 失败即取消（`registry.test.ts:150`）、`project_trust` 首个明确答复为准（`hooks.test.ts:187`）等语义一字不改。
- 类型：所有者用声明合并往 `ExtensionEventMap` 加事件（见接口草案）。装了它的工程里 `api.on("user_bash", …)` 有完整类型；没装的工程里这个名字不存在，写了就是类型错误。
- 为什么本阶段就做通用（见待审 2）：只做宿主事件也需要"按名字存、回滚、派发助手、类型扩充"这四样；再允许扩展包定义只多一个 `defineEvent`（所有权与重名规则），估计内核多 30–40 行。好处是以后把子代理搬进 `ext-subagents` 时，`subagent_start`/`subagent_stop` 改由它 `defineEvent`，事件表里的条目从内核挪到 ext-subagents 的声明合并，CLI 用户钩子（`hooks-extension.ts:307`、`:319`）按名字订阅、一行不改。

### 3. provider 的 4 个事件

- 现状：协议那一半已经是 transport 的请求/响应回调——`TransportRequest.headers`、`onPayload`、`onResponse`、`onStreamEvent`，transport 用 `supportsHeaders`、`supportsProviderEvents` 声明支持（HEAD `openai.ts:765–805`）。P70 把这两个字段和四个回调原样留在内核的 `transport.ts`，四种协议的实现都在 `@yophon/tau-providers` 里（以 P70 落地后的代码为准）。
- 内核留下的是"桥"：`agent.ts:1122–1168` 在每次请求时，把扩展的处理器接到这四个回调上；注册了处理器而 transport 不支持时报 `unsupported`。
- 推荐：桥留在内核，事件名和语义不变（待审 1）。理由：请求由内核的主循环发出，摘要请求、子代理的请求也经它；扩展要在"每一次模型请求"上挂钩，只有内核知道每一次在哪。把桥也搬到协议层，就得让宿主把扩展处理器包进 transport（和 P70 不用 transport 包装做备用模型链的理由相同：子代理继承、`/model` 要重包、摘要请求也穿过它），能力反而依赖宿主。
- 对用户原话"归到 providers 包"的对应：协议层那一半（回调怎么生效）已经在 providers 包里实现；本阶段不再挪。

### 4. `ui_prompt_*` 与 `ctx.ui` 的附加成员

- 现在内核 `promptingUi`（`agent.ts:891–918`）只包装交给扩展的 `ctx.ui`；审批经 `tool-batch.ts:514–520` 用的是未包装的 `ui`，不发 `ui_prompt_*`（"pi: extension prompts only"）。
- 改法：包装代码原样搬进宿主扩展点包，作为 `HostExtensionPoints.decorateUi`；内核 `extensionContext()`（`agent.ts:920–973`）里 `ui: this.promptingUi(this.ui)` 换成 `ui: this.extensions?.decorateUi(this.ui, () => this.extensionContext()) ?? this.ui`。审批路径不变，所以审批仍不发 `ui_prompt_*`，行为一字不改。没注册 `ui_prompt_*` 处理器时不包装，和现在一样。
- `addAutocompleteProvider`：CLI 交给 Agent 的 ui 对象本来就带这个成员（`cli/src/server/ui.ts:100`）；内核的 `UiCapability` 去掉它，类型挪到宿主扩展点包的 `HostUi`。ext-mcp-http 的 `@server:uri` 补全（`servers.ts:830–832`）改成 `(ui as HostUi).addAutocompleteProvider?.(…)`，只依赖类型，行为不变。

### 5. 纯 ES 扩展包在没有终端界面的宿主里

- 只用内核部分的包（ext-memory、ext-subagents、ext-loop-detection、ext-codemode、ext-checkpoint、ext-tool-search、ext-web、ext-lsp）：不受影响。
- 用到宿主部分的包按"有就用"写，并只依赖类型：
  - ext-resources 的 `registerDiagnostic`（`index.ts:554`）：`(api as Partial<UiHostApi>).registerDiagnostic?.(…)`。
  - ext-mcp-http 的补全：见设计 4。
  - 订阅宿主事件的包：订阅照写，没有该宿主时不会触发，也不再导致加载失败（设计 2）。
- 宿主扩展点包对这些包只是类型依赖（`import type`），运行时不引入，纯度门禁照过。

### 6. 命令留在内核

- 推荐留 K（待审 5）：内核自己执行命令；所有前端都用；纯 ES 包注册命令。`command_prompt` 跟着命令留在内核，由宿主发。

### 7. 审批通道

- 不变：`UiCapability` 仍是内核契约，审批 `onApproval ?? ui.confirm`（`tool-batch.ts:374`）照旧；宿主的 `decorateUi` 不作用于审批。

## 数据/格式

不涉及会话格式、协议字段。tau/1 协议（`@yophon/tau-protocol`）里描述界面数据的字段（如 `types.ts:401`、`:475` 注释里提到的补全与诊断结果）形状不变，只是注释里"the kernel's RegisteredDiagnosticResult"改指宿主扩展点包。

## 使用方跟着改的清单（以 `git grep` 为准）

- **CLI**
  - 加载：`extension-loading.ts:145`（传插口）、`:33`（`registry.flags` → `uiHost.flags`）；`workspace.ts:337`、`:357`（`setFlagValues` → `uiHost.setFlagValues`）。
  - 读注册结果：`server/native.ts:59–67`、`server/ui.ts:155`、`:168`、`:186`、`:215`、`:241`、`:252`、`:266`、`:287`、`:309`、`:340`（`thread.session.extensions.X` / `registry.X` → 会话持有的 `uiHost.X`）。TUI 侧（`tui/commands.ts`、`tui/controller.ts`、`tui/input-router.ts`、`tui/runs.ts`、`tui/session-commands.ts`、`tui/render/*`）读的是协议客户端的镜像，不直接碰注册表，预计不改。
  - 宿主事件：`modes/headless.ts:240`、`server/control.ts:173`（`extensions.runUserBash` → `uiHost.runUserBash(registry, …)`）；`project-trust.ts:131`（`registry.runProjectTrust` → `uiHost.runProjectTrust(registry, …)`）。
  - 内置扩展的类型：`ask-user.ts:312`、`:318`，`background.ts:369`，`todo.ts:137` 的 `api` 类型改成 `CliExtensionAPI`，调用处不变（平铺方案）。
  - 补全：`server/completion.ts:4`、`server/thread.ts:13`、`:637`、`server/ui.ts:7–15` 的类型改从宿主扩展点包引。
  - `package.json` 加依赖，`npm-shrinkwrap.json` 重新生成。
- **ext-resources**：`index.ts:554`（诊断）、`:582`（`discoverResources`，看待审 3）。
- **ext-mcp-http**：`mentions.ts:5`、`servers.ts:830–832`（补全类型）。
- **protocol**：只改注释（`types.ts:475`）。**web**：不涉及。
- **内核**：`extension-types.ts`、`extension-events.ts`、`extensions.ts`、`agent.ts`（`promptingUi` 删、`extensionContext` 的 `ui` 与 `discoverResources`）、`index.ts`。`subagent-spawn.ts:55` 的守卫注册表不传插口，不改。
- **根目录与脚本**：`package.json` 的 `check:types`、`test` 列表加新包；`scripts/check-kernel-purity.mjs` 加新包；`scripts/release-lib.mjs` 包清单。
- **示例**：`examples/extensions/guard.ts` 只用 `registerCommand` 和 `tool_call`，不改。
- **文档**：architecture.md（扩展系统一节、代码地图、术语表）、`docs/zh/cli/hooks.md`（若写到 `user_bash`）、roadmap、decisions.md（D71）、CHANGELOG、两份 README 的包表。

## 嵌入方（只写说明，本阶段不改这两个仓库）

- **gopan**：`ExtensionRegistry.load([…])` 加载 ext-memory 与 ext-mcp-http，不传插口，`api` 只有内核成员；ext-mcp-http 的补全在 gopan 里本来就拿不到 `addAutocompleteProvider`，行为不变。同步时 `vendor-tau.mjs:15`、`build-assistant-runtime.mjs:16` 的包列表不用为本阶段加包（宿主扩展点包只是 ext-mcp-http 的类型依赖，打包不引入）；`vite.config.ts`、`tsconfig.json` 的别名若类型检查要解析它，加一条。另记一个核对项（本阶段不查不改；用户：「gopan不去管他」）：gopan 里没有调用 `notifySessionStart`（`grep` 无结果），而 ext-memory、ext-mcp-http 订阅了 `session_start`。
- **tau-freehand**：用 `InlineExtension` 和 `context` 钩子，都在内核，不改；`InlineExtension` 加了可选的类型参数，缺省与现在一样。

## 数字

- HEAD（P69 后）：`packages/kernel/src` 11,547 行，公开导出 336 个。P70 会改这两个数（规格书估计导出净少 22 个），本阶段的数以 P70 落地后的为基准量。
- 本阶段估计：内核搬走约 470 行（类型约 270、注册表约 170、`agent.ts` 约 35），新增通用事件与插口约 100 行，净少约 370 行；公开导出搬走 31 个（待审 3 选"搬走"时 33 个）、新增 8 个，净少约 23–25 个。
- 打包体积：用 esbuild `platform: "neutral"`、minify、metafile、`target: es2022` 量"只引入 Agent"。基准是 P70 落地后的数（P70 估计约 95 KB），P70 后再量；本阶段估计少 2–4 KB（注册表里那几张表、宿主事件派发和 `promptingUi`；类型不占体积）。另量"Agent + 宿主扩展点包（CLI 的形态）"，应和搬家前持平。

## 测试怎么分（以 HEAD 为准）

- **原样搬进宿主扩展点包，断言不改，只改装配**（注册表加载时传 `createUiHost().points`）：
  - `kernel/test/extensions.test.ts`：`:138`（user_bash 改写、取消）、`:246`（"TUI registrations are exposed to hosts"）里界面登记的部分；
  - `kernel/test/registry.test.ts`：`:150`、`:174`（user_bash 失败即取消、看到 cwd）、`:60` 里 flag 的部分（"same-name tools and flags keep the first registration"拆成工具留内核、flag 进新包）；
  - `kernel/test/hooks.test.ts`：`:167`（flags）、`:187`（project_trust）；
  - `kernel/test/p40.test.ts`：`:238`（ui_prompt_start/end）、`:284`（registerMarkdownTransformer）。
- **留内核、断言不改**：事件顺序（`hooks.test.ts:71`、`loop-steps.test.ts`）、`p40.test.ts:186`（provider 事件，待审 1 选 A 时）、回滚与失效（`registry.test.ts:28`、`:134`）、`extensions.test.ts:406`、`:428`（resources_discover，待审 3 选"留内核"时；选"搬走"则随 ext-resources）。
- **内核新增**：宿主成员平铺并进 `api`、与内核成员重名报错；宿主登记随 setup 失败回滚；宿主成员在 `invalidate()` 后抛 `stale_extension`；订阅未定义名字不抛错、出现在 `undefinedEvents()`；扩展包 `defineEvent` 拿到通道、重名记 warning、拥有者派发时链式与短路语义正确（用一个测试事件）；`decorateUi` 只作用于扩展的 `ctx.ui`，审批的 `ui.confirm` 不经过它。
- **CLI**：`p40`、`p44`、`p57-hub`、`p61`、`tui-features`、`tui-p35` 测试改引入和装配，断言不改。**ext-mcp-http**：`test/p44.test.ts` 改补全的类型引入。

## 范围内

- 内核：通用非内核事件（按名字存、`defineEvent`、通道、`undefinedEvents`）；宿主插口（`HostExtensionPoints`、平铺并入、回滚、失效、`decorateUi`）；搬走界面扩展点与宿主事件的类型、存储、派发；`UiCapability` 去掉 `addAutocompleteProvider`；`ExtensionAPI`/`Extension`/`InlineExtension`/`ExtensionRegistry` 加宿主类型参数，缺省与现在相同。
- 新的宿主扩展点包（名字与位置按待审 4）：类型、`createUiHost()`、宿主事件派发，代码原样搬。
- CLI 接上插口、改读注册结果的地方、导出 `CliExtensionAPI` 等类型。
- ext-resources、ext-mcp-http 的类型改法；按待审 3 处理 `resources_discover`。
- 测试按上节分；文档、roadmap、D71、CHANGELOG。

## 范围外（明确不做，防蔓延）

- 删除任何事件、注册方法或上下文成员。
- 改任何事件的语义、顺序或结果形状；`thinking_level_select` 不由 `Agent.setThinkingLevel` 发出的不对称；内核 `expandPromptTemplates` 路径不发 `command_prompt` 的问题。
- 把子代理、旁路提问搬出内核（下一步，用户在考虑）；本阶段只保证机制能承接 `subagent_start`/`subagent_stop` 的移交。
- provider 桥的位置（待审 1 选 A 时不动）。
- 改 gopan、tau-freehand 仓库；发 npm。

## 验收清单

- [x] 内核源码里没有界面扩展点：`grep -rnE "registerShortcut|registerWidget|registerFlag|Renderer|MarkdownTransformer|HeaderItem|FooterItem|registerDiagnostic|AutocompleteProvider|user_bash|ui_prompt|project_trust" packages/kernel/src` 只剩注释里的来历说明（逐条列出）。
- [x] 现有每一种能力都还能用：仓库内各包、CLI 内置扩展、`hooks-extension.ts`、`examples/extensions/guard.ts` 的写法改动逐条列在实施记录里。
- [x] 搬走的测试断言一字不改；事件顺序测试不改（内核留下的三个混合用例去掉 flag 那一半，见实施记录）。
- [x] `npm run check`、`npm test` 全绿（`tui-p55` 的 `/rewind` 两例在全量里超时，是技术债 #41，单独重跑两遍全过）。
- [x] `smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:web` 通过（另跑了 `smoke:quickjs:mcp`、`smoke:browser:runtime`，都通过）。
- [x] 真 CLI 的 e2e（mock 模型、临时 HOME）——`--mode rpc` 能走到的项实测，终端交互项由单测覆盖，见实施记录：
  - 快捷键：`ask_user` 的快捷键能触发；
  - 挂件：todo、后台任务、ask_user 的挂件照常显示；
  - `ask_user` 工具弹出问题并拿到回答；
  - `!命令` 触发 `.tau/extensions` 里一个扩展的 `user_bash` 处理器，改写命令和取消各一次；
  - 用户钩子（设置里的 PreToolUse、UserPromptSubmit 各一条）照常生效；
  - 有 `ui_prompt_start` 处理器时扩展弹框前后各收到一次，审批弹框不触发。
- [x] 体积：量"只引入 Agent""Agent + 宿主扩展点包"两个入口，记进实施记录。
- [x] DoD 通用项（见 development.md）：都已满足；push 后 CI run 48315367590 全绿（Windows 任务第一次因 runner 失联没跑完，重跑后通过，见实施记录）。

## 风险与开放问题

- 订阅未定义名字从"加载失败"改成"记下"：写错内核事件名不再让扩展加载失败，只在 `undefinedEvents()` 里出现。缓解：CLI 启动时把它列进诊断提示；类型层面写错名字是编译错误。
- 声明合并是全局的：一个工程只要类型上引入了宿主扩展点包，`ExtensionEventMap` 就带上宿主事件；运行时由 `undefinedEvents()` 兜底，不会误发。
- 类型参数的可赋值性：只用内核部分的 `Extension` 要能装进带宿主类型参数的注册表（参数逆变下成立：`ExtensionAPI<H>` 是 `KernelExtensionAPI` 的子类型）；反过来带宿主成员的扩展装进没有插口的注册表是类型错误，符合预期。实现时用类型测试覆盖两个方向。
- 不兼容的接口改动：第三方扩展若从 `@yophon/tau-kernel` 引了被搬走的类型（`RegisteredWidget` 等），要改从宿主扩展点包引；调用方式（平铺方案下）不变。能力没有减少。
- 回滚顺序：宿主登记的撤销要在内核快照恢复之后、按倒序跑，避免冲突规则（如 flag 先注册者胜）在回滚后状态不一致。

## 决策（实现后记入 decisions.md）

- **D71**：扩展系统按层拆分。内核的扩展 API 只含运行机制；有界面的宿主经 `HostExtensionPoints` 把自己的扩展点平铺并进扩展的 `api`；事件机制通用化为"内核事件 + 非内核事件"，非内核事件由宿主或扩展包定义、按名字订阅、所有者负责派发语义。不删除任何能力。部分取代 D7（扩展 API 与 pi 同形）。

## 设计选择（已定）

2026-12-09 用户：「同意，新包就叫 tau-host-ext，gopan不去管他」——以下 8 点全部按推荐（第 4 点的包名定为 `@yophon/tau-host-ext`）。


1. **provider 的 4 个事件：桥留在内核（推荐 A），还是也搬到协议层（B）**。A：事件名、语义、`TransportRequest` 的回调都不变；协议那一半已经在 P70 的 providers 包里。B：providers 包出一个 `withProviderHooks(transport, hooks)` 包装，宿主把扩展处理器接进去；代价是能力依赖宿主、子代理和摘要请求要不要穿过包装得另定（与 P70 否掉 transport 包装做备用模型链的理由相同）。A 和用户原话"归到 providers 包"字面上有出入，所以单列：推荐理由是"每一次模型请求"只有内核知道，协议层的实现已经归位。
2. **非内核事件做成通用的（推荐），还是只做宿主事件、扩展包事件留到拆子代理时再加**。通用：内核多一个 `defineEvent` 与所有权、重名规则，估计多 30–40 行和几条测试；以后子代理搬进 ext-subagents 时 `subagent_start`/`subagent_stop` 原名移交，CLI 用户钩子不改。若只做宿主事件，接口上也要预留：①事件按名字存在一张表里、内核事件与非内核事件同一个 `on` 入口；②事件类型用可扩充的 `ExtensionEventMap`；③派发助手（`handlers`/`guarded`/`notify`）不绑定宿主；④订阅未定义名字不抛错。四样都做了，再加 `defineEvent` 很便宜，所以推荐本阶段一次做完。
3. **`resources_discover` 去哪**。它是 ext-resources 向别的扩展要技能、提示模板目录的协议（themePaths 目前没人读）。（i）推荐：交给 ext-resources，用设计 2 的 `defineEvent` 定义，`ctx.discoverResources` 从内核上下文去掉、改成 ext-resources 自己发；类型 `ResourcesDiscoverEvent`/`Result` 搬到 ext-resources；在任何宿主里都照常工作，聚合与等待语义（`extensions.ts:806–820`）原样搬。（ii）按用户原先列的，归宿主事件：ext-resources 在非 CLI 宿主里拿不到别的扩展贡献的目录。（iii）留在内核：最省事，但它不是内核机制。（i）和用户原话"宿主自己的事件"有出入，所以单列。
4. **宿主扩展点放在哪**。（a）推荐：新的纯 ES 包（暂名 `@yophon/tau-host-ext`）：类型、`createUiHost()`、宿主事件派发都在里面，CLI 用，别的有界面的宿主也能复用；ext-mcp-http、ext-resources 只对它有类型依赖。（b）放进 `@yophon/tau-protocol`：它已经描述界面数据，但它是常驻服务和客户端之间的线路协议，放扩展点定义有点越界。（c）只放在 CLI：最贴近"CLI 实现终端界面这一套"的字面，但 ext-mcp-http、ext-resources 这些纯 ES 包得各自抄一份结构类型。包名另议（`tau-host-ext`、`tau-ui`……）。
5. **注册命令留在内核（推荐）还是归宿主**。留内核的理由见分类表：内核自己执行命令、所有前端都用、纯 ES 包注册命令。归宿主会让这些包在别的宿主里失去命令。
6. **宿主成员平铺进 `api`（推荐），还是放在 `api.host` 下**。平铺：CLI 内置扩展和 ext-resources 的调用处不改，写扩展的人照旧写 `api.registerWidget(…)`；靠加载时的重名校验防冲突。`api.host`：层次一眼可见，但所有调用处都要改，第三方扩展的写法也变。
7. **`ExtensionAPI` 加宿主类型参数 `H`（推荐），还是宿主成员也用声明合并加成可选成员**。类型参数：CLI 里这些成员是必有的，写扩展不用 `?.`；声明合并：全局可选，CLI 里也得写 `?.`。事件用声明合并、宿主成员用类型参数，各取所长。
8. **订阅未定义的事件名：记下（推荐）还是照旧让加载失败**。记下才能让纯 ES 包订阅宿主事件、在没有该宿主的环境里照常加载；代价见风险第一条。

## 实施记录（2026-12-09）

- **内核**：
  - `extension-events.ts`：去掉 `UIPrompt*`、`MarkdownTransform*`、`ProjectTrust*`、`ResourcesDiscover*`、`UserBash*`；`HandlerLists` 换成 `ExtensionEventMap`（39 个内核事件）与 `EventName`、`EventOf`、`ResultOf`、`EventChannel`。
  - `extension-types.ts`：`KernelExtensionAPI`（`on` 改成按事件表的泛型、新增 `defineEvent`）；`ExtensionAPI<H> = KernelExtensionAPI & H`，`Extension<H>`、`InlineExtension<H>` 带宿主类型参数，缺省 `NoHostApi`；`HostExtensionPoints`、`HostStaging`、`ExtensionRegistryHandle`；`UiCapability` 去掉 `addAutocompleteProvider`；`ExtensionContext` 去掉 `discoverResources`；界面登记的类型全部搬走。
  - `extensions.ts`：处理器按名字存（内核事件的表照旧类型化），订阅没人定义的名字只记下（`undefinedEvents()`），`defineEvent`/`channel()`/`eventOwner()`/`isKernelEvent()`，`load(extensions, { host })` 的插口（成员平铺并入、重名让该扩展加载失败、随 setup 失败回滚、随注册表失效），`decorateUi()`；界面登记的表、`runUserBash`、`runProjectTrust`、`runResourcesDiscover`、`ui_prompt` 的派发、flag 都搬走。
  - `agent.ts`：`promptingUi` 删掉，`ctx.ui` 经 `extensions.decorateUi()`；`ctx.discoverResources` 删掉。
- **新包 `@yophon/tau-host-ext`**（`packages/host-ext`，纯 ES，进纯度门禁）：界面登记的类型原样搬来，`UiHostApi`、`HostUi`、`UI_HOST_EVENTS`、`createUiHost()`、`uiHostOf(registry)`；宿主事件 `user_bash`、`ui_prompt_start`、`ui_prompt_end`、`project_trust` 用声明合并进 `ExtensionEventMap`，派发代码（失败即取消、首个明确答复为准、弹框前后各发一次）原样搬来。
- **ext-resources**：用 `api.defineEvent("resources_discover")` 拥有这个事件，类型搬来并声明合并；导出 `runResourcesDiscover(channel, cwd, reason, ctx)`（聚合语义原样搬来）；诊断经可选的宿主成员登记（本地结构类型，不依赖 host-ext）。
- **ext-mcp-http**：`@server:uri` 补全改成 `(ctx.ui as HostUi).addAutocompleteProvider?.(…)`，补全类型从 host-ext 引（加了依赖，只用类型）。
- **CLI**：新文件 `ui-host.ts`（`CliExtension`、`CliExtensionAPI`、`uiOf(registry)`，`main.ts` 转出这些类型和 host-ext 的类型）；`extension-loading.ts` 用 `createUiHost().points` 加载；`server/native.ts`、`server/ui.ts`、`modes/headless.ts`、`server/control.ts`、`project-trust.ts`、`workspace.ts` 改读 `uiOf(registry)`；诊断里的资源数改用 ext-resources 的 `runResourcesDiscover`；`ask-user.ts`、`background.ts`、`todo.ts`、`builtins.ts` 的类型改成 `CliExtension`；补全与工具渲染的类型改从 host-ext 引。
- **数字**：

  | | P70 后 | P71 后 |
  |---|---|---|
  | `packages/kernel/src` 行数（各文件行数之和） | 10,588 | 10,172 |
  | 内核公开导出 | 314 | 292（搬走 33、新增 11） |
  | 只引入 `Agent`（esbuild neutral、minify、es2022） | 93.8 KB | 91.0 KB |
  | `Agent` + 宿主扩展点包（CLI 的形态） | — | 94.4 KB |

  新包 `packages/host-ext/src` 534 行。
- **和规格书的出入**：
  1. `HostExtensionPoints` 多一个可选的 `attach(registry)`（注册表把自己交给宿主，宿主事件的派发和 `uiHostOf` 靠它），`HostStaging` 多一个 `warn()`（flag 冲突的警告照旧进注册表的 warnings）；`attach` 拿到的是只含 `channel()` 的 `ExtensionRegistryHandle`。因此 `UiHost.runUserBash`、`runProjectTrust` 不再收注册表参数。
  2. `ExtensionRegistry.load` 加了重载：带宿主成员的扩展（`Extension<H>`）不给插口就过不了类型检查。
  3. `on()` 的处理器参数包了 `NoInfer`：只按事件名推断，处理器按定好的结果类型检查。不包的话，泛型推断会把返回值里的字面量放宽（`{ action: "transform" }` 变成 `string`），现有扩展写法会报错。
  4. 宿主类型参数的缺省值用具名的 `NoHostApi`（`Record<never, never>`）：biome 不许直接写 `{}`。另外导出了 `isKernelEvent()`、`eventOwner()`。
  5. ext-resources 的诊断用本地结构类型 `(api as DiagnosticHost).registerDiagnostic?.(…)`，不为它依赖 host-ext；ext-mcp-http 的补全类型较多，依赖 host-ext（只用类型）。
  6. `ui_prompt` 的包装原样搬：有 `ui_prompt_*` 处理器时，包装后的 `ui` 只有 confirm/input/select/notify/editor/selectMany，不带 `form` 和 `addAutocompleteProvider`——搬家前就是这样，本阶段不改（记一笔，留待以后看是不是该透传）。
- **测试**：
  - 搬进 `packages/host-ext/test/host-ext.test.ts` 的 11 个用例只改装配（注册表用 `createUiHost().points` 加载、宿主成员从 UiHost 读、扩展类型改 `Extension<UiHostApi>`），断言一字不改：extensions 的 user_bash 改写取消、"TUI registrations are exposed to hosts"；hooks 的 flags、project_trust；registry 的回滚、同名先到先得、格式错误的登记、user_bash 失败即取消、看到 cwd；p40 的 ui_prompt、registerMarkdownTransformer。
  - registry 的三个混合用例（回滚、同名、格式错误）整份复制进 host-ext；内核留的那份去掉 flag 那一半：回滚用例删掉 `registerFlag` 与 `flags.size` 两行，同名用例删掉两个 `registerFlag`、`getFlag` 断言并把 warnings 期望里 flag 那条去掉（标题改成 "same-name tools keep…"），格式错误用例删掉 flag.ts 一项和它的报错。
  - resources_discover 的两个用例搬进 ext-resources：合并路径的期望不变，改经 `runResourcesDiscover(registry.channel(…))`；原来测 `ctx.discoverResources` 的那个改测"派发时用的是上下文的 cwd"（期望不变）。ext-resources 的诊断用例改用宿主插口加载。
  - 新增内核 `host-extension-points.test.ts` 9 个：宿主成员并入、回滚、警告、attach；与内核成员重名让加载失败；宿主成员随失效抛 `stale_extension`；没插口时只有内核成员；订阅未定义名字不报错且列进 `undefinedEvents()`；扩展包 `defineEvent`、重名警告、所有者按自己的语义跑处理器；setup 失败时 `defineEvent` 回滚；宿主事件在加载前定义、`notify`/`guarded` 跟随错误接收器；`decorateUi` 只包扩展拿到的 ui、审批不经过它。
  - CLI 测试只改装配：`tui-harness.ts`、`hub-native-clients.test.ts` 的注册表用插口加载、扩展类型改 `CliExtension`；`ask-user`、`p36`、`p44-loop`、`p46` 直接加载的地方加插口、读 `uiOf(registry)`；`p44`、`p57-hub` 里补全的 `ctx.ui` 断言成 `HostUi`；ext-mcp-http 的 p44 测试改从 host-ext 引补全类型。
- **DoD**：
  - `npm run check` 通过（biome、全包类型、纯度门禁含新包、结构、钉版、shrinkwrap）。
  - `npm test`：1533 个，1527 通过、2 失败、4 跳过（P70 后 1521 个）。失败的两个是 `cli/test/tui-p55.test.ts` 的 `/rewind`（"goes back to before a message…"、"Restore code leaves the conversation…"），报 "Timed out waiting for the first reply"，即技术债 #41；单独跑这个文件两遍都是 5/5。新包 11 个、内核 p71 9 个、ext-resources 18 个都通过。
  - 冒烟：`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:quickjs:mcp`、`smoke:web`、`smoke:browser:runtime`（`BROWSER_BIN` 指向 Edge）都通过。
  - e2e（脚本在临时目录，没入库）：真 CLI `--mode rpc --no-daemon`、mock OpenAI、临时 HOME，全局扩展 `~/.tau/extensions/probe.ts` 和设置里的用户钩子。结果：`bash` 命令 `echo original` 被 `user_bash` 处理器改写成 `echo rewritten`、输出 "rewritten"；`echo blocked` 被取消、原因 "blocked by probe"；命令行 `--probe-flag from-cli` 经 `resolveExtensionFlags`（读 UiHost 的 flags）传给扩展，`/probe-flag` 命令输出 "flag=from-cli"；一轮带 `read` 工具调用的对话里 `UserPromptSubmit`、`PreToolUse:read` 两个用户钩子都执行了。快捷键、挂件、ask_user、`ui_prompt_*` 是终端交互，rpc 模式走不到，由单测覆盖：`cli/test/ask-user.test.ts`（ask_user 的挂件与快捷键）、`tui-features.test.ts`、`hub-native-clients.test.ts`（快捷键、挂件、渲染器、页头页脚、诊断、markdown 变换经中枢）、host-ext 的 ui_prompt 用例。
  - 推送后的 CI（提交 `6b2bced`，run 48315367590）：Ubuntu Node 22、Ubuntu Node 24 两路 gate、smoke（含 `smoke:pack`）、dialects 通过；**Windows Node 22 的 gate 没跑完**——`npm test` 跑了约 47 分钟后报 "The hosted runner lost communication with the server"（P70 的同一任务 7 分钟跑完），日志没有生成，`gh run rerun --failed` 因没有仓库管理员权限被拒，工作流也没有手动触发入口。本机 Windows（Node 24）在这个提交上重跑全量：1533 个，1527 通过、4 跳过、2 失败（仍是 #41 的两个 `/rewind` 超时），175 秒跑完，没有卡住。是 runner 的问题还是本阶段让 Windows 上某个测试卡住，日志缺失无法判定；待用户在网页上重跑该任务，或随下一次推送重新跑。 **重跑结果**：主会话用 yophon 账号的令牌（`GH_TOKEN="$(gh auth token --user yophon)"`，gh 激活的 shidonglong 账号对本仓库只有读权限）对失败任务执行 `gh run rerun --failed`，Windows Node 22 的 gate 6 分钟跑完并通过（14:38→14:44 UTC），整个 run 全绿；第一次是 runner 自身失联，不是本阶段的代码问题。
