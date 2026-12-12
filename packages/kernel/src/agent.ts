import { AbortHandle } from "./abort.ts";
import type { AgentInternals } from "./agent-internals.ts";
import { SessionError, TauError, toError } from "./errors.ts";
import type {
	ActivityOutcome,
	BoundaryDraft,
	ExtensionCapabilities,
	ExtensionContext,
	ExtensionRegistry,
	ExtensionToolContext,
	InputSource,
	QueuedInputDisposition,
	ReadonlySessionManager,
	ThinkingLevel,
} from "./extensions.ts";
import {
	type AgentMessage,
	type AssistantMessage,
	type CustomMessage,
	combineUsage,
	emptyUsage,
	type ImageContent,
	type SystemMessage,
	type ToolCall,
	type ToolResultMessage,
	toolCallsOf,
	type Usage,
	type UserContent,
	type UserMessage,
	userContentText,
} from "./messages.ts";
import { type LeafMove, type LeafMoveResult, type LeafMoveState, runLeafMove } from "./navigation.ts";
import { type ExecuteToolOptions, NestedToolCallRunner } from "./nested-calls.ts";
import { PendingMessageQueue, type QueueMode } from "./pending-queue.ts";
import { defaultPlatform, type Platform, type TauAbortSignal } from "./platform.ts";
import {
	buildContextEntries,
	buildSessionProjection,
	diffSystemPromptSections,
	getCurrentSystemMessage,
	getCurrentSystemPrompt,
	getCurrentTools,
	getToolStateChanges,
	normalizeMessageContent,
	type ProjectedEntry,
	type SessionProjection,
	sessionEntryToContextMessages,
	sumSessionUsage,
	toToolDeclaration,
} from "./projection.ts";
import {
	type CompactionResult,
	type ContextEditableContent,
	InMemorySessionStore,
	type SessionEntry,
	type SessionMetadata,
	SessionRecorder,
	type UsageEntryInput,
} from "./session.ts";
import {
	normalizeToolOutcome,
	PreflightLock,
	type ToolBatch,
	ToolBatchRunner,
	type ToolOutcome,
	type ToolScheduling,
} from "./tool-batch.ts";
import { ToolState, withoutHiddenDeclarations } from "./tool-state.ts";
import {
	assertToolSchema,
	errorResult,
	hasToolSchema,
	type Tool,
	type ToolExecutionMode,
	type ToolInfo,
	type ToolResult,
	type ToolUpdateStream,
} from "./tools.ts";
import type { ChatTransport, ModelInfo, NextRequest } from "./transport.ts";
import { pullResponse } from "./turn-stream.ts";
import { uuidv7 } from "./uuid.ts";

/**
 * What holds the agent. One at a time (pi: a run and a branch summary never overlap); a second
 * entry throws TauError("busy"). P74: a compaction no longer holds it (it is an extension's).
 */
export type AgentOperation = "prompt" | "resume" | "navigate";

/** A live run. Subscriptions receive future events only. */
export interface AgentRun {
	readonly done: Promise<void>;
	subscribe(listener: (event: AgentEvent) => void): () => void;
	abort(reason?: string): void;
}

/** Keep consuming independently of observers, without buffering a second transcript. */
function startRun(open: (signal: TauAbortSignal) => AsyncGenerator<AgentEvent>, signal?: TauAbortSignal): AgentRun {
	const handle = new AbortHandle();
	handle.follow(signal);
	const listeners = new Set<(event: AgentEvent) => void>();
	let closed = false;
	const done = (async () => {
		let observerError: Error | undefined;
		try {
			for await (const event of open(handle.signal)) {
				for (const listener of [...listeners]) {
					try {
						listener(event);
					} catch (error) {
						listeners.delete(listener);
						observerError ??= toError(error);
					}
				}
			}
			if (observerError) throw observerError;
		} finally {
			closed = true;
			listeners.clear();
			handle.unfollow();
		}
	})();
	return {
		done,
		subscribe(listener) {
			if (!closed) listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		abort(reason = "Aborted") {
			if (!closed) handle.abort(new TauError("aborted", reason));
		},
	};
}

/** What Agent.setModel switches along with the model (P28). */
export interface SetModelOptions {
	/** The new model's transport; omitted = keep the current one. */
	transport?: ChatTransport;
	/** Provider label for messages and the model_change entry (pi `provider`). */
	provider?: string;
	/** Wire API label for messages (pi `api`), e.g. "anthropic-messages". */
	api?: string;
	/** The new model's context window (what extensions read as modelInfo); present-but-undefined clears it. */
	contextWindow?: number | undefined;
	/** The new model's output limit (what extensions read as modelInfo); present-but-undefined clears it. */
	maxOutputTokens?: number | undefined;
}

export interface AgentOptions {
	/**
	 * What the host knows about the model (P70): its id, the context window and output limit, and
	 * optional overrides of the provider/api labels messages carry (default: the transport's).
	 */
	model: ModelInfo;
	/**
	 * The model channel (P16; P70: required — the kernel speaks no protocol itself). The
	 * transport owns all protocol details (baseUrl, apiKey, wire format) and carries the
	 * provider/api labels; @yophon/tau-providers has the OpenAI-compatible, Anthropic, OpenAI
	 * Responses and Gemini ones. setModel switches it between requests.
	 */
	transport: ChatTransport;
	/** Host platform. Defaults to WinterTC-style globals via defaultPlatform(). */
	platform?: Platform;
	systemPrompt?: string;
	tools?: Tool[];
	/** Pre-loaded extensions (ExtensionRegistry.load). Extension tools override same-name base tools. */
	extensions?: ExtensionRegistry;
	/**
	 * Members a host adds to every ExtensionContext this agent builds (P77b, D77b: the CLI's `ui` and
	 * `isProjectTrusted`, with @yophon/tau-host-ext's hostUiContext). The kernel only passes them on.
	 * `ctx` returns the context being built (a member may need it, e.g. to dispatch an event around a
	 * dialog). A member named like a kernel member is a TauError("invalid_options").
	 */
	hostContext?: (ctx: () => ExtensionContext) => object;
	/** Host capabilities exposed to extensions through ctx.capabilities. */
	capabilities?: Omit<ExtensionCapabilities, "platform"> & { platform?: Platform };
	/**
	 * Seed conversation. Without `session` the messages are appended to the
	 * agent's in-memory log. With `session` the log is the session itself and
	 * this only serves as the `messages` view until the session's projection is
	 * loaded (hosts pass what restoreSession returned).
	 */
	initialMessages?: AgentMessage[];
	/**
	 * Session the agent logs to. The log is the only source of model context
	 * (P22): `messages` is its projection and every request is rebuilt from it.
	 * Absent = a private InMemorySessionStore, so there is one code path.
	 */
	session?: SessionRecorder;
	/** Optional cap on model turns within one prompt (runaway tool loops); default: none. */
	maxTurnsPerPrompt?: number;
	steeringMode?: QueueMode;
	followUpMode?: QueueMode;
	/**
	 * P53c (yo-agent): how many times in a row a reply cut off by the output cap (stopReason "length",
	 * no tool calls) is continued with a request to go on. 0 (the default, pi) ends the run there.
	 */
	continueAfterLength?: number;
	/** Initial thinking level sent with every request (P23d); undefined = the endpoint's default. */
	thinkingLevel?: ThinkingLevel;
	/**
	 * Tool batch execution mode (P18, mirrors pi AgentLoopConfig.toolExecution).
	 * Default "parallel" — pi's default: preflight (tool_call, before_tool_execution) stays
	 * sequential in source order, then allowed tools execute concurrently. Any
	 * tool marked executionMode:"sequential" in a batch downgrades that whole
	 * batch to sequential (pi dispatch semantics).
	 */
	toolExecution?: ToolExecutionMode;
	/** Optional batch limits, resource keys and cooperative tool timeouts. */
	toolScheduling?: ToolScheduling;
	/**
	 * Lock serializing tool-call preflight (the tool_call and before_tool_execution hooks;
	 * D22-2, P75). Agents a host gives the same lock (a host's child agents, several agents
	 * before one prompt UI) never run those hooks for two calls at once — a hook that asks
	 * the user never opens two prompts. Absent: the agent's own.
	 */
	preflightLock?: PreflightLock;
	/**
	 * Before every LLM request, rebuild the projection from a JSON round trip of
	 * the session log and require it to equal the conversation about to be sent
	 * (P22: model-visible means logged). A mismatch is a kernel bug and throws
	 * TauError("invalid_state"). Default true.
	 */
	verifyTranscript?: boolean;
	/**
	 * Called after each turn's assistant message and tool results are final,
	 * before turn_end (pi AgentLoopConfig.finishTurn). Returning { action: "end" }
	 * ends the run after turn_end without draining the queues — e.g. a "done"
	 * tool or a soft turn budget; messages already queued still get a
	 * continuation run, as in pi. pi's "continue" is reserved (see docs/archive/2026-12-09/pi-parity.md).
	 * Ignored when the turn errored or was aborted.
	 */
	finishTurn?: (
		turn: { message: AssistantMessage; toolResults: readonly ToolResultMessage[] },
		signal?: TauAbortSignal,
		// biome-ignore lint/suspicious/noConfusingVoidType: void keeps side-effect-only callbacks assignable, as pi
	) => Promise<{ action: "end" } | undefined | void> | { action: "end" } | undefined | void;
}

export type AgentEvent =
	| { type: "text_delta"; delta: string }
	| { type: "reasoning_delta"; delta: string }
	/** A tool call's arguments so far, while the model writes them (P38b, pi's toolcall_delta). */
	| { type: "tool_call_delta"; index: number; name: string; argumentsText: string }
	| { type: "assistant_message"; message: AssistantMessage }
	| { type: "user_message"; message: UserMessage | CustomMessage }
	| { type: "tool_start"; toolCall: ToolCall }
	| { type: "tool_update"; toolCall: ToolCall; partialOutput: string; stream?: ToolUpdateStream }
	| { type: "tool_result"; toolCall: ToolCall; result: ToolResult; durationMs?: number }
	| { type: "agent_end"; messages: readonly AgentMessage[] }
	| { type: "agent_settled"; aborted: boolean };

/** No cap unless the host sets one (pi, Claude Code and Codex do not cap a prompt; Esc stops a run). */
const DEFAULT_MAX_TURNS = Number.POSITIVE_INFINITY;

/** Text of the latest user/custom message — the "prompt" a resumed run answers. */
function lastPromptText(messages: readonly AgentMessage[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role === "user") return userContentText(message.content);
		if (message.role === "custom") {
			return typeof message.content === "string" ? message.content : userContentText(message.content);
		}
	}
	return "";
}

