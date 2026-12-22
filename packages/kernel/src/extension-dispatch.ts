// How an event reaches the extensions that subscribed to it (P124, split out of extensions.ts): the
// handler lists, each event's rules for chaining, blocking and failing, the tracer they report to and
// the error sink. ExtensionRegistry extends it with loading, unloading, tools and host actions.
import { toError } from "./errors.ts";
import type {
	ActivityOutcome,
	BeforeToolExecutionEvent,
	BoundaryDraft,
	BoundaryResult,
	BoundaryState,
	CustomMessageInput,
	EventChannel,
	EventName,
	EventOf,
	ExtensionErrorSink,
	InputSource,
	ModelSelectEvent,
	ModelSelectEventResult,
	PrepareRequestEventResult,
	ResultOf,
	SessionShutdownEvent,
	SessionStartEvent,
	SubscribedHandler,
	ToolCallEvent,
	ToolExecutionEndEvent,
	ToolExecutionStartEvent,
	ToolExecutionUpdateEvent,
	ToolResultEvent,
	TurnEndEvent,
	TurnStartEvent,
} from "./extension-events.ts";
import type { ExtensionContext } from "./extension-types.ts";
import { checkedVerdict, type HandlerLists, KERNEL_EVENTS, sameMessages } from "./kernel-events.ts";
import { copyMessages, requestMessages } from "./message-copy.ts";
import type { AgentMessage, AssistantMessage, ImageContent } from "./messages.ts";
import type { TauAbortSignal } from "./platform.ts";
import { getCurrentSystemMessage } from "./projection.ts";
import type { RegistryTracer } from "./tracing.ts";
import type { ChatStreamEvent, ChatTransport } from "./transport.ts";

/** What the model reads when an extension blocks a call without a reason, whichever event it used (P122). */
const BLOCKED = "Tool call blocked by extension";

export class ExtensionDispatch {
	private errorSink: ExtensionErrorSink | undefined;
	/** P86: the opt-in tracer; undefined (the default) traces nothing and wraps nothing. */
	protected tracer: RegistryTracer | undefined;
	protected readonly handlers = Object.fromEntries(
		KERNEL_EVENTS.map((event) => [event, []]),
	) as unknown as HandlerLists;

	/** The handler list of an event, created on first use (non-kernel names). */
	protected list(event: string): unknown[] {
		let list = this.handlers[event];
		if (!list) {
			list = [];
			this.handlers[event] = list;
		}
		return list;
	}

	/** A non-kernel event's channel, owned or not yet published (P95: a defining extension gets it during setup). */
	protected channelOf<K extends EventName>(event: K): EventChannel<K> {
		type Handler = SubscribedHandler<EventOf<K>, ResultOf<K>>;
		return {
			handlers: () => [...(this.list(event) as Handler[])],
			guarded: (run) => this.guarded(event, run),
			notify: (payload, ctx) => this.dispatch(this.list(event) as SubscribedHandler<typeof payload>[], payload, ctx),
		};
	}

	/** Whether an extension handles any of these events (Agent-internal helper). */
	handles(...events: string[]): boolean {
		return events.some((event) => (this.handlers[event]?.length ?? 0) > 0);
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
	protected invokeTraced(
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
		handlers: readonly SubscribedHandler<E>[],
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
	): Promise<{ blocked: false } | { blocked: true; reason: string; terminate: boolean }> {
		const { toolCallId, toolName, parentToolCallId } = event;
		this.trace((tracer) =>
			tracer.toolStart({ toolCallId, toolName, ...(parentToolCallId !== undefined ? { parentToolCallId } : {}) }),
		);
		try {
			for (const handler of [...this.handlers.tool_call]) {
				const result = checkedVerdict("tool_call", await handler(event, ctx));
				if (result?.block) {
					this.trace((tracer) => tracer.toolEnd(toolCallId, "error", { blocked: true }));
					return { blocked: true, reason: result.reason ?? BLOCKED, terminate: result.terminate === true };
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
					return result.reason ?? BLOCKED;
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

	async notifyAgentEnd(messages: readonly AgentMessage[], ctx: ExtensionContext, error?: Error): Promise<void> {
		// Read before the handlers run: an abort during agent_end does not change how the run ended.
		const aborted = this.tracer ? ctx.signal?.aborted === true : false;
		try {
			await this.dispatch(this.handlers.agent_end, { type: "agent_end", messages, ...(error ? { error } : {}) }, ctx);
		} finally {
			this.trace((tracer) => tracer.agentEnd(aborted, error !== undefined));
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
		handlers: readonly SubscribedHandler<E, BoundaryResult>[],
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

	async notifyAgentSettled(aborted: boolean, ctx: ExtensionContext, error?: Error): Promise<void> {
		try {
			await this.dispatch(
				this.handlers.agent_settled,
				{ type: "agent_settled", aborted, ...(error ? { error } : {}) },
				ctx,
			);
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
