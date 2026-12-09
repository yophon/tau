// The extension API, the context handlers get, and what extensions register (P62: split out of
// extensions.ts; pi coding-agent core/extensions/types.ts). The events are in extension-events.ts.
import type { AgentEvent } from "./agent.ts";
import type { FileSystem, Shell } from "./capabilities.ts";
import type { ContextUsage } from "./context-usage.ts";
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
import type { AgentMessage, ImageContent, Usage, UserContent } from "./messages.ts";
import type { ExecuteToolOptions, ToolCallOutcome } from "./nested-calls.ts";
import type { Platform, TauAbortSignal } from "./platform.ts";
import type { RiskLevel, ToolPolicy } from "./policy.ts";
import type { SessionProjection } from "./projection.ts";
import type { SessionEntry } from "./session.ts";
import type { Tool, ToolInfo } from "./tools.ts";
import type { UiForm, UiFormResult } from "./ui-form.ts";

/**
 * Optional UI capability a host may provide to extensions. Terminal hosts back
 * it with readline/TUI, web hosts with dialogs; headless hosts omit it and
 * extensions must degrade gracefully.
 */
/** pi ExtensionUIDialogOptions: dismiss a dialog from code, or after `timeout` ms (it then resolves undefined). */
export interface UiDialogOptions {
	signal?: TauAbortSignal;
	timeout?: number;
}

export interface UiCapability {
	confirm(title: string, message?: string): Promise<boolean>;
	input(title: string, placeholder?: string): Promise<string | undefined>;
	/** `options` (pi, P45): hosts that cannot dismiss a dialog ignore it. */
	select(title: string, options: string[], dialog?: UiDialogOptions): Promise<string | undefined>;
	notify(message: string, level?: "info" | "warning" | "error"): void;
	/** Edit text in a full editor (pi ui.editor); undefined when cancelled. Hosts without one omit it. */
	editor?(title: string, prefill?: string): Promise<string | undefined>;
	/** Pick any number of options (tau, P35); undefined when cancelled. Hosts without one omit it. */
	selectMany?(title: string, options: string[]): Promise<string[] | undefined>;
	/**
	 * Fill in a form in one dialog (tau, P44; MCP elicitation); undefined when cancelled,
	 * also when `signal` aborts. Hosts without one omit it: askFormStepByStep asks field by field.
	 */
	form?(form: UiForm, options?: { signal?: TauAbortSignal }): Promise<UiFormResult | undefined>;
	// P71: input completion (addAutocompleteProvider) is a host extension point: @yophon/tau-host-ext HostUi.
}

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

export interface AgentSpawnOptions {
	systemPrompt?: string;
	/** Appended to the child's system prompt (the parent's unless systemPrompt replaces it), after a blank line. */
	appendSystemPrompt?: string;
	tools?: Tool[];
	/**
	 * Pick the child's tools by name from every tool the parent has registered (base,
	 * extension and MCP tools), in this order; unknown names are skipped. `tools` wins.
	 */
	toolNames?: string[];
	initialMessages?: AgentMessage[];
	maxTurnsPerPrompt?: number;
	/**
	 * P49 (a subagent's autoCompactWindow, Claude Code): the window the child compacts against.
	 * It applies when it is smaller than the parent's, or when the parent has none.
	 */
	contextWindow?: number;
	/** Another model for the child (P26b). */
	model?: string;
	thinkingLevel?: ThinkingLevel;
	/**
	 * The child's policy from the parent's (P66: was permissionMode); it may only make it
	 * stricter — a child can never be more permissive (P26b). Absent: the parent's
	 * policy's forChild(), else the parent's policy itself.
	 */
	policy?: (parent: ToolPolicy) => ToolPolicy;
	/** Names the child in approval requests (ApprovalRequest.subagent). */
	label?: string;
	/**
	 * The child outlives the parent's current run (a background subagent): its
	 * approval requests say so (ApprovalRequest.detached), so a host does not
	 * close them when the parent's turn ends.
	 */
	detached?: boolean;
	/** Every event the child emits, for progress display. */
	onEvent?: (event: AgentEvent) => void;
	/**
	 * Called once the child exists (P46, Claude Code's SendMessage): `steer` queues a message
	 * into its current run, `messages` is its conversation so far (also after an abort).
	 */
	onSpawn?: (handle: SubagentHandle) => void;
	/** P46: the child's file system, shell and paths (a subagent in its own worktree); the parent's otherwise. */
	capabilities?: Partial<Omit<ExtensionCapabilities, "platform">>;
	/** P46: tools that replace the picked ones of the same name (file and shell tools bound to a worktree). */
	toolOverrides?: Tool[];
}

