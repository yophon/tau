// The Agent body (P94: agent.ts until P93). Everything an agent is besides its parts: the run
// lifecycle, input state, commits, the tool set and nested calls, the extension context, the binding
// to its registry and the public surface. P97: the loop driver, the session log and the tool
// execution come from the factories the entry passes (agent-parts.ts): agent.ts, the default entry,
// passes the standard ones. A custom loop defaults to a session log and no tool execution (P110).
// P113: the log is any AgentLog; an entry that needs an optional member the log lacks is refused (agent-log.ts).
import { assertHostContext, buildExtensionContext, type ExtensionContextParts } from "./agent-context.ts";
import type { AgentInternals } from "./agent-internals.ts";
import { labelEntry, logWith, noteChange, recordConfirmed, usageEntry } from "./agent-log.ts";
import type { AgentLog, AgentParts, ToolExecution } from "./agent-parts.ts";
import { SessionError, TauError } from "./errors.ts";
import type {
	ExtensionCapabilities,
	ExtensionContext,
	ExtensionHostActions,
	ExtensionRegistry,
	ExtensionToolContext,
	QueuedInputDisposition,
	ReadonlySessionManager,
	ThinkingLevel,
} from "./extensions.ts";
import { LoopCommitter } from "./loop-commit.ts";
import type { LoopDriver, LoopPorts } from "./loop-contract.ts";
import { LoopInput } from "./loop-input.ts";
import { buildLoopPorts, loopRunsTools } from "./loop-ports.ts";
import { requestMessages } from "./message-copy.ts";
import { MessageDelivery } from "./message-delivery.ts";
import {
	type AgentMessage,
	type AssistantMessage,
	type CustomMessage,
	isSent,
	type ToolCall,
	type ToolResultMessage,
	type Usage,
	type UserContent,
	type UserMessage,
} from "./messages.ts";
import type { LeafMove, LeafMoveResult, LeafMoveState } from "./navigation.ts";
import type { ExecuteToolOptions, NestedToolCallRunner } from "./nested-calls.ts";
import { noToolExecution } from "./no-tools.ts";
import type { PendingMessageQueue, QueueMode } from "./pending-queue.ts";
import { defaultPlatform, type Platform, type TauAbortSignal } from "./platform.ts";
import { normalizeMessageContent } from "./projection.ts";
import { RunLifecycle, startRun } from "./run-lifecycle.ts";
import type {
	CompactionResult,
	ContextEditableContent,
	SessionEntry,
	SessionRecorder,
	UsageEntryInput,
} from "./session.ts";
import { createSessionLog } from "./session-coordinator.ts";
import type { PreflightLock, ToolScheduling } from "./tool-batch.ts";
import { ToolState, withoutHiddenDeclarations } from "./tool-state.ts";
import {
	assertToolSchema,
	type Tool,
	type ToolExecutionMode,
	type ToolInfo,
	type ToolResult,
	type ToolUpdateStream,
} from "./tools.ts";
import type { ChatTransport, ModelInfo, NextRequest } from "./transport.ts";

/**
 * What holds the agent. One at a time (pi: a run and a branch summary never overlap); a second
 * entry throws TauError("busy"). P74: a compaction no longer holds it (it is an extension's).
 */
export type AgentOperation = "prompt" | "resume" | "navigate";

/**
 * A live run (P83). Subscriptions receive future events only and never hold the run back.
 * P85a: a listener that throws or returns a rejecting promise is removed; `done` waits for the
 * promises listeners returned and rejects with the run's error, else the first listener failure.
 */
