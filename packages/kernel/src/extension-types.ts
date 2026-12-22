// The extension API, the context handlers get, and what extensions register (P62: split out of
// extensions.ts; pi coding-agent core/extensions/types.ts). The events are in extension-events.ts.

import type { FileSystem, Shell } from "./capabilities.ts";
import type {
	CustomMessageInput,
	EventBus,
	EventChannel,
	EventName,
	EventOf,
	ExtensionHandler,
	ResultOf,
	ThinkingLevel,
} from "./extension-events.ts";
import type { ExtensionTasks } from "./extension-tasks.ts";
import type { Delivery } from "./message-delivery.ts";
import type { AgentMessage, UserContent } from "./messages.ts";
import type { ExecuteToolOptions, ToolCallOutcome } from "./nested-calls.ts";
import type { Platform, TauAbortSignal } from "./platform.ts";
import type { SessionProjection } from "./projection.ts";
import type { ServiceKey } from "./services.ts";
import type { CompactionResult, ContextEditableContent, SessionEntry, UsageEntryInput } from "./session.ts";
import type { Tool, ToolInfo } from "./tools.ts";
import type { ModelInfo, NextRequest } from "./transport.ts";

/** Host capabilities exposed to extensions through a facade. Every host capability is optional. */
export interface ExtensionPaths {
	cwd: string;
	userTauDir?: string;
	projectTauDir?: string;
	projectPiDir?: string;
}

export interface ExtensionCapabilities {
	fs?: FileSystem;
	shell?: Shell;
	platform: Platform;
	paths?: ExtensionPaths;
}

/**
 * What code of an extension can read and do besides its api. Event handlers get it as
 * ExtensionHandlerContext, tools as ExtensionToolContext. A host adds members of its own through
 * AgentOptions.hostContext (P77b, D77b: the CLI's `ui` and `isProjectTrusted`, typed by
 * @yophon/tau-host-ext's declaration merge); the kernel only passes them on.
 */
export interface ExtensionContext {
	/**
	 * P107: actions fixed to this agent, stale after handover. P121: the same object for every ctx one
	 * agent hands out, so an extension may key per-session state on it (a WeakMap<SessionWriter, …>).
	 */
	readonly writer?: SessionWriter;
	readonly tasks?: Pick<ExtensionTasks, "register">;
	/** Declarations visible to this model, without executable tools. */
	declaredTools?(): readonly ToolInfo[];
	messages: readonly AgentMessage[];
	capabilities?: ExtensionCapabilities;
	/**
	 * What the next request would go out with (P73, Agent.nextRequest): the channel and the
	 * request as the loop would build it now. `{ context: false }`: the channel only, no messages;
	 * `model`: for another model (P74: a summary model).
	 */
	nextRequest?: (options?: { context?: boolean; model?: string }) => Promise<NextRequest>;
	/** Log a `usage` entry, its usage as given (P73, Agent.appendUsage; P77a: priced by the transport). */
	appendUsage?: (entry: UsageEntryInput) => Promise<void>;
	/**
	 * Log a `compaction` entry and rebuild the context (P74, Agent.appendCompaction): checked to
	 * keep from an entry on the current branch, with the current system message as its checkpoint
	 * and its usage as given. Called from a handler the loop awaits, it lands before the next request.
	 */
	appendCompaction?: (result: CompactionResult & { fromHook?: boolean }) => Promise<SessionEntry>;
	/**
	 * Log a `context_edit` entry and rebuild the context (P74, Agent.appendContextEdit): null omits
	 * the target from model context, a replacement changes only its content.
	 */
	appendContextEdit?: (
		targetId: string,
		replacement: { content: ContextEditableContent } | null,
	) => Promise<SessionEntry>;
	/** What the host told the agent about its model (P73, Agent.modelInfo). */
	readonly modelInfo?: ModelInfo;
	/**
	 * Abort the current agent operation — a run with its retry backoff, a
	 * navigation with its branch summary (pi AgentSession.abort). No-op when idle.
	 */
	abort?: () => void;
	/** True when no operation holds the agent (no run or navigation; pi isIdle). */
	isIdle?: () => boolean;
	/** Abort signal of the operation in flight; undefined when idle (pi ctx.signal). */
	readonly signal?: TauAbortSignal;
	/** True when steering or follow-up messages are queued (pi hasPendingMessages). */
	hasPendingMessages?: () => boolean;
	/** Ask the host to shut down gracefully (pi ctx.shutdown); no-op without a host that supports it (D10). */
	shutdown?: () => void;
	/** Working directory of the session (pi ctx.cwd). */
	cwd?: string;
	/** Current model id (pi ctx.model, an id here — no model registry, D21). */
	readonly model?: string;
	/** Current thinking level (pi ctx.thinkingLevel). */
	readonly thinkingLevel?: ThinkingLevel;
	/** Read-only view of the session log the agent's context is built from (pi ReadonlySessionManager, P22). */
	sessionManager?: ReadonlySessionManager;
	/** The system prompt the model currently has: the transcript's system messages replayed (P22). */
	getSystemPrompt?: () => string;
}

