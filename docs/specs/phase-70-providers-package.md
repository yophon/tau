# Phase 70：模型协议搬出内核，四种协议合成独立包 `@yophon/tau-providers` 规格书

> 状态：已完成（2026-12-09）。已确认（2026-12-09）。用户：「不着急同步；其他按你建议来，开搞吧」（对象是精简内核第二轮的方案：先会话 P69、后模型协议 P70；OpenAI 兼容客户端搬出内核、四种协议合成一个包、`AgentOptions` 拆成模型信息加必传的 `transport`、备用模型链做成包里的东西、SSE 与重试分类留内核；gopan 不着急同步）；「同意」（对象是下面 9 个设计选择，包括第 1 点备用模型链用每次运行的路由工厂）。实施时按用户 2026-12-09 定下的原则（「可以个屁啊！现在根本没人用我的项目，给的东西当然没人用了」：不能拿「现在没人用」当删掉或藏起来的理由）改了一条：三个旧包的线格式转换函数与协议工具箱都从 providers 公开导出，见「形状」与「设计」3。
> 对应 roadmap 阶段：Phase 70。精简内核第二轮的第二步。决策记为 D70。
> 本稿读的是 `f8fa376` 的代码（`git show HEAD:`）。P69（会话的文件存储搬进 `@yophon/tau-sessions`）同时在实施，凡标「以 P69 落地后的代码为准」处，实施前按 P69 落地后的代码重核行号与数目。

## 目标

内核现在内置一种协议：`packages/kernel/src/openai.ts`（834 行）里混着四样东西——模型通道的接口（`ChatTransport`、`TransportRequest`、`ChatStreamEvent`）、协议工具箱（转换系统消息、改请求头、断流看门狗、摘要的线上包装、工具调用 id 规范化等，另三种协议的包都从内核引它们）、OpenAI 兼容 chat/completions 客户端本体、以及 `AgentOptions` 必填的 `config: OpenAICompatConfig`。另有 `transform.ts`（换模型时改写历史，只有协议实现用）和 `fallback.ts`（备用模型链，只有 CLI 用）。`config` 把模型信息（id、上下文窗口、输出上限）和 OpenAI 的连接细节（baseUrl、apiKey、兼容开关）绑在一起：嵌入方哪怕注入了 Anthropic 的 transport，也得填一个 baseUrl。

做完以后：

1. 内核不认任何协议。`openai.ts` 只剩模型通道的接口，改名 `transport.ts`（约 70 行）；`transform.ts`、`fallback.ts` 离开内核。
2. 四种协议在一个独立包 `@yophon/tau-providers`（纯 ES、过纯度门禁、只用内核的公开导出）：OpenAI 兼容 chat/completions（从内核搬来）、Anthropic Messages、OpenAI Responses、Gemini（三个现有包合并进来）。协议工具箱随客户端离开内核，改由 providers 公开导出（自己写 transport 的宿主照样能用）。没用到的协议在打包时被剔除（实测见「体积」）。
3. `AgentOptions` 只收模型信息加**必传**的 `transport`；baseUrl、apiKey、兼容开关都在各协议的工厂函数里。
4. 备用模型链（原因分类、每次运行一条链、`onSwitch`）在 providers 包里，内核只留"重试用完后问一下有没有下一条路"的可选钩子。
5. 现有 22+ 个包减掉 3 个协议包、加 1 个 providers 包；内核公开导出约少 22 个（见「接口草案」）。
6. CLI 用户看不出任何变化：同样的端点、`/model` 换模型、`--fallback-model`、方言开关、提示词垫片照旧。

## 参照（可选）

| 来源 | 读后结论 |
|---|---|
| pi 的分层（`../pi` v1.7.0：`packages/ai` 放全部协议与模型通道，`packages/agent` 的 Agent 只收 `streamFn` 与 `model` 对象） | 借鉴：协议都在内核之外的一个包里；Agent 收一个模型对象（pi `Model`）和一个流函数。偏离：tau 不带模型数据库，模型对象只装宿主知道的几项；不引 SDK（纯度门禁） |
| tau 自己的 P16（D21）、P54（D56）、P66–P68（D66–D68） | 注入缝做法沿用 D21（`AgentOptions.transport`，不做 registerProvider）；搬家做法沿用 P66–P68：独立包、只经公开导出、测试经相对路径引跨包实现、行为不变以现有断言为证 |

## 接口草案

### 内核删掉的公开导出（`packages/kernel/src/index.ts`，以 P69 落地后的代码为准）

- 原 `openai.ts` 的 16 个：`applyHeaderChanges`、`BRANCH_SUMMARY_PREFIX`、`BRANCH_SUMMARY_SUFFIX`、`COMPACTION_SUMMARY_PREFIX`、`COMPACTION_SUMMARY_SUFFIX`、`createOpenAICompatTransport`、`normalizeToolCallId`、`OPENAI_COMPLETIONS_API`、`OpenAICompatConfig`、`resolveTranscript`、`responseHeaders`、`sanitizeSurrogates`、`shortHash`、`streamChatCompletion`、`TOOL_RESULT_IMAGES_TEXT`、`withStallTimeout`。
- 原 `transform.ts` 的 2 个：`transformMessages`、`TransformTarget`。
- 原 `fallback.ts` 的 8 个：`createFallbackChain`、`FALLBACK_REASONS`、`FallbackChain`、`FallbackOptions`、`FallbackReason`、`FallbackRoute`、`FallbackSwitch`、`fallbackReasonOf`。

合计删 26 个，新增 4 个（`ModelInfo`、`RunRoute`、`RunRouter`、`throwIfAborted`），净少 22 个。

### 内核保留（新文件 `transport.ts`，原 `openai.ts:117–129`、`:758–805` 原样）

