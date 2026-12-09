// Running one compaction (P62: split out of agent.ts), shared by Agent.compact() and the loop's
// manual, threshold and overflow compactions (pi _runAutoCompaction / compact). P67: the
// compactor (AgentOptions.compactor) prepares and summarizes; this keeps the order, the events,
// the checks and the write.
import { AbortHandle, throwIfAborted } from "./abort.ts";
import type { AgentEvent } from "./agent.ts";
import type { AgentInternals } from "./agent-internals.ts";
import type { CompactionReason, CompactionResult } from "./compactor.ts";
import { TauError, toError } from "./errors.ts";
import type { TauAbortSignal } from "./platform.ts";
import { getCurrentSystemMessage } from "./projection.ts";

export type CompactionOutcome =
	| { kind: "none" }
	| { kind: "done"; result: CompactionResult }
	| { kind: "failed"; errorMessage?: string; aborted: boolean; cancelledByExtension: boolean; error: Error };

/** What a compaction reads of the agent. */
export type CompactionRunHost = Pick<
	AgentInternals,
	| "compactor"
	| "complete"
	| "enqueueWrite"
	| "extensionContext"
	| "extensions"
	| "flushWrites"
	| "messages"
	| "modelInfo"
	| "priced"
	| "refresh"
	| "session"
>;

/**
 * The compaction itself: never throws. Aborts are checked around every asynchronous step, and a
 * failure — abort, extension cancel, summary error, a result whose firstKeptEntryId is off the
 * branch — is reported as session_compact_failed and leaves the log untouched. Without a
 * compactor there is nothing to do (callers only start one when there is a compactor).
 */
export async function runCompactionOperation(
	host: CompactionRunHost,
	customInstructions: string | undefined,
	reason: CompactionReason,
	signal: TauAbortSignal | undefined,
	onEvent?: (event: AgentEvent) => void,
	/** P40d (pi): an overflow recovery runs the turn again after this compaction. */
	willRetry = false,
): Promise<CompactionOutcome> {
	const compactor = host.compactor;
	if (!compactor) return { kind: "none" };
	const ctx = host.extensionContext();
	// session_before_compact always gets a signal (pi: required); without a caller's, one that never fires.
	const hookSignal = signal ?? new AbortHandle().signal;
	let fromExtension = false;
	let cancelledByExtension = false;
	try {
		await host.flushWrites();
		const pathEntries = await host.session.store.getPathToRoot(host.session.currentLeafId);
		const preparation = compactor.prepare(pathEntries, { contextWindow: host.modelInfo.contextWindow });
		if (preparation === undefined) return { kind: "none" };
		throwIfAborted(signal);

		const decision = host.extensions
			? await host.extensions.runSessionBeforeCompact(
					{ preparation, customInstructions, reason, willRetry, signal: hookSignal },
					ctx,
				)
			: {};
		if (decision.cancel) {
			cancelledByExtension = true;
			throw new TauError("cancelled", "Compaction cancelled");
		}
		throwIfAborted(signal);
		fromExtension = decision.result !== undefined;
		const result =
			decision.result ??
			(await compactor.compact(preparation, {
				reason,
				customInstructions,
				signal,
				complete: host.complete({ source: "compaction", reason }, onEvent, signal),
				contextWindow: host.modelInfo.contextWindow,
				maxOutputTokens: host.modelInfo.maxOutputTokens,
			}));
		throwIfAborted(signal);
		// P67: the result comes from outside the kernel (a compactor or a handler); a kept entry off
		// this branch would break the projection.
		if (!pathEntries.some((entry) => entry.id === result.firstKeptEntryId)) {
			throw new TauError(
				"compaction_failed",
				`firstKeptEntryId ${result.firstKeptEntryId} is not on the current branch`,
			);
		}
		if (result.usage) result.usage = host.priced(result.usage);

		await host.enqueueWrite(async () => {
			// The boundary checkpoints the full prompt/tool state: the system messages it
			// summarizes leave the context with it (pi CompactionEntry.systemMessage).
			const systemMessage = getCurrentSystemMessage(host.messages);
			await host.session.recordCompaction({
				...result,
				fromHook: fromExtension || undefined,
				...(systemMessage ? { systemMessage } : {}),
			});
			await host.refresh();
		});
		await host.extensions?.notifySessionCompact({ result, fromExtension, reason, willRetry }, ctx);
		return { kind: "done", result };
	} catch (cause) {
		const error = toError(cause);
		const aborted = signal?.aborted === true || cancelledByExtension;
		const errorMessage = aborted
			? undefined
			: `${reason === "manual" ? "Compaction" : "Auto-compaction"} failed: ${error.message}`;
		await host.extensions?.notifySessionCompactFailed({ reason, errorMessage, aborted, willRetry, fromExtension }, ctx);
		return { kind: "failed", errorMessage, aborted, cancelledByExtension, error };
	}
}

/** Run a compaction, yielding its progress events (summary retries) live; returns its outcome. */
export function compactWithEvents(
	host: CompactionRunHost,
	customInstructions: string | undefined,
	reason: CompactionReason,
	signal: TauAbortSignal | undefined,
	willRetry = false,
): AsyncGenerator<AgentEvent, CompactionOutcome> {
	return pumpEvents((emit) => runCompactionOperation(host, customInstructions, reason, signal, emit, willRetry));
}

/**
 * Run work that reports progress through emit, yielding those events live while
 * it runs (the generator cannot yield from inside a callback); returns its value.
 */
async function* pumpEvents<T>(work: (emit: (event: AgentEvent) => void) => Promise<T>): AsyncGenerator<AgentEvent, T> {
	const queue: AgentEvent[] = [];
	let wake: (() => void) | undefined;
	let done = false;
	let value: T | undefined;
	let failure: { error: unknown } | undefined;
	const notify = (): void => {
		wake?.();
		wake = undefined;
	};
	work((event) => {
		queue.push(event);
		notify();
	}).then(
		(result) => {
			value = result;
			done = true;
			notify();
		},
		(error: unknown) => {
			failure = { error };
			done = true;
			notify();
		},
	);
	while (!done || queue.length > 0) {
		const event = queue.shift();
		if (event) {
			yield event;
			continue;
		}
		await new Promise<void>((resolve) => {
			wake = resolve;
		});
	}
	if (failure) throw failure.error;
	return value as T;
}