export interface AgentRun {
	readonly done: Promise<void>;
	subscribe(listener: (event: AgentEvent) => void): () => void;
	abort(reason?: string): void;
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
	 * dialog). A member named like a kernel member is a TauError("invalid_options"), when the agent is
	 * built (P122: the function is called once then, to read the names).
	 */
	hostContext?: (ctx: () => ExtensionContext) => object;
	/** Host capabilities exposed to extensions through ctx.capabilities. */
	capabilities?: Omit<ExtensionCapabilities, "platform"> & { platform?: Platform };
	/**
	 * Seed conversation. Without `session` the messages are appended to the
	 * agent's in-memory log. With `session` the log is the session itself and
	 * this only serves as the `messages` view until the session's projection is
	 * loaded (hosts pass what restoreSession returned). P122: without `session`, system messages at
	 * the start are left out: the agent declares its own prompt and tools.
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
	/** Optional batch limits, resource keys, cooperative tool timeouts and a progress bound. */
	toolScheduling?: ToolScheduling;
	/**
	 * Lock serializing tool-call preflight (the tool_call and before_tool_execution hooks;
	 * D22-2, P75). Agents a host gives the same lock (a host's child agents, several agents
	 * before one prompt UI) never run those hooks for two calls at once — a hook that asks
	 * the user never opens two prompts. Absent: the agent's own.
	 */
	preflightLock?: PreflightLock;
	/**
	 * Before every LLM request, rebuild the projection from the logged
	 * path and require it to equal the conversation about to be sent
	 * (P22: model-visible means logged). A mismatch is a kernel bug and throws
	 * TauError("invalid_state"). Default true; over a log without the check (P113) false, and true is refused.
	 */
	verifyTranscript?: boolean;
	/**
	 * Called after each turn's assistant message and tool results are final,
	 * before turn_end (pi AgentLoopConfig.finishTurn). Returning { action: "end" }
	 * ends the run after turn_end without draining the queues — e.g. a "done"
	 * tool or a soft turn budget; messages already queued still get a
	 * continuation run, as in pi. pi's "continue" is reserved (see docs/archive/2026-12-09/pi-parity.md).
	 * It is also called for a turn that errored or was aborted, with no tool results; what it returns is
	 * ignored then. Ending the run overrides an extension's `continue` from turn_end, which is reported
	 * to the error sink (P122).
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
	/**
	 * A call the model made, before the approval step rules on it. `input` (P122): the arguments it runs
	 * with, after the extensions' tool_call rewrites and validation (frozen); absent when the call was
	 * refused before that. `toolCall.arguments` stays what the model wrote.
	 */
	| { type: "tool_start"; toolCall: ToolCall; input?: Readonly<Record<string, unknown>> }
	| { type: "tool_update"; toolCall: ToolCall; partialOutput: string; stream?: ToolUpdateStream }
	/** `input` as on the call's tool_start. */
	| {
			type: "tool_result";
			toolCall: ToolCall;
			result: ToolResult & { isError: boolean };
			input?: Readonly<Record<string, unknown>>;
			durationMs?: number;
	  }
	| { type: "agent_end"; messages: readonly AgentMessage[] }
	/** The last event of every prompt() and resume() that does not throw, once (P122). `aborted`: the run stopped because it was cancelled. */
	| { type: "agent_settled"; aborted: boolean };

/** No cap unless the host sets one (pi, Claude Code and Codex do not cap a prompt; Esc stops a run). */
const DEFAULT_MAX_TURNS = Number.POSITIVE_INFINITY;

/**
 * The agent without a loop of its own (P94). Conversation state lives in the session log (P22):
 * every write is an append, `messages` is the log's projection, and each LLM request is built
 * from it.
 *
 * P88: the agent assembles its parts and keeps the public surface. The run handle, the
 * operation and settlement are run-lifecycle.ts's; the log, its projection and the session
 * view session-coordinator.ts's; tool batches tool-batch.ts's (scheduling primitives in
 * tool-scheduling.ts). P94: input state is loop-input.ts's, commits loop-commit.ts's, and runs
 * and turns the loop driver's the entry chose (loop-contract.ts) — built once, here.
 */
