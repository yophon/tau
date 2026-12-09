import { TauError, toError } from "./errors.ts";
import type {
	ActivityOutcome,
	AfterProviderResponseEvent,
	AutoRetryEndEvent,
	AutoRetryStartEvent,
	BeforeProviderHeadersEvent,
	BoundaryDraft,
	BoundaryResult,
	BoundaryState,
	CommandPromptEvent,
	CustomMessageInput,
	EventBus,
	EventChannel,
	EventName,
	EventOf,
	ExtensionErrorSink,
	ExtensionHandler,
	InputSource,
	ModelSelectEvent,
	ModelSelectEventResult,
	ProviderStreamEvent,
	ResultOf,
	SessionBeforeCompactEvent,
	SessionBeforeCompactResult,
	SessionBeforeForkEvent,
	SessionBeforeForkResult,
	SessionBeforeSwitchEvent,
	SessionBeforeTreeEvent,
	SessionBeforeTreeResult,
	SessionCompactEvent,
	SessionCompactFailedEvent,
	SessionShutdownEvent,
	SessionStartEvent,
	SessionTreeEvent,
	SubagentStartEvent,
	SubagentStopEvent,
	ThinkingLevel,
	ThinkingLevelSelectEvent,
	ThinkingLevelSelectEventResult,
	ToolCallEvent,
	ToolExecutionEndEvent,
	ToolExecutionStartEvent,
	ToolExecutionUpdateEvent,
	ToolResultEvent,
	TurnEndEvent,
	TurnStartEvent,
} from "./extension-events.ts";
import type {
	Extension,
	ExtensionAPI,
	ExtensionContext,
	ExtensionHostActions,
	ExtensionLoadError,
	HostExtensionPoints,
	InlineExtension,
	KernelExtensionAPI,
	NoHostApi,
	RegisteredCommand,
	UiCapability,
} from "./extension-types.ts";
import type { AgentMessage, AssistantMessage, ImageContent, UserContent } from "./messages.ts";
import { getCurrentSystemMessage } from "./projection.ts";
import { assertToolSchema, type Tool, type ToolInfo } from "./tools.ts";
import type { ChatStreamEvent } from "./transport.ts";

export * from "./extension-events.ts";
export * from "./extension-types.ts";

export type { ToolInfo };

/**
 * The extension API began as a mirror of pi's (pi-mono/packages/coding-agent/src/core/extensions/
 * types.ts): same event names, event shapes and result conventions. P71 (D71) split it by layer:
 * the kernel keeps what running an agent needs; a host adds its own registrations and events
 * through HostExtensionPoints (the CLI's user interface ones live in @yophon/tau-host-ext).
 */

/** The user content a command's prompt sends: its text, followed by its images. */
export function commandPromptContent(output: { text: string; images?: ImageContent[] }): UserContent {
	return output.images && output.images.length > 0
		? [{ type: "text", text: output.text }, ...output.images]
		: output.text;
}

/** Same list, element by element (pi sameMessages): detects in-place edits of a context list. */
function sameMessages(left: readonly AgentMessage[], right: readonly AgentMessage[]): boolean {
	return left.length === right.length && left.every((message, index) => message === right[index]);
}

const STALE_EXTENSION_MESSAGE =
	"This extension api/ctx is stale: its registry was replaced (reload, resume, fork, new session) or its setup failed. Do not keep using a captured api or ctx after that.";

/** The kernel's own events (P71): the registry dispatches these; any other name is a host's or a package's. */
const KERNEL_EVENTS = [
	"agent_start",
	"agent_end",
	"agent_before_settle",
	"agent_settled",
	"subagent_start",
	"subagent_stop",
	"command_prompt",
	"before_provider_headers",
	"before_provider_request",
	"after_provider_response",
	"provider_stream_event",
	"turn_start",
	"turn_end",
	"input",
	"context",
	"context_with_system",
	"before_agent_start",
	"message_start",
	"message_update",
	"message_end",
	"tool_call",
	"tool_execution_start",
	"tool_execution_update",
	"tool_execution_end",
	"tool_result",
	"model_select",
	"thinking_level_select",
	"session_start",
	"session_shutdown",
	"session_info_changed",
	"session_before_compact",
	"session_compact",
	"session_compact_failed",
	"session_before_fork",
	"session_before_tree",
	"session_tree",
	"session_before_switch",
	"auto_retry_start",
	"auto_retry_end",
] as const;
type KernelEventName = (typeof KERNEL_EVENTS)[number];
const KERNEL_EVENT_SET: ReadonlySet<string> = new Set(KERNEL_EVENTS);

/** Whether `name` is one of the kernel's own events (P71). */
export function isKernelEvent(name: string): boolean {
	return KERNEL_EVENT_SET.has(name);
}

/** The kernel events' handler lists; other names (hosts', packages') are added by name. */
type HandlerLists = { [K in KernelEventName]: ExtensionHandler<EventOf<K>, ResultOf<K>>[] } & Record<
	string,
	unknown[] | undefined
>;

