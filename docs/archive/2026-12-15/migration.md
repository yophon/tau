# 迁移说明：从 P63 到现在的内核

> 归档于 2026-12-15：这份说明对着 P116 的代码写成，链接按原位置保留、不再维护。P117 之后的接口变化见 [更新日志](../../../CHANGELOG.md)；现在的用法见 [文档](../../zh/guide/index.md)。

[项目首页](../README.zh-CN.md) · [内核导读](zh/internals/kernel.md) · [架构参考](zh/internals/architecture.md) · [更新日志](../CHANGELOG.md)

你的代码嵌入了 tau，停在 P63（提交 `e6bcfd1`）前后，现在要对着当前的 tau 编译运行。这份文档按「以前这样写 → 现在这样写」列出要改的地方。P 加数字是 tau 的开发阶段编号，每个阶段有一份规格书。

先看结论，四件事。

1. **包拆了。** 模型协议、编码工具、权限、会话文件、界面契约都搬出了 `@yophon/tau-kernel`，import 路径要换。三个 `@yophon/tau-ext-provider-*` 包没有了。
2. **`new Agent` 必须给 `model` 和 `transport`。** `config` 选项没有了，内核不再自带任何协议。
3. **压缩、重试、审批不装就没有，而且不报错。** 不装审批扩展时，每个工具调用都直接执行。
4. **事件里的消息是只读的。** 回复和工具调用被冻结，原地修改会抛 `TypeError`。

