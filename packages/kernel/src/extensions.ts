import { TauError, toError } from "./errors.ts";
import type {
	ActivityOutcome,
	BeforeToolExecutionEvent,
	BoundaryDraft,
	BoundaryResult,
	BoundaryState,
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
	PrepareRequestEventResult,
	ResultOf,
	SessionShutdownEvent,
	SessionStartEvent,
	ToolCallEvent,
	ToolExecutionEndEvent,
	ToolExecutionStartEvent,
	ToolExecutionUpdateEvent,
	ToolResultEvent,
	TurnEndEvent,
	TurnStartEvent,
} from "./extension-events.ts";
import { createEventBus, SetupScope, staleExtensionError } from "./extension-scope.ts";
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
} from "./extension-types.ts";
import type { AgentMessage, AssistantMessage, ImageContent } from "./messages.ts";
import type { TauAbortSignal } from "./platform.ts";
import { getCurrentSystemMessage } from "./projection.ts";
import { assertToolSchema, type Tool, type ToolInfo } from "./tools.ts";
import type { RegistryTracer } from "./tracing.ts";
import type { ChatStreamEvent, ChatTransport } from "./transport.ts";

export * from "./extension-events.ts";
export * from "./extension-types.ts";
export * from "./tracing.ts";

export type { ToolInfo };

/**
 * The extension API began as a mirror of pi's (pi-mono/packages/coding-agent/src/core/extensions/
 * types.ts): same event names, event shapes and result conventions. P71 (D71) split it by layer:
 * the kernel keeps what running an agent needs; a host adds its own registrations and events
 * through HostExtensionPoints (the CLI's user interface ones live in @yophon/tau-host-ext).
 */

/** Same list, element by element (pi sameMessages): detects in-place edits of a context list. */
function sameMessages(left: readonly AgentMessage[], right: readonly AgentMessage[]): boolean {
	return left.length === right.length && left.every((message, index) => message === right[index]);
}

