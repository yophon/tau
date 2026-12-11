// The provider events (P23d, P40d; P77a, D77a: bridged here, the kernel has no protocol callbacks):
// before_provider_headers, before_provider_request, after_provider_response and provider_stream_event,
// defined by this package with P71's defineEvent under the names they had as kernel events, and run
// by a wrapper around an agent's transport. Their fields — header changes, the request body, the
// response's status and headers, the raw stream events — are this package's ProviderRequest; the
// four protocols honor them. pi bridges the same events in its assembly layer (coding-agent sdk.ts
// createAgentSession, v1.4.0), its agent core only passing callbacks through; here the core does not
// see them at all. The dispatch rules are the kernel's until P76, unchanged: header handlers edit one
// object in turn, payload handlers chain, response handlers are awaited before the stream is read,
// stream handlers are not awaited and their errors go to the registry's error sink.
import {
	type ChatStreamEvent,
	type ChatTransport,
	type EventName,
	type Extension,
	type ExtensionAPI,
	type ExtensionContext,
	TauError,
	type TransportRequest,
	toError,
} from "@yophon/tau-kernel";
import { annotateFailure } from "./shared/failure.ts";

declare module "@yophon/tau-kernel" {
	interface ExtensionEventMap {
		before_provider_headers: { event: BeforeProviderHeadersEvent; result: undefined };
		before_provider_request: { event: BeforeProviderRequestEvent; result: BeforeProviderRequestEventResult };
		after_provider_response: { event: AfterProviderResponseEvent; result: undefined };
		provider_stream_event: { event: ProviderStreamEvent; result: undefined };
	}
}

/**
 * Fired before every provider request (P23d, pi 0.80.4): handlers edit
 * `headers` in place — a string adds or replaces, null deletes — and the
 * changes are applied after the transport's configured headers. The transport's
 * own headers are not visible here (D21). The return value is ignored.
 */
export interface BeforeProviderHeadersEvent {
	type: "before_provider_headers";
	headers: Record<string, string | null>;
}

/** Fired before a provider request is sent (P40d, pi): a handler's non-undefined result replaces the payload. */
export interface BeforeProviderRequestEvent {
	type: "before_provider_request";
	payload: unknown;
}

export type BeforeProviderRequestEventResult = unknown;

/** Fired after a provider response arrives and before its stream is read (P40d, pi). */
export interface AfterProviderResponseEvent {
	type: "after_provider_response";
	status: number;
	headers: Record<string, string>;
}

/** Fired for each parsed provider stream event before tau converts it (P40d, pi). Read-only. */
export interface ProviderStreamEvent {
	type: "provider_stream_event";
	provider: string;
	api: string;
	model: string;
	data: unknown;
}

/** What a providers transport accepts beyond the kernel's request (P77a: the kernel's TransportRequest fields until P76). */
export interface ProviderRequest extends TransportRequest {
	/**
	 * Header changes (P23d, pi ProviderHeaders): a string adds or replaces, null deletes,
	 * case-insensitively, after the transport's configured headers.
	 */
	headers?: Record<string, string | null>;
	/** P40d (pi before_provider_request): the request body just before it is sent; a value returned replaces it. */
	onPayload?: (payload: unknown) => Promise<unknown>;
	/** P40d (pi after_provider_response): the status and headers, before the stream is read. */
	onResponse?: (response: { status: number; headers: Record<string, string> }) => Promise<void>;
	/** P40d (pi provider_stream_event): each parsed stream event, before it is converted. */
	onStreamEvent?: (data: unknown) => void;
}

/**
 * A transport that may honor ProviderRequest's fields (the four built-in protocols do, and say so).
 * Interchangeable with the kernel's ChatTransport: the extra request fields are optional.
 */