/**
 * The context of an event handler. P122: handlers only run in a registry, whose agent provides
 * `writer` and `tasks`; a tool may run without one, so there they stay optional.
 */
export interface ExtensionHandlerContext extends ExtensionContext {
	readonly writer: SessionWriter;
	readonly tasks: Pick<ExtensionTasks, "register">;
}

/**
 * The context a tool's `execute` receives (pi ExtensionToolContext): the
 * extension context plus `executeTool()`, which runs another tool through the same
 * hooks and validation as a model-issued call (D20 — never a way around them). Event and command handlers get the plain ExtensionContext, so a
 * tool_call handler cannot recurse into tools. Both members are optional (D10):
 * a tool run outside an agent gets no nested calls.
 */
export interface ExtensionToolContext extends ExtensionContext {
	/** Tools `executeTool` can call, without `execute`: the active `direct` tools and every `codemode`/`deferred` tool. */
	readonly tools?: readonly ToolInfo[];
	/**
	 * Run another tool. The call gets the id `<calling id>/<n>`, and its tool_call,
	 * tool_result and tool_execution_* events carry `parentToolCallId`. It does not
	 * appear in the transcript; a bounded record is kept as `nestedCalls` on the
	 * calling tool's result message, and its usage is added to that message.
	 *
	 * Never rejects for tool failures: unknown tools, validation errors, blocked or
	 * denied calls and thrown errors come back as `isError: true`.
	 */
	executeTool?: (name: string, args: unknown, options?: ExecuteToolOptions) => Promise<ToolCallOutcome>;
}

/**
 * Synchronous, read-only view of the agent's session log — the subset of pi's
 * ReadonlySessionManager the kernel can serve from its own state (P22). It
 * reflects the log as of the agent's last write. pi members not mirrored:
 * getSessionDir, getHeader, getTree (host concerns; the entries carry the tree).
 */
export interface ReadonlySessionManager {
	getCwd(): string;
	/**
	 * The session's id as of the last load: an empty string until the agent loaded its session (before
	 * the first flush() or write; an agent without AgentOptions.session until its first write). For an
	 * id that is never empty, await ready().
	 */
	getSessionId(): string;
	/** P121: resolves once the session is loaded, with its id (never empty); rejects when it cannot load. */
	ready(): Promise<{ id: string }>;
	/** JSONL path; undefined for in-memory sessions. */
	getSessionFile(): string | undefined;
	getSessionName(): string | undefined;
	getLeafId(): string | null;
	getLeafEntry(): SessionEntry | undefined;
	getEntry(id: string): SessionEntry | undefined;
	/** Latest label set on an entry (label entries; undefined clears). */
	getLabel(id: string): string | undefined;
	/** Path from the root to `fromId` (default: the leaf). */
	getBranch(fromId?: string): SessionEntry[];
	/** Every entry of every branch, in append order. */
	getEntries(): SessionEntry[];
	/** Compaction-aware entries of the active path (pi buildContextEntries). */
	buildContextEntries(): SessionEntry[];
	/** Model context of the active path with source entries (pi buildSessionProjection). */
	buildSessionProjection(): SessionProjection;
}

/** Options of sendUserMessage (pi). */
export interface SendUserMessageOptions {
	deliverAs?: "steer" | "followUp";
}

/**
 * The kernel part of what an extension's setup receives (P71, D71): subscribing to events,
 * tools, and the actions that write the conversation or change the agent's state (P78: commands
 * are a host's, @yophon/tau-host-ext's CommandHostApi).
 * A host may add its own members (HostExtensionPoints): see ExtensionAPI.
 */