export class ExtensionRegistry<H extends object = NoHostApi> {
	readonly tools = new Map<string, Tool>();
	readonly commands = new Map<string, RegisteredCommand>();
	/** Every extension that failed to load so far (rolled back; see add()). */
	readonly loadErrors: ExtensionLoadError[] = [];
	/** Registration conflicts so far (first registration kept). */
	readonly warnings: string[] = [];
	private readonly toolOwners = new Map<string, string>();
	private readonly commandOwners = new Map<string, string>();
	private readonly commandOccurrences = new Map<string, number>();
	/** P71: who owns each non-kernel event ("host", or the extension that defined it). */
	private readonly eventOwners = new Map<string, string>();
	/** P71: the host's extension points, when the host gave some to load(). */
	private host: HostExtensionPoints<H> | undefined;
	private extensionCount = 0;
	private invalidated = false;
	private hostActions: ExtensionHostActions | undefined;
	private errorSink: ExtensionErrorSink | undefined;
	private readonly channels = new Map<string, Array<(data: unknown) => void>>();
	/** pi EventBus over a plain map (the kernel has no Node event emitter). */
	readonly events: EventBus = {
		emit: (channel, data) => {
			for (const handler of [...(this.channels.get(channel) ?? [])]) {
				const report = (error: unknown) => this.errorSink?.({ event: `events:${channel}`, error: toError(error) });
				try {
					const result = handler(data) as unknown;
					if (result && typeof (result as Promise<unknown>).then === "function") {
						(result as Promise<unknown>).then(undefined, report);
					}
				} catch (error) {
					report(error);
				}
			}
		},
		on: (channel, handler) => {
			const registered = (data: unknown) => handler(data);
			const list = this.channels.get(channel) ?? [];
			list.push(registered);
			this.channels.set(channel, list);
			return () => {
				const index = list.indexOf(registered);
				if (index >= 0) list.splice(index, 1);
			};
		},
	};
	private readonly handlers = Object.fromEntries(KERNEL_EVENTS.map((event) => [event, []])) as unknown as HandlerLists;

	/**
	 * Load extensions into a new registry. `host` (P71) adds the host's extension points: its
	 * members join every extension's api, its events are defined before any extension loads.
	 * Extensions written for a host's points (Extension<H>) need that host's points: without
	 * them they do not type-check.
	 */
	static async load(
		extensions: (Extension | InlineExtension)[],
		options?: { host?: undefined },
	): Promise<ExtensionRegistry>;
	static async load<H extends object>(
		extensions: (Extension<H> | InlineExtension<H>)[],
		options: { host: HostExtensionPoints<H> },
	): Promise<ExtensionRegistry<H>>;
	static async load<H extends object = NoHostApi>(
		extensions: (Extension<H> | InlineExtension<H>)[],
		options: { host?: HostExtensionPoints<H> } = {},
	): Promise<ExtensionRegistry<H>> {
		const registry = new ExtensionRegistry<H>();
		if (options.host) registry.useHost(options.host);
		await registry.add(extensions);
		return registry;
	}

	private useHost(host: HostExtensionPoints<H>): void {
		this.host = host;
		for (const event of host.events ?? []) {
			if (isKernelEvent(event) || this.eventOwners.has(event)) {
				this.warnings.push(`Host event "${event}" conflicts with ${this.eventOwners.get(event) ?? "the kernel"}`);
				continue;
			}
			this.eventOwners.set(event, "host");
			this.list(event);
		}
		host.attach?.(this);
	}

	/**
	 * Run extensions' setup against this registry (e.g. project extensions after a
	 * trust decision), one at a time. Each extension's registrations are staged: a
	 * setup that throws is rolled back entirely — no half-registered tool without
	 * its guard, host registrations included (P71) — and reported in `errors`; the
	 * others still load (pi). Same-name tools keep the first registration and report
	 * a warning. Never throws; the results also accumulate in `loadErrors` / `warnings`.
	 */
	async add(
		extensions: (Extension<H> | InlineExtension<H>)[],
	): Promise<{ errors: ExtensionLoadError[]; warnings: string[] }> {
		const errors: ExtensionLoadError[] = [];
		const warnings: string[] = [];
		for (const entry of extensions) {
			this.extensionCount++;
			const name = typeof entry === "function" ? `extension #${this.extensionCount}` : entry.name;
			const factory = typeof entry === "function" ? entry : entry.factory;
			const snapshot = this.snapshot();
			const staged: string[] = [];
			const rollbacks: (() => void)[] = [];
			const live = { active: true };
			try {
				await factory(this.createApi(name, staged, live, rollbacks));
				warnings.push(...staged);
			} catch (cause) {
				this.restore(snapshot);
				// The host's registrations after the kernel's, latest first (P71).
				for (const undo of rollbacks.reverse()) {
					try {
						undo();
					} catch (error) {
						this.errorSink?.({ event: "extension_rollback", error: toError(error) });
					}
				}
				live.active = false;
				errors.push({ extension: name, error: toError(cause) });
			}
		}
		this.loadErrors.push(...errors);
		this.warnings.push(...warnings);
		return { errors, warnings };
	}

	/**
	 * Mark this registry stale (pi runtime invalidate): every api and ctx it handed
	 * out throws from now on. Hosts call it after a replacement registry took over.
	 */
	invalidate(): void {
		this.invalidated = true;
	}

	/** Throw when this registry was invalidated; the Agent checks it before acting on a ctx call. */
	assertActive(): void {
		if (this.invalidated) throw new TauError("stale_extension", STALE_EXTENSION_MESSAGE);
	}

