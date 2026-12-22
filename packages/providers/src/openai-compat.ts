// The OpenAI-compatible Chat Completions client (P0; P70: moved out of the kernel, which speaks no
// protocol now). Streams any /chat/completions endpoint (OpenAI, DeepSeek, OpenRouter, Ollama, vLLM, …)
// into the kernel's ChatStreamEvent union.
import {
	type AgentMessage,
	type AssistantMessage,
	type ChatStreamEvent,
	describeError,
	emptyUsage,
	type ImageContent,
	type JsonObject,
	type Platform,
	type PlatformResponse,
	renderSystemMessageUpdate,
	SseParser,
	type StopReason,
	type TauAbortSignal,
	TauError,
	type TextContent,
	type ThinkingLevel,
	type ToolCall,
	throwIfAborted,
	type Usage,
	uuidv7,
} from "@yophon/tau-kernel";
import type { ProviderRequest, ProviderTransport } from "./provider-events.ts";
import { httpFailure } from "./shared/failure.ts";
import { parseToolCallArguments } from "./shared/json.ts";
import { withStallTimeout } from "./shared/stall.ts";
import {
	BRANCH_SUMMARY_PREFIX,
	BRANCH_SUMMARY_SUFFIX,
	COMPACTION_SUMMARY_PREFIX,
	COMPACTION_SUMMARY_SUFFIX,
	resolveTranscript,
	TOOL_RESULT_IMAGES_TEXT,
} from "./shared/transcript.ts";
import { transformMessages } from "./shared/transform.ts";
import {
	applyHeaderChanges,
	normalizeToolCallId,
	responseHeaders,
	sanitizeSurrogates,
	toolResultText,
} from "./shared/wire.ts";

export interface OpenAICompatConfig {
	/** Base URL up to and including the version segment, e.g. "https://api.openai.com/v1". */
	baseUrl: string;
	/** BYOK API key, sent as a Bearer token. Omit for keyless local endpoints. */
	apiKey?: string;
	model: string;
	/** Model context window in tokens; enables automatic compaction (tau has no model database). */
	contextWindow?: number;
	/**
	 * The model's output limit, when the host knows it (models.json `maxTokens`, a protocol's
	 * default): summary requests use it, as pi uses model.maxTokens (pi 1.4). Not sent on turns.
	 */
	maxOutputTokens?: number;
	/** Provider label recorded on assistant messages (pi's `provider` field). Defaults to "openai-compat". */
	provider?: string;
	/**
	 * API label recorded on assistant messages (pi's `api` field). Defaults to
	 * "openai-completions"; hosts assembling a non-OpenAI transport (P16) set it
	 * so mid-stream partial messages carry the right lineage.
	 */
	api?: string;
	/** Extra request headers, merged after the defaults. */
	headers?: Record<string, string>;
	/** Extra top-level body fields (temperature, provider-specific knobs, …). */
	extraBody?: Record<string, unknown>;
	/**
	 * Send later system messages in place (pi supportsMidConvoSystemMessages).
	 * Default false: the replayed prompt and tools are folded into the leading
	 * system message, so the wire format matches a plain system prompt.
	 */
	midConversationSystemMessages?: boolean;
	/** Set false for providers that reject stream_options. Defaults to true. */
	includeUsage?: boolean;
	/**
	 * Send `reasoning_content: ""` on replayed assistant turns that carry no
	 * reasoning. DeepSeek thinking models reject a multi-turn tool conversation
	 * whose assistant messages lack the field (HTTP 400). Default: on when
	 * `baseUrl` points at deepseek.com (pi v0.80.3 behavior), off elsewhere.
	 */
	replayEmptyReasoning?: boolean;
	/**
	 * Max silence (ms) tolerated waiting for response headers or the next stream
	 * chunk before failing with a timeout — the defense against servers that hang
	 * without erroring. Default 120000; 0 disables. Requires Platform.sleep
	 * (absent on bare engines → no stall protection, silently).
	 */
	stallTimeoutMs?: number;
	/**
	 * Whether the endpoint ends every stream with a finish_reason (pi
	 * compat.supportsFinishReason). Default true: a stream that ends without one
	 * is an error ("Stream ended without finish_reason", retried), and
	 * content_filter or unknown reasons are errors too (P21 ruling 8). false
	 * infers stop/toolUse for endpoints that omit it.
	 */
	supportsFinishReason?: boolean;
	/**
	 * Body field for the output cap of requests that set one (summaries) — pi
	 * compat.maxTokensField. Default "max_tokens" (deviation: pi defaults to
	 * max_completion_tokens and sniffs URLs, which tau does not, P16). OpenAI's
	 * reasoning models need "max_completion_tokens".
	 */
	maxTokensField?: "max_tokens" | "max_completion_tokens";
	/**
	 * What the model accepts (pi Model.input, declared by the host — tau has no
	 * model registry). Without "image", image blocks are replaced by pi's
	 * placeholder text instead of being sent. Absent = images are sent.
	 */
	input?: ("text" | "image")[];
}