/**
 * Minimal agent loop: send conversation, stream the reply, execute requested
 * tools, repeat until the model stops asking for tools and no follow-up is
 * queued. Conversation state lives in the session log (P22): every write is an
 * append, `messages` is the log's projection, and each LLM request is built
 * from it.
 *
 * Event ordering per turn (extensions are notified before the host sees the
 * corresponding AgentEvent, so extensions can rewrite content first):
 * turn_start → context → message_start → message_update* → message_end →
 * tool batch → drain steering → turn_end.
 *
 * Tool batch ordering depends on the execution mode (P18). Sequential (explicit
 * config, or any tool in the batch marked executionMode:"sequential"): per tool
 * [tool_call → tool_execution_start → tool_execution_update* →
 * tool_execution_end → tool_result], one tool at a time. Parallel (default,
 * pi's): [tool_call → tool_execution_start] serially in source order for the
 * whole batch, then execution_update/end in completion order interleaved, then
 * tool_result messages committed in source order.
 */
export class Agent {
	/** The view of private state the split-out modules read (P51: agent-internals.ts). */
	private readonly internals: AgentInternals = this.exposeInternals();
	/** The tool set (P50: tool-state.ts). */
	private readonly toolState = new ToolState(this.internals);
	/** Projection of the session log (frozen; replaced after every write). */
	private projection: readonly AgentMessage[] = Object.freeze([]);
	/** Source entry of each projected message (pi _entryIdsByMessage). */
	private entryIds = new WeakMap<AgentMessage, string>();
	/** The active path and its projection as of the last refresh (for sync estimates). */
	private activePath: readonly SessionEntry[] = [];
	private activeProjection: SessionProjection = { entries: [], messages: [] };
	/** Session-wide billed usage as of the last refresh (sumSessionUsage). */
	private sessionUsage: Usage = emptyUsage();
	/** Every entry and the store metadata as of the last refresh (backs ctx.sessionManager). */
	private allEntries: readonly SessionEntry[] = [];
	private entriesById = new Map<string, SessionEntry>();
	private sessionMetadata: SessionMetadata | undefined;
	private readonlySessionManager: ReadonlySessionManager | undefined;
	private readonly platform: Platform;
	/** Replaced, not mutated, when setModel switches provider (P28; P70: AgentOptions.model). */
	private currentModelInfo: ModelInfo;
	private currentTransport: ChatTransport;
	private readonly systemPrompt: string | undefined;
	private readonly baseTools: Tool[];
	private readonly extensions: ExtensionRegistry | undefined;
	private hostContext: AgentOptions["hostContext"];
	private readonly capabilities: ExtensionCapabilities;
	private readonly maxTurnsPerPrompt: number;
	private readonly steeringQueue: PendingMessageQueue;
	private readonly followUpQueue: PendingMessageQueue;
	private readonly session: SessionRecorder;
	private readonly continueAfterLength: number;
	/** Model of this agent's requests (Agent.setModel; starts as AgentOptions.model.id). */
	private currentModel: string;
	private currentThinkingLevel: ThinkingLevel | undefined;
	private readonly toolExecution: ToolExecutionMode;
	private readonly verifyTranscript: boolean;
	/** Custom messages held for the next run's context (sendMessage deliverAs:"nextTurn"). */
	private readonly pendingNextTurn: CustomMessage[] = [];
	/**
	 * The single writer: every log append (and the projection refresh after it)
	 * runs here in order. Sync extension actions enqueue without awaiting; their
	 * failure is held in `writeFailure` and rethrown at the next flushWrites().
	 */
	private writes: Promise<unknown> = Promise.resolve();
	private writeFailure: Error | undefined;
	private pendingRefresh: "initial" | "branch" | "entries" | undefined;
	/** The operation holding the agent, if any (prompt/resume/moveLeaf). */
	private operation: AgentOperation | undefined;
	/** Extension sendMessage calls made while a navigation holds the agent; appended when it ends. */
	private readonly heldMessages: { message: CustomMessage; triggerTurn: boolean }[] = [];
	/** Custom messages sent with triggerTurn:false while the loop runs; committed after the current turn_end (pi 0.84.4). */
	private readonly afterTurnMessages: CustomMessage[] = [];
	/** Whether the current prompt reached the turn loop (agent_settled fires only then). */
	private runEntered = false;
	/** True while agent_settled handlers run; runs they start wait until all returned (pi 0.87.1). */
	private settling = false;
	private readonly deferredStarts: (() => void)[] = [];
	private readonly finishTurn: AgentOptions["finishTurn"];
	/** Runs tool batches: preflight (hooks, validation), execution, result hooks. */
	private readonly toolRunner: ToolBatchRunner;
	private readonly preflightLock: PreflightLock;
	/** Calls tools make through ctx.executeTool(), and their record per model-issued call. */
	private readonly nestedCalls: NestedToolCallRunner;
	/** Declared tools that prepareLoadout hooks leave out of requests (pi _hiddenDeclarations). */
	private hiddenDeclarations: ReadonlySet<string> = new Set();
	/**
	 * True only while the LLM turn loop is in flight — pi's isStreaming. Hooks
	 * that fire before the loop (input, before_agent_start) see false, so their
	 * sendMessage lands immediately instead of being queued as steering.
	 */
	private looping = false;
	/** Abort handle of the operation in flight; abort() and ctx.abort() fire it. */
	private activeAbort: AbortHandle | undefined;

	constructor(options: AgentOptions) {
		this.platform = options.platform ?? defaultPlatform();
		// The types require both; a JS caller that leaves the transport out gets a plain message (P70).
		if (!options.transport) {
			throw new TauError(
				"invalid_options",
				"AgentOptions.transport is required: the kernel speaks no protocol itself (use a transport from @yophon/tau-providers or your own)",
			);
		}
		this.currentModelInfo = options.model;
		this.currentTransport = options.transport;
		this.systemPrompt = options.systemPrompt;
		this.baseTools = [...(options.tools ?? [])];
		for (const tool of this.baseTools) assertToolSchema(tool);
		this.extensions = options.extensions;
		this.hostContext = options.hostContext;
		this.capabilities = { ...options.capabilities, platform: this.platform };
		const seed = (options.initialMessages ?? []).map(normalizeMessageContent);
		this.projection = Object.freeze(seed);
		if (options.session) {
			this.session = options.session;
			this.enqueueBackground(async () => {
				await this.refresh("initial");
			});
		} else {
			const store = new InMemorySessionStore(
				{ id: uuidv7(this.platform.randomBytes), cwd: "/", timestamp: new Date().toISOString() },
				this.platform.randomBytes,
			);
			this.session = SessionRecorder.attach(store, null);
			if (seed.length > 0) {
				this.enqueueBackground(async () => {
					for (const message of seed) await this.session.recordMessage(message);
					await this.refresh("initial");
				});
			}
		}
		this.maxTurnsPerPrompt = options.maxTurnsPerPrompt ?? DEFAULT_MAX_TURNS;
		this.steeringQueue = new PendingMessageQueue(options.steeringMode ?? "one-at-a-time");
		this.followUpQueue = new PendingMessageQueue(options.followUpMode ?? "one-at-a-time");
		this.continueAfterLength = Math.max(0, options.continueAfterLength ?? 0);
		this.currentModel = options.model.id;
		this.currentThinkingLevel = options.thinkingLevel;
		this.toolExecution = options.toolExecution ?? "parallel";
		this.verifyTranscript = options.verifyTranscript ?? true;
		this.finishTurn = options.finishTurn;
		this.preflightLock = options.preflightLock ?? new PreflightLock();
		this.toolRunner = new ToolBatchRunner({
			platform: this.platform,
			scheduling: options.toolScheduling,
			extensions: this.extensions,
			preflightLock: this.preflightLock,
			toolContext: (ctx, toolCallId, signal) => this.toolContext(ctx, toolCallId, signal),
			commit: (toolCall, outcome, ctx, batch) => this.commitToolResult(toolCall, outcome, ctx, batch),
		});
		this.nestedCalls = new NestedToolCallRunner({
			getTools: () => this.toolState.callableTools(),
			isSequential: () => this.toolExecution === "sequential",
			runToolCall: (toolCall, tools, parentToolCallId, signal, onUpdate) =>
				this.toolRunner.runNested(toolCall, tools, this.extensionContext(), parentToolCallId, signal, onUpdate),
		});
		options.extensions?.attachHostActions({
			sendMessage: (input, sendOptions) => {
				const message: CustomMessage = {
					role: "custom",
					customType: input.customType,
					content: input.content,
					display: input.display ?? true,
					details: input.details,
					timestamp: Date.now(),
				};
				// pi semantics (agent-session.sendCustomMessage): nextTurn always holds;
				// while streaming, deliverAs picks the queue (default steer); while idle
				// the message lands immediately and triggerTurn may start a run.
				if (sendOptions?.deliverAs === "nextTurn") {
					this.pendingNextTurn.push(message);
					return;
				}
				if (this.looping) {
					// Streaming with triggerTurn:false must not steer: it lands after the current
					// turn_end without asking for a request (pi 0.84.2/0.84.4).
					if (sendOptions?.triggerTurn === false) this.afterTurnMessages.push(message);
					else if (sendOptions?.deliverAs === "followUp") this.followUpQueue.enqueue(message);
					else this.steeringQueue.enqueue(message);
					return;
				}
				// A navigation is moving the leaf: append once it ends, so the message lands on the
				// resulting path instead of an abandoned one.
				if (this.operation === "navigate") {
					this.heldMessages.push({ message, triggerTurn: sendOptions?.triggerTurn === true });
					return;
				}
				this.enqueueBackground(() => this.appendAndRefresh(message));
				if (sendOptions?.triggerTurn) {
					const resume = this.extensions?.hostAction("resumeTurn");
					if (resume && this.settling) this.deferredStarts.push(resume);
					else resume?.();
				}
			},
			sendUserMessage: (content, sendOptions) => {
				// pi semantics: always triggers a turn. Streaming → steer/followUp; idle →
				// the host submits a fresh prompt (no host action → the call is a no-op
				// beyond a queued message, so require it explicitly).
				if (this.looping) {
					// Queued input from an extension passes the input handlers too (pi source "extension").
					const behavior = sendOptions?.deliverAs === "followUp" ? "followUp" : "steer";
					this.enqueueBackground(() => this.queueUserInput(content, behavior, "extension"));
					return;
				}
				// Between prompt() starting and the loop running (input, before_agent_start)
				// the agent is neither idle nor streaming: a host submitPrompt would be
				// refused and the message silently lost, so say so (HF-11).
				if (this.operation === "prompt" || this.operation === "resume") {
					throw new TauError("busy", "sendUserMessage() before the agent loop started; use sendMessage({ deliverAs })");
				}
				if (this.operation !== undefined) {
					throw new TauError("busy", "sendUserMessage() while navigating; use sendMessage({ deliverAs })");
				}
				const submit = this.extensions?.hostAction("submitPrompt");
				if (!submit) {
					throw new TauError("no_host", "sendUserMessage() while idle requires a host that provides submitPrompt");
				}
				if (this.settling) this.deferredStarts.push(() => submit(content));
				else submit(content);
			},
			appendEntry: (customType, data) => {
				this.enqueueBackground(async () => {
					await this.session.appendCustom(customType, data);
					await this.refresh();
				});
			},
			setSessionName: (name) => {
				this.enqueueBackground(() => this.session.setName(name).then(() => this.refresh()));
				void this.extensions?.notifySessionInfoChanged(name, this.extensionContext());
			},
			setLabel: (entryId, label) => {
				// pi throws for an unknown target; the check runs on the last refreshed log.
				if (!this.entriesById.has(entryId)) throw new SessionError("not_found", `Entry ${entryId} not found`);
				this.enqueueBackground(async () => {
					await this.session.appendLabel(entryId, label);
					await this.refresh();
				});
			},
			abort: () => {
				this.abort("Aborted by extension");
			},
			getActiveTools: () => this.toolState.getActiveTools(),
			getAllTools: () => this.toolState.getAllTools(),
			setActiveTools: (toolNames) => this.toolState.setActiveTools(toolNames),
			getSessionName: () => this.sessionMetadata?.name,
			setModel: (model) => this.switchModelForExtension(model),
			getThinkingLevel: () => this.currentThinkingLevel,
			setThinkingLevel: (level) => this.setThinkingLevel(level),
			// P78: host extension points that run extension code (host-ext's commands) take the context here.
			extensionContext: () => this.extensionContext(),
		});
	}

