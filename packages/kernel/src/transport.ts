// The model channel (P16, D21; P70, D70): the agent loop and summaries speak to a model through
// one injected function. The kernel speaks no protocol itself: the OpenAI-compatible
// client and the other protocols live in @yophon/tau-providers (or a host's own transport). A
// transport owns its protocol config via closure — the kernel never sees baseUrl/apiKey.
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
	/** "none" asks not to write a prompt cache (pi cacheRetention; summaries set it). Transports without cache writes ignore it. */
	cacheRetention?: "none";
	/** Thinking level of this request (P23d, pi reasoning): OpenAI-compatible → reasoning_effort, Anthropic → effort/budget. */
	thinkingLevel?: ThinkingLevel;
	/** Model of this request (P23d, Agent.setModel); transports fall back to their configured model. */
	model?: string;
}

/**
 * Streams one LLM response: text, reasoning and tool-call events, then response_end with the
 * whole message. Failures must be normalized to TauError (D14) so the
 * agent converts them into stopReason error/aborted messages.
 *
 * P114: a transport is trusted host code, and the message it ends with must be plain data — objects,
 * arrays and primitives as JSON has them, with no accessors, proxies or references the transport (or
 * anything else) goes on editing. The kernel takes that for granted: it freezes the reply in place
 * when it is committed and uses that one object for the log, the assistant_message event and the tool
 * calls it runs, without copying it first. A reply that breaks this (a getter for a tool call's
 * arguments, say) can be logged with one value and run with another.
 */
export type ChatTransport = ((request: TransportRequest) => AsyncGenerator<ChatStreamEvent>) & {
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
