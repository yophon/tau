// The extension events and what their handlers may return (P62: split out of extensions.ts). They
// mirror pi's extension events (pi coding-agent core/extensions/types.ts); see extensions.ts.

import type { TauError } from "./errors.ts";
import type { ExtensionContext, ExtensionHandlerContext } from "./extension-types.ts";
import type {
	AgentMessage,
	AssistantMessage,
	ImageContent,
	JsonValue,
	TextContent,
	ToolResultMessage,
	Usage,
} from "./messages.ts";
import type { TauAbortSignal } from "./platform.ts";
import type { ServiceKey } from "./services.ts";
import type { Tool, ToolEffects, ToolResult } from "./tools.ts";
import type { ChatStreamEvent, ChatTransport } from "./transport.ts";

/** Handler signature, as in pi: returning undefined/void means "no opinion". */
export type ExtensionHandler<E, R = undefined> = (
	event: E,
	ctx: ExtensionHandlerContext,
	// biome-ignore lint/suspicious/noConfusingVoidType: void keeps side-effect-only handlers assignable, matching pi's signature
) => Promise<R | void> | R | void;

/** A subscribed handler as whoever dispatches the event calls it: with the agent's extensionContext(). */
export type SubscribedHandler<E, R = undefined> = (
	event: E,
	ctx: ExtensionContext,
	// biome-ignore lint/suspicious/noConfusingVoidType: as ExtensionHandler
) => Promise<R | void> | R | void;

/** Fired when a run starts: once per prompt() or resume(), and again for each run that continues it. */
export interface AgentStartEvent {
	type: "agent_start";
}

/** Fired when an agent loop ends. */
export interface AgentEndEvent {
	type: "agent_end";
	messages: readonly AgentMessage[];
	/** P122: what prompt() or resume() is about to throw, when the run ends that way (max_turns, a channel that threw before it returned a stream). */
	error?: Error;
}

/** Fired at the start of each turn. */
export interface TurnStartEvent {
	type: "turn_start";
	turnIndex: number;
	timestamp: number;
}

/** How a turn or a run ended (pi AgentActivityOutcome). */
export type ActivityOutcome = "completed" | "aborted" | "error";

/**
 * An entry a boundary handler asks to append (pi SessionBoundaryDraft, the
 * subset tau commits: custom entries and custom messages).
 */
export type BoundaryDraft =
	| { type: "custom"; customType: string; data?: JsonValue }
	| {
			type: "custom_message";
			customType: string;
			content: string | (TextContent | ImageContent)[];
			display?: boolean;
			details?: JsonValue;
	  };

/**
 * What a boundary handler returns (pi BoundaryResult): `entries` replaces the
 * draft list (start from `event.entries` to keep earlier handlers' drafts);
 * `continue: true` asks for one more model request.
 */
export type BoundaryResult = { entries?: BoundaryDraft[]; continue?: boolean } | undefined;

/** The actionable part of a boundary event as each handler sees it (pi BoundaryState minus the context preview). */
export interface BoundaryState {
	entries: BoundaryDraft[];
	continue: boolean;
	outcome: ActivityOutcome;
}

/**
 * Fired at the end of each turn, after the turn's tool calls completed. An
 * actionable boundary (pi 0.87.0): handlers may append drafts, committed in
 * order before the loop decides, and ask for one more request with
 * `continue`. It is ignored when the turn was aborted, when nothing would make a
 * request valid (the context ends with the assistant and nothing is queued), when an
 * errored turn would send the same request again, and when the host's finishTurn
 * ended the run (reported to the error sink, except for an abort).
 */
export interface TurnEndEvent extends BoundaryState {
	type: "turn_end";
	turnIndex: number;
	message: AssistantMessage;
	toolResults: ToolResultMessage[];
	/** Session entry of the assistant message. */
	messageEntryId: string;
	/** Session entries of the tool results, in order. */
	toolResultEntryIds: string[];
	/**
	 * P76: the error the transport threw for this attempt, as thrown (D14: a TauError; a protocol
	 * package may have annotated it). Absent when a response arrived — also for a response_end
	 * message that carries stopReason error. The message holds its text. P78a: a stream that ended
	 * without response_end gets the kernel's TauError("stream_error") here.
	 */
	failure?: TauError;
}