	/** Register a command; duplicates get pi's occurrence suffixes (`name:1`, `name:2`, …). */
	private addCommand(name: string, options: Omit<RegisteredCommand, "name" | "invocationName">, owner: string): void {
		// The same extension registering a name again replaces its command (pi keeps commands
		// per extension); only another extension's command of that name gets a suffix (P44).
		for (const [invocationName, command] of this.commands) {
			if (command.name === name && this.commandOwners.get(invocationName) === owner) {
				this.commands.set(invocationName, { name, ...options, invocationName });
				return;
			}
		}
		const occurrences = (this.commandOccurrences.get(name) ?? 0) + 1;
		this.commandOccurrences.set(name, occurrences);
		if (occurrences === 2) {
			// The first registration was plain `name`; it becomes `name:1` now that there are two.
			const first = this.commands.get(name);
			if (first) {
				this.commands.delete(name);
				this.commands.set(`${name}:1`, { ...first, invocationName: `${name}:1` });
				this.commandOwners.set(`${name}:1`, this.commandOwners.get(name) ?? owner);
				this.commandOwners.delete(name);
			}
		}
		let invocationName = occurrences > 1 ? `${name}:${occurrences}` : name;
		for (let suffix = occurrences; this.commands.has(invocationName); suffix++)
			invocationName = `${name}:${suffix + 1}`;
		this.commands.set(invocationName, { name, ...options, invocationName });
		this.commandOwners.set(invocationName, owner);
	}

	/** The handler list of an event, created on first use (non-kernel names). */
	private list(event: string): unknown[] {
		let list = this.handlers[event];
		if (!list) {
			list = [];
			this.handlers[event] = list;
		}
		return list;
	}

	/** Copy of everything an extension's setup can change, for rollback. */
	private snapshot(): () => void {
		const maps: Map<string, unknown>[] = [
			this.tools,
			this.commands,
			this.toolOwners,
			this.commandOwners,
			this.eventOwners,
		];
		const mapCopies = maps.map((map) => new Map(map));
		const occurrences = new Map(this.commandOccurrences);
		const handlerCopies = new Map(
			Object.entries(this.handlers).map(([event, list]) => [event, [...((list ?? []) as unknown[])]] as const),
		);
		return () => {
			maps.forEach((map, index) => {
				map.clear();
				for (const [key, value] of mapCopies[index]) map.set(key, value);
			});
			this.commandOccurrences.clear();
			for (const [key, value] of occurrences) this.commandOccurrences.set(key, value);
			for (const event of Object.keys(this.handlers)) {
				const copy = handlerCopies.get(event);
				const target = this.handlers[event] as unknown[];
				target.length = 0;
				if (copy) target.push(...copy);
			}
		};
	}

	private restore(snapshot: () => void): void {
		snapshot();
	}

	/** The api one extension's setup receives; it goes stale with a failed setup or an invalidated registry. */
	private createApi(
		name: string,
		warnings: string[],
		live: { active: boolean },
		rollbacks: (() => void)[],
	): ExtensionAPI<H> {
		const on = (event: string, handler: (...args: unknown[]) => unknown): (() => void) => {
			// Each registration is its own entry, so unsubscribing removes exactly this one (pi).
			// P71: any name may be subscribed; one nobody defines shows up in undefinedEvents().
			const registered = (...args: unknown[]) => handler(...args);
			this.list(event).push(registered);
			return () => {
				const list = this.handlers[event];
				const index = list ? list.indexOf(registered) : -1;
				if (list && index >= 0) list.splice(index, 1);
			};
		};
		const api: KernelExtensionAPI = {
			on: on as KernelExtensionAPI["on"],
			defineEvent: <K extends EventName>(event: K): EventChannel<K> | undefined => {
				if (isKernelEvent(event) || this.eventOwners.has(event)) {
					warnings.push(`Event "${event}" conflicts with ${this.eventOwners.get(event) ?? "the kernel"}`);
					return undefined;
				}
				this.eventOwners.set(event, name);
				this.list(event);
				return this.channel(event);
			},
			events: this.events,
			registerTool: (tool, options) => {
				assertToolSchema(tool);
				// First registration wins across extensions; a later one is reported, not applied
				// (pi detectExtensionConflicts). The same extension registering the name again
				// replaces its tool (pi keeps tools per extension), e.g. to withdraw it as hidden.
				const owner = this.toolOwners.get(tool.name);
				if (owner !== undefined && owner !== name) {
					warnings.push(`Tool "${tool.name}" conflicts with ${owner}`);
					return;
				}
				this.toolOwners.set(tool.name, name);
				this.tools.set(tool.name, options?.risk !== undefined ? { ...tool, risk: options.risk } : tool);
			},
			registerCommand: (commandName, options) => {
				if (typeof commandName !== "string" || commandName === "") {
					throw new TauError(
						"invalid_extension",
						`Command registered by extension "${name}" must have a non-empty string name. Use api.registerCommand("name", { description, handler }).`,
					);
				}
				if (typeof options?.handler !== "function") {
					throw new TauError(
						"invalid_extension",
						`Command "/${commandName}" registered by extension "${name}" must define handler().`,
					);
				}
				this.addCommand(commandName, options, name);
			},
			sendMessage: (message, options) => this.requireHostActions("sendMessage")(message, options),
			sendUserMessage: (content, options) => this.requireHostActions("sendUserMessage")(content, options),
			appendEntry: (customType, data) => this.requireHostActions("appendEntry")(customType, data),
			setSessionName: (sessionName) => this.requireHostActions("setSessionName")(sessionName),
			getSessionName: () => this.requireHostActions("getSessionName")(),
			getCommands: () =>
				[...this.commands.values()].map((command) => ({
					name: command.invocationName ?? command.name,
					description: command.description,
					source: this.commandOwners.get(command.invocationName ?? command.name) ?? "extension",
				})),
			setLabel: (entryId, label) => this.requireHostActions("setLabel")(entryId, label),
			setModel: (model) => this.requireHostActions("setModel")(model),
			getThinkingLevel: () => this.requireHostActions("getThinkingLevel")(),
			setThinkingLevel: (level) => this.requireHostActions("setThinkingLevel")(level),
			getActiveTools: () => this.requireHostActions("getActiveTools")(),
			getAllTools: () => this.requireHostActions("getAllTools")(),
			setActiveTools: (toolNames) => this.requireHostActions("setActiveTools")(toolNames),
		};
		const members = api as unknown as Record<string, unknown>;
		// P71: the host's members join this extension's api; a clash with a kernel member is the host's bug.
		if (this.host) {
			const hostMembers = this.host.api(name, {
				onRollback: (undo) => rollbacks.push(undo),
				warn: (message) => warnings.push(message),
			}) as Record<string, unknown>;
			for (const [key, value] of Object.entries(hostMembers)) {
				if (key in members) {
					throw new TauError("invalid_extension", `Host extension point "${key}" clashes with a kernel api member`);
				}
				members[key] = value;
			}
		}
		const assertLive = (): void => {
			if (!live.active) throw new TauError("stale_extension", STALE_EXTENSION_MESSAGE);
			this.assertActive();
		};
		const guarded = {} as Record<string, unknown>;
		for (const [key, value] of Object.entries(members)) {
			guarded[key] =
				typeof value === "function"
					? (...args: unknown[]) => {
							assertLive();
							return (value as (...a: unknown[]) => unknown)(...args);
						}
					: value;
		}
		return guarded as unknown as ExtensionAPI<H>;
	}