export interface KernelExtensionAPI {
	/**
	 * Subscribe to an event: a kernel event, or one a host or extension package declared
	 * (ExtensionEventMap). Handlers run in subscription order with the owner's semantics;
	 * the returned function unsubscribes this handler. Subscribing to a name nobody defines
	 * is not an error (the extension may run under a host without that event); the registry
	 * lists such names in undefinedEvents().
	 */
	on<K extends EventName>(event: K, handler: NoInfer<ExtensionHandler<EventOf<K>, ResultOf<K>>>): () => void;

	/**
	 * Define an event this extension owns and dispatches (P71): other extensions subscribe with
	 * on(), the returned channel runs their handlers. The first definition of a name wins; a
	 * kernel event or a name another owner defined gives a warning and undefined. Declare its
	 * types by merging into ExtensionEventMap.
	 */
	defineEvent<K extends EventName>(event: K): EventChannel<K> | undefined;

	/**
	 * Inject a custom message into the conversation (enters LLM context as a
	 * user-role message). Options mirror pi's sendMessage: `deliverAs` decides
	 * queueing while a prompt is streaming (default "steer"; "followUp" waits for
	 * the current run; "nextTurn" holds the message as context for the next user
	 * turn), `triggerTurn` starts an LLM turn when the agent is idle (requires a
	 * host that provides resumeTurn).
	 */
	sendMessage(message: CustomMessageInput, options?: SendMessageOptions): void;

	/**
	 * Send a user message. Always triggers a turn (as in pi): steers or queues a
	 * follow-up while streaming, and submits a fresh prompt via the host when
	 * idle (requires a host that provides submitPrompt). P78: handling the text like
	 * typed input (pi's expandPromptTemplates: run the command it names) is a host's —
	 * @yophon/tau-host-ext's runCommandText.
	 */
	sendUserMessage(content: UserContent, options?: SendUserMessageOptions): void;

	/** Persist extension state as a session entry that never enters LLM context. */
	appendEntry(customType: string, data: unknown): void;

	/**
	 * Set the session's display name (P92: Agent.setSessionName). Resolves once the name is written
	 * and session_info_changed handled. Write failures reject the promise and are reported
	 * to the registry as setSessionName diagnostics.
	 */
	setSessionName(name: string): Promise<void>;

	/** Set or clear (undefined) a label on an entry: a bookmark that never enters context (pi). */
	setLabel(entryId: string, label: string | undefined): void;

	/** The session's display name, if set (pi). */
	getSessionName(): string | undefined;

	/**
	 * Switch the session's model (pi). Runs model_select like a host switch; false
	 * when a handler cancels. Deviation: takes a model id — tau has no model registry (D21).
	 */
	setModel(model: string): Promise<boolean>;
	/** Current thinking level; undefined = the endpoint's default (pi getThinkingLevel; tau's "none" is pi's "off"). */
	getThinkingLevel(): ThinkingLevel | undefined;
	/** Set the thinking level for the session (pi). */
	setThinkingLevel(level: ThinkingLevel | undefined): void;

	/** Names of the active tools — the ones declared to the model (pi). */
	getActiveTools(): string[];
	/** Every registered tool, active or not, with exposure and namespace (pi). */
	getAllTools(): ToolInfo[];
	/**
	 * Set the active tools by name; unknown and `hidden` tools are ignored. Takes effect
	 * from the next request (pi). `codemode`/`deferred` tools stay callable whether active or not.
	 */
	setActiveTools(toolNames: string[]): void;

	/**
	 * Register a tool the model can call. Across extensions the first registration of
	 * a name wins (later ones become warnings); the same extension registering a name
	 * again replaces its tool. Fields other packages add to Tool by declaration merging
	 * ride along as they are. P95: during setup the
	 * tool is staged and published with the extension; after that (an MCP server connecting)
	 * it joins at once, from the next request. Unloading the extension takes its tools out.
	 */
	registerTool(tool: Tool): void;

	/**
	 * Replace this extension's whole tool catalog at once (P95, microkernel.md G7): names not in
	 * `tools` are removed, the rest registered as by registerTool; every schema is checked before
	 * anything changes. Applies from the next request.
	 */
	replaceTools(tools: readonly Tool[]): void;

	/**
	 * The registry's event bus, shared with the other extensions (pi `pi.events`). P95: during
	 * setup, subscriptions start and emits go out only once the extension is published (a failed
	 * setup never receives or sends); subscriptions end when the extension is unloaded.
	 */
	readonly events: EventBus;