/** What {@link AgentSpawnOptions.onSpawn} hands over. */
export interface SubagentHandle {
	steer(content: string): void;
	messages(): AgentMessage[];
}

export interface AgentRunResult {
	text: string;
	messages: AgentMessage[];
	/** Summed usage of the child's LLM calls; a tool can return it as its result's usage (pi 0.81.0). */
	usage: Usage;
}

/** Context passed to every extension handler. */
export interface ExtensionContext {
	ui?: UiCapability;
	messages: readonly AgentMessage[];
	capabilities?: ExtensionCapabilities;
	/** Current context-token estimate (present when an Agent backs this context). */
	getContextUsage?: () => ContextUsage;
	/** Request a compaction before the next LLM call (present when the agent has a compactor, P67). */
	compact?: (customInstructions?: string) => void;
	/** Run a child agent with a facade that does not expose the parent Agent internals. */
	runSubagent?: (prompt: string, options?: AgentSpawnOptions, signal?: TauAbortSignal) => Promise<AgentRunResult>;
	/**
	 * Abort the current agent operation — a run with its retry backoff, a
	 * compaction or a branch summary (pi AgentSession.abort). No-op when idle.
	 */
	abort?: () => void;
	/** True when no operation holds the agent (no run, compaction or navigation; pi isIdle). */
	isIdle?: () => boolean;
	/** Abort signal of the operation in flight; undefined when idle (pi ctx.signal). */
	readonly signal?: TauAbortSignal;
	/** True when steering or follow-up messages are queued (pi hasPendingMessages). */
	hasPendingMessages?: () => boolean;
	/** Ask the host to shut down gracefully (pi ctx.shutdown); no-op without a host that supports it (D10). */
	shutdown?: () => void;
	/**
	 * Whether project-local resources are trusted (pi). Only an explicit host
	 * decision counts (D20-3): read project settings, skills or prompts only when
	 * this returns true.
	 */
	isProjectTrusted?: () => boolean;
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
 * The context a tool's `execute` receives (pi ExtensionToolContext): the
 * extension context plus `executeTool()`, which runs another tool through the same
 * validation, hooks, policy and approval as a model-issued call (D20 — never a way
 * around them). Event and command handlers get the plain ExtensionContext, so a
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
	getSessionId(): string;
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

/** Host-invocable command (e.g. "/checkpoint" in a REPL). Dispatch is up to the host. */
/** A command's output: text to show, or a prompt to send (P44: with images, e.g. an MCP prompt's). */
export type RegisteredCommandResult = string | { action: "prompt"; text: string; images?: ImageContent[] } | undefined;

/** One argument completion (pi AutocompleteItem): `value` replaces the text after "/name ". */
export interface CommandCompletion {
	value: string;
	label: string;
	description?: string;
}

/** Options of sendUserMessage (pi). */
export interface SendUserMessageOptions {
	deliverAs?: "steer" | "followUp";
	/** Handle the text like typed input: run the extension command it names (pi 0.84.2; default false). */
	expandPromptTemplates?: boolean;
}

export interface RegisteredCommand {
	name: string;
	/**
	 * What the user types after "/": the name, or `name:N` when several extensions
	 * register the same name (pi: every one of them gets its occurrence suffix).
	 */
	invocationName?: string;
	description: string;
	/** P41: left out of command lists (menus, /help) but still run when typed (pi enableSkillCommands: false). */
	hidden?: boolean;
	/** Where the command comes from, for hooks (P44): "skill", "prompt" (a template), "mcp"; absent = an extension's own. */
	source?: string;
	handler: (args: string, ctx: ExtensionContext) => Promise<RegisteredCommandResult> | RegisteredCommandResult;
	/** Completions for the text typed after "/name " (pi); null or [] = none. */
	getArgumentCompletions?: (argumentPrefix: string) => CommandCompletion[] | null | Promise<CommandCompletion[] | null>;
}

/**
 * The kernel part of what an extension's setup receives (P71, D71): subscribing to events,
 * tools, commands, and the actions that write the conversation or change the agent's state.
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
	 * idle (requires a host that provides submitPrompt). With
	 * `expandPromptTemplates` (pi 0.84.2, default false) the text is handled like
	 * typed input: `/name args` naming an extension command runs it — skills and
	 * prompt templates are extension commands — and the prompt it returns is sent.
	 */
	sendUserMessage(content: UserContent, options?: SendUserMessageOptions): void;