```ts
export type { JsonSchema, ToolDefinition } from "./messages.ts";
export type ChatStreamEvent = /* 原样，openai.ts:119–129 */;
export interface TransportRequest { /* 原样，openai.ts:765–797 */ }
export type ChatTransport = ((request: TransportRequest) => AsyncGenerator<ChatStreamEvent>) & {
	supportsHeaders?: boolean;        // 原样
	supportsProviderEvents?: boolean; // 原样
	/** P70：这条通道的 provider 标签（pi `provider`），工厂填；消息与 model_change 条目用它。 */
	provider?: string;
	/** P70：线上协议标签（pi `api`），工厂填，例如 "openai-completions"、"anthropic-messages"。 */
	api?: string;
};
```

`sse.ts`（`SseParser`，ext-mcp-http 也在用）、`retry.ts`（重试设置、`isContextOverflowError`、`isRetryableAssistantError` 等——溢出判断要用来调压缩器）、`errors.ts`、`json.ts`（`parseToolCallArguments`）、`projection.ts` 的四个转录函数（`collapseSystemMessages`、`getCurrentTools`、`getSystemMessageText`、`renderSystemMessageUpdate`）、`context-usage.ts`（`estimateContextTokens`，Anthropic 用）照旧留在内核并公开。`abort.ts` 的 `throwIfAborted`（OpenAI 客户端在用，`openai.ts:480`、`:541`）新增导出。

### 新的 `AgentOptions` / `setModel`（`agent.ts:106–117`、`:119–` 起）

```ts
/** 宿主知道的模型信息（pi `Model` 的子集；tau 没有模型数据库）。 */
export interface ModelInfo {
	id: string;
	/** 可选覆盖；缺省取 transport.provider，再缺省 "unknown"。 */
	provider?: string;
	/** 可选覆盖；缺省取 transport.api，再缺省 "unknown"。 */
	api?: string;
	/** 上下文窗口：上下文用量、压缩器阈值、read 的 allow_large。 */
	contextWindow?: number;
	/** 输出上限：摘要请求用。 */
	maxOutputTokens?: number;
}

export interface AgentOptions {
	model: ModelInfo;          // 原 config: OpenAICompatConfig（必填）
	transport: ChatTransport;  // 原可选、缺省 OpenAI 兼容客户端；现必传
	/** 原 fallback?: FallbackOptions；现是每次运行调一次的路由工厂（见下） */
	fallback?: (primary: RunRoute) => RunRouter;
	// 其余字段不变
}

/** 一次运行开始时的主路线：当前 transport 与模型。 */
export interface RunRoute { transport: ChatTransport; model: string; label: string }
/** 一次运行的路由：本次运行发请求用 transport；重试用完后内核调 fallBack，返回 true 表示换了路线、重跑这一轮。 */
export interface RunRouter {
	readonly transport: ChatTransport;
	fallBack(failure: TauError): boolean;
}

// SetModelOptions 形状不变（transport?、provider?、api?、contextWindow?、maxOutputTokens?）；
// 不给 provider/api 时取新 transport 的标签。
```

`ModelInfo` 不含 `input`：内核从不读它（`config.input` 只在 `openai.ts:498` 交给 `transformMessages`），它归各协议的工厂配置（另三种协议的配置本来就有）。

### `@yophon/tau-providers` 的形状

```
packages/providers/
  src/index.ts            公开出口（只放下面列的名字）
  src/openai-compat.ts    原 kernel openai.ts 的客户端：OpenAICompatConfig（:44–113）、线上转换（:131–398）、streamChatCompletion（:466–757）、createOpenAICompatTransport（:819–834）
  src/anthropic.ts        原 ext-provider-anthropic/src/index.ts（905 行）
  src/openai-responses.ts 原 ext-provider-openai-responses/src/index.ts（680 行）
  src/google.ts           原 ext-provider-google/src/index.ts（516 行）
  src/shared/transcript.ts  resolveTranscript、摘要前缀四常量、TOOL_RESULT_IMAGES_TEXT
  src/shared/wire.ts        sanitizeSurrogates、normalizeToolCallId、shortHash、applyHeaderChanges、responseHeaders
  src/shared/stall.ts       withStallTimeout（含 DEFAULT_STALL_TIMEOUT_MS）
  src/shared/transform.ts   原 kernel transform.ts（140 行）
  src/fallback.ts         原 kernel fallback.ts（100 行），改成路由工厂
  src/prompt-shim.ts      原 CLI prompt-shim.ts（140 行）——待审第 7 点
  package.json            "sideEffects": false，依赖 @yophon/tau-kernel
```

公开导出（单个 index，第 2 点；实际以 `packages/providers/src/index.ts` 为准，59 个名字）：

```ts
// Anthropic：工厂、配置类型、常量，以及线格式转换
export { ANTHROPIC_DEFAULT_BASE_URL, ANTHROPIC_MESSAGES_API, type AnthropicEffort, type AnthropicThinkingMode,
	type AnthropicTransportConfig, acceptsDisabledThinking, anthropicThinkingForLevel, buildAnthropicRequestBody,
	createAnthropicTransport, defaultMaxTokens, messagesToWire, transformMessagesForAnthropic } from "./anthropic.ts";
// 备用模型链
export { createFallback, createFallbackChain, FALLBACK_REASONS, type FallbackChain, type FallbackOptions,
	type FallbackReason, type FallbackRoute, type FallbackSwitch, fallbackReasonOf } from "./fallback.ts";
// Gemini
export { buildGoogleRequestBody, createGoogleTransport, GOOGLE_DEFAULT_BASE_URL, GOOGLE_GENERATIVE_AI_API,
	type GoogleTransportConfig, googleThinkingConfig, messagesToContents, requiresToolCallId, usesThinkingLevel } from "./google.ts";
// OpenAI 兼容
export { createOpenAICompatTransport, OPENAI_COMPLETIONS_API, type OpenAICompatConfig, streamChatCompletion } from "./openai-compat.ts";
// OpenAI Responses
export { buildResponsesRequestBody, createOpenAIResponsesTransport, messagesToInput, OPENAI_DEFAULT_BASE_URL,
	OPENAI_RESPONSES_API, type OpenAIResponsesTransportConfig, responsesEffortForLevel } from "./openai-responses.ts";
// 提示词垫片（第 7 点）
export { parseToolCallBlocks, toolsAsPrompt, withPromptToolShim } from "./prompt-shim.ts";
// 协议工具箱（原内核的公开导出，设计 3）
export { DEFAULT_STALL_TIMEOUT_MS, withStallTimeout } from "./shared/stall.ts";
export { BRANCH_SUMMARY_PREFIX, BRANCH_SUMMARY_SUFFIX, COMPACTION_SUMMARY_PREFIX, COMPACTION_SUMMARY_SUFFIX,
	resolveTranscript, TOOL_RESULT_IMAGES_TEXT } from "./shared/transcript.ts";
export { type TransformTarget, transformMessages } from "./shared/transform.ts";
export { applyHeaderChanges, normalizeToolCallId, responseHeaders, sanitizeSurrogates, shortHash } from "./shared/wire.ts";
```