export class AgentCore {
	/** The view of private state the split-out modules read (P51: agent-internals.ts). */
	private readonly internals: AgentInternals = this.exposeInternals();
	/** The tool set (P50: tool-state.ts). */
	private readonly toolState = new ToolState(this.internals);
	/** The session log, its projection and the writer (P88: session-coordinator.ts; P97: AgentParts.session). */
	private readonly log: AgentLog;
	/** Whether requests declare tools: the tool execution runs them and the loop takes them (P97, P108). */
	private readonly runsTools: boolean;
	/** This agent's binding to its registry (P97): the host's actions, while no later agent bound it. */
	private readonly binding: ReturnType<ExtensionRegistry["bindAgent"]> | undefined;
	/** The operation holding the agent and how runs settle (P88: run-lifecycle.ts). */
	private readonly lifecycle: RunLifecycle;
	/** Queues, held messages and hidden declarations (P94: loop-input.ts). */
	private readonly input: LoopInput;
	/** Runs and turns: the driver the entry's factory built (P94). */
	private readonly loop: LoopDriver;
	private readonly platform: Platform;
	/** Replaced, not mutated, when setModel switches provider (P28; P70: AgentOptions.model). */
	private currentModelInfo: ModelInfo;
	private currentTransport: ChatTransport;
	private readonly baseTools: Tool[];
	private readonly extensions: ExtensionRegistry | undefined;
	private hostContext: AgentOptions["hostContext"];
	private readonly capabilities: ExtensionCapabilities;
	/** What extensionContext() is built from (agent-context.ts). */
	private readonly contextParts: ExtensionContextParts;
	/** Model of this agent's requests (Agent.setModel; starts as AgentOptions.model.id). */
	private currentModel: string;
	private currentThinkingLevel: ThinkingLevel | undefined;
	private readonly executionMode: ToolExecutionMode;
	/** Where extensions' custom messages go, and when a tracked one reached the log (P121: message-delivery.ts). */
	private readonly delivery: MessageDelivery;
	/** Calls tools make through ctx.executeTool(), and their record per model-issued call. */
	private readonly nestedCalls?: NestedToolCallRunner;

