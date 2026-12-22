// Opt-in in-process tracing (P86). The settled-span shape follows pi's telemetry StoredSpan
// (pi packages/telemetry/src/index.ts: id, traceId, parentId, name, start/end, attributes, status).
// Deviations: no startSpan(callback) context propagation — the registry reports lifecycle points to
// one tracer per agent, so there is no async or global context; only error codes/names are kept
// (pi records error.message, which can carry paths and arguments), and only codes/names from a fixed
// list (a code or name is a writable string too); no metrics, links or storage.

import type { FileErrorCode, SessionErrorCode, ShellErrorCode, TauErrorCode } from "./errors.ts";
import type { ActivityOutcome, TurnEndEvent } from "./extension-events.ts";
import type { AssistantMessage } from "./messages.ts";
import type { ChatStreamEvent, ChatTransport, TransportRequest } from "./transport.ts";

export type TraceSpanKind = "prompt" | "run" | "turn" | "model_request" | "tool" | "extension";

/**
 * How a span ended: `cancelled` covers aborts and consumers that stopped early; `incomplete` is a
 * span whose own end was never observed, closed by its parent's end or by close().
 */
export type TraceOutcome = "ok" | "error" | "cancelled" | "incomplete";

/** Low-cardinality values only: never arguments, prompts, results, credentials or error messages. */
export type TraceAttributes = Readonly<Record<string, string | number | boolean>>;

/** A finished span, handed to the sink once. */
export interface TraceSpan {
	traceId: string;
	spanId: string;
	parentSpanId?: string;
	kind: TraceSpanKind;
	name: string;
	startTime: number;
	endTime: number;
	durationMs: number;
	outcome: TraceOutcome;
	/**
	 * The error's `code` if it is a kernel error code (TauError, FileError, SessionError, ShellError),
	 * else its `name` if it is a built-in or kernel error class name, else "unknown"; never its message.
	 */
	errorCode?: string;
	attributes: TraceAttributes;
}

/** Receives finished spans. Throwing or rejecting is swallowed: tracing never affects the agent. */
export type TraceSink = (span: TraceSpan) => void | PromiseLike<void>;

export interface TracerOptions {
	sink: TraceSink;
	/** Clock in milliseconds. Default: Date.now. */
	now?: () => number;
	/** Span and trace ids. Default: a per-tracer counter ("t1", "t2", …); pass e.g. uuidv7 for ids unique across tracers. */
	newId?: () => string;
}

/**
 * What ExtensionRegistry reports to an attached tracer (setTracer). The registry guards every call:
 * a tracer that throws is ignored.
 */
export interface RegistryTracer {
	/** A prompt or resume took the agent; its input handlers run next (P124). */
	promptStart(): void;
	agentStart(): void;
	/**
	 * `aborted`: the run's signal had fired, so the run is cancelled whatever its turns did. `failed`:
	 * an error is about to leave prompt() (P122).
	 */
	agentEnd(aborted?: boolean, failed?: boolean): void;
	beforeSettle(outcome: ActivityOutcome): void;
	/** The prompt is over; `error` is what left it before its loop ran. */
	settled(aborted: boolean, error?: Error): void;
	turnStart(turnIndex: number): void;
	turnEnd(event: Pick<TurnEndEvent, "outcome" | "failure" | "toolResults">): void;
	toolStart(call: { toolCallId: string; toolName: string; parentToolCallId?: string }): void;
	toolExecuted(toolCallId: string, durationMs?: number): void;
	toolEnd(toolCallId: string, outcome: TraceOutcome, options?: { blocked?: boolean; error?: unknown }): void;
	/** Wrap one request's transport: the span lasts until its stream is consumed, fails or is returned. */
	request(transport: ChatTransport, model: string, turnIndex: number): ChatTransport;
	/** One handler invocation starts; call the result when it settled (with the failure, if any). */
	handler(extension: string, event: string, payload: unknown): (failure?: { error: unknown }) => void;
	shutdown(): void;
}

export interface Tracer extends RegistryTracer {
	/** Hand every still-open span to the sink as incomplete (host teardown). */
	close(): void;
}

interface OpenSpan {
	traceId: string;
	spanId: string;
	parentSpanId?: string;
	kind: TraceSpanKind;
	name: string;
	startTime: number;
	attributes: Record<string, string | number | boolean>;
}