export type ProviderTransport = ((request: ProviderRequest) => AsyncGenerator<ChatStreamEvent>) & {
	provider?: string;
	api?: string;
	/** The transport applies ProviderRequest.headers; required before before_provider_headers handlers may run (P23d). */
	supportsHeaders?: boolean;
	/** The transport calls onPayload / onResponse / onStreamEvent (P40d); required before those handlers may run. */
	supportsProviderEvents?: boolean;
};

export interface ProviderEvents {
	/** Defines the four events (P71 defineEvent, names unchanged). Load it into the agent's registry. */
	readonly extension: Extension;
	/**
	 * The agent's transport with the four events bridged: for each request, before_provider_headers
	 * handlers build the header changes, the other handlers become onPayload/onResponse/onStreamEvent.
	 * `context` builds the agent's extension context (handlers get it). No handlers: the request
	 * passes through untouched. Whatever the transport throws comes out as it was thrown (its
	 * failureInfo, P76, is what retries and compaction read).
	 */
	wrap(transport: ChatTransport, context: () => ExtensionContext): ChatTransport;
}

/** One event's channel (the kernel's EventChannel, typed here without the declaration merging above). */
interface Channel<E, R> {
	handlers(): readonly ((event: E, ctx: ExtensionContext) => R | undefined | Promise<R | undefined>)[];
	guarded<T>(run: () => T | Promise<T>): Promise<T | undefined>;
	notify(event: E, ctx: ExtensionContext): Promise<void>;
}

interface Channels {
	headers?: Channel<BeforeProviderHeadersEvent, undefined>;
	request?: Channel<BeforeProviderRequestEvent, BeforeProviderRequestEventResult>;
	response?: Channel<AfterProviderResponseEvent, undefined>;
	stream?: Channel<ProviderStreamEvent, undefined>;
}

/**
 * Define one of the four events. Typed through `Channel` rather than the merged ExtensionEventMap:
 * the kernel's own test project compiles this package without seeing merges into the kernel.
 */
function define<E, R>(api: ExtensionAPI, event: string): Channel<E, R> | undefined {
	return api.defineEvent(event as EventName) as unknown as Channel<E, R> | undefined;
}

/** wrap()'s transports and what each wraps (unwrapProviderEvents). */
const wrappedBy = new WeakMap<ChatTransport, ChatTransport>();

/** A handler's or the bridge's own failure: never retried or compacted for (the kernel threw it from prompt() until P76). */
function bridgeFailure(error: unknown): TauError {
	const failure = error instanceof TauError ? error : new TauError("stream_error", toError(error).message, error);
	return annotateFailure(failure, { retryable: false, overflow: false });
}