/** Fired before a run settles: the last actionable boundary (pi 0.87.0). Same result as turn_end. */
export interface AgentBeforeSettleEvent extends BoundaryState {
	type: "agent_before_settle";
}

/**
 * Fired once a prompt has fully settled — retries, compaction, follow-ups and
 * continuations are over and the agent is idle (pi 0.80.4/1.1.0). P122: also for a prompt whose
 * input a handler took over (no agent_start or agent_end then). Runs started from its handlers
 * begin after every handler returned.
 */
export interface AgentSettledEvent {
	type: "agent_settled";
	/** Whether the run stopped because it was cancelled. The last reply may still be complete (stopReason "stop"). */
	aborted: boolean;
	/** P122: what prompt() or resume() throws, when the run ended that way. */
	error?: Error;
}

/**
 * Fired before each LLM call with the conversation about to be sent — system
 * messages excluded (pi). Handlers may return a replacement or edit
 * `event.messages` in place; the prompt and tool state is restored after each.
 */
export interface ContextEvent {
	type: "context";
	messages: AgentMessage[];
}

/**
 * Fired before each LLM call after every `context` handler, with the full
 * transcript including system messages (pi 0.87.0). The result is sent as
 * returned: the handler owns the prompt and tool declarations. Keep the
 * leading system message (replace a dropped prefix with getCurrentSystemMessage()).
 */
export interface ContextWithSystemEvent {
	type: "context_with_system";
	messages: AgentMessage[];
}

export type ContextEventResult = { messages?: AgentMessage[] } | undefined;

/**
 * Fired once per request, after the context handlers (P76, pi prepareRequest): handlers may route
 * this one request to another transport or model. The agent's own model and transport stay as they
 * are (no model_change); the next request starts from them again.
 */
export interface PrepareRequestEvent {
	type: "prepare_request";
	turnIndex: number;
	/** Where the request would go: the run's transport and the agent's model, or an earlier handler's choice. */
	transport: ChatTransport;
	model: string;
	signal?: TauAbortSignal;
}

/** Handlers apply in order, each seeing the previous one's choice. */
export type PrepareRequestEventResult = { transport?: ChatTransport; model?: string } | undefined;

/** Fired once per prompt() or resume(), after input handling and before its first run. */
export interface BeforeAgentStartEvent {
	type: "before_agent_start";
	prompt: string;
	systemPrompt: string;
}

/** Payload for sendMessage and before_agent_start message injection (pi's CustomMessage pick). */
export interface CustomMessageInput {
	customType: string;
	content: string;
	display?: boolean;
	details?: unknown;
}

/** systemPrompt replacements chain; injected messages accumulate across extensions, as in pi. */
export type BeforeAgentStartEventResult = { systemPrompt?: string; message?: CustomMessageInput } | undefined;

/**
 * Fired when a message starts: for an assistant message when it begins streaming (the message is
 * partial), for every other message that enters the session (user, custom, tool result) just before
 * its message_end.
 */
export interface MessageStartEvent {
	type: "message_start";
	message: AgentMessage;
}

/** Fired per stream event while an assistant message streams. */
export interface MessageUpdateEvent {
	type: "message_update";
	message: AssistantMessage;
	/** Deviation from pi: carries tau's ChatStreamEvent instead of pi's AssistantMessageEvent. */
	event: ChatStreamEvent;
}

/** Fired when a message is finalized. Handlers may replace it (same role required). */
export interface MessageEndEvent {
	type: "message_end";
	message: AgentMessage;
}

export type MessageEndEventResult = { message?: AgentMessage } | undefined;