	/**
	 * Build the agent from its parts (P94, P97), in order: the log and input state, the committer,
	 * the tool execution with nested calls, the loop driver, then the binding to the extensions.
	 * Each factory runs once; the agent keeps its parts for life.
	 */
	constructor(options: AgentOptions, parts: AgentParts) {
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
		this.baseTools = [...(options.tools ?? [])];
		for (const tool of this.baseTools) assertToolSchema(tool);
		this.extensions = options.extensions;
		this.hostContext = options.hostContext;
		this.capabilities = { ...options.capabilities, platform: this.platform };
		const seed = (options.initialMessages ?? []).map(normalizeMessageContent);
		const start = options.session ? 0 : seed.findIndex((message) => message.role !== "system");
		let early: boolean | undefined; // P113: a factory reported its branch before it returned the log
		this.log = (parts.session ?? createSessionLog)({
			session: options.session,
			seed: start < 0 ? [] : seed.slice(start),
			platform: this.platform,
			onBranchLoaded: (initial) => {
				if (this.log) this.toolState.restoreToolsFromTranscript({ initial });
				else early = early || initial;
			},
			onWriteError: (error) => this.extensions?.reportError("session_write", error),
		});
		if (early !== undefined) this.toolState.restoreToolsFromTranscript({ initial: early });
		this.lifecycle = new RunLifecycle({
			extensions: this.extensions,
			extensionContext: () => this.extensionContext(),
			released: () => this.delivery.land(),
		});
		this.currentModel = options.model.id;
		this.currentThinkingLevel = options.thinkingLevel;
		this.executionMode = options.toolExecution ?? "parallel";
		const steeringMode = options.steeringMode ?? "one-at-a-time";
		const followUpMode = options.followUpMode ?? "one-at-a-time";
		if (options.verifyTranscript) logWith(this.log, "assertTranscriptMatchesLog");
		this.input = new LoopInput(
			{
				extensions: this.extensions,
				extensionContext: () => this.extensionContext(),
				takesInput: () => this.lifecycle.takesInput,
			},
			{ steeringMode, followUpMode, ...parts.loop.capabilities },
		);
		this.delivery = new MessageDelivery({
			input: this.input,
			lifecycle: this.lifecycle,
			log: this.log,
			commit: (message, stored) => committer.commitMessageWithId(message, this.extensionContext(), stored),
			hooked: () => this.extensions?.handles("message_start", "message_end") ?? false,
			current: () => this.binding?.current,
			resumeTurn: () => this.hostAction("resumeTurn"),
			report: (event, error) => this.extensions?.reportError(event, error),
		});
		const committer = new LoopCommitter({
			extensions: this.extensions,
			log: { record: (message, onRecorded, ending) => recordConfirmed(this.log, message, onRecorded, ending) },
			nested: { take: (id) => this.nestedCalls?.takeRecord(id) },
		});
		const toolExecution = (parts.tools ?? noToolExecution)({
			platform: this.platform,
			extensions: this.extensions,
			scheduling: options.toolScheduling,
			preflightLock: options.preflightLock,
			toolContext: (ctx, toolCallId, signal, tool) => this.toolContext(ctx, toolCallId, signal, tool),
			commit: (toolCall, outcome, ctx, batch) => committer.commitToolResult(toolCall, outcome, ctx, batch),
		});
		this.runsTools = loopRunsTools(parts.loop, toolExecution, this.baseTools);
		if (toolExecution.runsTools && !toolExecution.createNestedCalls)
			throw new TauError("invalid_options", "Tool execution requires createNestedCalls");
		this.nestedCalls = toolExecution.createNestedCalls?.({
			getTools: () => this.toolState.callableTools(),
			isSequential: () => this.executionMode === "sequential",
			runToolCall: (call, tools, parentId, signal, onUpdate) =>
				toolExecution.runNested(call, tools, this.extensionContext(), parentId, signal, onUpdate),
		});
		this.loop = parts.loop(this.loopPorts(committer, toolExecution), {
			systemPrompt: options.systemPrompt,
			maxTurnsPerPrompt: options.maxTurnsPerPrompt ?? DEFAULT_MAX_TURNS,
			continueAfterLength: Math.max(0, options.continueAfterLength ?? 0),
			toolExecution: this.executionMode,
			verifyTranscript: options.verifyTranscript ?? !!this.log.assertTranscriptMatchesLog,
			finishTurn: options.finishTurn,
			steeringMode,
			followUpMode,
		});
		this.contextParts = {
			agent: this,
			log: this.log,
			capabilities: this.capabilities,
			extensions: this.extensions,
			binding: () => this.binding,
			hostAction: (name) => this.hostAction(name),
		};
		assertHostContext(this.contextParts, this.hostContext);
		// P97: bound last, so a constructor that fails above leaves the registry with its earlier agent.
		this.binding = options.extensions?.bindAgent(
			{
				sendMessage: (input, sendOptions) => this.delivery.send(input, sendOptions),
				trySendMessage: (input, sendOptions) => this.delivery.trySend(input, sendOptions),
				sendUserMessage: (content, sendOptions) => {
					// pi semantics: always triggers a turn. Streaming → steer/followUp; idle →
					// the host submits a fresh prompt (no host action → the call is a no-op
					// beyond a queued message, so require it explicitly).
					if (this.lifecycle.looping) {
						// Queued input from an extension passes the input handlers too (pi source "extension").
						const behavior = sendOptions?.deliverAs === "followUp" ? "followUp" : "steer";
						this.input.enqueueExtensionInput(content, behavior);
						return;
					}
					// Between prompt() starting and the loop running (input, before_agent_start)
					// the agent is neither idle nor streaming: a host submitPrompt would be
					// refused and the message silently lost, so say so (HF-11).
					const operation = this.lifecycle.operation;
					if (operation === "prompt" || operation === "resume") {
						throw new TauError(
							"busy",
							"sendUserMessage() before the agent loop started; use sendMessage({ deliverAs })",
						);
					}
					if (operation !== undefined) {
						throw new TauError("busy", "sendUserMessage() while navigating; use sendMessage({ deliverAs })");
					}
					const submit = this.hostAction("submitPrompt");
					if (!submit) {
						throw new TauError("no_host", "sendUserMessage() while idle requires a host that provides submitPrompt");
					}
					this.lifecycle.startOrDefer(() => submit(content));
				},
				appendEntry: (customType, data) => {
					const log = logWith(this.log, "appendEntry", "background");
					log.background(log.appendEntry({ type: "custom", customType, data }));
				},
				setSessionName: (name) => this.setSessionName(name),
				setLabel: (entryId, label) => {
					const log = logWith(this.log, "sessionManager", "appendEntry", "background");
					// pi throws for an unknown target; the check runs on the last refreshed log.
					if (!log.sessionManager().getEntry(entryId))
						throw new SessionError("not_found", `Entry ${entryId} not found`);
					log.background(log.appendEntry({ type: "label", targetId: entryId, label }));
				},
				abort: () => {
					this.abort("Aborted by extension");
				},
				getActiveTools: () => this.toolState.getActiveTools(),
				getAllTools: () => this.toolState.getAllTools(),
				setActiveTools: (toolNames) => this.toolState.setActiveTools(toolNames),
				getSessionName: () => this.log.sessionManager?.().getSessionName(),
				setModel: (model) => this.switchModelForExtension(model),
				getThinkingLevel: () => this.currentThinkingLevel,
				setThinkingLevel: (level) => this.setThinkingLevel(level),
				// P78: host extension points that run extension code (host-ext's commands) take the context here.
				extensionContext: () => this.extensionContext(),
			},
			this,
			() => this.delivery.dropAll(),
		);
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
		// P97, P108: an agent whose tool execution or loop runs no tools declares none, whatever is registered.
		if (!this.runsTools) return [];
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
		tool?: Tool,
	): ExtensionToolContext {
		const toolCtx = Object.create(ctx) as ExtensionToolContext;
		Object.defineProperty(toolCtx, "tools", { get: () => this.toolState.getCallableTools(), enumerable: true });
		// This call's signal, which a timeout aborts too, not the run's.
		Object.defineProperty(toolCtx, "signal", { value: signal, enumerable: true });
		Object.defineProperty(toolCtx, "executeTool", {
			value: (name: string, args: unknown, options: ExecuteToolOptions = {}) =>
				this.nestedCalls!.execute(toolCallId, name, args, {
					signal: options.signal ?? signal,
					onUpdate: options.onUpdate,
				}),
			enumerable: true,
		});
		// P121: tasks the tool registers are its extension's (registry.unload cancels them).
		return tool && this.extensions ? this.extensions.toolContext(toolCtx, tool) : toolCtx;
	}