- **三个旧包的线格式转换函数全部保留为公开导出**（`messagesToWire`、`transformMessagesForAnthropic`、`anthropicThinkingForLevel`、`acceptsDisabledThinking`、`responsesEffortForLevel`、`messagesToInput`、`requiresToolCallId`、`usesThinkingLevel`、`googleThinkingConfig`、`messagesToContents` 与三个请求体构造函数）。起草稿原写"只有各自的测试在用，不进 index"，理由是使用次数，按用户 2026-12-09 的原则作废：它们是各协议的线格式转换，嵌入方自己写 transport、调试请求体、核对一个协议会发什么时用得上。三个 `buildRequestBody` 在一个 index 里会重名，改名带协议：`buildAnthropicRequestBody`、`buildResponsesRequestBody`、`buildGoogleRequestBody`（OpenAI 兼容客户端的请求体在 `streamChatCompletion` 里现拼，没有单独的构造函数，`streamChatCompletion` 本身照旧公开）。垫片的 `toolsAsPrompt`、`parseToolCallBlocks` 原来就是导出的，一并公开。
- 工厂参数统一成 `(config, platform)`：现在 `createOpenAICompatTransport(platform, config)`（`openai.ts:819`）和另三个（`createAnthropicTransport(config, platform)` 等）顺序相反（待审第 6 点）。
- 每个工厂给 transport 填 `provider`、`api`：OpenAI 兼容填 `config.provider ?? "openai-compat"`、`config.api ?? "openai-completions"`（和现在内核的缺省标签一致，`agent.ts:1040`、`:1803–1804`）；另三种填各自配置里的 provider 与 API 常量。
- `createFallback(options)` 返回 `(primary: RunRoute) => RunRouter`，内部就是现在的 `createFallbackChain(primary, options)`（`fallback.ts:73–100`），语义一字不改：重试用完才换；已有路线开始回答后本次运行不再换；原因分类（`fallbackReasonOf`，HTTP 状态优先再看文字）；`on` 缺省五种全换；`onSwitch` 报告。

## 设计

### 1. 内核里 `config` 的每个用处怎么改（`agent.ts` 等，以 HEAD 行号为准）

| 位置 | 现在 | 改成 |
|---|---|---|
| `agent.ts:120`、`:324`、`:390` | `config: OpenAICompatConfig` | `model: ModelInfo`（私有字段改名 `modelInfo`） |
| `agent.ts:391` | `options.transport ?? createOpenAICompatTransport(...)` | `options.transport`（类型上必传；运行时缺了抛 `TauError("invalid_options")`，给 JS 调用方一句明白话） |
| `agent.ts:428` | `this.currentModel = options.config.model` | `= options.model.id` |
| `agent.ts:1040`、`:1078`、`:1152–1153`、`:1803–1804`，`aside.ts:81–82` | `config.provider ?? "openai-compat"`、`config.api ?? OPENAI_COMPLETIONS_API` | 一个私有取值：`modelInfo.provider ?? transport.provider ?? "unknown"`，api 同理 |
| `agent.ts:1054–1083`（`setModel`） | 拷贝 `OpenAICompatConfig` 改 model/provider/api/window/output | 拷贝 `ModelInfo`；`options.transport` 换通道；没给 provider/api 时清掉覆盖，改取新 transport 的标签 |
| `agent.ts:1209`、`compaction-run.ts:59`、`:82–83`、`navigation.ts:123–124` | `config.contextWindow` / `config.maxOutputTokens` | `modelInfo.contextWindow` / `.maxOutputTokens` |
| `subagent-spawn.ts:101–107` | 窄窗口时拷一份 `config` 改 `contextWindow` | 拷一份 `ModelInfo` 改 `contextWindow`；`transport` 照旧继承 |
| `agent-internals.ts:15`、`:42` | `readonly config: OpenAICompatConfig` | `readonly modelInfo: ModelInfo` |
| `completion.ts` | 只用 `ChatTransport` 类型 | 改从 `transport.ts` 引，逻辑不动 |

`AgentInternals` 的其余成员不变。`Agent.model`、`Agent.provider` 两个 getter 保留（CLI 的 `TAU_SESSION_PROVIDER` 用 `provider`）。

### 2. 备用模型链的钩子（`agent.ts:425`、`:1714–1721`、`:1856`，`turn-recovery.ts:40`、`:125–126`）

现在：Agent 在每次运行开始时用当前 transport 和模型拼出主路线，`createFallbackChain(primary, this.fallback)`，这次运行发请求用链的 transport，`turn-recovery` 在重试用完后调 `fallback.fallBack(failure)`。

改成：内核不再认识"链"，只在同两个位置调宿主给的工厂——

```ts
const router = this.fallback?.({ transport: this.transport, model: this.currentModel, label: `${this.provider}/${this.currentModel}` });
const transport = router?.transport ?? this.transport;
// … turn-recovery 收 router（类型 RunRouter | undefined），重试用完后 router?.fallBack(failure)
```

内核里只剩两个类型（`RunRoute`、`RunRouter`）和上面三行，`turn-recovery.ts` 只改参数类型。主路线、每次运行一条链、"开始回答就不换"、`onSwitch` 全在 providers 的 `createFallback` 里，和现在逐字相同。子代理照旧不继承 `fallback`（`subagent-spawn.ts` 现在就不传）。CLI 的 `fallbackOption`（`packages/cli/src/workspace.ts:761–790`）返回 `{ fallback: createFallback({ routes, on, onSwitch }) }`，路线的组装不变。