/** Fired when a tool starts executing (after tool_call passed the block gate). */
export interface ToolExecutionStartEvent {
	type: "tool_execution_start";
	toolCallId: string;
	toolName: string;
	args: Record<string, unknown>;
	/** Set when another tool (for example a codemode script) issued this call. */
	parentToolCallId?: string;
}

/** Fired with streaming partial output during tool execution (e.g. bash stdout chunks). */
export interface ToolExecutionUpdateEvent {
	type: "tool_execution_update";
	toolCallId: string;
	toolName: string;
	args: Record<string, unknown>;
	partialOutput: string;
	stream?: "stdout" | "stderr";
	/** Set when another tool issued this call. */
	parentToolCallId?: string;
}

/** Fired when a tool finishes executing, before tool_result. */
export interface ToolExecutionEndEvent {
	type: "tool_execution_end";
	toolCallId: string;
	toolName: string;
	result: ToolResult;
	/** Milliseconds tool.execute took (pi 1.1.0). */
	durationMs?: number;
	/** Set when another tool issued this call. */
	parentToolCallId?: string;
}

/** Fired when a session is started or resumed. */
export interface SessionStartEvent {
	type: "session_start";
	reason: "startup" | "resume" | "reload";
}

/** Fired before the extension runtime is torn down. */
export interface SessionShutdownEvent {
	type: "session_shutdown";
	reason: "quit";
}

/** Fired when the session name changes. */
export interface SessionInfoChangedEvent {
	type: "session_info_changed";
	name: string | undefined;
}

/**
 * Receives the errors of isolated handlers — notifications (agent_start, turn_start, agent_end,
 * session_start, …) and the turn_end and agent_before_settle boundaries — and the failures the
 * kernel reports on its own (a tool guard that threw, a cleanup that failed). P117: installing one
 * only chooses where they go. Without one they are kept in registry.unhandledErrors, and a run does
 * the same either way: the failing handler is skipped and the remaining ones still run.
 */
export type ExtensionErrorSink = (failure: { event: string; error: Error }) => void;

/**
 * Extensions talking to each other (pi EventBus): one bus per registry, shared by
 * all its extensions. Handlers run synchronously in subscription order; a throwing
 * or rejecting handler is reported to the error sink as `events:<channel>`.
 */
export interface EventBus {
	/** Stable identity shared by all views of one registry, for per-registry WeakMap keys. */
	readonly registryKey: object;
	emit(channel: string, data: unknown): void;
	on(channel: string, handler: (data: unknown) => void): () => void;
	/**
	 * P101: the service published for `key` in this bus's registry (registry.service), for code that
	 * holds only the bus. An extension's view throws stale_extension once that extension went.
	 */
	service<T>(key: ServiceKey<T>): T | undefined;
}

/** Where input came from (pi InputSource; tau has no RPC mode). */
export type InputSource = "interactive" | "extension";

/** Fired when input arrives, before it is committed or queued (pi). */
export interface InputEvent {
	type: "input";
	text: string;
	/** Image blocks of the input, if any. */
	images?: ImageContent[];
	source: InputSource;
	/** How the input is queued while a run streams; undefined for a new prompt (pi). */
	streamingBehavior?: "steer" | "followUp";
}

export type InputEventResult =
	| { action: "continue" }
	| { action: "transform"; text: string; images?: ImageContent[] }
	| { action: "handled" };

/** What steer()/followUp() did with the input (pi 0.99.0 QueuedInputDisposition). */
export type QueuedInputDisposition = "queued" | "handled";

/** Fired before a tool executes. To modify arguments, mutate `event.input` in place. */
export interface ToolCallEvent {
	type: "tool_call";
	toolCallId: string;
	toolName: string;
	input: Record<string, unknown>;
	/** What the tool says a call does (P128). */
	effects?: Readonly<ToolEffects>;
	/** Set when another tool (for example a codemode script) issued this call. */
	parentToolCallId?: string;
}

