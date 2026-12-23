# tau 架构

> 初次阅读建议从[内核导读](kernel.md)开始，跟随一次模型请求了解工具执行、消息队列和会话投影。本文按包和源码文件组织，更新至 2026-12-16 的 P121。
> 本文档描述**当前已实现**的架构。未实现的部分见 [roadmap.md](../../roadmap.md)，决策理由见 [decisions.md](../../decisions.md)，每个阶段具体改了什么见 `specs/` 里对应规格书的实施记录。

内核包有两种主要用法和一个高级入口。根入口 `@yophon/tau-kernel` 是默认 `Agent`，自带会话日志、扩展和工具执行。`@yophon/tau-kernel/loop`（加 `/loop/tools`）是轻量循环：宿主自己持有消息历史，产物里没有 AgentCore、会话日志和扩展注册表。`@yophon/tau-kernel/compose` 和 `/standard` 是高级入口，宿主自选循环驱动、会话日志和工具执行器。SQLite 宿主（`test-fixtures/loop-host`）只是 Node 测试夹具，内核不带任何存储依赖。

## 一句话

tau 是可嵌入不同 JavaScript 运行环境的编程 Agent 内核。宿主通过 `Platform` 提供网络等基础能力，按需提供文件系统、Shell 和界面。模型通过 `ChatTransport` 接入，`@yophon/tau-providers` 实现了 OpenAI 兼容 Chat Completions、OpenAI Responses、Anthropic Messages 和 Gemini 四种协议（D21、D70）。

## 分层

```
┌─ 产品层（可碰运行时）──────────────────────────────────────┐
│  @yophon/tau-cli       TUI（全屏 / inline）· REPL · -p · json · rpc · acp │
│  @yophon/tau-web       网页客户端（手机）  examples/  browser · extensions │
├─ 宿主层（能力实现，可碰运行时）────────────────────────────┤
│  host-node     文件系统 · shell（bash / PowerShell）· 后台命令 · 图片 │
│  host-browser  OPFS / 内存文件系统 · 浏览器会话库（用 sessions 包）  │
│  host-weapp    wx.request → Platform      host-rn  expo/fetch → Platform │
├─ 扩展层（纯函数扩展，静态或动态注册）──────────────────────┤
│  ext-subagents · ext-resources · ext-mcp-http（纯 ES）· ext-mcp（stdio）│
│  ext-tool-search · ext-codemode · ext-web · ext-memory · ext-lsp       │
│  ext-loop-detection · ext-checkpoint（纯 ES 的运行保护）               │
│  ext-output（按 JSON Schema 交答案，纯 ES；P123）                      │
│  permissions（档位、缺省策略、权限规则、审批步骤扩展，纯 ES；P66/P75）  │
│  ext-compaction（压缩器：压缩与分支摘要，纯 ES；P67 出内核）           │
│  ext-retry（自动重试与备用模型，纯 ES；P76 出内核）                    │
│  tools（编码工具：read/write/edit/apply_patch/grep/find/ls/bash/…，纯 ES；P68 出内核）│
│  sessions（会话仓库：JSONL 会话文件与内存仓库，纯 ES；P69 出内核）     │
│  providers（四种协议、协议工具箱、错误分类、provider 事件桥、计价，纯 ES；P70/P76/P77a）│
│  assembly（上面几样的标准组合与接线顺序，纯 ES；P80，CLI 用它装配）  │
├─ 内核层（禁止碰运行时，门禁强制）──────────────────────────┤
│  @yophon/tau-kernel  agent 循环 · ChatTransport 缝（不认协议，P70）· │
│                      会话日志 · 工具接口与执行管线 · 钩子 · 扩展系统 · 能力接口 │
└────────────────────────────────────────────────────────────┘
```

## 关键不变量（违反即架构回退）

1. **内核纯度是机械门禁**：`npm run check:purity` = esbuild `platform: "neutral"` 打包加逐行扫描禁用全局（`process`/`Buffer`/裸 `fetch`/timer/`TextDecoder`/`TextEncoder`/`AbortController`/`crypto`/动态 import/`node:` import）。只有 `platform.ts` 豁免 WinterTC 全局。纯 Platform 的扩展包（ext-mcp-http、ext-tool-search、ext-loop-detection、ext-checkpoint、ext-output、ext-web、ext-memory、ext-subagents、ext-resources、ext-codemode 与 ext-lsp 的纯 ES 入口）、协议实现包 `@yophon/tau-providers`、工具包 `@yophon/tau-tools`、权限包 `@yophon/tau-permissions`、压缩包 `@yophon/tau-ext-compaction`、重试包 `@yophon/tau-ext-retry`、会话包 `@yophon/tau-sessions`、`@yophon/tau-host-ext`、装配包 `@yophon/tau-assembly`（P80）与协议包 `@yophon/tau-protocol` 过同一门禁；`host-browser` 的 `memory-fs.ts` 单独过逐行扫描（P125）。
2. **内核零 npm 依赖**。JSON Schema 等一律用结构化类型，不引 typebox。
3. **可擦除 TypeScript**（`erasableSyntaxOnly`）：无 enum/namespace/参数属性，Node 原生 type-stripping 直接跑源码，开发期零构建。
4. **能力可选**：内核任何路径不得假设某能力存在；宿主不提供就少注册工具。内核不认识任何具体工具（P68 起没有工具名、补丁格式），工具由宿主或扩展给。
5. **借鉴注明来源**：新模块动手前先看 pi 与同类项目有没有好做法，好的拿来，按 tau 的取舍改写，在文件头注明来源；不要求和 pi 的接口形状一致（D65，取代 D7/D23）。代码地图里各处「照抄 pi」是来历说明。
6. **内核没有权限概念**（D20 → D66 → D75）：工具预检只有通用钩子，`before_tool_execution` 拦下的理由原样成为 isError 工具结果，不中断循环；不装处理器就全部放行。"要问的不静默放行"由权限包守：`createToolPermissions` 判 ask 时走宿主的 `ask` ?? `ctx.ui.confirm`，都没有就拒绝，绝不降级为 allow（CLI 缺省 supervised，每个 Agent、每个子 Agent 都装）。
7. **结构门禁**（D54）：`npm run check:structure` 守住文件行数（缺省 1000 行，超过的文件各有上限）与依赖方向（CLI 根目录与 `modes/` 不得静态引入 TUI 控制器；TUI 与 ACP 适配层只经协议，见 D59、D62）。到了上限就拆，或者在脚本里写明原因调高。

## 内核（packages/kernel/src/）

### 代码地图

