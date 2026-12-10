// @yophon/tau-providers (P70, D70): the model protocols as ChatTransports, pure ES over the kernel's
// Platform — OpenAI-compatible Chat Completions (moved out of the kernel), Anthropic Messages, OpenAI
// Responses and Gemini (the former ext-provider-* packages) — plus the wire toolkit they share, the
// fallback router (AgentOptions.fallback), the prompt shim and one request outside the conversation
// (completeText, completeOver; P74). Every factory takes `(config, platform)`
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
// The fallback router
export {
	createFallback,
	createFallbackChain,
	FALLBACK_REASONS,
	type FallbackChain,
	type FallbackOptions,
	type FallbackReason,
	type FallbackRoute,
	type FallbackSwitch,
	fallbackReasonOf,
} from "./fallback.ts";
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
// The prompt shim: tool calling written into the prompt, for models without native tools (P54d)
export { parseToolCallBlocks, toolsAsPrompt, withPromptToolShim } from "./prompt-shim.ts";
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