/** Create a tracer; attach it with `registry.setTracer(tracer)`. Nothing is traced until then. */
export function createTracer(options: TracerOptions): Tracer {
	return new SpanTracer(options);
}

/** Every kernel error code; the Record type makes tsc flag a code added in errors.ts but missing here. */
const KERNEL_CODES: Readonly<Record<TauErrorCode | FileErrorCode | SessionErrorCode | ShellErrorCode, true>> = {
	platform_missing: true,
	http_error: true,
	network_error: true,
	stream_error: true,
	timeout: true,
	aborted: true,
	max_turns: true,
	no_host: true,
	no_session: true,
	busy: true,
	not_running: true,
	unsupported: true,
	cancelled: true,
	compaction_failed: true,
	invalid_response: true,
	invalid_tool: true,
	invalid_options: true,
	invalid_extension: true,
	stale_extension: true,
	invalid_state: true,
	not_found: true,
	permission_denied: true,
	is_directory: true,
	not_directory: true,
	invalid: true,
	unknown: true,
	invalid_session: true,
	invalid_entry: true,
	invalid_fork_target: true,
	spawn_error: true,
};
const SAFE_CODES = new Set(Object.keys(KERNEL_CODES));
const SAFE_NAMES = new Set([
	"Error",
	"TypeError",
	"RangeError",
	"SyntaxError",
	"ReferenceError",
	"EvalError",
	"URIError",
	"AggregateError",
	"AbortError",
	"TimeoutError",
	"TauError",
	"HttpError",
	"FileError",
	"SessionError",
	"ShellError",
]);

/** A recognized code or name, else "unknown": anything else may be a message, path or key. */
function errorCode(error: unknown): string {
	try {
		if (!(error instanceof Error)) return "unknown";
		const code: unknown = (error as { code?: unknown }).code;
		if (typeof code === "string" && SAFE_CODES.has(code)) return code;
		const name: unknown = error.name;
		return typeof name === "string" && SAFE_NAMES.has(name) ? name : "unknown";
	} catch {
		// A throwing getter or proxy: the stream wrapper must not throw something else into the agent.
		return "unknown";
	}
}

function isAbort(error: unknown): boolean {
	const code = errorCode(error);
	return code === "aborted" || code === "cancelled" || code === "AbortError";
}

function failureOutcome(error: unknown): TraceOutcome {
	return isAbort(error) ? "cancelled" : "error";
}

function activityOutcome(outcome: ActivityOutcome): TraceOutcome {
	return outcome === "completed" ? "ok" : outcome === "aborted" ? "cancelled" : "error";
}

class SpanTracer implements Tracer {
	private readonly sink: TraceSink;
	private readonly now: () => number;
	private readonly newId: () => string;
	private readonly open = new Map<string, OpenSpan>();
	private prompt: OpenSpan | undefined;
	private run: OpenSpan | undefined;
	private turn: OpenSpan | undefined;
	private modelRequest: OpenSpan | undefined;
	/** Open tool spans by tool call id. */
	private readonly tools = new Map<string, OpenSpan>();
	/** Tool calls of the current turn that got a span, so turn_end only adds the ones nobody announced. */
	private readonly seenTools = new Set<string>();
	private runs = 0;
	private runOutcome: TraceOutcome | undefined;
	private promptOutcome: TraceOutcome | undefined;

	constructor(options: TracerOptions) {
		this.sink = options.sink;
		// The host's clock and id source must not throw into the agent (the stream wrapper calls them).
		const clock = options.now ?? Date.now;
		this.now = () => {
			try {
				const time = clock();
				return typeof time === "number" ? time : 0;
			} catch {
				return 0;
			}
		};
		let next = 0;
		const fallbackId = () => `t${++next}`;
		const ids = options.newId ?? fallbackId;
		this.newId = () => {
			try {
				const id = ids();
				return typeof id === "string" ? id : fallbackId();
			} catch {
				return fallbackId();
			}
		};
	}

	private start(
		kind: TraceSpanKind,
		name: string,
		parent: OpenSpan | undefined,
		attributes: Record<string, string | number | boolean> = {},
	): OpenSpan {
		const span: OpenSpan = {
			traceId: parent?.traceId ?? this.newId(),
			spanId: this.newId(),
			...(parent ? { parentSpanId: parent.spanId } : {}),
			kind,
			name,
			startTime: this.now(),
			attributes,
		};
		this.open.set(span.spanId, span);
		return span;
	}