/** The four provider events for one registry: load `extension` there, wrap the agent's transports. */
export function createProviderEvents(): ProviderEvents {
	let channels: Channels = {};
	let wrapped = false;
	const extension: Extension = (api) => {
		const headers = define<BeforeProviderHeadersEvent, undefined>(api, "before_provider_headers");
		const request = define<BeforeProviderRequestEvent, BeforeProviderRequestEventResult>(
			api,
			"before_provider_request",
		);
		const response = define<AfterProviderResponseEvent, undefined>(api, "after_provider_response");
		const stream = define<ProviderStreamEvent, undefined>(api, "provider_stream_event");
		channels = {
			...(headers ? { headers } : {}),
			...(request ? { request } : {}),
			...(response ? { response } : {}),
			...(stream ? { stream } : {}),
		};
		// A host that loaded the events but never wrapped a transport would drop them silently.
		api.on("agent_start", async () => {
			if (wrapped) return;
			const subscribed = Object.values(channels).find((channel) => channel.handlers().length > 0);
			await subscribed
				?.guarded(() => {
					throw new Error(
						"provider event handlers are registered, but the host never wrapped the agent's transport (createProviderEvents().wrap)",
					);
				})
				.catch(() => undefined);
		});
	};

	const wrap = (transport: ChatTransport, context: () => ExtensionContext): ChatTransport => {
		wrapped = true;
		const inner = transport as ProviderTransport;
		const bridged = ((request: ProviderRequest) =>
			(async function* () {
				const headerHandlers = channels.headers?.handlers() ?? [];
				const wanted = {
					request: (channels.request?.handlers().length ?? 0) > 0,
					response: (channels.response?.handlers().length ?? 0) > 0,
					stream: (channels.stream?.handlers().length ?? 0) > 0,
				};
				if (headerHandlers.length === 0 && !wanted.request && !wanted.response && !wanted.stream) {
					yield* transport(request);
					return;
				}
				const ctx = context();
				let headers: Record<string, string | null> | undefined;
				if (headerHandlers.length > 0) {
					// A transport that does not apply headers cannot honor them: an error, not a silent no-op (D15 supplement).
					if (!inner.supportsHeaders) {
						throw bridgeFailure(
							new TauError(
								"unsupported",
								"before_provider_headers handlers are registered, but the transport does not declare supportsHeaders",
							),
						);
					}
					const event: BeforeProviderHeadersEvent = { type: "before_provider_headers", headers: {} };
					try {
						for (const handler of headerHandlers) await handler(event, ctx);
					} catch (error) {
						throw bridgeFailure(error);
					}
					if (Object.keys(event.headers).length > 0) headers = event.headers;
				}
				const hooks: Pick<ProviderRequest, "onPayload" | "onResponse" | "onStreamEvent"> = {};
				if (wanted.request || wanted.response || wanted.stream) {
					if (!inner.supportsProviderEvents) {
						throw bridgeFailure(
							new TauError(
								"unsupported",
								"before_provider_request / after_provider_response / provider_stream_event handlers are registered, but the transport does not declare supportsProviderEvents",
							),
						);
					}
					const own = request;
					if (wanted.request) {
						// P40d (pi): each handler sees the payload so far; a result that is not undefined
						// replaces it. Errors propagate: they change what goes on the wire.
						hooks.onPayload = async (payload) => {
							let current = own.onPayload ? await own.onPayload(payload) : payload;
							for (const handler of channels.request?.handlers() ?? []) {
								const result = await handler({ type: "before_provider_request", payload: current }, ctx);
								if (result !== undefined) current = result;
							}
							return current;
						};
					}
					if (wanted.response) {
						hooks.onResponse = async (response) => {
							await own.onResponse?.(response);
							await channels.response?.notify({ type: "after_provider_response", ...response }, ctx);
						};
					}
					if (wanted.stream) {
						const provider = ctx.modelInfo?.provider ?? transport.provider ?? "unknown";
						const api = ctx.modelInfo?.api ?? transport.api ?? "unknown";
						const model = request.model ?? ctx.model ?? "unknown";
						// Read-only and in stream order; not awaited, errors go to the error sink (P40d).
						hooks.onStreamEvent = (data) => {
							own.onStreamEvent?.(data);
							const channel = channels.stream;
							if (!channel) return;
							const event: ProviderStreamEvent = { type: "provider_stream_event", provider, api, model, data };
							for (const handler of channel.handlers()) {
								void channel.guarded(() => handler(event, ctx)).catch(() => undefined);
							}
						};
					}
				}
				yield* transport({
					...request,
					...(headers ? { headers: { ...request.headers, ...headers } } : {}),
					...hooks,
				} as ProviderRequest);
			})()) as ProviderTransport;
		bridged.supportsHeaders = inner.supportsHeaders;
		bridged.supportsProviderEvents = inner.supportsProviderEvents;
		if (transport.provider !== undefined) bridged.provider = transport.provider;
		if (transport.api !== undefined) bridged.api = transport.api;
		wrappedBy.set(bridged, transport);
		return bridged;
	};
	return { extension, wrap };
}

/** The transport under a wrap() (or the transport itself): a child agent's requests skip the parent's handlers. */
export function unwrapProviderEvents(transport: ChatTransport): ChatTransport {
	return wrappedBy.get(transport) ?? transport;
}