/** The `api` field recorded on assistant messages, as in pi. */
export const OPENAI_COMPLETIONS_API = "openai-completions";

/** Reasoning fields OpenAI-compatible endpoints stream, in pi's precedence order. */
const REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_text"] as const;
type ReasoningField = (typeof REASONING_FIELDS)[number];

function isReasoningField(value: string | undefined): value is ReasoningField {
	return value !== undefined && (REASONING_FIELDS as readonly string[]).includes(value);
}

interface WireDelta {
	content?: string | null;
	reasoning_content?: string | null;
	reasoning?: string | null;
	reasoning_text?: string | null;
	tool_calls?: {
		index?: number;
		id?: string;
		function?: { name?: string; arguments?: string };
	}[];
}

interface WireUsage {
	prompt_tokens?: number;
	completion_tokens?: number;
	total_tokens?: number;
	cached_tokens?: number;
	prompt_cache_hit_tokens?: number;
	prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number } | null;
	completion_tokens_details?: { reasoning_tokens?: number } | null;
}

interface WireChunk {
	id?: string;
	model?: string;
	error?: { message?: string };
	choices?: { delta?: WireDelta; finish_reason?: string | null; usage?: WireUsage | null }[];
	usage?: WireUsage | null;
}

/** User content on the wire; empty text parts are dropped (pi 0.87.1), undefined when nothing is left. */
function userContentToWire(content: string | (TextContent | ImageContent)[]): unknown {
	if (typeof content === "string") return sanitizeSurrogates(content);
	const parts = content
		.filter((block) => block.type !== "text" || block.text.length > 0)
		.map((block) =>
			block.type === "text"
				? { type: "text", text: sanitizeSurrogates(block.text) }
				: { type: "image_url", image_url: { url: `data:${block.mimeType};base64,${block.data}` } },
		);
	return parts.length === 0 ? undefined : parts;
}

/**
 * A tool message's text (pi convertMessages): Chat Completions tool messages are
 * text-only, so images travel in a user message after the results (P36d). An
 * image-only result says "(see attached image)"; an empty one "(no tool output)"
 * (pi 0.80.4: some endpoints reject empty tool content).
 */
function toolResultContentToWire(content: (TextContent | ImageContent)[]): string {
	const text = content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
	// Whitespace-only output counts as none: some providers reject it (pi 1.4).
	if (text.trim() !== "") return sanitizeSurrogates(text);
	return content.some((block) => block.type === "image") ? "(see attached image)" : "(no tool output)";
}