| 文件 | 职责 |
|---|---|
| **缝隙与基础** | |
| `platform.ts` | **注入缝隙**。`Platform = { fetch, createUtf8Decoder, randomBytes, sleep? }`，全是结构化最小子集类型（`PlatformResponse`、`TauAbortSignal` 等，不依赖 DOM lib）；`headers?` 可选（供 MCP 读响应头）。缺 `sleep` 时重试与停滞超时静默禁用。`defaultPlatform()` 取 WinterTC 全局，并把内核的结构化 signal 桥接成真 `AbortSignal`（原生 fetch 拒收结构子集，自定义适配器要对自家传输做同样桥接）。**整个内核只有这个文件允许引用 WinterTC 全局** |
| `abort.ts` | `AbortHandle`：纯 ES 的中止手柄（内核不假设 AbortController 存在），`follow()` 单向接宿主信号。`abandonRun`（P122）：读事件的一方提前离开时先取消、再把驱动拉到结束，驱动取消后仍不停地出增量就关闭它 |
| `errors.ts` | `TauError`（带 code）、`HttpError`、`FileError`、`ShellError`、`SessionError` |
| `uuid.ts` · `utf8.ts` · `base64.ts` · `sse.ts` | uuidv7（随机数经 `Platform.randomBytes`）；纯 ES 增量 UTF-8 解码器（给没有 TextDecoder 的 weapp iOS、Hermes、裸 QuickJS）与编码 `encodeUtf8`；Base64 编解码；增量 SSE 解析（任意分块边界、CRLF、多行 data、`onId`/`onRetry`） |
| **消息与协议** | |
| `messages.ts` | 消息模型**照抄 pi（D13）**：内容块数组（Text/Thinking/ToolCall/Image，保留交错序；回放用的 `thinkingSignature`、`textSignature`、`ToolCall.thoughtSignature`）、Usage/StopReason、消息级 timestamp；联合为 system/user/assistant/toolResult/custom，加上投影出的 branchSummary/compactionSummary。`messageText`/`toolCallsOf`/`userContentText`。`usage.cost` 照写 transport 给的（P77a：计价在 providers 的 `withPricing`，tau 不带定价数据） |
| `transport.ts` | **模型通道（D21、D70）**：`ChatTransport = (TransportRequest) => AsyncGenerator<ChatStreamEvent>`，事件为 `text_delta`/`reasoning_delta`/`tool_call_delta`/`tool_call`/`response_end`；`ChatTransport` 带 `provider`、`api` 两个标签（工厂填）。`TransportRequest` 带 messages（prompt 与工具声明是转录里的 system 消息，由各协议折成线格式）、signal、maxTokens、`cacheRetention`、模型与思考等级（P77a：请求头、provider 事件回调、能力标志是 providers 的 `ProviderRequest`/`ProviderTransport`）；失败一律规范成 TauError。`ModelInfo`（`AgentOptions.model`：id、可选的标签覆盖、`contextWindow`、`maxOutputTokens`）。内核不含任何协议的实现（P70），也不分类失败（P76：抛出的错误原样交给 `turn_end` 的 `failure`） |
| **Agent** | |
| `agent.ts` | 公开入口 `new Agent(options)`。选用标准驱动 `createTurnLoop`，从 `AgentCore` 继承运行、会话、工具集、导航及扩展上下文方法。宿主可从 compose 入口构造 `new AgentCore(options, { loop })`，默认装配会话日志和无工具执行器。标准工具执行器额外提供嵌套调用记录和调度 |
| `agent-binding.ts` | 独占绑定与空闲交接，按绑定代次检查会话写入端 |
| `message-delivery.ts` | P121。扩展发消息的路由（空闲写入、导航期间暂存、排队等运行提交），以及 `trySendMessage` 的投递结果：每条受理的消息登记一个 `recorded`，在它真正进入日志的地方兑现；写失败只拒绝它自己，不记进 `writeFailure`，所以不会让下一次 `flush()` 抛出。空闲写入也经过 `message_start`、`message_end`（P122）：有处理器时排队逐条走，`prompt()`、`flush()` 等操作先等它们写完 |
| `extension-tasks.ts` | 一次性任务句柄、取消与排空，关闭期限由宿主传入 |
| `message-copy.ts` | 请求与历史隔离。上下文处理器拿可写副本，无处理器时复用经过检查的冻结数据 |
| `agent-core.ts` | 每个 Agent 各自装配会话、运行槽、输入、消息提交、工具执行和驱动，最后绑定扩展宿主动作。模型和传输通道由宿主注入。只依赖驱动契约，精简入口不需要导入默认实现 |
| `agent-parts.ts` | 仅类型。一个 Agent 由三样部件装配：循环驱动、会话日志、工具执行器，各是构造时运行一次的工厂（`AgentParts`，只有 `loop` 必传）。`AgentLog` 是会话日志的契约：必需 `messages`、`record`、`flushWrites` 三个成员，另有 11 个可选成员，缺席时的行为见下节「会话日志是唯一事实」。`SessionFactory` 的参数是标准日志的选项（`session`、`seed`、`platform`、`onBranchLoaded`） |
| `agent-log.ts` | 日志只实现了部分 `AgentLog` 时内核怎么办，不进 barrel。`logWith` 取出入口需要的可选成员，缺了就抛 `TauError("unsupported")` 并写明成员名。`recordConfirmed` 保证 `onRecorded` 对一条已写入的消息恰好运行一次（日志没调时由内核补调）。`noteChange` 记模型与思考级别的切换，日志缺 `appendEntry` 或 `background` 时不记也不报错。`labelEntry`、`usageEntry` 经 `appendEntry` 写标签和用量。`missingToolResults` 找出最后一批缺结果的工具调用并生成「执行状态未知」的错误结果，标准日志也用它。`recoverFromMessages` 在日志没有自己的恢复时按 `messages` 补录 |
| `loop-contract.ts` | 仅类型。驱动实现 `prompt` 和 `resume`，经 `LoopPorts` 使用输入、运行边界、会话、提交、模型、工具和扩展钩子。`LoopSessionPort` 是独立接口，建在任意 `AgentLog` 之上。`LoopCapabilities` 既是循环工厂的声明，也是扩展对循环的需求（装配包的 `PlanEntry.driver`）：只有声明了的成员才算数，未声明即放行。`LoopToolSource` 是轻量循环取工具端口的内部类型，不从任何入口导出 |
| `loop-ports.ts` | 把 Agent 的各部件包成驱动能用的端口（P94 起在 agent-core.ts，P97 拆出）。每个端口是只含 loop-contract.ts 所列操作的独立对象，驱动拿不到 Agent、日志或运行生命周期本身。一次请求的工具以不透明视图交给驱动，钩子端口是绑定到注册表的冻结对象（P108）。 |
| `loop-input.ts` | `LoopInput` 管插话、跟进、延后消息、异步扩展输入及隐藏工具声明。由驱动决定消费时机 |
| `loop-commit.ts` | `LoopCommitter` 供驱动和工具批次执行器共用，统一消息钩子与落盘，合并嵌套调用及用量，按实际写入的结果生成工具事件。工具结果的 `terminate` 在进日志前被剥掉，所以提交器把「这条和本批此前的结果是否都要求结束」随写入一起交给日志（`LoopCommitLog.record` 的第三个参数），标准日志不读它，轻量循环用它算 `final` |
| `loop.ts` | 入口 `@yophon/tau-kernel/loop`（参照 pi `agent-loop.ts` 的 `agentLoop`、`agentLoopContinue`）。`runLoop(options)` 在宿主给的历史的私有副本上跑标准循环，省略 `input` 表示续接；`inspectHistory(history)` 给出最后一条消息、缺结果的工具调用和是否已正常结束（`ended`），`toolResultMessage(call, content)` 造补上的结果。只做装配：直接构造 `TurnLoop`，配 `LoopCommitter` 和 `LoopInput`，不经 `createTurnLoop` 工厂。到 AgentCore、会话日志、扩展注册表和工具批次没有值依赖。历史里有缺结果的调用就拒绝运行，不自动补。`append(message, { final })` 在事件发布和工具启动之前调用，拒绝则运行在此停止。没传 `tools` 时模型发来的调用得到配对的错误结果（`no-tools.ts` 的 `refuseToolCalls`，与 `noToolExecution` 共用） |
| `loop-tools.ts` | 入口 `@yophon/tau-kernel/loop/tools`，只有带工具的宿主导入。`fixedTools(tools, { timeoutMs?, sleep? })` 把一组固定的、直接暴露的工具交给标准的 `ToolBatchRunner`：参数校验、串行或并行执行、结果按调用顺序提交。每次运行一个执行器和一把预检锁。没有审批、嵌套调用和动态工具集。返回值是不透明的 `LoopTools`。设了 `timeoutMs` 却没给 `sleep` 时当场抛 `invalid_options` |
| `run-lifecycle.ts` | P88 从 agent.ts 拆出。`startRun` 造 `AgentRun` 句柄（P83，P85a 的订阅规则见下节「运行与订阅」）。`RunLifecycle` 管操作占用与释放、当前中止句柄、运行收尾和 `agent_settled`，结算期间处理器发起的运行推迟到结算之后。没有抛错的提问恰好以一个 `agent_settled` 结束，输入被接管时也是；抛错的，进过循环就先让扩展收到带 `error` 的 `agent_settled`（P122） |
| `turn-loop.ts` | P88 从 agent.ts 拆出（pi `agent-loop.ts` 的 runLoop）。`TurnLoop` 管输入钩子、`before_agent_start`、声明 prompt 与工具、一次提问内的多个运行（`runLoop`）和每轮步骤（`runTurns`）、`turn_end` 与 `agent_before_settle` 边界、工具批次的发布与结果提交；只因为有排队消息才续接时，先提交排队的消息再请求（P127） |
| `turn-stream.ts` | 从模型通道拉取一条回复（P62 从 agent.ts 拆出，参照 pi `agent-loop.ts` 的 streamAssistantResponse）。增量写进进行中的消息并作为事件发出，`response_end` 带回最终消息，流失败以值返回而不抛出。收到最终回复后不再读流（P78a）。 |
| `session-coordinator.ts` | P88 从 agent.ts 拆出。`SessionCoordinator` 是标准会话日志（`createSessionLog`），实现 `AgentLog` 的全部成员。写入者队列和 `SessionRecorder` 是它的内部件，不属于契约。对外是 `record`、`appendEntry(draft)`（custom、label、session_info、model_change、thinking_level_change、usage 六种条目草稿）、`background`（接管一次没人等的写入，失败留到下次 `flushWrites` 抛出）和 `flushWrites`；另管投影刷新与原地追加、条目索引、会话用量、只读 `sessionManager`、`verifyTranscript` 的检查、中断批次恢复、compaction 与 context_edit 的写入，以及 `moveLeaf`（`Agent.moveLeaf` 的实际工作，在自己的写入器里完成） |
| `agent-internals.ts` | `AgentInternals`：拆出的模块可以读的 Agent 状态。Agent 里只有一个适配器（`exposeInternals`，getter 读当前值），建一次。现在只剩工具集在读的三个成员：`activePath`（日志没有它时为空）、`baseTools`、`extensions`。`ToolStateHost` 是它的 `Pick`，`Agent` 的公开面不因此变宽 |
| `tool-state.ts` | 工具集（`ToolState`）：已注册工具的合并（基础工具，扩展工具按名覆盖）、active 集（声明给模型的那些）、从转录恢复的名字等它注册（pi `_pendingToolNames`）、`setDefaultTools` 的 `+/-`、按请求算 loadout（`prepareLoadout` 改描述、隐藏声明）；`withoutHiddenDeclarations` 把隐藏的声明滤出请求 |
| `tool-batch.ts` | `ToolBatchRunner` 的预检分两步，各自进一次预检锁：运行 `tool_call` 钩子并校验参数；发 `tool_start`（带最终参数 `input`）后运行 `before_tool_execution`、通知执行开始（P122）。按请求时的工具快照分派，结果按源序提交。`ToolScheduling` 可限制同批并发、按资源键互斥、设置协作超时和未读进度上限，类型仍从这里导出。进度收尾失败只报告（P92）；`tool_result` 改写器抛错时报告，已运行的调用换成说明输出被隐去、不要重复调用的错误结果，只留用量和 `terminate`，未运行的保留中止结果，各模式一致 |
| `tool-scheduling.ts` | P88 从 tool-batch.ts 拆出的调度原语，不认识钩子与日志。`validateScheduling` 校验宿主选项，对平台只要 `sleep`（设了超时才用），`ToolSlots` 管名额与资源键，`CallTimeout` 只中止调用自己的信号，无视信号的工具退出前一直占着名额和键。`ProgressRelay` 是有界进度中继（P85a），设了 `maxPendingUpdates` 时每个调用的 `tool_execution_update` 处理器逐条运行、最多一条在途，排队超出上限丢最旧的。处理器失败记下第一个错误，执行收尾时抛出（由 tool-batch 报告，结果不变），结束事件与结果钩子排在最后一条进度之后 |
| `tool-outcome.ts` | P97 从 tool-batch.ts 移出。`ToolOutcome` 是一次工具调用落定后的结果（工具结果加实际执行时长），`ToolBatch` 是一批已提交结果的消息、条目 id 和结束请求。提交器和不带工具的组合读它，不经过批次调度器。 |
| `batch-tools.ts` | 标准工具执行器 `batchToolExecution`（P97）：把 tool-batch.ts 的预检、调度和按源序提交包成 `ToolExecutionFactory`，并带上 `createNestedCalls`。默认 Agent 用它，自选部件的组合经 `@yophon/tau-kernel/standard` 点名。 |
| `nested-calls.ts` | 嵌套工具调用（照抄 pi）：`ctx.executeTool` 背后的运行器，嵌套 id `<parent>/<n>`，走同一条 preflight 管线，记在调用方 `ToolResultMessage.nestedCalls` 并累加用量；`NESTED_CALL_LIMITS`；参数超限被省略时留下字符串 `path`（D29，P67 起不分工具） |
| `pending-queue.ts` | steering 与 follow-up 队列（照抄 pi 的 PendingMessageQueue，`QueueMode`）；P53 结构门禁到线时从 agent.ts 拆出 |
| `navigation.ts` | 仅类型：`LeafMove`、`LeafMoveResult`、`LeafMoveState`（P78）。移动叶子的实际工作在会话日志里（`AgentLog.moveLeaf`，标准实现是 `SessionCoordinator.moveLeaf`）：在操作锁里读当前叶子（先落盘待写），跑宿主的 `plan`，写入移动（可带一条 `branch_summary` 和一个标签，标签缺省标在这条摘要上），刷新消息视图、恢复新分支的工具集。选中哪条去哪、摘要和树事件是 tau-sessions 的 `createTreeNavigation` |
| **会话** | |
| `session.ts` | **会话条目**（pi v3 会话格式的条目形状）：message/custom/custom_message/session_info/compaction/branch_summary/context_edit/label/usage/model_change/thinking_level_change，外加 tau 的 leaf；未知类型作为不透明链节点保留，条目入树即深冻结。`SessionStore`（镜像 pi 的 SessionStorage）与 `InMemorySessionStore`（`Agent` 不传存储时的缺省；条目 id 是 8 位随机十六进制）；`SessionRecorder` 维护 parentId 链，会话名取自最新的 `session_info`、不靠存储的元数据（P122），`restoreSession`/`messagesFromPath` 从活动路径恢复。一个地方有哪些会话、怎么存成文件不在内核：`@yophon/tau-sessions`（P69） |
| `projection.ts` | 日志到模型上下文的纯函数：`buildContextEntries`/`buildSessionProjection`（最新压缩在前、context_edit 按分支取最新）、转录回放（`getCurrentSystemMessage`/`getCurrentTools`/`getToolStateChanges`/`diffSystemPromptSections`）、`sumSessionUsage` |
| `token-estimate.ts` | token 估算（P67 从 compaction.ts 拆出；CJK 加权启发式，P14）：`estimateStringTokens`/`estimateTokens`/`estimateContextTokens`/`calculateContextTokens`。P74 起内核自己不用，和 SSE、UTF-8 一样是给各包用的纯 ES 工具（tools、codemode、providers、ext-compaction、CLI）；上下文占用的计算在 ext-compaction |
| **工具** | |
| `tools.ts` | `Tool = ToolDefinition + execute(args, signal, onUpdate?, ctx?)`、`ToolResult`（content/details/structuredContent/isError/terminate/usage）；pi 的工具面：`ToolExposure` 五档（direct/model-only/codemode/deferred/hidden）、namespace、`outputSchema`、`reachesTools`、`defaultActive`、`prepareLoadout`、`promptSnippet`/`promptGuidelines`、`effects`（`ToolEffects`：改什么、改哪些文件、跑什么命令、风险、独占；内核只读 `exclusive`，P128）、`ToolInfo`；`applyToolModifiers`；`assertToolSchema`、`validateToolArgs`（JSON Schema 子集，宽松放行未知关键字）。具体的编码工具在 `@yophon/tau-tools`（P68） |
| `capabilities.ts` | 能力接口：`FileSystem`（读写、追加、列目录、stat、删除、cwd）、`Shell`（exec，流式回调）、`BackgroundShell`（start/stop/list，可选的前台 `run` 与 `moveToBackground`）、`ImageProcessor`。全部可选 |
| **权限** | |
| **扩展** | |
| `extensions.ts` | 扩展系统（见下节）：`ExtensionRegistry`（暂存与回滚、失效、非内核事件的 `defineEvent`/`channel`/`undefinedEvents`、宿主插口）、`isKernelEvent`。事件、事件表 `ExtensionEventMap` 与 `EventChannel` 在 `extension-events.ts`；`KernelExtensionAPI`/`ExtensionAPI<H>`、上下文、宿主动作 `ExtensionHostActions`、`HostExtensionPoints`/`HostStaging` 在 `extension-types.ts`，由 `extensions.ts` 转出。内核事件的名单和裁决的校验在 `kernel-events.ts`，扩展上下文的拼装和 `hostContext` 的重名检查在 `agent-context.ts`（P122） |
| `extension-dispatch.ts` | 内部件：`ExtensionRegistry` 的基类 `ExtensionDispatch`，内核事件的派发（全部 `run*`、`notify*`）、错误接收器和追踪的上报（P124 从 `extensions.ts` 拆出） |
| `extension-scope.ts` | P93 的内部件（不进 barrel）。`SetupScope` 记下一个 setup 的每项注册怎么撤销，失败时倒序撤销，并给它的 api、总线视图和通道做存活检查；`createEventBus` 是普通 map 上的 pi EventBus；`staleExtensionError` |
| `tracing.ts` | P86 的进程内追踪（span 形状参照 pi telemetry 的 StoredSpan）。`createTracer({ sink, now?, newId? })` 返回 `Tracer`，经 `ExtensionRegistry.setTracer` 挂上。注册表在各分派点报告、包住每次处理器调用，并在 `runPrepareRequest` 最后包住最终通道。没挂时处理器与通道原样调用 |
| `testing.ts` | 入口 `@yophon/tau-kernel/testing`，内核其他入口不引用它。`scriptedTransport(replies, { chunkSize? })` 是按剧本回复的模型通道：第 n 次请求得到第 n 条回复，回复可以是一段文字、若干工具调用、`{ error }` 或根据请求现算的函数（函数自己抛的错经 `script-faults.ts` 标记，从 `prompt()` 原样抛出，P122）；`requests` 记下收到的请求，`remaining` 是没用掉的步数；剧本用完再被请求时调用本身抛 `invalid_state`。`assistantMessage(reply)` 补齐 `AssistantMessage` 的必填字段。宿主和扩展的测试、示例都用它，不需要密钥 |
| `index.ts` | 根入口。`test/barrel.test.ts` 检查每个模块导出都经它再导出，内部件列在 INTERNAL。另外四个入口各自成文件：`compose.ts`、`standard.ts`（`kernel-surface.test.ts` 检查）和 `loop.ts`、`loop-tools.ts`（`loop-entry.test.ts` 检查） |

### Agent 的运行

- **运行槽**：`prompt`/`resume`/`moveLeaf` 互斥（同时来的抛 `busy`），`abort()` 对槽里的任何操作生效。
- **所有 LLM 请求**（对话、压缩、分支摘要）都经 `AgentOptions.transport` 发出（必传，P70）；内核之外的请求（`/btw`、会话标题、`/handoff`、子 Agent）用 `agent.transport` 或 `agent.nextRequest()` 给的通道（P73）；压缩器的摘要请求经内核给的 `Complete`，除非请求带着摘要模型的 `route`（P67）。`setModel(id, { transport, provider, api, contextWindow, maxOutputTokens })` 在两轮之间换供应商与协议（给了新 transport 而没给标签时，标签跟着新 transport），跨协议回放由 transport 的 `transformMessages` 负责（D33）。消息与 `model_change` 条目的 provider/api 标签取 `AgentOptions.model` 的覆盖，否则 transport 自带的，否则 "unknown"（P70）。每次请求前跑 `prepare_request`（P76，pi `prepareRequest`）：处理器按注册顺序依次可以换这一次请求的 transport 和模型（各自看到前一个的选择），不改 `agent.transport`/`agent.model`/`nextRequest()`，不写 `model_change`；运行的通道在运行开始时取定。ext-retry 的备用模型挂在这里。模型与思考等级随每次请求下发，切换记成 `model_change`/`thinking_level_change`。
- **运行与订阅**　`prompt()` 和 `resume()` 按需推进。工具批次中途关闭迭代器时，Agent 发出取消信号并继续读取这批结果，直到全部写入。`startPrompt()` 和 `startResume()` 立即运行，返回的 `AgentRun` 提供 `subscribe()`、`abort()` 和 `done`。退订不影响本次执行。监听器同步抛错或返回被拒绝的 Promise 都只移除它自己，不产生未处理的拒绝。运行不等监听器，`done` 在收尾后（运行抛错时也一样）等已返回的 Promise 全部落定，再以运行错误或第一个监听器错误拒绝，运行错误优先（P85a）。
- **队列**：`steer()`/`followUp()` 照抄 pi 的 PendingMessageQueue（`QueueMode = "one-at-a-time" | "all"`）。
- **续跑**（P81）：由排队消息触发的新运行先取插话，否则取后续消息，第一轮就携带输入。首轮原始请求、扩展显式续跑和同一运行内的工具轮保持各自的顺序。批量交付中断时，只把尚未提交的部分放回原队列头部。
- **工具执行前**依次过 tool_call 钩子（拦、改参数）、中止检查、参数校验、宿主事件 `tool_start`、`before_tool_execution` 钩子（拿到最终参数、工具和 tool_call 事件对象，可拦，第一个拦下的理由原样成为工具结果；P75，权限包挂在这里）；不装处理器全部放行。工具批次分 sequential（显式配置或批次里有工具要求）与 parallel（缺省，preflight 按源序逐个，执行并发，结果按源序入日志）；write/edit 对同一文件互斥。
- **事件全序**（有约束力，照抄 pi runLoop；hooks.test.ts / loop-steps.test.ts / parallel-tools.test.ts 断言）：`input → before_agent_start → agent_start` 在循环前；run 开始先拉一次 steering；每轮 `若无待处理消息再拉 steering → turn_start（P74：ext-compaction 在这里压缩，手动请求优先，否则阈值）→ 提交待处理消息 → context → prepare_request → message_start → message_update* → message_end → 工具批次 → finishTurn → turn_end → 拉 steering`；无工具调用且无 steering 时拉 follow-up，都没有则 `agent_end`；队列非空则续跑一个 run（再发 agent_start），否则 `agent_before_settle`（可再要一个 run），最后 `agent_settled`。**扩展先于宿主收到事件**（可改写内容）。
- **出错的轮次重跑**（P74）：一轮请求失败后，`turn_end` 处理器返回 `continue`，且请求和上一次不同（把失败的回复移出上下文 `appendContextEdit(id, null)`，或追加了消息，P122），循环就把这一轮再跑一次——不计轮数预算、中间没有 `agent_end`；这时 run 已中止则按中止结束。`turn_end` 的 `failure`（P76）是这次尝试抛出的错误原样（transport 用 `response_end` 交回的 error 消息没有它；流没有最终消息时是内核的 `TauError("stream_error")`）。P78a 起三种失败（抛错、`response_end` 交回 error/aborted、没有最终消息）经 `replyOutcome` 走同一条失败分支：`finishTurn` 的结果不改结局、重跑不计轮数、不取队列、`agent_before_settle` 看到的 outcome 一致；aborted 结局即取消（不再请求、不跑 `agent_before_settle`，`agent_settled.aborted` 也看结局，信号没触发也为真）；中止时已取出、未写入的 steering/follow-up 经 `restorePolled` 回到来源队列。ext-compaction 的溢出恢复（跳过失败的那次、压缩、重跑一次）和 ext-retry 的重试、换模型都挂在这里；都没有时失败就结束这次运行（内核不重试，P76）。
- **截断续写**（P53，照 yo-agent）：`continueAfterLength` 大于 0 时，回复（不含工具调用）被输出上限截断后，追加一条不显示的自定义消息（`continue_after_length`）请模型接着写，连续最多这么多次；缺省 0，同 pi 截断即止。
- **摘要模型**（P53）：`createCompaction({ summaryModel })` 给了时（P67 前是 `AgentOptions.summaryModel`），压缩、轮次前半段与分支摘要的请求经 `CompleteRequest.route` 走它，不带 agent 模型的思考等级。