	/** End a span once; its open descendants end first (incomplete, or cancelled under a cancelled parent). */
	private end(span: OpenSpan | undefined, outcome: TraceOutcome, code?: string): void {
		if (!span || !this.open.has(span.spanId)) return;
		const cascade: TraceOutcome = outcome === "cancelled" ? "cancelled" : "incomplete";
		for (const child of [...this.open.values()]) {
			if (child.parentSpanId === span.spanId) this.end(child, cascade);
		}
		this.open.delete(span.spanId);
		if (this.prompt === span) this.prompt = undefined;
		if (this.run === span) this.run = undefined;
		if (this.turn === span) this.turn = undefined;
		if (this.modelRequest === span) this.modelRequest = undefined;
		if (span.kind === "tool" && this.tools.get(String(span.attributes.toolCallId)) === span) {
			this.tools.delete(String(span.attributes.toolCallId));
		}
		const endTime = this.now();
		this.emit({
			traceId: span.traceId,
			spanId: span.spanId,
			...(span.parentSpanId !== undefined ? { parentSpanId: span.parentSpanId } : {}),
			kind: span.kind,
			name: span.name,
			startTime: span.startTime,
			endTime,
			durationMs: Math.max(0, endTime - span.startTime),
			outcome,
			...(code !== undefined ? { errorCode: code } : {}),
			attributes: { ...span.attributes },
		});
	}

	private emit(span: TraceSpan): void {
		try {
			const result: unknown = this.sink(span);
			if (result && typeof (result as PromiseLike<void>).then === "function") {
				(result as PromiseLike<void>).then(undefined, () => {});
			}
		} catch {
			// A failing sink loses its span, nothing else.
		}
	}

	private innermost(): OpenSpan | undefined {
		return this.turn ?? this.run ?? this.prompt;
	}

	promptStart(): void {
		// One still open here never settled.
		this.end(this.prompt ?? this.run, "incomplete");
		this.prompt = this.start("prompt", "prompt", undefined);
		this.runs = 0;
		this.promptOutcome = undefined;
	}

	agentStart(): void {
		// A tracer attached while the prompt was already under way has not seen it start.
		if (this.run || !this.prompt) this.promptStart();
		const index = this.runs++;
		this.run = this.start("run", "run", this.prompt, { index, continuation: index > 0 });
		this.runOutcome = undefined;
	}

	agentEnd(aborted = false, failed = false): void {
		if (!this.run) return;
		if (failed) this.runOutcome = "error";
		// Only an abort or an error ends a run between turn_start and turn_end.
		if (this.turn) {
			if (!failed) this.runOutcome = "cancelled";
			this.end(this.turn, failed ? "error" : "cancelled");
		}
		// Aborted before its first turn or between turns: not what the last turn_end said.
		if (aborted) this.runOutcome = "cancelled";
		const outcome = this.runOutcome ?? "ok";
		this.promptOutcome = outcome;
		this.end(this.run, outcome);
	}

	beforeSettle(outcome: ActivityOutcome): void {
		this.promptOutcome = activityOutcome(outcome);
	}

	settled(aborted: boolean, error?: Error): void {
		const failure = error && !aborted ? failureOutcome(error) : undefined;
		const outcome = aborted ? "cancelled" : (failure ?? (this.run ? "incomplete" : (this.promptOutcome ?? "ok")));
		this.end(this.prompt ?? this.run, outcome, failure && errorCode(error));
	}

	turnStart(turnIndex: number): void {
		this.end(this.turn, "incomplete");
		this.seenTools.clear();
		this.turn = this.start("turn", "turn", this.run ?? this.prompt, { turnIndex });
	}

	turnEnd(event: Pick<TurnEndEvent, "outcome" | "failure" | "toolResults">): void {
		const turn = this.turn;
		for (const result of event.toolResults) {
			const outcome: TraceOutcome = result.isError ? "error" : "ok";
			const open = this.tools.get(result.toolCallId);
			if (open) {
				this.end(open, outcome);
			} else if (turn && !this.seenTools.has(result.toolCallId)) {
				// Never reached an extension point (unknown tool, unparsable arguments): a zero-length span.
				const { toolName, toolCallId } = result;
				this.end(this.start("tool", toolName, turn, { toolName, toolCallId, nested: false }), outcome);
			}
		}
		this.runOutcome = activityOutcome(event.outcome);
		this.end(turn, this.runOutcome, event.failure ? errorCode(event.failure) : undefined);
	}