另一种做法——transport 包装 `withFallback(transport, options)` 自带 `forRun()`——见待审第 1 点，不推荐。

### 3. 协议工具箱随客户端搬走，从 providers 公开导出

三种协议现在从内核引 `applyHeaderChanges`、`resolveTranscript`、`responseHeaders`、`withStallTimeout`、`sanitizeSurrogates`、`shortHash`、`normalizeToolCallId`、`transformMessages`、摘要前缀四常量、`HttpError`、`describeError`、`SseParser`、`parseToolCallArguments`、`emptyUsage`、`estimateContextTokens`（各包 `src/index.ts` 开头的 import）。合并后：前九样搬进 `src/shared/`（`transcript.ts`、`wire.ts`、`stall.ts`、`transform.ts`），包内互引；后几样是内核的通用部件，照旧从内核引。

起草稿写的是"合并后的包对外不再导出工具箱"。实施时按用户 2026-12-09 的原则重新判断：这几样原来都是内核的公开导出，文件头写明"Exported so alternative transports (P16) frame summary messages identically""Exported for alternative transports (P16) so they share the same watchdog"——它们本来就是给自己写 transport 的宿主用的。现在宿主写自定义 transport 时同样需要它们（折叠系统消息、合并请求头、断流看门狗、跨模型回放），所以从 providers 公开导出，而不是变成内部代码。内核的公开面仍然净少 22 个（这些名字不再从内核出），providers 多出这一组。

`serve-browser-demo.mjs:59` 里的 `responseHeaders` 是同名局部变量，与此无关。

### 4. SSE 与重试分类为什么留内核

- `SseParser`（`sse.ts`，91 行）是和 UTF-8、Base64 同级的编解码，`ext-mcp-http/src/http.ts` 也在用；让 MCP 依赖 providers 不合理。
- `retry.ts` 的错误分类决定"可重试"和"上下文溢出"，内核要靠溢出判断调压缩器（`turn-recovery.ts:13`）。分类靠的是错误码与文字（`withStallTimeout` 的 "timed out"、HTTP 状态），这个约定从此跨包：providers 的测试加一组断言，四种协议各自的超时、429、溢出错误经内核的 `isRetryableAssistantError`/`isContextOverflowError` 判得对（见「风险」）。以后可以改成协议自己给错误分类，本阶段不做。

### 5. 测试怎么分（以 P69 落地后的代码为准）

| 测试 | 去向 |
|---|---|
| `kernel/test/openai-replay.test.ts`（309 行）、`wire-strict.test.ts`（399 行） | 整个搬进 `providers/test/`，只改 import |
| `kernel/test/p54.test.ts`（164 行，备用模型链） | 拆：分类与链的用例进 `providers/test/fallback.test.ts`；"重试用完才换、换后重跑这一轮、开始回答后不换"的 Agent 级用例留内核，改用 `createFallback` 经相对路径引 |
| `kernel/test/transport.test.ts`、`p48.test.ts` | 留内核；用到 `createOpenAICompatTransport` 处经相对路径引 providers |
| 三个旧包的测试（`anthropic.test.ts`、`p48.test.ts`、`responses.test.ts`、`google.test.ts`） | 搬进 `providers/test/`，改引模块文件 |
| `cli/test/prompt-shim.test.ts` | 随垫片搬进 `providers/test/`（待审第 7 点） |
| 内核其余 25 个构造 Agent 却不传 transport 的测试文件（共 146 处 `new Agent(`，测试经 `fakePlatform` 喂 OpenAI 格式的 SSE） | 断言一字不改；构造处改成经一个测试辅助函数拿 `{ model, transport }`（辅助函数放 `kernel/test/helpers.ts`，内部经相对路径引 providers 的 OpenAI 兼容客户端，同 P66–P68 的先例） |
| 其他包测试里 `config: {...}` 的构造（cli 15 个文件、ext-* 与 host-* 各 1–4 个，约 35 个文件） | 同上，用同一个辅助函数的副本或经相对路径引 |
| `OPENAI_COMPLETIONS_API` 在 `kernel/test/branch.test.ts`、`session.test.ts`、`ext-compaction/test/branch.test.ts` | 改成字面量 `"openai-completions"` |

新增：
- `kernel/test/p70.test.ts`：不传 transport 抛错；provider/api 标签的优先级（`ModelInfo` 覆盖 → transport 标签 → "unknown"），`setModel` 换 transport 后标签跟着换；`fallback` 工厂每次运行调一次、`fallBack` 只在重试用完后调；内核公开导出里没有任何协议名（barrel 测试的 INTERNAL 名单同步）。
- `providers/test/p70.test.ts`：四个工厂都填了 `provider`、`api`；垫片与备用链保留被包者的标签；index 导出工具箱与各协议的转换函数，没有不带前缀的 `buildRequestBody`；四种协议的 429、溢出错误与断流超时经内核分类判得对。

## 数据/格式

会话格式不变：assistant 消息与 `model_change` 条目里的 `provider`、`api` 字段照旧写，取值和现在一致（OpenAI 兼容通道仍是 "openai-compat" / "openai-completions"，另三种由各自工厂填和现在消息里相同的值）。线上格式不变（四种协议的请求体逐字节不变，由搬过去的 wire 测试保证）。

## 使用方跟着改的清单（以 grep 为准，以 P69 落地后的代码为准）

**内核**：见「设计」1、2；删 `openai.ts`（新 `transport.ts`）、`transform.ts`、`fallback.ts`；`index.ts` 去掉 26 个导出、加 4 个；`abort.ts` 的 `throwIfAborted` 进 index。