	/** The model-visible conversation: the session log's projection (read-only; P22). */
	get messages(): readonly AgentMessage[] {
		return this.log.messages;
	}

	/**
	 * Append a message the host produced outside the loop (e.g. the TUI's `!`
	 * user bash) to the log. Replaces pushing onto `messages`, which is now a
	 * read-only projection. P121: also how a host writes back an extension's custom message that
	 * clearQueue() returned (the same object), so its trySendMessage delivery resolves.
	 */
	async appendMessage(message: AgentMessage): Promise<void> {
		if (this.lifecycle.looping) throw new TauError("busy", "appendMessage() while the agent loop is running");
		await this.delivery.idle();
		await this.log.flushWrites();
		// P121: a message trySendMessage queued and clearQueue() returned settles its delivery here.
		await this.delivery.settle(message, (stored) => this.log.record(normalizeMessageContent(message), stored));
	}

	/** The read-only session view handed to extensions as ctx.sessionManager (pi ReadonlySessionManager). */
	sessionManager(): ReadonlySessionManager {
		return logWith(this.log, "sessionManager").sessionManager();
	}

	/**
	 * Wait until every queued log write has landed in `messages`. Extension
	 * actions such as an idle `sendMessage` append asynchronously (the store is
	 * async); a host that renders new messages after running an extension command
	 * awaits this first. Rethrows a failed background write.
	 */
	async flush(): Promise<void> {
		await this.delivery.idle();
		await this.log.flushWrites();
	}

	/** Session entry id a projected message came from (undefined for messages not in `messages`, or a log without entry ids). */
	entryIdOf(message: AgentMessage): string | undefined {
		return this.log.entryIdOf?.(message);
	}

	/** Context handed to extension handlers; also usable by hosts to dispatch extension commands. */
	extensionContext(): ExtensionContext {
		return buildExtensionContext(this.contextParts, this.hostContext);
	}

	/** Replace the host's context members (P77b; was setUi): the next extension context has them. */
	setHostContext(hostContext: AgentOptions["hostContext"]): void {
		assertHostContext(this.contextParts, hostContext);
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
		noteChange(this.log, { type: "model_change", provider, modelId: model });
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
		noteChange(this.log, { type: "thinking_level_change", thinkingLevel: level === "none" ? "off" : level });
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
		return logWith(this.log, "sessionUsage").sessionUsage;
	}

	/**
	 * The host's action through this agent's binding (P97): TauError("stale_extension") once another
	 * agent bound the registry, so this agent's ctx never commands the host on that agent's behalf.
	 */
	private hostAction<K extends keyof ExtensionHostActions>(name: K): ExtensionHostActions[K] {
		return this.binding?.hostAction(name);
	}

	/**
	 * Name the session (pi setSessionName), in turn with the run's writes (P58: a host's recorder
	 * beside them forked the log). P92: hosts and extensions share it. Once the entry is written and
	 * the projection refreshed, session_info_changed runs outside the writer, so a listener may await
	 * a write (another rename included). Rejects when the write fails; a failing listener is reported.
	 */
	async setSessionName(name: string): Promise<void> {
		await logWith(this.log, "appendEntry").appendEntry({ type: "session_info", name });
		await this.extensions?.notifySessionInfoChanged(name, this.extensionContext());
	}