	/**
	 * The channel of a non-kernel event that a host or an extension package defined (P71); the
	 * owner runs its handlers with it. Undefined for kernel events and for names nobody defined.
	 */
	channel<K extends EventName>(event: K): EventChannel<K> | undefined {
		if (isKernelEvent(event) || !this.eventOwners.has(event)) return undefined;
		type Handler = ExtensionHandler<EventOf<K>, ResultOf<K>>;
		return {
			handlers: () => [...(this.list(event) as Handler[])],
			guarded: (run) => this.guarded(event, run),
			notify: (payload, ctx) => this.dispatch(this.list(event) as ExtensionHandler<typeof payload>[], payload, ctx),
		};
	}

	/** Who owns a non-kernel event: "host", or the extension that defined it (P71). */
	eventOwner(event: string): string | undefined {
		return this.eventOwners.get(event);
	}

	/**
	 * Names with subscribers that are neither kernel events nor defined by anyone (P71): an
	 * extension written for another host, or a misspelt name. Hosts can surface them.
	 */
	undefinedEvents(): string[] {
		return Object.keys(this.handlers).filter(
			(event) => !isKernelEvent(event) && !this.eventOwners.has(event) && (this.handlers[event]?.length ?? 0) > 0,
		);
	}

	/** The ctx.ui extensions get (P71): the host's wrapping when it has one, else `ui` itself. */
	decorateUi(ui: UiCapability | undefined, ctx: () => ExtensionContext): UiCapability | undefined {
		return ui && this.host?.decorateUi ? this.host.decorateUi(ui, ctx) : ui;
	}

	/**
	 * Back the extension action methods. Merges: the Agent attaches the core
	 * actions on construction, and the host may attach more (submitPrompt,
	 * resumeTurn, abort) before or after — later attachments override same-name
	 * actions without clobbering the rest.
	 */
	attachHostActions(actions: ExtensionHostActions): void {
		this.hostActions = { ...this.hostActions, ...actions };
	}

	/** Look up a host action if any host attached it (Agent-internal helper). */
	hostAction<K extends keyof ExtensionHostActions>(name: K): ExtensionHostActions[K] {
		return this.hostActions?.[name];
	}

	private requireHostActions<K extends keyof ExtensionHostActions>(action: K): NonNullable<ExtensionHostActions[K]> {
		const found = this.hostActions?.[action];
		if (!found) {
			throw new TauError("no_host", `${String(action)}() requires a host that provides this action`);
		}
		return found;
	}

	/** Host-side: isolate notification handlers — their errors go to `sink` instead of the caller (HF-12). */
	setErrorSink(sink: ExtensionErrorSink | undefined): void {
		this.errorSink = sink;
	}

	/** Run notification handlers in order; with an error sink, one failing handler does not stop the rest. */
	private async dispatch<E extends { type: string }>(
		handlers: readonly ExtensionHandler<E>[],
		event: E,
		ctx: ExtensionContext,
	): Promise<void> {
		for (const handler of [...handlers]) {
			if (!this.errorSink) {
				await handler(event, ctx);
				continue;
			}
			try {
				await handler(event, ctx);
			} catch (error) {
				this.errorSink({ event: event.type, error: toError(error) });
			}
		}
	}

