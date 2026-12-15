# Phase 77：provider 事件桥、计价、图片处理、界面契约搬出内核 规格书

> 状态：**P77a 已完成（2026-12-11）**、**P77b 已完成（2026-12-11）**，实施记录分别见两节末尾。用户原话：先是「3、4、5、6我觉得可以处理」（2026-12-10，对"内核里还剩下的概念"清单），听完第 7、8 项的解释后回「可以，按你的推荐来，选B，可以」（2026-12-11）。本阶段管其中四项：第 5 项计价、第 6 项图片处理、第 7 项方案 B（整个界面契约搬出，不只是表单）、第 8 项里的 provider 事件桥。第 3、4 项和第 8 项里的重试事件是 P76（`phase-76-retry-fallback-out.md`）。
> **拆分已定**（2026-12-11 用户按推荐定）：**P77a**（provider 事件桥 + 计价 + 图片处理）先做，**P77b**（界面契约）后做，各自单独提交、单独验收。斜杠命令的解析和分发与 `/tree` 导航策略合成 P78（`phase-78-commands-navigation-out.md`）。
> 约束：**不删任何能力**，只按层定去向（用户定的原则：去留看属于哪一层，不看现在有没有人用）。内核只留机制（数据格式、执行流程、钩子），不留协议、计价、编解码、界面的概念。
> 对应 roadmap 阶段：Phase 77a、Phase 77b。依赖 P75（权限和审批外置）、P76（重试和备用模型外置）：都改 `agent.ts`、`extensions.ts`、`extension-types.ts`、`index.ts`，顺序实施（P75 → P76 → P77a → P77b → P78）。本文的代码位置、行数、导出数都按 HEAD `5cdff94`（P74 之后）读，**凡和 P75/P76 交叉的地方以 P75/P76 落地后的代码为准**。

## 总目标

做完 P77a、P77b 后，内核里不再有 provider 事件、请求头、价格、图片编解码、对话框、表单这几样概念：

- provider 事件桥 → `@yophon/tau-providers`（P77a）
- 计价 → `@yophon/tau-providers`（P77a）
- 工具结果的图片处理 → `@yophon/tau-tools`（P77a）
- 对话框和表单的契约 → `@yophon/tau-host-ext`（P77b）

## 参照（两个子阶段共用）

| 来源 | 读后结论 |
|---|---|
| pi v1.4.0 `packages/coding-agent/src/core/sdk.ts` 374–425 | 扩展的 `before_provider_request`、`after_provider_response`、`provider_stream_event` 是在**组装层**（`createAgentSession`）桥到 stream 回调上的。pi 的 agent 核心（`packages/agent/src/agent.ts` 121–123、204–206）只透传 `onPayload`/`onResponse`/`onProviderStreamEvent` 三个回调，不认识扩展事件。tau 再进一步：内核连回调都不透传，整座桥在 providers 包装 transport 时接上。 |
| pi v1.4.0 `packages/ai/src/api/*.ts`（`calculateCost(model, usage)`，如 `anthropic-messages.ts:721`） | 计价在**协议层**：每个 provider 收到 usage 时按模型元数据算 cost。tau 没有模型库、价格由宿主给（D2/D3、D19-3），所以做成 providers 里的 transport 包装，而不是写进每个协议。 |
| pi v1.4.0 `packages/coding-agent/src/core/agent-session.ts` 684–720（`_afterToolCall`） | 图片归一在**会话层**：agent 核心只有一个 `afterToolCall` 回调，coding-agent 先跑扩展的 tool_result 钩子，再 `normalizeToolResultImages`，顺序由宿主自己保证。tau 不给内核加回调，用现有的 `message_end` 钩子达到"在所有 tool_result 处理器之后"（见 P77a 设计选择 5）。 |
| pi v1.4.0 `packages/coding-agent/src/core/extensions/types.ts:149`（`ExtensionUIContext`）、`runner.ts:577`（`wrapUIPromptContext`） | 界面契约和"对话框前后发 ui_prompt 事件"都在 coding-agent，agent 核心没有 UI。tau 的终态一致：契约和装饰都在 host-ext。 |
| 本仓库 P23d、P40d、P71、P72、P74 | provider 事件的语义（请求头处理器原地改一个对象、payload 处理器链式替换、stream 事件不等待且出错进 error sink、`after_provider_response` 在读流之前等待）要原样保持；`defineEvent` 原名移交的做法照 P72/P74。 |

## 为什么拆成两半（已定）

- 两半互不依赖，各自能单独验证。
- **P77a** 三项都是"包住进出的东西"（两个 transport 包装加一个工具结果扩展），主要动内核、providers、tools、ext-subagents，以及 CLI 的装配处，约 10 个测试文件。它和 P76 一样动通道，接着 P76 做。
- **P77b** 要改约 32 个源文件（CLI 23 个，另有 8 个包各 1–2 个）和约 33 个测试文件的 import 和装配，量大但机械，还要新增 `hostContext` 这个内核口子。
- 合在一起，改动面会超过 P74（P74 和 P70 的实施都用满了 fork 单次 200 轮的上限）。

---

# P77a：provider 事件桥、计价、图片处理

## 目标

1. **provider 事件桥搬去 `@yophon/tau-providers`**：`before_provider_headers`、`before_provider_request`、`after_provider_response`、`provider_stream_event` 四个事件，以及内核把处理器包成 transport 回调的代码，改成 providers 里一个包装 transport 的函数。事件用 P71 的 `defineEvent` 原名移交（和 P72 的 `subagent_start/stop`、P74 的压缩事件一样），扩展里 `api.on("before_provider_request", …)` 的写法不变。`TransportRequest` 上的 `headers`、`onPayload`、`onResponse`、`onStreamEvent` 和 `ChatTransport` 上的 `supportsHeaders`、`supportsProviderEvents` 是这座桥的线，一起搬进 providers 自己的类型。内核里不再有请求头、请求体、HTTP 状态这些协议概念。
2. **计价搬去 `@yophon/tau-providers`**：`AgentOptions.pricing`、`ModelPricing`、`computeUsageCost` 和内核里四处填 cost 的代码搬走，改成包装 transport 的 `withPricing(transport, pricing)`：在回复的 `response_end` 上按 `message.model` 填 `usage.cost`。内核只记录、累加别人给的 `usage`（`Usage.cost` 字段是数据格式，留内核）。
3. **工具结果的图片处理搬去 `@yophon/tau-tools`**：`AgentOptions.imageProcessor` 和 `tool-result-images.ts` 搬走，改成扩展 `createToolResultImages(processor)`。

## 接口草案

### provider 事件桥（`@yophon/tau-providers`，新文件 `src/provider-events.ts`）

```ts
declare module "@yophon/tau-kernel" {
	interface ExtensionEventMap {
		before_provider_headers: { event: BeforeProviderHeadersEvent; result: undefined };
		before_provider_request: { event: BeforeProviderRequestEvent; result: BeforeProviderRequestEventResult };
		after_provider_response: { event: AfterProviderResponseEvent; result: undefined };
		provider_stream_event: { event: ProviderStreamEvent; result: undefined };
	}
}

/** What a providers transport accepts beyond the kernel's request (P77a: moved from TransportRequest). */
export interface ProviderRequest extends TransportRequest {
	headers?: Record<string, string | null>;
	onPayload?: (payload: unknown) => Promise<unknown>;
	onResponse?: (response: { status: number; headers: Record<string, string> }) => Promise<void>;
	onStreamEvent?: (data: unknown) => void;
}
/** A transport that honors ProviderRequest's fields (the four built-in protocols do). */
export type ProviderTransport = ChatTransport & { supportsHeaders?: boolean; supportsProviderEvents?: boolean };

export interface ProviderEvents {
	/** Defines the four events (P71 defineEvent, names unchanged). Load it into the agent's registry. */
	readonly extension: Extension;
	/**
	 * The agent's transport with the four events bridged: for each request, before_provider_headers
	 * handlers build the header changes, the other handlers become onPayload/onResponse/onStreamEvent.
	 * `context` builds the agent's extension context lazily (handlers get it, as now).
	 * No handlers: the request passes through untouched.
	 */
	wrap(transport: ChatTransport, context: () => ExtensionContext): ChatTransport;
}
export function createProviderEvents(): ProviderEvents;
/** The transport under a wrap() (or the transport itself): a child agent's requests skip the parent's handlers. */
export function unwrapProviderEvents(transport: ChatTransport): ChatTransport;
```