### 会话日志是唯一事实

打开 JSONL 会话会校验条目编号和活动路径。内存存储按节点总数限制回溯步数，缺失父节点或循环会报错。其他分支在读取或切换时验证。打开文件本身不会写入。下一次提问或续跑前，Agent 检查当前分支末尾的原始日志，给缺失的工具结果补记执行状态未知。已经记录但被上下文编辑隐藏的结果不会重复补写。

同一个 `SessionRecorder` 按调用顺序执行追加和分支移动。每次写入都从上一次成功提交的叶节点继续。分支移动已提交、摘要或标签写入失败时，Agent 会报告原错误，并按日志恢复当前分支的消息和工具。这个顺序保证只覆盖一个记录器。

存储接受一条排队输入后，Agent 就标记它已交付。若随后读取日志失败，下一次写入或 `flush()` 会先重试读取。这样既能恢复压缩后的上下文，也能避免重复写入已交付的消息。

Agent 总持有一个 SessionStore（不传时用私有的内存库，只有一条代码路径）。所有写入经单一串行写入器追加条目；`Agent.messages` 是活动路径的投影（冻结数组，写入后能原地追加就原地追加，否则重建）；每次 LLM 请求都从它构造，`verifyTranscript`（缺省开）发出前用 JSON 往返重放日志核对。每轮请求前按需追加声明 prompt（含 before_agent_start 的改写，D27）与工具差分的 system 消息；重试把失败的尝试用 context_edit 移出上下文（失败的尝试留在日志里）。用量按全部条目汇总（`getSessionUsage()`，压缩不会让它变小）。扩展经 `ctx.sessionManager`（只读、同步）读日志。