	async notifySessionCompactFailed(
		event: Omit<SessionCompactFailedEvent, "type">,
		ctx: ExtensionContext,
	): Promise<void> {
		await this.dispatch(this.handlers.session_compact_failed, { type: "session_compact_failed", ...event }, ctx);
	}

	/** Run input handlers. Transforms chain; "handled" short-circuits. */
	async runInput(
		text: string,
		ctx: ExtensionContext,
		options: { source?: InputSource; streamingBehavior?: "steer" | "followUp"; images?: ImageContent[] } = {},
	): Promise<{ handled: boolean; text: string; images?: ImageContent[] }> {
		let current = text;
		let images = options.images;
		for (const handler of [...this.handlers.input]) {
			const result = await handler(
				{
					type: "input",
					text: current,
					...(images ? { images } : {}),
					source: options.source ?? "interactive",
					...(options.streamingBehavior ? { streamingBehavior: options.streamingBehavior } : {}),
				},
				ctx,
			);
			if (!result || result.action === "continue") continue;
			if (result.action === "handled") return { handled: true, text: current, ...(images ? { images } : {}) };
			current = result.text;
			if (result.images !== undefined) images = result.images;
		}
		return { handled: false, text: current, ...(images ? { images } : {}) };
	}

	/** Run tool_call handlers. Handlers may mutate event.input; a block short-circuits; "ask" beats "allow". */
	async runToolCall(
		event: ToolCallEvent,
		ctx: ExtensionContext,
	): Promise<{ blocked: boolean; reason?: string; terminate?: boolean; permission?: "allow" | "ask" }> {
		let permission: "allow" | "ask" | undefined;
		for (const handler of [...this.handlers.tool_call]) {
			const result = await handler(event, ctx);
			if (result?.block) return { blocked: true, reason: result.reason, terminate: result.terminate === true };
			if (result?.permission === "ask" || (result?.permission === "allow" && permission === undefined)) {
				permission = result.permission;
			}
		}
		return { blocked: false, ...(permission ? { permission } : {}) };
	}

	/** Run tool_result handlers. Partial overrides chain onto the event. */
	async runToolResult(
		event: ToolResultEvent,
		ctx: ExtensionContext,
	): Promise<Pick<ToolResultEvent, "content" | "details" | "isError" | "usage" | "structuredContent">> {
		for (const handler of [...this.handlers.tool_result]) {
			const result = await handler(event, ctx);
			if (!result) continue;
			if (result.content !== undefined) {
				event.content = result.content;
				// New content without new structured content: the old one may no longer match (pi).
				if (result.structuredContent === undefined) delete event.structuredContent;
			}
			if (result.structuredContent !== undefined) event.structuredContent = result.structuredContent;
			if (result.details !== undefined) event.details = result.details;
			if (result.isError !== undefined) event.isError = result.isError;
			if (result.usage !== undefined) event.usage = result.usage;
		}
		return {
			content: event.content,
			details: event.details,
			isError: event.isError,
			usage: event.usage,
			...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
		};
	}

	/** Run model_select before handlers. Rewrites chain; cancel short-circuits. */
	async runModelSelectBefore(
		event: { currentModel: string; requestedModel: string },
		ctx: ExtensionContext,
	): Promise<NonNullable<ModelSelectEventResult> & { model: string }> {
		const current: ModelSelectEvent = {
			type: "model_select",
			phase: "before",
			currentModel: event.currentModel,
			requestedModel: event.requestedModel,
			selectedModel: event.requestedModel,
		};
		for (const handler of [...this.handlers.model_select]) {
			const result = await handler(current, ctx);
			if (!result) continue;
			if (result.cancel) return { cancel: true, reason: result.reason, model: current.selectedModel };
			if (result.model !== undefined) current.selectedModel = result.model;
		}
		return { model: current.selectedModel };
	}

	async notifyModelSelected(
		event: { previousModel: string; requestedModel: string; selectedModel: string },
		ctx: ExtensionContext,
	): Promise<void> {
		for (const handler of [...this.handlers.model_select]) {
			await handler(
				{
					type: "model_select",
					phase: "after",
					currentModel: event.previousModel,
					requestedModel: event.requestedModel,
					selectedModel: event.selectedModel,
				},
				ctx,
			);
		}
	}

	/** Run thinking_level_select before handlers. Rewrites chain; cancel short-circuits. */
	async runThinkingLevelSelectBefore(
		event: { currentLevel?: ThinkingLevel; requestedLevel?: ThinkingLevel },
		ctx: ExtensionContext,
	): Promise<NonNullable<ThinkingLevelSelectEventResult> & { level?: ThinkingLevel }> {
		const current: ThinkingLevelSelectEvent = {
			type: "thinking_level_select",
			phase: "before",
			currentLevel: event.currentLevel,
			requestedLevel: event.requestedLevel,
			selectedLevel: event.requestedLevel,
		};
		for (const handler of [...this.handlers.thinking_level_select]) {
			const result = await handler(current, ctx);
			if (!result) continue;
			if (result.cancel) return { cancel: true, reason: result.reason, level: current.selectedLevel };
			if (result.level !== undefined) current.selectedLevel = result.level;
		}
		return { level: current.selectedLevel };
	}