- 事件类型 `BeforeProviderHeadersEvent`、`BeforeProviderRequestEvent`、`BeforeProviderRequestEventResult`、`AfterProviderResponseEvent`、`ProviderStreamEvent` 原样从内核 `extension-events.ts` 搬过来，名字和字段不变。
- 派发规则原样搬过来（内核 `extensions.ts` 906–972 行）：
  - 请求头处理器按注册顺序原地改一个对象，出错往外抛；
  - payload 处理器链式替换，非 undefined 的返回值替换请求体，出错往外抛；
  - `after_provider_response` 逐个等待；
  - `provider_stream_event` 不等待，出错进注册表的 error sink；
  - 派发经 `registry.channel(event)`。
- `provider_stream_event` 的 `model` 取 `request.model`；`provider`/`api` 取 `context().modelInfo` 的覆盖值，没有就取被包 transport 的标签。
- 有处理器但被包的 transport 没声明 `supportsHeaders`/`supportsProviderEvents`：照旧报 `TauError("unsupported", …)`，文字不变。报错的位置变了，见"行为变化"。
- 包装后的 transport 继承被包 transport 的 `provider`、`api` 标签。`fallback.ts`、`prompt-shim.ts` 转发两个 supports 标志的代码改成用 `ProviderTransport` 类型。

### 计价（`@yophon/tau-providers`，新文件 `src/pricing.ts`）

```ts
/** Host-supplied unit prices, USD per million tokens (moved from the kernel's messages.ts, unchanged). */
export interface ModelPricing { inputPerMTok: number; outputPerMTok: number; cacheReadPerMTok?: number; cacheWritePerMTok?: number }
export function computeUsageCost(usage: Usage, pricing: ModelPricing): UsageCost;
/**
 * The transport with `usage.cost` filled on each reply's response_end, from the prices of the model that
 * answered (`message.model`). A function prices each model separately; undefined leaves the cost at
 * zero ("unknown", D19-3). Everything else passes through.
 */
export function withPricing(
	transport: ChatTransport,
	pricing: ModelPricing | ((model: string) => ModelPricing | undefined),
): ChatTransport;
```

- 内核删掉 `turn-stream.ts` 里填 cost 的两行，以及 `appendUsage`、`appendCompaction`、分支摘要（`navigation.ts:162`）里按价格表重算 cost 的地方，改成**照写调用方给的 usage**。这些 usage 都来自经过 transport 的回复：`/btw`、会话标题、`/handoff` 走 `agent.transport`；压缩和分支摘要走 ext-compaction 的摘要通道。所以宿主把 transport 包上 `withPricing` 以后，usage 写进来时 cost 已经算好了。
- `AgentInternals.priced`、`pricingFor` 删掉。`getSessionUsage()` 照旧把各条目的 cost 加起来。
- 包装的顺序：`createProviderEvents().wrap(withPricing(base, pricing), ctx)`，计价在内层。这样子 Agent 拆掉事件那层以后，用的仍是带计价的通道（见设计选择 3）。

### 工具结果的图片（`@yophon/tau-tools`，新文件 `src/tool-result-images.ts`）

```ts
/** Moved from the kernel (P43, pi normalizeToolResultImages), unchanged. */
export function normalizeToolResultImages(content: (TextContent | ImageContent)[], images: ImageProcessor): Promise<(TextContent | ImageContent)[]>;
/**
 * Converts and shrinks the images tool results carry before they are logged (P43; P77a: an extension).
 * message_end of a toolResult message: after every tool_result handler, however late it was loaded.
 * tool_result of a nested call (parentToolCallId set): the result the calling tool gets back.
 */
export function createToolResultImages(images: ImageProcessor): Extension;
```

- 内核删掉 `tool-result-images.ts`、`AgentOptions.imageProcessor`、`ToolBatchRunner` 的 `images` 和归一那几行（`tool-batch.ts` 504–508）。
- `ImageProcessor`、`ProcessedImage` 这两个接口留在内核 `capabilities.ts`：它们和 `FileSystem`、`Shell` 一样是宿主能力契约，tools 的 `read`、CLI 的 `@file`、host-node 的实现都用。整个 `capabilities.ts` 留不留在内核不在本阶段，见"范围外"。
- 内核配套的一处改动：`commitToolResult` 交给宿主的 `tool_result` AgentEvent，`content`、`details`、`isError` 取写进会话的那条消息，也就是经过 `message_end` 处理器之后的。这和 `assistant_message` 事件现在的做法一致：它带的就是 `runMessageEnd` 之后的消息。不改的话，宿主（`--json`、hub、TUI）看到的会是没缩过的原图。

## 使用方的改动（以 P75/P76 落地后的代码为准）

- **CLI**：
  - `endpoint.ts` 的 `endpointTransport` 产出的通道包上 `withPricing`（价格来自 `createPricing`）。
  - 凡是交给 Agent 的通道都再包一层 `createProviderEvents().wrap(…, () => agent.extensionContext())`：主通道、`setModel` 换的通道、压缩的摘要模型通道 `summaryModel.transport`、P76 之后的备用路由。`provider-events` 扩展放进注册表。
  - 子 Agent 的工厂（`childAgents().createAgent`）把子 Agent 的 transport 换成 `unwrapProviderEvents(…)`，保持"子 Agent 的请求不跑父 Agent 的 provider 处理器"这个现状。
  - `createToolResultImages(imageProcessor)` 放进内置扩展，排在 `message_end` 观察者（JSON 事件流等）之前（P74 定的"压缩扩展排第一"之后）。
  - `args.ts`、`main.ts` 的 `ModelPricing` 改从 providers 引。
- **ext-compaction**：代码不改。摘要通道（`control.ts` 114 行）以前从 `nextRequest()` 拿请求头和回调，现在这些由宿主包好的通道自己加上。注释和 `control.test.ts` 里请求头那条用例改成经 `wrap`。
- **ext-subagents**：去掉 `ChildParent.pricing`、`imageProcessor`。子 Agent 共用父 Agent 带计价的通道；图片扩展由宿主给子 Agent 的注册表加（CLI 的工厂里做，行为不变）。
- **providers**：新增 `provider-events.ts`、`pricing.ts`。四个协议文件、`fallback.ts`、`prompt-shim.ts`、`completion.ts` 原来引内核的那几个字段，换成 `ProviderRequest`/`ProviderTransport`。
- **tools**：新增 `tool-result-images.ts`。
- **host-node**：`NodeImageProcessor` 实现的仍是内核的 `ImageProcessor`，不用改。

## 数据/格式

会话格式不变：`usage.cost` 字段和 `UsageCost` 形状不变，不新增条目类型。

## 行为变化（要用户知道的）