	toolStart(call: { toolCallId: string; toolName: string; parentToolCallId?: string }): void {
		this.end(this.tools.get(call.toolCallId), "incomplete");
		const nested = call.parentToolCallId !== undefined;
		const parent = (nested ? this.tools.get(call.parentToolCallId as string) : undefined) ?? this.innermost();
		const span = this.start("tool", call.toolName, parent, {
			toolName: call.toolName,
			toolCallId: call.toolCallId,
			nested,
			...(nested ? { parentToolCallId: call.parentToolCallId as string } : {}),
		});
		this.tools.set(call.toolCallId, span);
		this.seenTools.add(call.toolCallId);
	}

	toolExecuted(toolCallId: string, durationMs?: number): void {
		const span = this.tools.get(toolCallId);
		if (span && durationMs !== undefined) span.attributes.executeMs = durationMs;
	}

	toolEnd(toolCallId: string, outcome: TraceOutcome, options: { blocked?: boolean; error?: unknown } = {}): void {
		const span = this.tools.get(toolCallId);
		if (!span) return;
		if (options.blocked) span.attributes.blocked = true;
		this.end(span, outcome, "error" in options ? errorCode(options.error) : undefined);
	}

	request(transport: ChatTransport, model: string, turnIndex: number): ChatTransport {
		const traced = ((request: TransportRequest) => {
			const span = this.start("model_request", "model_request", this.innermost(), {
				model,
				turnIndex,
				...(transport.provider !== undefined ? { provider: transport.provider } : {}),
				...(transport.api !== undefined ? { api: transport.api } : {}),
			});
			this.modelRequest = span;
			let source: AsyncGenerator<ChatStreamEvent>;
			try {
				source = transport(request);
			} catch (error) {
				this.end(span, failureOutcome(error), errorCode(error));
				throw error;
			}
			return this.consume(source, span);
		}) as ChatTransport;
		if (transport.provider !== undefined) traced.provider = transport.provider;
		if (transport.api !== undefined) traced.api = transport.api;
		return traced;
	}

	/** Pass the stream through; the span ends with how its consumption ended. */
	private async *consume(source: AsyncGenerator<ChatStreamEvent>, span: OpenSpan): AsyncGenerator<ChatStreamEvent> {
		let events = 0;
		let final: AssistantMessage | undefined;
		let drained = false;
		try {
			for await (const event of source) {
				events++;
				if (event.type === "response_end") final = event.message;
				yield event;
			}
			drained = true;
		} catch (error) {
			span.attributes.events = events;
			// A channel that fails to close after its final message: the response is complete.
			if (!final) this.end(span, failureOutcome(error), errorCode(error));
			throw error;
		} finally {
			span.attributes.events = events;
			// The agent stops pulling at response_end: once it arrived, the response is complete.
			if (!final) {
				if (drained) this.end(span, "error", "stream_error");
				else this.end(span, "cancelled");
			} else {
				span.attributes.stopReason = final.stopReason;
				if (typeof final.usage?.input === "number") span.attributes.inputTokens = final.usage.input;
				if (typeof final.usage?.output === "number") span.attributes.outputTokens = final.usage.output;
				const stop = final.stopReason;
				this.end(span, stop === "error" ? "error" : stop === "aborted" ? "cancelled" : "ok");
			}
		}
	}

	handler(extension: string, event: string, payload: unknown): (failure?: { error: unknown }) => void {
		const toolCallId = (payload as { toolCallId?: unknown } | undefined)?.toolCallId;
		const parent =
			(typeof toolCallId === "string" ? this.tools.get(toolCallId) : undefined) ??
			(event === "message_update" ? this.modelRequest : undefined) ??
			(event === "agent_start" || event === "agent_end" ? this.run : undefined) ??
			this.innermost();
		const span = this.start("extension", event, parent, { extension, event });
		return (failure) => {
			if (failure) this.end(span, failureOutcome(failure.error), errorCode(failure.error));
			else this.end(span, "ok");
		};
	}

	shutdown(): void {
		this.close();
	}

	close(): void {
		for (const span of [...this.open.values()]) {
			if (span.parentSpanId === undefined || !this.open.has(span.parentSpanId)) this.end(span, "incomplete");
		}
	}
}