**CLI**
- `endpoint.ts`：
  - `:7–23` 三个旧包的 import 合成一个 `@yophon/tau-providers`，`createOpenAICompatTransport`、`OpenAICompatConfig` 改从它引。
  - `:58–62` `NativeTransportConfig`、`:65–96` `ActiveEndpoint.config`、`:97–101` `EndpointDefaults.dialect`、`:214–218`、`:275–367` `buildEndpoint`：内部仍可用 `OpenAICompatConfig` 表示 OpenAI 兼容端点的配置（它本来就是），但给 Agent 时拆成 `model: ModelInfo` 加 transport。
  - `:257–273` `endpointTransport`：OpenAI 兼容端点不再返回 `undefined`，一律建 `createOpenAICompatTransport(config, platform)`（`:272` 的垫片包装照旧）。
  - `:405–468` `createModelSwitch`：`:453` 的缺省 transport 改成显式建；`:454–455` 的标签可去掉（transport 自带）。
- `main.ts:214`（`config: startupEndpoint.config`）、`:545`（`TAU_SESSION_PROVIDER` 取 `endpoint.config.provider ?? "openai-compat"`，改取 Agent 或 transport 的标签）。
- `workspace.ts:539–541`（`new Agent({ config, transport })` → `model`、`transport`）；`:16`、`:761–790`（`FallbackOptions`/`FallbackRoute` 改从 providers 引，返回 `createFallback(...)`）。
- `settings.ts:10`、`:196`（`FALLBACK_REASONS` 改从 providers 引）。
- `prompt-shim.ts` 搬进 providers（待审第 7 点），`endpoint.ts:55` 改引。
- `package.json` 依赖：去掉三个 `ext-provider-*`，加 `@yophon/tau-providers`；`npm-shrinkwrap.json` 重生成。

**其他包**
- `ext-compaction`：只用 `ChatTransport` 类型（`SummaryModel.transport`），从内核引，不改；它的 `branch.test.ts` 改字面量。
- `ext-subagents`：源码不碰 `config`；测试按上表改。
- `ext-mcp-http`：`SseParser` 不动。
- `host-*`、`web`、`protocol`：源码不涉及；host 测试按上表改。

**示例、fixture、脚本**
- `examples/browser/src/app.ts:75–76`：显式建 OpenAI 兼容 transport（从 providers 引），`config` → `model`。
- `test-fixtures/quickjs/vm-entry.ts:111–112`、`:150–151`，`vm-entry-compaction.ts:54–55`，`vm-entry-mcp.ts:51–52`：同上；两个 `-legacy` 入口只是 import 主入口，跟着生效。`smoke-quickjs*.mjs` 的打包解析要能找到 `@yophon/tau-providers`（workspace 链接，和 tools 包同理）。
- `scripts/smoke-dialects.mjs:76–85`：方言开关（`maxTokensField`、`supportsFinishReason` 等）进 `createOpenAICompatTransport` 的配置。
- `scripts/smoke-pack.mjs:78–79`、`:119–120`、`:198`，`smoke-browser-runtime.mjs:111–112`，`smoke-weapp.mjs:28–29`，`bench-long-session.mjs:119–120`、`:156–157`：同上。`smoke-pack` 的打包清单加 providers、去掉三个旧包。
- 根 `package.json` 的 `check:types` 与 `test` 列表、`scripts/check-kernel-purity.mjs:20–22`（三个旧包 → `providers`）、`scripts/release-lib.mjs:28–30`（同上）、`package-lock.json`。
- 文档：`CLAUDE.md:3`（"内核内置 OpenAI 兼容协议"）、`docs/zh/internals/architecture.md`（分层图、代码地图的 openai/transform/fallback 三行、扩展包一节）、`docs/decisions.md` 加 D70，D3、D21、D56 各补"被 D70 部分推翻"、README 两份的包表、`docs/zh/cli/connectors.md` 如有提到包名、roadmap、CHANGELOG。

## 嵌入方要怎么改（只写说明，本阶段不改这两个仓库）

**gopan**（用户：「不着急同步」；它现在 vendor 的是 P63 的 `e6bcfd1`，下次同步时 P66–P70 一起适配）
- `web/scripts/vendor-tau.mjs:15`、`web/scripts/build-assistant-runtime.mjs:16` 两份 `TAU_PACKAGES`：去掉 `ext-provider-anthropic`、`ext-provider-google`、`ext-provider-openai-responses`，加 `providers`（另有 P67 的 `ext-compaction`、P68 的 `tools`）。
- `web/vite.config.ts:26–28`、`web/tsconfig.json:24–26` 的手写别名：三行换成一行 `@yophon/tau-providers`。
- `web/src/assistant/agent.ts`：
  - `:16–18` 三行 import 合成一行，加 `createOpenAICompatTransport`。
  - `:147–161` `transportFor` 的 `default` 分支（`:159–160`，现在 `return undefined // OpenAI 兼容:内核自带`）改成返回 `createOpenAICompatTransport({ baseUrl, apiKey: proxied ? undefined : apiKey, model: o.model, provider: o.provider.name, ...(mc.input ? { input: mc.input } : {}) }, platform)`；函数返回类型去掉 `| undefined`。
  - `:219–229` `new Agent({ config: {...}, transport })` 改成 `model: { id: o.model, provider: o.provider.name, contextWindow, maxOutputTokens }`（`input` 不再放这里，已进各协议配置）加 `transport`。
  - 三处运行时都经 `createAssistant` 走这里（gopan 会话 2026-12-09 的研究结论），改一处即可。

**tau-freehand**
- `packages/cli/package.json:15`：`@yophon/tau-ext-provider-openai-responses` 的 `file:` 链接换成 `@yophon/tau-providers`。
- `packages/cli/src/run.ts:3`、`:260–277`：两种 API 都显式建 transport（`createOpenAICompatTransport` 或 `createOpenAIResponsesTransport`，从 providers 引）；`config: {...}` 改成 `model: { id, api, provider, contextWindow }`。

## 体积

方法同 P66–P68：esbuild `platform: "neutral"`、`format: "esm"`、minify、metafile、`target: es2022`。

本稿实测（`f8fa376`，在 `git archive` 出的源码副本上量，入口只 import 不调用）：