1. **请求头处理器出错、以及"有处理器但通道不支持"的报错，改成这次请求失败**：会话里记一条 `stopReason: "error"` 的回复，`errorMessage` 是原来的文字，这次运行以 error 结束。以前是 `prompt()` 直接抛异常。payload 处理器出错以前就是这样（它在 transport 里面跑），现在四个事件的出错路径一致了。只有扩展有 bug 时才会碰到。
2. **用单独摘要模型做压缩时，摘要的 cost 按摘要模型的价格算**：以前 `appendCompaction` 一律按 Agent 当前模型的价格算。CLI 里 `--pricing` 只管启动模型，所以摘要模型在 models.json 里配了价格就按那个算，没配就是 0（"未知"，D19-3），以前会被错算成主模型的价格。不用摘要模型时没有变化。
3. **摘要模型请求的 `provider_stream_event`**：`provider`/`api` 标签以前一律是 Agent 的，现在是摘要模型通道自己的（Agent 的 `ModelInfo` 有覆盖时仍用覆盖值）。
4. **`tool_result` AgentEvent 带的是写进会话的那份结果**：经 `message_end` 处理器改过的工具结果，现在宿主看到的也是改过的。和 `assistant_message` 事件一致。
5. **第三方宿主要自己装**：要 provider 事件，就装 `createProviderEvents()` 并包通道；要算钱，就包 `withPricing`；要缩图，就注册 `createToolResultImages`。不装就没有，和不传 `pricing`/`imageProcessor` 时一样。CLI 全都装了，用户看到的不变。

## 范围内

- 内核、providers、tools、ext-subagents、ext-compaction（测试和注释）、CLI：见上。
- 测试：
  - 内核 `p40.test.ts` 的 provider 事件用例、`p73.test.ts` 的请求头用例搬进 providers，经 `createProviderEvents` 和真 Agent 跑，断言不改，只改装配。
  - 内核涉及计价的 3 个测试文件、涉及图片的 1 个，按归属搬走或改装配；providers 2 个、ext-compaction 2 个、ext-subagents 2 个、CLI 1 个跟着改装配。
  - 内核新增 `p77a.test.ts`：`tool_result` 事件带 `message_end` 之后的内容；没有计价时 cost 照写调用方给的值；`TransportRequest` 上不再有协议字段（类型测试）。
- 文档：architecture（代码地图、transport 一节）、decisions（D77a；D19-3、D71 里"provider 事件的桥留内核"、P40d 的相关措辞跟着改）、roadmap、CHANGELOG、README（包表）。

## 范围外（明确不做，防蔓延）

- P76 的范围：重试、退避、备用模型链、错误分类、`auto_retry_start/end`。备用路由的通道怎么包，以 P76 落地后的代码为准。
- 界面契约：P77b。
- `capabilities.ts` 里的宿主能力契约（`FileSystem`、`Shell`、`ImageProcessor` 等）留不留在内核：本阶段不动，可以作为下一轮的候选。
- 改四个 provider 事件的名字、字段、派发语义。
- 装配包：不在本阶段。本阶段新增的三条接线规则（包装顺序、图片扩展的位置、子 Agent 拆事件层）记进装配包的待办。
- gopan、tau-freehand 两个仓库不改。

## 验收清单

- [x] 内核源码（注释除外）grep 不到：`before_provider_`、`after_provider_response`、`provider_stream_event`、`supportsHeaders`、`supportsProviderEvents`、`onPayload`、`onResponse`、`onStreamEvent`、`ModelPricing`、`computeUsageCost`、`pricing`、`imageProcessor`、`normalizeToolResultImages`。
- [x] **provider 事件，验修改真的生效**（mock HTTP 服务器，openai-compat、anthropic、openai-responses、google 四个协议各跑一遍，断言**服务器收到的内容**）：
  - `before_provider_request` 返回的新请求体、原地改的字段，确实出现在服务器收到的 body 里；两个处理器链式生效（第二个看到第一个的结果）。
  - `before_provider_headers` 加的、替换的头出现在服务器收到的请求头里，设成 null 的头被删掉（大小写不敏感），并且排在通道自己配置的头之后。
  - `after_provider_response` 拿到的状态码和响应头和服务器发的一致，而且在读流之前被等待完。
  - `provider_stream_event` 的 `data` 是服务器发的原始事件，`provider`/`api`/`model` 标签和改前一致。
- [x] **provider 事件，顺序和中止语义不变**：
  - 触发顺序：`message_start` → `before_provider_headers` → `before_provider_request` → `after_provider_response` → `provider_stream_event`…；同一事件的多个处理器按注册顺序。
  - 请求头处理器运行中中止：不发请求，这一轮以 aborted 结束；流读到一半中止：和改前一样以 aborted 结束，后续 stream 事件不再派发。
  - `provider_stream_event` 处理器抛错进 error sink，流照常读完。
  - 有处理器而通道不支持：这次请求失败，错误文字含 `supportsProviderEvents`/`supportsHeaders`（行为变化 1）。
  - 没有处理器时，请求原样透传（和不包时逐字节相同）。
- [x] provider 事件覆盖到的请求：
  - 主循环、`/btw`、会话标题、`/handoff`；
  - 压缩和分支摘要：不带摘要模型时走 Agent 的通道，带摘要模型时走 CLI 包好的摘要通道；
  - 子 Agent 的请求**不**跑父 Agent 的处理器（和改前一样）。
  - （核对方式：主循环、经 `agent.transport` 的请求、压缩摘要和摘要模型、子 Agent 有测试或 e2e；会话标题、`/handoff` 也用 `agent.transport`，分支摘要和压缩走同一段 `summarizer` 代码，没单独跑。）
- [x] 计价：同一套 mock 回复，改前改后 `getSessionUsage()` 和每条 `usage`、`compaction`、分支摘要条目的 cost 相同（行为变化 2 那种情况单列断言）；模型没价格时 cost 为 0；`--pricing` 的 e2e 显示不变；子 Agent 的 cost 照算。（核对方式：基线用 models.json 的价格比对 `--json`/REPL 的 cost 和会话条目；`--pricing` 走的 `createPricing` 没改，换成 `withPricing` 后由单测覆盖，没单独跑 e2e；分支摘要条目没单独比对。）
- [x] 图片：
  - MCP/扩展工具返回超限图片时，写进会话的和 `tool_result` AgentEvent 里的都是缩过的。
  - 项目扩展（`registry.add` 后加载）的 tool_result 处理器加的图片也被缩。
  - `ctx.executeTool` 嵌套调用拿回的图片被缩。
  - 处理器处理不了时保留原图；没注册扩展时原样记录。
- [x] 数字记入实施记录。
- [x] DoD 通用项（见 development.md）。

## 决策（实现后记入 decisions.md）

- D77a：内核没有协议回调、计价、图片编解码的概念。
  - provider 事件的桥是 `@yophon/tau-providers` 的 transport 包装（`createProviderEvents`），事件原名由它 `defineEvent`；请求头、请求体、响应、原始流事件的字段属于 providers 的 `ProviderRequest`。
  - 计价是 providers 的 `withPricing`，内核只记录和累加 usage。
  - 工具结果的图片归一是 `@yophon/tau-tools` 的扩展。
  - 取代 D71 里"provider 事件的桥留内核"的部分，以及 D19-3 里"内核按宿主价格表填 cost"的说法。"不编造价格、没价格就是 0"的原则不变，随计价移到 providers。

## 设计选择（按推荐定，2026-12-11 用户「可以，按你的推荐来」）