function toWireMessage(message: AgentMessage, replayEmptyReasoning: boolean): Record<string, unknown> | undefined {
	switch (message.role) {
		case "user": {
			const content = userContentToWire(message.content);
			return content === undefined ? undefined : { role: "user", content };
		}
		case "custom": {
			// pi's convertToLlm sends custom messages to the model as user messages.
			const content = userContentToWire(message.content);
			return content === undefined ? undefined : { role: "user", content };
		}
		case "compactionSummary":
			// As in pi's convertToLlm: enters context as a user message wrapped in <summary> tags.
			return {
				role: "user",
				content: sanitizeSurrogates(COMPACTION_SUMMARY_PREFIX + message.summary + COMPACTION_SUMMARY_SUFFIX),
			};
		case "branchSummary":
			return {
				role: "user",
				content: sanitizeSurrogates(BRANCH_SUMMARY_PREFIX + message.summary + BRANCH_SUMMARY_SUFFIX),
			};
		case "assistant": {
			const text = message.content
				.filter((block): block is TextContent => block.type === "text")
				.map((block) => block.text)
				.join("");
			const toolCalls = message.content.filter((block): block is ToolCall => block.type === "toolCall");
			const wire: Record<string, unknown> = {
				role: "assistant",
				content: text === "" ? null : sanitizeSurrogates(text),
			};
			// Same-model reasoning is replayed under the field it arrived in (pi records the
			// field name in thinkingSignature); transformMessages already turned foreign
			// thinking into text, so any thinking block left here is ours.
			const thinking = message.content.filter((block) => block.type === "thinking" && !block.redacted);
			const reasoningText = thinking.map((block) => (block.type === "thinking" ? block.thinking : "")).join("");
			if (reasoningText !== "") {
				const first = thinking[0];
				const field =
					first?.type === "thinking" && isReasoningField(first.thinkingSignature)
						? first.thinkingSignature
						: "reasoning_content";
				wire[field] = sanitizeSurrogates(reasoningText);
			} else if (replayEmptyReasoning) {
				wire.reasoning_content = "";
			}
			if (toolCalls.length > 0) {
				wire.tool_calls = toolCalls.map((toolCall) => ({
					id: toolCall.id,
					type: "function",
					function: { name: toolCall.name, arguments: JSON.stringify(toolCall.arguments) },
				}));
			}
			return wire;
		}
		case "toolResult":
			return {
				role: "tool",
				tool_call_id: message.toolCallId,
				content: toolResultText(toolResultContentToWire(message.content), message.isError),
			};
		case "system":
			// Only reached with midConversationSystemMessages; otherwise the transcript is collapsed first.
			return { role: "system", content: sanitizeSurrogates(renderSystemMessageUpdate(message)) };
	}
}

function toWireMessages(
	systemPrompt: string,
	messages: AgentMessage[],
	replayEmptyReasoning = false,
): Record<string, unknown>[] {
	const wire: Record<string, unknown>[] = [];
	if (systemPrompt !== "") wire.push({ role: "system", content: sanitizeSurrogates(systemPrompt) });
	// Images of a run of tool results go in one user message after the run (pi).
	let images: ImageContent[] = [];
	const flushImages = (): void => {
		if (images.length === 0) return;
		wire.push({
			role: "user",
			content: userContentToWire([{ type: "text", text: TOOL_RESULT_IMAGES_TEXT }, ...images]),
		});
		images = [];
	};
	for (const message of messages) {
		if (message.role !== "toolResult") flushImages();
		// Images the model cannot take were already replaced by transformMessages.
		else images.push(...message.content.filter((block): block is ImageContent => block.type === "image"));
		const converted = toWireMessage(message, replayEmptyReasoning);
		// A user message left with no content (only empty text parts) is skipped, as in pi.
		if (converted) wire.push(converted);
	}
	flushImages();
	return wire;
}

/**
 * Usage of a chunk, verbatim from pi parseChunkUsage: cache reads come from
 * prompt_tokens_details.cached_tokens (OpenAI/OpenRouter), prompt_cache_hit_tokens
 * (DeepSeek) or top-level cached_tokens (Kimi); cache writes are separate;
 * `input` is the uncached remainder and `totalTokens` the sum of the four.
 */