/** The kernel's own events (P71): the registry dispatches these; any other name is a host's or a package's. */
const KERNEL_EVENTS = [
	"agent_start",
	"agent_end",
	"agent_before_settle",
	"agent_settled",
	"turn_start",
	"turn_end",
	"input",
	"context",
	"context_with_system",
	"prepare_request",
	"before_agent_start",
	"message_start",
	"message_update",
	"message_end",
	"tool_call",
	"before_tool_execution",
	"tool_execution_start",
	"tool_execution_update",
	"tool_execution_end",
	"tool_result",
	"model_select",
	"session_start",
	"session_shutdown",
	"session_info_changed",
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
	/** Every extension that failed to load so far (rolled back; see add()). */
	readonly loadErrors: ExtensionLoadError[] = [];
	/** Registration conflicts so far (first registration kept). */
	readonly warnings: string[] = [];
	private readonly toolOwners = new Map<string, string>();
	/** P71: who owns each non-kernel event ("host", or the extension that defined it). */
	private readonly eventOwners = new Map<string, string>();
	/** P71: the host's extension points, when the host gave some to load(). */
	private host: HostExtensionPoints<H> | undefined;
	private extensionCount = 0;
	private invalidated = false;
	private hostActions: ExtensionHostActions | undefined;
	private errorSink: ExtensionErrorSink | undefined;
	/** P86: the opt-in tracer; undefined (the default) traces nothing and wraps nothing. */
	private tracer: RegistryTracer | undefined;
	/** P93: add() calls load one after another, in call order. */
	private loading: Promise<unknown> = Promise.resolve();
	/**
	 * The host's view of the bus (pi EventBus). Extensions get a view scoped to their setup (P93):
	 * it goes stale with a failed setup or an invalidated registry; this one does not.
	 */
	readonly events: EventBus = createEventBus((channel, error) => this.reportError(`events:${channel}`, error));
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
	 * trust decision), one at a time; concurrent calls queue in call order (P93), so a
	 * setup must not await another add() on its own registry. Each setup's registrations
	 * are journaled: a setup that throws undoes exactly its own — no half-registered tool
	 * without its guard, host registrations and api.events subscriptions included — and
	 * is reported in `errors`; the others still load (pi). Invalidating the registry fails
	 * the setup in progress and every later one. Same-name tools keep the first
	 * registration and report a warning. Never throws; the results also accumulate in
	 * `loadErrors` / `warnings`.
	 */
	add(
		extensions: (Extension<H> | InlineExtension<H>)[],
	): Promise<{ errors: ExtensionLoadError[]; warnings: string[] }> {
		const run = this.loading.then(() => this.addNow(extensions));
		this.loading = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	private async addNow(
		extensions: (Extension<H> | InlineExtension<H>)[],
	): Promise<{ errors: ExtensionLoadError[]; warnings: string[] }> {
		const errors: ExtensionLoadError[] = [];
		const warnings: string[] = [];
		for (const entry of extensions) {
			this.extensionCount++;
			const name = typeof entry === "function" ? `extension #${this.extensionCount}` : entry.name;
			const factory = typeof entry === "function" ? entry : entry.factory;
			const staged: string[] = [];
			const scope = new SetupScope(() => !this.invalidated);
			try {
				scope.assertLive();
				await factory(this.createApi(name, staged, scope));
				// Invalidated while the setup ran: nothing it registered may stay.
				scope.assertLive();
				scope.commit();
				warnings.push(...staged);
			} catch (cause) {
				scope.rollback((error) => this.reportError("extension_rollback", error));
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
		if (this.invalidated) throw staleExtensionError();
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

	/** The api one extension's setup receives; it goes stale with a failed setup or an invalidated registry. */
	private createApi(name: string, warnings: string[], scope: SetupScope): ExtensionAPI<H> {
		const on = (event: string, handler: (...args: unknown[]) => unknown): (() => void) => {
			// Each registration is its own entry, so unsubscribing removes exactly this one (pi).
			// P71: any name may be subscribed; one nobody defines shows up in undefinedEvents().
			const registered = (...args: unknown[]) =>
				this.tracer ? this.invokeTraced(name, event, handler, args) : handler(...args);
			this.list(event).push(registered);
			const off = () => {
				const list = this.handlers[event];
				const index = list ? list.indexOf(registered) : -1;
				if (list && index >= 0) list.splice(index, 1);
			};
			scope.record(off);
			return off;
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
				scope.record(() => this.eventOwners.delete(event));
				const channel = this.channel(event);
				return channel && scope.channel(channel);
			},
			events: scope.bus(this.events),
			registerTool: (tool) => {
				assertToolSchema(tool);
				// First registration wins across extensions; a later one is reported, not applied
				// (pi detectExtensionConflicts). The same extension registering the name again
				// replaces its tool (pi keeps tools per extension), e.g. to withdraw it as hidden.
				const owner = this.toolOwners.get(tool.name);
				if (owner !== undefined && owner !== name) {
					warnings.push(`Tool "${tool.name}" conflicts with ${owner}`);
					return;
				}
				const previous = this.tools.get(tool.name);
				this.toolOwners.set(tool.name, name);
				this.tools.set(tool.name, tool);
				// Undo puts back this extension's earlier tool of that name, if any; a newer one stays.
				scope.record(() => {
					if (this.tools.get(tool.name) !== tool) return;
					if (previous) {
						this.tools.set(tool.name, previous);
						return;
					}
					this.tools.delete(tool.name);
					this.toolOwners.delete(tool.name);
				});
			},
			sendMessage: (message, options) => this.requireHostActions("sendMessage")(message, options),
			sendUserMessage: (content, options) => this.requireHostActions("sendUserMessage")(content, options),
			appendEntry: (customType, data) => this.requireHostActions("appendEntry")(customType, data),
			setSessionName: (name) => {
				const written = this.requireHostActions("setSessionName")(name);
				// Report even when the caller does not await. The original promise still rejects.
				void written.catch((error) => this.reportError("setSessionName", error));
				return written;
			},
			getSessionName: () => this.requireHostActions("getSessionName")(),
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
				onRollback: (undo) => scope.record(undo),
				warn: (message) => warnings.push(message),
			}) as Record<string, unknown>;
			for (const [key, value] of Object.entries(hostMembers)) {
				if (key in members) {
					throw new TauError("invalid_extension", `Host extension point "${key}" clashes with a kernel api member`);
				}
				members[key] = value;
			}
		}
		const guarded = {} as Record<string, unknown>;
		for (const [key, value] of Object.entries(members)) {
			guarded[key] =
				typeof value === "function"
					? (...args: unknown[]) => {
							scope.assertLive();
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

	/**
	 * Host-side, opt-in (P86): report runs, turns, requests, tools and every handler invocation to
	 * `tracer` (createTracer). One tracer per registry, and one agent per traced registry. A tracer
	 * that throws is ignored; undefined detaches it.
	 */
	setTracer(tracer: RegistryTracer | undefined): void {
		this.tracer = tracer;
	}

	/** Report to the tracer, if any; whatever it throws stays here. */
	private trace(report: (tracer: RegistryTracer) => void): void {
		if (!this.tracer) return;
		try {
			report(this.tracer);
		} catch {
			// Tracing never changes what the agent does.
		}
	}

	/** One handler invocation inside an extension span; the handler's result and errors pass through unchanged. */
	private invokeTraced(
		extension: string,
		event: string,
		handler: (...args: unknown[]) => unknown,
		args: unknown[],
	): unknown {
		let end: ((failure?: { error: unknown }) => void) | undefined;
		this.trace((tracer) => {
			end = tracer.handler(extension, event, args[0]);
		});
		const finish = (failure?: { error: unknown }) => {
			try {
				end?.(failure);
			} catch {
				// As in trace().
			}
		};
		let result: unknown;
		try {
			result = handler(...args);
		} catch (error) {
			finish({ error });
			throw error;
		}
		if (result && typeof (result as PromiseLike<unknown>).then === "function") {
			return Promise.resolve(result).then(
				(value) => {
					finish();
					return value;
				},
				(error: unknown) => {
					finish({ error });
					throw error;
				},
			);
		}
		finish();
		return result;
	}

	/** Host-side: isolate notification handlers — their errors go to `sink` instead of the caller (HF-12). */
	setErrorSink(sink: ExtensionErrorSink | undefined): void {
		this.errorSink = sink;
	}

	/** Tool execution notifications are observational even without a host error sink. */
	private async dispatch<E extends { type: string }>(
		handlers: readonly ExtensionHandler<E>[],
		event: E,
		ctx: ExtensionContext,
		isolate = false,
	): Promise<void> {
		for (const handler of [...handlers]) {
			if (!isolate && !this.errorSink) {
				await handler(event, ctx);
				continue;
			}
			try {
				await handler(event, ctx);
			} catch (error) {
				this.reportError(event.type, error);
			}
		}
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

	/** Run tool_call handlers. Handlers may mutate event.input; a block short-circuits. */
	async runToolCall(
		event: ToolCallEvent,
		ctx: ExtensionContext,
	): Promise<{ blocked: boolean; reason?: string; terminate?: boolean }> {
		const { toolCallId, toolName, parentToolCallId } = event;
		this.trace((tracer) =>
			tracer.toolStart({ toolCallId, toolName, ...(parentToolCallId !== undefined ? { parentToolCallId } : {}) }),
		);
		try {
			for (const handler of [...this.handlers.tool_call]) {
				const result = await handler(event, ctx);
				if (result?.block) {
					this.trace((tracer) => tracer.toolEnd(toolCallId, "error", { blocked: true }));
					return { blocked: true, reason: result.reason, terminate: result.terminate === true };
				}
			}
		} catch (error) {
			this.trace((tracer) => tracer.toolEnd(toolCallId, "error", { error }));
			throw error;
		}
		return { blocked: false };
	}

	/** Run before_tool_execution handlers in order (P75); the first block's reason, or undefined when none blocks. */
	async runBeforeToolExecution(event: BeforeToolExecutionEvent, ctx: ExtensionContext): Promise<string | undefined> {
		try {
			for (const handler of [...this.handlers.before_tool_execution]) {
				const result = await handler(event, ctx);
				if (result?.block) {
					this.trace((tracer) => tracer.toolEnd(event.toolCallId, "error", { blocked: true }));
					return result.reason;
				}
			}
		} catch (error) {
			this.trace((tracer) => tracer.toolEnd(event.toolCallId, "error", { error }));
			throw error;
		}
		return undefined;
	}

	/** Run tool_result handlers. Partial overrides chain onto the event. */
	async runToolResult(
		event: ToolResultEvent,
		ctx: ExtensionContext,
	): Promise<Pick<ToolResultEvent, "content" | "details" | "isError" | "usage" | "structuredContent">> {
		try {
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
		} catch (error) {
			this.trace((tracer) => tracer.toolEnd(event.toolCallId, "error", { error }));
			throw error;
		}
		this.trace((tracer) => tracer.toolEnd(event.toolCallId, event.isError ? "error" : "ok"));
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
				this.reportError(
					"context_with_system",
					"Handler removed the leading system message; the request has no prompt or initial tool declarations",
				);
			}
		}
		return current;
	}

	/**
	 * prepare_request (P76, pi prepareRequest): where this one request goes. Handlers apply in order,
	 * each seeing the previous one's choice; a throwing handler fails the run like a context handler.
	 */
	async runPrepareRequest(
		event: { turnIndex: number; transport: ChatTransport; model: string; signal?: TauAbortSignal },
		ctx: ExtensionContext,
	): Promise<{ transport: ChatTransport; model: string }> {
		let transport = event.transport;
		let model = event.model;
		for (const handler of [...this.handlers.prepare_request]) {
			const result: PrepareRequestEventResult =
				(await handler(
					{
						type: "prepare_request",
						turnIndex: event.turnIndex,
						transport,
						model,
						...(event.signal ? { signal: event.signal } : {}),
					},
					ctx,
				)) ?? undefined;
			if (result?.transport) transport = result.transport;
			if (result?.model !== undefined) model = result.model;
		}
		// P86: the request span wraps the transport the request really goes to, after every handler's choice.
		const routed = transport;
		this.trace((tracer) => {
			transport = tracer.request(routed, model, event.turnIndex);
		});
		return { transport, model };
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
		await this.dispatch(this.handlers.tool_execution_start, { type: "tool_execution_start", ...event }, ctx, true);
	}

	async notifyToolExecutionUpdate(event: Omit<ToolExecutionUpdateEvent, "type">, ctx: ExtensionContext): Promise<void> {
		await this.dispatch(this.handlers.tool_execution_update, { type: "tool_execution_update", ...event }, ctx, true);
	}

	async notifyToolExecutionEnd(event: Omit<ToolExecutionEndEvent, "type">, ctx: ExtensionContext): Promise<void> {
		this.trace((tracer) => tracer.toolExecuted(event.toolCallId, event.durationMs));
		await this.dispatch(this.handlers.tool_execution_end, { type: "tool_execution_end", ...event }, ctx, true);
	}

	async notifySessionStart(reason: SessionStartEvent["reason"], ctx: ExtensionContext): Promise<void> {
		await this.dispatch(this.handlers.session_start, { type: "session_start", reason }, ctx);
	}

	async notifySessionShutdown(reason: SessionShutdownEvent["reason"], ctx: ExtensionContext): Promise<void> {
		try {
			await this.dispatch(this.handlers.session_shutdown, { type: "session_shutdown", reason }, ctx);
		} finally {
			this.trace((tracer) => tracer.shutdown());
		}
	}

	async notifySessionInfoChanged(name: string | undefined, ctx: ExtensionContext): Promise<void> {
		await this.dispatch(this.handlers.session_info_changed, { type: "session_info_changed", name }, ctx, true);
	}

	async notifyAgentStart(ctx: ExtensionContext): Promise<void> {
		this.trace((tracer) => tracer.agentStart());
		try {
			await this.dispatch(this.handlers.agent_start, { type: "agent_start" }, ctx);
		} catch (error) {
			this.trace((tracer) => tracer.agentStartFailed(error));
			throw error;
		}
	}

	async notifyAgentEnd(messages: readonly AgentMessage[], ctx: ExtensionContext): Promise<void> {
		// Read before the handlers run: an abort during agent_end does not change how the run ended.
		const aborted = this.tracer ? ctx.signal?.aborted === true : false;
		try {
			await this.dispatch(this.handlers.agent_end, { type: "agent_end", messages }, ctx);
		} finally {
			this.trace((tracer) => tracer.agentEnd(aborted));
		}
	}

	async notifyTurnStart(turnIndex: number, ctx: ExtensionContext): Promise<void> {
		this.trace((tracer) => tracer.turnStart(turnIndex));
		const event: TurnStartEvent = { type: "turn_start", turnIndex, timestamp: Date.now() };
		await this.dispatch(this.handlers.turn_start, event, ctx);
	}

	/** Failures the host did not receive, oldest first. */
	readonly unhandledErrors: { event: string; error: Error }[] = [];

	/** Keep the last 100 undelivered diagnostics, even if the host's sink itself fails. */
	reportError(event: string, cause: unknown): void {
		const failure = { event, error: toError(cause) };
		const remember = () => {
			if (this.unhandledErrors.length >= 100) this.unhandledErrors.shift();
			this.unhandledErrors.push(failure);
		};
		if (!this.errorSink) {
			remember();
			return;
		}
		try {
			const pending: unknown = this.errorSink(failure);
			if (pending) void Promise.resolve(pending).catch(remember);
		} catch {
			remember();
		}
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
					this.reportError(event.type, error);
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
		try {
			return await this.runBoundary(
				this.handlers.turn_end,
				{ type: "turn_end", entries: [], continue: false, ...event },
				ctx,
			);
		} finally {
			this.trace((tracer) => tracer.turnEnd(event));
		}
	}

	async runBeforeSettle(
		outcome: ActivityOutcome,
		ctx: ExtensionContext,
	): Promise<{ entries: BoundaryDraft[]; continue: boolean }> {
		this.trace((tracer) => tracer.beforeSettle(outcome));
		return this.runBoundary(
			this.handlers.agent_before_settle,
			{ type: "agent_before_settle", entries: [], continue: false, outcome },
			ctx,
		);
	}

	async notifyAgentSettled(aborted: boolean, ctx: ExtensionContext): Promise<void> {
		try {
			await this.dispatch(this.handlers.agent_settled, { type: "agent_settled", aborted }, ctx);
		} finally {
			this.trace((tracer) => tracer.settled(aborted));
		}
	}

	/** Run one handler; with an error sink its failure is reported and counts as no result. */
	private async guarded<R>(event: string, run: () => R | Promise<R>): Promise<R | undefined> {
		if (!this.errorSink) return await run();
		try {
			return await run();
		} catch (error) {
			this.reportError(event, error);
			return undefined;
		}
	}
}