**会话日志可以整个换掉**（compose 入口的 `AgentParts.session`，契约是 `agent-parts.ts` 的 `AgentLog`）。只想换存储的宿主传 `AgentOptions.session`（一个包着自己 `SessionStore` 的 `SessionRecorder`）就够了，不用实现它。自己实现时，`messages`、`record`、`flushWrites` 三个必需成员足够跑提问、回复、工具结果和取消。其余 11 个成员可选，分七组：后台写入（`background`）、非消息条目（`appendEntry`）、会话视图（`sessionManager`、`entryIdOf`）、用量（`sessionUsage`）、上下文改写（`appendCompaction`、`appendContextEdit`）、会话树（`moveLeaf`、`activePath`）、自检与恢复（`assertTranscriptMatchesLog`、`recoverInterruptedBatch`）。成员缺席时，依赖它的入口抛出或拒绝 `TauError("unsupported")` 并写明缺的成员名，不静默丢写入。不报错的几处：`Agent.entryIdOf()` 和 `api.getSessionName()` 返回 `undefined`；`ctx` 上对应的成员不出现；`verifyTranscript` 缺省为关；中断批次由内核按 `messages` 补录；`setModel`、`setThinkingLevel` 照常生效但不写记录。逐项对照见 [内核导读](kernel.md#替换会话日志)。

- **压缩**（P74 起整个在内核外）：内核不压缩，只记 `compaction` 条目（`appendCompaction` 写入时查 `firstKeptEntryId` 在当前分支上、带 system 检查点，usage 照写——P77a 起 cost 由摘要请求走的通道算好）并照条目投影。什么时候压、怎么压、溢出后怎么办都是 `@yophon/tau-ext-compaction` 的。
- **分支**：`moveLeaf` 在同一棵树里移动叶子，按宿主的计划记 `branch_summary` 和标签（P78：选中哪条去哪、摘要、交回编辑器的文字是 tau-sessions 的 `createTreeNavigation`）；resume 与导航后 active 工具集取自转录。
- **CLI 布局**：`~/.tau/sessions/--<cwd slug>--/<时间戳>_<uuid>.jsonl`（`@yophon/tau-sessions` 的 `JsonlSessionRepo` 与 `sessionDirSlug`），`--continue` 在原文件续写。

### 失败语义（照抄 pi）

流、网络、HTTP 失败不从 `prompt()` 抛出，而是变成 `stopReason: "error"/"aborted"` 的 assistant 消息（带部分内容与 `errorMessage`）进入对话与会话，`turn_end`/`agent_end` 照常发出，宿主按 stopReason 渲染。error/aborted 回复里的工具调用一律不执行（P76，pi `agent-loop.ts`）；这样的回复留在对话和日志里，内核组请求时去掉（`messages.ts` 的 `isSent`，P122），通道看不到。内核不重试（P76）：`@yophon/tau-ext-retry` 在 `turn_end` 里判断、发 `auto_retry_start`、把失败那条移出上下文、经 `Platform.sleep` 可中止地等待、要求重跑；`auto_retry_start/end` 是它定义的扩展事件（原名），宿主经它的 `onEvent` 拿到。循环自发的压缩失败发 `session_compact_failed`，不抛出（D14）。

### 扩展系统（P71 按层拆分，D71）

- **扩展 = 纯 setup 函数** `(api: ExtensionAPI) => void`，是静态值不是模块。内核从不加载代码：Node 宿主用 `loadExtensionsFromDir()` 动态 import 是宿主的便利；禁动态代码的宿主（小程序、RN）静态 import 后传入同样的函数。
- **事件**（起源于 pi；与 pi 逐个对照的旧表见 [archive/2026-12-09/pi-parity.md](../../archive/2026-12-09/pi-parity.md)，不再维护；`on()` 返回取消函数，分发取快照）：`input`（continue/transform/handled）、`before_agent_start`（链式改系统提示、注入 custom 消息）、`context`（改将发送的 messages）、`message_*`、`tool_call`（block、原地改参数、terminate）、`before_tool_execution`（P75：参数最终且合法之后、执行之前，可拦；权限包挂在这里）、`tool_execution_*`、`tool_result`（按字段覆盖）、`agent_*`/`turn_*`（`turn_end` 与 `agent_before_settle` 是可操作边界）、`context_with_system`、`session_*`（start/shutdown/info_changed；压缩的三个 P74 起归 ext-compaction，`before_tree`/`tree` P78 起、`before_fork`/`before_switch` P79 起归 tau-sessions 的导航）、`prepare_request`（P76：只换这一次请求的通道和模型）、`model_select`——这 24 个是内核事件（`ExtensionEventMap`；`command_prompt` P78 起、`thinking_level_select` P79 起归 host-ext；`subagent_start`/`subagent_stop` P72 起归 ext-subagents，`auto_retry_start`/`auto_retry_end` P76 起归 ext-retry，四个 provider 事件 P77a 起归 providers 的 `createProviderEvents`，原名移交、写法不变）。处理器按注册顺序链式执行，block/handled 短路。
- **非内核事件**：宿主经插口（`HostExtensionPoints.events`）、扩展包经 `api.defineEvent(name)` 定义自己的事件（先定义者拥有，重名记 warning），类型用声明合并加进 `ExtensionEventMap`；别的扩展照样 `api.on(name, …)` 订阅，所有者用 `registry.channel(name)`（`handlers`/`guarded`/`notify`）按自己的语义派发。订阅没人定义的名字不报错，列进 `undefinedEvents()`。现有的：host-ext 的 `user_bash`、`ui_prompt_start`/`ui_prompt_end`、`project_trust`、`command_prompt`（P78）、`thinking_level_select`（P79：`UiHost.runThinkingLevelSelectBefore`/`notifyThinkingLevelSelected` 派发），tau-sessions 导航的 `session_before_tree`/`session_tree`（P78）、`session_before_fork`/`session_before_switch`（P79：`TreeNavigation.runSessionBeforeFork`/`runSessionBeforeSwitch` 派发，只拿着注册表时经 `treeNavigationOf(registry)` 找回），ext-resources 的 `resources_discover`。
- **类型化服务**（P101）。[services.ts](../../../packages/kernel/src/services.ts) 按键对象查找本注册表中已发布的值。提供者在 setup 期间登记，卸载时撤销。显式 `requires` 同时限制安装与卸载。装配计划的 `needs` 还要验证服务键由指定扩展实际发布，`driver` 校验循环声明的能力。导航、压缩通道、子任务通道和停止子任务已接入。详见 [内核说明](kernel.md)。
- **注册**：内核的是 `registerTool(tool)`（别的包经声明合并加在 `Tool` 上的字段原样带着，P75）、`defineEvent`（全表见 `extension-types.ts` 的 `KernelExtensionAPI`）；命令是 host-ext 的（P78：`registerCommand`、`getCommands`、`runCommandText`，重名加 `:N`；纯 ES 扩展包只引类型、`registerCommand?.(…)` 可选调用，没有 host-ext 插口的宿主里不登记）。注册表忙时 `add()` 直接返回错误。宿主串行提交，扩展内部用 `api.plugin` 组合。根扩展和必需子项准备完毕后同步发布，失败组不对外可见。`api.onDispose` 登记资源清理，`unload(name)` 单独卸载，`dispose()` 关闭整表并等待清理。旧 API 失效后报 `stale_extension`。
- **加载**：`ExtensionRegistry.load(extensions, { host, strict })`。默认某个扩展装配失败只记进 `loadErrors`，其余照常加载（CLI 加载用户扩展靠它容错）；`strict: true` 时全部试完后只要有失败，就释放已装上的全部扩展并抛 `invalid_extension`，消息列出每个失败的扩展，`cause` 是第一个错误。`api.plugin(child, { optional: true })` 的子项失败不算。
- **宿主插口**：`load` 的 `host` 选项。宿主的 `api(extension, staging)` 返回的成员平铺并进每个扩展的 api（和内核成员重名让该扩展加载失败），登记经 `staging.publish` 延后发布，`staging.onRollback` 登记撤销、冲突经 `staging.warn` 进 warnings，同样随失效抛 `stale_extension`；`attach(registry)` 拿到注册表（派发宿主事件）。带宿主成员的扩展是 `Extension<H>`，不给插口过不了类型检查。CLI 给的是 `@yophon/tau-host-ext` 的 `createUiHost().points`（命令（P78）、快捷键、渲染器、Markdown 变换、挂件、页头页脚、诊断、flag，`ctx.ui` 的输入补全）；gopan、tau-freehand、子代理的守卫注册表不给，扩展只有内核成员。
- **上下文**：`ExtensionContext` 有宿主 facade（`capabilities.fs?`/`shell?`/`platform`）、`cwd`、`model`/`thinkingLevel`、`messages`、`nextRequest`、`appendUsage`、`modelInfo`（P73）、`appendCompaction`、`appendContextEdit`（P74）、`abort`/`isIdle`/`signal`、`sessionManager`、`getSystemPrompt`。**宿主成员**（P77b，D77b）：`AgentOptions.hostContext(ctx)` 返回的成员并进 Agent 构造的每个上下文（事件处理器、命令、工具的），内核原样转交、不知道是什么，和内核成员重名报 `invalid_options`；`setHostContext()` 对下一个上下文生效。CLI 经它给 `ui`（`UiCapability`，host-ext 的 `hostUiContext`）和 `isProjectTrusted`，类型由 host-ext 的声明合并补上（`ctx.ui?.confirm(…)` 写法不变）；不给即 headless，扩展走降级路径。工具执行时 `Tool.execute` 的第四参是 `ExtensionToolContext`，另有 `tools` 与 `executeTool`（嵌套调用）。动作在 `api` 上：`sendMessage`/`sendUserMessage`/`appendEntry`/`setSessionName`，由宿主经 Agent 的 `attachHostActions` 接上。`setSessionName` 和宿主一样走 `Agent.setSessionName`，返回普通 Promise：写入并刷新投影后在写入器外通知 `session_info_changed`（监听器可 await 写入），写入失败则拒绝、不通知，扩展发起的还报告为 `setSessionName` 诊断，不经 `flush()` 兜底（P92）；扩展排队的输入也在写入器外处理。扩展发命令用 host-ext 的 `runCommandText`（P78 起；P77b 的过渡动作 `commandOutput` 已删）。
- **工具集**（照抄 pi agent-session）：可调用集 = 已注册的 codemode/deferred 加 active 的 direct。每次请求：active 集 → 各工具的 `prepareLoadout` → 声明的差异写进 system 消息 → 请求滤掉隐藏的声明（转录仍记着，`/tree` 与 resume 后可复原）。`getDeclaredTools()` 给宿主生成系统提示的工具行。
- **错误隔离**：通知类处理器的异常逐个隔离，装不装错误接收器都不改变运行的走向。诊断都经 `reportError()`，装了 `registry.setErrorSink(sink)` 交给它，没装或它自己失败时进 `registry.unhandledErrors`，只留最近 100 条。按事件分三类：
  - **只报告，运行照常**：`agent_start`、`turn_start`、`message_start`、`message_update`、`agent_end`、`agent_settled`、`tool_execution_start/update/end`、`session_start`、`session_shutdown`、`session_info_changed`、切换之后的 `model_select`，以及宿主和扩展自定义事件的 `notify`、`guarded`。`turn_end` 与 `agent_before_settle` 也只报告，抛错的处理器算没有结果，其余处理器的结果照常生效。
  - **报告，并变成给模型看的错误结果**：`tool_call`、`before_tool_execution` 抛错时该调用不执行；`tool_result` 抛错时工具已经跑过、不重跑，模型看到“输出处理失败已隐去”。
  - **从调用方抛出，不报告**：`input`、`before_agent_start`、`context`、`context_with_system`、`prepare_request`、`message_end` 从 `prompt()` 抛出，Agent 回到空闲；切换之前的 `model_select` 从 `setModel()` 抛出。这些事件要处理器的返回值才能往下走。
- **追踪**（P86，D86）。缺省关，`registry.setTracer(createTracer({ sink }))` 之后，提问、运行、轮次、模型请求、工具调用（含嵌套调用）和每次处理器调用各成一个 span，结束后交给 sink。span 只带低基数属性，错误只留白名单里的内核错误码或错误类名，其余记 `unknown`。sink 与追踪器抛错都被吞掉，父 span 结束时收尾还开着的子孙，`agent_settled`、`session_shutdown` 和 `close()` 收尾整个提问。一个追踪器对应一个注册表和一个 Agent，不链接子 Agent，循环外的请求由宿主用 `tracer.request()` 自己包。

### 协议与数据流

```
用户输入 → input 钩子 → before_agent_start → [prompt/工具有变化时追加 system 消息] → 追加 user 条目
  ↓ 循环（maxTurnsPerPrompt 缺省不限，跨续跑 run 共用）
  [拉 steering] → turn_start（ext-compaction 在这里压缩） → 提交待处理消息 → [prompt/工具有变化时追加 system 消息]
  verifyTranscript：按日志重建的投影 ≡ messages，否则 invalid_state
  context 钩子（作用于副本）→ 滤掉隐藏的声明
  ChatTransport({ messages, model, thinkingLevel, headers })
       缺省 = POST {baseUrl}/chat/completions (stream: true)；Anthropic = POST {baseUrl}/v1/messages；Responses = POST {baseUrl}/responses；Gemini = models/{model}:streamGenerateContent
  SSE 流 → delta 实时 yield → response_end 组装 AssistantMessage → 追加 assistant 条目
  对每个 toolCall：tool_call 钩子 → 参数校验 → before_tool_execution 钩子 → execute → tool_result 钩子 → 追加 toolResult 条目
  finishTurn → turn_end（草稿入日志，可要求 continue）→ 拉 steering
  无 toolCalls、无排队 → follow-up → agent_end → [队列非空则续跑] → agent_before_settle → agent_settled
```

## 扩展包

- **`@yophon/tau-tools`**（P68 从内核搬出，纯 ES，只依赖内核的公开导出，D68）：编码工具。`coding-tools.ts`：缺省工具 read/grep/find/ls/write/edit/bash（Windows 上另有 powershell，有后台 shell 时另有 task_stop），另有缺省不激活的 apply_patch（`defaultActive: false`，`--tools +apply_patch` 打开；一次锁住补丁涉及的每个文件）。`createCodingTools({ fs?, shell?, background?, images?, powershell? }, { readOnly?, supportsImages? })` 按给的能力建整套（缺能力就少工具，`readOnly: true` 只建读类工具；P66 起不认档位，CLI 换算后传入）；单个工具的工厂 `createReadTool`（`ReadToolOptions`：图片处理器、模型能否看图）、`createWriteTool`、`createEditTool`、`createApplyPatchTool`、`createBashTool`、`createPowerShellTool`、`createTaskStopTool`、`createGrepTool`、`createFindTool`、`createLsTool`（P68 导出）。edit 是 pi 1.x 的 `edits[]`（每段唯一匹配、不重叠、全成或全不写），结果带带行号的 diff；read 读图片、`allow_large` 按上下文余量放宽（P74：余量由宿主经 `contextUsage` 选项给，CLI 给 ext-compaction 的 `usage`；不给按窗口未知的字符预算）；bash 有 `BackgroundShell.run` 时可 Ctrl+B 或超时转后台。write/edit/apply_patch 对同一文件经模块级的写入队列串行（`mutationQueueKey`，单个工厂与整套共用）。`search-tools.ts`：grep/find/ls（参数与输出照 pi，纯 ES 遍历 FileSystem，照 `.gitignore` 过滤，`globToRegExp`/`parseGitignore`）；`edit-diff.ts`：只对改到的行做 LCS 的编辑 diff；`apply-patch.ts`：Codex 的 apply_patch（移植自 codex-rs/apply-patch，Apache-2.0，见 CREDITS.md）——`parsePatch`（宽松解析）、`seekSequence`（精确 → 忽略行尾空白 → 忽略两端 → 标点归一）、`applyChunks`、`applyPatch(fs, patch)` 按顺序应用、失败时已改的留着并在 `PatchApplyError` 里列出、`patchTargets`（补丁涉及的路径，权限包、压缩包、checkpoint 用）。`tool-result-images.ts`（P77a 从内核搬来，D77a）：`normalizeToolResultImages`（照 pi，按宿主的 `ImageProcessor` 转换、缩放工具结果里的图片，处理不了的保留原图）和扩展 `createToolResultImages(images)`——`tool_result` 处理器缩它运行时结果里已有的图片（宿主把它排在别的 `tool_result` 处理器之后；嵌套调用的调用方拿到的就是缩过的），工具结果消息的 `message_end` 再缩后加载的处理器加进来的图片；每张图只处理一次（模块级 `WeakSet`）。`ImageProcessor` 接口仍是内核的能力契约。
- **`@yophon/tau-sessions`**（P69 从内核搬出，纯 ES，只依赖内核的公开导出，D69）：会话仓库。`repo.ts`：`SessionRepo`（列出、新建、打开、删除、分叉，镜像 pi）、`CreateSessionOptions`、`ForkOptions`、`getEntriesToFork`（照抄 pi）、`InMemorySessionRepo`。`jsonl.ts`：pi v3 的 JSONL 文件（头一行 `session` v3，之后每行一个条目）、`SessionHeader`、`JsonlSessionRepo`（只依赖 FileSystem；新会话在第一个条目时才写文件；坏行跳过、缺最后换行在下次追加时补上；列表逐行读、不建树，十个文件一批；`importFile`）、`sessionDirSlug`（按工作目录命名的目录）。`JsonlSessionStore` 包一层内核的 `InMemorySessionStore`：条目先写文件再交给它，条目树、id 生成、深冻结只在内核里有一份；列表用的 `contentLine` 与内核的一样（测试守住列表与打开后的摘要一致）。CLI 与 host-browser 用它。 P78（D78）起还有 `/tree` 的导航：`navigation.ts` 的 `createTreeNavigation()`（`extension` 放进 Agent 的注册表，定义 `session_before_tree`/`session_tree`，名字和形状不变；`navigate(agent, entryId, options)` 是原 `Agent.navigateTo`：收集离开的条目（`collectEntriesForBranchSummary`）、跑 `session_before_tree`、按需调 `summarizer` 写摘要、按 `target`（缺省 `editTarget`：选中用户消息就回到它前面、原文交回编辑器）定叶子，经内核的 `moveLeaf` 写入，之后发 `session_tree`）、`BranchSummarizer`。P79（D79）起同一个导航扩展还定义 `session_before_fork`/`session_before_switch`（原内核事件，名字、形状、规则不变），`TreeNavigation.runSessionBeforeFork`（取消即短路）/`runSessionBeforeSwitch`（第一个取消为准）派发，只拿着注册表的宿主用 `treeNavigationOf(registry)`（按事件总线记下）找回；注册表里没有导航就没人问。
- **`@yophon/tau-permissions`**（纯 ES）。`createToolPermissions` 检查最终参数和策略；缺省策略按工具的 `effects` 定风险，不认工具名（P128）。任何扩展都可要求询问，只有宿主通过 `allowVotesFrom` 指定的 voter 能免除风险询问，显式拒绝和询问规则仍生效。子任务先检查祖先的限制，询问由子级执行一次，缺少审批步骤时拒绝。CLI 把可信 voter 交给 PreToolUse。
- **`@yophon/tau-ext-subagents`**（`agents.ts`、`index.ts`）：`subagent` 工具照抄 pi 示例的单个 `{agent, task}`、并行 `{tasks}`（最多 8 个、同时 4 个）、串联 `{chain}`，加后台运行（结果以 follow-up 回注）。agent 定义是 Markdown（name/description/tools/model/mode/effort/autoCompactWindow/disallowedTools/maxTurns/background）：内置 worker、scout、planner、reviewer，用户级 `~/.pi/agent/agents`、`~/.tau/agents` 与信任项目的 `.pi/agents`、`.tau/agents` 按名覆盖。定义里的 `mode` 经 `AgentSpawnOptions.policy` 交权限包的 `childPolicy` 收紧父策略（P66，只许更严）。P73：子 Agent 由宿主给的 `createAgent` 造（内核不再派生）；`spawn.ts` 是原内核 `spawnAgent` 的推导，原样搬来——`ParentAgentConfig`（父 Agent 加宿主建它时的选项，`parentAgentConfig(agent, options)`）、`ChildAgentRequest`（原 `SpawnAgentOptions`，字段不变）、`childAgentOptions`（继承什么——P77b 起父 Agent 的 `hostContext` 原样交给子 Agent，子 Agent 的扩展拿到父的 `ui` 和信任判断；窗口只收窄、策略取 `forChild()` 或 `request.policy`、审批标记、父扩展的工具钩子）、`createChildAgent`（再按 `request.model` 换模型）、`childAgents()`（宿主先加载扩展、后建 Agent，建好后 `attach(agent, options)`）。CLI 经 `@yophon/tau-assembly`（P80）接：每次加载扩展一个 assembly（里面一个 `childAgents()`），`assembly.createAgent` 建 Agent 时 attach，并新建一把预检锁给它和它的子 Agent 共用。没有 `createAgent` 的宿主没有子代理。P72：子代理的做法在 `run.ts`——`runSubagent(ctx, prompt, options, signal)`（原内核的 `ctx.runSubagent`，选项与结果形状不变；P73 起经 `options.createAgent` 造子 Agent）拼系统提示、发生命周期事件、停止钩子要求继续就接着跑、收集文字消息用量；`subagent_start`/`subagent_stop` 由本包用 `api.defineEvent` 定义（`defineSubagentEvents`、`subagentEvents()`，按注册表的事件总线记下通道，别的扩展用 `subagentLifecycle(api.events)` 取，派发用 `runSubagentStart`/`runSubagentStop`）。每个子 agent 一条记录（`sub-N`、名字、工具集、模型、权限、消息），存 `<会话>/subagents/`；`send_message` 续接已结束的或给运行中的插话；`isolation: "worktree"` 经宿主的 `isolate` 拿到独立工作区；`/tasks`、`/agents`。使用说明见 [subagents.md](../cli/subagents.md)。
- **`@yophon/tau-ext-resources`**：skills 与 prompt templates（加载规则对齐 pi 1.2）：skills 经 `before_agent_start` 注入 `<available_skills>`，模板注册成斜杠命令；`resources_discover` 收别的扩展给的路径。CLI 作为内置扩展加载。
- **`@yophon/tau-ext-mcp-http`**（纯 ES，零依赖，两个 MCP 包共享的核心）：`client.ts` 的 `McpClient`（握手：2025-11-25 与 2026-07-28 新协议并存，`auto` 先 `server/discover` 再回退；请求关联、翻页、进度与取消、服务器请求的处理器、多轮请求、`listen()`）；`http.ts` 的 Streamable HTTP（SSE 用内核 `SseParser`、按事件 id 续流、401/403 交给 `McpAuth`）；`servers.ts` 的 `createMcpServers`（连接、注册工具与提示命令、暴露档位、`tools/list_changed`、等服务器）；`wait-tool.ts`（`wait_for_mcp_servers`，P62 拆出）；`transport.ts`（传输接口）；`resources.ts`（资源工具）、`result.ts`（结果转换与限长；P79 起 `truncateMiddle`/`limitToolText` 从内核搬到这里并导出）、`prompts.ts`、`mentions.ts`（`@` 资源）、`elicitation.ts`、`exposure.ts`、`naming.ts`（`mcp__<server>__<tool>`）、`headers.ts`、`jsonrpc.ts`。`createHttpMcpExtension` 给移动场景：离线静默降级、会话过期时重连。
- **`@yophon/tau-ext-mcp`**（Node）：`createMcpExtension({ servers, onStatus })`，`command` 服务器走 `stdio.ts` 的 `StdioTransport`（Windows `.cmd` 经 cross-spawn，关闭时 stdin → SIGTERM → SIGKILL，Windows `taskkill /T`；自己退出时 `closeReason()` 给出启动错误或退出码加 stderr 末几行，P125），`url` 服务器走 ext-mcp-http；截断结果全文写 0600 临时文件。`oauth/` 移植自 pi-mcp（`discovery.ts` 发现与动态注册、`flow.ts` 的 PKCE 流程、`callback.ts` 本地回调、`provider.ts`/`auth-provider.ts` 刷新、challenge 与 `insufficient_scope` 升级、按授权服务器存凭据）。
- **`@yophon/tau-ext-tool-search`**（纯 ES）：BM25 排序与 `tool_search` 工具（起初照抄 pi），在 codemode/deferred 档且未 active 的工具里检索，命中的经 `setActiveTools` 激活。排序（P65，借鉴 pi 1.5.0 #11331）：搜索文档分三个字段——名字、描述（含参数 schema 的说明与属性名）、服务说明（namespace 的名字、说明与 instructions）；查询词在名字里加 IDF 的 3 倍、在服务说明里加 0.5 倍，描述按 BM25（k1 1.2、b 0.75，只有描述做长度归一）；名字最后一个 `__` 之后的本地名整个在查询里时再加全部查询词的 IDF 之和；排序依次比：查询是否正好是名字（原样，或标识符形式等于名字、名字的 `__` 后缀）、覆盖的查询词数、分数、文档顺序（显式比下标）。分词（P64）：NFC 归一，按字母、附加符号、数字以外的字符切开，ASCII 词去停用词、还原复数，别的文字原样成词；汉字、假名、泰文等不靠空格分词的文字切成相邻两字一组（不用 `Intl.Segmenter`，QuickJS 没有）。codemode 的 `searchTools()` 用同一个排序。
- **`@yophon/tau-ext-codemode`**：`codemode` 工具（脚本没有环境权限，经 `ctx.executeTool` 调工具，每个嵌套调用照样过权限门）。纯 ES 入口过纯度门禁；`./node` 接 pi-codemode 的 worker 线程 QuickJS 沙箱（工作进程池缺省 2，`TAU_CODEMODE_MAX_WORKERS`）；`store()`/`load()` 读写活动分支上的条目。
- **`@yophon/tau-ext-web`**（纯 Platform）：`web_fetch`（HTML 经 `html.ts` 转 markdown，50 KB 分页）与 `web_search`（Brave、Tavily、Exa、SearXNG，自带 key，没有就不注册）。
- **`@yophon/tau-ext-memory`**（纯 ES）：长期记忆（P63 从 CLI 搬来）。`createMemoryExtension({ store, getScope })`：`memory_write` / `memory_edit` / `memory_read` 三个工具（低风险）、`/remember` 与 `/memory`、第一次 `before_agent_start` 时读取并冻结到下个 `session_start` 的提示词段落；记忆文件经宿主给的 `MemoryStore`（异步的 `read` / `write` / `list`）读写，同一文件的读写排队串行，读失败时这次会话没有记忆段。`fileSystemMemoryStore(fs)` 接内核的 `FileSystem`（终端用 NodeFileSystem，浏览器可用 OPFS）。纯函数 `appendFact`、`replaceOnce`、`loadLimitReminder`、`memoryPromptSection`、`resolveMemoryFile` 也导出。语义见 [memory.md](../cli/memory.md)。
- **`@yophon/tau-ext-compaction`**（纯 ES，P67 从内核搬来，P74 起压缩整个由它控制，D74）：`createCompaction(options)`（`options` 可以是函数，每次压缩时带着那个 Agent 的上下文读，P77a：宿主据此给摘要模型的通道包上它的 provider 事件）返回 `Compaction`——`extension`（注册进 Agent 的注册表：定义 `session_before_compact`/`session_compact`/`session_compact_failed` 三个事件；`turn_start` 读占用，先做 `request()` 排的再看策略的阈值，经 `ctx.nextRequest({ context: false })` 的通道发摘要、`ctx.appendCompaction` 写入；`turn_end` 看到出错轮次是上下文溢出就省掉失败的那次、压缩、要求重跑，第二次溢出报 pi 的那句；溢出恢复的结果事件等这一轮结束——下一个 turn_start 或 agent_end——再报，和原来 AgentEvent 的位置一样）、`compact(agent, …)`（原 `agent.compact`，不占住 Agent，用自己的 signal 中止，不空闲时抛 busy）、`request()`（原 `ctx.compact`）、`usage(source)`（原 `getContextUsage`：`usage.ts` 的投影估算、窗口与策略的保留量）、`summarizer(agent)`（给 `navigateTo`）；`onEvent` 收循环里的压缩事件（和原 AgentEvent 逐字段相同）。`options` 可以是函数，每次压缩时读。`createCompactor({ settings, branchSummary, summaryModel })` 是默认的策略（`policy.ts`，`Compactor` 接口也在这里）：pi 的压缩（跟到 1.4）——阈值 `tokens > contextWindow - reserveTokens`、在投影上选切点（保留约 `keepRecentTokens`）、摘要 prompt（pi 原文加标识符保护条款）、迭代更新、拆分轮次、读写过的文件（认 read/write/edit/apply_patch，经工具包的 `patchTargets`）、摘要用模型输出上限；小窗口按窗口缩小两项预算（tau）；分支摘要（预算裁剪、嵌套摘要的文件列表继承）。摘要模型经 `CompleteRequest.route`。原样导出 `prepareCompaction`、`runCompaction`、`generateBranchSummary`、`serializeConversation`、`contextUsage` 等，算法函数第一个参数是 providers 的 `Complete`。P87（D87）起还有 `context-tools.ts` 的 `createContextTools(options)`，默认不注册、装配包也不装。它的 `extension` 注册 `context_inspect`、`context_prune`、`context_compact`、`context_recall` 四个工具，修改只经 `ctx.appendContextEdit` 追加，只作用于当前分支的工具结果，每次调用从日志重新扫描、不留进程内状态。归属看替换内容上指向自身目标的 `tauContextTools` 记录（投影只用 `content`，模型看不到它），不看文本前缀，`CONTEXT_EDIT_MARKER` 只是给人和模型读的前缀。别人编辑过的目标拒绝剪与取回，没管理过的输出只有在 `recallableTools` 里才能取回，任一目标无效就整批拒绝、一条不写。`context_recall` 按 UTF-16 码元分页，不切开代理对，一页只剩一对时整对返回，比上限多 1 个码元。P89（D89）起还有 `createEditableContext(options)`，同样默认不注册，独占上下文，不和 `createCompaction()`、`createContextTools()` 叠用，每个 Agent 一个实例。`editable-context.ts` 是生命周期，`before_agent_start` 在有 `path` 时附上编辑说明，`context` 把日志新消息接到副本、采纳编辑、修补配对、预览超大结果、按预算摘要、写回并以副本代替投影发出，`turn_end` 采纳轮内编辑、加用量行，被拒的待定编辑与溢出各重跑一次（经 `ctx.appendContextEdit` 省掉失败回复），`message_end` 收到正常回复即接受编辑，`agent_settled` 补上最后的消息。`editable-items.ts` 有 `parseItems`（`{ items }` 或裸数组，按已知字段重建，拒绝 system 角色、提示词与工具字段和同一回复内的重复调用 id）、`repairPairs`、`meterLine`、`editableNotes`。`editable-store.ts` 有 `EditableContextStore`、`createFileStore`（副本加 `checkpointPathFor` 的检查点文件）、`createMemoryStore`、`serializeItems`。`editable-budget.ts` 的 `compactWorking` 只摘要工作副本，切点不拆开工具配对，过大的前缀按块折叠进上一份摘要。P91（D91）起最新用户消息之后已完成的较旧工具循环也可摘成第二条摘要，用户消息原文和最新一个循环保留。`editable-history.ts`（P90，D90）的 `CopyJournal` 是版本 2 检查点，按锚点增量记录副本、已接受副本和待定数，切回分支时取最近的有效祖先；`projectionHashes` 给每个锚点算投影哈希（条目 id 加作用其上的 `context_edit`），对不上的记录连同建在其上的一起丢弃，版本 1 检查点照常读入。`editable-results.ts`（P91）的 `createEditableResults` 把超阈值的纯文本工具结果换成头尾预览，注册 `read_tool_result`，每次按当前分支投影解析条目 id 分页读日志原文，不另存；`EditableContextOptions.results`（`EditableResultsOptions | false`）调整或关闭，`budget: false` 时也关闭。
- **`@yophon/tau-ext-retry`**（纯 ES，P76 从内核搬来，D76）：`createRetry(options)`（`options` 可以是函数，带着那个 Agent 的上下文读，P77a：宿主据此给备用模型的通道包上它的 provider 事件）返回 `{ extension }`——注册进 Agent 的注册表，**要放最后**（这样它的事件和等待排在别的 `turn_end` 处理器之后，和原来内核的位置一样）：定义 `auto_retry_start`/`auto_retry_end`（字段不变）；`turn_end` 看到抛错的失败轮次，用 providers 的 `classifyFailure` 判断（transport 挂上的结论优先，否则 pi 的表），可重试、没超次数、有 `Platform.sleep`、有 `appendContextEdit` 时计数、发 start、移掉失败那条、等 `Retry-After ?? 指数退避`、要求重跑；服务器要求等的超过 `maxAgentDelayMs` 不等（pi 的措辞作 `finalError`）；成功的 end 在 `message_end` 发，中止配对 `Retry cancelled`；重试用完后 `fallback.routes` 有路线时经 `prepare_request` 换下一条（`routes.ts` 的 `createFallbackChain`，P70 从内核搬到 providers、P76 搬到这里，每次运行一条，这次运行有回答后不换）。`options` 可以是函数，每次用时读。子 Agent 由宿主经 `childExtensions` 给一份只带 `retry` 的。
- **`@yophon/tau-assembly`**（纯 ES，P80，D80；参照 pi 的 `createAgentSession()`，只取不碰宿主的部分）：一个注册表的标准组合和接线规则，写在一处。`createAssembly({ compaction?, retry?, providerEvents?, navigation?, permissions?, images?, subagents? })`——压缩、重试缺省开（`false` 关；选项或按 Agent 上下文读的函数），provider 事件、`/tree` 导航缺省开，审批步骤默认就装（不给 `permissions` 时用 `createDefaultPolicy({ mode: "supervised" })`，`{ policy?, ask? }` 或每次读的函数可以换策略和提问方式，`false` 关闭）；图片处理器、子代理扩展给了才装。`load(extensions, { strict: true })` 把普通扩展当成必需项，装配失败就释放并抛错。`first()`：压缩、provider 事件、导航（、子代理）；`last(tail)`：审批步骤、图片（在别的 `tool_result` 处理器之后）、`tail`（宿主的输出事件流）、重试（最后）；`load(extensions, { tail })` 一次装好。`transport(base, context, pricing?)` = `events.wrap(withPricing(base))`；摘要模型和备用模型的通道在用它们的 Agent 的上下文里包事件。`createAgent({ …AgentOptions, pricing?, policy?, childExtensions? })`：包通道、每个 Agent 一把新的预检锁（给了就用给的），建好后把子代理接到它（`childAgents().attach`）：子 Agent 拆掉 provider 事件层（计价留着）、共用预检锁，各带压缩（不报事件、摘要不走父的事件）、按 `policy.forChild(request.mode)` 收窄并标记的审批、图片、宿主的 `childExtensions`、只重试不换模型的重试。`createChildAgent` 给宿主自己注册的子代理扩展；`contextUsage`、`codingTools(capabilities, options)` 给 read 的 `allow_large` 余量。会话存储仍是宿主的（`session`、`initialMessages` 原样转交）。一个 assembly 对应一个注册表，同一时刻一个 Agent（审批步骤用最后建的那个 Agent 的策略）。
- **`@yophon/tau-ext-lsp`**（纯 ES 入口，`./node` 启进程）：`config.ts`（Claude Code 的 `.lsp.json`）、`framing.ts`（按字节的 Content-Length 分帧）、`connection.ts`（JSON-RPC）、`client.ts`（一个服务器：懒启动、文档同步、崩溃后重启）、`manager.ts`（按扩展名路由、等诊断；P78b：`syncAfterEdit` 读文件期间服务器退出就不再发送，崩溃由退出事件记下）、`diagnostics.ts`、`tool.ts`（`lsp` 工具，九种操作）、`extension.ts`（改完文件后在 `turn_end` 追加诊断、`/lsp`）、`catalog.ts`（Claude Code 官方 12 个语言插件的配置）、`gitignore.ts`（照 Claude Code，从定义、引用、实现、工作区符号的结果里去掉被 gitignore 的路径）、`node.ts`。使用说明见 [connectors.md](../cli/connectors.md)。
- **`@yophon/tau-providers`**（纯 ES，只依赖内核；P70 由内核的 OpenAI 兼容客户端与三个 `ext-provider-*` 包合成，D70）：四种协议各一个文件，工厂一律 `(config, platform)`，给 transport 填 `provider`、`api` 标签；`sideEffects: false`，只引一种协议时其余被剔除。单个 index 出口，除了工厂还公开各协议的线格式转换（`buildAnthropicRequestBody`、`buildResponsesRequestBody`、`buildGoogleRequestBody`、`messagesToWire` 等）与协议工具箱，给自己写 transport 的宿主用：
  - `openai-compat.ts`：`createOpenAICompatTransport(config, platform)`、`streamChatCompletion`，OpenAI 兼容 chat/completions 流式客户端（含 DeepSeek 的 reasoning_content；`OpenAICompatConfig` 的方言开关 `maxTokensField`、`supportsFinishReason`、`input`、`replayEmptyReasoning` 等）。标签缺省 "openai-compat" / "openai-completions"。
  - `shared/`：`transcript.ts`（`resolveTranscript`：把转录里的 system 消息折成线格式；压缩与分支摘要的线上包装常量）、`wire.ts`（`sanitizeSurrogates`、`normalizeToolCallId`、`shortHash`、`applyHeaderChanges`、`responseHeaders`）、`stall.ts`（`withStallTimeout`：等响应头与等下一块的看门狗，缺省 120 s）、`event-stream.ts`（P127：`requestEvents`，四种协议共用的一次流式请求——发出、等响应头、把非 2xx 变成 `HttpError`、逐块给出 SSE 事件；被切断的最后一个事件丢掉，由协议报“没收到结尾”；怎么结束都放开连接）、`transform.ts`（`transformMessages`：pi 的跨模型回放规则——同模型按原字段回放推理，换模型或协议时丢掉 thinking 与签名、改写 tool call id、给孤儿 tool call 补结果）。
  - `fallback.ts`：`fallbackReasonOf` 把失败分成 rate_limit/overloaded/network/auth/billing（先看 HTTP 状态再看文字）；路线链 P76 搬去 ext-retry。
  - `shared/retry.ts`（P76 从内核搬来）：错误分类逐字照抄 pi 1.4（先排除额度与上下文溢出，再匹配瞬态失败；413 算溢出）、`RetrySettings`（缺省开、3 次、2 s 指数退避、等待上限 60 s）、`retryDelayMs`、单次请求的 `retryAssistantCall`（`completeText` 用）。
  - `shared/failure.ts`（P76）：`FailureInfo`（`overflow`、`retryable`、`reason`、`retryAfterMs`），经声明合并挂在 `TauError.failureInfo` 上；`annotateFailure`、`classifyFailure(failure, message?)`（挂上的结论优先，其余查表）、`retryAfterMs(headers)`（pi 的读法：`retry-after-ms`，再 `retry-after` 的秒数或 HTTP 日期）、`httpFailure(response)`（四种协议非 2xx 时抛的 `HttpError`，带上 `retryAfterMs`）。
  - `provider-events.ts`（P77a 从内核搬来，D77a）：四个 provider 事件（`before_provider_headers`/`before_provider_request`/`after_provider_response`/`provider_stream_event`，类型和派发规则照旧，经 `defineEvent` 原名定义）和 `ProviderRequest`（`headers`、`onPayload`、`onResponse`、`onStreamEvent`）/`ProviderTransport`（`supportsHeaders`、`supportsProviderEvents`）。`createProviderEvents()` 返回 `{ extension, wrap }`：扩展装进 Agent 的注册表，`wrap(transport, () => ctx)` 是带桥的通道——每次请求跑请求头处理器、把另三个事件接成协议回调；没有处理器时原样透传；有处理器而通道没声明支持，或请求头处理器抛错，这次请求失败（错误标成不可重试、非溢出）；被包通道抛的错原样传出（P76 的 `failureInfo` 不丢）。`unwrapProviderEvents` 取桥下面的通道（子 Agent 不跑父 Agent 的处理器）。注册了处理器却从没包过通道时，`agent_start` 经错误出口报一次。
  - `pricing.ts`（P77a 从内核搬来）：`ModelPricing`、`computeUsageCost`（照旧：缓存价不给就不算）、`withPricing(transport, pricing)`——在回复的 `response_end` 上按 `message.model` 的价格填 `usage.cost`，函数形式按模型分别给价，没价格就留协议给的 0（D19-3）。
  - `shared/json.ts`（P76 从内核搬来）：照抄 pi 的 `repairJson`/`parseJsonWithRepair`；`parseToolCallArguments` 解析完整工具参数，不是对象时给 `argumentsError`。
  - `prompt-shim.ts`：`withPromptToolShim(transport)`（P54d）：给没有原生工具调用的模型，把工具与调用格式写进系统提示、解析回复里的 fenced `tool_call` 块；保留被包 transport 的标签。
  - `completion.ts`（P74 从内核搬来）：`completeText`（一次对话外的文本请求：发、按 `SummarizationRetry` 重试、判截断或失败抛 `compaction_failed`，pi 原文）、`completeOver(transport)`（在任意通道上造一个 `Complete`，`route` 指向摘要模型）、`CompleteRequest`/`Complete`。ext-compaction 的摘要、CLI 的会话标题与 `/handoff` 用它。
  - `anthropic.ts`：`createAnthropicTransport(config, platform)`，手写 Anthropic Messages 流式协议，消息与事件映射照抄 pi：thinking 原生流式（signature、redacted）、`none` 在支持的模型上发 disabled、tool_result 图片、`cache_control` 打点、cacheRead/cacheWrite 用量。
  - `openai-responses.ts`：`createOpenAIResponsesTransport(config, platform)`，手写 OpenAI Responses 流式协议（`POST {baseUrl}/responses`），映射照抄 pi 的 shared：指令作 developer（推理模型）或 system 输入、function tools、`reasoning.effort` 按思考级别、`store: false` 加 `reasoning.encrypted_content`，推理项与消息项 id（`textSignature`）同模型原样回放，tool call id 是 `call_id|item_id`，用量减去缓存命中，`incomplete`/`failed` 映射到 stopReason。没有模型目录：`reasoning`、`input` 由配置给。
  - `google.ts`：`createGoogleTransport(config, platform)`，手写 Gemini API 流式协议（`models/{model}:streamGenerateContent?alt=sse`，`x-goog-api-key`），映射照抄 pi 的 google-shared：`systemInstruction`、user/model 内容与 `functionCall`/`functionResponse` 部件（Gemini 3 起带 id，一轮的结果合进一个 user 轮，图片在 3 起嵌进结果）、`parametersJsonSchema`、思考摘要与 `thoughtSignature` 同模型回放、思考级别按模型族（3 用 `thinkingLevel`，2.5 用 pi 的预算表）、finishReason 与用量。
- **`@yophon/tau-ext-loop-detection`**（纯 ES）：Gemini CLI 的检测——同一个调用连续 5 次、或 2–5 个调用的循环重复 5 遍——拦下并结束这次运行；同一次回复里的同参调用只算一次、连续 3 次时给一次隐藏提醒（yo-agent）；`/loop-detection on|off|status`。
- **`@yophon/tau-ext-checkpoint`**（纯 ES，经 FileSystem）：Claude Code 的 checkpoint：每次运行开始（叶子是用户消息）建一个，声明了 `effects.paths` 的工具（write/edit/apply_patch 和扩展自己的，P128）第一次碰某文件前存下原样；`CheckpointBackend` 接口（begin、recordBefore、list、restore），现有「文件备份」后端（每个会话一个目录，`<id>.json` 加 `<id>.<n>.txt`）。不记 bash 的改动。
- **`@yophon/tau-ext-output`**（纯 ES，P123、D119）：结构化输出。`createStructuredOutput()` 返回 `{ extension, request }`：`request()` 期间用 `replaceTools` 登记 `final_output`（`exposure: "model-only"`，参数就是宿主的格式，根不是对象时包成 `{ value }`），`message_end` 数一条回复里提交了几次，`turn_end` 统一算失败次数、给文字作答的模型追加 `output_reminder` 并续跑，次数用完用自己的 `AbortHandle` 停下。`outputTool()` 是给轻量循环的同一个工具。`schema.ts` 的 `compileSchema` 是自带的 JSON Schema 校验器（内核的 `validateToolArgs` 只认几个关键字），影响结果而不支持的关键字直接报错。
- **`@yophon/tau-protocol`**（纯 ES，零依赖）：客户端协议 tau/1 的类型（照 Codex app-server：thread/turn/item、server 发起的请求与 `serverRequest/resolved`）、`JsonRpcPeer`（JSON-RPC 2.0 两端互发请求；P62：不是 JSON 对象的消息丢掉，不抛）、`transport.ts` 的 `createMemoryTransportPair`（进程内，对象直接传）、`createLineTransport`/`LineBuffer`（字节流的行分帧）、`createWebSocketTransport`（一帧一条，P59）、`TauClient`（类型化客户端）。说明见 [常驻服务与协议](../cli/daemon.md)。

## 宿主包

- **`@yophon/tau-host-node`**：`fs.ts` 的 `NodeFileSystem`；`shell.ts` 的 `NodeShell`（bash，Windows 上找 Git Bash；`shellInvocation` 决定程序与参数；`findPowerShell`/`locatePowerShell`；`argv` 不经 shell；每条命令取 `commandEnv`）；`background.ts` 的 `NodeBackgroundShell`（输出写 `<临时目录>/tau/<进程号>-<序号>/tasks/<id>.output`，整棵进程树结束；停止命令后管道最多再等 1 秒，漏杀的后代不会拖住它，P125；前台 `run` 可转后台，`forPowerShell()` 共用任务表）；三者都有 `moveTo(cwd)`；`digest.ts`（信任用的目录摘要）；`extension-loader.ts`；`image/`（pi 的 photon 缩放与 EXIF 方向：`processor.ts` 把处理交给 worker 线程（`worker.ts`），`resize.ts` 缩放、`exif-orientation.ts` 转正）。
- **`@yophon/tau-host-ext`**（P71，纯 ES）：有界面的宿主的扩展点。`createUiHost()` 一个注册表一套：`points` 交给 `ExtensionRegistry.load`，存着各扩展登记的快捷键、消息/条目/工具渲染器、Markdown 变换、挂件、页头页脚、诊断、flag（校验与先到先得的冲突规则照搬内核原来的），`runUserBash`（改写链式、取消短路、处理器出错即取消）、`runProjectTrust`（首个明确答复为准）、`runThinkingLevelSelectBefore`/`notifyThinkingLevelSelected`（P79：`thinking_level_select` 从内核搬来，改写链式、取消短路，规则不变）；`uiHostOf(registry)`；类型 `UiHostApi`、`HostUi`（`addAutocompleteProvider`）与各登记类型。P77b（D77b）起还有对话框的契约：`ui.ts`（`UiCapability`、`UiDialogOptions`，以及给 `ExtensionContext` 补 `ui?`、`isProjectTrusted?` 的声明合并；单独导出为 `@yophon/tau-host-ext/ui`，只读 `ctx.ui` 的包只引这份类型）、`ui-form.ts`（`UiForm` 表单、校验、`askFormStepByStep`：没有表单 UI 的宿主逐个字段问）、`hostUiContext(ui, uiHost?)`（宿主的 `hostContext` 用它交出 `ui`；带 UiHost 且有扩展订阅 `ui_prompt_*` 时，扩展的弹框前后发 `ui_prompt_start`/`ui_prompt_end`，原内核插口的 `decorateUi`；P78b：包装由 `ui.ts` 的 `bracketDialogs` 做，宿主 ui 的全部成员都在——confirm/input/select/editor/selectMany/form 括上（selectMany 记作 select、form 记作 input），其余方法（`notify`、`addAutocompleteProvider`、`expectSignIn` 等）原样转发、以原 ui 为 `this`，缺的成员仍缺）。 P78（D78）起还有斜杠命令：`commands.ts`（命令表和回滚规则照搬内核原来的；重名时先到的保留原名，后来的是 `名字:1`、`名字:2`，并警告一次，P122；`UiHost.commands`、`UiHost.runCommand(name, args, ctx, { typed, images, afterHandler })` 返回 `unknown`/`output`/`prompt`/`blocked`/`done`，`typed` 时跑宿主事件 `command_prompt`；api 成员 `registerCommand`/`getCommands`/`runCommandText`（扩展发的命令，原 `sendUserMessage` 的 `expandPromptTemplates`：文字交 `ctx.ui.notify`、提示词经 Agent 的 `sendUserMessage` 发出、出错报 `send_user_message`）；`commandPromptContent`）。单独导出为 `@yophon/tau-host-ext/commands`，纯 ES 扩展包只引这份类型，`registerCommand?.(…)` 可选调用。
- **`@yophon/tau-host-browser`**：`memory-fs.ts` 的 `BrowserMemoryFileSystem`、`opfs.ts` 的 `OpfsFileSystem`（路径规整在 `path.ts`）、`createBrowserSessionRepo()`（复用 `@yophon/tau-sessions` 的 `JsonlSessionRepo`）。浏览器只给 FileSystem，bash 自动缺席。
- **`@yophon/tau-host-weapp`**：`weapp.ts` 的 `createWeappPlatform(wx)`，`wx.request({ enableChunked: true })` 的推模式转成拉模式的 body reader，中止时 reject 挂起的读取。
- **`@yophon/tau-host-rn`**：`rn.ts` 的 `createRnPlatform({ fetch })`，必传 expo/fetch（RN 全局 fetch 不流式），解码用内核的 UTF-8 解码器。

适配器的**信号桥接义务**：内核的 `TauAbortSignal` 是结构子集，原生传输层普遍拒收，适配器要按需桥接——`defaultPlatform`/host-rn 是正向桥（结构化 signal → 真 `AbortSignal`），host-weapp 是反向桥（监听中止 → `RequestTask.abort()`，且中止后挂起的读取必须 reject）。

## CLI（packages/cli/src/）

### 启动

`main.ts` 依次：装 HTTP 代理（`http-dispatcher.ts`）→ 不要模型的子命令（`tau credentials`/`tau mcp`/`tau audit`，`tool-commands.ts`）→ `parseArgs`（`args.ts`）→ `tau serve start|stop|restart|status`（`daemon.ts`）→ `tau gateway` 只说一句已归档就退出（P62）→ 读设置与模型表 → `resolveStartupEndpoint`（`endpoint.ts`）→ 需要时建 worktree 并 `chdir` 进去（`worktree.ts`）→ 进入模式。TUI（交互终端缺省，`--tui` 显式要求，`tui-hub.ts`）先由 `tui-link.ts` 决定连谁：常驻服务（P58；没有时按设置先起一个），或本进程的中枢；`--mode rpc`（`rpc-hub.ts`）总在本进程起中枢、经进程内通道连上（`local-hub.ts`：中枢、会话客户端、照旧选第一个会话——新的、`-c` 最近的、`--session` 指定的），由中枢为会话开工作区；`--mode acp`（`acp-hub.ts`，P60）同 TUI 的连接策略，在本进程时起的中枢用 `tau serve` 的同一个宿主；`tau serve`（`server/`）是同一个中枢，经 stdio 或本机 socket 服务客户端。其余模式为 `process.cwd()` 开一个工作区（`workspace.ts` 的 `openWorkspaceIn`）：REPL（`--repl` 或非 TTY，`modes/repl.ts`）、`-p` 单次、`--mode json`。

### 代码地图

| 文件 | 职责 |
|---|---|
| **启动与端点** | |
| `main.ts` | 入口：上面的启动顺序、各模式的装配 |
| `args.ts` | 用法文本、`CliOptions`、`parseArgs`，参数与环境变量取的数字、定价、档位值；`-r/--resume` 让 TUI 启动即打开 `/resume` 的选择器，`--session` 认文件路径或会话 id、名字（P53，照 pi） |
| `util.ts` · `text.ts` | `~/.tau` 所在（`userHome`）、`CLI_VERSION`、终端颜色、`ask`，P62 收拢的几份重复：`expandHome`、`isSymlink`、`formatShellOutput`；`text.ts` 的 `firstLine`、`errorText`（不读 `package.json`，pack smoke 的 TUI 消费端也能用） |
| `wire.ts` | 协议线上的 JSON 与内核类型之间的转换（P62：tau/1 原样携带内核的值，协议边界上的类型断言都在这里） |
| `endpoint.ts` | 会话跑在哪个模型与端点上：启动时的选择（`-m` → settings 缺省 → 第一个可用模型 → 环境变量；`-b`/`-k`/`--provider` 是只对一种协议生效的临时端点）、`buildEndpoint`（按 `api` 给出 OpenAI 兼容配置与 `native` 联合——Anthropic、Responses、Gemini 的 transport 配置——填 `maxOutputTokens`）、`endpointModelInfo`（给 Agent 的 `model`，P70）、`endpointTransport`（建对应的 transport，models.json `toolCalling: "prompt"` 或 `TAU_TOOL_SHIM=1` 时套 prompt shim，P77a 起最外层套 `withPricing`）、`createPricing`（`--pricing`/`TAU_PRICING` 只给启动模型，models.json 的 `cost` 给各自的模型）、`createModelSwitch`（TUI 的 `/model`，跨供应商；换出的通道同样带计价） |
| `models.ts` | `~/.tau/models.json`（pi 格式子集：供应商 `baseUrl`/`api`（openai-completions、anthropic-messages、openai-responses、google-generative-ai）/`apiKey`/`headers`，模型 `contextWindow`/`maxTokens`/`cost`/`input`/`reasoning`/`toolCalling`；`apiKey` 支持 `$NAME`、`!command`、`${cred:…}`），只列密钥可用的模型；`--list-models` |
| `settings.ts` | 设置分层：用户的 `~/.tau/settings.json`，项目受信任时叠加项目设置（`USER_ONLY_KEYS` 不读）；`agentOptionsFromSettings` 把队列模式、轮数上限转成 Agent 选项，`retrySettingsFrom` 把重试设置（环境变量 `TAU_MAX_RETRIES`/`TAU_RETRY_BASE_DELAY_MS` 优先）交给 ext-retry 和压缩的摘要请求（P76），`compactorOptionsFromSettings` 把压缩与分支摘要的保留量转成压缩器选项（P67）；P126：`settings-check.ts` 的 `settingsDiagnostics` 逐条说明没被采用的值，加载时报告 |
| `http-dispatcher.ts` | 照抄 pi：undici 的 `EnvHttpProxyAgent` 作全局 dispatcher，`httpProxy`/`httpIdleTimeoutMs` 设置 |
| **工作区** | |
| `close-extensions.ts` | CLI 从开始关闭计时，5 秒排空、10 秒释放，未完成时向标准错误报告 |
| `workspace.ts` | 按一个工作目录装配的一切：扩展与项目信任、设置、文件系统与 shell（bash、PowerShell、后台命令）、权限（P66：每个 Agent 一个权限包的策略，审计经 `onDecision`）、标准组合（P80：每次加载扩展——含 `/reload`——建一个 `@yophon/tau-assembly` 的 `createAssembly`：压缩的选项取设置文件的压缩项、`compaction.model` 解析出的摘要模型与重试，重试的选项取重试设置和 `--fallback-model`/`fallbackModels`，都在每次用时读、设置变了跟着变；权限是 `policyFor(当前档位)` 加审计过的审批；图片处理器；`first()` 交给 `extension-loading.ts`，权限和会话库就绪后加 `last([sessionEventTap(registry)])`——审批步骤、图片、事件流、重试；建 Agent 用 `assembly.codingTools` 和 `assembly.createAgent({ …, policy })`，子 Agent 的压缩、权限、图片、重试和拆事件层都由它接；压缩与重试的事件经 `eventListeners` 交给运行中的模式）、provider 事件与计价（P77a：见 `provider-host.ts`、`endpoint.ts`）、对话框与项目信任（P77b：建 Agent 时 `hostContext` 给 `ui`——`hostUiContext(spec.ui, uiHostOf(registry))`——和 `isProjectTrusted`）、钩子、审计、项目上下文、会话库、建 Agent；`cwd` 可变（`moveTo` 搬全部依赖，下次空闲时重载扩展；P121：共享进程——`tau serve`、`--mode acp` 自己的中枢——里不 `chdir`，各依赖都拿显式目录）；P121：权限档位和 worktree 记录是工作区自己的，打开时定档（打开者或 `--permission-mode`、环境变量 → 设置的 `defaultMode` → supervised），之后只有这个工作区的 `/mode` 改它，`RunState` 只给初值；`sessionEnvironment` 给模型的命令带 `TAU_SESSION_*`（它和 `--tools` 选择、模型命令的环境、压缩与备用模型的解析在 `workspace-agents.ts`）；read 收不收图片按会话当前的模型（P61：中枢给 `sessionModel`，模型表里有就看它的 `input`，否则看进程的端点）。P126：`tau serve` 里由打开会话的客户端（`WorkspaceSpec.client`）决定审计入口和有哪些工具，加载时的提示经 `WorkspaceSpec.report` 作为 `thread.notice` 发给客户端；只为列清单打开的工作区不报 |
| `provider-host.ts` | P77a：CLI 的 provider 事件——每次加载扩展的 assembly 带一个 `createProviderEvents()`（扩展在压缩之后），建 Agent 时、摘要模型和备用模型的通道由 assembly 包上它（P80），`attachProviderEvents` 记下每个 Agent 的，`/model` 换通道时经 `withAgentTransport` 包；子 Agent 拆掉这层（计价在里层，照样算钱） |
| `retry-host.ts` | P76：CLI 的重试——每个注册表的 ext-retry 由 assembly 建、排在最后（P80），`HostRetry` 是它加上监听，`attachRetry` 记下每个 Agent 的，各模式运行时经 `listenToRetries` 把 `auto_retry_*` 接进同一出口（JSON 行、REPL 的 `[retry …]`、常驻服务的事件）；`HostAgentEvent` 也包括它们 |
| `compaction-host.ts` | P74：CLI 的压缩——每次加载扩展的 assembly 带一个 `createCompaction`（扩展注册在内置扩展最前，审计之后；P80），`eventListeners`（压缩和重试事件的监听表），`createHostCompaction`（不经 assembly 的一份，测试用），`HostAgentEvent`（AgentEvent 加压缩事件），各模式运行时经 `listenToCompactions` 把压缩事件接进同一出口（JSON 行、REPL、常驻服务的条目），`compactAgent`（`/compact`）、`branchSummarizer`（`/tree`）、`compactionOf(agent)` |
| `navigation-host.ts` | P78：CLI 的 `/tree`——每次加载扩展的 assembly 带一个 tau-sessions 的 `createTreeNavigation`（扩展注册在压缩和 provider 事件之后，P80）；REPL 的 `/tree` 与常驻服务的 `thread/navigate` 经 `navigateTree(agent, extensions, entryId, options)` 导航（P126：取会话现在用的注册表里的那一份）（摘要用 `branchSummarizer`，`summarize: false` 时不给），结果形状不变。P79：`beforeFork(registry, event, ctx)`/`beforeSwitch(registry, event, ctx)` 经 `treeNavigationOf` 问注册表的扩展（REPL、headless、常驻服务的分叉和换会话），注册表没有导航就放行 |
| `context-files.ts` | 项目上下文文件（起初照抄 pi；P68 从内核搬来，只有 CLI 用）：全局目录，再从根到 cwd 每层取 `AGENTS.override.md`/`AGENTS.md`/`CLAUDE.md` 中第一个，渲染为 `<project_context>`；`workspace.ts` 装进系统提示 |
| `project-trust.ts` | 项目信任：`~/.tau/trust.json` 记下审过内容的摘要，内容变了重新问；`GATED_PROJECT_RESOURCES`/`presentGatedResources` 列出要信任才加载的项目资源 |
| `ui-host.ts` | P71：CLI 的界面扩展点——`uiOf(registry)`（注册表的 UiHost，没有时是空的一套）、写扩展用的类型 `CliExtension`/`CliExtensionAPI`（`main.ts` 转出它们与 host-ext 的类型） |
| `extension-loading.ts` | 加载扩展（审计 → assembly 的 `first()`（压缩、provider 事件、`/tree`，P80）→ 内置（子代理用 assembly 的 `createChildAgent`）→ 宿主的 → 全局 → 信任后的项目 → 设置里的 → `-e`，注册表带 `createUiHost().points`）与加载报告、扩展 flag、系统提示的来源（`--system-prompt`/`--append-system-prompt`、`SYSTEM.md`/`APPEND_SYSTEM.md`）、缺省系统提示 |
| `builtins.ts` | P101 起每次加载有自己的配置和提示绑定，候选不会覆盖当前工作区。用户扩展之前加载的内置扩展：tool_search、codemode（扩展包注册即激活，CLI 用 `optIn()` 改成默认不开）、提示工具行和工具简介（`Tool summaries:`，取自 `promptSnippet`；每次 run 按 `ctx.declaredTools()` 重写）、技能与模板（ext-resources，约定目录与 `--skill`/`--prompt-template`/`-ns`/`-np`）、设置里的资源与 `images.blockImages`、secret guard（排第一）、subagent 与子 agent 的 worktree 隔离（随工作区配置传入）、todo、记忆、web_fetch/web_search、循环检测（设置 `loopDetection`）与 checkpoint（设置 `checkpoints`，`checkpointBackend` 给出 `~/.tau/checkpoints/<会话>` 的后端，启动时清掉 30 天没动的） |
| `agent-permissions.ts` | P66：Agent → 它的权限策略（WeakMap）；`headless.ts`、`server/native.ts`、`workspace.ts` 经它读档位、切档（原来的 `Agent.get/setPermissionMode`） |
| `permissions.ts` · `permission-commands.ts` | `WorkspacePermissions`：读用户、项目（allow 要信任）、`.tau/settings.local.json` 的规则与 `--allowed-tools`/`--disallowed-tools`/`--add-dir`，按修改时间重读交给内核策略；「总是允许」的规则怎么写（`alwaysOption`）；`/permissions`、`/add-dir` |
| `hooks.ts` | 用户钩子（Claude Code 格式，用户与信任项目的 `settings.json`）：`HookRunner`（command/exec/http，并行、超时、后台、`onFailure`）；`hooks-extension.ts`（P62 拆出）：`createHooksExtension`（把二十多个钩子事件翻译到内核事件）、PostToolBatch、`withHookApprovals`（PermissionRequest 先答）。使用说明见 [hooks.md](../cli/hooks.md) |
| `mcp-config.ts` · `mcp-elicit.ts` | 用户级与信任项目的 `mcp.json`（项目级不得引用凭据），`withOAuth`，协议协商；elicitation 的钩子与对话框 |
| `lsp.ts` | `~/.tau/lsp.json` 与信任项目的 `.tau/lsp.json`、推荐对话框 |
| `credentials.ts` · `secrets.ts` · `secret-guard.ts` | 凭据库（`~/.tau/credentials.json`，`${cred:…}`）；记下解析出的密钥值、按名字和值去环境变量、打码；排第一的内置扩展：拦读凭据文件、工具结果打码（都不是安全边界，见 D36） |
| `audit.ts` | 审计账本 `~/.tau/audit/*.jsonl`（按天、保留 30 天）：一轮的开始与结束、每个工具调用、谁批准。使用说明见 [audit.md](../cli/audit.md)。P126：按 Agent 分开记（`ctx.sessionManager`），子代理经 `childExtensions` 带同一个账本 |
| **内置工具与扩展** | |
| `ask-user.ts` | `ask_user`：经 `UiCapability` 依次问，缺省不等待（回答后作为消息送达） |
| `todo.ts` · `session-search.ts` | `todo_write`（整表替换，存 custom 条目，按分支恢复）；`session_search`/`session_read`（扫会话 JSONL，不建索引；`createSessionSearchExtension`，紧跟记忆扩展加载）。长期记忆在 `@yophon/tau-ext-memory`，`builtins.ts` 给它 `~/.tau` 下的文件（`USER.md`、项目 `MEMORY.md` 与主题文件，见 [memory.md](../cli/memory.md)） |
| `background.ts` | 后台命令结束时作为 follow-up 送达、`/tasks`（后台命令、后台子 agent、定时任务）、`monitor` 工具 |
| `loop.ts` · `scheduler.ts` · `run-time.ts` | `/loop` 与 `cron_*`/`schedule_wakeup` 工具（只在空闲时触发，存 custom 条目）；任务表与 cron（`cron.ts`：Vixie 语义、夏令时，P62 从网关搬来）；给人看的时间 |
| `worktree.ts` · `worktree-tools.ts` | `--worktree` 的建立、跟随主检出的信任、退出清理；`enter_worktree`/`exit_worktree`（隔离的子 agent 也用 `openWorktree`）。使用说明见 [worktrees.md](../cli/worktrees.md) |
| `push-notification.ts` · `file-args.ts` | `push_notification`（你在终端前时不发）；`@file` 参数（照抄 pi file-processor） |
| **会话辅助** | |
| `session-title.ts` · `handoff.ts` · `dirty-repo.ts` | 第一轮后经 `completeOver(agent.transport)` 起标题（P73）；`/handoff`（pi）；切换会话前提醒未提交的改动 |
| `git-paths.ts` · `git-diff.ts` | 不起 git 进程读 `.git`（worktree 的分支、主仓库）；`/diff` 的数据 |
| `statusline.ts` · `statusline-input.ts` | 用户状态行命令（Claude Code 的字段名，防抖）。使用说明见 [statusline.md](../cli/statusline.md) |
| `open-url.ts` | 在浏览器打开链接（放在 TUI 之外，main.ts 静态引入的代码也能用） |
| **子命令** | |
| `tool-commands.ts` | `tau credentials`、`tau mcp list/login/logout`、`tau audit` |
| **会话中枢（server/，P56–P58）** | 一个 tau 持有会话、多个客户端接上同一个会话；TUI 与 `--mode rpc` 也是它的客户端；常驻服务服务各个目录。协议见 [常驻服务与协议](../cli/daemon.md) |
| `server/hub.ts` | `SessionHub`：已加载的会话与连接（`HubConnection`：一个 `JsonRpcPeer`，加上它声明的能力——原样数据、pi 事件记录、宽度），协议方法的分发（未 `initialize` 拒绝；P62：轮的 `input` 先校验，`server/shutdown` 只给本机的连接），换会话（`previousThreadId`：先问 `session_before_switch`，只有这个客户端持有且闲着时把工作区交给新会话），存档会话的列出、读取、改名、删除（借已加载会话的工作区，没有时按目录各开一个不起 MCP 的），请求带 `cwd` 时按那个目录开会话、找存档（P58），按需加载（P62：同一个存档会话正被打开时，`load` 与换会话都等那一次，不开第二个）、空闲 60 秒卸载，扩展要求退出时卸下；P58：`thread/loaded/list`，按连接记住换过的模型与推理强度（`isolateModels` 时它之后开的会话从那里起），`server/shutdown` 与 `shutdown()`（不再开始新的事，正在跑的在宽限期内跑完） |
| `server/thread.ts` | `HubThread`：一个工作区 + 一个 `HeadlessSession`；推送编号（`seq`）并保留 20000 条，只发给部分客户端的推送（原样数据、pi 事件记录）也占编号；订阅者与加入结果（补齐或快照，原样客户端拿对话与状态）；打开会话的客户端在扩展启动前就订阅、信任问题问它；审批与对话框发给所有订阅者、先答为准、其余收到 `serverRequest/resolved`、没人接着时等待，对话框可带信号与超时；一次一件事（`runTask`：轮之外的压缩、移动、`!` 命令、重载、交接），`turn/start` 排在后面；会话自己发起的运行也算一轮；一轮结束后 worktree 移动触发重载、无名会话取标题；`handover` 把工作区与扩展交给客户端移去的会话（同一目录时；不存的会话 `/new` 出的也不存）；P58：`isolateModels`（`tau serve`）时换模型不动进程的端点，重建的 agent 由 `keepModel` 回到会话自己的模型与推理强度，开会话时 `chooseModel` 按客户端的 `-m`、会话自己的上一个模型、客户端换过的模型的顺序选；自动补全 provider 链（底层是客户端送来的自己的补全） |
| `server/requests.ts` · `server/completion.ts` | P62 从 thread.ts 拆出：`ThreadRequests`（审批与对话框发给所有订阅者、先答为准、撤回、补发给后加入的、信号与超时）；`ThreadCompletion`（扩展的自动补全 provider 链） |
| `server/control.ts` | 会话控制，照 TUI 原来的代码：换模型与推理强度（经扩展钩子）、权限模式、命名、条目、压缩与 `/tree` 移动（任务）、`!` 命令（任务，输出作为 `bash` 调用的工具事件推出）、`/btw`、取回排队、重载（失败时恢复旧扩展）、交接、检查点 |
| `queued-messages.ts` | P121。REPL 和常驻服务清队列时只取出用户的插话和后续消息（`clearQueue(take)`）；扩展排队的消息在空闲时用 `appendMessage()` 原样写进会话，还在运行时留给这次运行 |
| `server/ui.ts` | 扩展的界面在中枢一侧：会话的 `UiCapability`（对话框成为 `ui/request`，含表单、超时、登录页），工具/消息/条目渲染器、组件、状态项、诊断、Markdown 变换的结果以数据发出（组件按客户端给的宽度画成行），扩展命令与快捷键、参数补全 |
| `server/native.ts` | 原样数据：对话镜像（按消息身份比较，追加或重置）与会话状态（`ThreadState`） |
| `server/items.ts` | AgentEvent → 条目与推送（`ItemTracker`，`turn/start` 的那句话在一轮开始时成为条目），对话 → 条目快照（`itemsFromMessages`） |
| `server/serve.ts` | `tau serve --listen stdio`：stdin/stdout 上的行分帧传输；P58 `--listen unix://`（或 `unix://PATH`）：每个 socket 连接一个客户端，写 `daemon.json`，Ctrl+C、SIGTERM、`server/shutdown` 都优雅退出 |
| `server/remote.ts` · `server/devices.ts` | 远程设备（P59）：同一个端口上的网页客户端静态文件（CSP）、`/readyz`、`POST /pair`、WebSocket `/rpc`（连接要设备令牌、`Origin` 必须是自己、定时 ping）；一次性配对码（6 位、10 分钟、5 次）与设备存储（只存令牌的 SHA-256，`~/.tau/daemon/devices.json`），这台电脑能被访问的网址（家里的网络在前）。`all-sessions.ts`：各个目录的存档会话（`thread/list allDirectories`）；`qr.ts`：终端里的二维码（`tau serve pair`） |
| `daemon.ts` | 常驻服务（P58，照 Codex 的 `app-server daemon`）：缺省地址（`~/.tau/daemon/serve.sock`，0700 目录；Windows 命名管道 `\\.\pipe\tau-<家目录的哈希>`）、socket 上的行传输、找服务并初始化客户端（`probeDaemon`）、`start`（脱离终端起 `tau serve --listen unix://`，等到能回 `initialize`）、`stop`（`server/shutdown`，宽限期后按 pid 强杀；P62：答不了协议的另一版本的服务先 SIGTERM）、`restart`、`status`，各输出一个 JSON 对象；P59：`remote on|off`（写设置并重启）、`pair`（码、网址、二维码）、`devices`、`revoke` |
| `tui-link.ts` | TUI 连谁（P58，照 Codex 的 TUI）：常驻服务（没有时按 `daemon.autoStart` 先起），`--no-daemon`、改服务启动时定下的配置的参数、Windows 管理员终端在本进程；用不了时退回并说一行原因，版本不同时说一行。P60：判断与连接（`residentAllowed`、`residentClient`）也给 `--mode acp` 用 |
| `local-hub.ts` · `tui-hub.ts` · `rpc-hub.ts` | 本进程的中枢（P57）：起中枢与一个会话客户端、选第一个会话（P58：在客户端的目录，常驻服务时带 `-m`、`--permission-mode`）；TUI 与 rpc 各自接上去（信任问题在 TUI 上屏前走启动对话框，rpc 走 `extension_ui_request`）。`tui-hub.ts` 不读中枢一侧的对象（结构门禁第 4 条）：设置与 `@文件` 的图片在客户端算，项目信任与额外目录在 `thread/state`。P60：`startHub` 是中枢与一个连上它的客户端（`startLocalHub` 与 `--mode acp` 都用） |
| `acp-hub.ts` | `--mode acp` 连谁（P60）：常驻服务，或本进程的中枢（宿主同 `tau serve`）；同 `tui-hub.ts` 不读中枢一侧的对象（结构门禁第 5 条） |
| **模式（modes/）** | |
| `repl.ts` | 逐行 REPL 与 `-p`：轮运行时输入的行进 steering 队列、`[y]/[a]/[N]` 审批、REPL 自己的斜杠命令、OSC 7501 状态。P61：stdin 是管道时行从一开始就排队（`PipedLines`），一轮开始前已读到的一句跑完再跑下一句，运行中新到的照旧插话；输入读完等排着的跑完再退出，最后一句失败（出错、截断，Ctrl+C 不算）退出码 1 |
| `headless.ts` | `HeadlessSession`：一个会话的运行（一次一个，排队的输入 steer/followUp）、会话切换、无界面的斜杠命令；中枢的会话用它（重载后换注册表、扩展报错与退出交给宿主） |
| `output.ts` | P123：`tau -p --output-schema <文件>`，标准输出只有那个 JSON 值，退出码 0/1/130 |
| `json.ts` · `jsonl.ts` · `events.ts` | 一次运行的事件流与退出码；严格按 LF 分帧；把扩展事件写成 pi 线格式（P76：工作区在每个注册表里装一个 `sessionEventTap`，排在 ext-retry 之前，各模式和常驻服务经 `subscribeSessionEvents` 订阅，不再各自往注册表后面加流） |
| `rpc.ts` | pi 的 RPC 命令集与 `extension_ui_request` 子协议；桥一建好就读 stdin。P57 起是协议上的适配层：命令映射到中枢的方法，事件来自 `thread/sessionEvent`（pi 的 JSON 模式记录）与 `thread/event`（压缩、重试）。协议说明见 [程序化驱动](../cli/automation.md) |
| `acp.ts` · `acp-updates.ts` | ACP v1 agent 侧，P60 起是协议上的适配层（只经协议，结构门禁第 5 条）：ACP 的会话方法映射到 tau/1（`session/list` 运行中的排前，load 回放、resume 不回放，close 只退出），原样事件转成更新（别的客户端发的话与改的设置也推），审批走 `session/request_permission`、别人先答了以 `$/cancel_request` 撤回，对话框走 `elicitation/create` 表单（客户端不支持时退回 `request_permission` 或取消），会话配置项与旧的会话模式，常驻服务断了按退避重连。工具直接读写磁盘。`acp-updates.ts` 是纯映射（工具的 kind 与标题、diff、计划、回放、配置项、表单） |

无界面的三种模式（json、rpc、acp）下 stdout 只写协议记录，`console.log` 改道 stderr。

### 扩展加载与信任

内核从不加载代码。CLI 的顺序：全局 `~/.tau/extensions/`（始终信任）→ 项目 `cwd/.tau/extensions/` 过信任门：`trust.json` 有记录且内容摘要匹配就按记录；否则先问全局扩展（`project_trust` 事件），没有决定时在有 UI 的宿主上问并记下，headless 拒绝加载。项目的 MCP、LSP、钩子、设置里的 allow、skills、`SYSTEM.md` 等同样要信任（`GATED_PROJECT_RESOURCES`）。扩展声明的 `--<flag>` 在加载后解析。

### 权限

CLI/TUI 缺省 supervised。P66 起档位在每个 Agent 的权限策略上（`workspace.ts` 给每个 Agent 建一个 `createDefaultPolicy`，`agent-permissions.ts` 记 Agent → 策略，切档、读档经它）。P75 起审批步骤是扩展：工作区给每个加载的注册表装一个 `createToolPermissions`（按这个注册表上最近建的 Agent 的策略判定，`ask` 是包了"总是允许"、PermissionRequest 钩子和审计的宿主审批），给子代理的 `childExtensions` 按定义的 `mode` 收紧（`policy.forChild(mode)`）并标上子代理名。审批：TUI 是审批面板，REPL 是 readline 问答，RPC 借用 select，ACP 是 `session/request_permission`（P60：同时发给接着的其他客户端，先答为准，别处答了就撤回）。「总是允许」写进本地规则（bash 前缀、`WebFetch(domain:…)`、MCP 名字；edit/write 让会话切到 accept-edits）。旧 `~/.tau/permissions.json` 启动时转成规则。使用说明见 [permissions.md](../cli/permissions.md)。

## TUI（packages/cli/src/tui/）

基于 Ink 8 + React 19（D31；P62 从 Ink 5 + React 18 升上来）。main.ts 不静态引入 Ink（有测试检查），TUI 只在进入时动态加载。

P57 起 TUI 是会话中枢的客户端（D59），P58 起中枢可以是常驻服务（D60，`tui-link.ts`）：它不持有 Agent、扩展注册表与会话文件（结构门禁：`tui/` 不 import `Agent`、`ExtensionRegistry`，也不 import `server/`），一切经协议。`session-client.ts` 的 `TuiSession` 是 TUI 这一侧：一个 `TauClient`，加入会话（开始、接上、导入、分叉，按 `seq` 排好加入前后到达的推送），对话镜像（内核消息）、会话状态、扩展命令表（找不到命令时、斜杠菜单打开时再读）、Markdown 变换结果的缓存（P61：按宽度分开，新宽度的取回之前画旧的；流式中的文字画最近一次取回的结果，`runs.ts` 的 `markdownSource` 决定何时去取）；推送按序交给控制器（前一条处理完才处理下一条），TUI 上屏前到达的先等着。P58：`TuiSession` 带客户端的目录（列存档、换会话时给 `cwd`）与是否常驻；连接断了（服务停了）时以 `thread/closed` 让 TUI 退出。P59：连着常驻服务时连接断了，`TuiSession` 按退避重连最多 60 秒（审批与对话框的处理器随新连接走），重新加入原来的会话并以 `client/reconnected` 让 TUI 重画、结束没看到结尾的那一轮。会话类命令（`/name`、`/resume`、`/fork`、`/new`、`/clone`、`/session`、`/export`、`/import`）在 `session-commands.ts`；常驻服务时 `/resume`（别名 `/sessions`）也列出服务持有的各目录的会话。

- **两种画面**（D37）：缺省全屏（`fullscreen.ts`：备用屏幕、鼠标、只重写和上一帧不同的行（P62：Ink 自己的写入丢掉，每次渲染后从 Ink 实例的 `lastOutput` 取这一帧来画）、对话视图自己滚动、空闲时预渲染并建搜索语料、退出时把整段对话写回主屏幕）；inline（`app.ts`，`<Static>` 写进滚动记录）。`--inline`/`--fullscreen`、`TAU_TUI_MODE`、设置的 `tui.mode` 选择。两种画面共用控制器、底部区与块的渲染。
- **状态**：`model.ts` 是纯 reducer，AgentEvent 与本地交互折叠成区块（已完成的最长前缀移入 committed；实时块怎么变在 `model-blocks.ts`，P62 拆出），对话框、队列、状态栏、滚动位置都在 `UiState`；`store.ts` 同步 reduce、按帧通知订阅者（P62：`flush()` 之后经 Ink 的 reconciler 当场提交，React 19 不再同步提交外部 store 的更新）；`types.ts` 是共用类型。
- **控制器**：`controller.ts` 不依赖 Ink，持有会话客户端（`session`），把会话的推送与扩展渲染的结果派发成 action，对外是一个对象；它的几块各自成文件，状态只放在一处。每一块导出自己的 host 类型（`DialogsHost`、`InputBoxHost`、`TranscriptViewHost`、`RunsHost`、`SessionsHost`）：`Pick<TuiController, 它用到的成员>` 加上它调用的其他部分的方法（例如 `{ readonly runs: Pick<TuiRuns, "sendQueued"> }`），控制器传 `this`，编译器保证不越界。`commands.ts` 的命令收 `CommandHost`，参数补全器只收 `CompletionHost`；runs 会执行任意命令，所以 `RunsHost` 包含 `CommandHost`：
  - `dialogs.ts`：审批、选择器与多选、输入框里的提问、表单、会话树选择器，以及对话框叠放；中枢发来的审批与对话框（`answerApproval`、`answerRequest`），别的客户端先答了（`serverRequest/resolved`）就关掉；
  - `input-box.ts`：输入框编辑（撤销、kill ring、粘贴折叠）、历史（含 Ctrl+C 清掉的草稿）、补全与路径补全（扩展的自动补全经 `completion/request`，送去自己的补全作链的底层）、剪贴板粘贴；
  - `transcript-view.ts`：全屏对话区的滚动、点选与拖选复制、搜索、跳到上一条提示；
  - `runs.ts`：提交与排队（轮中输入的 steer、follow-up 与命令）；会话的推送：轮（不论哪个客户端发起）与任务的开始结束、内核事件、工具与消息渲染（请求中枢）、提示、不在任务中加进对话的扩展消息；自己发起的任务先占住任务槽（`runJob`），中枢的推送结束它；
  - `sessions.ts`：切换会话（中枢做，扩展可拒绝）并重放（`replay.ts`）、重载扩展、切模型与思考等级；
  - `key-commands.ts`：按键命令表，连同连按 Esc、Ctrl+C 两次的计时与 `/btw` 的滚动上限；`input-router.ts`：按键、粘贴、鼠标与焦点报告的分派、点击目标（两者 P62 拆出）。
- **输入**（`input/`）：`stdin.ts` 过滤 Ink 读的 stdin，`keys.ts` 照 pi 拆序列并解析按键（传统 VT、xterm 修饰、kitty、Windows Terminal 的 win32-input-mode），`mouse.ts`（SGR 鼠标与焦点），`editor.ts`（字素簇编辑器）、`kill-ring.ts`、`paste.ts`、`history.ts`（`~/.tau/history.jsonl`）、`completion.ts`（`/` 与 `@` 补全）、`width.ts`。`keymap.ts` 按层路由，`keybindings.ts` 是 pi 的动作名与缺省键，`~/.tau/keybindings.json` 可改。
- **渲染**（`render/`）：`lines.ts`（块按宽度渲染成终端行并缓存）、`wrap.ts`（wrap-ansi 10 在 Ink 那一档的移植，逐字节相同）、`markdown.ts`、`highlight.ts`、`diff.ts`、`tool-views.ts`（按工具的视图，读取合并，流式参数用 `partial-json.ts`）、`approval.ts`、`blocks.ts`、`bottom.ts`（底部区）、`list.ts`、`search.ts`（Ctrl+F，移植 pi）、`aside.ts`（`/btw` 浮层）、`git-diff.ts`、`row-meta.ts`、`spans.ts`。
- **其余**：`commands.ts`（内置命令表，扩展命令并入、内置优先；扩展命令在中枢运行）、`rewind.ts`（`/rewind`：选一条消息，按中枢的 checkpoint 恢复代码，或经 `runs.navigate` 回到那条消息之前，或两者）、`session-tree.ts`（pi tree-selector 的移植）、`startup.ts`（启动时的信任对话框）、`terminal-status.ts`（标题转圈、标签进度、OSC 7501、桌面通知）、`transcript.ts`（选区与取字）、`export-html.ts`、`clipboard.ts`/`clipboard-read.ts`、`console-capture.ts`（运行期间 console 与 stderr 写 `~/.tau/logs/tui-<日期>.log`）、`extensions.ts`（中枢送来的渲染结果与组件 → 终端行）、`format.ts`、`ink-env.ts`、`terminal.ts`（Ink 画在上面的终端的尺寸与颜色，P62）。
- **交互面**：`›` 用户、markdown 回复、`● 工具(参数)` 加 `⎿` 结果（缺省折叠）、审批面板、活动行、状态栏、提示行；对话框占输入框的位置。命令表见 `/help`，键位见 `/hotkeys`。
- **宿主契约**（在中枢一侧）：先挂宿主动作再发 `session_start`（启动与 `/reload`）；一次一件事，轮排在任务之后；run 结束时排队文本回填编辑器（`thread/clearQueue`）。
- **测试**：`packages/cli/test/tui-*.test.ts` 用 ink-testing-library 驱动真实 Agent，TUI 经进程内中枢连上（`tui-harness.ts`；`join` 再接一个 TUI 到同一会话，`tui-multi-client.test.ts`）；`npm run smoke:tui` 在 tmux 里跑全部场景，缺省全屏，`SMOKE_TUI_MODE=inline` 再跑一遍（CI 两遍都跑，本机在 WSL 里跑 `scripts/smoke-tui-wsl.sh`）。

## 网页客户端（packages/web/src/）

`@yophon/tau-web`（P59）：常驻服务开了远程访问时，同一个端口上的静态页面（Preact，esbuild 构建，`npm run build:web`），手机经 WebSocket 做 tau/1 的轻客户端（只要会话状态，不要原样数据）。`main.tsx` 入口；`app.tsx` 配对（`#pair=` 带的码）、会话列表（服务持有的在前）与会话页（对话、审批与对话框卡片、运行中插话、模型与权限模式、压缩）；`connection.ts` 连接（令牌存 `localStorage`，`initialize` 带上，断了按 1、2、4…30 秒退避重连，`thread/resume afterSeq` 接上）；`conversation.ts` 把推送折叠成条目；`views.tsx` 画条目与卡片；`markdown.ts` 把 Markdown 解析成数据再画成元素，从不当 HTML（链接只放行 `http(s):` 与 `mailto:`）；`images.ts` 发送前在手机上缩小照片。

## 已归档

网关（`@yophon/tau-gateway`、两个渠道、CLI 的 `tau gateway`）、飞书扩展，以及小程序、React Native、Flutter 三个示例应用在 P62 移进 `archive/2026-10-25/`，不参与构建与测试；是什么、怎么找回见 [archive/README.md](../../../archive/README.md)。

## 示例宿主与可移植性

- `examples/browser/`：静态 demo，缺省 WinterTC `Platform`，远程端点经 demo 服务器的 `/proxy` 转发（key 仍在浏览器侧）；`npm run smoke:browser` 验证 bundle 不引入 Node API。
- 小程序与 React Native：`host-weapp`、`host-rn` 两个适配包，扩展静态 import（D8）；`npm run smoke:weapp` 把内核、host-weapp 与一个静态扩展打成 CommonJS，验证不漏 Node API。示例应用已归档。
- 裸 QuickJS：`smoke:quickjs` 跑完整循环（另用 `vm-entry-tool-search.ts` 跑 tool_search 的中文检索与排序，新老引擎都跑，P64、P65）；老 QuickJS（flutter_js 同代）缺 ES2022 内置时由宿主补垫片（单源于 `test-fixtures/quickjs/polyfills.ts`，`smoke:quickjs:legacy` 门禁）；`smoke:quickjs:mcp` 在裸 QuickJS 上跑内核加 ext-mcp-http 的工具回路，连 `test-fixtures/mcp-http-server.mjs`。

内核对宿主的全部依赖就是 `Platform` 那四样加一个 transport：**任何能跑 JS 引擎、且能发 HTTP 到模型端点的设备，agent 循环就能跑**，已实测 Node、浏览器、RN、Flutter、微信小程序、裸 QuickJS 六类运行时（RN、Flutter、小程序的示例应用已归档，实测记录在各阶段规格书）。"能跑"分两层：循环能转只要引擎加网络；是不是有用的 coding agent 取决于宿主给了哪些能力（没有 shell 就没有 bash），或者接远程 MCP。边界：需要网络与 BYOK（无本地模型，D3）；老引擎要宿主补垫片；"OpenAI 兼容"是很多方言，CI 只跑 mock，真端点经 `smoke:dialects` 按需覆盖；Flutter iOS、RN Android 当年也未逐一实测。

## 发布工程

- 二十一个包以 `@yophon/tau-*` 锁步版本发布到 npm（D17）：开发期零构建跑 src；发布物是 tsc 产物，pack/publish 时 `withPublishManifest` 临时把 manifest 改成 dist 形态。`@yophon/tau-cli` 带 `bin: tau` 与 npm-shrinkwrap.json。
- 供应链门禁（`npm run check` 与 CI）：`check:pinned-deps`（全仓精确版本，内部依赖锁步）、`check:shrinkwrap`（与根 lockfile 同步、拒绝带 install script 的依赖）；`smoke:pack`（内核 tarball 装进裸消费者项目运行加严格类型检查，CLI 的 TUI 安装布局）。

## 术语表

| 术语 | 定义 |
|---|---|
| **内核（kernel）** | `@yophon/tau-kernel`。纯 ECMAScript 加 Platform 缝隙，禁碰宿主 API，门禁强制 |
| **Platform（平台缝隙）** | 内核访问语言标准之外 API 的唯一入口（fetch、UTF-8 解码、randomBytes、sleep）。和"能力"不同：Platform 是内核自身运转的最低依赖，能力是功能性外设 |
| **transport（协议传输）** | `ChatTransport`：内核发 LLM 请求的唯一出口函数（pi 形状的消息进、统一的流事件出）。内核没有缺省实现（P70），四种协议在 `@yophon/tau-providers`，经 `AgentOptions.transport`（必传）或 `setModel` 注入（D21、D70）；工厂给它填 provider/api 标签。请求头、provider 事件和计价是宿主包在它外面的（P77a：providers 的 `createProviderEvents().wrap`、`withPricing`） |
| **能力（capability）** | 宿主给内核的功能接口：`FileSystem`、`Shell`、`BackgroundShell`、`ImageProcessor`、`SessionStore`。全部可选，缺失时降级。对话框（`UiCapability`）P77b 起是 host-ext 的契约，经 `hostContext` 给扩展 |
| **宿主（host）** | 实现能力与 Platform 适配的运行时包（host-node、host-browser、host-weapp、host-rn），可碰运行时 API |
| **工具（tool）** | 模型可调用的函数（`Tool`）。内核只定义接口与执行管线，不认识具体工具；编码工具在 `@yophon/tau-tools`，按宿主给的能力构造（P68） |
| **扩展（extension）** | `(api: ExtensionAPI) => void` 纯函数（静态值），经 `ExtensionRegistry.load` 汇集，钩入循环事件 |
| **宿主扩展点（host extension points）** | P71：宿主经 `ExtensionRegistry.load({ host })` 加给每个扩展的 api 成员与宿主事件；CLI 的是 `@yophon/tau-host-ext`（界面登记、输入补全、`user_bash` 等）。内核只留插口 |
| **非内核事件** | P71：宿主或扩展包定义、拥有并派发的事件（`defineEvent`、`channel`），类型经 `ExtensionEventMap` 声明合并；订阅方式和内核事件一样 |
| **钩子/事件（hook/event）** | 扩展经 `api.on()` 订阅的循环生命周期点，命名与语义照抄 pi。CLI 的"用户钩子"（hooks.ts）是 Claude Code 格式的外部命令，翻译到这些事件上 |
| **策略与档位（policy / mode）** | 策略是权限包 `@yophon/tau-permissions` 的 `ToolPolicy`：每次工具调用前判放行、询问或拒绝，由它的 `createToolPermissions` 挂在内核的 `before_tool_execution` 钩子上执行；不装就全部放行（P75，D75）。档位（supervised 等六档）记在权限包的策略对象上（P66，D66） |
| **压缩（compaction）** | P74 起整个在内核外（D74）：`@yophon/tau-ext-compaction` 的 `createCompaction()` 读上下文占用、决定什么时候压、做溢出恢复和手动压缩、写分支摘要，三个压缩事件由它定义；策略（`Compactor`：要不要压、切在哪、摘要写什么）默认是 `createCompactor()`，pi 的算法。内核只留 `compaction` 条目与投影和 `appendCompaction` |
| **工作副本（editable context）** | P89（D89）`createEditableContext()` 维护的请求历史，以日志条目 id 为锚点，模型或宿主可改写，日志不变。P90 起检查点按会话树保存，切回分支时恢复。缺省不启用 |
| **重试与备用模型（retry / fallback）** | P76 起整个在内核外（D76）：错误分类（pi 的表、`Retry-After`）在 `@yophon/tau-providers`，挂在抛出的错误上；`@yophon/tau-ext-retry` 的 `createRetry()` 在 `turn_end` 决定等多久、要求重跑，用完后经 `prepare_request` 换备用模型；不装就不重试 |
| **turn（轮）** | 一次 LLM 请求加它的全部工具执行。一次 `prompt()` 含至少一轮 |
| **span（追踪片段）** | 追踪器（P86）交给宿主 sink 的一段已结束的活动（提问、运行、轮、模型请求、工具或处理器调用），带 traceId、父 span、耗时与结局，不带内容。缺省不追踪 |
| **阶段（Phase）** | roadmap 的交付单元，编号见 [roadmap.md](../../roadmap.md)，流程见 [development.md](development.md) |