1. **桥怎么拿到扩展上下文**。按推荐定：每个 Agent 包一次，`wrap(transport, () => agent.extensionContext())`，宿主在建 Agent 时接上（和 P73 子代理扩展"事后交给 Agent"同一个路数）。不选：内核往 `TransportRequest` 里塞扩展上下文，那会让协议层依赖扩展系统，等于把桥换个地方留在内核。
2. **`TransportRequest` 的四个协议字段和两个 supports 标志也搬走**。按推荐定：搬进 providers 的 `ProviderRequest`/`ProviderTransport`。内核从此不再有 HTTP 头、请求体这些协议概念。代价是第三方自写的通道要从 providers 引这两个类型。
3. **子 Agent 的请求跑不跑父 Agent 的 provider 处理器**。按推荐定：保持现状，不跑。CLI 的子 Agent 工厂用 `unwrapProviderEvents` 拆掉事件那层。计价在内层，子 Agent 照样算钱。要改成"子 Agent 也跑"是另一个决定，不在这次搬家里做。
4. **计价的形状**。按推荐定：providers 里的 transport 包装，在 `response_end` 填 cost。所有 usage 都出自 transport 的回复，在出口算一次就够，`appendUsage`、`appendCompaction` 不用知道价格。不选：挂 `message_end` 的扩展，因为 usage 条目、压缩条目不经过 `message_end`，会漏。
5. **图片扩展挂哪个钩子**。按推荐定：顶层工具结果挂 `message_end`（只处理 `role: "toolResult"`），嵌套调用挂 `tool_result`（只处理带 `parentToolCallId` 的）。`message_end` 在所有 `tool_result` 处理器之后触发，不依赖加载顺序；只挂 `tool_result` 的话，图片扩展必须是最后一个处理器，而 CLI 的项目扩展是 `registry.add` 后加的，它们加的图片会漏掉。配套的内核改动见上文"工具结果的图片"一节（`tool_result` 事件带写进会话的那份）。
6. **`ImageProcessor`/`ProcessedImage` 契约留内核**。按推荐定：它们属于宿主能力契约（和 `FileSystem`、`Shell` 一类），本阶段只搬"拿它去处理工具结果"的策略。能力契约整体去留见"范围外"。

## 风险与开放问题

- **宿主漏装就悄悄没了**：provider 事件、计价、图片归一，宿主不装都不会报错。CLI 每个建 Agent、换通道的地方都要装，验收清单逐一覆盖。另外加一道防线：provider-events 扩展在 `agent_start` 时检查，已经注册了处理器、但 `wrap` 从没被调用过，就经 `reportError` 报出来。
- **声明合并的可见性**：扩展包要 `import type` 过 providers，四个事件的类型才可见。单独编译某个扩展包时漏了会报类型错，不会有运行时问题。
- **P76 交叉**：备用路由的每条通道都要包计价和事件；P76 把错误分类交给协议包后，请求头处理器出错这类失败的错误标签要标成不可重试。以 P76 落地后的代码为准。

## 估算（未实测；基于 HEAD 5cdff94 的行数，P75/P76 的增减另算）

| | P77a |
|---|---|
| 内核源码 | 约 −300 行（桥约 190、计价约 55、图片约 60，加回约 5），少 1 个文件（`tool-result-images.ts`） |
| 内核公开导出 | −8（provider 事件类型 5、计价 2、`normalizeToolResultImages` 1），不新增导出名 |
| 只引入 `Agent` 的打包 | 约 −2.3 KB（桥约 1.2、计价约 0.4、图片和 base64 解码约 0.7） |


## 实施记录（P77a，2026-12-11）

- **内核**：`extension-events.ts` 删掉四个 provider 事件的类型和表项；`extensions.ts` 删掉它们在 `KERNEL_EVENTS` 里的名字和七个派发方法；`transport.ts` 删掉 `TransportRequest` 的 `headers`/`onPayload`/`onResponse`/`onStreamEvent` 和 `ChatTransport` 的两个 supports 标志；`agent.ts` 删掉 `pricing`/`imageProcessor` 选项、`priced`/`pricingFor`、`providerHeaders`/`providerEventHooks`，主循环和 `nextRequest()` 不再往请求里放请求头和回调，`appendUsage`/`appendCompaction` 照写 usage，`commitToolResult` 交给宿主的 `tool_result` 事件在 `message_end` 改过结果时取写进会话的那份（`loggedToolResult`，没改时原样）；`turn-stream.ts`、`navigation.ts`、`agent-internals.ts` 去掉计价，`tool-batch.ts` 去掉图片；`messages.ts` 去掉 `ModelPricing`/`computeUsageCost`；`tool-result-images.ts` 删掉。
- **providers**：新文件 `provider-events.ts`（四个事件类型原样搬来并经声明合并进 `ExtensionEventMap`；`ProviderRequest`、`ProviderTransport`；`createProviderEvents()` 的 `{ extension, wrap }`；`unwrapProviderEvents`）和 `pricing.ts`（`ModelPricing`、`computeUsageCost` 原样搬来，`withPricing`）；四个协议的请求类型改成 `ProviderRequest`，工厂返回 `ProviderTransport`；`prompt-shim.ts` 转发标志时用 `ProviderTransport`；index 加两组导出。
- **tools**：新文件 `tool-result-images.ts`（`normalizeToolResultImages` 原样搬来，`createToolResultImages`）。
- **ext-compaction / ext-retry**：选项函数多收一个可选的 `ctx`（读它时那个 Agent 的上下文）；ext-retry 的链转发标志时用 `ProviderTransport`。**ext-subagents**：`ParentAgentConfig` 去掉 `pricing`/`imageProcessor`，加 `childTransport`。
- **CLI**：新文件 `provider-host.ts`（`attachProviderEvents`、`agentTransport`、`withAgentTransport`、`contextTransport`）；`extension-loading.ts` 每次加载建一个 `createProviderEvents()`，扩展放在压缩之后，压缩的选项按 Agent 的上下文给摘要模型的通道包上它；`workspace.ts` 给建出的 Agent 包通道、记下它的 provider 事件，备用模型的通道按 Agent 的上下文包，子 Agent 用 `childTransport: unwrapProviderEvents`，`createToolResultImages` 放进每个注册表的最后几项（会话事件流之前）和每个子 Agent 的 `childExtensions`，`imageProcessor`/`pricing` 不再进 `AgentOptions`；`endpoint.ts` 的 `endpointTransport` 最外层套 `withPricing`，`createModelSwitch` 换出的通道同样；`main.ts` 把价格交给这两处；`headless.ts`、`server/control.ts`、`server/thread.ts` 的 `setModel` 经 `withAgentTransport`；`args.ts`、`models.ts` 的 `ModelPricing` 改从 providers 引。
- **测试**：
  - 内核新增 `p77a.test.ts`（4 个：`tool_result` 事件带 `message_end` 之后的结果；没被改时原样；回复的 cost 是通道给的；`TransportRequest`/`ChatTransport` 没有协议字段，`@ts-expect-error` 守着）。`p40.test.ts` 的 provider 事件两例、`p73.test.ts` 的请求头部分搬走；`p73` 的 `appendUsage`、`p74` 的 `appendCompaction` 改断言"照写"；`p43.test.ts` 的图片两例搬走；`pricing.test.ts` 搬到 providers（断言不改，装配改成 `withPricing`）。
  - providers 新增 `p77a.test.ts`（18 个）：真 HTTP 服务器上四个协议各一例，断言服务器收到的请求体（第一个处理器换的新体、第二个处理器原地改的字段）、请求头（加的、替换配置头的、null 大小写不敏感地删掉配置头的）、`after_provider_response` 的状态和响应头且在读流之前等完、原始流事件和标签、整体顺序 `message_start → headers → request → response → stream`；没有处理器时原样透传（同一个请求对象）；请求头处理器运行中中止不发请求、以 aborted 结束；流读到一半中止后不再派发流事件；流事件处理器抛错进错误出口、流照常读完；有处理器而通道不支持时请求失败、文字含 `supportsHeaders`/`supportsProviderEvents`、分类为不可重试；请求头处理器抛错时请求失败、文字不变、不发请求；通道抛的错原样传出（`turn_end.failure` 是同一个对象，`failureInfo` 还在，有无处理器都一样）；经 `agent.transport` 发的请求（/btw 的做法）带上请求头；`unwrapProviderEvents`；用 `childTransport: unwrapProviderEvents` 建的子 Agent 不跑父 Agent 的请求头处理器、照样按价格算钱；注册了处理器而没包通道时 `agent_start` 报一次；P40d 原例（假 Platform）；`withPricing` 按回答的模型定价、保留标签和标志、在事件层里面。`wire-strict.test.ts` 的请求头一例（含压缩的摘要请求）改装配，没声明支持的那半改断言"这次请求失败"（行为变化 1），计价一例改用 `withPricing`。
  - tools 新增 `p77a.test.ts`（6 个：`normalizeToolResultImages` 原例；Agent 原例改装配；后加载的处理器加的图片在 `message_end` 被缩、`tool_result` 事件和写进会话的一致；每张图只处理一次；嵌套调用的调用方拿到缩过的；`structuredContent` 不丢）。
  - ext-compaction 的 `control.test.ts` 请求头一例改成 Agent 通道和摘要路线都经 `wrap`（断言不改），`usage.test.ts` 改用 `withPricing`；ext-subagents 的 `p73.test.ts` 去掉 `pricing`/`imageProcessor`，加 `childTransport` 一例。