| 入口 | KB | 其中协议相关模块 |
|---|---|---|
| 只引入 `Agent` | 108.8 | openai 9.2、transform 1.6、sse 1.3、fallback 1.4（因为 Agent 直接引了缺省客户端和备用链） |
| `Agent` + Anthropic 工厂，直接引旧包 | 119.8 | 上面那些 + anthropic 11.0 |
| `Agent` + Anthropic 工厂，经一个把四种协议都 re-export 的 index | 119.8 | 同上，**和直接引一样**：没用到的三种被剔除 |
| `Agent` + 四种协议全引 | 136.6 | anthropic 11.0、responses 9.5、google 7.0、openai 9.2 |

预期（估算，验收时实测）：只引入 `Agent` ≈ 95 KB（少掉 openai、transform、sse、fallback 共约 13.5 KB）；`Agent` + 一种协议的形态与现在相当（客户端只是换了包）；`Agent` + Anthropic ≈ 106 KB（不再被迫带上 OpenAI 客户端）。验收量四个入口：只引 `Agent`；`Agent` + OpenAI 兼容；`Agent` + Anthropic（经 index）；gopan 形态（`Agent` + 四种协议 + read/write/edit 三个工厂 + 压缩器）。QuickJS 最小入口（`vm-entry.ts`）因为要显式引 OpenAI 兼容客户端，体积数字口径变了，记新数。

## 范围内

- 新建 `packages/providers`，按「形状」一节搬入四种协议、工具箱、备用模型链（与垫片，待审第 7 点）；`sideEffects: false`。
- 删除 `packages/ext-provider-anthropic`、`ext-provider-openai-responses`、`ext-provider-google`（git mv 进新包，保住历史）。
- 内核：`openai.ts` → `transport.ts`；删 `transform.ts`、`fallback.ts`；`AgentOptions.config` → `model: ModelInfo`、`transport` 必传、`fallback` 改成路由工厂；`ChatTransport` 加 `provider`、`api` 标签；标签取值统一；导出增删。
- 「使用方跟着改的清单」逐项改；测试按「测试怎么分」搬或改。
- 量体积记进实施记录；文档与决策 D70。

## 范围外（明确不做，防蔓延）

- 改任何协议的线上行为、请求体、缺省值；改重试与错误分类的逻辑（只加跨包断言）。
- 协议自己给错误分类（以后的事）。
- 模型数据库、按模型名猜窗口（tau 一直不做）。
- 改会话格式；改 `SessionStore` 相关（P69 的范围）。
- 改 gopan、tau-freehand 仓库（只写说明）。
- 发 npm（技术债 #13 照旧；新包同样没发过）。
- 拆 `Agent` 的其他部分（aside 等）。

## 验收清单

- [x] 内核源码里没有协议名与协议细节：`grep -rniE "openai|anthropic|gemini|chat/completions|reasoning_content|stream_options" packages/kernel/src` 只剩注释——`agent.ts:104`（`SetModelOptions.api` 的例子 "anthropic-messages"）、`agent.ts:122–123`（`AgentOptions.transport` 指向 providers）、`transport.ts:2`、`:44`、`:74`（同上与思考档位映射的说明）、`messages.ts:24`、`:39`、`:44`、`:59`（消息格式里为各协议回放保留的字段的来历）；`ChatTransport`、`TransportRequest`、`ChatStreamEvent` 照旧导出，另有 `ModelInfo`、`RunRoute`、`RunRouter`。
- [x] `@yophon/tau-providers` 纯 ES、过纯度门禁（`check:purity` 的包表里 `providers` 只外置 `@yophon/tau-kernel`）；index 导出见「形状」（工具箱与转换函数公开，按用户原则改过）。
- [x] 打包实测：经 index 只引一种协议时，另三种不在 metafile 的输出里（四种各测一次，见实施记录）。
- [x] 四种协议的线上请求体与现在逐字节相同：`openai-replay`、`wire-strict`、`anthropic`、`anthropic-p48`、`responses`、`google` 搬进 providers 后断言一字不改通过（三个请求体构造函数改名处只改了调用名）。
- [x] 内核原有测试的断言一字不改通过（构造处经 `kernel/test/compat.ts` 的 `withCompat`）；改了断言的地方：无。只搬了位置的：`providers.test.ts` 的失败分类用例原样搬进 `providers/test/fallback.test.ts`。
- [x] `npm run check` 全绿；`npm test` 除本机负载下偶发超时的 TUI 用例外全绿（技术债 #41，P69 的提交上同样复现，见实施记录）。
- [x] `smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:quickjs:mcp`（这次退出码 0）、`smoke:web`、`smoke:browser`、`smoke:browser:runtime`（`BROWSER_BIN` 指向 Edge）通过；`smoke:weapp` 也跑了；`smoke:dialects` 本机没有凭据，四项全 SKIP（脚本按新接口改过、能跑到 SKIP）。
- [x] 真 CLI e2e（mock 模型）：OpenAI 兼容、Anthropic、OpenAI Responses、Gemini 各跑一条请求（含一次 read 工具调用），会话文件里两条 assistant 消息的标签都是 `<provider>/<api>`；rpc 模式里 `/model` 从 OpenAI 兼容切到 Anthropic 后接着对话，消息标签与 `model_change` 条目对；`--fallback-model` 在主路线 503 时换到备用路线并打印 `Model fallback: down/busy → spare/s (overloaded)`；`toolCalling: "prompt"` 的模型走垫片（请求不带原生 tools，工具结果作为文字回去）。
- [x] 体积记进实施记录和 roadmap。
- [x] DoD 通用项（见 development.md）：都已满足（见实施记录）；push 后 CI run 48307940694 全绿。

## 风险与开放问题

- **不兼容的接口改动**：所有建 Agent 的地方都要改（tau 内约 60 个测试文件、8 个脚本与 fixture、示例；gopan、tau-freehand 各一处）。测试用一个辅助函数机械替换，断言不动，降低出错面。
- **错误文字成了跨包约定**：内核的重试与溢出判断看错误码和文字，产生这些错误的代码搬到了 providers。用 providers 测试里的跨包断言守住。
- **打包剔除靠"没有顶层副作用"**：`sideEffects: false` 加上验收里的逐协议实测守住；以后在协议模块顶层写有副作用的代码会悄悄破坏它。
- **标签取值换了来源**：从"内核缺省 openai-compat"变成"transport 自带"。自定义 transport（测试里的假通道、宿主自己写的）不填就记 "unknown"；内核测试里断言标签的地方要核对。
- **P69 同时在改** `kernel/src/index.ts`、根 `package.json` 列表、纯度脚本、发版清单、`cli/src/workspace.ts`：实施前以 P69 落地后的代码为准重核。