	async notifyThinkingLevelSelected(
		event: { previousLevel?: ThinkingLevel; requestedLevel?: ThinkingLevel; selectedLevel?: ThinkingLevel },
		ctx: ExtensionContext,
	): Promise<void> {
		for (const handler of [...this.handlers.thinking_level_select]) {
			await handler(
				{
					type: "thinking_level_select",
					phase: "after",
					currentLevel: event.previousLevel,
					requestedLevel: event.requestedLevel,
					selectedLevel: event.selectedLevel,
				},
				ctx,
			);
		}
	}

	/**
	 * Request-time transforms in two phases (pi ExtensionRunner.emitContext).
	 * `context` handlers see the conversation only and the prompt/tool state is
	 * restored after each (a changed list is re-headed with the replayed system
	 * message); `context_with_system` handlers then see the full transcript and
	 * their output is used as returned. Works on a JSON copy, so in-place edits
	 * never reach the session log's projection.
	 */
	async runContext(messages: readonly AgentMessage[], ctx: ExtensionContext): Promise<AgentMessage[]> {
		let current = JSON.parse(JSON.stringify(messages)) as AgentMessage[];
		for (const handler of [...this.handlers.context]) {
			const visible = current.filter((message) => message.role !== "system");
			const snapshot = visible.slice();
			const result = await handler({ type: "context", messages: visible }, ctx);
			const returned = result?.messages ?? (sameMessages(visible, snapshot) ? undefined : visible);
			if (!returned || sameMessages(returned, snapshot)) continue;
			const head = getCurrentSystemMessage(current);
			current = head ? [head, ...returned] : returned;
		}
		for (const handler of [...this.handlers.context_with_system]) {
			const hadLeadingSystemMessage = current[0]?.role === "system";
			const result = await handler({ type: "context_with_system", messages: current }, ctx);
			current = result?.messages ?? current;
			if (hadLeadingSystemMessage && current[0]?.role !== "system") {
				// pi reports this but honors the handler's output.
				this.errorSink?.({
					event: "context_with_system",
					error: new Error(
						"Handler removed the leading system message; the request has no prompt or initial tool declarations",
					),
				});
			}
		}
		return current;
	}

	/** Run before_agent_start handlers. systemPrompt replacements chain; injected messages accumulate. */
	async runBeforeAgentStart(
		prompt: string,
		systemPrompt: string,
		ctx: ExtensionContext,
	): Promise<{ systemPrompt: string; messages: CustomMessageInput[] }> {
		let current = systemPrompt;
		const messages: CustomMessageInput[] = [];
		for (const handler of [...this.handlers.before_agent_start]) {
			const result = await handler({ type: "before_agent_start", prompt, systemPrompt: current }, ctx);
			if (result?.systemPrompt !== undefined) current = result.systemPrompt;
			if (result?.message) messages.push(result.message);
		}
		return { systemPrompt: current, messages };
	}

	async notifyMessageStart(message: AgentMessage, ctx: ExtensionContext): Promise<void> {
		await this.dispatch(this.handlers.message_start, { type: "message_start", message }, ctx);
	}

	async notifyMessageUpdate(message: AssistantMessage, event: ChatStreamEvent, ctx: ExtensionContext): Promise<void> {
		await this.dispatch(this.handlers.message_update, { type: "message_update", message, event }, ctx);
	}

	/** Run message_end handlers. Replacements chain; a replacement changing the role is ignored. */
	async runMessageEnd(message: AgentMessage, ctx: ExtensionContext): Promise<AgentMessage> {
		let current = message;
		for (const handler of [...this.handlers.message_end]) {
			const result = await handler({ type: "message_end", message: current }, ctx);
			if (result?.message && result.message.role === current.role) current = result.message;
		}
		return current;
	}

	async notifyToolExecutionStart(event: Omit<ToolExecutionStartEvent, "type">, ctx: ExtensionContext): Promise<void> {
		await this.dispatch(this.handlers.tool_execution_start, { type: "tool_execution_start", ...event }, ctx);
	}

	async notifyToolExecutionUpdate(event: Omit<ToolExecutionUpdateEvent, "type">, ctx: ExtensionContext): Promise<void> {
		await this.dispatch(this.handlers.tool_execution_update, { type: "tool_execution_update", ...event }, ctx);
	}

	async notifyToolExecutionEnd(event: Omit<ToolExecutionEndEvent, "type">, ctx: ExtensionContext): Promise<void> {
		await this.dispatch(this.handlers.tool_execution_end, { type: "tool_execution_end", ...event }, ctx);
	}

	async notifySessionStart(reason: SessionStartEvent["reason"], ctx: ExtensionContext): Promise<void> {
		await this.dispatch(this.handlers.session_start, { type: "session_start", reason }, ctx);
	}

	async notifySessionShutdown(reason: SessionShutdownEvent["reason"], ctx: ExtensionContext): Promise<void> {
		await this.dispatch(this.handlers.session_shutdown, { type: "session_shutdown", reason }, ctx);
	}

	async notifySessionInfoChanged(name: string | undefined, ctx: ExtensionContext): Promise<void> {
		await this.dispatch(this.handlers.session_info_changed, { type: "session_info_changed", name }, ctx);
	}

	/** Run session_before_compact handlers: cancel or takeover short-circuits. */
	async runSessionBeforeCompact(
		event: Omit<SessionBeforeCompactEvent, "type">,
		ctx: ExtensionContext,
	): Promise<NonNullable<SessionBeforeCompactResult>> {
		for (const handler of [...this.handlers.session_before_compact]) {
			const result = await handler({ type: "session_before_compact", ...event }, ctx);
			if (result?.cancel || result?.result) return result;
		}
		return {};
	}