- **数字**（esbuild `platform: "neutral"`、minify、`target: es2022`，未 gzip；同一脚本在 `0708607` 上量出 8,348 / 28 / 257 / 56.8 KB，和 P76 记录一致）：`packages/kernel/src` 8,348 → 8,052 行（28 → 27 个文件）；公开导出 257 → 249（−8，和估算一致）；只引入 `Agent` 的打包 56.8 → 54.1 KB（估算约 −2.3 KB）。
- **输出基线**（脚本在临时目录，不入库）：改动前在 `0708607` 上录 7 个场景——一个 `-e` 扩展订阅四个事件、两个请求头处理器（加头、删 models.json 配置的头、替换）、两个 payload 处理器（换体、原地改），记录事件顺序、标签和服务器收到的请求头与请求体；models.json 给模型价格。四个协议各跑 `--json`，openai 另跑 REPL；再加一个工具返回 2100×8 的 PNG、扩展的 `tool_result` 处理器再加一张 2200×6 的（`--json` 和 REPL）。时间戳、id、端口、临时路径、耗时、运行日志里的 pid 和条目 id 归一化后，改动后逐文件比对，7 个全部一致（含 cost、缩过的图片、`message_start`/`message_end` 里的图片和提示文字）。
- **e2e**（真 CLI，mock 模型，临时 HOME，脚本不入库）：`--mode rpc` 下 `set_model` 换到另一个供应商，新供应商收到改过的请求体和请求头，流事件标签跟着换成 `pb/…/mb`，两次回复各按自己模型的价格（2、4）；`--fallback-model` 在 503 用完重试后接手，备用服务器收到改过的请求体和请求头，回复按备用模型的价格（6）；`compaction.model` 设成另一个模型后 `/compact`，摘要服务器收到改过的请求体和请求头，压缩条目的 cost 按摘要模型的价格算（2.4，旧代码会按主模型算成 22，行为变化 2）。
- **DoD**：`npm run check` 通过（biome、类型、纯度、结构、依赖钉版本、shrinkwrap）。`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:quickjs:mcp`（退出码 0，没碰到技术债 #40）、`smoke:web` 通过。`npm test` 1616 个：1608 过、4 跳过、4 失败——全是 TUI 的等待超时（技术债 #41：todo-memory 2、tui-p55 2）；这 2 个文件单独重跑全部通过（10 + 5）。
- **和规格书的出入**：
  1. **图片扩展顶层结果也在 `tool_result` 里先缩**，`message_end` 兜底。只挂 `message_end` 的话，`message_start`（`--json` 的 `message_start` 记录、常驻服务的条目）会看到没缩的原图，和改前不一致。所以 `tool_result` 处理器对所有调用都缩，CLI 把扩展排在 `tool_result` 处理器之后（每个注册表的最后几项里、会话事件流之前，不在"内置扩展里压缩之后"）；后加载的处理器加进来的图片由 `message_end` 缩，每张图用模块级 `WeakSet` 记着只处理一次（父 Agent 的处理器经子 Agent 的守卫跑到时也不重复）。
  2. **ext-compaction、ext-retry 的选项函数多收一个 `ctx`**（规格书说 ext-compaction 代码不改）。摘要模型、备用模型的通道要包上"正在压缩/换模型的那个 Agent"的 provider 事件；CLI 里同一个注册表会给常驻服务的多个线程共用，按注册表记"最近的 Agent"会认错，所以由这两个包在读选项时把当时的上下文交给宿主。可选参数，旧写法照常。
  3. **子 Agent 拆事件层经 ext-subagents 的新选项 `childTransport`**：规格书写的是 CLI 的子 Agent 工厂换 transport，但工厂是 ext-subagents 的 `childAgents()`，所以给 `ParentAgentConfig` 加一个从父通道取子通道的函数，CLI 传 `unwrapProviderEvents`。
  4. **`provider-events.ts` 用带类型转换的 `define` 定义事件**：内核的测试工程看不到对 `@yophon/tau-kernel` 的 `ExtensionEventMap` 声明合并，而内核测试经 `compat.ts` 引了 providers 的 index。记为技术债 #42。
  5. **错误标签**：请求头处理器抛的错、"通道不支持"的错标成不可重试、非溢出（这两种以前从 `prompt()` 抛出，从不重试）；payload 和响应处理器抛的错照旧原样（以前就在通道里，按文字分类），没有一起标。
  6. **备用模型请求的流事件 `model`** 取请求里的模型，也就是备用模型的；以前内核填的是 Agent 当前的模型。`provider`/`api` 照旧取 Agent 的 `ModelInfo` 覆盖值，CLI 里看不到行为变化 3（CLI 给 Agent 的 `ModelInfo` 总带标签；摘要模型请求的标签改前改后都是 `main/…/small` 这种）。
  7. **"注册了处理器却没包通道"的提示**经 provider 事件的通道 `guarded` 送进注册表的错误出口（扩展拿不到 `reportError`），事件名是第一个有订阅的 provider 事件；没装错误出口时不报。
  8. **计价在 CLI 的位置**：`endpointTransport` 的最外层（prompt shim 之外），启动、`/model`、摘要模型、备用模型的通道都经它，一处覆盖；事件层由工作区包在外面。
- **提交与 CI**：提交 `5e2192e`（硬规则 6）已推送；CI run 48784178728 全绿：gate（ubuntu node 22、ubuntu node 24、windows node 22）、dialects（真端点）、smoke。
- **嵌入方**（只写影响，不改）：gopan 同步时要 provider 事件、计价、缩图就分别装 `createProviderEvents()` 并包通道、包 `withPricing`、注册 `createToolResultImages`；tau-freehand 不用这三样，类型检查不受影响（它的 `run.ts` 不引这些名字）。

---

# P77b：界面契约搬出内核（方案 B）

## 目标

整个界面契约搬去 `@yophon/tau-host-ext`：

- 搬走的：`UiCapability`、`UiDialogOptions`、`ui-form.ts` 全部 13 个导出、`AgentOptions.ui`、`Agent.setUi`、`ExtensionContext.ui`、`HostExtensionPoints.decorateUi`、`registry.decorateUi`。
- 内核加一个不懂界面的通用口子：宿主往扩展上下文里加成员（`AgentOptions.hostContext`、`Agent.setHostContext`）。`ctx.ui` 改由 host-ext 经这个口子交给扩展。
- 命令返回的文字改经宿主动作 `commandOutput` 交给宿主显示，内核不再调 `ui.notify`。这是过渡：P78 把斜杠命令的解析和分发整段搬到宿主时，`commandOutput` 一起拿掉。

做完后，内核里不再有对话框、表单的概念。

## 接口草案

内核（`agent.ts`、`extension-types.ts`）：

```ts
export interface AgentOptions {
	// …
	/**
	 * Members a host adds to every ExtensionContext this agent builds (P77b, D77b). The kernel only passes
	 * them on. `ctx` builds the context being made, lazily (a member may need it, e.g. to dispatch an
	 * event around a dialog). A member named like a kernel member is a TauError("invalid_argument").
	 */
	hostContext?: (ctx: () => ExtensionContext) => object;
}
class Agent {
	/** Replace the host members (was setUi): the next extension context has them. */
	setHostContext(hostContext: AgentOptions["hostContext"]): void;
}
export interface ExtensionHostActions {
	// …
	/** Text a command named by sendUserMessage returned, for the host to show (P77b: was ui.notify; leaves with P78). */
	commandOutput?(text: string, command: string): void;
}
```