	/** Names of the active tools, the ones declared to the model (pi getActiveTools). */
	getActiveTools(): string[] {
		return this.toolState.getActiveTools();
	}

	/** Every registered tool, active or not (pi getAllTools). */
	getAllTools(): ToolInfo[] {
		return this.toolState.getAllTools();
	}

	/** Tools callable through `ctx.executeTool()`, without `execute`. */
	getCallableTools(): ToolInfo[] {
		return this.toolState.getCallableTools();
	}

	/**
	 * Set the active tools by name (pi setActiveTools): unknown and `hidden` tools are
	 * ignored, and the change applies from the next request. Only registered tools can
	 * be activated, so a host that never registered a tool keeps it out
	 * (D20). Deactivating any tool drops the names still pending from the transcript;
	 * a change that only adds tools (tool_search loading some) keeps them (pi).
	 */
	setActiveTools(toolNames: readonly string[]): void {
		this.toolState.setActiveTools(toolNames);
	}

	/**
	 * Set the host's default tools (pi usesDefaultTools, 1.4 #10785): unlike setActiveTools, the
	 * tools a resumed session recorded still win, with `modifiers` (`--tools +name`/`-name`)
	 * applied to them. A session that recorded none keeps these.
	 */
	setDefaultTools(toolNames: readonly string[], modifiers: readonly string[] = []): void {
		this.toolState.setDefaultTools(toolNames, modifiers);
	}

	/**
	 * The tools the model sees in the next request: active, with loadout descriptions,
	 * without hidden declarations. Hosts build their system prompt's tool list from it.
	 */
	getDeclaredTools(): ToolInfo[] {
		return this.toolState.getDeclaredTools();
	}

	/**
	 * The context one tool call's execute receives (pi ExtensionToolContext): the
	 * shared context plus executeTool/tools bound to this call. Only tools get it —
	 * handlers keep the plain context, so a tool_call handler cannot recurse.
	 */
	private toolContext(
		ctx: ExtensionContext,
		toolCallId: string,
		signal: TauAbortSignal | undefined,
	): ExtensionToolContext {
		const toolCtx = Object.create(ctx) as ExtensionToolContext;
		Object.defineProperty(toolCtx, "tools", { get: () => this.toolState.getCallableTools(), enumerable: true });
		Object.defineProperty(toolCtx, "executeTool", {
			value: (name: string, args: unknown, options: ExecuteToolOptions = {}) =>
				this.nestedCalls.execute(toolCallId, name, args, {
					signal: options.signal ?? signal,
					onUpdate: options.onUpdate,
				}),
			enumerable: true,
		});
		return toolCtx;
	}

	/** The model-visible conversation: the session log's projection (read-only; P22). */
	get messages(): readonly AgentMessage[] {
		return this.projection;
	}