## 决策（实现后记入 decisions.md）

D70：内核不认任何协议，只留模型通道的接口；四种协议、协议工具箱、备用模型链（与垫片）在一个包 `@yophon/tau-providers`；`AgentOptions` 收模型信息与必传的 transport，provider/api 标签由 transport 自带。部分推翻 D3（内核只实现 OpenAI 兼容协议）、D21（缺省实现仍是内核里的 OpenAI 兼容客户端）、D56（三个协议各一个包）。

## 设计选择（已定：用户「同意」，2026-12-09）

1. **备用模型链的钩子：每次运行的路由工厂（推荐）还是 transport 包装。** 推荐 `AgentOptions.fallback?: (primary: RunRoute) => RunRouter`：内核在运行开始时把当前 transport 和模型交给它，语义和现在逐字相同，子代理照旧不继承，`setModel` 换了 transport 也自动跟上。transport 包装（`withFallback(transport, options)` 带 `forRun()`）的问题：子代理继承 `host.transport` 会连带继承备用链（行为变了）；CLI 每次 `/model` 都得重新包；摘要、旁路提问的请求也会穿过包装。
2. **单个 index（推荐）还是每种协议一个子路径入口。** 推荐单个 index：实测经 index 只引一种协议和直接引旧包同为 119.8 KB，剔除不受影响；gopan 的别名是按包名指到 `index.js` 的手写表，子路径要多配四条，还会和它的编译脚本对不上。
3. **provider/api 标签由 transport 自带（推荐），`ModelInfo` 与 `SetModelOptions` 里的同名字段留作可选覆盖；还是只放在 `ModelInfo`。** 推荐前者：通道最清楚自己说的是什么协议，gopan 现在把 provider 名同时写进 `config` 和各协议配置，标签放 transport 上就只写一次；`setModel` 只给 transport 时标签自然跟着换。
4. **字段名 `model: ModelInfo`（推荐）还是 `modelInfo`。** 推荐 `model`，借鉴 pi 的 `model` 对象，读起来是 `new Agent({ model: { id }, transport })`。代价：`AgentSpawnOptions.model` 仍是字符串（子代理换模型 id），两处同名不同形，在类型注释里写明。
5. **`input` 只放各协议的工厂配置（推荐），不进 `ModelInfo`。** 内核从不读它；另三种协议的配置本来就有这一项。
6. **工厂参数统一成 `(config, platform)`（推荐）。** 反正是不兼容改动，借机把 `createOpenAICompatTransport(platform, config)` 改成和另三个一样，以后不再记错。
7. **提示词垫片 `withPromptToolShim` 随协议进 providers（推荐），还是留在 CLI。** 推荐搬：它是一个 transport 包装、纯 ES，providers 是 transport 的家；以后不支持工具调用的小模型（本地、嵌入式场景）的嵌入方也能直接用。P68 把它从内核挪进 CLI 时还没有 providers 包。代价：CLI 少一个文件、providers 多 140 行。
8. **内核测试经相对路径引 providers 的 OpenAI 兼容客户端（推荐），还是改写成直接喂事件的假通道。** 推荐前者：25 个内核测试文件经 `fakePlatform` 喂 OpenAI 格式的 SSE，保留真客户端能让断言一字不改，作为行为不变的证据（P66–P68 同样做法）；新契约（标签、必传 transport、路由工厂）另用假通道测。
9. **`throwIfAborted` 从内核导出（推荐），还是在 providers 里留一份。** 推荐导出：`AbortHandle` 已经公开，它是同一文件里 3 行的配套函数。

## 实施记录（2026-12-09）