host-ext：

```ts
declare module "@yophon/tau-kernel" {
	interface ExtensionContext {
		/** The host's dialogs (P77b: moved from the kernel; supplied through AgentOptions.hostContext). */
		ui?: UiCapability;
	}
}
export interface UiDialogOptions { signal?: TauAbortSignal; timeout?: number }      // moved, unchanged
export interface UiCapability { confirm; input; select; notify; editor?; selectMany?; form? } // moved, unchanged
export interface HostUi extends UiCapability { addAutocompleteProvider?(…): void } // unchanged
// ui-form.ts moved whole: UiFormOption, UiFormValue, UiFormField, UiForm, UiFormResult, hasFormValue,
// formFieldError, formErrors, initialFormValues, parseFormText, formValueText, formFieldTitle, askFormStepByStep
/**
 * The hostContext that hands extensions `ui` (P77b). With a UiHost, prompts that wait for the user are
 * bracketed by ui_prompt_start / ui_prompt_end (P40d; was HostExtensionPoints.decorateUi).
 */
export function hostUiContext(ui: UiCapability | undefined, host?: UiHost): AgentOptions["hostContext"];
```

- `ExtensionToolContext` 继承 `ExtensionContext`，工具的 `execute` 拿到的上下文同样有宿主成员（CLI 的 `ask_user` 靠它）。
- 子 Agent：ext-subagents 的 `childAgentOptions` 把 `ui` 换成 `hostContext`，原样传给子 Agent。ext-subagents 从此不认识界面。
- 读 `ctx.ui` 的包（ext-loop-detection、ext-mcp-http、ext-memory、ext-resources、ext-subagents、P75 之后的 tau-permissions、CLI）在 `package.json` 里加 `@yophon/tau-host-ext` 依赖，用 `import type` 拿到上面的声明合并。只引类型，不进打包。
- **表单类型归 host-ext 的理由**：看"谁定义这个契约"，而不是"表单算不算 UI"。
  - `UiCapability.form` 是 tau 自己的对话框契约：CLI 的 TUI、常驻服务、RPC、ACP 都实现它；ext-mcp-http 只是把 MCP 的 `requestedSchema` 转成它。
  - 所以 `UiForm` 及其校验、`askFormStepByStep` 跟 `UiCapability` 一起放 host-ext。
  - MCP 到 `UiForm` 的转换（`elicitationForm`、`toField`）留在 ext-mcp-http，它只引 host-ext 的类型。protocol、web 两个包里的表单类型和函数也改从 host-ext 引。

## 使用方的改动（以 P75/P76/P77a 落地后的代码为准）

- **CLI**：
  - `ui` 改为 `hostContext: hostUiContext(ui, uiHostOf(registry))`；常驻服务每个线程、RPC、ACP 同样处理。
  - 挂宿主动作 `commandOutput: (text) => ui?.notify(text, "info")`。
  - 15 个引 `UiCapability` 的源文件、6 个引表单的源文件改从 host-ext 引。
- **ext-subagents**：去掉 `ChildParent.ui`，加 `hostContext`。
- **ext-mcp-http、ext-loop-detection、ext-memory、ext-resources、tau-permissions**：类型改从 host-ext 引，逻辑不改。
- **protocol、web**：表单类型和函数改从 host-ext 引。
- **host-ext**：收下 `ui-form.ts` 和 `UiCapability`，`decorateUi` 改成 `hostUiContext` 里的私有装饰。

## 数据/格式

会话格式不变。hub、RPC、ACP 的线上字段（`ui/request`，含表单）不变。

## 行为变化（要用户知道的）

1. **第三方宿主要自己装**：要给扩展对话框，就传 `hostContext: hostUiContext(ui)`（原来是 `ui`）；要显示命令输出，就挂 `commandOutput`。不装就没有，和现在不传 `ui` 时一样。CLI 全都装了，用户看到的不变。
2. 其余没有用户可见的变化：对话框、表单、`ui_prompt_start/end` 的触发都照旧。

## 范围内

- 内核、host-ext、ext-subagents、ext-mcp-http、ext-loop-detection、ext-memory、ext-resources、tau-permissions、protocol、web、CLI：见上。
- **项目信任搬出内核**（P75 没做的那项，2026-12-11 协调方加入本阶段）：内核删掉 `AgentOptions.isProjectTrusted` 和 `ctx.isProjectTrusted`（内核只是把宿主的判断原样透传给扩展）；宿主经 `hostContext` 把"信不信任项目"交给扩展（成员名不变，扩展里 `ctx.isProjectTrusted?.()` 的写法照旧，类型用声明合并补上）；读它的 ext-resources、ext-subagents 跟着改。P75 没做，正是因为缺"宿主往 `ctx` 上加运行时成员"的机制，`hostContext` 就是这个机制（P75 规格书"项目信任"一节）。实施时以 P77a 落地后的代码为准核对使用方。
- 测试：
  - 内核涉及 UI 的 3 个测试文件，按归属搬走或改装配；
  - 项目信任：受信任与不受信任两种情况下，ext-resources 读项目资源、ext-subagents 读项目 agent 定义的行为照旧（现有断言不改）；没给 `hostContext` 时扩展看到的是"不信任"或"未提供"，和现在没给 `isProjectTrusted` 时一样；
  - 内核新增 `host-context.test.ts`：`hostContext` 成员出现在事件处理器、命令、工具的上下文里，`setHostContext` 对下一个上下文生效，和内核成员重名报错；`commandOutput` 收到命令文字；
  - CLI 24 个、host-ext 1 个、其他包各 1 个涉及 UI 的测试只改 import 和装配，断言不改。
- 文档：architecture（扩展上下文一节、能力表）、decisions（D77b；D71 里"`UiCapability`、`ui-form` 留内核"的措辞跟着改）、roadmap、CHANGELOG、README（包表）。

## 范围外（明确不做，防蔓延）

- **斜杠命令的解析和分发**（内核现在在 `agent.ts` 479 行 `commandOf`、950 行 `runSentCommand` 里做）：归 P78（`phase-78-commands-navigation-out.md`，和 `/tree` 导航策略一起）。本阶段只把 `runSentCommand` 里的 `ui.notify` 换成宿主动作 `commandOutput`；**`commandOutput` 在 P78 一起拿掉**。
- 改 `UiCapability` 的成员；改表单字段类型；改 hub/RPC/ACP 的线上格式。
- gopan、tau-freehand 两个仓库不改。

## 验收清单

- [x] 内核源码（注释除外）grep 不到：`UiCapability`、`UiDialogOptions`、`UiForm`、`decorateUi`、`setUi`、`ctx.ui`、`.notify(`。
- [x] host-ext 收下的表单用例断言不改。
- [x] `hostUiContext` 带 UiHost 时，对话框前后发 `ui_prompt_start/end`；`notify` 不发。
- [x] ext-mcp-http 的表单 elicitation 在 TUI、RPC、常驻服务（`ui/request` 往返）三种模式下照旧。
- [x] `ask_user`、`/memory` 的编辑器、`/subagents` 的选择、权限扩展没有 `ask` 时的 `ctx.ui.confirm` 都照旧。
- [x] 子 Agent 的扩展拿到父 Agent 的 `ui`。
- [x] 内核源码（注释除外）grep 不到 `isProjectTrusted`；项目信任经 `hostContext` 交给扩展，CLI 的信任提示和项目资源加载照旧。
- [x] 扩展用 `sendUserMessage("/cmd", { expandPromptTemplates: true })` 触发的命令返回文字，CLI 照旧显示成 info 通知。
- [x] 数字记入实施记录。
- [x] DoD 通用项（见 development.md）。