	/**
	 * Label an entry of the session tree, or clear its label with an empty one (P39f, the
	 * host's /tree; pi's setLabel through appendLabelChange). Throws for an unknown entry.
	 */
	async setLabel(entryId: string, label: string | undefined): Promise<void> {
		await labelEntry(this.log, entryId, label);
	}

	/**
	 * The next request as the loop would build it now (P73, D73): the committed messages through
	 * the `context` hook with hidden tool declarations filtered out — the same prefix a request
	 * sent now would carry, so a warm prompt cache serves a request that appends to it — the model,
	 * thinking level and this agent's transport (P77a: whatever a request carries besides — headers,
	 * provider callbacks, prices — the host's wrapped transport adds). `{ context: false }` leaves the
	 * messages empty and runs no `context` handler: the channel only, for requests that bring their
	 * own messages. `model` (P74): the request is for another model (a summary model on its own transport).
	 * Sends nothing, records nothing; works while a run is in flight (it sees the committed messages,
	 * not the reply being written). The messages are the caller's own (P109, message-copy.ts).
	 */
	async nextRequest(options: { context?: boolean; model?: string } = {}): Promise<NextRequest> {
		this.binding?.check();
		const ctx = this.extensionContext();
		let messages: AgentMessage[] = [];
		if (options.context !== false) {
			messages = await (this.extensions?.runContext(this.messages, ctx) ?? requestMessages(this.messages));
			messages = withoutHiddenDeclarations(messages, this.input.hiddenDeclarations).filter(isSent);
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
		await usageEntry(this.log, entry);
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
		return logWith(this.log, "appendCompaction").appendCompaction(result);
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
		return logWith(this.log, "appendContextEdit").appendContextEdit(targetId, replacement);
	}

	/**
	 * Queue input for the running prompt: committed after the current turn, before
	 * the next request. Input handlers see it first (pi 0.86.0, streamingBehavior
	 * "steer") and may transform or consume it; the result says which (pi 0.99.0). Rejects when nothing
	 * runs (TauError("not_running"), P122) or an input handler throws; the run is not affected.
	 */
	steer(content: UserContent): Promise<QueuedInputDisposition> {
		return this.input.queueInput(content, "steer", "interactive");
	}

	/** Queue input consumed when the prompt would otherwise end; the loop then continues. Same input rules as steer(). */
	followUp(content: UserContent): Promise<QueuedInputDisposition> {
		return this.input.queueInput(content, "followUp", "interactive");
	}

	hasQueuedMessages(): boolean {
		return this.input.hasQueuedMessages();
	}

	/**
	 * Empty both queues and return what they held (pi AgentSession.clearQueue).
	 * Queues survive an abort by design; hosts call this when a run ends to restore
	 * the user's queued text to the editor instead of replaying it later. P121: `take` picks the
	 * messages to take out (default all); the rest stay queued, in order. A custom message an extension
	 * sent with trySendMessage counts as dropped unless the host writes it with appendMessage() before
	 * the next prompt(), resume() or moveLeaf().
	 */
	clearQueue(take?: (message: UserMessage | CustomMessage) => boolean): {
		steering: (UserMessage | CustomMessage)[];
		followUp: (UserMessage | CustomMessage)[];
	} {
		const { steering, followUp } = this.input;
		const cleared = takeFrom([steering, followUp], take);
		this.delivery.release(cleared.flat());
		return { steering: cleared[0], followUp: cleared[1] };
	}

	/** True when no operation holds the agent (pi isIdle). */
	get isIdle(): boolean {
		return this.lifecycle.operation === undefined;
	}

	/** Abort signal of the operation in flight; undefined when idle (pi ctx.signal). */
	get signal(): TauAbortSignal | undefined {
		return this.lifecycle.signal;
	}

	/**
	 * Abort whatever holds the agent — a run (an extension waiting in it included), a navigation
	 * with its branch summary (pi AgentSession.abort). No-op when idle.
	 */
	abort(reason = "Aborted"): void {
		this.lifecycle.abort(reason);
	}

	/** clearQueue() for the steering queue alone. */
	clearSteeringQueue(): (UserMessage | CustomMessage)[] {
		const cleared = this.input.steering.clear();
		this.delivery.release(cleared);
		return cleared;
	}

	/** clearQueue() for the follow-up queue alone. */
	clearFollowUpQueue(): (UserMessage | CustomMessage)[] {
		const cleared = this.input.followUp.clear();
		this.delivery.release(cleared);
		return cleared;
	}

	/** Start immediately. Unsubscribing leaves the run active. */
	startPrompt(input: UserContent, signal?: TauAbortSignal): AgentRun {
		return startRun(
			(local) => this.prompt(input, local),
			signal,
			(error) => this.extensions?.reportError("abort", error),
		);
	}

	startResume(signal?: TauAbortSignal): AgentRun {
		return startRun(
			(local) => this.resume(local),
			signal,
			(error) => this.extensions?.reportError("abort", error),
		);
	}

	/**
	 * Commit `input` as the user's message and run the loop until it settles. Holds the agent's
	 * "prompt" operation (a second prompt/resume/moveLeaf is busy); a turn the previous run left
	 * without tool results gets them first (P85).
	 */
	prompt(input: UserContent, signal?: TauAbortSignal): AsyncGenerator<AgentEvent> {
		return this.lifecycle.run("prompt", signal, (local) => {
			this.binding?.check();
			this.delivery.dropReleased();
			return this.loop.prompt(input, local);
		});
	}

	/**
	 * Run the agent loop without committing new user input — the continuation
	 * behind sendMessage({triggerTurn:true}) while idle (pi's _runAgentPrompt
	 * for app messages). The conversation must have something for the model to answer: an unanswered
	 * message, a failed or aborted reply, tool results or an interrupted batch. P122: otherwise, unless
	 * messages are queued or held for the next turn, TauError("invalid_state").
	 */
	resume(signal?: TauAbortSignal): AsyncGenerator<AgentEvent> {
		return this.lifecycle.run("resume", signal, (local) => {
			this.binding?.check();
			this.delivery.dropReleased();
			return this.loop.resume(local);
		});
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
		const log = logWith(this.log, "moveLeaf");
		const handle = this.lifecycle.claim("navigate", options?.signal);
		this.delivery.dropReleased();
		try {
			await this.delivery.idle();
			return await log.moveLeaf(plan, handle.signal);
		} finally {
			this.lifecycle.release();
		}
	}

	/**
	 * The loop driver's ports (P94, loop-contract.ts): each one an object of its own with only the
	 * operations listed there — never the agent, its log or its lifecycle themselves.
	 */
	private loopPorts(committer: LoopCommitter, toolExecution: ToolExecution): LoopPorts {
		const agent = this;
		return buildLoopPorts({
			input: this.input,
			log: this.log,
			lifecycle: this.lifecycle,
			toolState: this.toolState,
			committer,
			toolExecution,
			runsTools: this.runsTools,
			nestedCalls: this.nestedCalls,
			model: {
				get model() {
					return agent.currentModel;
				},
				get transport() {
					return agent.currentTransport;
				},
				get thinkingLevel() {
					return agent.currentThinkingLevel;
				},
				labels: () => this.labels(),
			},
			extensions: this.extensions,
			abort: () => this.abort(),
			context: () => this.extensionContext(),
			delivered: (message) => this.delivery.delivered(message),
			written: () => this.delivery.idle(),
		});
	}

	/** What the split-out modules read (P51: agent-internals.ts): getters read the current values. */
	private exposeInternals(): AgentInternals {
		const agent = this;
		return {
			get activePath() {
				return agent.log.activePath ?? [];
			},
			get baseTools() {
				return agent.baseTools;
			},
			get extensions() {
				return agent.extensions;
			},
		};
	}
}

/** P121: take what `take` accepts (all without it) out of `queues`; the rest stays, in order. P124: all of it when `take` throws. */
function takeFrom(
	queues: readonly PendingMessageQueue[],
	take: (message: UserMessage | CustomMessage) => boolean = () => true,
): (UserMessage | CustomMessage)[][] {
	const held = queues.map((queue) => queue.clear());
	let taken: (UserMessage | CustomMessage)[][] = [];
	try {
		taken = held.map((messages) => messages.filter((message) => take(message)));
	} finally {
		queues.forEach((queue, index) => {
			queue.restore(held[index].filter((message) => !taken[index]?.includes(message)));
		});
	}
	return taken;
}