function toUsage(wire: WireUsage): Usage {
	const promptTokens = wire.prompt_tokens || 0;
	const cacheRead =
		wire.prompt_tokens_details?.cached_tokens ?? wire.prompt_cache_hit_tokens ?? wire.cached_tokens ?? 0;
	const cacheWrite = wire.prompt_tokens_details?.cache_write_tokens || 0;
	const input = Math.max(0, promptTokens - cacheRead - cacheWrite);
	const output = wire.completion_tokens || 0;
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		reasoning: wire.completion_tokens_details?.reasoning_tokens || 0,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** finish_reason to StopReason, verbatim from pi mapStopReason: anything unknown is an error. */
function mapStopReason(reason: string): { stopReason: StopReason; errorMessage?: string } {
	switch (reason) {
		case "stop":
		case "end":
			return { stopReason: "stop" };
		case "length":
			return { stopReason: "length" };
		case "function_call":
		case "tool_calls":
			return { stopReason: "toolUse" };
		default:
			return { stopReason: "error", errorMessage: `Provider finish_reason: ${reason}` };
	}
}

function authorityOf(baseUrl: string): string {
	const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(baseUrl);
	return match ? match[1] : "";
}

/**
 * Stream a chat completion from any OpenAI-compatible endpoint. Yields text and
 * reasoning deltas as they arrive, complete tool calls once assembled, and a
 * final `response_end` carrying the full assistant message (pi shape: ordered
 * content blocks, Usage, StopReason).
 */
export async function* streamChatCompletion(
	platform: Platform,
	config: OpenAICompatConfig,
	messages: readonly AgentMessage[],
	options?: {
		signal?: TauAbortSignal;
		maxTokens?: number;
		headers?: Record<string, string | null>;
		thinkingLevel?: ThinkingLevel;
		/** Model of this request; defaults to config.model (P23d, Agent.setModel). */
		model?: string;
	} & Pick<ProviderRequest, "onPayload" | "onResponse" | "onStreamEvent">,
): AsyncGenerator<ChatStreamEvent> {
	const model = options?.model ?? config.model;
	throwIfAborted(options?.signal, "Request aborted");
	// pi v0.80.3 stamps the message at request start, on success and failure alike.
	const startedAt = Date.now();

	const url = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
	const api = config.api ?? OPENAI_COMPLETIONS_API;
	const provider = config.provider ?? "openai-compat";
	const replayEmptyReasoning =
		config.replayEmptyReasoning ?? /(^|[./])deepseek\.com(?=[:/]|$)/i.test(authorityOf(config.baseUrl));
	const transcript = resolveTranscript(messages, config.midConversationSystemMessages);
	const body: Record<string, unknown> = {
		model,
		messages: toWireMessages(
			transcript.systemPrompt,
			transformMessages(transcript.messages, {
				api,
				provider,
				model,
				...(config.input ? { input: config.input } : {}),
				normalizeToolCallId: (id) => normalizeToolCallId(id, provider),
			}),
			replayEmptyReasoning,
		),
		stream: true,
		...(options?.maxTokens !== undefined ? { [config.maxTokensField ?? "max_tokens"]: options.maxTokens } : {}),
		// The thinking level travels on the request (P23d); extraBody still overrides it.
		...(options?.thinkingLevel !== undefined ? { reasoning_effort: options.thinkingLevel } : {}),
		...config.extraBody,
	};
	if (config.includeUsage !== false) body.stream_options = { include_usage: true };
	if (transcript.tools.length > 0) {
		body.tools = transcript.tools.map((tool) => ({
			type: "function",
			function: { name: tool.name, description: tool.description, parameters: tool.parameters },
		}));
	}

	let headers: Record<string, string> = { "content-type": "application/json" };
	if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
	headers = applyHeaderChanges(headers, config.headers);
	// before_provider_headers changes go last, after the configured headers (pi).
	headers = applyHeaderChanges(headers, options?.headers);

	// before_provider_request (P40d, pi) may replace the body.
	const payload = options?.onPayload ? await options.onPayload(body) : body;

	let response: PlatformResponse;
	try {
		response = await withStallTimeout(
			platform.fetch(url, {
				method: "POST",
				headers,
				body: JSON.stringify(payload),
				signal: options?.signal,
			}),
			platform,
			config.stallTimeoutMs,
			"Waiting for response headers",
		);
	} catch (cause) {
		// An aborted fetch surfaces as the platform's own abort rejection; report it as ours.
		throwIfAborted(options?.signal, "Request aborted");
		if (cause instanceof TauError && cause.code === "timeout") throw cause;
		throw new TauError("network_error", `Network request failed: ${describeError(cause)}`, cause);
	}
	await options?.onResponse?.({ status: response.status, headers: responseHeaders(response) });
	if (!response.ok) {
		throw await httpFailure(response);
	}
	if (!response.body) {
		throw new TauError("stream_error", "Response has no body stream");
	}

	const reader = response.body.getReader();
	const decoder = platform.createUtf8Decoder();
	const parser = new SseParser();

	// Content blocks accumulate in arrival order; raw tool-call fragments are
	// attributed as in pi's ensureToolCallBlock (index first, then id, else a new
	// call; id and name are set once) and parsed once complete.
	const blocks: AssistantMessage["content"] = [];
	type RawToolCall = { id: string; name: string; argumentsText: string };
	const rawToolCalls: RawToolCall[] = [];
	const rawByIndex = new Map<number, RawToolCall>();
	const rawById = new Map<string, RawToolCall>();
	let finishReason: string | undefined;
	let mappedStop: { stopReason: StopReason; errorMessage?: string } | undefined;
	let usage: Usage | undefined;
	let responseId: string | undefined;
	let responseModel: string | undefined;
	let reasoningField: ReasoningField | undefined;
	const pendingEvents: ChatStreamEvent[] = [];
	let done = false;

	const appendText = (delta: string): void => {
		const last = blocks.at(-1);
		if (last?.type === "text") last.text += delta;
		else blocks.push({ type: "text", text: delta });
	};
	const appendThinking = (delta: string, field: ReasoningField): void => {
		const last = blocks.at(-1);
		if (last?.type === "thinking") last.thinking += delta;
		else blocks.push({ type: "thinking", thinking: delta, thinkingSignature: field });
	};

	const processData = (data: string): void => {
		if (data === "" || data === "[DONE]") {
			if (data === "[DONE]") done = true;
			return;
		}
		let chunk: WireChunk;
		try {
			chunk = JSON.parse(data) as WireChunk;
		} catch (cause) {
			throw new TauError("invalid_response", `Failed to parse stream chunk: ${data.slice(0, 200)}`, cause);
		}
		options?.onStreamEvent?.(chunk);
		if (chunk.error) {
			throw new TauError("stream_error", chunk.error.message ?? "Provider returned an error in the stream");
		}
		if (chunk.usage) usage = toUsage(chunk.usage);
		if (typeof chunk.id === "string" && chunk.id !== "") responseId ??= chunk.id;
		if (typeof chunk.model === "string" && chunk.model !== "") responseModel ??= chunk.model;
		const choice = chunk.choices?.[0];
		if (!choice) return;
		// Some providers (Moonshot) put usage on the choice instead of the chunk (pi).
		if (!chunk.usage && choice.usage) usage = toUsage(choice.usage);
		if (choice.finish_reason) {
			finishReason = choice.finish_reason;
			mappedStop = mapStopReason(choice.finish_reason);
		}
		const delta = choice.delta;
		if (!delta) return;
		// Reasoning before content: proxies such as LiteLLM put both in one delta, and the
		// thinking must come before the answer (pi 1.3).
		// First non-empty reasoning field wins (`??` used to pick an empty
		// reasoning_content over a populated reasoning field).
		const field = REASONING_FIELDS.find((name) => typeof delta[name] === "string" && delta[name] !== "");
		if (field) {
			const reasoningDelta = delta[field] as string;
			reasoningField ??= field;
			appendThinking(reasoningDelta, reasoningField);
			pendingEvents.push({ type: "reasoning_delta", delta: reasoningDelta });
		}
		if (typeof delta.content === "string" && delta.content !== "") {
			appendText(delta.content);
			pendingEvents.push({ type: "text_delta", delta: delta.content });
		}
		for (const wireToolCall of delta.tool_calls ?? []) {
			const index = typeof wireToolCall.index === "number" ? wireToolCall.index : undefined;
			const id = wireToolCall.id || undefined;
			const name = wireToolCall.function?.name || undefined;
			let entry = index !== undefined ? rawByIndex.get(index) : undefined;
			if (!entry && id) entry = rawById.get(id);
			// tau deviation: a bare arguments fragment (no index, id or name) continues the
			// latest call. pi opens a nameless call for it and the arguments are lost.
			if (!entry && index === undefined && !id && !name) entry = rawToolCalls.at(-1);
			if (!entry) {
				entry = { id: "", name: "", argumentsText: "" };
				rawToolCalls.push(entry);
			}
			if (index !== undefined && !rawByIndex.has(index)) rawByIndex.set(index, entry);
			if (id && !entry.id) {
				entry.id = id;
				rawById.set(id, entry);
			}
			if (name && !entry.name) entry.name = name;
			if (wireToolCall.function?.arguments) entry.argumentsText += wireToolCall.function.arguments;
			if (entry.name !== "") {
				pendingEvents.push({
					type: "tool_call_delta",
					index: rawToolCalls.indexOf(entry),
					...(entry.id ? { id: entry.id } : {}),
					name: entry.name,
					argumentsText: entry.argumentsText,
				});
			}
		}
	};

	try {
		while (!done) {
			throwIfAborted(options?.signal, "Request aborted");
			let readResult: { done: boolean; value?: Uint8Array };
			try {
				readResult = await withStallTimeout(reader.read(), platform, config.stallTimeoutMs, "Response stream");
			} catch (cause) {
				// Reads interrupted by abort reject with the platform's own error; report it as ours.
				throwIfAborted(options?.signal, "Request aborted");
				if (cause instanceof TauError && cause.code === "timeout") throw cause;
				throw new TauError("stream_error", `Stream read failed: ${describeError(cause)}`, cause);
			}
			const { done: readerDone, value } = readResult;
			if (readerDone) break;
			if (!value) continue;
			for (const event of parser.push(decoder.decode(value))) {
				processData(event.data);
				if (done) break;
			}
			yield* pendingEvents.splice(0);
		}
		const tail = decoder.flush();
		if (!done && tail.length > 0) {
			for (const event of parser.push(tail)) processData(event.data);
		}
		if (!done) {
			for (const event of parser.flush()) processData(event.data);
		}
		yield* pendingEvents.splice(0);
	} finally {
		try {
			await reader.cancel();
		} catch {
			// The stream is already finished or errored; nothing to cancel.
		}
	}

	throwIfAborted(options?.signal, "Request aborted");
	// Strict end-of-stream semantics (pi): an error finish_reason fails the request,
	// and so does a stream that ended without any — unless the endpoint is declared
	// not to send one. Thrown as stream errors, so the agent records an error message
	// with the partial content and the retry patterns apply ("ended without").
	if (mappedStop?.stopReason === "error") {
		throw new TauError("stream_error", mappedStop.errorMessage ?? "Provider returned an error stop reason");
	}
	if (mappedStop === undefined && config.supportsFinishReason !== false) {
		throw new TauError("stream_error", "Stream ended without finish_reason");
	}

	const seenIds = new Set<string>();
	const toolCalls: ToolCall[] = rawToolCalls
		.filter((raw) => raw.name !== "")
		.map((raw) => {
			// Malformed arguments fail validation with the text the model sent (pi 1.3).
			const parsed = parseToolCallArguments(raw.argumentsText);
			// A missing or repeated id gets a fresh one: `call_<index>` repeated across turns,
			// and protocols such as Anthropic's require unique tool_use ids.
			let id = raw.id;
			if (id === "" || seenIds.has(id)) id = `call_${uuidv7(platform.randomBytes).replace(/-/g, "").slice(-12)}`;
			seenIds.add(id);
			return {
				type: "toolCall" as const,
				id,
				name: raw.name,
				arguments: parsed.arguments as JsonObject,
				...(parsed.argumentsError !== undefined ? { argumentsError: parsed.argumentsError } : {}),
			};
		});

	for (const toolCall of toolCalls) {
		blocks.push(toolCall);
		yield { type: "tool_call", toolCall };
	}

	const message: AssistantMessage = {
		role: "assistant",
		content: blocks,
		api,
		provider,
		model,
		usage: usage ?? emptyUsage(),
		stopReason: mappedStop?.stopReason ?? (toolCalls.length > 0 ? "toolUse" : "stop"),
		...(finishReason !== undefined ? { rawStopReason: finishReason } : {}),
		...(responseId !== undefined ? { responseId } : {}),
		...(responseModel !== undefined ? { responseModel } : {}),
		timestamp: startedAt,
	};
	yield { type: "response_end", message };
}

/**
 * The OpenAI-compatible transport (P70: `(config, platform)` like the other protocols). Labels: the
 * config's provider (default "openai-compat") and api (default "openai-completions").
 */
export function createOpenAICompatTransport(config: OpenAICompatConfig, platform: Platform): ProviderTransport {
	const transport: ProviderTransport = (request) =>
		streamChatCompletion(platform, config, request.messages, {
			signal: request.signal,
			maxTokens: request.maxTokens,
			headers: request.headers,
			thinkingLevel: request.thinkingLevel,
			model: request.model,
			...(request.onPayload ? { onPayload: request.onPayload } : {}),
			...(request.onResponse ? { onResponse: request.onResponse } : {}),
			...(request.onStreamEvent ? { onStreamEvent: request.onStreamEvent } : {}),
		});
	transport.supportsHeaders = true;
	transport.supportsProviderEvents = true;
	transport.provider = config.provider ?? "openai-compat";
	transport.api = config.api ?? OPENAI_COMPLETIONS_API;
	return transport;
}