	/** Persist extension state as a session entry that never enters LLM context. */
	appendEntry(customType: string, data: unknown): void;

	/** Set the session's display name. */
	setSessionName(name: string): void;

	/** Set or clear (undefined) a label on an entry: a bookmark that never enters context (pi). */
	setLabel(entryId: string, label: string | undefined): void;

	/** Slash commands registered in this session (pi getCommands; `source` is the registering extension). */
	getCommands(): { name: string; description: string; source: string }[];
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
	 * again replaces its tool. `risk` self-declares the tool's risk for the tool
	 * policy (P15; the kernel only passes it on, P66). With @yophon/tau-permissions'
	 * default policy, low skips approval in supervised mode and high forces it in
	 * autonomous mode; undeclared tools default to medium, and built-in tool names
	 * (read/write/edit/bash) keep their built-in classification.
	 */
	registerTool(tool: Tool, options?: { risk?: RiskLevel }): void;

	/** The registry's event bus, shared with the other extensions (pi `pi.events`). */
	readonly events: EventBus;

	/** Register a custom command. */
	registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "invocationName">): void;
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
}

/** One extension that failed to load; its registrations were rolled back (pi LoadExtensionsResult.errors). */
export interface ExtensionLoadError {
	extension: string;
	error: Error;
}

/**
 * What a host hands an extension's setup besides its api (P71): a place to register what the
 * host undoes when the setup throws, and warnings for conflicts the host resolved.
 */
export interface HostStaging {
	/** Undo one registration if this extension's setup throws (after the kernel's own rollback). */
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
	/**
	 * Wrap the ctx.ui extensions get (not the one approvals use). `ctx` builds the current
	 * extension context lazily.
	 */
	decorateUi?(ui: UiCapability, ctx: () => ExtensionContext): UiCapability;
}

/** The registry as its host's extension points see it. */
export interface ExtensionRegistryHandle {
	channel<K extends EventName>(event: K): EventChannel<K> | undefined;
}

/** Options for the sendMessage extension action (pi shape). */
export interface SendMessageOptions {
	/** Start an LLM turn when idle. Ignored while streaming. Requires host resumeTurn support. */
	triggerTurn?: boolean;
	/** Delivery while streaming: steer (default), followUp, or hold for the next user turn. */
	deliverAs?: "steer" | "followUp" | "nextTurn";
}

/** Actions an attached Agent/host provides to back the extension action methods. */
export interface ExtensionHostActions {
	sendMessage?(message: CustomMessageInput, options?: SendMessageOptions): void;
	sendUserMessage?(content: UserContent, options?: SendUserMessageOptions): void;
	appendEntry?(customType: string, data: unknown): void;
	setSessionName?(name: string): void;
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
}

/**
 * Holds everything a set of extensions registered, and runs their handlers
 * with pi's chaining semantics: registration order, transforms chain, blocks
 * short-circuit.
 */