	/** Run a log write after every earlier one; its failure goes to the caller. */
	private enqueueWrite<T>(write: () => Promise<T>): Promise<T> {
		const run = this.writes.then(async () => {
			if (this.pendingRefresh) await this.refresh(this.pendingRefresh);
			return write();
		});
		this.writes = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	/** Enqueue a write nobody awaits (sync extension actions); a failure surfaces at the next flushWrites(). */
	private enqueueBackground(write: () => Promise<unknown>): void {
		this.enqueueWrite(write).catch((error: unknown) => {
			this.writeFailure ??= toError(error);
		});
	}

	/** Wait for every queued write; rethrow a background write's failure. */
	private async flushWrites(): Promise<void> {
		await this.writes;
		const failure = this.writeFailure;
		if (failure) {
			this.writeFailure = undefined;
			throw failure;
		}
		if (this.pendingRefresh) await this.enqueueWrite(async () => undefined);
	}

	/** Retry only the read after a failed refresh. The write is already durable. */
	private async refresh(kind: "initial" | "branch" | "entries" = "entries"): Promise<void> {
		this.pendingRefresh = kind;
		await this.reloadProjection();
		if (kind !== "entries") this.toolState.restoreToolsFromTranscript({ initial: kind === "initial" });
		this.pendingRefresh = undefined;
	}

	/** Rebuild `messages` from the log's active path (pi _refreshFinalizedContext). */
	private async reloadProjection(): Promise<void> {
		const entries = await this.session.store.getEntries();
		if (this.appendInPlace(entries)) {
			this.sessionMetadata = await this.session.store.getMetadata();
			return;
		}
		const path = await this.session.store.getPathToRoot(this.session.currentLeafId);
		const projection = buildSessionProjection(path);
		const entryIds = new WeakMap<AgentMessage, string>();
		for (const entry of projection.entries) {
			for (const message of entry.messages) entryIds.set(message, entry.sourceEntry.id);
		}
		this.entryIds = entryIds;
		this.activePath = path;
		this.activeProjection = projection;
		this.projection = Object.freeze(projection.messages);
		this.allEntries = entries;
		this.entriesById = new Map(entries.map((entry) => [entry.id, entry]));
		this.sessionUsage = sumSessionUsage(entries);
		this.sessionMetadata = await this.session.store.getMetadata();
	}

	/**
	 * P42b (tech debt #17): when the log only grew by entries that continue the active path
	 * (the usual write), extend the path, projection, entry index and usage in place instead
	 * of rebuilding them. A compaction or context edit (they change earlier context), a move
	 * (the new entries do not hang under the old leaf) or anything else falls back to the full
	 * rebuild. Returns whether it applied.
	 */
	private appendInPlace(entries: readonly SessionEntry[]): boolean {
		const previous = this.allEntries;
		const path = this.activePath;
		const projection = this.activeProjection;
		if (!path || !projection || previous.length === 0 || entries.length <= previous.length) return false;
		// The same log, grown at its end (a session switch replaces the store, and its entries).
		if (entries[previous.length - 1] !== previous[previous.length - 1]) return false;
		const added = entries.slice(previous.length);
		let parentId = path.length > 0 ? path[path.length - 1].id : null;
		for (const entry of added) {
			if (entry.type === "compaction" || entry.type === "context_edit" || entry.parentId !== parentId) return false;
			parentId = entry.id;
		}
		if (parentId !== this.session.currentLeafId) return false;
		const projected = added.map(
			(sourceEntry): ProjectedEntry => ({
				sourceEntry,
				messages: sessionEntryToContextMessages(sourceEntry),
			}),
		);
		const messages = projected.flatMap((entry) => entry.messages);
		for (const entry of projected) {
			for (const message of entry.messages) this.entryIds.set(message, entry.sourceEntry.id);
		}
		this.activePath = [...path, ...added];
		this.activeProjection = {
			entries: [...projection.entries, ...projected],
			messages: [...projection.messages, ...messages],
		};
		this.projection = Object.freeze(this.activeProjection.messages);
		this.allEntries = entries;
		for (const entry of added) this.entriesById.set(entry.id, entry);
		this.sessionUsage = combineUsage(this.sessionUsage, sumSessionUsage(added));
		return true;
	}

	/** Append a message to the log and refresh the projection; returns its entry id. Call inside the writer. */
	private async appendAndRefresh(message: AgentMessage, onRecorded?: () => void): Promise<string> {
		const entry = await this.session.recordMessage(message);
		onRecorded?.();
		await this.refresh();
		return entry.id;
	}

	/** Log a message after every queued write; returns its entry id. */
	private record(message: AgentMessage, onRecorded?: () => void): Promise<string> {
		return this.enqueueWrite(() => this.appendAndRefresh(message, onRecorded));
	}

	/**
	 * Append a message the host produced outside the loop (e.g. the TUI's `!`
	 * user bash) to the log. Replaces pushing onto `messages`, which is now a
	 * read-only projection.
	 */
	async appendMessage(message: AgentMessage): Promise<void> {
		if (this.looping) throw new TauError("busy", "appendMessage() while the agent loop is running");
		await this.flushWrites();
		await this.record(normalizeMessageContent(message));
	}

	/**
	 * Log a system message when the prompt or the tool set differs from what the
	 * transcript replays to (pi _preparePromptAndToolLoadout + declareToolChanges).
	 * The kernel has one section, `prompt`, holding the effective prompt text, so
	 * the folded wire prompt equals the plain prompt byte for byte.
	 */
	private async declareLoadout(promptText: string): Promise<void> {
		await this.flushWrites();
		const current = getCurrentSystemMessage(this.messages);
		const sections = diffSystemPromptSections(current?.sections ?? {}, promptText === "" ? {} : { prompt: promptText });
		const loadout = this.toolState.computeLoadout();
		this.hiddenDeclarations = loadout.hidden;
		const tools = getToolStateChanges(
			getCurrentTools(this.messages),
			// A schemaless tool that slipped past registration cannot be declared; the
			// preflight guard still answers a call to it with a paired error result (HF-8).
			loadout.declared.filter(hasToolSchema).map(toToolDeclaration),
		);
		if (!sections && tools.toolsAdded.length === 0 && tools.toolsRemoved.length === 0) return;
		const update: SystemMessage = {
			role: "system",
			content: "",
			...(sections ? { sections } : {}),
			...(tools.toolsAdded.length > 0 ? { toolsAdded: tools.toolsAdded } : {}),
			...(tools.toolsRemoved.length > 0 ? { toolsRemoved: tools.toolsRemoved } : {}),
			timestamp: Date.now(),
		};
		await this.record(update);
	}

	/**
	 * The verifyTranscript check: the projection rebuilt from the logged path equals
	 * `messages`. Logged entries are deep-frozen (P22), so the messages they hold are the very
	 * objects the projection uses: those compare by identity; a message a projection derives
	 * anew (a summary, an edited one) compares by its JSON, worked out once per object (P42b:
	 * this used to serialize the whole log on every request).
	 */
	private async assertTranscriptMatchesLog(): Promise<void> {
		const path = await this.session.store.getPathToRoot(this.session.currentLeafId);
		const expected = buildSessionProjection(path).messages;
		const actual = this.messages;
		const same =
			expected.length === actual.length &&
			expected.every(
				(message, index) => message === actual[index] || this.messageJson(message) === this.messageJson(actual[index]),
			);
		if (!same) {
			throw new TauError(
				"invalid_state",
				"Model context diverged from the session log: the request would contain something the log does not (kernel bug)",
			);
		}
	}

	private readonly messageJsonCache = new WeakMap<object, string>();

	/** A message's JSON, once per message object (they do not change once made). */
	private messageJson(message: AgentMessage): string {
		let json = this.messageJsonCache.get(message);
		if (json === undefined) {
			json = JSON.stringify(message);
			this.messageJsonCache.set(message, json);
		}
		return json;
	}

	/** The read-only session view handed to extensions as ctx.sessionManager (pi ReadonlySessionManager). */
	sessionManager(): ReadonlySessionManager {
		if (this.readonlySessionManager) return this.readonlySessionManager;
		const branch = (fromId: string | null): SessionEntry[] => {
			const path: SessionEntry[] = [];
			let id = fromId;
			while (id !== null) {
				const entry = this.entriesById.get(id);
				if (!entry) break;
				path.push(entry);
				id = entry.parentId;
			}
			return path.reverse();
		};
		this.readonlySessionManager = {
			getCwd: () => this.sessionMetadata?.cwd ?? "",
			getSessionId: () => this.sessionMetadata?.id ?? "",
			getSessionFile: () => this.sessionMetadata?.filePath,
			getSessionName: () => this.sessionMetadata?.name,
			getLeafId: () => this.session.currentLeafId,
			getLeafEntry: () => {
				const leafId = this.session.currentLeafId;
				return leafId === null ? undefined : this.entriesById.get(leafId);
			},
			getEntry: (id) => this.entriesById.get(id),
			getLabel: (id) => {
				let label: string | undefined;
				for (const entry of this.allEntries) if (entry.type === "label" && entry.targetId === id) label = entry.label;
				return label;
			},
			getBranch: (fromId) => branch(fromId ?? this.session.currentLeafId),
			getEntries: () => [...this.allEntries],
			buildContextEntries: () => buildContextEntries(this.activePath),
			buildSessionProjection: () => this.activeProjection,
		};
		return this.readonlySessionManager;
	}

	/**
	 * Wait until every queued log write has landed in `messages`. Extension
	 * actions such as an idle `sendMessage` append asynchronously (the store is
	 * async); a host that renders new messages after running an extension command
	 * awaits this first. Rethrows a failed background write.
	 */
	async flush(): Promise<void> {
		await this.flushWrites();
	}

	/** Session entry id a projected message came from (undefined for messages not in `messages`). */
	entryIdOf(message: AgentMessage): string | undefined {
		return this.entryIds.get(message);
	}

	/** Fire message_start/message_end for a non-streamed message, then log it. */
	private async commitMessage(message: AgentMessage, ctx: ExtensionContext): Promise<AgentMessage> {
		return (await this.commitMessageWithId(message, ctx)).message;
	}

	/** commitMessage, also returning the session entry id. */
	private async commitMessageWithId(
		message: AgentMessage,
		ctx: ExtensionContext,
		onRecorded?: () => void,
	): Promise<{ message: AgentMessage; entryId: string }> {
		let final = message;
		if (this.extensions) {
			await this.extensions.notifyMessageStart(final, ctx);
			final = await this.extensions.runMessageEnd(final, ctx);
		}
		const entryId = await this.record(final, onRecorded);
		return { message: final, entryId };
	}

	/** Context handed to extension handlers; also usable by hosts to dispatch extension commands. */
	extensionContext(): ExtensionContext {
		const agent = this;
		const ctx: ExtensionContext = {
			get messages() {
				return agent.messages;
			},
			capabilities: this.capabilities,
			// P73, P74: neutral reads and writes (the CLI's /btw, @yophon/tau-ext-compaction build on them).
			nextRequest: (options) => this.nextRequest(options),
			appendUsage: (entry) => {
				this.extensions?.assertActive();
				return this.appendUsage(entry);
			},
			appendCompaction: (result) => {
				this.extensions?.assertActive();
				return this.appendCompaction(result);
			},
			appendContextEdit: (targetId, replacement) => {
				this.extensions?.assertActive();
				return this.appendContextEdit(targetId, replacement);
			},
			get modelInfo() {
				return agent.modelInfo;
			},
			abort: () => {
				this.extensions?.assertActive();
				const hostAbort = this.extensions?.hostAction("abort");
				if (hostAbort) hostAbort();
				else this.abort("Aborted by extension");
			},
			isIdle: () => this.isIdle,
			get signal() {
				return agent.signal;
			},
			hasPendingMessages: () => this.hasQueuedMessages(),
			shutdown: () => {
				this.extensions?.assertActive();
				this.extensions?.hostAction("shutdown")?.();
			},
			cwd: this.capabilities.paths?.cwd ?? this.capabilities.fs?.cwd ?? "",
			get model() {
				return agent.currentModel;
			},
			get thinkingLevel() {
				return agent.currentThinkingLevel;
			},
			sessionManager: this.sessionManager(),
			getSystemPrompt: () => getCurrentSystemPrompt(this.messages),
		};
		// P77b (D77b): the host's members (the CLI's ui, isProjectTrusted), passed on as given.
		const members = this.hostContext?.(() => ctx);
		if (members) {
			for (const key of Object.keys(members)) {
				if (key in ctx) {
					throw new TauError("invalid_options", `hostContext member "${key}" is named like a kernel member`);
				}
				Object.defineProperty(ctx, key, {
					...Object.getOwnPropertyDescriptor(members, key),
					enumerable: true,
					configurable: true,
				});
			}
		}
		return ctx;
	}

	/** Replace the host's context members (P77b; was setUi): the next extension context has them. */
	setHostContext(hostContext: AgentOptions["hostContext"]): void {
		this.hostContext = hostContext;
	}

	/** The model this agent's requests use. */
	get model(): string {
		return this.currentModel;
	}

	/** The provider of that model, as assistant messages record it (P43: the shell tools' TAU_SESSION_PROVIDER). */
	get provider(): string {
		return this.labels().provider;
	}

	/**
	 * What the host told this agent about its model (P73): AgentOptions.model, replaced by setModel
	 * when it switches provider, transport, window or output limit. A plain setModel(id) changes
	 * the model requests use (`model`), not this.
	 */
	get modelInfo(): ModelInfo {
		return this.currentModelInfo;
	}

	/** This agent's model channel (P73): AgentOptions.transport, replaced by setModel({ transport }). */
	get transport(): ChatTransport {
		return this.currentTransport;
	}

	/** The provider and api labels messages carry (P70): AgentOptions.model's, else the transport's, else "unknown". */
	private labels(): { provider: string; api: string } {
		return {
			provider: this.currentModelInfo.provider ?? this.currentTransport.provider ?? "unknown",
			api: this.currentModelInfo.api ?? this.currentTransport.api ?? "unknown",
		};
	}

	/**
	 * Use another model from the next request on and log a model_change entry
	 * (pi). No events: hosts run model_select around it; the extension-facing
	 * `api.setModel` does that itself.
	 *
	 * `options` switch the provider with it (P28, D21 addendum): another
	 * transport (endpoint, key, wire protocol), the provider and api labels the
	 * messages carry, and the model's context window. The switch takes effect
	 * between requests; the transports turn earlier messages from another model
	 * into what the new one accepts (pi transformMessages).
	 */
	setModel(model: string, options: SetModelOptions = {}): void {
		const switchesProvider =
			options.transport !== undefined ||
			(options.provider !== undefined && options.provider !== this.currentModelInfo.provider) ||
			(options.api !== undefined && options.api !== this.currentModelInfo.api) ||
			("contextWindow" in options && options.contextWindow !== this.currentModelInfo.contextWindow) ||
			("maxOutputTokens" in options && options.maxOutputTokens !== this.currentModelInfo.maxOutputTokens);
		if (model === this.currentModel && !switchesProvider) return;
		if (switchesProvider) {
			const next: ModelInfo = { ...this.currentModelInfo, id: model };
			// P70: a new transport brings its own labels unless the options name them.
			if (options.transport) {
				delete next.provider;
				delete next.api;
			}
			if (options.provider !== undefined) next.provider = options.provider;
			if (options.api !== undefined) next.api = options.api;
			if ("contextWindow" in options) {
				if (options.contextWindow === undefined) delete next.contextWindow;
				else next.contextWindow = options.contextWindow;
			}
			if ("maxOutputTokens" in options) {
				if (options.maxOutputTokens === undefined) delete next.maxOutputTokens;
				else next.maxOutputTokens = options.maxOutputTokens;
			}
			this.currentModelInfo = next;
			if (options.transport) this.currentTransport = options.transport;
		}
		this.currentModel = model;
		const { provider } = this.labels();
		this.enqueueBackground(async () => {
			await this.session.append({ type: "model_change", provider, modelId: model });
			await this.refresh();
		});
	}

	/** The thinking level sent with requests; undefined = the endpoint's default. */
	get thinkingLevel(): ThinkingLevel | undefined {
		return this.currentThinkingLevel;
	}

	/** Change the thinking level from the next request on; logs a thinking_level_change entry (pi words: "none" → "off"). */
	setThinkingLevel(level: ThinkingLevel | undefined): void {
		if (level === this.currentThinkingLevel) return;
		this.currentThinkingLevel = level;
		if (level === undefined) return;
		this.enqueueBackground(async () => {
			await this.session.append({ type: "thinking_level_change", thinkingLevel: level === "none" ? "off" : level });
			await this.refresh();
		});
	}

	/** The extension-facing model switch: model_select before, the switch, model_select after (pi setModel). */
	private async switchModelForExtension(requested: string): Promise<boolean> {
		const ctx = this.extensionContext();
		const previous = this.currentModel;
		const decision = this.extensions
			? await this.extensions.runModelSelectBefore({ currentModel: previous, requestedModel: requested }, ctx)
			: { model: requested };
		if ("cancel" in decision && decision.cancel) return false;
		this.setModel(decision.model);
		await this.extensions?.notifyModelSelected(
			{ previousModel: previous, requestedModel: requested, selectedModel: decision.model },
			ctx,
		);
		return true;
	}

	/**
	 * Everything this session was billed for, all branches, compaction-proof
	 * (D19): assistant turns, summaries and tool-reported usage. Hosts show it as
	 * the session cost; how full the context is is an extension's (P74: @yophon/tau-ext-compaction).
	 */
	getSessionUsage(): Usage {
		return this.sessionUsage;
	}

	/** Claim the agent for one operation; a second one throws busy (D14: a programming error). */
	private beginOperation(operation: AgentOperation, signal: TauAbortSignal | undefined): AbortHandle {
		if (this.operation !== undefined) {
			throw new TauError("busy", `${operation}() while ${this.operation} holds the agent`);
		}
		this.operation = operation;
		const handle = new AbortHandle();
		handle.follow(signal);
		this.activeAbort = handle;
		return handle;
	}

	/** Release the agent; extension messages held during a navigation land now. */
	private endOperation(): void {
		this.operation = undefined;
		this.activeAbort?.unfollow();
		this.activeAbort = undefined;
		const held = this.heldMessages.splice(0);
		for (const { message } of held) this.enqueueBackground(() => this.appendAndRefresh(message));
		if (held.some((entry) => entry.triggerTurn)) this.extensions?.hostAction("resumeTurn")?.();
	}

	/** Name the session (pi setSessionName), in turn with the run's writes (P58: a host's recorder beside them forked the log). */
	async setSessionName(name: string): Promise<void> {
		await this.enqueueWrite(() => this.session.setName(name).then(() => this.refresh()));
	}

	/**
	 * Label an entry of the session tree, or clear its label with an empty one (P39f, the
	 * host's /tree; pi's setLabel through appendLabelChange). Throws for an unknown entry.
	 */
	async setLabel(entryId: string, label: string | undefined): Promise<void> {
		await this.flushWrites();
		if (!this.entriesById.has(entryId)) throw new SessionError("not_found", `Entry ${entryId} not found`);
		const text = label?.trim();
		await this.enqueueWrite(async () => {
			await this.session.appendLabel(entryId, text ? text : undefined);
			await this.refresh();
		});
	}

	/**
	 * The next request as the loop would build it now (P73, D73): the committed messages through
	 * the `context` hook with hidden tool declarations filtered out — the same prefix a request
	 * sent now would carry, so a warm prompt cache serves a request that appends to it — the model,
	 * thinking level and this agent's transport (P77a: whatever a request carries besides — headers,
	 * provider callbacks, prices — the host's wrapped transport adds). `{ context: false }` leaves the
	 * messages empty and runs no `context` handler: the channel only, for requests that bring their
	 * own messages. `model` (P74): the request is for another model (a summary model on its own transport).
	 * Sends nothing, records nothing; works while a run is in flight (it sees the committed
	 * messages, not the reply being written).
	 */
	async nextRequest(options: { context?: boolean; model?: string } = {}): Promise<NextRequest> {
		const ctx = this.extensionContext();
		let messages: AgentMessage[] = [];
		if (options.context !== false) {
			messages = [...this.messages];
			if (this.extensions) messages = await this.extensions.runContext(messages, ctx);
			messages = withoutHiddenDeclarations(messages, this.hiddenDeclarations);
		}
		const model = options.model ?? this.currentModel;
		return {
			transport: this.currentTransport,
			request: {
				messages,
				model,
				...(this.currentThinkingLevel !== undefined ? { thinkingLevel: this.currentThinkingLevel } : {}),
			},
			labels: this.labels(),
		};
	}

	/**
	 * Log a `usage` entry (P73, D73): a request made outside the conversation, counted in the
	 * session totals and never in the context. The usage is written as given (P77a: its cost is what
	 * the transport that answered filled — @yophon/tau-providers' withPricing). Written after every
	 * queued write.
	 */
	async appendUsage(entry: UsageEntryInput): Promise<void> {
		const usage = entry.usage;
		await this.enqueueWrite(async () => {
			await this.session.append({
				type: "usage",
				kind: entry.kind,
				provider: entry.provider,
				model: entry.model,
				usage,
				...(entry.note !== undefined ? { note: entry.note } : {}),
			});
			await this.refresh();
		});
	}

	/**
	 * Log a `compaction` entry after every queued write and rebuild the context (P74, D74): the
	 * projection then starts from its summary, keeping history from `firstKeptEntryId`. Checks that
	 * the entry is on the current branch (TauError("invalid_state") otherwise, nothing written),
	 * checkpoints the current system message at the boundary (the system messages it summarizes
	 * leave the context with it, pi CompactionEntry.systemMessage); the usage is written as given
	 * (P77a: priced by the summary's transport). `fromHook` marks content an extension supplied (pi).
	 * Returns the entry.
	 */
	async appendCompaction(result: CompactionResult & { fromHook?: boolean }): Promise<SessionEntry> {
		return this.enqueueWrite(async () => {
			const path = await this.session.store.getPathToRoot(this.session.currentLeafId);
			if (!path.some((entry) => entry.id === result.firstKeptEntryId)) {
				throw new TauError("invalid_state", `firstKeptEntryId ${result.firstKeptEntryId} is not on the current branch`);
			}
			const systemMessage = getCurrentSystemMessage(this.messages);
			const { fromHook, ...content } = result;
			const entry = await this.session.recordCompaction({
				...content,
				fromHook: fromHook || undefined,
				...(systemMessage ? { systemMessage } : {}),
			});
			await this.refresh();
			return entry;
		});
	}

	/**
	 * Log a `context_edit` entry after every queued write and rebuild the context (P74, D74): null
	 * omits the target from model context (the entry itself stays), a replacement changes only its
	 * content (pi 0.87.0). Returns the entry.
	 */
	async appendContextEdit(
		targetId: string,
		replacement: { content: ContextEditableContent } | null,
	): Promise<SessionEntry> {
		return this.enqueueWrite(async () => {
			const entry = await this.session.appendContextEdit(targetId, replacement);
			await this.refresh();
			return entry;
		});
	}

	/**
	 * Queue input for the running prompt: committed after the current turn, before
	 * the next request. Input handlers see it first (pi 0.86.0, streamingBehavior
	 * "steer") and may transform or consume it; the result says which (pi 0.99.0).
	 */
	steer(content: UserContent): Promise<QueuedInputDisposition> {
		return this.queueUserInput(content, "steer", "interactive");
	}

	/** Queue input consumed when the prompt would otherwise end; the loop then continues. Same input rules as steer(). */
	followUp(content: UserContent): Promise<QueuedInputDisposition> {
		return this.queueUserInput(content, "followUp", "interactive");
	}

	/** Run input handlers on queued input, then enqueue what survives (pi _queueUserInput). */
	private async queueUserInput(
		content: UserContent,
		behavior: "steer" | "followUp",
		source: InputSource,
	): Promise<QueuedInputDisposition> {
		const queue = behavior === "steer" ? this.steeringQueue : this.followUpQueue;
		if (!this.extensions) {
			queue.enqueue({ role: "user", content, timestamp: Date.now() });
			return "queued";
		}
		const text = userContentText(content);
		const images = typeof content === "string" ? undefined : content.filter((block) => block.type === "image");
		const result = await this.extensions.runInput(text, this.extensionContext(), {
			source,
			streamingBehavior: behavior,
			...(images && images.length > 0 ? { images } : {}),
		});
		if (result.handled) return "handled";
		queue.enqueue({ role: "user", content: rewrittenInput(content, text, result), timestamp: Date.now() });
		return "queued";
	}

	hasQueuedMessages(): boolean {
		return this.steeringQueue.hasItems() || this.followUpQueue.hasItems();
	}

	/**
	 * Empty both queues and return what they held (pi AgentSession.clearQueue).
	 * Queues survive an abort by design; hosts call this when a run ends to restore
	 * the user's queued text to the editor instead of replaying it later.
	 */
	clearQueue(): { steering: (UserMessage | CustomMessage)[]; followUp: (UserMessage | CustomMessage)[] } {
		return { steering: this.steeringQueue.clear(), followUp: this.followUpQueue.clear() };
	}

	/** True when no operation holds the agent (pi isIdle). */
	get isIdle(): boolean {
		return this.operation === undefined;
	}

	/** Abort signal of the operation in flight; undefined when idle (pi ctx.signal). */
	get signal(): TauAbortSignal | undefined {
		return this.activeAbort?.signal;
	}

	/**
	 * Abort whatever holds the agent — a run (an extension waiting in it included), a navigation
	 * with its branch summary (pi AgentSession.abort). No-op when idle.
	 */
	abort(reason = "Aborted"): void {
		this.activeAbort?.abort(new TauError("aborted", reason));
	}

	clearSteeringQueue(): void {
		this.steeringQueue.clear();
	}

	clearFollowUpQueue(): void {
		this.followUpQueue.clear();
	}

	/** Only the final batch on this branch can be interrupted. Use the raw log so
	 * context edits hiding a result never cause it to be written a second time. */
	private async recoverInterruptedBatch(): Promise<void> {
		await this.flushWrites();
		const seen = new Set<string>();
		for (let i = this.activePath.length - 1; i >= 0; i--) {
			const entry = this.activePath[i];
			if (entry.type === "compaction" || entry.type === "branch_summary") return;
			if (entry.type !== "message") continue;
			const message = entry.message;
			if (message.role === "toolResult") {
				seen.add(message.toolCallId);
				continue;
			}
			if (message.role === "system" || message.role === "custom") continue;
			if (message.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted") return;
			for (const call of toolCallsOf(message)) {
				if (seen.has(call.id)) continue;
				await this.record({
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [
						{
							type: "text",
							text: "Execution status unknown after interruption. Check for side effects before retrying.",
						},
					],
					isError: true,
					timestamp: Date.now(),
				});
				seen.add(call.id);
			}
			return;
		}
	}

	/** Start immediately. Unsubscribing leaves the run active. */
	startPrompt(input: UserContent, signal?: TauAbortSignal): AgentRun {
		return startRun((local) => this.prompt(input, local), signal);
	}

	startResume(signal?: TauAbortSignal): AgentRun {
		return startRun((local) => this.resume(local), signal);
	}

	async *prompt(input: UserContent, signal?: TauAbortSignal): AsyncGenerator<AgentEvent> {
		const handle = this.beginOperation("prompt", signal);
		this.runEntered = false;
		let finished = false;
		let outcome: ActivityOutcome | undefined;
		try {
			await this.recoverInterruptedBatch();
			outcome = yield* this.runPrompt(input, handle.signal);
			finished = true;
		} finally {
			this.endOperation();
			// A run that threw (max_turns, a hook bug) or whose consumer stopped early still settles.
			if (!finished && this.runEntered) await this.finishInterrupted(handle.signal.aborted);
		}
		// P78a: a run that ended aborted settles as aborted also when the signal never fired (the provider said so).
		if (this.runEntered) yield* this.settle(handle.signal.aborted || outcome === "aborted");
	}

	/** agent_settled once the agent is idle; runs started from its handlers go to the host afterwards. */
	private async *settle(aborted: boolean): AsyncGenerator<AgentEvent> {
		try {
			await this.notifySettled(aborted);
			yield { type: "agent_settled", aborted };
		} finally {
			for (const start of this.deferredStarts.splice(0)) start();
		}
	}

	private async finishInterrupted(aborted: boolean): Promise<void> {
		for await (const _event of this.settle(aborted)) {
			// The original consumer is gone. Settlement still releases deferred starts.
		}
	}

	private async notifySettled(aborted: boolean): Promise<void> {
		this.runEntered = false;
		this.settling = true;
		try {
			await this.extensions?.notifyAgentSettled(aborted, this.extensionContext());
		} finally {
			this.settling = false;
		}
	}

	/**
	 * Run the agent loop without committing new user input — the continuation
	 * behind sendMessage({triggerTurn:true}) while idle (pi's _runAgentPrompt
	 * for app messages). The conversation must already end in something the
	 * model should answer (a user/custom message).
	 */
	async *resume(signal?: TauAbortSignal): AsyncGenerator<AgentEvent> {
		const handle = this.beginOperation("resume", signal);
		this.runEntered = false;
		let finished = false;
		let outcome: ActivityOutcome | undefined;
		try {
			await this.recoverInterruptedBatch();
			const ctx = this.extensionContext();
			const systemPrompt = await this.applyBeforeAgentStart(lastPromptText(this.messages), ctx);
			await this.extensions?.notifyAgentStart(ctx);
			outcome = yield* this.runLoop(ctx, systemPrompt, handle.signal);
			finished = true;
		} finally {
			this.endOperation();
			if (!finished && this.runEntered) await this.finishInterrupted(handle.signal.aborted);
		}
		if (this.runEntered) yield* this.settle(handle.signal.aborted || outcome === "aborted");
	}

	/**
	 * Move the session's leaf (P78, D78: the mechanism under /tree; navigateTo until P77b — the
	 * policy is @yophon/tau-sessions' createTreeNavigation). Holds the agent's "navigate" operation
	 * while `plan` runs and the move is written: prompt()/resume() and other moves are refused (busy),
	 * messages extensions send meanwhile land on the new path, and `signal`/abort() cancel. `plan`
	 * sees the leaf as it is under the lock (pending writes flushed) and returns the move, or
	 * undefined to leave the leaf where it is. The move writes the branch_summary and the label it
	 * carries, rebuilds the conversation from the new path and restores its tools. A plan that throws
	 * fails the move; the operation is released either way. No events: the policy fires its own.
	 */
	async moveLeaf(
		plan: (state: LeafMoveState) => LeafMove | undefined | Promise<LeafMove | undefined>,
		options?: { signal?: TauAbortSignal },
	): Promise<LeafMoveResult> {
		const handle = this.beginOperation("navigate", options?.signal);
		try {
			return await runLeafMove(this.internals, plan, handle.signal);
		} finally {
			this.endOperation();
		}
	}

	private async *runPrompt(
		input: UserContent,
		signal?: TauAbortSignal,
	): AsyncGenerator<AgentEvent, ActivityOutcome | undefined> {
		const ctx = this.extensionContext();

		// Input hooks (pi semantics) operate on text. Image blocks ride along untouched:
		// a rewrite replaces the text blocks with the rewritten text and keeps the images.
		let finalInput: UserContent = input;
		if (this.extensions) {
			const inputText = userContentText(input);
			const images = typeof input === "string" ? undefined : input.filter((block) => block.type === "image");
			const inputResult = await this.extensions.runInput(inputText, ctx, {
				source: "interactive",
				...(images && images.length > 0 ? { images } : {}),
			});
			if (inputResult.handled) {
				yield { type: "agent_end", messages: this.messages };
				return;
			}
			finalInput = rewrittenInput(input, inputText, inputResult);
		}

		const systemPrompt = await this.applyBeforeAgentStart(userContentText(finalInput), ctx);

		await this.commitMessage({ role: "user", content: finalInput, timestamp: Date.now() }, ctx);
		await this.extensions?.notifyAgentStart(ctx);
		return yield* this.runLoop(ctx, systemPrompt, signal);
	}

	/**
	 * before_agent_start for a run: extensions rewrite the system prompt and may
	 * inject custom messages. Shared by prompt() and resume() — resume() used the
	 * base prompt, dropping e.g. injected skills and the provider's prompt cache (HF-10).
	 */
	private async applyBeforeAgentStart(promptText: string, ctx: ExtensionContext): Promise<string> {
		const base = this.systemPrompt ?? "";
		// The run records the loadout in the transcript; restored tools that did not
		// register by now are dropped, so a tool that never registers does not stay pending (pi).
		if (!this.extensions) {
			this.toolState.pendingTools.clear();
			await this.declareLoadout(base);
			return base;
		}
		const beforeStart = await this.extensions.runBeforeAgentStart(promptText, base, ctx);
		this.toolState.pendingTools.clear();
		// The rewritten prompt is logged like any other (D27, deviation from pi's
		// unrecorded forced prompt): the model must only ever see what the log holds.
		await this.declareLoadout(beforeStart.systemPrompt);
		for (const injected of beforeStart.messages) {
			await this.commitMessage(
				{
					role: "custom",
					customType: injected.customType,
					content: injected.content,
					display: injected.display ?? true,
					details: injected.details,
					timestamp: Date.now(),
				},
				ctx,
			);
		}
		return beforeStart.systemPrompt;
	}

	/**
	 * A prompt's runs (pi _runAgentPrompt). The turn loop ends with agent_end;
	 * messages queued meanwhile — e.g. by agent_end handlers — start a
	 * continuation run in the same generator (pi _handlePostAgentRun, no timers);
	 * then agent_before_settle may append drafts and ask for one more run. The
	 * turn budget spans all runs of the prompt. Returns how the last run ended.
	 */
	private async *runLoop(
		ctx: ExtensionContext,
		systemPrompt: string,
		signal?: TauAbortSignal,
	): AsyncGenerator<AgentEvent, ActivityOutcome> {
		// Custom messages held for "the next turn" (sendMessage deliverAs:"nextTurn")
		// enter the conversation before this run's first LLM call, as in pi.
		for (const held of this.pendingNextTurn.splice(0)) {
			await this.commitMessage(held, ctx);
		}

		this.looping = true;
		this.runEntered = true;
		const state = { turnIndex: 0 };
		let outcome: ActivityOutcome = "completed";
		let queuedRun: boolean = false;
		try {
			for (let run = 0; ; run++) {
				if (run > 0) await this.extensions?.notifyAgentStart(ctx);
				// agent_start can withdraw the only reason for starting this run.
				if (queuedRun && !this.hasQueuedMessages()) {
					yield* this.endRun(ctx);
				} else {
					outcome = yield* this.runTurns(ctx, systemPrompt, signal, state, queuedRun);
				}
				if (signal?.aborted || outcome === "aborted") break;
				queuedRun = this.hasQueuedMessages();
				if (queuedRun) continue;
				const settle: { entries: BoundaryDraft[]; continue: boolean } = this.extensions
					? await this.extensions.runBeforeSettle(outcome, ctx)
					: { entries: [], continue: false };
				await this.commitBoundaryDrafts(settle.entries, "agent_before_settle", ctx);
				for (const message of this.boundaryMessages.splice(0)) yield { type: "user_message", message };
				if (signal?.aborted) break;
				if (!settle.continue && !this.hasQueuedMessages()) break;
				// An explicit continuation with its own context can answer that first.
				queuedRun = !settle.continue || !this.hasRunnableContext();
				if (!this.canContinue()) {
					if (settle.continue) {
						this.extensions?.reportError(
							"agent_before_settle",
							"agent_before_settle requested continuation without runnable model context",
						);
					}
					break;
				}
			}
		} finally {
			this.looping = false;
			// Custom messages held for after a turn (triggerTurn:false) still land (pi flushes them).
			for (const held of this.afterTurnMessages.splice(0)) await this.commitMessage(held, ctx);
		}
		return outcome;
	}

	/** Whether a request now has something to answer: the context does not end with the assistant, or messages are queued. */
	private canContinue(): boolean {
		return this.hasRunnableContext() || this.hasQueuedMessages();
	}

	private hasRunnableContext(): boolean {
		const last = this.lastContextMessage();
		return last !== undefined && last.role !== "assistant";
	}

	/** The last message of the context that is not a system message. */
	private lastContextMessage(): AgentMessage | undefined {
		for (let i = this.messages.length - 1; i >= 0; i--) {
			if (this.messages[i].role !== "system") return this.messages[i];
		}
		return undefined;
	}

	/** Custom messages boundary handlers appended, for the run loop to announce as user_message events. */
	private readonly boundaryMessages: CustomMessage[] = [];

	/** Append a boundary handler's drafts in order (custom entries and custom messages). */
	private async commitBoundaryDrafts(drafts: BoundaryDraft[], event: string, ctx: ExtensionContext): Promise<void> {
		for (const draft of drafts) {
			if (draft.type === "custom") {
				await this.enqueueWrite(async () => {
					await this.session.appendCustom(draft.customType, draft.data);
					await this.refresh();
				});
			} else if (draft.type === "custom_message") {
				const committed = await this.commitMessage(
					{
						role: "custom",
						customType: draft.customType,
						content: draft.content,
						display: draft.display ?? true,
						details: draft.details,
						timestamp: Date.now(),
					},
					ctx,
				);
				// P45: hosts see them as they land (the TUI draws LSP diagnostics under the turn).
				this.boundaryMessages.push(committed as CustomMessage);
			} else {
				this.extensions?.reportError(event, `Unsupported boundary draft type: ${(draft as { type: string }).type}`);
			}
		}
	}

	/**
	 * One run's turns, in pi runLoop order: steering is polled at the start;
	 * each turn polls steering again if none was pending → turn_start (P74: where
	 * @yophon/tau-ext-compaction compacts) → commits pending messages → requests → runs the tool batch →
	 * finishTurn → turn_end; steering is polled after turn_end, follow-ups when
	 * the run would stop. Returns how the run ended; agent_end has fired.
	 */
	private async *runTurns(
		ctx: ExtensionContext,
		systemPrompt: string,
		signal: TauAbortSignal | undefined,
		state: { turnIndex: number },
		queuedRun: boolean,
	): AsyncGenerator<AgentEvent, ActivityOutcome> {
		let lengthStreak = 0;
		/** P53c: replies cut off by the output cap continued in a row. */
		let continuedReplies = 0;
		// The run's transport: a setModel mid-run changes the model sent, the channel from the next run
		// (P70). prepare_request handlers may route a single request elsewhere (P76).
		const runTransport = this.currentTransport;
		let explicitContinue = false;
		// The initial request has its own input. Queue-driven runs take the input
		// that woke them, prioritizing steering over follow-ups (P81).
		let pendingQueue: PendingMessageQueue | undefined =
			queuedRun && !this.steeringQueue.hasItems() ? this.followUpQueue : this.steeringQueue;
		let pending = pendingQueue.drain();
		while (true) {
			let hasMoreToolCalls = true;
			while (hasMoreToolCalls || pending.length > 0) {
				// Abort observed between turns (e.g. signalled during tool execution) ends
				// the run before the next LLM call instead of waiting to fail inside it.
				if (signal?.aborted) {
					pendingQueue?.restore(pending);
					yield* this.endRun(ctx);
					return "aborted";
				}
				if (state.turnIndex >= this.maxTurnsPerPrompt) {
					pendingQueue?.restore(pending);
					throw new TauError("max_turns", `Prompt exceeded ${this.maxTurnsPerPrompt} turns without completing`);
				}

				// Pick up steering queued since the last poll (e.g. while a turn_end handler waited before a
				// turn ran again, @yophon/tau-ext-retry's backoff). Only when
				// nothing is pending, or one-at-a-time would deliver two messages (pi).
				if (pending.length === 0) {
					pending = this.steeringQueue.drain();
					pendingQueue = this.steeringQueue;
				}

				const turnIndex = state.turnIndex;
				// Advance before yielding: the consumer may stop after any user_message.
				let delivered = 0;
				try {
					await this.extensions?.notifyTurnStart(turnIndex, ctx);
					while (delivered < pending.length && !signal?.aborted) {
						const { message } = await this.commitMessageWithId(pending[delivered], ctx, () => {
							// A projection read may fail after the log accepted this input.
							delivered++;
						});
						yield { type: "user_message", message: message as UserMessage | CustomMessage };
					}
				} finally {
					if (delivered < pending.length) pendingQueue?.restore(pending.slice(delivered));
				}
				pending = [];
				if (signal?.aborted) {
					yield* this.endRun(ctx);
					return "aborted";
				}

				// The request is the log's projection: declare prompt/tool changes as a system
				// message first, then check the projection against a JSON replay of the log.
				await this.declareLoadout(systemPrompt);
				// The tools this request declares are the ones its calls may use: a tool that
				// changes mid-batch (registered, deactivated) takes effect from the next request (pi).
				const toolSnapshot = this.toolState.activeTools();
				await this.flushWrites();
				if (this.verifyTranscript) await this.assertTranscriptMatchesLog();
				let request: AgentMessage[] = [...this.messages];
				if (this.extensions) {
					request = await this.extensions.runContext(request, ctx);
				}
				request = withoutHiddenDeclarations(request, this.hiddenDeclarations);
				// P76 (pi prepareRequest): where this one request goes; the agent's model stays as it is.
				const route = this.extensions
					? await this.extensions.runPrepareRequest(
							{ turnIndex, transport: runTransport, model: this.currentModel, ...(signal ? { signal } : {}) },
							ctx,
						)
					: { transport: runTransport, model: this.currentModel };

				const partial: AssistantMessage = {
					role: "assistant",
					content: [],
					api: this.labels().api,
					provider: this.labels().provider,
					model: this.currentModel,
					usage: emptyUsage(),
					// A streaming partial is unfinished (pi 0.83.0); the final message lands a concrete reason.
					stopReason: "pending",
					timestamp: Date.now(),
				};
				const requestStart = partial.timestamp;
				await this.extensions?.notifyMessageStart(partial, ctx);

				// P77a: headers, provider events and prices are the host's wrapped transport's
				// (@yophon/tau-providers createProviderEvents, withPricing), inside the stream.
				const stream = route.transport({
					messages: request,
					signal,
					model: route.model,
					...(this.currentThinkingLevel !== undefined ? { thinkingLevel: this.currentThinkingLevel } : {}),
				});
				const streamed = yield* pullResponse(this.internals, stream, partial, ctx, requestStart);
				// P78a: the response_end message is final; without one the transport threw or the stream ran
				// out, and that failure is what turn_end carries.
				const streamFailure = streamed.failure;
				let assistantMessage: AssistantMessage = streamed.message ?? partial;
				if (streamFailure) {
					// As in pi (agent-loop.ts streamAssistantResponse): a stream failure does not
					// throw — it becomes an assistant message with stopReason error/aborted that
					// enters the conversation and the session, then the run ends normally.
					// The partial keeps its request-start timestamp (pi), whatever the failure time.
					partial.stopReason = streamFailure.code === "aborted" ? "aborted" : "error";
					partial.errorMessage = streamFailure.message;
					partial.durationMs = Math.max(0, Date.now() - requestStart);
				}
				if (this.extensions) {
					assistantMessage = (await this.extensions.runMessageEnd(assistantMessage, ctx)) as AssistantMessage;
				}
				const messageEntryId = await this.record(assistantMessage);
				let received = false;
				try {
					yield { type: "assistant_message", message: assistantMessage };
					received = true;
				} finally {
					if (!received && replyOutcome(assistantMessage, streamFailure) === "completed") {
						const calls = toolCallsOf(assistantMessage);
						if (calls.length) {
							this.abort();
							await this.cancelUnstarted(calls, ctx);
						}
					}
				}

				// P78a: one path for a failed turn, whether the transport threw or handed back an error/aborted
				// reply with response_end. Its tool calls never run (P76, pi agent-loop.ts); error/aborted are
				// hard exits (D14): finishTurn's decision is ignored and no queue is polled — queued messages
				// get a continuation run, or wait out an abort. Drafts still land. P74: a turn_end handler that
				// fixed the context (the failed reply left it) may ask for an errored turn again, not counted
				// against the turn budget — @yophon/tau-ext-compaction's overflow recovery, @yophon/tau-ext-retry's
				// retries and model fallback (P76: the kernel retries nothing itself; turn_end gets the failure).
				const outcome = replyOutcome(assistantMessage, streamFailure);
				if (outcome !== "completed") {
					await this.finishTurn?.({ message: assistantMessage, toolResults: [] }, signal);
					const again = await this.runTurnEndBoundary(
						turnIndex,
						assistantMessage,
						messageEntryId,
						[],
						[],
						ctx,
						streamFailure,
					);
					for (const message of this.boundaryMessages.splice(0)) yield { type: "user_message", message };
					// As after any turn: custom messages sent with triggerTurn:false while it ran land now (pi 0.84.4).
					for (const held of this.afterTurnMessages.splice(0)) await this.commitMessage(held, ctx);
					if (again) {
						if (signal?.aborted) {
							yield* this.endRun(ctx);
							return "aborted";
						}
						hasMoreToolCalls = true;
						continue;
					}
					state.turnIndex++;
					if (outcome === "aborted") {
						yield* this.endRun(ctx);
						return "aborted";
					}
					await this.flushWrites();
					await this.extensions?.notifyAgentEnd(this.messages, ctx);
					yield { type: "agent_end", messages: this.messages };
					return "error";
				}

				const toolCalls = toolCallsOf(assistantMessage);
				const batch: ToolBatch = { messages: [], entryIds: [], terminate: [] };
				const toolResults = batch.messages;
				const toolResultEntryIds = batch.entryIds;
				if (toolCalls.length > 0 && assistantMessage.stopReason === "length") {
					// A length stop may have cut the arguments off: fail every call instead of
					// running possibly borked ones (pi 0.80.4). tau routes them through the
					// immediate-result path, like any call that never executes.
					yield* this.publishBatch(this.truncatedBatch(toolCalls, ctx, batch));
				} else {
					// pi dispatch semantics (agent-loop.ts): global sequential config or any
					// sequential-marked tool in the batch downgrades the whole batch.
					const forceSequential =
						this.toolExecution === "sequential" ||
						toolCalls.some((tc) => toolSnapshot.get(tc.name)?.executionMode === "sequential");
					const execution =
						forceSequential || toolCalls.length <= 1
							? this.toolRunner.runSequential(toolCalls, toolSnapshot, ctx, signal, batch)
							: this.toolRunner.runParallel(toolCalls, toolSnapshot, ctx, signal, batch);
					yield* this.publishBatch(execution);
				}
				// Early termination needs every finalized result of the batch to ask for it (pi).
				const terminate = batch.terminate.length > 0 && batch.terminate.every(Boolean);
				hasMoreToolCalls = toolCalls.length > 0 && !terminate;
				lengthStreak = assistantMessage.stopReason === "length" && toolCalls.length > 0 ? lengthStreak + 1 : 0;

				const decision = await this.finishTurn?.({ message: assistantMessage, toolResults }, signal);
				const boundaryContinue = await this.runTurnEndBoundary(
					turnIndex,
					assistantMessage,
					messageEntryId,
					toolResults,
					toolResultEntryIds,
					ctx,
				);
				for (const message of this.boundaryMessages.splice(0)) yield { type: "user_message", message };
				state.turnIndex++;
				// Custom messages sent with triggerTurn:false while the turn ran land now (pi 0.84.4).
				for (const held of this.afterTurnMessages.splice(0)) await this.commitMessage(held, ctx);

				// tau guard: a model whose output keeps hitting the cap cannot finish its tool
				// call; end the run instead of spinning to max_turns.
				const truncatedOut = lengthStreak >= MAX_LENGTH_TRUNCATED_TURNS;
				if (decision?.action === "end" || truncatedOut) {
					await this.flushWrites();
					await this.extensions?.notifyAgentEnd(this.messages, ctx);
					yield { type: "agent_end", messages: this.messages };
					return "completed";
				}
				explicitContinue = boundaryContinue;
				pending = this.steeringQueue.drain();
				pendingQueue = this.steeringQueue;
				// P53c (yo-agent): a reply the output cap cut off goes on with one more request, not an error.
				const cutOff = assistantMessage.stopReason === "length" && toolCalls.length === 0;
				continuedReplies = cutOff ? continuedReplies + 1 : 0;
				if (cutOff && continuedReplies <= this.continueAfterLength && pending.length === 0) {
					pendingQueue = undefined; // Synthetic continuation, never returned to either queue.
					pending.push({
						role: "custom",
						customType: CONTINUE_AFTER_LENGTH,
						content: CONTINUE_AFTER_LENGTH_TEXT,
						display: false,
						timestamp: Date.now(),
					});
				}
				if (hasMoreToolCalls || pending.length > 0) explicitContinue = false;
			}

			// The run would stop here: follow-ups continue it — not an aborted one, which leaves them queued (P78a).
			const followUps = signal?.aborted ? [] : this.followUpQueue.drain();
			if (followUps.length > 0) {
				pending = followUps;
				pendingQueue = this.followUpQueue;
				explicitContinue = false;
				continue;
			}
			// No natural request was selected: fulfill a turn_end continue with one context-only request.
			if (explicitContinue) {
				explicitContinue = false;
				continue;
			}
			break;
		}
		await this.flushWrites();
		await this.extensions?.notifyAgentEnd(this.messages, ctx);
		yield { type: "agent_end", messages: this.messages };
		return "completed";
	}

	/**
	 * Run the actionable turn_end boundary: drafts land in order, and a continue
	 * request is honored for a completed turn with runnable context, or (P74) for an
	 * errored turn whose failed reply has left the context (the last non-system message
	 * is not the assistant's).
	 */
	private async runTurnEndBoundary(
		turnIndex: number,
		message: AssistantMessage,
		messageEntryId: string,
		toolResults: ToolResultMessage[],
		toolResultEntryIds: string[],
		ctx: ExtensionContext,
		failure?: TauError,
	): Promise<boolean> {
		if (!this.extensions) return false;
		const outcome = replyOutcome(message, failure);
		const boundary = await this.extensions.runTurnEnd(
			{ turnIndex, message, toolResults, messageEntryId, toolResultEntryIds, outcome, ...(failure ? { failure } : {}) },
			ctx,
		);
		await this.commitBoundaryDrafts(boundary.entries, "turn_end", ctx);
		if (!boundary.continue || outcome === "aborted") return false;
		if (outcome === "error") {
			if (this.lastContextMessage()?.role !== "assistant") return true;
			this.extensions.reportError(
				"turn_end",
				"turn_end asked to run an errored turn again with the failed reply still in context",
			);
			return false;
		}
		if (!this.canContinue()) {
			this.extensions.reportError("turn_end", "turn_end requested continuation without runnable model context");
			return false;
		}
		return true;
	}

	/** End an aborted run or one whose queued input was withdrawn before the first turn. */
	private async *endRun(ctx: ExtensionContext): AsyncGenerator<AgentEvent> {
		this.nestedCalls.clear();
		await this.flushWrites();
		await this.extensions?.notifyAgentEnd(this.messages, ctx);
		yield { type: "agent_end", messages: this.messages };
	}

	/** Closing a consumer must not close the producer before it records the batch. */
	private async *publishBatch(execution: AsyncGenerator<AgentEvent>): AsyncGenerator<AgentEvent> {
		for (;;) {
			const next = await execution.next();
			if (next.done) return;
			let received = false;
			try {
				yield next.value;
				received = true;
			} finally {
				if (!received) {
					this.abort();
					for await (const _event of execution) {
						// Drain in source order, including tools already running at cancellation.
					}
				}
			}
		}
	}

	private async cancelUnstarted(calls: ToolCall[], ctx: ExtensionContext): Promise<void> {
		const batch: ToolBatch = { messages: [], entryIds: [], terminate: [] };
		for (const call of calls) await this.commitToolResult(call, errorResult("Operation aborted"), ctx, batch);
	}

	private async *truncatedBatch(
		calls: ToolCall[],
		ctx: ExtensionContext,
		batch: ToolBatch,
	): AsyncGenerator<AgentEvent> {
		for (const toolCall of calls) {
			yield { type: "tool_start", toolCall };
			yield await this.commitToolResult(toolCall, errorResult(truncatedToolCallText(toolCall.name)), ctx, batch);
		}
	}

	/** Commit one tool result to messages/session and produce the AgentEvent pair tail. */
	private async commitToolResult(
		toolCall: ToolCall,
		outcome: ToolOutcome,
		ctx: ExtensionContext,
		batch: ToolBatch,
	): Promise<AgentEvent> {
		const { durationMs, usage: ownUsage, terminate, ...result } = normalizeToolOutcome(toolCall.name, outcome);
		// The calls this tool made through ctx.executeTool() and their usage (pi).
		const nested = this.nestedCalls.takeRecord(toolCall.id);
		const usage = nested?.usage ? (ownUsage ? combineUsage(ownUsage, nested.usage) : nested.usage) : ownUsage;
		const toolResultMessage: ToolResultMessage = {
			role: "toolResult",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			content: result.content,
			isError: result.isError === true,
			timestamp: Date.now(),
			...(result.details !== undefined ? { details: result.details } : {}),
			...(durationMs !== undefined ? { durationMs } : {}),
			...(usage ? { usage } : {}),
			...(nested?.calls ? { nestedCalls: nested.calls } : {}),
		};
		const committed = await this.commitMessageWithId(toolResultMessage, ctx);
		const logged = committed.message as ToolResultMessage;
		batch.messages.push(logged);
		batch.entryIds.push(committed.entryId);
		batch.terminate.push(terminate === true);
		// P77a: the event carries the result as logged — after message_end handlers (a tool result's
		// images are shrunk there, @yophon/tau-tools' createToolResultImages), as assistant_message does.
		const shown = logged === toolResultMessage ? result : loggedToolResult(result, logged);
		return {
			type: "tool_result",
			toolCall,
			result: terminate ? { ...shown, terminate } : shown,
			...(durationMs !== undefined ? { durationMs } : {}),
		};
	}

	/** What the split-out modules read (P51: agent-internals.ts): getters read the current values. */
	private exposeInternals(): AgentInternals {
		const agent = this;
		return {
			get activePath() {
				return agent.activePath;
			},
			get baseTools() {
				return agent.baseTools;
			},
			enqueueWrite: (write) => agent.enqueueWrite(write),
			extensionContext: () => agent.extensionContext(),
			get extensions() {
				return agent.extensions;
			},
			flushWrites: () => agent.flushWrites(),
			get messages() {
				return agent.messages;
			},
			get modelInfo() {
				return agent.currentModelInfo;
			},
			get platform() {
				return agent.platform;
			},
			refreshBranch: () => agent.refresh("branch"),
			get session() {
				return agent.session;
			},
		};
	}
}

/** Consecutive turns whose tool calls were cut off by the output cap before the run ends (tau guard). */
const MAX_LENGTH_TRUNCATED_TURNS = 3;

/** P53c: the hidden message that asks for the rest of a reply the output cap cut off (yo-agent's "请继续"). */
const CONTINUE_AFTER_LENGTH = "continue_after_length";
const CONTINUE_AFTER_LENGTH_TEXT =
	"Your previous reply was cut off by the output limit. Continue exactly where it stopped, without repeating what you already wrote.";

/**
 * How a reply ends its turn (P78a): one rule whether the transport threw or answered with response_end.
 * Read after message_end handlers, as the tool calls are; a thrown failure is never a completed turn.
 */
function replyOutcome(message: AssistantMessage, failure: TauError | undefined): ActivityOutcome {
	if (message.stopReason === "aborted") return "aborted";
	return failure || message.stopReason === "error" ? "error" : "completed";
}

/** Error text for a tool call of a length-truncated response, verbatim from pi 0.80.4. */
function truncatedToolCallText(toolName: string): string {
	return `Tool call "${toolName}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`;
}

/** A tool result as its logged message has it (P77a): content, isError and details from the message. */
function loggedToolResult(result: ToolResult, logged: ToolResultMessage): ToolResult {
	const { details: _details, isError, ...rest } = result;
	return {
		...rest,
		content: logged.content,
		...(isError !== undefined || logged.isError ? { isError: logged.isError } : {}),
		...(logged.details !== undefined ? { details: logged.details } : {}),
	};
}

/** Input content after input handlers: rewritten text replaces the text blocks; images follow the handlers. */
function rewrittenInput(
	original: UserContent,
	originalText: string,
	result: { text: string; images?: ImageContent[] },
): UserContent {
	const originalImages = typeof original === "string" ? [] : original.filter((block) => block.type === "image");
	const images = result.images ?? originalImages;
	if (result.text === originalText && images === originalImages) return original;
	if (images.length === 0) return result.text;
	return [{ type: "text", text: result.text }, ...images];
}