## 决策（实现后记入 decisions.md）

- D77b：内核没有界面的概念。对话框和表单的契约在 `@yophon/tau-host-ext`；内核只提供"宿主往扩展上下文里加成员"的通用口子（`hostContext`），以及把命令输出交给宿主的动作 `commandOutput`（过渡，P78 拿掉）。取代 D71 里"`UiCapability`、`ui-form` 留内核"的部分。

## 设计选择（按推荐定，2026-12-11 用户「可以，按你的推荐来」）

1. **`ctx.ui` 由谁、在哪一层交给扩展**。按推荐定：内核加 `AgentOptions.hostContext`，按 Agent 给。不选 P71 的 `HostExtensionPoints`：那是按注册表给的，而子 Agent 用的是 ext-subagents 另建的守卫注册表，会丢掉 `ui`；hub 每个线程的界面也不同。`hostContext` 是通用口子，内核不知道里面是什么。
2. **`ctx.ui` 的类型**。按推荐定：host-ext 用声明合并给 `ExtensionContext` 补 `ui?`，和 P75 给 `Tool` 补 `risk` 的做法一样。扩展里 `ctx.ui?.confirm(…)` 的写法一个字不用改。
3. **命令输出**。按推荐定：宿主动作 `commandOutput(text, command)`。`runSentCommand` 不在生成器里，没法 yield AgentEvent；用宿主动作，到 P78 命令分发整段搬到宿主时一起拿掉。没挂这个动作的宿主收不到输出，和现在没有 UI 的宿主一样。
4. **表单类型放哪**。按推荐定：host-ext。理由见上文"表单类型归 host-ext 的理由"：看谁定义契约。

## 风险与开放问题

- **宿主漏装**：不传 `hostContext`，扩展就没有 `ui`，不会报错（和现在不传 `ui` 一样）。CLI 每个建 Agent 的地方（含常驻服务的线程、RPC、ACP、子代理）都要装，验收清单覆盖。
- **声明合并的可见性**：扩展包要 `import type` 过 host-ext，`ctx.ui` 的类型才可见。单独编译某个扩展包时漏了会报类型错，不会有运行时问题。
- **P75 交叉**：P75 的权限扩展没有 `ask` 时走 `ctx.ui.confirm`，P77b 之后这个 `ui` 来自 `hostContext`，行为一致。
- **P78 交叉**：`commandOutput` 是给 P78 留的过渡口子，P78 的规格书要把它列进删除项。

## 估算（未实测；基于 HEAD 5cdff94 的行数，P75/P76/P77a 的增减另算）

| | P77b |
|---|---|
| 内核源码 | 约 −290 行（`ui-form.ts` 245、契约约 35、装饰和接线约 30，加回 `hostContext` 等约 25），少 1 个文件（`ui-form.ts`） |
| 内核公开导出 | −15（`UiCapability`、`UiDialogOptions`、表单 13），不新增导出名 |
| 只引入 `Agent` 的打包 | 约 −0.2 KB（表单本来就不进这个打包） |

## 实施记录（P77b，2026-12-11）

- **内核**：`ui-form.ts` 整个 `git mv` 到 host-ext；`extension-types.ts` 删掉 `UiDialogOptions`、`UiCapability`、`ExtensionContext.ui`/`isProjectTrusted`、`HostExtensionPoints.decorateUi`，`ExtensionHostActions` 加 `commandOutput?(text, command)`；`extensions.ts` 删掉 `decorateUi()`；`agent.ts` 删掉 `ui`/`isProjectTrusted` 选项与字段、`setUi`，加 `hostContext` 选项、`setHostContext()`——`extensionContext()` 先建内核的上下文，再把 `hostContext(() => ctx)` 返回的成员按属性描述符并上去（getter 照旧是 getter），和内核成员重名抛 `TauError("invalid_options")`；`runSentCommand` 把命令返回的文字交给 `hostAction("commandOutput")`（命令名取 `invocationName ?? name`）；`index.ts` 删掉 15 个导出。
- **host-ext**：新文件 `ui.ts`（`UiDialogOptions`、`UiCapability` 原样搬来；声明合并给 `ExtensionContext` 补 `ui?`、`isProjectTrusted?`）；`ui-form.ts`（原样，引入改成 `./ui.ts` 和内核的 `TauAbortSignal`）；`index.ts` 转出两者，`decorateUi` 从 `points` 里拿出来成为模块私有函数（一字不改），按 `points` 记在模块级 `WeakMap`，新增 `hostUiContext(ui, uiHost?)`：没有 `ui` 给空对象，没有 UiHost 或没人订阅 `ui_prompt_*` 给 `ui` 本身，否则给括上事件的那份；`package.json` 加子路径 `./ui`。
- **使用方**：
  - CLI：`workspace.ts` 建 Agent 时 `hostContext: (ctx) => ({ ...hostUiContext(spec.ui, uiHostOf(agentExtensions))(ctx), isProjectTrusted: () => projectTrusted })`，`isProjectTrusted` 选项去掉，建完在 Agent 的注册表上挂 `commandOutput: (text) => spec.ui?.notify(text, "info")`；15 个源文件的 `UiCapability`/表单引入改从 host-ext（脚本搬，biome 排序）。常驻服务的线程、RPC、ACP、TUI 都经工作区建 Agent，一处覆盖。
  - ext-subagents：`ParentAgentConfig.ui`/`isProjectTrusted` → `hostContext`，`parentAgentConfig`、`childAgentOptions` 原样转交；读项目 agent 定义的条件从 `ctx.isProjectTrusted?.() !== false` 改成 `=== true`（内核原来总给一个返回布尔的函数，两者等价；搬出后没给就是 `undefined`，要保持"不信任"）。
  - ext-mcp-http：`UiCapability`、表单类型和 `askFormStepByStep` 改从 host-ext 引（它本来就依赖 host-ext）。
  - ext-loop-detection、ext-memory、ext-resources、ext-subagents、tau-permissions、`examples/extensions/guard.ts`：加 `import type {} from "@yophon/tau-host-ext/ui"` 拿声明合并，五个包的 `package.json` 加 host-ext 依赖；逻辑不改。CLI 的 shrinkwrap 重新生成。
  - protocol、web：只有注释提到"内核的 UiForm"，改成 host-ext 的。
- **测试**：
  - 内核新增 `host-context.test.ts`（6 个）：宿主成员出现在事件处理器、命令、工具的上下文里，`ctx` 就是它并进去的那个上下文；`setHostContext` 对下一个上下文生效，不给时没有 `ui`、没有 `isProjectTrusted`；和内核成员重名报 `invalid_options`；getter 在扩展读时才取值；`commandOutput` 收到命令文字和命令名；不挂 `commandOutput` 时文字不去任何地方、不报错。
  - 内核 `p44.test.ts` 的两个表单用例搬到 host-ext 新建的 `ui-form.test.ts`（断言不改）；`host-extension-points.test.ts` 的 decorateUi 用例改写成 host-ext 的 `hostUiContext` 用例；`registry.test.ts` 的项目信任用例去掉（内核没有这个概念了，"没给就不信任"由 `host-context.test.ts` 和 ext-resources/ext-subagents 的用例守着）；`p43.test.ts` 的命令输出改用 `commandOutput` 收（断言不改）。
  - host-ext 新增 `hostUiContext` 两例（没有 UiHost、没人订阅、没有 ui 三种情况；括号事件拿到的是成员所在的那个上下文），`host-ext.test.ts` 的 P40d 用例改装配（`hostContext: hostUiContext(ui, registry.ui)`，断言不改）。
  - 其余只改 import 和装配、断言不改：ext-subagents `p73.test.ts`（`hostContext` 原样交给子 Agent，另断言子 Agent 的上下文里 `ui`、`isProjectTrusted` 就是父的）、ext-resources（信任两种情况）、ext-loop-detection、ext-mcp-http `p44`、tau-permissions（`with-permissions.ts` 把旧的 `ui` 选项转成 `hostContext`）、CLI `ask-user`、`p37`、`p44`、`p45-lsp`、`p46-worktree`；CLI 测试里自己建 Agent 的四处桩（`p56-hub`、`p57-hub`、`p58-hub`、`tui-harness.ts`）原来写的是 `...(spec.ui ? { ui: spec.ui } : {})`——展开的对象逃过了多余属性检查，类型检查不报，靠 `p44` 的输入补全用例跑出来（`ctx.ui` 没了），改成和工作区一样的 `hostContext: hostUiContext(spec.ui, uiHostOf(registry))`。