	async notifySessionCompact(event: Omit<SessionCompactEvent, "type">, ctx: ExtensionContext): Promise<void> {
		await this.dispatch(this.handlers.session_compact, { type: "session_compact", ...event }, ctx);
	}

	/** Run session_before_fork handlers: a cancel short-circuits. */
	async runSessionBeforeFork(
		event: Omit<SessionBeforeForkEvent, "type">,
		ctx: ExtensionContext,
	): Promise<NonNullable<SessionBeforeForkResult>> {
		for (const handler of [...this.handlers.session_before_fork]) {
			const result = await handler({ type: "session_before_fork", ...event }, ctx);
			if (result?.cancel) return result;
		}
		return {};
	}

	/** Run session_before_tree handlers: cancel short-circuits; summary/customInstructions merge (later wins). */
	async runSessionBeforeTree(
		event: Omit<SessionBeforeTreeEvent, "type">,
		ctx: ExtensionContext,
	): Promise<NonNullable<SessionBeforeTreeResult>> {
		const merged: NonNullable<SessionBeforeTreeResult> = {};
		for (const handler of [...this.handlers.session_before_tree]) {
			const result = await handler({ type: "session_before_tree", ...event }, ctx);
			if (!result) continue;
			if (result.cancel) return { cancel: true };
			if (result.summary) merged.summary = result.summary;
			if (result.customInstructions !== undefined) merged.customInstructions = result.customInstructions;
			if (result.replaceInstructions !== undefined) merged.replaceInstructions = result.replaceInstructions;
			if (result.label !== undefined) merged.label = result.label;
		}
		return merged;
	}

	async notifySessionTree(event: Omit<SessionTreeEvent, "type">, ctx: ExtensionContext): Promise<void> {
		await this.dispatch(this.handlers.session_tree, { type: "session_tree", ...event }, ctx);
	}

	/** Run session_before_switch handlers; the first cancel wins (pi semantics). */
	async runSessionBeforeSwitch(
		event: Omit<SessionBeforeSwitchEvent, "type">,
		ctx: ExtensionContext,
	): Promise<{ cancelled: boolean }> {
		for (const handler of [...this.handlers.session_before_switch]) {
			const result = await handler({ type: "session_before_switch", ...event }, ctx);
			if (result?.cancel) return { cancelled: true };
		}
		return { cancelled: false };
	}

	async notifyAutoRetryStart(event: Omit<AutoRetryStartEvent, "type">, ctx: ExtensionContext): Promise<void> {
		await this.dispatch(this.handlers.auto_retry_start, { type: "auto_retry_start", ...event }, ctx);
	}

	async notifyAutoRetryEnd(event: Omit<AutoRetryEndEvent, "type">, ctx: ExtensionContext): Promise<void> {
		await this.dispatch(this.handlers.auto_retry_end, { type: "auto_retry_end", ...event }, ctx);
	}

	async notifyAgentStart(ctx: ExtensionContext): Promise<void> {
		await this.dispatch(this.handlers.agent_start, { type: "agent_start" }, ctx);
	}

	async notifyAgentEnd(messages: readonly AgentMessage[], ctx: ExtensionContext): Promise<void> {
		await this.dispatch(this.handlers.agent_end, { type: "agent_end", messages }, ctx);
	}

	async notifyTurnStart(turnIndex: number, ctx: ExtensionContext): Promise<void> {
		const event: TurnStartEvent = { type: "turn_start", turnIndex, timestamp: Date.now() };
		await this.dispatch(this.handlers.turn_start, event, ctx);
	}

	/** Report a diagnostic to the host's error sink (dropped without one). */
	reportError(event: string, message: string): void {
		this.errorSink?.({ event, error: new Error(message) });
	}

	/**
	 * Run an actionable boundary (pi emitBoundary): each handler sees the drafts
	 * so far; a result's `entries` replaces them, its `continue` overrides the
	 * request. Handler errors follow the notification rules (sink or throw).
	 */
	private async runBoundary<E extends BoundaryState & { type: string }>(
		handlers: readonly ExtensionHandler<E, BoundaryResult>[],
		event: E,
		ctx: ExtensionContext,
	): Promise<{ entries: BoundaryDraft[]; continue: boolean }> {
		let entries: BoundaryDraft[] = [];
		let shouldContinue = false;
		for (const handler of [...handlers]) {
			const current: E = { ...event, entries: [...entries], continue: shouldContinue };
			let result: BoundaryResult;
			if (this.errorSink) {
				try {
					result = (await handler(current, ctx)) ?? undefined;
				} catch (error) {
					this.errorSink({ event: event.type, error: toError(error) });
					continue;
				}
			} else {
				result = (await handler(current, ctx)) ?? undefined;
			}
			if (!result) continue;
			if (result.entries !== undefined) entries = [...result.entries];
			if (result.continue !== undefined) shouldContinue = result.continue;
		}
		return { entries, continue: shouldContinue };
	}

	async runTurnEnd(
		event: Omit<TurnEndEvent, "type" | "entries" | "continue">,
		ctx: ExtensionContext,
	): Promise<{ entries: BoundaryDraft[]; continue: boolean }> {
		return this.runBoundary(this.handlers.turn_end, { type: "turn_end", entries: [], continue: false, ...event }, ctx);
	}

