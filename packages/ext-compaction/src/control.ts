// Compaction controlled from outside the kernel (P74, D74): when to compact, the summary requests,
// recording the result, recovering from a context overflow, a manual /compact and the summary of a
// branch a navigation leaves. The kernel has no compaction: this extension reads how full the
// context is at turn_start, writes compaction entries with ctx.appendCompaction, and after an
// errored turn that overflowed omits the failed reply, compacts and asks turn_end to run the turn
// again. The order, the events and the texts are what the kernel did from P40d to P73 (pi
// _runAutoCompaction, _checkCompaction, compact).
import {
	AbortHandle,
	type Agent,
	type ChatTransport,
	type CompactionResult,
	type Extension,
	type ExtensionContext,
	type TauAbortSignal,
	TauError,
	throwIfAborted,
	toError,
} from "@yophon/tau-kernel";
import {
	type Complete,
	type CompleteRequest,
	classifyFailure,
	completeText,
	DEFAULT_RETRY_SETTINGS,
	type RetrySettings,
	type SummarizationRetry,
} from "@yophon/tau-providers";
import type { BranchSummarizer } from "@yophon/tau-sessions";
import {
	type CompactionChannels,
	type CompactionReason,
	defineCompactionEvents,
	notifySessionCompact,
	notifySessionCompactFailed,
	runSessionBeforeCompact,
} from "./events.ts";
import { type Compactor, type CompactorOptions, createCompactor } from "./policy.ts";
import { type ContextSource, type ContextUsage, contextUsage } from "./usage.ts";

/**
 * What a compaction reports to the host, field for field the AgentEvents the kernel emitted until
 * P74: its outcome and its summary requests' retries.
 */
