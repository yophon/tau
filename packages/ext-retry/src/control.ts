// Automatic retries and model fallback, outside the kernel (P76, D76). The kernel retries nothing:
// a failed attempt ends as an error message, turn_end hands this extension the error the transport
// threw (`failure`), and a turn_end handler that took the failed reply out of the context may ask
// for the turn again. This extension does what the kernel did from P23d to P75: a transient failure
// waits (exponential backoff, or the server's Retry-After) and runs again; once retries are spent a
// run nothing has answered yet moves to the next model (prepare_request routes each request). The
// order, the events and the texts are the kernel's — the backoff, budget and event shapes verbatim
// from pi's agent-session.ts (_prepareRetry, _finishCancelledRetry, the success at message_end), the
// Retry-After ceiling from pi's openai-codex-responses.ts. Register it last: its events then come
// after every other turn_end handler's output, where the kernel's came.
import type { EventChannel, Extension, ExtensionContext } from "@yophon/tau-kernel";
import {
	classifyFailure,
	DEFAULT_MAX_AGENT_RETRY_DELAY_MS,
	DEFAULT_RETRY_SETTINGS,
	type FallbackReason,
	type RetrySettings,
	retryDelayMs,
} from "@yophon/tau-providers";
import { createFallbackChain, type FallbackChain, type FallbackRoute, type FallbackSwitch } from "./routes.ts";

declare module "@yophon/tau-kernel" {
	interface ExtensionEventMap {
		auto_retry_start: { event: AutoRetryStartEvent; result: undefined };
		auto_retry_end: { event: AutoRetryEndEvent; result: undefined };
	}
}

/** Fired when an automatic retry of a failed LLM request begins its backoff (pi shape; a kernel event until P76). */
export interface AutoRetryStartEvent {
	type: "auto_retry_start";
	attempt: number;
	maxAttempts: number;
	delayMs: number;
	errorMessage: string;
}

/**
 * Fired when the retry cycle resolves: success after retries, cancellation, or exhaustion. `attempt` 0,
 * without an auto_retry_start: a first failure was not retried because the server asked for too long a wait.
 */
export interface AutoRetryEndEvent {
	type: "auto_retry_end";
	success: boolean;
	attempt: number;
	finalError?: string;
}

/** The retry events for the host, field for field the AgentEvents the kernel emitted until P76. */
export type RetryEvent = AutoRetryStartEvent | AutoRetryEndEvent;

export interface RetryOptions {
	/** Backoff knobs (default DEFAULT_RETRY_SETTINGS); enabled false: no retries, fallback still applies. */
	retry?: Partial<RetrySettings>;
	/** The models after the agent's own, in order (P54c semantics). Omitted or empty: no switching. */
	fallback?: {
		routes: readonly FallbackRoute[];
		on?: readonly FallbackReason[];
		onSwitch?: (event: FallbackSwitch) => void;
	};
	/** The retry events, in order with the agent's own (called inside the loop). */
	onEvent?: (event: RetryEvent) => void;
}

/** Retries for one agent: register `extension` in its registry (last). */
export interface Retry {
	/** Defines auto_retry_start/auto_retry_end; prepare_request, message_end, turn_start, turn_end and agent_end handlers. */
	extension: Extension;
}

const RETRY_CANCELLED = "Retry cancelled";

/**
 * Retries and model fallback for one agent. `options` may be a function, read each time it is used
 * (a host whose settings change between runs) with the context of the agent it is read for (P77a: a
 * host wraps the fallback routes' transports in that agent's provider events).
 */