	/**
	 * Provide a typed service to the extensions of this registry (P101). Only during this
	 * extension's setup; the value is visible from the moment the extension is published until it is
	 * unloaded or the registry disposed. A key another live extension provides (or that this one
	 * already provided) is refused: this throws, and the extension fails to load even if its setup
	 * catches the error (a required api.plugin child fails its parent with it).
	 */
	provide<T>(key: ServiceKey<T>, value: T): void;

	/**
	 * The service published for `key` in this registry (P101), or undefined: nobody provides it, its
	 * provider is not published yet (still setting up) or was unloaded. Read it when needed rather
	 * than keeping it; an api gone stale throws as its other members do.
	 */
	service<T>(key: ServiceKey<T>): T | undefined;

	/**
	 * Set up a child extension inside this one (P95, Cordis-style scope). Only during this
	 * extension's setup; the child's registrations are published together with the parent's, in
	 * call order, and it is disposed before the parent. A required child's failure fails the
	 * parent even if the parent catches it (G1); an `optional` one is rolled back and reported,
	 * and the promise returned for it resolves.
	 * The parent's load waits for children it did not await. A child running an ancestor's setup
	 * function is refused. Does not go through the registry's add() (G5: no top-level write). The
	 * child gets an api like its parent's (the same host members); `A` only types it.
	 */
	plugin<A extends KernelExtensionAPI = KernelExtensionAPI>(
		child: ((api: A) => void | Promise<void>) | { name: string; factory: (api: A) => void | Promise<void> },
		options?: ExtensionPluginOptions,
	): Promise<void>;

	/**
	 * Release `cleanup` when this extension goes: unloaded, its registry disposed or invalidated, or
	 * its setup failed. Allowed after setup too (a connection that opens later). Cleanups run latest
	 * first, children's before the parent's, each at most once; a failure is reported (event
	 * `extension_dispose`) with `label` and not retried. Called after the extension went, it runs
	 * `cleanup` at once and throws stale_extension (G2). Returns a function that forgets it.
	 */
	onDispose(cleanup: () => void | Promise<void>, label?: string): () => void;
}

/** Options of api.plugin (P95). */
export interface ExtensionPluginOptions {
	/** The parent loads without this child when it fails (reported in the load errors). Default false. */
	optional?: boolean;
}

/**
 * What an extension's setup receives: the kernel part plus the members the host adds (P71).
 * A host without extension points adds nothing (`H` = {}); the CLI adds @yophon/tau-host-ext's
 * UiHostApi (shortcuts, renderers, widgets, header and footer items, diagnostics, flags).
 */
/** The host part of the api when a host adds nothing (P71). */
export type NoHostApi = Record<never, never>;

export type ExtensionAPI<H extends object = NoHostApi> = KernelExtensionAPI & H;

/**
 * An extension is a plain setup function — a static value, not a module to be
 * discovered. Hosts that can load code dynamically (Node) may build these from
 * files; hosts that cannot (mini-programs, React Native) import them
 * statically and pass them in. The kernel never loads code.
 */
export type Extension<H extends object = NoHostApi> = (api: ExtensionAPI<H>) => void | Promise<void>;

/**
 * A factory with a name (pi InlineExtension's `name`; still a static value, D8).
 * The name attributes load errors and conflicts; host-node uses the file path.
 */
export interface InlineExtension<H extends object = NoHostApi> {
	name: string;
	factory: Extension<H>;
	/** Required top-level providers, already loaded before setup. Unload consumers first. */
	requires?: readonly string[];
}

/** One extension that failed to load; its registrations were rolled back (pi LoadExtensionsResult.errors). */
export interface ExtensionLoadError {
	extension: string;
	error: Error;
}

/**
 * What a host hands an extension's setup besides its api (P71): a place to stage the host's
 * registrations with the extension, and warnings for conflicts the host resolved.
 */
export interface HostStaging {
	/**
	 * Stage one registration (P95): `apply` runs when the extension is published (at once if it
	 * already is) and returns how to take it back when the extension is unloaded. A failed setup
	 * never applies it. `apply` must not run extension code (it runs inside the publish step).
	 */
	publish(apply: () => (() => void) | undefined): void;
	/**
	 * A registration the host already made visible (before P95): `undo` runs if this extension's
	 * setup fails or it is unloaded. Prefer publish(): this one is visible during the setup.
	 */
	onRollback(undo: () => void): void;
	/** Report a conflict the host resolved (first registration kept); joins the registry's warnings. */
	warn(message: string): void;
}

