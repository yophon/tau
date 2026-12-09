// P70: the four protocols in one package. Each factory labels its transport (provider, api), the
// package keeps the wire toolkit and every protocol's conversion functions public (a host writing
// its own transport uses them), and the errors the protocols produce are still classified by the
// kernel's retry and overflow checks — a contract that now crosses a package boundary.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	Agent,
	type AssistantMessage,
	type ChatTransport,
	isContextOverflowError,
	isRetryableAssistantError,
	type Platform,
	type PlatformResponse,
} from "@yophon/tau-kernel";
import { fakePlatform } from "../../kernel/test/helpers.ts";
import * as providers from "../src/index.ts";

const PLATFORM = fakePlatform([]);

function errorResponse(status: number, body: string): PlatformResponse {
	return { ok: false, status, text: async () => body, body: null };
}

/** The assistant message a one-shot agent records when its only request gets `response`. */
async function failedWith(
	make: (platform: Platform) => ChatTransport,
	response: PlatformResponse | (() => Promise<PlatformResponse>),
): Promise<AssistantMessage> {
	const platform = fakePlatform([typeof response === "function" ? response : response]);
	const agent = new Agent({ model: { id: "m" }, transport: make(platform), platform, retry: { enabled: false } });
	for await (const _event of agent.prompt("hi")) {
		// drain
	}
	return agent.messages.filter((message) => message.role === "assistant").at(-1) as AssistantMessage;
}

const FACTORIES: { name: string; make: (platform: Platform) => ChatTransport; provider: string; api: string }[] = [
	{
		name: "OpenAI-compatible",
		make: (platform) => providers.createOpenAICompatTransport({ baseUrl: "https://x.test/v1", model: "m" }, platform),
		provider: "openai-compat",
		api: providers.OPENAI_COMPLETIONS_API,
	},
	{
		name: "Anthropic",
		make: (platform) => providers.createAnthropicTransport({ apiKey: "k", model: "m" }, platform),
		provider: "anthropic",
		api: providers.ANTHROPIC_MESSAGES_API,
	},
	{
		name: "OpenAI Responses",
		make: (platform) => providers.createOpenAIResponsesTransport({ apiKey: "k", model: "m" }, platform),
		provider: "openai",
		api: providers.OPENAI_RESPONSES_API,
	},
	{
		name: "Gemini",
		make: (platform) => providers.createGoogleTransport({ apiKey: "k", model: "m" }, platform),
		provider: "google",
		api: providers.GOOGLE_GENERATIVE_AI_API,
	},
];

describe("P70 @yophon/tau-providers", () => {
	it("each factory labels its transport; a configured provider wins", () => {
		for (const factory of FACTORIES) {
			const transport = factory.make(PLATFORM);
			assert.deepEqual([transport.provider, transport.api], [factory.provider, factory.api], factory.name);
		}
		const labelled = providers.createAnthropicTransport({ apiKey: "k", model: "m", provider: "proxy" }, PLATFORM);
		assert.equal(labelled.provider, "proxy");
		const compat = providers.createOpenAICompatTransport(
			{ baseUrl: "https://x.test/v1", model: "m", provider: "deepseek", api: "custom" },
			PLATFORM,
		);
		assert.deepEqual([compat.provider, compat.api], ["deepseek", "custom"]);
	});

	it("the shim and the fallback chain keep the labels of what they wrap", () => {
		const inner = providers.createGoogleTransport({ apiKey: "k", model: "m" }, PLATFORM);
		const shimmed = providers.withPromptToolShim(inner);
		assert.deepEqual([shimmed.provider, shimmed.api], ["google", providers.GOOGLE_GENERATIVE_AI_API]);
		const router = providers.createFallback({ routes: [{ transport: inner, model: "n", label: "g/n" }] })({
			transport: inner,
			model: "m",
			label: "g/m",
		});
		assert.deepEqual([router.transport.provider, router.transport.api], ["google", providers.GOOGLE_GENERATIVE_AI_API]);
	});

	it("keeps the wire toolkit and each protocol's conversion functions public", () => {
		const exported = new Set(Object.keys(providers));
		for (const name of [
			// the toolkit (were kernel exports before P70)
			"resolveTranscript",
			"applyHeaderChanges",
			"responseHeaders",
			"withStallTimeout",
			"sanitizeSurrogates",
			"normalizeToolCallId",
			"shortHash",
			"transformMessages",
			"streamChatCompletion",
			"COMPACTION_SUMMARY_PREFIX",
			"BRANCH_SUMMARY_PREFIX",
			"TOOL_RESULT_IMAGES_TEXT",
			// each protocol's conversions (the three request-body builders carry the protocol's name)
			"buildAnthropicRequestBody",
			"messagesToWire",
			"transformMessagesForAnthropic",
			"anthropicThinkingForLevel",
			"acceptsDisabledThinking",
			"buildResponsesRequestBody",
			"messagesToInput",
			"responsesEffortForLevel",
			"buildGoogleRequestBody",
			"messagesToContents",
			"googleThinkingConfig",
			"requiresToolCallId",
			"usesThinkingLevel",
			// fallback and the shim
			"createFallback",
			"createFallbackChain",
			"fallbackReasonOf",
			"withPromptToolShim",
		]) {
			assert.ok(exported.has(name), `${name} is exported`);
		}
		assert.ok(!exported.has("buildRequestBody"), "no unprefixed builder: three protocols would collide");
	});

	it("the kernel classifies every protocol's rate limits and context overflows", async () => {
		const overflow: Record<string, string> = {
			"OpenAI-compatible":
				'{"error":{"message":"This model\'s maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens."}}',
			Anthropic:
				'{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 210000 tokens > 200000 maximum"}}',
			"OpenAI Responses":
				'{"error":{"message":"Your input exceeds the context window of this model.","code":"context_length_exceeded"}}',
			Gemini:
				'{"error":{"code":400,"message":"The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).","status":"INVALID_ARGUMENT"}}',
		};
		for (const factory of FACTORIES) {
			const limited = await failedWith(factory.make, errorResponse(429, '{"error":{"message":"Too many requests"}}'));
			assert.equal(limited.stopReason, "error", factory.name);
			assert.ok(isRetryableAssistantError(limited), `${factory.name}: a 429 is retryable (${limited.errorMessage})`);
			const tooLong = await failedWith(factory.make, errorResponse(400, overflow[factory.name] ?? ""));
			assert.ok(isContextOverflowError(tooLong), `${factory.name}: overflow (${tooLong.errorMessage})`);
			assert.ok(!isRetryableAssistantError(tooLong), `${factory.name}: an overflow is not retried`);
		}
	});

	it("the stall watchdog's timeout stays retryable", async () => {
		const platform: Platform = {
			...PLATFORM,
			sleep: async () => undefined,
		};
		const failure = await providers
			.withStallTimeout(new Promise<never>(() => undefined), platform, 5, "Waiting for response headers")
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		assert.ok(failure instanceof Error);
		const message: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "a",
			provider: "p",
			model: "m",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: failure.message,
			timestamp: 0,
		};
		assert.ok(isRetryableAssistantError(message), failure.message);
	});
});