- **内核**：`openai.ts` 只留模型通道的接口，改名 `transport.ts`（113 行，`ChatTransport` 加 `provider`、`api` 两个标签；另放 `ModelInfo`、`RunRoute`、`RunRouter`）；`transform.ts`、`fallback.ts` 搬进 providers；`AgentOptions.config` → `model: ModelInfo`，`transport` 必传（JS 调用方缺了抛新错误码 `invalid_options`）；`fallback` 改成路由工厂（`agent.ts` 每次运行调一次，`turn-recovery.ts` 的参数从 `fallback` 改名 `router`）；标签统一由私有的 `labels()` 取（`ModelInfo` → transport → "unknown"），`AgentInternals` 的 `config` 换成 `modelInfo` 加 `labels()`，`aside.ts`、`compaction-run.ts`、`navigation.ts`、`subagent-spawn.ts` 跟着改；`setModel` 给了新 transport 而没给 provider/api 时清掉覆盖、改取新 transport 的标签；`ModelInfo.id` 和原来的 `config.model` 一样只在换供应商时更新（子代理照旧取它）。`index.ts` 删 26 个导出、加 4 个（`ModelInfo`、`RunRoute`、`RunRouter`、`throwIfAborted`）。`messages.ts` 头注释里"线格式在 openai.ts"改成 providers。
- **providers 包**：`git mv` 进来的有内核的 `openai.ts`（→ `openai-compat.ts`，拆出 `shared/transcript.ts`、`shared/wire.ts`、`shared/stall.ts`）、`transform.ts`（→ `shared/transform.ts`）、`fallback.ts`（加 `createFallback`，链本身一字未改，另把主路线的标签带到链的 transport 上）、三个旧包的 `src/index.ts`（→ `anthropic.ts`、`openai-responses.ts`、`google.ts`）与 CLI 的 `prompt-shim.ts`（垫片把被包 transport 的标签带上）。四个工厂都填标签；`createOpenAICompatTransport` 参数改成 `(config, platform)`。三个 `buildRequestBody` 改名带协议。`sideEffects: false`。
- **按用户原则改了起草稿的两处**（用户 2026-12-09：「可以个屁啊！现在根本没人用我的项目，给的东西当然没人用了」，见状态行）：三个旧包的转换函数原稿要藏起来，现在全部公开；协议工具箱原稿要变成包内代码，现在从 providers 公开（它们原来就是内核为"另写 transport 的宿主"导出的）。所以内核的公开面净少 22 个，providers 的公开面是 59 个名字。
- **CLI**：`endpoint.ts` 一处引 providers；`endpointTransport` 不再返回 `undefined`，OpenAI 兼容端点也建好 transport（`ActiveEndpoint.transport` 因此不再可空），新增 `endpointModelInfo(config)` 给 `workspace.ts` 建 Agent 用；`/model` 的切换照旧显式给 provider/api，标签和原来一样；`fallbackOption` 返回 `createFallback(...)`；`settings.ts` 的 `FALLBACK_REASONS` 改从 providers 引；依赖去掉三个旧包、加 providers，shrinkwrap 重生成。用户看不出变化（e2e 见验收）。
- **测试**：72 个文件（含 CLI 的 `tui-harness.ts`）的 `new Agent({ config… })` 用 TS AST 机械改成 `new Agent(withCompat({ config… }))`（`packages/kernel/test/compat.ts`：没注入 transport 时建 OpenAI 兼容客户端，注入的 transport 没标签时沿用内核原来的缺省标签），断言不动。`openai-replay`、`wire-strict` 与三个旧包、垫片的测试整个搬进 `providers/test/`；`p54` 的分类用例搬进 `providers/test/fallback.test.ts`（另加 `createFallback` 的两个用例），Agent 级用例留内核、经相对路径用 `createFallback`；`branch`、`ext-compaction/branch`、`sessions` 三个测试里的 `OPENAI_COMPLETIONS_API` 换成字面量 "openai-completions"；`transport`、`p48`、`tui-commands` 里的 `createOpenAICompatTransport` 调用换了参数顺序。新增 `kernel/test/p70.test.ts`（6 个：必传 transport、标签优先级三种、transport 自己的回答保留自己的标签、`setModel` 换 transport 后的标签与 `model_change`、路由工厂每次运行一个且只在重试用完后 `fallBack`、内核公开面没有协议名）与 `providers/test/p70.test.ts`（5 个：工厂标签、垫片与备用链保留标签、公开导出、四种协议的 429 与溢出经内核分类判得对、断流超时可重试）。
- **示例、fixture、脚本**：`examples/browser/src/app.ts`、QuickJS 的三个入口、`smoke-dialects`、`smoke-weapp`、`smoke-browser-runtime`、`bench-long-session` 显式建 OpenAI 兼容 transport；`vm-entry-compaction.ts` 原本就注入假 transport，只把原来的缺省标签写进 `model`；`smoke-pack` 另打包 providers 并和内核一起装进消费者项目（运行、类型检查、codemode 三处），`withPublishManifest` 走 providers（发版清单已加）。根 `package.json` 的 `check:types`、`test` 列表，纯度门禁与发版清单里三个旧包换成 `providers`。
- **数字**：`packages/kernel/src` 11,547 → 10,588 行；内核公开导出 336 → 314；providers 源码 3,398 行、59 个导出。体积（esbuild neutral、esm、minify、es2022；"之前"在 P69 `git archive` 出的源码上量，旧包经 alias）：

  | 入口 | P69 | P70 |
  |---|---|---|
  | 只引入 `Agent` | 108.8 KB | **93.8 KB** |
  | `Agent` + OpenAI 兼容 | 108.8 KB（内置） | 107.7 KB |
  | `Agent` + Anthropic（P70 经 index） | 119.8 KB | **108.7 KB** |
  | `Agent` + OpenAI Responses（经 index） | — | 109.2 KB |
  | `Agent` + Gemini（经 index） | — | 105.4 KB |
  | `Agent` + 四种协议 | 136.4 KB | 135.4 KB |
  | gopan 现在的用法（会话、四种协议、`createCodingTools`、压缩器） | 183.8 KB | 182.7 KB |
  | gopan 同步后的形态（同上，工具换成 read/write/edit 三个工厂） | — | 163.5 KB |
  | QuickJS 最小入口 `vm-entry.ts`（P70 起显式引 OpenAI 兼容客户端） | 122.0 KB | 120.9 KB |

  经 index 只引一种协议时，metafile 里只有那一种协议的文件（四种各测一次）。gopan 四种协议都用，这一步对它几乎不变；只用一种协议的嵌入方不再被迫带上 OpenAI 兼容客户端。
- **DoD**：`npm run check` 通过（biome 整理了 91 个文件，多是改 import 后的排序与换行）。`npm test` 第一遍 1510 个里 2 个 TUI 测试超时（`todo-memory` 的 "#fact and #!fact…"、`tui-p55` 的 "Restore code leaves…"，等模型回复时超时；本机当时内存紧）；单独重跑这两个文件 15 个全过，再跑一遍全量 1510 个全过（1506 通过、4 跳过）。加上新写的 11 个之后又跑了两遍全量：1521 个，1516 通过、4 跳过、1 失败，两遍都是 `tui-p55` 的「goes back to before a message…」等第一轮回复时超时（write 工具跑了约 10 秒）。单独连跑 `tui-p55` 与 `todo-memory` 三遍，每遍 15 个全过（这个用例约 2 秒）。为分清是不是 P70 带来的，在 P69 的提交（416ebfe，CI 全绿过）上建了一个临时工作树原样跑全量：1508 个里同样是 `tui-p55` 的两个 `/rewind` 用例超时——本机负载下的既有问题，登记为技术债 #41（临时工作树已删）。新加的 11 个测试全部通过。冒烟与 e2e 见验收清单。
- **嵌入方**：gopan、tau-freehand 没改，改法见「嵌入方要怎么改」。
- **提交与 CI**：提交 `6375536`（用户：「push，以后直接push即可」，硬规则 6）已推送。push 后 CI run 48307940694 全绿：三路 gate（Ubuntu Node 22/24、Windows Node 22，Windows 上的全量测试也过了）、smoke（含 `smoke:pack`：打包 providers 与内核装进消费者项目）、dialects。