- **数字**（同一个测量脚本在 `45db295` 上量出 8,052 / 27 / 249 / 54.1 KB，和 P77a 记录一致）：`packages/kernel/src` 8,052 → 7,763 行（27 → 26 个文件）；公开导出 249 → 234（−15，和估算一致）；只引入 `Agent` 54.1 → 54.3 KB（估算约 −0.2 KB：表单本来就不进这个打包，`decorateUi` 的调用只有一行，加回来的 `hostContext` 合并、重名检查和 `commandOutput` 调用多出几十字节）。
- **输出基线**（脚本在临时目录，不入库）：改动前在 `45db295` 上录 6 个场景，归一化后改动后逐文件比对，6 个全部一致——RPC 下信任提示答"是"（模型看到项目 skill）和答"否"（看不到，stderr 照旧提示忽略）；一个 `-e` 扩展的命令依次弹 confirm/select/input/editor/selectMany/notify（RPC 的 `extension_ui_request` 原样、`ui_prompt_start/end` 括号照旧、`isProjectTrusted` 为 true），`/trigger` 经 `sendUserMessage("/echo hi there", { expandPromptTemplates: true })` 触发的命令文字照旧是 info 通知，扩展工具在执行时 `ctx.ui.confirm`；supervised 档位写文件的审批选择框；`--json` 和 REPL（没有界面）下不受信任的项目、扩展看到 `ui` 为 undefined、`isProjectTrusted` 为 false。
- **e2e**（真 CLI，mock 模型和一个 Streamable HTTP 的 MCP 服务器，临时 HOME，脚本不入库）：模型调 MCP 工具，服务器在调用的 SSE 流里发 `elicitation/create`（必填文本 + 单选），RPC 没有表单对话框，经 `askFormStepByStep` 逐项问（"Fill in/Decline"、输入、选择），服务器收到 `{"action":"accept","content":{"name":"Ada","color":"blue"}}`，模型拿到工具结果；改前（`git stash` 回到 `45db295`）改后输出逐字一致。TUI 的表单、常驻服务 `ui/request` 的表单往返、ACP 的 `elicitation/create` 由原有的 `cli/test/p44`、`p57-hub`、`p60-acp` 覆盖，断言不改、全部通过。
- **DoD**：`npm run check` 通过（biome、类型、纯度、结构、依赖钉版本、shrinkwrap）。`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:quickjs:mcp`（退出码 0，没碰到技术债 #40）、`smoke:web` 通过。`npm test` 1623 个：1614 过、4 跳过、5 失败——全是 TUI 的等待超时（技术债 #41：todo-memory 1、tui-app 2、tui-p34-view 1、tui-p55 2 个用例里的 5 个），这 4 个文件单独重跑全部通过（10 + 14 + 10 + 5）。
- **和规格书的出入**：
  1. **只读 `ctx.ui` 的包引 `@yophon/tau-host-ext/ui`**，不引 host-ext 的主入口。内核测试经 tau-permissions 引到 host-ext 时，host-ext 的 `index.ts` 在内核测试工程里有九处类型错误（技术债 #42：那个工程看不到 `ExtensionEventMap` 的声明合并）；子路径只带契约和 `ExtensionContext` 的声明合并（这一种合并在那里看得见），内核测试工程就不碰 `index.ts`。ext-mcp-http、CLI 用得多，照旧引主入口。
  2. **`hostUiContext` 总返回一个函数**（`(ctx) => { ui? }`，没有 `ui` 时给空对象），不是 `AgentOptions["hostContext"]`，宿主好把它和自己的成员合在一起（CLI 加 `isProjectTrusted`）。
  3. **重名的错误码是 `invalid_options`**：规格书写的 `invalid_argument` 内核没有。
  4. **`commandOutput` 由工作区建 Agent 时挂在它的注册表上**，和 Agent 在构造时挂自己的 `sendMessage`/`sendUserMessage` 同一个时机；同一个注册表给常驻服务的多个线程共用时，命令输出和 `sendUserMessage` 一样落到最后建的那个 Agent 的界面上（以前每个 Agent 用自己的 `ui`，而 `sendUserMessage` 本来就只认最后建的 Agent）。
  5. **子 Agent 里扩展打开的对话框现在也括上父 Agent 注册表的 `ui_prompt_start/end`**：父 Agent 的 `hostContext` 原样交给子 Agent（规格书的做法），里面的括号按父注册表的 UiHost 派发；以前子 Agent 的守卫注册表没有宿主插口，`decorateUi` 不起作用。只有订阅了 `ui_prompt_*` 的扩展看得出区别，CLI 自己不订阅。
  6. **打包大小 +0.2 KB**，估算是 −0.2 KB（见数字）。
  7. **查到一个老问题，没改（技术债 #43）**：有扩展订阅 `ui_prompt_*` 时，括号包装后的 `ui` 只有 confirm/input/select/notify/editor/selectMany，丢了 `form` 和 HostUi 的 `addAutocompleteProvider`——MCP 表单退回逐项问、扩展的输入补全加不上。P40d 起就这样，本阶段按"一字不改"搬。
- **提交与 CI**：功能提交 `11c7d31`（硬规则 6）推送后，CI run 48790815542 有两处失败：
  - `smoke`：`smoke:pack` 的 TUI 安装（`tui-consumer`）只装了内核、providers、protocol 的包，`tui/dialogs.js` 的表单函数 P77b 起从 host-ext 引，找不到包。补提交 `b819eec` 让它也装打包出来的 host-ext，本地 `smoke:pack` 通过。
  - `gate (windows-latest, node 22)`：`cli/test/p55.test.ts` 的"30 天没动的会话的检查点在启动时删掉"一例，CLI 子进程 171 ms 就以 `0xC000001D`（非法指令）退出、没有任何输出；本机连跑两次通过，ubuntu 两路也通过，记为技术债 #44。
  重跑 CI run 48792422732 全绿：gate（ubuntu node 22、ubuntu node 24、windows node 22）、dialects（真端点）、smoke。
- **嵌入方**（只写影响，不改）：gopan、tau-freehand 都不传 `ui`、`isProjectTrusted`，P77b 不影响它们（tau-freehand 对着 P77b 之后的 tau 跑了类型检查，通过）。

---

## 对嵌入方的影响（两个子阶段合起来）

- **gopan**（`dd16270`，`web/src/assistant/`）：不传 `ui`、`pricing`、`imageProcessor`，也不订阅 provider 事件（已 grep `agent.ts`、`controller.ts`、`files.ts`、`runtime.ts` 等）。P77a、P77b 都不给它的同步增加工作量；同步时照旧以当时的 tau 为准。
- **tau-freehand**（`29f639b`）：只读 `Usage.cost`（`packages/core/src/meter.ts:39`），这个类型留在内核；不传 `pricing`、`ui`、`imageProcessor`，不订阅 provider 事件，不受影响。

## 合计估算

| | P77a | P77b | 合计 |
|---|---|---|---|
| 内核源码 | 约 −300 行 | 约 −290 行 | 约 −590 行，少 2 个文件 |
| 内核公开导出 | −8 | −15 | −23 |
| 只引入 `Agent` 的打包 | 约 −2.3 KB | 约 −0.2 KB | 约 −2.5 KB |
