// The model channel (P16, D21; P70, D70): the agent loop and summaries speak to a model through
// one injected function. The kernel speaks no protocol itself: the OpenAI-compatible
// client and the other protocols live in @yophon/tau-providers (or a host's own transport). A
// transport owns its protocol config via closure — the kernel never sees baseUrl/apiKey.
import type { TauError } from "./errors.ts";
import type { ThinkingLevel } from "./extensions.ts";
import type { AgentMessage, AssistantMessage, ToolCall } from "./messages.ts";
import type { TauAbortSignal } from "./platform.ts";

export type { JsonSchema, ToolDefinition } from "./messages.ts";

export type ChatStreamEvent =
	| { type: "text_delta"; delta: string }
	| { type: "reasoning_delta"; delta: string }
	/**
	 * A tool call's arguments so far, while they stream (P38b, pi's toolcall_delta): hosts
	 * show the call before it is complete. `index` tells calls of one response apart.
	 */
	| { type: "tool_call_delta"; index: number; id?: string; name: string; argumentsText: string }
	| { type: "tool_call"; toolCall: ToolCall }
	| { type: "response_end"; message: AssistantMessage };

/**
 * One LLM request (P22, pi TranscriptContext). `messages` is the transcript
 * the agent rebuilt from the session log, system messages included: the
 * leading one carries the prompt and tool declarations, later ones patch them.
 * Transports fold it into their wire shape (resolveTranscript /
 * collapseSystemMessages); there are no separate prompt or tool fields.
 */
export interface TransportRequest {
	messages: AgentMessage[];
	signal?: TauAbortSignal;
	/** Cap on generated tokens (summarization requests set it); maps to the protocol's own knob. */
	maxTokens?: number;
	/**
	 * Header changes from before_provider_headers (P23d, pi ProviderHeaders): a
	 * string adds or replaces, null deletes, case-insensitively, after the
	 * transport's configured headers. Only sent to transports declaring
	 * `supportsHeaders`.
	 */
	headers?: Record<string, string | null>;
	/** "none" asks not to write a prompt cache (pi cacheRetention; summaries set it). Transports without cache writes ignore it. */
	cacheRetention?: "none";
	/** Thinking level of this request (P23d, pi reasoning): OpenAI-compatible → reasoning_effort, Anthropic → effort/budget. */
	thinkingLevel?: ThinkingLevel;
	/** Model of this request (P23d, Agent.setModel); transports fall back to their configured model. */
	model?: string;
	/**
	 * P40d (pi before_provider_request): the request body just before it is sent; a value
	 * returned replaces it. Only sent to transports declaring `supportsProviderEvents`.
	 */
	onPayload?: (payload: unknown) => Promise<unknown>;
	/** P40d (pi after_provider_response): the status and headers, before the stream is read. */
	onResponse?: (response: { status: number; headers: Record<string, string> }) => Promise<void>;
	/** P40d (pi provider_stream_event): each parsed stream event, before it is converted. */
	onStreamEvent?: (data: unknown) => void;
}

/**
 * Streams one LLM response: text, reasoning and tool-call events, then response_end with the
 * whole message. Failures must be normalized to TauError (D14) so the
 * agent converts them into stopReason error/aborted messages.
 */
export type ChatTransport = ((request: TransportRequest) => AsyncGenerator<ChatStreamEvent>) & {
	/** The transport applies TransportRequest.headers; required before before_provider_headers handlers may run (P23d). */
	supportsHeaders?: boolean;
	/** The transport calls onPayload / onResponse / onStreamEvent (P40d); required before those handlers may run. */
	supportsProviderEvents?: boolean;
	/**
	 * P70: the provider label of this channel (pi `provider`), filled by the factory; assistant
	 * messages and model_change entries carry it unless AgentOptions.model overrides it.
	 */
	provider?: string;
	/** P70: the wire API label (pi `api`), filled by the factory, e.g. "openai-completions", "anthropic-messages". */
	api?: string;
};

/**
 * What the host knows about the model an agent talks to (P70, a subset of pi's `Model`; tau has no
 * model database). The protocol details — endpoint, key, what the model accepts — belong to the
 * transport's own config.
 */
export interface ModelInfo {
	/** The model id requests ask for. */
	id: string;
	/** Override for the provider label; default: the transport's, else "unknown". */
	provider?: string;
	/** Override for the API label; default: the transport's, else "unknown". */
	api?: string;
	/** The context window in tokens; the kernel only passes it on (modelInfo): extensions read it (P74). */
	contextWindow?: number;
	/** The model's output limit, when the host knows it; passed on like contextWindow (not sent on turns). */
	maxOutputTokens?: number;
}

/** A run's primary route (P70): the agent's transport and model when the run starts. */
export interface RunRoute {
	transport: ChatTransport;
	model: string;
	/** For notices, e.g. "provider/model". */
	label: string;
}

/**
 * The routing of one run (P70, AgentOptions.fallback): the run's requests go to `transport`; once the
 * agent's retries on a failure are spent it calls `fallBack`, and true means "moved to another
 * route, run this turn again". The kernel knows no chains or reasons — @yophon/tau-providers'
 * createFallback is one such router.
 */
export interface RunRouter {
	readonly transport: ChatTransport;
	fallBack(failure: TauError): boolean;
}

/**
 * What the next request would go out with (P73, D73; Agent.nextRequest): the channel and the request
 * as the loop would build it now, without a signal. Who sends it, with what appended, and how the
 * reply is read is the caller's (the CLI's /btw sends it with a side question appended).
 */
export interface NextRequest {
	transport: ChatTransport;
	request: Omit<TransportRequest, "signal">;
	/** The provider and api labels this agent's assistant messages carry. */
	labels: { provider: string; api: string };
}