export type CompactionEvent =
	| { type: "compaction"; result: CompactionResult; reason?: CompactionReason }
	| { type: "compaction_failed"; reason: CompactionReason; errorMessage?: string; aborted: boolean }
	| {
			type: "summarization_retry_scheduled";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| { type: "summarization_retry_attempt_start"; source: "compaction"; reason: CompactionReason }
	| { type: "summarization_retry_attempt_start"; source: "branchSummary" }
	| { type: "summarization_retry_finished" };

export interface CompactionOptions extends CompactorOptions {
	/** Another policy; default pi's (createCompactor() over the options above). */
	policy?: Compactor;
	/** Compact before a turn when the policy says so (default true; settings.enabled false also turns it off). */
	auto?: boolean;
	/** The summary requests' retries (default DEFAULT_RETRY_SETTINGS; hosts pass the agent's AgentOptions.retry). */
	retry?: Partial<RetrySettings>;
	/**
	 * The compactions the agent loop runs (before a turn, a requested one, an overflow recovery), as
	 * they go: called inside the loop, in order with the agent's own events. An overflow
	 * recovery's outcome is reported when the turn is over (the next turn_start, or agent_end), as
	 * the kernel's event was. Manual compactions and branch summaries report to their own onEvent.
	 */
	onEvent?: (event: CompactionEvent) => void;
}

/** Compaction for one agent: register `extension` in its registry, call the rest from the host. */
export interface Compaction {
	/** Defines the three compaction events; turn_start, turn_end and message_end handlers. */
	extension: Extension;
	/**
	 * Compact now (was Agent.compact): undefined when there is nothing to compact; rejects with
	 * TauError("cancelled") when a session_before_compact handler cancelled, TauError("aborted") when
	 * `signal` aborted, TauError("compaction_failed") otherwise (session_compact_failed fired first),
	 * TauError("busy") when a run or navigation holds the agent. It does not hold the agent itself.
	 * `onEvent` gets what createCompaction's gets for the loop's compactions: the summary requests'
	 * retries, then `compaction` or `compaction_failed` before this settles (neither when there was
	 * nothing to compact, or the agent was busy).
	 */
	compact(
		agent: Agent,
		options?: {
			customInstructions?: string;
			reason?: "manual" | "threshold";
			signal?: TauAbortSignal;
			onEvent?: (event: CompactionEvent) => void;
		},
	): Promise<CompactionResult | undefined>;
	/** Compact before the agent's next request (was ctx.compact), reason "manual". */
	request(customInstructions?: string): void;
	/** How full the context is (was Agent.getContextUsage): the estimate, the window, this policy's reserve. */
	usage(source: ContextSource): ContextUsage;
	/** Writes branch summaries for /tree (@yophon/tau-sessions' navigate({ summarizer }), P78); undefined when the policy writes none. */
	summarizer(agent: Agent, options?: { onEvent?: (event: CompactionEvent) => void }): BranchSummarizer | undefined;
}

type Emit = (event: CompactionEvent) => void;

type Outcome =
	| { kind: "none" }
	| { kind: "done"; result: CompactionResult }
	| { kind: "failed"; errorMessage?: string; aborted: boolean; cancelledByExtension: boolean; error: Error };

const OVERFLOW_RECOVERY_FAILED =
	"Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.";

/**
 * The transport for summary requests: the agent's request path without the conversation
 * (ctx.nextRequest({ context: false }), read per request: the agent's transport — P77a: as the host
 * wrapped it, with its provider events and prices, as pi runs them for every provider call), no
 * prompt-cache write (pi 0.82.0), the agent's thinking level. A route (a summary model, P53c) has its
 * own transport (the host wraps it the same way) and model, without the agent model's thinking level.
 */
function summaryTransport(ctx: ExtensionContext, route: CompleteRequest["route"]): ChatTransport {
	return (request) =>
		(async function* () {
			if (!ctx.nextRequest) throw new TauError("unsupported", "Summary requests need an agent's context");
			const next = await ctx.nextRequest({
				context: false,
				...(route?.model !== undefined ? { model: route.model } : {}),
			});
			const { messages: _none, thinkingLevel, ...channel } = next.request;
			const inner = route?.transport ?? next.transport;
			yield* inner({
				...request,
				...channel,
				cacheRetention: "none",
				...(!route && thinkingLevel !== undefined ? { thinkingLevel } : {}),
			});
		})();
}

/**
 * The request channel a policy gets for one operation: the summary transport (or the request's
 * route), the operation's signal, retries under `retry` reported as summarization_retry_* events.
 */
function completeFor(
	ctx: ExtensionContext,
	retrySettings: Partial<RetrySettings> | undefined,
	source: { source: "compaction"; reason: CompactionReason } | { source: "branchSummary" },
	emit: Emit | undefined,
	signal: TauAbortSignal | undefined,
): Complete {
	const retry: SummarizationRetry = {
		settings: { ...DEFAULT_RETRY_SETTINGS, ...retrySettings },
		...(ctx.capabilities?.platform.sleep ? { sleep: ctx.capabilities.platform.sleep } : {}),
		...(emit
			? {
					callbacks: {
						onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) =>
							emit({ type: "summarization_retry_scheduled", attempt, maxAttempts, delayMs, errorMessage }),
						onRetryAttemptStart: () => emit({ type: "summarization_retry_attempt_start", ...source }),
						onRetryFinished: () => emit({ type: "summarization_retry_finished" }),
					},
				}
			: {}),
	};
	return (request) =>
		completeText(
			summaryTransport(ctx, request.route),
			request.systemPrompt,
			request.prompt,
			request.maxTokens,
			signal,
			{ label: request.label, retry },
		);
}

/**
 * Compaction under the agent's control flow, from outside the kernel. One per agent: it keeps that
 * agent's requested compaction and overflow state. `options` may be a function, read at each
 * compaction (a host whose settings change, the CLI's /reload) with the context of the agent it is
 * read for (P77a: a host wraps a summary model's transport in that agent's provider events).
 */