只读一节的话：gopan 看[第 8 节](#8-gopan-对照清单)。

**核对范围。** 每一条都对着工作区的代码核对过：提交 `676c0a4`（P112）加上 P113–P115 的未提交改动。P116 的候选提交号在提交后才有。npm 上的 `@yophon/tau-*` 停在 0.2.0（2026-07），这里说的接口都没有发版，下游对着源码或编译产物用。每条末尾的方括号是出处，指向规格书；CHANGELOG 的 `[Unreleased]` 有同名小节的，两边都能查到。P94–P101 在 CHANGELOG 里没有条目，只能查规格书。

## 1. 包的拆分和符号搬家

内核只留主循环、工具调度、扩展注册、会话日志和平台接口。下表左边是以前的导入位置，右边是现在的。除非另外写明，名字和行为都没变。

| 以前 | 现在 | 出处 |
| --- | --- | --- |
| `@yophon/tau-ext-provider-anthropic`、`-google`、`-openai-responses` 三个包 | 并进 `@yophon/tau-providers`，旧包删除。`createAnthropicTransport`、`createGoogleTransport`、`createOpenAIResponsesTransport` 的参数不变 | [P70] |
| 内核的 `createOpenAICompatTransport(platform, config)`、`OpenAICompatConfig`、`streamChatCompletion` | `@yophon/tau-providers`。参数顺序改成 `(config, platform)`，和另外三个一致 | [P70] |
| 内核的协议工具箱：`resolveTranscript`、`applyHeaderChanges`、`responseHeaders`、`withStallTimeout`、`sanitizeSurrogates`、`normalizeToolCallId`、`shortHash`、`transformMessages`、`TransformTarget`、`COMPACTION_SUMMARY_PREFIX/SUFFIX`、`BRANCH_SUMMARY_PREFIX/SUFFIX`、`TOOL_RESULT_IMAGES_TEXT` | `@yophon/tau-providers` | [P70] |
| 内核的重试表和 JSON 修复：`RetrySettings`、`DEFAULT_RETRY_SETTINGS`、`retryDelayMs`、`retryAssistantCall`、`isRetryableAssistantError`、`isContextOverflowError`、`repairJson`、`parseJsonWithRepair`、`parseToolCallArguments` | `@yophon/tau-providers`。同包新增 `classifyFailure`、`annotateFailure`、`retryAfterMs`、`httpFailure` | [P76] |
| 内核的 `completeText`、`completeOver`、`Complete`、`CompleteRequest` | `@yophon/tau-providers` | [P74] |
| 内核的 `ModelPricing`、`computeUsageCost` | `@yophon/tau-providers`，同包新增 `withPricing` | [P77] |
| 内核的四个协议事件类型（`BeforeProviderRequestEvent` 等） | `@yophon/tau-providers`，由 `createProviderEvents()` 定义 | [P77] |
| 内核的编码工具：`createCodingTools`、`cleanReadPath`、`NON_VISION_IMAGE_NOTE`、`imageMimeType`、`applyEdits`、`editDiff`、`parsePatch`、`applyPatch`、`createGrepTool`、`createFindTool`、`createLsTool`、`parseGitignore`、`globToRegExp` 等 | `@yophon/tau-tools`。新增每个工具单独的工厂：`createReadTool`、`createWriteTool`、`createEditTool`、`createBashTool` 等 | [P68] |
| 内核的 `normalizeToolResultImages` | `@yophon/tau-tools`，同包新增 `createToolResultImages` | [P77] |
| 内核的 `SessionRepo`、`InMemorySessionRepo`、`JsonlSessionRepo`、`SessionHeader`、`sessionDirSlug`、`getEntriesToFork`、`CreateSessionOptions`、`ForkOptions` | `@yophon/tau-sessions` | [P69] |
| 内核的 `createDefaultPolicy`、`PermissionMode`、`DEFAULT_PROTECTED_PATHS`、权限规则函数、`parseShellCommand`、`parsePowerShellCommand` | `@yophon/tau-permissions` | [P66] |
| 内核的 `ToolPolicy`、`ToolPolicyCall`、`PolicyDecision`、`PolicyAction`、`RiskLevel`、`ApprovalRequest`、`ALLOW_ALL_POLICY` | `@yophon/tau-permissions`。`Tool.risk` 也由这个包用声明合并补到内核的 `Tool` 上 | [P75] |
| 内核的压缩算法：`prepareCompaction`、`runCompaction`、`generateBranchSummary`、`serializeConversation`、`CompactionSettings`、`shouldCompact`、`ContextUsage`、`estimateProjectedContextTokens`、`CompactionReason` | `@yophon/tau-ext-compaction`。纯估算函数 `estimateTokens`、`estimateContextTokens`、`estimateStringTokens`、`calculateContextTokens` 留在内核 | [P67]、[P74] |
| 内核的 `UiCapability`、`UiDialogOptions`、`UiForm`、`UiFormField`、`UiFormValue`、`UiFormResult`、`askFormStepByStep`、`parseFormText` 等表单函数 | `@yophon/tau-host-ext`，也可以只从 `@yophon/tau-host-ext/ui` 导入 | [P77] |
| 内核的 `RegisteredCommand`、`RegisteredCommandResult`、`CommandCompletion`、`CommandPromptEvent`、`commandPromptContent` | `@yophon/tau-host-ext`，类型也可以只从 `@yophon/tau-host-ext/commands` 导入 | [P78] |
| 内核的快捷键、渲染器、状态栏、flag、补全等界面扩展点的类型（`RegisteredShortcut`、`AutocompleteProvider` 等） | `@yophon/tau-host-ext` | [P71] |
| 内核的 `BranchSummarizer`、`collectEntriesForBranchSummary`、`TreePreparation`、`/tree` 的三个事件类型 | `@yophon/tau-sessions` | [P78] |
| 内核的 `truncateMiddle`、`limitToolText` | `@yophon/tau-ext-mcp-http` | [P79] |
| 内核的 `AgentSpawnOptions`、`AgentRunResult`、`SubagentHandle`、`subagent_start`、`subagent_stop` 的事件类型 | `@yophon/tau-ext-subagents` | [P72] |
| 内核的 `withPromptToolShim`、`parseToolCallBlocks`、`toolsAsPrompt`（把工具调用写进提示词，给不支持原生工具的模型用） | `@yophon/tau-providers` | [P68]、[P70] |
| 内核的 `createFallback` 和备用模型链 | `@yophon/tau-ext-retry` 的 `createRetry({ fallback })` 和 `createFallbackChain`。`FALLBACK_REASONS`、`fallbackReasonOf` 在 `@yophon/tau-providers` | [P76] |

**留在内核、签名没变的。** `Agent`、`ExtensionRegistry`、`SessionRecorder`、`InMemorySessionStore`、`SessionStore`、`SessionEntry`、`SessionMetadata`、`restoreSession`、`messagesFromPath`、`Platform` 和各 `Platform*` 类型、`defaultPlatform`、`FileSystem`、`FileInfo`、`Shell`、`ImageProcessor`、`Tool`、`ToolResult`、`errorResult`、`textResult`、`requireString`、`ChatStreamEvent`、消息类型、`TauError`、`HttpError`、`describeError`、`AbortHandle`、`SseParser`、`decodeBase64`、`encodeBase64`、`createIncrementalUtf8Decoder`、`utf8ByteLength`、`emptyUsage`、`uuidv7`。`ChatTransport`、`TransportRequest` 也还在内核，只是和协议有关的成员挪到了 providers 的 `ProviderTransport`、`ProviderRequest` 上 [P77]。

**从内核删掉、没有替代导出的。** `loadProjectContextFiles`、`renderProjectContext`、`CONTEXT_FILE_NAMES`（读 AGENTS.md，现在是 CLI 内部的事）[P68]。

**新包和它们的依赖。** 打包或 vendor 时照这张表带齐。「运行时」指编译出的 JS 里有 import。「仅类型」指源码里只用 `import type` 导入，编译出的 JS 里没有。

| 包 | 运行时依赖 | 仅类型依赖 |
| --- | --- | --- |
| `@yophon/tau-providers`、`-tools`、`-sessions`、`-host-ext` | kernel | 无 |
| `@yophon/tau-permissions` | tools | kernel、host-ext/ui |
| `@yophon/tau-ext-compaction` | kernel、providers、tools | sessions |
| `@yophon/tau-ext-retry` | providers | kernel |
| `@yophon/tau-ext-mcp-http` | kernel、host-ext | host-ext/commands |
| `@yophon/tau-ext-memory` | kernel | host-ext/commands、host-ext/ui |
| `@yophon/tau-ext-subagents` | kernel、permissions | host-ext/commands、host-ext/ui |
| `@yophon/tau-assembly` | kernel、providers、tools、sessions、permissions、ext-compaction、ext-retry、ext-subagents | kernel/compose |

有两个包带子路径入口。`@yophon/tau-kernel` 有 `.`、`./compose`、`./standard`、`./loop`、`./loop/tools`、`./testing`。`@yophon/tau-host-ext` 有 `.`、`./ui`、`./commands`。用别名把包名指到编译产物的宿主，子路径要单独配。

## 2. 构造 Agent

`config` 拆成两样：`model` 是宿主对模型的了解，`transport` 是模型通道，也就是一个收请求、流式吐回复的函数。地址、密钥、协议细节都归 transport 自己的配置。

以前（P63）：

```ts
const agent = new Agent({
	config: { baseUrl, apiKey, model: "my-model", contextWindow: 128_000, input: ["text"] },
	platform,
});
```

现在：

```ts
import { Agent, defaultPlatform } from "@yophon/tau-kernel";
import { createOpenAICompatTransport } from "@yophon/tau-providers";

const platform = defaultPlatform();
const agent = new Agent({
	model: { id: "my-model", contextWindow: 128_000 },
	transport: createOpenAICompatTransport({ baseUrl, apiKey, model: "my-model", input: ["text"] }, platform),
	platform,
});
```

| 以前的选项 | 现在 | 出处 |
| --- | --- | --- |
| `config: OpenAICompatConfig` | 删除。`model: { id, provider?, api?, contextWindow?, maxOutputTokens? }` 必传 | [P70] |
| `transport` 可省，省了用内核自带的 OpenAI 兼容协议 | 必传。JS 调用方不传会得到 `TauError("invalid_options")` | [P70] |
| `config.contextWindow`、`config.maxOutputTokens` | `model.contextWindow`、`model.maxOutputTokens`。内核只转交，压缩扩展读它 | [P70]、[P74] |
| `config.input`（模型收不收图片） | 写进 transport 的配置。OpenAI 兼容、Responses、Gemini 三种有 `input`，Anthropic 没有这一项 | [P70] |
| `config.provider`、`config.api` 标签 | transport 工厂自己带标签。要覆盖时写 `model.provider`、`model.api`。OpenAI 兼容的默认标签仍是 `openai-compat`、`openai-completions`，旧会话照常读写 | [P70] |
| `compaction`、`branchSummary`、`summaryModel` | 删除，成了 `createCompaction()` 的选项 | [P67]、[P74] |
| `retry`、`fallback` | 删除，成了 `createRetry()` 的选项 | [P76] |
| `permissionMode`、`policy`、`onApproval` | 删除，成了 `createToolPermissions()` 的选项 | [P66]、[P75] |
| `pricing` | 删除，用 `withPricing(transport, pricing)` 包一层 | [P77] |
| `imageProcessor` | 删除，用 `createToolResultImages(images)` 扩展 | [P77] |
| `ui`、`isProjectTrusted` | 删除，用 `hostContext` | [P77] |

`platform`、`systemPrompt`、`tools`、`extensions`、`capabilities`、`initialMessages`、`session`、`maxTurnsPerPrompt`、`steeringMode`、`followUpMode`、`continueAfterLength`、`thinkingLevel`、`toolExecution`、`preflightLock`、`verifyTranscript`、`finishTurn` 没变。新增 `hostContext`（给每个扩展上下文加成员）[P77] 和 `toolScheduling`（并发数、资源键、超时、进度条数上限）[P84]。

TypeScript 对一个对象字面量一次未必把所有删掉的选项都报出来。第 8 节对 gopan 的实测里，同时带着 `config`、`permissionMode`、`policy`、`onApproval` 的那个对象只报了 `transport` 一处。请对着上表自己找一遍。

**Agent 上删掉的方法。**

| 以前 | 现在 | 出处 |
| --- | --- | --- |
| `agent.compact()`、`agent.getContextUsage()` | `createCompaction()` 返回的 `compact(agent)`、`usage(agent)` | [P74] |
| `agent.completeText()` | `completeOver(agent.transport)` 或 `completeText`，在 `@yophon/tau-providers` | [P73]、[P74] |
| `agent.askAside()` | 自己发：`agent.nextRequest()` 拿到下一次请求，附上问题发出去，用 `agent.appendUsage()` 记用量 | [P72]、[P73] |
| `agent.navigateTo(id, options)` | `createTreeNavigation().navigate(agent, id, options)`，在 `@yophon/tau-sessions`。内核只留 `agent.moveLeaf(plan, { signal })` | [P78] |
| `agent.setUi()` | `agent.setHostContext()` | [P77] |
| `agent.getPermissionMode()`、`setPermissionMode()` | 权限策略对象自己的 `mode()`、`setMode()` | [P66] |

新增 `agent.nextRequest()`、`appendUsage()`、`appendCompaction()`、`appendContextEdit()`、`moveLeaf()`、`startPrompt()`、`startResume()`，以及 `agent.modelInfo`、`agent.transport` 两个只读属性 [P73]、[P74]、[P78]、[P83]。

## 3. 不装就没有的能力

扩展是一个普通函数，注册工具、订阅内核事件。下面这些能力以前是内核选项，现在各是一个扩展或一层包装。不装时内核照常运行，只是没有这项能力。

| 能力 | 以前 | 现在 | 不装时 | 出处 |
| --- | --- | --- | --- | --- |
| 上下文压缩 | 给了 `config.contextWindow` 就自动压缩 | `createCompaction()`，在 `@yophon/tau-ext-compaction`，窗口读 `model.contextWindow` | 从不压缩。上下文溢出和别的错误一样结束运行 | [P67]、[P74] |
| 重试 | 内核默认重试 3 次 | `createRetry()`，在 `@yophon/tau-ext-retry`。默认值没变：3 次，基础延迟 2000 毫秒。需要 `Platform.sleep`，没有就不重试 | 失败一次就结束这一轮 | [P76] |
| 备用模型 | `AgentOptions.fallback` | `createRetry({ fallback: { routes } })` | 不切换 | [P76] |
| 权限审批 | `permissionMode`、`policy`、`onApproval` | `createToolPermissions({ policy, ask })`，在 `@yophon/tau-permissions`。没给 `ask` 时走 `ctx.ui.confirm`，两样都没有时该问的一律拒绝 | **每个工具调用都执行** | [P66]、[P75] |
| 子代理 | `ctx.runSubagent`、`agent.spawnAgent` | `createSubagentsExtension({ createAgent })` 和 `runSubagent(ctx, prompt, options, signal)`，在 `@yophon/tau-ext-subagents`。子 Agent 由宿主的 `createAgent` 造 | 没有子代理 | [P72]、[P73] |
| 计价 | `AgentOptions.pricing` | `withPricing(transport, pricing)`，在 `@yophon/tau-providers` | `usage.cost` 保持通道报的值 | [P77] |
| 工具结果里的图片处理 | `AgentOptions.imageProcessor` | `createToolResultImages(images)`，在 `@yophon/tau-tools`。read 工具自己读的图走 `createCodingTools({ fs, images })` | 图片按工具返回的原样记进日志 | [P77] |
| 斜杠命令 | `api.registerCommand`、`registry.commands`、`sendUserMessage(text, { expandPromptTemplates: true })` | `createUiHost()`，在 `@yophon/tau-host-ext`。把 `uiHost.points` 交给 `ExtensionRegistry.load(extensions, { host })`，分发用 `uiHost.runCommand()`，扩展里用 `runCommandText(text)` | 扩展包不注册命令，照常加载 | [P78] |
| 界面契约 | `AgentOptions.ui`，扩展里读 `ctx.ui` | `hostContext: hostUiContext(ui, uiHostOf(registry))`。扩展仍然读 `ctx.ui`，类型来自 `@yophon/tau-host-ext/ui` | `ctx.ui` 不存在 | [P77] |
| 协议事件 | 内核的 `before_provider_request` 等四个事件 | `createProviderEvents()`，在 `@yophon/tau-providers`。返回 `extension` 和 `wrap(transport, () => ctx)` | 订阅了也不会被调用 | [P77] |
| `/tree` 的导航策略和分支摘要 | `agent.navigateTo` | `createTreeNavigation()`，在 `@yophon/tau-sessions`。摘要器来自 `createCompaction().summarizer(agent)` | 只能用 `agent.moveLeaf` 自己移动 | [P78]、[P79] |

**注册顺序有讲究。** 处理器按扩展的注册顺序运行。压缩放最前，宿主自己的扩展在中间，审批在它们之后，重试放最后 [P80]。

```ts
import { ExtensionRegistry } from "@yophon/tau-kernel";
import { createCompaction } from "@yophon/tau-ext-compaction";
import { createRetry } from "@yophon/tau-ext-retry";
import { createToolPermissions } from "@yophon/tau-permissions";

const extensions = await ExtensionRegistry.load([
	createCompaction().extension,
	...hostExtensions,
	createToolPermissions({ policy, ask }),
	createRetry().extension,
]);
```

`hostExtensions` 是宿主自己的扩展，比如 MCP 和记忆。`policy` 是一个 `ToolPolicy`，`ask` 是 `ApprovalHandler`，即 `(request: ApprovalRequest, signal?: TauAbortSignal) => Promise<boolean>`，类型都在 `@yophon/tau-permissions`。`signal` 是这次工具调用的取消信号，宿主用它收回还挂着的提示。结果文字仍以 `Denied by policy:` 开头，分四种：用户拒绝是 `approval declined (…)`；等待期间被取消是 `approval cancelled (…)`；没有人可问是 `approval required (…), but no approval handler is available. Only the host can change this: give the approval step an ask handler, declare the tool risk: "low", or use a more permissive mode.`；`ask` 自己抛错是 `approval failed (…)`。整个工具被策略拒绝时，它不再从可用工具里消失，而是从发给模型的声明里去掉，被调到时返回 `Denied by policy: …` [P75]。

不想自己排顺序，可以用 `@yophon/tau-assembly` 的 `createAssembly()`。它按 CLI 的顺序接好压缩、协议事件、树导航、审批和重试 [P80]。审批默认就装：不给 `permissions` 时策略是 `createDefaultPolicy({ mode: "supervised" })`，需要确认而没有人可问时拒绝；`permissions: false` 关闭。`permissions.policy` 可以不给（用上面的默认策略），给的话要的是 `PermissionPolicy`（带档位的策略，`createDefaultPolicy()` 造的那种），不是普通的 `ToolPolicy`。`Assembly.load(extensions, { strict: true })` 让普通扩展装配失败时直接抛错，不给时失败只记进 `loadErrors`。

## 4. 扩展作者要改的

### 注册

`ExtensionRegistry.load([...])` 的用法没变，`{ name, factory }` 的写法也没变。变的是登记什么时候生效。

- **setup 期间的登记先暂存。** 工具、处理器、事件订阅在 setup 和它的子项全部结束后一次发布。setup 失败就什么都不发布 [P95]。
- **setup 期间不能调宿主动作。** `sendMessage`、`setActiveTools` 和各种 `get*` 在发布前调用会抛 `invalid_extension`。`defineEvent` 和 `plugin` 只能在 setup 期间调 [P95]。
- **并发 `add()` 不排队。** 已有 `add` 或 `unload` 在跑时，新的 `add()` 立刻返回，每个条目一条 `TauError("busy")`。宿主自己串行调用。setup 里不要对自己的注册表 `await add()` [P95]。
- **失效的 api 会抛错。** setup 失败、扩展被卸载或注册表失效后，之前拿到的 api、事件总线视图再用会抛 `stale_extension` [P93]。报错文字按原因分开：注册表被释放、扩展装配失败（见 `registry.loadErrors`）、扩展被 `registry.unload` 卸载、宿主把注册表交接给了另一个 Agent（这一种会提示在处理器里用 `ctx.writer`）。
- **可以单独卸载。** `registry.unload(name)`、`registry.dispose()`、`registry.close()`。`close()` 先请求取消后台任务、等它们结束，再逆序释放，返回的报告里写明是 `closed` 还是 `degraded` [P95]、[P107]。
- **`InlineExtension` 多了可选的 `requires`**，写依赖的扩展名，加载时检查 [P101]。
- **订阅没人定义的事件不再让加载失败。** 名字列在 `registry.undefinedEvents()` 里 [P71]。

### `api.plugin`、`api.onDispose`、服务键

一个扩展可以带子项，可以登记清理函数，可以向同一个注册表里的其它扩展提供服务。服务键是一个用 `createServiceKey<T>(name)` 造出来的对象，提供方和使用方从同一个模块导入它。匹配看对象本身，名字只用于报错。

```ts
import { createServiceKey, type Extension } from "@yophon/tau-kernel";

export const CLOCK = createServiceKey<() => number>("my:clock");

export const extension: Extension = async (api) => {
	api.provide(CLOCK, () => Date.now());
	await api.plugin({ name: "child", factory: (child) => child.registerTool(tool) }, { optional: true });
	api.onDispose(() => connection.close(), "connection");
};
```

片段里的 `tool`、`connection` 是扩展自己的东西。

- `api.plugin(child, { optional? })` 的子项和父项一起发布，卸载时先于父项释放。必需的子项失败时父项也失败，即使父项捕获了异常 [P95]。
- `api.onDispose(cleanup, label?)` 在 setup 之后也能登记，返回一个撤销登记的函数。扩展已经失效时再登记，清理函数立刻运行并抛 `stale_extension` [P95]。
- `api.provide(key, value)` 一个注册表里同一个键只能有一个提供者，整组发布后才查得到，失败和卸载时撤销。使用方每次用之前调 `api.service(key)`，宿主调 `registry.service(key)`，返回 `undefined` 表示当前没有提供者 [P101]。
- `api.replaceTools(tools)` 整体替换本扩展的工具 [P95]。
- 多个扩展共享状态时，用 `api.events.registryKey` 当 `WeakMap` 的键。每个扩展拿到的事件总线是各自的视图，不能再拿总线对象本身当键 [P93]。

### `ctx.writer`

写会话的动作要从处理器的 `ctx` 里现取，不要用工厂闭包里留着的。宿主把注册表交接给新 Agent 之后，旧的写入端和工厂里捕获的宿主动作都抛 `stale_extension`，新事件带着新的 `ctx`。

以前：

```ts
api.on("turn_end", () => {
	api.appendEntry("my-ext", { at: 1 });
	return undefined;
});
```

现在：

```ts
api.on("turn_end", (_event, ctx) => {
	ctx.writer?.appendEntry("my-ext", { at: 1 });
	return undefined;
});
```

旧写法只在做交接的宿主里失效。扩展通常不知道自己跑在哪种宿主里，所以一律改。

`ctx.writer` 有十个成员：`sendMessage`、`sendUserMessage`、`appendEntry`、`setSessionName`、`setLabel`、`setModel`、`setThinkingLevel`、`getAllTools`、`getActiveTools`、`setActiveTools`。同一批改动还带来两样 [P107]。

- `ctx.tasks.register(label, cancel)` 登记后台任务，结束时调一次返回句柄的 `finish()`。返回 `false` 说明任务已被要求取消，结果要丢掉。
- `ctx.declaredTools()` 给出模型现在能用的工具声明，不含执行函数。

### `registry.handover`（宿主）

一个注册表同一时间只服务一个 Agent。以前把同一个注册表交给第二个 Agent，绑定会悄悄换过去。现在直接绑第二个会抛 `busy`。并行的会话各自装一份注册表。顺序切换会话时用 `handover`：它等旧 Agent 的日志写完，再同步构造新的，构造失败恢复旧绑定 [P107]。

```ts
const next = await registry.handover(() => new Agent({ ...options, session: nextSession }));
```

`options` 是原来那份 `AgentOptions`，`nextSession` 是新会话的 `SessionRecorder`。Agent 正在运行时 `handover` 抛 `busy`。

### 失效的 api

| 以前 | 现在 | 出处 |
| --- | --- | --- |
| `api.registerCommand(…)` 在内核的 api 上 | 只在装了 `@yophon/tau-host-ext` 扩展点的宿主里有。可能跑在别的宿主里的扩展包写 `registerCommand?.(…)` | [P78] |
| `api.registerShortcut`、渲染器、widget、状态栏、`registerFlag` 在内核的 api 上 | 同上，由 `createUiHost().points` 提供。为这类宿主写的扩展类型是 `Extension<UiHostApi>` | [P71] |
| `api.registerTool(tool, { risk })` | 只收一个参数，风险写在工具上：`{ ...tool, risk }` | [P75] |
| `tool_call` 处理器返回 `{ permission: "allow" }` | `votePermission(event, "allow" \| "ask")`。只有宿主用 `allowVotesFrom` 指定的投票者能放宽风险询问 | [P75]、[P98] |
| `api.setSessionName()` 的返回值 | `Promise<void>`，写失败会拒绝。宿主改名后不用再调 `notifySessionInfoChanged()` | [P92] |
| `ctx.compact()`、`ctx.getContextUsage()` | 压缩扩展的 `request()`、`usage(ctx)` | [P74] |
| `ctx.runSubagent()`、`ctx.spawnAgent()`、`ctx.sideRequest()` | `runSubagent(ctx, …)` 在 `@yophon/tau-ext-subagents`。上下文里留的是中性的 `ctx.nextRequest`、`ctx.appendUsage`、`ctx.modelInfo` | [P72]、[P73] |
| `ctx.discoverResources` | `runResourcesDiscover(…)`，在 `@yophon/tau-ext-resources` | [P71] |
| `ctx.ui`、`ctx.isProjectTrusted` 是内核类型 | 运行时由宿主的 `hostContext` 提供，类型靠导入 `@yophon/tau-host-ext/ui` 合并进 `ExtensionContext` | [P77] |
| `registry.runCommandPrompt()`、`runSessionBeforeTree()`、`runSessionBeforeFork()`、`runSessionBeforeSwitch()`、`decorateUi()` | 分别在 `UiHost`、`TreeNavigation` 上，或已删除 | [P77]、[P78]、[P79] |
| `SUBAGENT_STOP_CHANNEL` 广播 | `registry.service(SUBAGENT_STOP)?.(id, by)` | [P101] |

### 事件搬家

内核现在定义 24 个事件。下面这些名字和字段都没变，只是换了定义方，要装对应的包才会触发。

| 事件 | 现在由谁定义 | 出处 |
| --- | --- | --- |
| `before_provider_headers`、`before_provider_request`、`after_provider_response`、`provider_stream_event` | `@yophon/tau-providers` 的 `createProviderEvents()` | [P77] |
| `auto_retry_start`、`auto_retry_end` | `@yophon/tau-ext-retry` | [P76] |
| `session_before_compact`、`session_compact`、`session_compact_failed` | `@yophon/tau-ext-compaction` | [P74] |
| `session_before_tree`、`session_tree`、`session_before_fork`、`session_before_switch` | `@yophon/tau-sessions` 的 `createTreeNavigation()` | [P78]、[P79] |
| `command_prompt`、`user_bash`、`ui_prompt_start`、`ui_prompt_end`、`project_trust`、`thinking_level_select` | `@yophon/tau-host-ext` | [P71]、[P78]、[P79] |
| `resources_discover` | `@yophon/tau-ext-resources` | [P71] |
| `subagent_start`、`subagent_stop` | `@yophon/tau-ext-subagents` | [P72] |

内核新增两个事件。`before_tool_execution` 在参数校验之后、工具执行之前，处理器可以返回 `{ block: true, reason }` 拒绝，审批扩展就挂在这里 [P75]。`prepare_request` 在每次请求之前，处理器可以把这一次请求改发到另一个模型和通道，重试扩展用它切备用模型 [P76]。

### 工具预检的语义

- `tool_call` 或 `before_tool_execution` 处理器抛错，以前会让整次运行失败，现在只让这一次调用得到错误结果，同批其它调用照常 [P98]。
- 处理器的返回值必须是 `undefined`、`null`，或字段类型正确的 `{ block?, reason?, terminate? }`，别的返回值会拒绝这次调用 [P98]。
- `before_tool_execution` 的 `event.input`，以及 `tool_execution_*`、`tool_result` 看到的参数是冻结的。工具拿到的是一份副本 [P98]。
- 父注册表里的 `before_tool_execution` 处理器也作用于子 Agent 的调用，事件带 `inherited: true` [P98]。
- 只用来观察的事件（`agent_start`、`turn_start`、`message_start`、`message_update`、`turn_end`、`agent_before_settle`、`agent_end`、`agent_settled`、`tool_execution_*`、`session_start`、`session_shutdown`、`session_info_changed`，以及自定义事件的 `notify`、`guarded`）的处理器抛错只报告，不改变运行，装不装错误接收器都一样。以前没装接收器时其中十个会从调用方抛出；靠通知处理器抛错来中断 `prompt()` 的宿主和测试现在中断不了，要中断请用 `agent.abort()` 或在 `message_end` 这类要返回值的事件里抛。`RegistryTracer.agentStartFailed` 随之删除（不会再被调用）。`tool_result` 处理器抛错时，模型看到的是「工具已运行、输出已隐去」的错误结果，不是未处理的输出。没装错误接收器时，诊断记在 `registry.unhandledErrors` 里，保留最近 100 条 [P92]。

## 5. 事件和消息的变化

**宿主的事件流少了七种事件。** `for await (const event of agent.prompt(…))` 读到的 `AgentEvent` 不再有 `compaction`、`compaction_failed`、三种 `summarization_retry_*`、`auto_retry_start`、`auto_retry_end`。要看这些，给 `createCompaction({ onEvent })`、`createRetry({ onEvent })` 传回调，回调收到的字段和原来的事件一样 [P74]、[P76]。剩下十种没变：`text_delta`、`reasoning_delta`、`tool_call_delta`、`assistant_message`、`user_message`、`tool_start`、`tool_update`、`tool_result`、`agent_end`、`agent_settled`。

**回复和工具调用是冻结的。** `assistant_message` 事件里的 `message`、`tool_start` 事件里的 `toolCall` 是冻结对象，原地修改抛 `TypeError`。要改回复，在 `message_end` 处理器里改，冻结发生在处理器跑完之后 [P114]。

**历史和流式预览按只读用。** `agent.messages`、`agent_end` 里的消息、`message_update` 的预览都不要改。没有 `context` 处理器时，请求可能直接复用深度冻结的消息。自己写的 transport 要改消息内容，先复制 [P109]。

**丢掉生成器等于取消。** 对 `agent.prompt()` 或 `agent.resume()` 的生成器 `break`、`return()`、`throw()`，运行会先被取消再关闭，这时 `agent_settled.aborted` 为 `true`。工具批次已经开始的话，内核取消还没执行的工具，等运行中的退出，按顺序写完结果再释放 Agent。窗口关了还要继续跑的，用 `agent.startPrompt()` 或 `startResume()`，它们返回一个可以单独订阅、取消、等待的运行句柄。句柄上的监听器抛错或返回被拒绝的 Promise 时被移除，其它监听器照常 [P83]、[P85a]、[P114]。

**轮次结局统一了。** [P78a]

- 通道交回的回复带 `stopReason` 为 `error` 或 `aborted` 时，这一轮和抛错一样结束。它带的工具调用不执行。以前通道交回带工具调用的错误回复时，工具会被执行 [P76]。
- 流结束却没有 `response_end` 时，得到一条错误回复，`turn_end.failure` 是 `TauError("stream_error")`。以前 `prompt()` 会抛。
- 运行以取消结束时 `agent_settled.aborted` 为 `true`，即使外部信号没触发。
- 取消时已取出的插话和后续消息回到各自的队列，不丢。
- `turn_end` 事件新增 `failure`，是通道抛出的原始错误 [P76]。

**`tool_result` 事件带的是记进日志的结果**，也就是 `message_end` 处理器处理之后的版本 [P77]。

**工具参数在处理器链结束后固定。** `tool_call` 处理器改完之后，参数被复制、校验、冻结，之后的守卫、审批请求和通知读到的是同一个值 [P98]。

## 6. 会话日志与恢复

**没变的。** 会话的 JSONL 格式没变，以前写的文件照常打开。`SessionStore` 的八个方法、`SessionRecorder.open(store)`、`InMemorySessionStore` 的构造参数、`restoreSession(store)` 都没变。只是把条目存到别处的宿主，继续实现 `SessionStore`、传 `AgentOptions.session` 就行 [P69]、[P113]。

**搬走的。** 列出、创建、分叉会话的 `SessionRepo` 和 JSONL 文件实现在 `@yophon/tau-sessions` [P69]。

**写入的保证变强了。**

- 同一个记录器上并发的写入按调用顺序落地。一次写失败后，下一次写接在最后一条成功的条目后面 [P82]。
- 排队等下一轮的消息逐条提交。写失败时，还没提交的按原顺序回到队首 [P113]。
- JSONL 文件里有重复 id 或当前路径断开时拒绝打开，最后一行写了一半的可以容忍 [P85]。

**中断后的恢复。** 进程在工具跑完、结果落盘之前退出时，重新打开会话只读日志。下一次提问或续跑之前，内核检查当前分支最后一批工具调用，给缺结果的补一条错误结果，文字是 `Execution status unknown after interruption. Check for side effects before retrying.`。工具不会被重跑 [P85]。你的界面如果把工具结果画成状态，会看到这种新的错误结果。

**压缩和上下文编辑怎么写进日志。** 扩展用 `ctx.appendCompaction(result)`、`ctx.appendContextEdit(targetId, replacement)`，宿主用 `agent` 上的同名方法。保留点不在当前分支上的压缩结果会被拒绝 [P74]。

**换掉日志本身。** 这是高级用法，走 `@yophon/tau-kernel/compose`。`AgentLog` 现在是独立接口，必需成员三个：`messages`、`record`、`flushWrites`，可选成员十一个。缺了可选成员时，依赖它的入口抛 `TauError("unsupported")` 并写明缺哪个，不会悄悄丢写入。细节见[内核导读的「替换会话日志」](zh/internals/kernel.md#替换会话日志) [P113]。

## 7. 三个入口怎么选

先看对话由谁保存，再看要不要换内核的部件。

| 入口 | 适合谁 | 有什么，没有什么 | 压缩后体积（字节） |
| --- | --- | --- | ---: |
| 轻量循环 `@yophon/tau-kernel/loop` | 已经有消息存储，只想让 tau 跑一次问答或一段工具循环 | 和默认 `Agent` 相同的轮次循环和事件。没有会话日志、扩展、审批、嵌套调用、动态工具集、插话和后续消息队列 | 22,721，带固定工具 35,467 |
| 默认 `Agent` `@yophon/tau-kernel` | 让 tau 管会话：对话窗口、编码助手、要装扩展的应用 | 会话日志和分支、扩展、工具调度、消息队列、中断恢复 | 74,387 |
| 高级入口 `@yophon/tau-kernel/compose`、`/standard` | 要替换循环驱动、会话日志或工具执行器 | 自选部件，没选的不进打包产物。组合要自己测试 | 46,677 起 |

体积数字取自[内核导读](zh/internals/kernel.md#如何选择接入方式)，量法见那里。

**以前没有轻量循环。** 只做一次问答的宿主以前也要构造 `Agent`。现在可以这样写：

```ts
import { runLoop } from "@yophon/tau-kernel/loop";

let text = "";
for await (const event of runLoop({ model: "my-model", transport, systemPrompt: system, input: prompt, maxTurns: 1 })) {
	if (event.type === "text_delta") text += event.delta;
}
```

- 每次调用都由宿主传入 `history`、`model`、`transport`。省略 `input` 表示续接一段还没回答的历史 [P114]。
- 历史里有缺结果的工具调用时 `runLoop` 拒绝运行，也不自动补。先用 `inspectHistory(history)` 找出来，核对外部状态后补上结果 [P114]。
- 每条消息在发布事件和启动工具之前交给 `append(message, { final })`。`final` 为真表示这条消息存好之后不会再请求模型，和消息写进同一个事务 [P114]。
- 带工具时从 `@yophon/tau-kernel/loop/tools` 引入 `fixedTools(tools, { timeoutMs?, sleep? })`。不传工具时，模型发来的调用得到配对的错误结果 [P114]。
- 轻量循环没有扩展，所以没有重试、压缩和审批。要这些就用默认 `Agent`，或在外面自己包。

**高级入口。** `new AgentCore(options, { loop })` 只要求给循环驱动，会话日志默认是标准实现，工具默认禁用。要跑工具，从 `/standard` 取 `batchToolExecution`。标准循环是 `/standard` 的 `createTurnLoop` [P100]、[P110]。自己写的工具执行器返回 `runsTools: true` 时，要带上 compose 入口的 `createNestedCalls` [P110]。循环驱动可以在 `LoopFactory.capabilities` 里声明它支持的事件、工具和输入，装配计划据此检查扩展的需求。没声明的项一律放行 [P108]、[P113]。

## 8. gopan 对照清单

gopan 把 tau 编译后放在 `web/src/vendor/tau/`，停在提交 `e6bcfd1`（P63）。下面的清单从 gopan 的实际 import 反推，只读了 gopan，没有改它，也没有跑它的 vendor 和构建脚本。

### 8.1 结论

- gopan 自己的代码从 tau 导入 39 个符号，分布在 13 个文件里。其中 **3 个文件要改 import**：`assistant/agent.ts`、`assistant/files.ts`、`composables/chatActions.ts`。其余 10 个不用动（其中 `assistant.test.ts` 只导入 `AgentMessage` 类型，没有纳入 8.7 的检查）。
- **要改调用方式的只有 `new Agent` 的选项和扩展列表**，两处：`agent.ts` 的 `createAssistant`，`chatActions.ts` 的 `askModel`。
- gopan 自己实现的三个接口都没变：`Platform`（两个 QuickJS 入口）、`FileSystem`（`GopanFs`）、`SessionStore`（`GopanSessionStore`）。
- `vendor-tau.mjs` 的包清单要换，四处配置要一起改，见 8.4。
- 三样行为不装扩展就悄悄消失：审批、自动压缩、重试，见 8.5。

### 8.2 gopan 直接导入的符号

「文件」一列省掉了 `web/src/` 前缀。

| 符号 | gopan 里哪个文件在用 | 现在的包和入口 | 名字或签名变没变 | 调用方式要不要改 |
| --- | --- | --- | --- | --- |
| `Agent` | `assistant/agent.ts`、`composables/chatActions.ts` | `@yophon/tau-kernel` | 名字没变，构造选项变了。`prompt(input, signal)`、`messages`、`abort(reason)` 没变 | **要改**，见 8.3 |
| `ExtensionRegistry` | `assistant/agent.ts` | `@yophon/tau-kernel` | `load(extensions)` 没变 | **要改**：列表里加压缩、审批、重试三个扩展，注意顺序 |
| `SessionRecorder` | `assistant/agent.ts` | `@yophon/tau-kernel` | `open(store)` 没变 | 不用改 |
| `restoreSession` | `assistant/agent.ts`、`controller.ts`、`runtime.ts` | `@yophon/tau-kernel` | 没变 | 不用改 |
| `defaultPlatform` | `assistant/agent.ts`、`controller.ts`、`composables/chatActions.ts` | `@yophon/tau-kernel` | 没变 | 不用改 |
| `Platform` | `assistant/agent.ts`、`runtime.ts`、`qjs-entry.ts`、`quickjs-entry.ts`、`composables/chatActions.ts` | `@yophon/tau-kernel` | 四个成员没变：`fetch`、`createUtf8Decoder`、`randomBytes`、可选的 `sleep` | 不用改 |
| `PlatformFetch` | `assistant/agent.ts`、`gopan-fs.ts`、`qjs-entry.ts`、`quickjs-entry.ts`、`composables/chatActions.ts`、`desktop/aifetch.ts` | `@yophon/tau-kernel` | 没变 | 不用改 |
| `PlatformRequestInit` | `assistant/agent.ts`、`composables/chatActions.ts` | `@yophon/tau-kernel` | 没变 | 不用改 |
| `PlatformResponse` | `assistant/qjs-entry.ts`、`quickjs-entry.ts`、`desktop/aifetch.ts` | `@yophon/tau-kernel` | 没变 | 不用改 |
| `PlatformBodyReader` | `assistant/qjs-entry.ts`、`quickjs-entry.ts` | `@yophon/tau-kernel` | 没变 | 不用改 |
| `createIncrementalUtf8Decoder` | `assistant/qjs-entry.ts`、`quickjs-entry.ts` | `@yophon/tau-kernel` | 没变 | 不用改 |
| `ChatTransport` | `assistant/agent.ts` | `@yophon/tau-kernel` | 多了可选的 `provider`、`api` 标签。`supportsHeaders`、`supportsProviderEvents` 挪到 providers 的 `ProviderTransport` 上 | **要改**：`transportFor` 不能再返回 `undefined`，OpenAI 兼容的分支要自己造 transport |
| `ToolPolicy` | `assistant/agent.ts` | `@yophon/tau-permissions` | `assess(call)` 以前还有第二个参数 `mode`，gopan 没用。`deniesTool(name)` 没变 | **要改**：换包，并且不再传给 `Agent`，传给 `createToolPermissions({ policy })` |
| `ApprovalRequest` | `assistant/agent.ts` | `@yophon/tau-permissions` | 字段没变 | 换 import 路径。回调从 `onApproval` 挪到 `createToolPermissions({ ask })` |
| `AgentEvent` | `assistant/controller.ts`、`runtime.ts` | `@yophon/tau-kernel` | 少了七种事件（第 5 节）。gopan 读的五种都在：`text_delta`、`assistant_message`、`tool_start`、`tool_result`、`user_message` | 不用改 |
| `AgentMessage` | `assistant/transcript.ts`、`assistant.test.ts` | `@yophon/tau-kernel` | 没变 | 不用改 |
| `ImageContent`、`TextContent` | `assistant/transcript.ts` | `@yophon/tau-kernel` | 没变 | 不用改 |
| `createCodingTools` | `assistant/files.ts` | `@yophon/tau-tools` | 第二个参数的 `mode` 改成了 `readOnly`，gopan 传的 `{ supportsImages }` 没变 | 换 import 路径 |
| `cleanReadPath` | `assistant/files.ts` | `@yophon/tau-tools` | 没变 | 换 import 路径 |
| `NON_VISION_IMAGE_NOTE` | `assistant/files.ts` | `@yophon/tau-tools` | 没变 | 换 import 路径 |
| `errorResult`、`requireString` | `assistant/files.ts` | `@yophon/tau-kernel` | 没变 | 不用改 |
| `Tool`、`ToolResult` | `assistant/files.ts` | `@yophon/tau-kernel` | `execute(args, signal, onUpdate, ctx)` 没变。`Tool.risk` 改由 permissions 包声明 | 不用改 |
| `FileSystem`、`FileInfo` | `assistant/gopan-fs.ts` | `@yophon/tau-kernel` | 没变 | 不用改 |
| `decodeBase64` | `assistant/gopan-fs.ts` | `@yophon/tau-kernel` | 没变 | 不用改 |
| `ThinkingLevel` | `assistant/models.ts` | `@yophon/tau-kernel` | 七个取值没变 | 不用改 |
| `InMemorySessionStore` | `assistant/session.ts` | `@yophon/tau-kernel` | 构造参数 `(metadata, randomBytes)` 没变 | 不用改 |
| `SessionStore`、`SessionEntry`、`SessionMetadata` | `assistant/session.ts` | `@yophon/tau-kernel` | `SessionStore` 的八个方法没变 | 不用改 |
| `createHttpMcpExtension` | `assistant/agent.ts` | `@yophon/tau-ext-mcp-http` | 选项和返回值没变，`riskFromAnnotations` 还在 | 不用改。这个包现在运行时依赖 host-ext |
| `createMemoryExtension`、`MemoryStore` | `assistant/agent.ts` | `@yophon/tau-ext-memory` | 没变 | 不用改 |
| `createAnthropicTransport` | `assistant/agent.ts`、`composables/chatActions.ts` | `@yophon/tau-providers` | `(config, platform)` 和配置字段没变，返回类型是 `ProviderTransport`，可以当 `ChatTransport` 用 | 换 import 路径 |
| `createGoogleTransport` | 同上 | `@yophon/tau-providers` | 同上，`input` 还在 | 换 import 路径 |
| `createOpenAIResponsesTransport` | 同上 | `@yophon/tau-providers` | 同上，`input` 还在 | 换 import 路径 |

gopan 现在没有导入、同步后要新导入的四个：`createOpenAICompatTransport`（`@yophon/tau-providers`）、`createToolPermissions`（`@yophon/tau-permissions`）、`createCompaction`（`@yophon/tau-ext-compaction`）、`createRetry`（`@yophon/tau-ext-retry`）。

**vendor 目录里各包之间的导入。** 下面这些符号 gopan 自己的代码没有导入，是 vendored 的扩展包从内核导入的。重新 vendor 之后它们自动跟着走，gopan 不用改。列在这里是为了以后要用时查得到。已经出现在上表里的（`Platform`、`Tool`、`AgentMessage`、`ChatTransport`、`ThinkingLevel`、`FileSystem`、`ImageContent`、`TextContent`、`decodeBase64`）不重复。

| 符号 | 现在在哪 |
| --- | --- |
| `AbortHandle`、`SseParser`、`TauError`、`HttpError`、`describeError`、`emptyUsage`、`encodeBase64`、`utf8ByteLength`、`estimateContextTokens`、`Extension`、`ExtensionAPI`、`ExtensionContext`、`JsonSchema`、`ToolExposure`、`TauAbortSignal` | `@yophon/tau-kernel`，没变 |
| `TransportRequest` | `@yophon/tau-kernel`。`headers`、`onPayload`、`onResponse`、`onStreamEvent` 四个字段挪到 providers 的 `ProviderRequest` 上 [P77] |
| `resolveTranscript`、`applyHeaderChanges`、`responseHeaders`、`withStallTimeout`、`sanitizeSurrogates`、`shortHash`、`transformMessages`、`parseToolCallArguments`、`COMPACTION_SUMMARY_PREFIX/SUFFIX`、`BRANCH_SUMMARY_PREFIX/SUFFIX` | `@yophon/tau-providers` |
| `UiCapability`、`UiForm`、`UiFormValue`、`askFormStepByStep`、`AutocompleteItem`、`AutocompleteProvider` | `@yophon/tau-host-ext` |
| `RiskLevel` | `@yophon/tau-permissions` |
| `limitToolText` | `@yophon/tau-ext-mcp-http` 自己导出 |

### 8.3 `new Agent` 的选项去哪了

`agent.ts` 的 `createAssistant` 现在传的每一项：

| gopan 现在传的 | 同步后 |
| --- | --- |
| `config.baseUrl`、`config.apiKey` | 进 transport 的配置 |
| `config.model` | `model.id`，transport 的配置里也要 |
| `config.provider` | 进 transport 的配置（gopan 已经在 `common` 里传了），或写 `model.provider` |
| `config.contextWindow`、`config.maxOutputTokens` | `model.contextWindow`、`model.maxOutputTokens` |
| `config.input` | 进 OpenAI 兼容 transport 的配置。Gemini 和 Responses 的那份 gopan 已经在传 |
| `transport`，OpenAI 兼容时为 `undefined` | 必传。OpenAI 兼容时用 `createOpenAICompatTransport(config, platform)` |
| `permissionMode: 'supervised'` | 删除。gopan 的 `policy` 自己判断问不问，不依赖档位 |
| `policy` | `createToolPermissions({ policy, ask })` 的 `policy` |
| `onApproval` | 同一个扩展的 `ask`，签名相同：收 `ApprovalRequest`，返回 `Promise<boolean>` |
| `thinkingLevel`、`platform`、`systemPrompt`、`tools`、`extensions`、`session`、`initialMessages` | 没变 |

`chatActions.ts` 的 `askModel` 同理，另外它传的 `maxTurnsPerPrompt: 1` 没变。

### 8.4 `vendor-tau.mjs` 和四处配置

现在 `TAU_PACKAGES` 打六个包：`kernel`、`ext-mcp-http`、`ext-provider-anthropic`、`ext-provider-google`、`ext-provider-openai-responses`、`ext-memory`。

| 包 | 同步后 | 原因 |
| --- | --- | --- |
| `kernel`、`ext-mcp-http`、`ext-memory` | 保留 | |
| `ext-provider-anthropic`、`ext-provider-google`、`ext-provider-openai-responses` | **去掉** | tau 里这三个目录已经没有了，脚本对它们跑 `tsc` 会失败 |
| `providers` | **加** | 四种协议都在这里 |
| `tools` | **加** | `createCodingTools` 等三个符号；也是 permissions、ext-compaction 的运行时依赖 |
| `host-ext` | **加** | ext-mcp-http 的运行时依赖。gopan 不直接导入它，容易漏 |
| `permissions` | 要保留审批就加 | `ToolPolicy`、`ApprovalRequest`、`createToolPermissions` |
| `ext-compaction` | 要保留自动压缩就加 | `createCompaction` |
| `ext-retry` | 要保留重试就加 | `createRetry` |
| `sessions` | 可选 | 只有 ext-compaction 的 `.d.ts` 引它的类型。不打时类型会不会退化成 `any` 未核实 |

包清单在四个地方各写了一遍，要一起改：

- `web/scripts/vendor-tau.mjs` 的 `TAU_PACKAGES`。
- `web/scripts/build-assistant-runtime.mjs` 的 `TAU_PACKAGES`。安卓和服务器上的两份 QuickJS 运行时靠它的别名打包。
- `web/vite.config.ts` 的 `resolve.alias`。
- `web/tsconfig.json` 的 `paths`。

**子路径。** ext-mcp-http 和 ext-memory 的源码里有 `@yophon/tau-host-ext/commands`、`@yophon/tau-host-ext/ui` 两个只导入类型的语句，编译出的 JS 里没有它们。编译出的 `.d.ts` 里留不留未核实。留了的话，`tsconfig.json` 的 `paths` 现在只按包名精确匹配，要给这两个子路径各加一条。如果 gopan 要用轻量循环，`@yophon/tau-kernel/loop` 在 `vite.config.ts`、`tsconfig.json` 和 `build-assistant-runtime.mjs` 里也要单独配，不要指望包名的别名顺带解析它。这一段是按源码和配置文件的写法推断的，没有在 gopan 里实跑。

等 tau 这边提交之后再重新 vendor。现在 tau 的 `packages/` 下有未提交的改动，脚本会在 `SOURCE.md` 里记一行「生成时 packages/ 下有没提交的改动」。

### 8.5 不装扩展就悄悄消失的行为

这三样在 P63 的内核里是自带的。同步后类型检查全过也不代表它们还在。

| 行为 | gopan 现在靠什么 | 同步后不装扩展会怎样 | 装回来 |
| --- | --- | --- | --- |
| 确认卡和「拒绝」规则 | `policy`、`onApproval` 两个选项 | **所有工具调用直接执行**，包括移动、删除、写文件。确认卡不会弹，「MCP 访问 → 助手」里设成拒绝的也照样执行 | `createToolPermissions({ policy, ask })`，放在 MCP 和记忆扩展之后 |
| 自动压缩和溢出恢复 | `config.contextWindow`，gopan 的注释写着「上下文长度打开自动压缩」 | 对话一直变长，到上下文溢出时这一轮以错误结束 | `createCompaction().extension`，放在最前。默认设置和 P63 相同：预留 16,384 token，保留最近 20,000 token |
| 请求失败后的重试 | 内核默认的 3 次重试 | 模型服务抖一下，这一轮就失败 | `createRetry().extension`，放在最后。它靠 `Platform.sleep` 等待。gopan 的两个 QuickJS 入口都实现了 `sleep`，浏览器里 `defaultPlatform()` 在有 `setTimeout` 时提供它 |

`askModel` 也在吃默认重试。它不带工具、不记对话，审批和压缩对它没有意义，重试要不要留由 gopan 决定。

还有几处行为有变化，不会消失，但值得知道。

- **整个工具被拒绝时的表现。** `deniesTool` 返回真的工具以前从可用工具里消失，模型调它得到 `Unknown tool`。现在它只从发给模型的声明里去掉，被调到时得到 `Denied by policy: …`。`transcript.ts` 里按 `Denied by policy` 判断「已拒绝」的正则照样匹配 [P75]。
- **中断后多出的工具结果。** 服务器上每轮起一个 `qjs` 进程，进程在工具跑完、结果落盘之前被杀时，下一轮开头内核会给缺结果的调用补一条 `Execution status unknown after interruption…` 的错误结果。`buildTranscript` 会把它画成出错的工具调用 [P85]。
- **停止生成器等于取消。** `controller.ts` 和 `runtime.ts` 都把 `prompt()` 读到结束，用 `agent.abort()` 停，不受影响。以后要提前 `break` 的话，记得那是一次取消 [P114]。
- **事件里的消息只读。** gopan 只读 `agent.messages`，`files.ts` 包装工具结果时返回的是新对象，不受影响 [P114]。
- **MCP 连接可以主动释放。** ext-mcp-http 现在用 `api.onDispose` 登记清理。gopan 换模型时会重建注册表和 Agent，旧注册表调一次 `await registry.dispose()` 可以关掉旧连接。以前没有这个入口，不调也和以前一样 [P99]。
- **记忆扩展的 `/remember`、`/memory` 命令**在没有 host-ext 扩展点的宿主里不注册，三个记忆工具照常 [P78]。

### 8.6 单次问答适不适合改用轻量循环

`askModel` 是 gopan 唯一的单次问答：问一次模型，拿回文字，不给工具、不连 MCP、不记对话，每次新建一个 `Agent`，用完就丢。下面是判断依据，决定留给 gopan。

支持改的理由：

- 它用不到默认 `Agent` 多出来的东西：会话日志、扩展注册表、工具调度、消息队列。
- 事件相同。它现在读 `assistant_message` 取文字和 `stopReason`，`runLoop` 发的是同一种事件，取消信号直接传 `signal`，`maxTurnsPerPrompt: 1` 对应 `maxTurns: 1`。
- 模型硬要调工具时，按代码两边走的是同一段循环：调用得到配对的错误结果，接着要进第二轮，撞上轮次上限，抛 `TauError("max_turns")`。`askModel` 现有的 `try/catch` 处理的就是这种情况。这一条是读代码得出的，没有实跑。
- 体积。轻量循环压缩后 22,721 字节，默认 `Agent` 74,387 字节。

不改也说得通的理由：

- **重试装不上。** 轻量循环没有扩展。要保留重试，得在 `runLoop` 外面自己包一层，或继续用 `Agent` 加 `createRetry()`。
- **体积的实际收益未核实。** 助手面板本来就要加载完整的 `Agent`，`askModel` 是动态导入。只在用户用了整理、没开助手时能少加载，省多少取决于 gopan 的分包结果。安卓和服务器的 QuickJS 运行时不含 `askModel`，体积不受影响。
- 要多配一个子路径别名，见 8.4。
- 两种写法都要显式造 transport，这一步省不掉。

### 8.7 实测记录

为了确认上面的表，把 gopan 的 23 个文件（`web/src/assistant/` 下不含测试的 21 个，加 `composables/chatActions.ts`、`desktop/aifetch.ts`）对着 tau 工作区的源码做了一次只读的类型检查：TypeScript 5.9.3，普通 `tsc --noEmit`，配置文件放在系统临时目录，包名用 `paths` 指到 tau 的源码，三个旧的 provider 包故意不指。和 tau 有关的报错全部如下。

| 文件 | 报错 |
| --- | --- |
| `assistant/agent.ts` | `@yophon/tau-kernel` 没有导出 `ApprovalRequest`、`ToolPolicy`。找不到三个 `@yophon/tau-ext-provider-*` 模块。`transport` 的类型 `ChatTransport \| undefined` 不能赋给 `ChatTransport`。另有三处因上面两个类型缺失引出的隐式 `any` |
| `assistant/files.ts` | `@yophon/tau-kernel` 没有导出 `cleanReadPath`、`createCodingTools`、`NON_VISION_IMAGE_NOTE`。另有两处由此引出的隐式 `any` |
| `composables/chatActions.ts` | 找不到三个 `@yophon/tau-ext-provider-*` 模块。`config` 不在 `AgentOptions` 里 |

`controller.ts`、`runtime.ts`、`session.ts`、`gopan-fs.ts`、`models.ts`、`transcript.ts`、`qjs-entry.ts`、`quickjs-entry.ts`、`desktop/aifetch.ts` 没有和 tau 有关的报错。

这次检查的边界：

- 用的是普通 `tsc`，不是 gopan 的 `vue-tsc`，`.vue` 文件没有检查，`*.test.ts` 没有纳入。
- 对的是 tau 的源码，不是 vendor 脚本的编译产物。重新 vendor 之后能不能编译、构建、运行，没有验证。
- `agent.ts` 那个 `new Agent({...})` 同时带着 `config`、`permissionMode`、`policy`、`onApproval`，只报了 `transport` 一处。修掉一处之后还会不会报下一处没有试，请按 8.3 的表逐项改。

## 9. tau-freehand

tau-freehand 自 2026-12-15 起停止维护，不再跟进 tau 的接口变化，仓库保留作参考。它要验证的做法（模型自己改写工作上下文）已经是 tau 的可选扩展：`@yophon/tau-ext-compaction` 的 `createEditableContext`，见[内核导读](zh/internals/kernel.md)的「让模型改写整段工作历史」一节。

停止维护当天，它对着 tau 的工作区仍能通过类型检查和自己的 29 项测试（它用符号链接直接引用本机 tau 的源码）。这个结果不再跟踪。

## 10. 已知限制

只列从规格书实施记录里核对到的。

- **React Native 和微信小程序真机未验。** 两者只跑到适配器和打包产物这一层，expo/fetch、Hermes、真实的 `wx.request` 和小程序基础库都没有参与 [P115]。
- **`tool_result` 事件的 `result.content` 和内核手里的结果消息共用一个数组。** 事件消费方改它，会影响 `finishTurn` 和 `turn_end` 处理器看到的 `toolResults`，不影响日志和下一次请求。工具自己的返回对象没有冻结 [P114]。
- **轻量循环不含审批、嵌套调用、动态工具集、插话和后续消息队列。** 也没有会话日志和扩展。外部副作用的幂等键和回执查询归宿主 [P114]。
- **轻量循环的一种 `final` 边界。** 连续三次回复在工具调用中被截断时，标准循环正常结束这次运行，这时最后一条工具结果不是 `final`。宿主重启后会续接并再请求一次模型，不丢消息 [P114]。
- **轻量循环的体积贴着测试上限。** 无工具 22,721 字节，上限 22,750；带固定工具 35,467 字节，上限 35,500 [P114]。
- **多版本热切换没有做。** 新旧两版扩展不能并存，只支持空闲时切换。CLI 的重载和运行互斥，运行中重载返回 `busy`，它对空闲的判定不含后台子 Agent 和后台命令 [P99]。
- **插件沙箱没有做。** 同进程的扩展和循环驱动都是受信任的代码。参数和消息的冻结只防意外修改，不是隔离手段。`registry.close()` 没有强制中断插件的办法，排空超时会列出还在跑的任务并跳过释放 [P98]、[P101]、[P107]。
- **服务不会自动重启。** 提供者被卸载后，已经取出的服务值不会被内核改写或撤销，使用方每次用之前要重新查 [P101]。
- **卸载的三处边界。** 卸载某个事件的定义方之后，这个事件变成未定义，之前因冲突没拿到的后来者不会自动接管。释放之前不等在途的处理器和工具调用。发布之后追加的处理器排在末尾 [P95]。
- **自己拼子 Agent 注册表的宿主要自己加门。** 没用 `childAgentOptions` 的宿主，需要在子注册表末尾加 `inheritedApprovalGate()`，否则祖先延后的询问没人接 [P98]。
- **transport 函数同步抛错时 `prompt()` 照样抛。** 也就是调用 `transport(request)` 这一步本身就抛，而不是在流里失败。它不会变成错误回复 [P78a]。
- **极端并发和吞吐没有做基准验收** [P100]。
- **P113–P115 的改动在核对时还没有在 CI 上跑过** [P115]。

本文自己没有核实的几处，正文里都标了「未核实」或「没有验证」：gopan 重新 vendor 后的编译、构建和运行；gopan 的别名配置对子路径的实际表现；不打 `sessions` 时 vendored 类型的退化；`askModel` 改用轻量循环的体积收益；tau-freehand 对真实模型服务的运行。

[P66]: specs/phase-66-permissions-package.md
[P67]: specs/phase-67-compaction-extension.md
[P68]: specs/phase-68-tools-package.md
[P69]: specs/phase-69-sessions-package.md
[P70]: specs/phase-70-providers-package.md
[P71]: specs/phase-71-extension-host-api.md
[P72]: specs/phase-72-subagent-aside.md
[P73]: specs/phase-73-subagents-side-requests-out.md
[P74]: specs/phase-74-compaction-fully-external.md
[P75]: specs/phase-75-permissions-out-of-kernel.md
[P76]: specs/phase-76-retry-fallback-out.md
[P77]: specs/phase-77-host-layer-out.md
[P78]: specs/phase-78-commands-navigation-out.md
[P78a]: specs/phase-78a-turn-outcomes.md
[P79]: specs/phase-79-kernel-reduction.md
[P80]: specs/phase-80-assembly.md
[P82]: specs/phase-82-session-consistency.md
[P83]: specs/phase-83-run-lifecycle.md
[P84]: specs/phase-84-tool-scheduling.md
[P85]: specs/phase-85-interrupted-sessions.md
[P85a]: specs/phase-85a-reliability.md
[P92]: specs/phase-92-kernel-outcomes.md
[P93]: specs/phase-93-extension-lifetime.md
[P95]: specs/phase-95-extension-scopes.md
[P98]: specs/phase-98-tool-policy.md
[P99]: specs/phase-99-idle-reload.md
[P100]: specs/phase-100-kernel-surface.md
[P101]: specs/phase-101-scoped-services.md
[P107]: specs/phase-107-109-ownership.md
[P108]: specs/phase-107-109-ownership.md
[P109]: specs/phase-107-109-ownership.md
[P110]: specs/phase-110-embedding.md
[P113]: specs/phase-113-contract.md
[P114]: specs/phase-114-loop-entry.md
[P115]: specs/phase-115-host-matrix.md