/**
 * A host's extension points (P71, D71), given to ExtensionRegistry.load. The kernel keeps only
 * what running an agent needs; a host with a user interface (the CLI, through
 * @yophon/tau-host-ext) adds its own registrations and events here.
 */
export interface HostExtensionPoints<H extends object> {
	/**
	 * Called once per extension setup; the members returned are added to that extension's api
	 * (a member named like a kernel member fails the extension's load). Registrations go through
	 * `staging` so a failing setup is rolled back.
	 */
	api(extension: string, staging: HostStaging): H;
	/** The host's own events, defined before any extension loads; the host dispatches them (registry.channel). */
	events?: readonly EventName[];
	/** Called once with the registry these points serve (to dispatch the host's events later). */
	attach?(registry: ExtensionRegistryHandle): void;
}

/** The registry as its host's extension points see it (P71; P78: + hostAction, reportError). */
export interface ExtensionRegistryHandle {
	channel<K extends EventName>(event: K): EventChannel<K> | undefined;
	/** The attached agent's or host's action, if any (the registry's public hostAction). */
	hostAction<K extends keyof ExtensionHostActions>(name: K): ExtensionHostActions[K];
	/** Report a failure the way the kernel reports extension errors (the registry's public reportError). */
	reportError(event: string, message: string): void;
}

/** Options for the sendMessage extension action (pi shape). */
export interface SendMessageOptions {
	/**
	 * Start an LLM turn when idle. Ignored while streaming. Requires host resumeTurn support; without it
	 * the message is still written and TauError("no_host") goes to the error sink (P121).
	 */
	triggerTurn?: boolean;
	/** Delivery while streaming: steer (default), followUp, or hold for the next user turn. */
	deliverAs?: "steer" | "followUp" | "nextTurn";
}

/**
 * ctx.writer (P107): the session actions of the agent whose ctx it came from. Throws
 * TauError("stale_extension") once that agent is no longer the registry's current one, except
 * trySendMessage (P121), which says so in its result.
 */
export type SessionWriter = Required<
	Pick<
		ExtensionHostActions,
		| "sendMessage"
		| "trySendMessage"
		| "sendUserMessage"
		| "appendEntry"
		| "setSessionName"
		| "setLabel"
		| "setModel"
		| "setThinkingLevel"
		| "getAllTools"
		| "getActiveTools"
		| "setActiveTools"
	>
>;

/** Actions an attached Agent/host provides to back the extension action methods. */
export interface ExtensionHostActions {
	sendMessage?(message: CustomMessageInput, options?: SendMessageOptions): void;
	/**
	 * P121: sendMessage that never throws stale_extension and says what happened (Delivery). A
	 * queued message's write failure rejects its `recorded` and goes to the error sink, never to the
	 * host's next prompt() or flush().
	 */
	trySendMessage?(message: CustomMessageInput, options?: SendMessageOptions): Delivery;
	sendUserMessage?(content: UserContent, options?: SendUserMessageOptions): void;
	appendEntry?(customType: string, data: unknown): void;
	setSessionName?(name: string): Promise<void>;
	setLabel?(entryId: string, label: string | undefined): void;
	/** Abort the current agent operation (ctx.abort backing). */
	abort?(): void;
	/** Shut the host down gracefully (ctx.shutdown backing). */
	shutdown?(): void;
	getSessionName?(): string | undefined;
	setModel?(model: string): Promise<boolean>;
	getThinkingLevel?(): ThinkingLevel | undefined;
	setThinkingLevel?(level: ThinkingLevel | undefined): void;
	getActiveTools?(): string[];
	getAllTools?(): ToolInfo[];
	setActiveTools?(toolNames: string[]): void;
	/** Host-run submission of a fresh prompt (backs sendUserMessage while idle). */
	submitPrompt?(content: UserContent): void;
	/** Host-run continuation without new user input (backs sendMessage triggerTurn while idle). */
	resumeTurn?(): void;
	/** The extension context handlers get (P78; the Agent attaches it): host points that run extension code use it. */
	extensionContext?(): ExtensionContext;
}

/**
 * Holds everything a set of extensions registered, and runs their handlers
 * with pi's chaining semantics: registration order, transforms chain, blocks
 * short-circuit.
 */