export interface ToolCallEventResult {
	/** Block tool execution. To modify arguments, mutate `event.input` in place instead. */
	block?: boolean;
	/** The call's error result, as it is; without one it is "Tool call blocked by extension". */
	reason?: string;
	/**
	 * With `block`: hint that the agent should stop after the current tool batch
	 * (pi 0.84.1). The run ends early only when every finalized result of the
	 * batch asks for it; before_tool_execution blocks never do (D20).
	 */
	terminate?: boolean;
}

/**
 * Fired once a call's arguments are final and valid, before it starts (P75, D75; pi's
 * beforeToolCall): after every tool_call handler, the abort check and argument validation,
 * inside the preflight lock. Handlers run in registration order and may block the call;
 * the first block wins. A package that rules on calls hooks it here (@yophon/tau-permissions does).
 */
export interface BeforeToolExecutionEvent {
	type: "before_tool_execution";
	toolCallId: string;
	toolName: string;
	/**
	 * The arguments the tool will get: tool_call handlers' rewrites applied, validated. P98: frozen
	 * (nested fields too), so what a guard approves is what runs; the tool gets a copy.
	 */
	input: Readonly<Record<string, unknown>>;
	/** The registered tool (fields other packages add to Tool by declaration merging included). */
	tool: Tool;
	/** The tool_call event its handlers saw, as they left it (packages may annotate it, keyed by the object). */
	call: ToolCallEvent;
	/** Set when another tool (for example a codemode script) issued this call. */
	parentToolCallId?: string;
	/** The run's signal: a handler waiting on someone should give up when it fires. */
	signal?: TauAbortSignal;
	/**
	 * P98: set when an ancestor's registry runs this event for a descendant's call (a subagent's
	 * tool call goes past the parent's guards too). A guard restricts here as anywhere; a step that
	 * would ask should leave the asking to the descendant's own approval step (@yophon/tau-permissions).
	 */
	inherited?: boolean;
}

/**
 * A block: `reason` becomes the call's error result as it is (no terminate, no execution events);
 * without one the result is "Tool call blocked by extension".
 */
export type BeforeToolExecutionEventResult = { block: true; reason?: string } | undefined;

/** Fired after a tool executed, before the result enters the conversation. */
export interface ToolResultEvent {
	type: "tool_result";
	toolCallId: string;
	toolName: string;
	/** Set when another tool issued this call. */
	parentToolCallId?: string;
	input: Record<string, unknown>;
	/** What the tool says a call does (P128). */
	effects?: Readonly<ToolEffects>;
	content: (TextContent | ImageContent)[];
	details?: JsonValue;
	isError: boolean;
	/** Usage from the tool execution itself, if any. */
	usage?: Usage;
	/**
	 * Machine-readable result for tools that declare an `outputSchema`. Handlers that
	 * redact `content` should also replace this; replacing `content` alone drops it.
	 */
	structuredContent?: JsonValue;
}

/**
 * Partial overrides of a tool result (pi ToolResultEventResult). Omitted fields stay,
 * except that replacing `content` without returning `structuredContent` drops the
 * structured content, because it may no longer match.
 */
export interface ToolResultEventResult {
	content?: (TextContent | ImageContent)[];
	details?: JsonValue;
	structuredContent?: JsonValue;
	isError?: boolean;
	usage?: Usage;
}

/**
 * Fired when an extension switches models (api.setModel, ctx.writer.setModel): before the switch,
 * where a handler may cancel or pick another model, and after it. agent.setModel() does not fire it;
 * a host that wants its own switches to pass through the handlers calls registry.runModelSelectBefore
 * and registry.notifyModelSelected itself.
 */
export interface ModelSelectEvent {
	type: "model_select";
	phase: "before" | "after";
	currentModel: string;
	requestedModel: string;
	selectedModel: string;
}

export type ModelSelectEventResult = { cancel?: boolean; reason?: string; model?: string } | undefined;

