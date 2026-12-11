// @yophon/tau-providers (P70, D70): the model protocols as ChatTransports, pure ES over the kernel's
// Platform — OpenAI-compatible Chat Completions (moved out of the kernel), Anthropic Messages, OpenAI
// Responses and Gemini (the former ext-provider-* packages) — plus the wire toolkit they share, what
// a failure was (P76: pi's retry and overflow tables, the fallback reasons, Retry-After, attached to
// the thrown error), the prompt shim, one request outside the conversation (completeText,
// completeOver; P74), and what wraps an agent's transport (P77a: the provider events, prices). Every factory takes `(config, platform)`
// and labels its transport with a provider and api. No module has top-level side effects
// ("sideEffects": false), so a bundle keeps only the protocols it imports.
//
// The wire helpers (transcript folding, header changes, the stall watchdog, cross-model replay) and
// each protocol's conversion functions stay public: a host writing its own transport, or checking
// what a protocol would send, uses them.

// Anthropic Messages
export {
	ANTHROPIC_DEFAULT_BASE_URL,
	ANTHROPIC_MESSAGES_API,
	type AnthropicEffort,
	type AnthropicThinkingMode,
	type AnthropicTransportConfig,
	acceptsDisabledThinking,
	anthropicThinkingForLevel,
	buildAnthropicRequestBody,
	createAnthropicTransport,
	defaultMaxTokens,
	messagesToWire,
	transformMessagesForAnthropic,
} from "./anthropic.ts";
// One request outside the conversation (P74: moved from the kernel)
export {
	type Complete,
	type CompleteRequest,
	completeOver,
	completeText,
	getSummarizationFailure,
	type SummarizationRetry,
} from "./completion.ts";
// What a failure was (P54c's reasons; P76: the tables and Retry-After moved here from the kernel)
export { FALLBACK_REASONS, type FallbackReason, fallbackReasonOf } from "./fallback.ts";
// Gemini
export {
	buildGoogleRequestBody,
	createGoogleTransport,
	GOOGLE_DEFAULT_BASE_URL,
	GOOGLE_GENERATIVE_AI_API,
	type GoogleTransportConfig,
	googleThinkingConfig,
	messagesToContents,
	requiresToolCallId,
	usesThinkingLevel,
} from "./google.ts";
// OpenAI-compatible Chat Completions
export {
	createOpenAICompatTransport,
	OPENAI_COMPLETIONS_API,
	type OpenAICompatConfig,
	streamChatCompletion,
} from "./openai-compat.ts";
// OpenAI Responses
export {
	buildResponsesRequestBody,
	createOpenAIResponsesTransport,
	messagesToInput,
	OPENAI_DEFAULT_BASE_URL,
	OPENAI_RESPONSES_API,
	type OpenAIResponsesTransportConfig,
	responsesEffortForLevel,
} from "./openai-responses.ts";
// Prices (P77a: moved from the kernel; the cost filled on each reply's response_end)
export { computeUsageCost, type ModelPricing, withPricing } from "./pricing.ts";
// The prompt shim: tool calling written into the prompt, for models without native tools (P54d)
export { parseToolCallBlocks, toolsAsPrompt, withPromptToolShim } from "./prompt-shim.ts";
// The provider events (P77a: bridged here around an agent's transport; names and fields unchanged)
export {
	type AfterProviderResponseEvent,
	type BeforeProviderHeadersEvent,
	type BeforeProviderRequestEvent,
	type BeforeProviderRequestEventResult,
	createProviderEvents,
	type ProviderEvents,
	type ProviderRequest,
	type ProviderStreamEvent,
	type ProviderTransport,
	unwrapProviderEvents,
} from "./provider-events.ts";
export { annotateFailure, classifyFailure, type FailureInfo, httpFailure, retryAfterMs } from "./shared/failure.ts";
// Tool-call arguments as models send them (P76: moved from the kernel; pi json-parse.ts)
export { parseJsonWithRepair, parseToolCallArguments, repairJson } from "./shared/json.ts";
export {
	DEFAULT_MAX_AGENT_RETRY_DELAY_MS,
	DEFAULT_RETRY_SETTINGS,
	isContextOverflowError,
	isRetryableAssistantError,
	type RetryCallbacks,
	type RetrySettings,
	retryAssistantCall,
	retryDelayMs,
} from "./shared/retry.ts";
// The wire toolkit
export { DEFAULT_STALL_TIMEOUT_MS, withStallTimeout } from "./shared/stall.ts";
export {
	BRANCH_SUMMARY_PREFIX,
	BRANCH_SUMMARY_SUFFIX,
	COMPACTION_SUMMARY_PREFIX,
	COMPACTION_SUMMARY_SUFFIX,
	resolveTranscript,
	TOOL_RESULT_IMAGES_TEXT,
} from "./shared/transcript.ts";
export { type TransformTarget, transformMessages } from "./shared/transform.ts";
export {
	applyHeaderChanges,
	normalizeToolCallId,
	responseHeaders,
	sanitizeSurrogates,
	shortHash,
} from "./shared/wire.ts";