	async runBeforeSettle(
		outcome: ActivityOutcome,
		ctx: ExtensionContext,
	): Promise<{ entries: BoundaryDraft[]; continue: boolean }> {
		return this.runBoundary(
			this.handlers.agent_before_settle,
			{ type: "agent_before_settle", entries: [], continue: false, outcome },
			ctx,
		);
	}

	/** Whether any before_provider_headers handler is registered (the agent checks transport support first). */
	hasProviderHeaderHandlers(): boolean {
		return this.handlers.before_provider_headers.length > 0;
	}

	/**
	 * Run before_provider_headers: handlers mutate one headers object in turn.
	 * Their errors propagate (they change what goes on the wire; never ignored).
	 */
	async runBeforeProviderHeaders(ctx: ExtensionContext): Promise<Record<string, string | null>> {
		const event: BeforeProviderHeadersEvent = { type: "before_provider_headers", headers: {} };
		for (const handler of [...this.handlers.before_provider_headers]) await handler(event, ctx);
		return event.headers;
	}

	/** Whether any provider event handler (request, response, stream) is registered (P40d). */
	hasProviderEventHandlers(): boolean {
		return (
			this.handlers.before_provider_request.length > 0 ||
			this.handlers.after_provider_response.length > 0 ||
			this.handlers.provider_stream_event.length > 0
		);
	}

	/** Which provider events have handlers (the agent wires only those into the request). */
	providerEventHandlers(): { request: boolean; response: boolean; stream: boolean } {
		return {
			request: this.handlers.before_provider_request.length > 0,
			response: this.handlers.after_provider_response.length > 0,
			stream: this.handlers.provider_stream_event.length > 0,
		};
	}

	/**
	 * Run before_provider_request (P40d, pi): each handler sees the payload so far; a result that
	 * is not undefined replaces it. Errors propagate: they change what goes on the wire.
	 */
	async runBeforeProviderRequest(payload: unknown, ctx: ExtensionContext): Promise<unknown> {
		let current = payload;
		for (const handler of [...this.handlers.before_provider_request]) {
			const result = await handler({ type: "before_provider_request", payload: current }, ctx);
			if (result !== undefined) current = result;
		}
		return current;
	}

	async notifyAfterProviderResponse(
		event: Omit<AfterProviderResponseEvent, "type">,
		ctx: ExtensionContext,
	): Promise<void> {
		await this.dispatch(this.handlers.after_provider_response, { type: "after_provider_response", ...event }, ctx);
	}

	/** provider_stream_event (P40d): read-only and in stream order; not awaited, errors go to the error sink. */
	notifyProviderStreamEvent(event: Omit<ProviderStreamEvent, "type">, ctx: ExtensionContext): void {
		const full: ProviderStreamEvent = { type: "provider_stream_event", ...event };
		for (const handler of [...this.handlers.provider_stream_event]) {
			const report = (error: unknown) => this.errorSink?.({ event: full.type, error: toError(error) });
			try {
				const result = handler(full, ctx) as unknown;
				if (result && typeof (result as Promise<unknown>).then === "function") {
					(result as Promise<unknown>).then(undefined, report);
				}
			} catch (error) {
				report(error);
			}
		}
	}

	async notifyAgentSettled(aborted: boolean, ctx: ExtensionContext): Promise<void> {
		await this.dispatch(this.handlers.agent_settled, { type: "agent_settled", aborted }, ctx);
	}

	/** subagent_start (P44): every handler's context, in order. */
	async runSubagentStart(event: Omit<SubagentStartEvent, "type">, ctx: ExtensionContext): Promise<string[]> {
		const contexts: string[] = [];
		for (const handler of [...this.handlers.subagent_start]) {
			const result = await this.guarded("subagent_start", () => handler({ type: "subagent_start", ...event }, ctx));
			if (typeof result?.context === "string" && result.context.trim() !== "") contexts.push(result.context.trim());
		}
		return contexts;
	}

	/** subagent_stop (P44): the first handler asking the child to go on wins. */
	async runSubagentStop(event: Omit<SubagentStopEvent, "type">, ctx: ExtensionContext): Promise<string | undefined> {
		for (const handler of [...this.handlers.subagent_stop]) {
			const result = await this.guarded("subagent_stop", () => handler({ type: "subagent_stop", ...event }, ctx));
			if (typeof result?.continue === "string" && result.continue.trim() !== "") return result.continue;
		}
		return undefined;
	}

	/** command_prompt (P44): a cancel from any handler drops the prompt. */
	async runCommandPrompt(
		event: Omit<CommandPromptEvent, "type">,
		ctx: ExtensionContext,
	): Promise<{ cancel: boolean; reason?: string }> {
		for (const handler of [...this.handlers.command_prompt]) {
			const result = await this.guarded("command_prompt", () => handler({ type: "command_prompt", ...event }, ctx));
			if (result?.cancel) return { cancel: true, ...(result.reason ? { reason: result.reason } : {}) };
		}
		return { cancel: false };
	}

	/** Run one handler; with an error sink its failure is reported and counts as no result. */
	private async guarded<R>(event: string, run: () => R | Promise<R>): Promise<R | undefined> {
		if (!this.errorSink) return await run();
		try {
			return await run();
		} catch (error) {
			this.errorSink({ event, error: toError(error) });
			return undefined;
		}
	}
}