/**
 * Thinking levels (pi; tau's "none" is pi's "off"). "max" sits above xhigh (pi 0.80.6). P79: the
 * thinking_level_select event an interactive host fires is @yophon/tau-host-ext's.
 */
export type ThinkingLevel = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/**
 * Every event an extension can subscribe to, with what its handlers may return (P71, D71). The
 * kernel's own events are listed here. Hosts and extension packages add theirs by declaration
 * merging — `declare module "@yophon/tau-kernel" { interface ExtensionEventMap { … } }` — and own
 * them at run time (`HostExtensionPoints.events`, `api.defineEvent`): @yophon/tau-host-ext adds
 * user_bash, ui_prompt_start, ui_prompt_end, project_trust, command_prompt and
 * thinking_level_select; @yophon/tau-sessions adds session_before_tree, session_tree,
 * session_before_fork and session_before_switch; @yophon/tau-ext-resources adds
 * resources_discover; other packages add their own the same way.
 */
export interface ExtensionEventMap {
	agent_start: { event: AgentStartEvent; result: undefined };
	agent_end: { event: AgentEndEvent; result: undefined };
	agent_before_settle: { event: AgentBeforeSettleEvent; result: BoundaryResult };
	agent_settled: { event: AgentSettledEvent; result: undefined };
	turn_start: { event: TurnStartEvent; result: undefined };
	turn_end: { event: TurnEndEvent; result: BoundaryResult };
	input: { event: InputEvent; result: InputEventResult };
	context: { event: ContextEvent; result: ContextEventResult };
	context_with_system: { event: ContextWithSystemEvent; result: ContextEventResult };
	prepare_request: { event: PrepareRequestEvent; result: PrepareRequestEventResult };
	before_agent_start: { event: BeforeAgentStartEvent; result: BeforeAgentStartEventResult };
	message_start: { event: MessageStartEvent; result: undefined };
	message_update: { event: MessageUpdateEvent; result: undefined };
	message_end: { event: MessageEndEvent; result: MessageEndEventResult };
	tool_call: { event: ToolCallEvent; result: ToolCallEventResult };
	before_tool_execution: { event: BeforeToolExecutionEvent; result: BeforeToolExecutionEventResult };
	tool_execution_start: { event: ToolExecutionStartEvent; result: undefined };
	tool_execution_update: { event: ToolExecutionUpdateEvent; result: undefined };
	tool_execution_end: { event: ToolExecutionEndEvent; result: undefined };
	tool_result: { event: ToolResultEvent; result: ToolResultEventResult };
	model_select: { event: ModelSelectEvent; result: ModelSelectEventResult };
	session_start: { event: SessionStartEvent; result: undefined };
	session_shutdown: { event: SessionShutdownEvent; result: undefined };
	session_info_changed: { event: SessionInfoChangedEvent; result: undefined };
}

/** The name of a kernel event or of an event a host or extension package declared (P71). */
export type EventName = keyof ExtensionEventMap & string;
/** The event object handlers of `K` receive. */
export type EventOf<K extends EventName> = ExtensionEventMap[K]["event"];
/** What handlers of `K` may return. */
export type ResultOf<K extends EventName> = ExtensionEventMap[K]["result"];

/**
 * What the owner of a non-kernel event (a host, or the extension package that defined it) gets
 * to dispatch it (P71): the handlers in subscription order, to run with its own semantics
 * (chaining, short-circuits, first decisive answer…), and the registry's error rules.
 */
export interface EventChannel<K extends EventName> {
	/** A snapshot of the handlers, in subscription order. */
	handlers(): readonly SubscribedHandler<EventOf<K>, ResultOf<K>>[];
	/** Run one handler; its failure is reported (the error sink, else unhandledErrors) and counts as no result. */
	guarded<R>(run: () => R | Promise<R>): Promise<R | undefined>;
	/** A notification: every handler in order; one failing is reported and does not stop the rest. */
	notify(event: EventOf<K> & { type: string }, ctx: ExtensionContext): Promise<void>;
}
