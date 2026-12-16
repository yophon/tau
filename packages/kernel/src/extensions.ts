import { AgentBindings } from "./agent-binding.ts";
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
import { createEventBus, ExtensionScope, ownedBy, ownedContext, staleRegistryError } from "./extension-scope.ts";
import { ExtensionTasks, type ExtensionTasksCloseOptions } from "./extension-tasks.ts";
import type {
	Extension,
	ExtensionAPI,
	ExtensionContext,
	ExtensionHostActions,
	ExtensionLoadError,
	ExtensionPluginOptions,
	HostExtensionPoints,
	HostStaging,
	InlineExtension,
	KernelExtensionAPI,
	NoHostApi,
} from "./extension-types.ts";
import { copyMessages, requestMessages } from "./message-copy.ts";
import type { AgentMessage, AssistantMessage, ImageContent } from "./messages.ts";
import type { TauAbortSignal } from "./platform.ts";
import { getCurrentSystemMessage } from "./projection.ts";
import { type ServiceKey, ServiceTable } from "./services.ts";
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

/** P95 (G5): a top-level write while another runs is refused, not queued. */
function busyError(write: "add" | "unload"): TauError {
	return new TauError(
		"busy",
		`ExtensionRegistry.${write}() was called while another add() or unload() runs; the host submits one write at a time (a setup must not call add() on its own registry — use api.plugin)`,
	);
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
	/** The published tools (P95: rebuilt from the live extensions' catalogs; the first claim of a name wins). */
	readonly tools = new Map<string, Tool>();
	/** Every extension that failed to load so far (never published; see add()). */
	readonly loadErrors: ExtensionLoadError[] = [];
	/** Registration conflicts so far (first registration kept). */
	readonly warnings: string[] = [];
	/** P95: who claimed each tool name, in claim order; `tools` is rebuilt from it. */
	private readonly toolClaims: { name: string; scope: ExtensionScope }[] = [];
	/** P71: who owns each non-kernel event ("host", or the extension that defined it). */
	private readonly eventOwners = new Map<string, string>();
	/** P95: event names defined by an extension still setting up (taken, not yet visible). */
	private readonly reservedEvents = new Map<string, ExtensionScope>();
	/** P95: the published extensions, in load order. */
	private readonly records: ExtensionScope[] = [];
	private readonly requirements = new WeakMap<ExtensionScope, readonly string[]>();
	/** P95: extensions whose setup is running; disposed with the registry. */
	private readonly pending = new Set<ExtensionScope>();
	/** P71: the host's extension points, when the host gave some to load(). */
	private host: HostExtensionPoints<H> | undefined;
	private extensionCount = 0;
	private invalidated = false;
	private readonly tasks = new ExtensionTasks();
	private readonly releaseErrors: Error[] = [];
	private readonly bindings = new AgentBindings(() => this.assertActive());
	private errorSink: ExtensionErrorSink | undefined;
	/** P86: the opt-in tracer; undefined (the default) traces nothing and wraps nothing. */
	private tracer: RegistryTracer | undefined;
	/** P95: the top-level write (add or unload) in progress; another one is refused as busy, not queued (G5). */
	private writing = false;
	/** P95: dispose() once. */
	private disposal: Promise<void> | undefined;
	/**
	 * The host's view of the bus (pi EventBus). Extensions get a view scoped to their record (P93,
	 * P95): it goes stale with a failed setup, an unload or an invalidated registry; this one does not.
	 */
	readonly events: EventBus = createEventBus(
		(channel, error) => this.reportError(`events:${channel}`, error),
		(key) => this.service(key),
	);
	/** P101: the services the published extensions provide. */
	private readonly services = new ServiceTable();
	private readonly handlers = Object.fromEntries(KERNEL_EVENTS.map((event) => [event, []])) as unknown as HandlerLists;

	/**
	 * Load extensions into a new registry. `host` (P71) adds the host's extension points: its
	 * members join every extension's api, its events are defined before any extension loads.
	 * Extensions written for a host's points (Extension<H>) need that host's points: without
	 * them they do not type-check.
	 *
	 * An extension that fails to load is recorded in `loadErrors` and the others still load (add()).
	 * `strict` (P117) makes that a failed load instead: once every extension was tried, the ones that
	 * loaded are released (dispose()) and load() throws TauError("invalid_extension") naming each
	 * failed extension and why, with the first failure as its cause. An optional api.plugin child
	 * that failed does not count: its parent loaded, and the failure stays in `loadErrors`.
	 */
	static async load(
		extensions: (Extension | InlineExtension)[],
		options?: { host?: undefined; strict?: boolean },
	): Promise<ExtensionRegistry>;
	static async load<H extends object>(
		extensions: (Extension<H> | InlineExtension<H>)[],
		options: { host: HostExtensionPoints<H>; strict?: boolean },
	): Promise<ExtensionRegistry<H>>;
	static async load<H extends object = NoHostApi>(
		extensions: (Extension<H> | InlineExtension<H>)[],
		options: { host?: HostExtensionPoints<H>; strict?: boolean } = {},
	): Promise<ExtensionRegistry<H>> {
		const registry = new ExtensionRegistry<H>();
		if (options.host) registry.useHost(options.host);
		const failed: ExtensionLoadError[] = [];
		await registry.write(() => registry.addNow(extensions, failed));
		if (options.strict && failed.length > 0) {
			await registry.dispose();
			throw new TauError(
				"invalid_extension",
				`${failed.length} extension${failed.length === 1 ? "" : "s"} failed to load: ${failed
					.map((failure) => `${failure.extension}: ${failure.error.message}`)
					.join("; ")}`,
				failed[0].error,
			);
		}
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
	 * Run extensions' setup against this registry (e.g. project extensions after a trust
	 * decision), one at a time. P95: each extension has its own record. What its setup registers
	 * — tools, handlers, event definitions, api.events subscriptions, host registrations, children
	 * from api.plugin — stays private until the setup and its children finished, then is published
	 * in one synchronous step; a setup that throws is never published, releases what it acquired
	 * (api.onDispose) and is reported in `errors`; the others still load (pi). Same-name tools keep
	 * the first registration and report a warning. Invalidating the registry fails the setup in
	 * progress and every later one.
	 *
	 * The host submits one write at a time (G5): while an add() or unload() runs, another one is
	 * not queued but answered at once with a `busy` error for each entry (a setup that awaited an
	 * add() on its own registry would wait for itself). Never throws; the results (busy ones
	 * aside) also accumulate in `loadErrors` / `warnings`.
	 */
	add(
		extensions: (Extension<H> | InlineExtension<H>)[],
	): Promise<{ errors: ExtensionLoadError[]; warnings: string[] }> {
		if (this.writing) {
			return Promise.resolve({
				errors: extensions.map((entry) => ({
					extension: typeof entry === "function" ? "extension" : entry.name,
					error: busyError("add"),
				})),
				warnings: [],
			});
		}
		return this.write(() => this.addNow(extensions));
	}

	/** One top-level write; the flag is set before `run` starts, so a setup calling add() sees it. */
	private async write<T>(run: () => Promise<T>): Promise<T> {
		this.writing = true;
		try {
			return await run();
		} finally {
			this.writing = false;
		}
	}

	/** `failed` collects the extensions of this call that did not load (not their optional children). */
	private async addNow(
		extensions: (Extension<H> | InlineExtension<H>)[],
		failed?: ExtensionLoadError[],
	): Promise<{ errors: ExtensionLoadError[]; warnings: string[] }> {
		const errors: ExtensionLoadError[] = [];
		const warnings: string[] = [];
		for (const entry of extensions) {
			this.extensionCount++;
			const name = typeof entry === "function" ? `extension #${this.extensionCount}` : entry.name;
			const factory = typeof entry === "function" ? entry : entry.factory;
			const scope = this.createScope(name, factory);
			this.pending.add(scope);
			try {
				scope.assertLive();
				if (typeof entry !== "function" && entry.requires?.length) {
					const dependencies = [...entry.requires];
					for (const id of dependencies) {
						if (id === name || !this.records.some((record) => record.name === id))
							throw new TauError("invalid_extension", `Missing required extension: ${name} -> ${id}`);
					}
					this.requirements.set(scope, dependencies);
				}
				await this.setUp(scope, factory);
				this.publish(scope);
				this.records.push(scope);
				warnings.push(...scope.takeWarnings());
				errors.push(...scope.optionalFailures());
				scope.flush((error) => this.reportError("events", error));
			} catch (cause) {
				await this.discard(scope);
				const failure = { extension: name, error: toError(cause) };
				errors.push(failure);
				failed?.push(failure);
			} finally {
				this.pending.delete(scope);
			}
		}
		this.loadErrors.push(...errors);
		this.warnings.push(...warnings);
		return { errors, warnings };
	}

	private createScope(name: string, factory: unknown, parent?: ExtensionScope, optional?: boolean): ExtensionScope {
		return new ExtensionScope({
			name,
			factory,
			...(parent ? { parent } : {}),
			optional: optional === true,
			registryActive: () => !this.invalidated,
			reportDispose: (error) => {
				if (this.invalidated) this.releaseErrors.push(error);
				this.reportError("extension_dispose", error);
			},
			warnPublished: (message) => this.warnings.push(message),
		});
	}

	/**
	 * Run one setup and wait for the children it started, awaited or not. A required child's
	 * failure fails it even if the setup caught that failure (G1).
	 */
	private async setUp(scope: ExtensionScope, factory: Extension<H>): Promise<void> {
		let failure: { cause: unknown } | undefined;
		try {
			await factory(this.createApi(scope));
		} catch (cause) {
			failure = { cause };
			// Stale before waiting: children still setting up find their parent gone.
			scope.fail();
		}
		await scope.settle();
		if (failure) throw failure.cause;
		// P101: a refused duplicate service fails the setup even if it caught the error.
		const refused = this.services.refusal(scope);
		if (refused) throw refused;
		const required = scope.requiredFailure();
		if (required) {
			throw new TauError(
				"invalid_extension",
				`Required child extension "${required.scope.name}" failed: ${required.error.message}`,
				required.error,
			);
		}
		// Invalidated, or an ancestor failed, while it ran: nothing it registered may be published.
		scope.assertLive();
		scope.ready();
	}

	/** Publish a prepared tree in one synchronous step; a host apply that throws takes it all back. */
	private publish(scope: ExtensionScope): void {
		scope.assertLive();
		try {
			scope.publish();
		} catch (error) {
			scope.fail();
			scope.revertAll((failure) => this.reportError("extension_rollback", failure));
			throw error;
		}
	}

	/** A setup failed: stale, its children settled, anything applied taken back, its resources released. */
	private async discard(scope: ExtensionScope): Promise<void> {
		scope.fail();
		await scope.settle();
		scope.revertAll((error) => this.reportError("extension_rollback", error));
		await scope.dispose();
	}

	/**
	 * Unload one extension (P95): every published extension named `name` (the latest first) goes
	 * stale, its registrations leave the views at once — tools, handlers, events it defined, bus
	 * subscriptions, host registrations, its children's too — and its resources are released,
	 * children first. The others are left as if it had never loaded; one limitation: an event it
	 * defined is undefined afterwards, even if a later extension had tried to define it too.
	 * A top-level write like add(): rejects `busy` while another runs, and rejects for an unknown
	 * name or an invalidated registry. Cleanup failures are reported (extension_dispose), not thrown.
	 * P121: before its resources are released, the tasks it registered through ctx.tasks (in its
	 * handlers and tools) are asked to cancel and awaited, until `drainDeadline` (as close()); if some
	 * are still running then, its resources are left alone and a TauError("timeout") is reported.
	 */
	unload(name: string, options: Pick<ExtensionTasksCloseOptions, "drainDeadline"> = {}): Promise<void> {
		if (this.invalidated) return Promise.reject(staleRegistryError());
		if (this.writing) return Promise.reject(busyError("unload"));
		const dependent = this.records.find((scope) => this.requirements.get(scope)?.includes(name));
		if (dependent)
			return Promise.reject(
				new TauError("invalid_options", `Cannot unload required extension: ${dependent.name} -> ${name}`),
			);
		const targets = this.records.filter((scope) => scope.name === name).reverse();
		if (targets.length === 0) {
			return Promise.reject(new TauError("invalid_options", `No loaded extension named "${name}"`));
		}
		return this.write(async () => {
			for (const scope of targets) {
				this.records.splice(this.records.indexOf(scope), 1);
				scope.close();
				scope.revertAll((error) => this.reportError("extension_rollback", error));
			}
			const owns = (owner: object) => targets.some((scope) => ownedBy(owner, scope));
			const drained = await this.tasks.cancelOwned(owns, options.drainDeadline);
			for (const error of drained.errors) this.reportError("extension_unload", error);
			if (drained.pending.length > 0) {
				const message = `Unloading "${name}": task(s) still running at the drain deadline, so its resources were not released: ${drained.pending.join(", ")}`;
				return this.reportError("extension_unload", new TauError("timeout", message));
			}
			for (const scope of targets) await scope.dispose();
		});
	}

	/**
	 * Mark this registry stale (pi runtime invalidate): every api and ctx it handed out throws
	 * from now on. Hosts call it after a replacement registry took over. P95: also starts releasing
	 * every extension's resources, as dispose() does; await dispose() to know when that finished.
	 */
	invalidate(): void {
		void this.dispose();
	}

	/**
	 * Invalidate and release every extension's resources (P95): the setups still running, then the
	 * loaded extensions latest first, each extension's children before its own, latest first, each
	 * at most once. Failures are reported (extension_dispose), never thrown. Idempotent. The views
	 * (tools, handlers) are left as they were: the registry is stale.
	 */
	dispose(): Promise<void> {
		this.disposal ??= this.close().then(() => undefined);
		return this.disposal;
	}

	/** P121: the ctx `tool`'s execute gets, its tasks owned by the extension that registered the tool. */
	toolContext<C extends ExtensionContext>(ctx: C, tool: Tool): C {
		const claim = this.toolClaims.find(({ name, scope }) => scope.tools.get(name) === tool);
		return claim ? ownedContext(ctx, claim.scope, this.tasks) : ctx;
	}

	registerTask(label: string, cancel?: () => void) {
		this.assertActive();
		return this.tasks.register(label, cancel);
	}

	/** P107: stop accepting writes synchronously. Cancellation alone does not release resources. */
	close(options: ExtensionTasksCloseOptions = {}) {
		this.invalidated = true;
		return this.tasks.close(async () => {
			await this.disposeAll();
			if (this.releaseErrors.length) throw new Error(this.releaseErrors.map((e) => e.message).join(", "));
		}, options);
	}

	private async disposeAll(): Promise<void> {
		// Never run extension code inside invalidate() itself.
		await Promise.resolve();
		for (const scope of [...this.pending]) await scope.dispose();
		for (const scope of [...this.records].reverse()) await scope.dispose();
	}

	/** Throw when this registry was invalidated; the Agent checks it before acting on a ctx call. */
	assertActive(): void {
		if (this.invalidated) throw staleRegistryError();
	}

	/** Claim a tool name for `scope` (P95): published with it; a name another extension provides is a warning. */
	private claimTool(scope: ExtensionScope, name: string): void {
		if (scope.toolClaims.has(name)) return;
		const claim = { name, scope };
		const withdraw = scope.contribute({
			apply: () => {
				const owner = this.toolClaims.find((other) => other.name === name && other.scope.tools.has(name))?.scope;
				if (owner && owner !== scope) scope.warn(`Tool "${name}" conflicts with ${owner.name}`);
				this.toolClaims.push(claim);
				this.rebuildTools();
			},
			revert: () => {
				const index = this.toolClaims.indexOf(claim);
				if (index >= 0) this.toolClaims.splice(index, 1);
				this.rebuildTools();
			},
		});
		scope.toolClaims.set(name, withdraw);
	}

	/** Rebuild the published tools from the claims (in place: the Agent reads this map). */
	private rebuildTools(): void {
		const view = new Map<string, Tool>();
		for (const { name, scope } of this.toolClaims) {
			const tool = scope.tools.get(name);
			if (tool && !view.has(name)) view.set(name, tool);
		}
		this.tools.clear();
		for (const [name, tool] of view) this.tools.set(name, tool);
	}

	/** api.plugin (P95): a child scope set up inside `parent`'s setup, published and disposed with it. */
	private plugin(
		parent: ExtensionScope,
		entry: ((api: never) => void | Promise<void>) | { name: string; factory: (api: never) => void | Promise<void> },
		options: ExtensionPluginOptions | undefined,
	): Promise<void> {
		parent.assertPreparing("plugin");
		const factory = (typeof entry === "function" ? entry : entry?.factory) as Extension<H> | undefined;
		if (typeof factory !== "function") {
			throw new TauError(
				"invalid_extension",
				`api.plugin() in "${parent.name}" needs an extension function or { name, factory }`,
			);
		}
		const name = `${parent.name}/${typeof entry === "function" ? `#${parent.childCount + 1}` : entry.name}`;
		for (let ancestor: ExtensionScope | undefined = parent; ancestor; ancestor = ancestor.parent) {
			if (ancestor.factory === factory) {
				throw new TauError(
					"invalid_extension",
					`api.plugin() in "${parent.name}" would run its ancestor "${ancestor.name}" again`,
				);
			}
		}
		const child = this.createScope(name, factory, parent, options?.optional === true);
		let settled!: () => void;
		parent.adopt(
			child,
			new Promise<void>((resolve) => {
				settled = resolve;
			}),
		);
		const task = (async () => {
			try {
				await this.setUp(child, factory);
			} catch (cause) {
				const error = toError(cause);
				parent.childFailed(child, error);
				await this.discard(child);
				throw error;
			} finally {
				settled();
			}
		})();
		// The parent's load sees the failure (G1); a parent that does not await it gets no unhandled rejection.
		task.catch(() => undefined);
		return task;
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

	/**
	 * The api one extension's setup receives (P95: bound to its record). It goes stale with a failed
	 * setup, an unload or an invalidated registry. Event definitions and children belong to the
	 * setup; handlers, tools, bus subscriptions, host registrations and resources may come later
	 * (staged until publication, then at once); host actions wait until the extension is published.
	 */
	private createApi(scope: ExtensionScope): ExtensionAPI<H> {
		const name = scope.name;
		const checkBinding = this.bindings.capture();
		const action = <K extends keyof ExtensionHostActions>(key: K): NonNullable<ExtensionHostActions[K]> => {
			scope.assertPublished(key);
			checkBinding();
			return this.requireHostActions(key);
		};
		const on = (event: string, handler: (...args: unknown[]) => unknown): (() => void) => {
			// P95: staged during setup; after publication a subscription joins at once (the end of the
			// list), owned by this extension and removed when it is unloaded.
			scope.assertLive();
			// Each registration is its own entry, so unsubscribing removes exactly this one (pi).
			// P71: any name may be subscribed; one nobody defines shows up in undefinedEvents().
			const registered = (...args: unknown[]) => {
				// P121: tasks a handler registers are this extension's (args[1] is the ctx).
				if (typeof args[1] === "object" && args[1] !== null) args[1] = ownedContext(args[1], scope, this.tasks);
				return this.tracer ? this.invokeTraced(name, event, handler, args) : handler(...args);
			};
			return scope.contribute({
				apply: () => {
					this.list(event).push(registered);
				},
				revert: () => {
					const list = this.handlers[event];
					const index = list ? list.indexOf(registered) : -1;
					if (list && index >= 0) list.splice(index, 1);
				},
			});
		};
		const api: KernelExtensionAPI = {
			on: on as KernelExtensionAPI["on"],
			defineEvent: <K extends EventName>(event: K): EventChannel<K> | undefined => {
				scope.assertPreparing("defineEvent");
				const reserved = this.reservedEvents.get(event);
				const owner = this.eventOwners.get(event) ?? (reserved?.alive() ? reserved.name : undefined);
				if (isKernelEvent(event) || owner !== undefined) {
					scope.warn(`Event "${event}" conflicts with ${owner ?? "the kernel"}`);
					return undefined;
				}
				// Taken now (a later definition conflicts), visible only once published.
				this.reservedEvents.set(event, scope);
				scope.contribute({
					apply: () => {
						if (this.reservedEvents.get(event) === scope) this.reservedEvents.delete(event);
						this.eventOwners.set(event, name);
						this.list(event);
					},
					revert: () => {
						if (this.eventOwners.get(event) === name) this.eventOwners.delete(event);
					},
				});
				return scope.channel(this.channelOf(event));
			},
			events: scope.bus(this.events),
			provide: (key, value) => this.services.provide(scope, key, value),
			service: (key) => {
				scope.assertLive();
				return this.services.get(key);
			},
			registerTool: (tool) => {
				scope.assertLive();
				assertToolSchema(tool);
				// First claim of a name wins across extensions; a later one is reported, kept in reserve
				// (pi detectExtensionConflicts). The same extension registering the name again replaces
				// its tool (pi keeps tools per extension), e.g. to withdraw it as hidden.
				scope.tools.set(tool.name, tool);
				if (scope.toolClaims.has(tool.name)) {
					if (scope.published) this.rebuildTools();
					return;
				}
				this.claimTool(scope, tool.name);
			},
			replaceTools: (tools) => {
				scope.assertLive();
				for (const tool of tools) assertToolSchema(tool);
				const names = new Set(tools.map((tool) => tool.name));
				for (const toolName of [...scope.tools.keys()]) {
					if (names.has(toolName)) continue;
					scope.tools.delete(toolName);
					scope.toolClaims.get(toolName)?.();
					scope.toolClaims.delete(toolName);
				}
				for (const tool of tools) {
					scope.tools.set(tool.name, tool);
					this.claimTool(scope, tool.name);
				}
				if (scope.published) this.rebuildTools();
			},
			plugin: (child, options) => this.plugin(scope, child, options),
			onDispose: (cleanup, label) => scope.onDispose(cleanup, label),
			sendMessage: (message, options) => action("sendMessage")(message, options),
			sendUserMessage: (content, options) => action("sendUserMessage")(content, options),
			appendEntry: (customType, data) => action("appendEntry")(customType, data),
			setSessionName: (sessionName) => {
				const written = action("setSessionName")(sessionName);
				// Report even when the caller does not await. The original promise still rejects.
				void written.catch((error) => this.reportError("setSessionName", error));
				return written;
			},
			getSessionName: () => action("getSessionName")(),
			setLabel: (entryId, label) => action("setLabel")(entryId, label),
			setModel: (model) => action("setModel")(model),
			getThinkingLevel: () => action("getThinkingLevel")(),
			setThinkingLevel: (level) => action("setThinkingLevel")(level),
			getActiveTools: () => action("getActiveTools")(),
			getAllTools: () => action("getAllTools")(),
			setActiveTools: (toolNames) => action("setActiveTools")(toolNames),
		};
		const members = api as unknown as Record<string, unknown>;
		// P71: the host's members join this extension's api; a clash with a kernel member is the host's bug.
		if (this.host) {
			const staging: HostStaging = {
				publish: (apply) => {
					scope.assertLive();
					let undo: (() => void) | undefined;
					scope.contribute({
						apply: () => {
							undo = apply() ?? undefined;
						},
						revert: () => {
							const taken = undo;
							undo = undefined;
							taken?.();
						},
					});
				},
				onRollback: (undo) => {
					scope.contribute({ apply: () => undefined, revert: undo }, true);
				},
				warn: (message) => scope.warn(message),
			};
			const hostMembers = this.host.api(name, staging) as Record<string, unknown>;
			for (const [key, value] of Object.entries(hostMembers)) {
				if (key in members) {
					throw new TauError("invalid_extension", `Host extension point "${key}" clashes with a kernel api member`);
				}
				members[key] =
					typeof value === "function"
						? (...args: unknown[]) => {
								scope.assertLive();
								return (value as (...a: unknown[]) => unknown)(...args);
							}
						: value;
			}
		}
		return members as unknown as ExtensionAPI<H>;
	}

	/**
	 * The channel of a non-kernel event that a host or an extension package defined (P71); the
	 * owner runs its handlers with it. Undefined for kernel events and for names nobody defined.
	 */
	channel<K extends EventName>(event: K): EventChannel<K> | undefined {
		if (isKernelEvent(event) || !this.eventOwners.has(event)) return undefined;
		return this.channelOf(event);
	}

	/** A non-kernel event's channel, owned or not yet published (P95: a defining extension gets it during setup). */
	private channelOf<K extends EventName>(event: K): EventChannel<K> {
		type Handler = ExtensionHandler<EventOf<K>, ResultOf<K>>;
		return {
			handlers: () => [...(this.list(event) as Handler[])],
			guarded: (run) => this.guarded(event, run),
			notify: (payload, ctx) => this.dispatch(this.list(event) as ExtensionHandler<typeof payload>[], payload, ctx),
		};
	}

	/**
	 * The service a published extension of this registry provides for `key` (P101), or undefined:
	 * nobody provides it, its provider is still setting up or was unloaded, or the registry was
	 * disposed. Never another registry's.
	 */
	service<T>(key: ServiceKey<T>): T | undefined {
		return this.services.get(key);
	}

	/** Check the declared provider, not just the presence of a matching key. */
	hasProvider(key: object, name: string): boolean {
		return this.services.hasProvider(key, name);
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
		this.bindings.attach(actions);
	}

	/** P107: only one agent may use a registry at a time. P121: `onReplaced` runs once a handover replaced it. */
	bindAgent(
		actions: ExtensionHostActions,
		owner: { readonly isIdle: boolean; flush(): Promise<void> },
		onReplaced?: () => void,
	) {
		return this.bindings.bind(actions, owner, onReplaced);
	}

	/** Flush the previous agent and synchronously construct its replacement. */
	handover<T extends { readonly isIdle: boolean; flush(): Promise<void> }>(build: () => T): Promise<T> {
		return this.bindings.handover(build);
	}

	/** Look up a host action if any host attached it (Agent-internal helper). */
	hostAction<K extends keyof ExtensionHostActions>(name: K): ExtensionHostActions[K] {
		return this.bindings.lookup(name);
	}

	private requireHostActions<K extends keyof ExtensionHostActions>(action: K): NonNullable<ExtensionHostActions[K]> {
		const found = this.hostAction(action);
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

	/**
	 * Host-side: where isolated handler errors go (HF-12). P117: it only chooses the destination —
	 * without one they are kept in `unhandledErrors`; what a run does is the same either way.
	 */
	setErrorSink(sink: ExtensionErrorSink | undefined): void {
		this.errorSink = sink;
	}

	/**
	 * A notification (P117, pi ExtensionRunner.emit): every handler runs; one that throws is reported
	 * (reportError: the sink, else unhandledErrors) and changes nothing for the caller or the others.
	 */
	private async dispatch<E extends { type: string }>(
		handlers: readonly ExtensionHandler<E>[],
		event: E,
		ctx: ExtensionContext,
	): Promise<void> {
		for (const handler of [...handlers]) {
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
				const result = checkedVerdict("tool_call", await handler(event, ctx));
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

	/**
	 * Run before_tool_execution handlers in order (P75); the first block's reason, or undefined when
	 * none blocks. P98: a handler that throws, rejects or returns something other than nothing or a
	 * block makes this throw (the tool batch denies the call); a block without a reason still blocks.
	 */
	async runBeforeToolExecution(event: BeforeToolExecutionEvent, ctx: ExtensionContext): Promise<string | undefined> {
		try {
			for (const handler of [...this.handlers.before_tool_execution]) {
				const result = checkedVerdict("before_tool_execution", await handler(event, ctx));
				if (result?.block) {
					this.trace((tracer) => tracer.toolEnd(event.toolCallId, "error", { blocked: true }));
					return result.reason ?? "Tool call blocked by extension";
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

	/** The model was switched: a notification, so a handler that throws is reported and the switch stands. */
	async notifyModelSelected(
		event: { previousModel: string; requestedModel: string; selectedModel: string },
		ctx: ExtensionContext,
	): Promise<void> {
		const after: ModelSelectEvent = {
			type: "model_select",
			phase: "after",
			currentModel: event.previousModel,
			requestedModel: event.requestedModel,
			selectedModel: event.selectedModel,
		};
		for (const handler of [...this.handlers.model_select]) {
			try {
				await handler(after, ctx);
			} catch (error) {
				this.reportError(after.type, error);
			}
		}
	}

	/**
	 * Request-time transforms in two phases (pi ExtensionRunner.emitContext).
	 * `context` handlers see the conversation only and the prompt/tool state is
	 * restored after each (a changed list is re-headed with the replayed system
	 * message); `context_with_system` handlers then see the full transcript and
	 * their output is used as returned. Handlers edit fresh copies in place; with none, the request
	 * shares only what is frozen through (P109, message-copy.ts). Neither reaches the log's projection.
	 */
	async runContext(messages: readonly AgentMessage[], ctx: ExtensionContext): Promise<AgentMessage[]> {
		const { context, context_with_system } = this.handlers;
		if (context.length === 0 && context_with_system.length === 0) return requestMessages(messages);
		let current = copyMessages(messages);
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
		await this.dispatch(this.handlers.tool_execution_start, { type: "tool_execution_start", ...event }, ctx);
	}

	async notifyToolExecutionUpdate(event: Omit<ToolExecutionUpdateEvent, "type">, ctx: ExtensionContext): Promise<void> {
		await this.dispatch(this.handlers.tool_execution_update, { type: "tool_execution_update", ...event }, ctx);
	}

	async notifyToolExecutionEnd(event: Omit<ToolExecutionEndEvent, "type">, ctx: ExtensionContext): Promise<void> {
		this.trace((tracer) => tracer.toolExecuted(event.toolCallId, event.durationMs));
		await this.dispatch(this.handlers.tool_execution_end, { type: "tool_execution_end", ...event }, ctx);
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
		await this.dispatch(this.handlers.session_info_changed, { type: "session_info_changed", name }, ctx);
	}

	async notifyAgentStart(ctx: ExtensionContext): Promise<void> {
		this.trace((tracer) => tracer.agentStart());
		await this.dispatch(this.handlers.agent_start, { type: "agent_start" }, ctx);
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
	 * request. A handler that throws is reported like a notification's (P117) and counts as no result.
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
			try {
				result = (await handler(current, ctx)) ?? undefined;
			} catch (error) {
				this.reportError(event.type, error);
				continue;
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

	/** Run one handler; its failure is reported (P117: with or without a sink) and counts as no result. */
	private async guarded<R>(event: string, run: () => R | Promise<R>): Promise<R | undefined> {
		try {
			return await run();
		} catch (error) {
			this.reportError(event, error);
			return undefined;
		}
	}
}

/**
 * P98: what a tool_call or before_tool_execution handler returned, checked: nothing, or an object
 * whose `block` is a boolean, `reason` a string and `terminate` a boolean when present. Anything
 * else throws, and the tool batch fails that call instead of running it on a verdict it cannot read.
 */
function checkedVerdict(
	event: "tool_call" | "before_tool_execution",
	result: unknown,
): { block?: boolean; reason?: string; terminate?: boolean } | undefined {
	if (result === undefined || result === null) return undefined;
	const verdict = result as { block?: unknown; reason?: unknown; terminate?: unknown };
	const valid =
		typeof result === "object" &&
		!Array.isArray(result) &&
		(verdict.block === undefined || typeof verdict.block === "boolean") &&
		(verdict.reason === undefined || typeof verdict.reason === "string") &&
		(verdict.terminate === undefined || typeof verdict.terminate === "boolean");
	if (!valid) throw new TauError("invalid_extension", `A ${event} handler returned an invalid result`);
	return verdict as { block?: boolean; reason?: string; terminate?: boolean };
}