export function createCompaction(
	options: CompactionOptions | ((ctx?: ExtensionContext) => CompactionOptions) = {},
): Compaction {
	const read = typeof options === "function" ? options : () => options;
	const policyOf = (current: CompactionOptions): Compactor => current.policy ?? createCompactor(current);
	/** Custom instructions of a requested compaction ("" without), or null when none is pending. */
	let pending: string | null = null;
	/** An overflow was compacted and its turn retried; reset by a request that goes through. */
	let overflowAttempted = false;
	/** An overflow recovery's outcome, reported when its turn is over (next turn_start or agent_end). */
	let held: CompactionEvent[] = [];
	/** The events of the registry this compaction's extension was registered in. */
	let channels: CompactionChannels | undefined;

	const flushHeld = (emit: Emit | undefined): void => {
		const events = held;
		held = [];
		if (emit) for (const event of events) emit(event);
	};

	/**
	 * One compaction: never throws. Aborts are checked around every asynchronous step, and a failure
	 * — abort, extension cancel, summary error, a result whose firstKeptEntryId is off the branch —
	 * is reported as session_compact_failed and leaves the log untouched.
	 */
	const run = async (input: {
		ctx: ExtensionContext;
		reason: CompactionReason;
		customInstructions?: string;
		signal: TauAbortSignal | undefined;
		willRetry: boolean;
		emit: Emit | undefined;
		current: CompactionOptions;
		flush?: () => Promise<void>;
	}): Promise<Outcome> => {
		const { ctx, reason, customInstructions, signal, willRetry } = input;
		const policy = policyOf(input.current);
		// session_before_compact always gets a signal (pi: required); without a caller's, one that never fires.
		const hookSignal = signal ?? new AbortHandle().signal;
		let fromExtension = false;
		let cancelledByExtension = false;
		try {
			await input.flush?.();
			const path = ctx.sessionManager?.getBranch() ?? [];
			const contextWindow = ctx.modelInfo?.contextWindow;
			const preparation = policy.prepare(path, { contextWindow });
			if (preparation === undefined) return { kind: "none" };
			throwIfAborted(signal);

			const decision = await runSessionBeforeCompact(
				channels?.beforeCompact,
				{ preparation, customInstructions, reason, willRetry, signal: hookSignal },
				ctx,
			);
			if (decision.cancel) {
				cancelledByExtension = true;
				throw new TauError("cancelled", "Compaction cancelled");
			}
			throwIfAborted(signal);
			fromExtension = decision.result !== undefined;
			const result =
				decision.result ??
				(await policy.compact(preparation, {
					reason,
					customInstructions,
					signal,
					complete: completeFor(ctx, input.current.retry, { source: "compaction", reason }, input.emit, signal),
					contextWindow,
					maxOutputTokens: ctx.modelInfo?.maxOutputTokens,
				}));
			throwIfAborted(signal);
			// The result comes from a policy or a handler; a kept entry off this branch would break the projection.
			if (!path.some((entry) => entry.id === result.firstKeptEntryId)) {
				throw new TauError(
					"compaction_failed",
					`firstKeptEntryId ${result.firstKeptEntryId} is not on the current branch`,
				);
			}
			if (!ctx.appendCompaction) throw new TauError("unsupported", "Compaction needs an agent's context");
			const entry = await ctx.appendCompaction({ ...result, ...(fromExtension ? { fromHook: true } : {}) });
			// The entry's usage is priced from the host pricing; the events report it as recorded.
			if (result.usage && entry.type === "compaction" && entry.usage) result.usage = entry.usage;
			await notifySessionCompact(channels?.compact, { result, fromExtension, reason, willRetry }, ctx);
			return { kind: "done", result };
		} catch (cause) {
			const error = toError(cause);
			const aborted = signal?.aborted === true || cancelledByExtension;
			const errorMessage = aborted
				? undefined
				: `${reason === "manual" ? "Compaction" : "Auto-compaction"} failed: ${error.message}`;
			await notifySessionCompactFailed(
				channels?.compactFailed,
				{ reason, errorMessage, aborted, willRetry, fromExtension },
				ctx,
			);
			return { kind: "failed", errorMessage, aborted, cancelledByExtension, error };
		}
	};

	const outcomeEvent = (outcome: Outcome, reason: CompactionReason): CompactionEvent | undefined => {
		if (outcome.kind === "done") return { type: "compaction", result: outcome.result, reason };
		if (outcome.kind === "failed") {
			return {
				type: "compaction_failed",
				reason,
				...(outcome.errorMessage !== undefined ? { errorMessage: outcome.errorMessage } : {}),
				aborted: outcome.aborted,
			};
		}
		return undefined;
	};

	const extension: Extension = (api) => {
		channels = defineCompactionEvents(api);
		// Another session in the same registry starts clean.
		api.on("session_start", () => {
			pending = null;
			overflowAttempted = false;
			held = [];
		});
		api.on("agent_start", () => {
			overflowAttempted = false;
		});
		// A request that went through: the next overflow may be recovered again (pi).
		api.on("message_end", (event) => {
			const message = event.message;
			if (
				message.role === "assistant" &&
				message.stopReason !== "error" &&
				message.stopReason !== "length" &&
				message.stopReason !== "aborted"
			) {
				overflowAttempted = false;
			}
			return undefined;
		});
		// Before each request: a requested compaction first, then the policy's threshold (pi
		// prepareNextTurn). A failure is reported, not thrown (D14): the turn goes on uncompacted;
		// an abort ends the run when the loop checks it after turn_start.
		api.on("turn_start", async (_event, ctx) => {
			const current = read(ctx);
			flushHeld(current.onEvent);
			let reason: "manual" | "threshold" | undefined;
			let customInstructions: string | undefined;
			if (pending !== null) {
				reason = "manual";
				customInstructions = pending === "" ? undefined : pending;
				pending = null;
			} else if (
				current.auto !== false &&
				policyOf(current).shouldCompact?.(contextUsage(ctx, (window) => policyOf(current).reserveTokens?.(window)))
			) {
				reason = "threshold";
			}
			if (reason === undefined) return;
			const outcome = await run({
				ctx,
				reason,
				customInstructions,
				signal: ctx.signal,
				willRetry: false,
				emit: current.onEvent,
				current,
			});
			const event = outcomeEvent(outcome, reason);
			if (event) current.onEvent?.(event);
		});
		// Overflow recovery (P40d, pi _checkCompaction): the request ran out of context. The failed
		// attempt leaves the context (pi _omitRecoveryAttempt), the context is compacted, and the
		// turn runs again — once until a request goes through.
		api.on("turn_end", async (event, ctx) => {
			// P76: the transport's verdict when it attached one (turn_end's failure), else pi's overflow table.
			if (event.outcome !== "error" || !classifyFailure(event.failure, event.message).overflow) return undefined;
			const current = read(ctx);
			if (!overflowAttempted) {
				overflowAttempted = true;
				await ctx.appendContextEdit?.(event.messageEntryId, null);
				const outcome = await run({
					ctx,
					reason: "overflow",
					signal: ctx.signal,
					willRetry: true,
					emit: current.onEvent,
					current,
				});
				const reported = outcomeEvent(outcome, "overflow");
				if (reported) held.push(reported);
				if (outcome.kind === "done") return { continue: true };
				// Aborted: the loop ends the run as aborted when a continued turn's run was aborted.
				if (ctx.signal?.aborted) return { continue: true };
				return undefined;
			}
			held.push({
				type: "compaction_failed",
				reason: "overflow",
				errorMessage: OVERFLOW_RECOVERY_FAILED,
				aborted: false,
			});
			await notifySessionCompactFailed(
				channels?.compactFailed,
				{
					reason: "overflow",
					errorMessage: OVERFLOW_RECOVERY_FAILED,
					aborted: false,
					willRetry: false,
					fromExtension: false,
				},
				ctx,
			);
			return undefined;
		});
		api.on("agent_end", (_event, ctx) => {
			flushHeld(read(ctx).onEvent);
		});
	};

	return {
		extension,
		async compact(agent, compactOptions = {}) {
			if (!agent.isIdle) throw new TauError("busy", "compact() while a run or a navigation holds the agent");
			const ctx = agent.extensionContext();
			const current = read(ctx);
			const reason = compactOptions.reason ?? "manual";
			const outcome = await run({
				ctx,
				reason,
				customInstructions: compactOptions.customInstructions,
				signal: compactOptions.signal,
				willRetry: false,
				emit: compactOptions.onEvent,
				current,
				flush: () => agent.flush(),
			});
			const event = outcomeEvent(outcome, reason);
			if (event) compactOptions.onEvent?.(event);
			if (outcome.kind === "none") return undefined;
			if (outcome.kind === "done") return outcome.result;
			if (outcome.cancelledByExtension) throw new TauError("cancelled", "Compaction cancelled");
			if (outcome.aborted) throw new TauError("aborted", "Compaction aborted");
			throw new TauError("compaction_failed", outcome.error.message, outcome.error);
		},
		request(customInstructions) {
			pending = customInstructions ?? "";
		},
		usage(source) {
			const policy = policyOf(read());
			return contextUsage(source, (window) => policy.reserveTokens?.(window));
		},
		summarizer(agent, summarizerOptions = {}) {
			// The options as read for this agent (P77a); a stand-in without a context reads them without one.
			const current = read(agent.extensionContext?.());
			const policy = policyOf(current);
			const summarizeBranch = policy.summarizeBranch?.bind(policy);
			if (!summarizeBranch) return undefined;
			return (request) =>
				summarizeBranch({
					...request,
					complete: completeFor(
						agent.extensionContext(),
						current.retry,
						{ source: "branchSummary" },
						summarizerOptions.onEvent,
						request.signal,
					),
					contextWindow: agent.modelInfo.contextWindow,
					maxOutputTokens: agent.modelInfo.maxOutputTokens,
				});
		},
	};
}