export function createRetry(options: RetryOptions | ((ctx?: ExtensionContext) => RetryOptions) = {}): Retry {
	const read = (ctx?: ExtensionContext): RetryOptions => (typeof options === "function" ? options(ctx) : options);
	/** Retries of the current failure so far (pi _retryAttempt); 0 = no cycle open. */
	let attempt = 0;
	/** This run's routes, made at its first request when there are routes to switch to. */
	let chain: FallbackChain | undefined;
	let chainMade = false;
	let channels: { start?: EventChannel<"auto_retry_start">; end?: EventChannel<"auto_retry_end"> } = {};

	const emitStart = async (event: Omit<AutoRetryStartEvent, "type">, ctx: ExtensionContext): Promise<void> => {
		await channels.start?.notify({ type: "auto_retry_start", ...event }, ctx);
		read(ctx).onEvent?.({ type: "auto_retry_start", ...event });
	};
	const emitEnd = async (event: Omit<AutoRetryEndEvent, "type">, ctx: ExtensionContext): Promise<void> => {
		await channels.end?.notify({ type: "auto_retry_end", ...event }, ctx);
		read(ctx).onEvent?.({ type: "auto_retry_end", ...event });
	};
	/** Close an open cycle (pi _finishCancelledRetry when cancelled). */
	const closeCycle = async (ctx: ExtensionContext, success: boolean, finalError?: string): Promise<void> => {
		if (attempt === 0) return;
		const closed = attempt;
		attempt = 0;
		await emitEnd({ success, attempt: closed, ...(finalError !== undefined ? { finalError } : {}) }, ctx);
	};

	const extension: Extension = (api) => {
		const start = api.defineEvent("auto_retry_start");
		const end = api.defineEvent("auto_retry_end");
		channels = { ...(start ? { start } : {}), ...(end ? { end } : {}) };
		api.on("session_start", () => {
			attempt = 0;
			chain = undefined;
			chainMade = false;
		});
		// Each run starts on the agent's own model with a fresh budget (P54c: a new chain per run).
		api.on("agent_start", () => {
			attempt = 0;
			chain = undefined;
			chainMade = false;
		});
		api.on("prepare_request", (event, ctx) => {
			if (!chainMade) {
				chainMade = true;
				const fallback = read(ctx).fallback;
				if (fallback && fallback.routes.length > 0) {
					const provider = ctx.modelInfo?.provider ?? event.transport.provider ?? "unknown";
					chain = createFallbackChain(
						{ transport: event.transport, model: event.model, label: `${provider}/${event.model}` },
						fallback,
					);
				}
			}
			return chain ? { transport: chain.transport } : undefined;
		});
		// A clean response after retries closes the cycle (pi resets on success, at message_end).
		api.on("message_end", async (event, ctx) => {
			const message = event.message;
			if (message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted") {
				await closeCycle(ctx, true);
			}
			return undefined;
		});
		// An abort that landed in turn_start handlers ends the run before the retried request.
		api.on("turn_start", async (_event, ctx) => {
			if (ctx.signal?.aborted) await closeCycle(ctx, false, RETRY_CANCELLED);
		});
		api.on("agent_end", async (_event, ctx) => {
			await closeCycle(ctx, false, ctx.signal?.aborted ? RETRY_CANCELLED : undefined);
		});
		api.on("turn_end", async (event, ctx) => {
			if (event.outcome === "aborted") {
				await closeCycle(ctx, false, RETRY_CANCELLED);
				return undefined;
			}
			if (event.outcome !== "error") return undefined;
			const message = event.message;
			// Only a thrown failure is retried (as the kernel did); a transport that handed back an
			// error message with response_end closes the cycle.
			if (!event.failure) {
				await closeCycle(ctx, false, message.errorMessage);
				return undefined;
			}
			// Another handler already runs the turn again (ext-compaction's overflow recovery).
			if (event.continue) return undefined;
			const current = read(ctx);
			const settings: RetrySettings = { ...DEFAULT_RETRY_SETTINGS, ...current.retry };
			const maxDelay = settings.maxAgentDelayMs ?? DEFAULT_MAX_AGENT_RETRY_DELAY_MS;
			const verdict = classifyFailure(event.failure, message);
			const sleep = ctx.capabilities?.platform.sleep;
			const omit = ctx.appendContextEdit;
			let finalError = message.errorMessage;
			// D15: no sleep, no retry — never a busy loop. Without session writes the failed reply cannot
			// leave the context, so the turn cannot run again.
			if (verdict.retryable && settings.enabled && sleep && omit && attempt < settings.maxRetries) {
				// pi: a server asking for longer than the ceiling is not waited for.
				if (verdict.retryAfterMs !== undefined && maxDelay > 0 && verdict.retryAfterMs > maxDelay) {
					finalError = `Server requested ${Math.ceil(verdict.retryAfterMs / 1000)}s retry delay (max: ${Math.ceil(maxDelay / 1000)}s)`;
					// No cycle is open on the first failure: say why it is not waited for all the same.
					if (attempt === 0) await emitEnd({ success: false, attempt: 0, finalError }, ctx);
				} else {
					attempt++;
					const delayMs = verdict.retryAfterMs ?? retryDelayMs(settings, attempt);
					await emitStart(
						{
							attempt,
							maxAttempts: settings.maxRetries,
							delayMs,
							errorMessage: message.errorMessage ?? "Unknown error",
						},
						ctx,
					);
					// The failed attempt stays in the log and leaves the context (pi _omitRecoveryAttempt).
					await omit(event.messageEntryId, null);
					try {
						// An abort that came with auto_retry_start (a listener's) cancels before the wait.
						if (ctx.signal?.aborted) throw new Error(RETRY_CANCELLED);
						await sleep(delayMs, ctx.signal);
					} catch {
						// Aborted while waiting: the loop ends the run as aborted.
						await closeCycle(ctx, false, RETRY_CANCELLED);
					}
					return { continue: true };
				}
			}
			await closeCycle(ctx, false, finalError);
			// P54c: retries spent (or none apply); a run nothing has answered may move to the next route.
			if (!verdict.overflow && omit && chain?.fallBack(event.failure, verdict.reason)) {
				await omit(event.messageEntryId, null);
				return { continue: true };
			}
			return undefined;
		});
	};
	return { extension };
}
