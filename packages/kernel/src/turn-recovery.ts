// What the loop does after a request failed (P62: split out of agent.ts): a retryable error waits
// and retries (pi agent-session._prepareRetry), and when retries are spent a run nothing has
// answered moves to the next model (P54c). The loop keeps the control flow: it runs the turn again
// or returns. P74 (D74): an overflow is no longer the kernel's — a turn_end handler that fixed the
// context may ask for the failed turn again (@yophon/tau-ext-compaction compacts there).
import type { AgentEvent } from "./agent.ts";
import type { AgentInternals } from "./agent-internals.ts";
import type { TauError } from "./errors.ts";
import type { ActivityOutcome, ExtensionContext } from "./extensions.ts";
import type { AssistantMessage } from "./messages.ts";
import type { TauAbortSignal } from "./platform.ts";
import { isRetryableAssistantError, retryDelayMs } from "./retry.ts";
import type { RunRouter } from "./transport.ts";

/** One run's retry bookkeeping. */
export interface RecoveryState {
	retryAttempt: number;
}

/** What recovering reads of the agent. */
export type RecoveryHost = Pick<
	AgentInternals,
	"enqueueWrite" | "extensions" | "flushWrites" | "messages" | "platform" | "refresh" | "retrySettings" | "session"
>;

/**
 * Decide what follows a failed request, whose message is already recorded. "again" runs the turn
 * again (it does not count against the turn budget); "aborted" and "error" end the run, agent_end
 * included.
 */
export async function* recoverFromFailure(
	host: RecoveryHost,
	input: {
		failed: AssistantMessage;
		failedEntryId: string;
		failure: TauError;
		recovery: RecoveryState;
		run: { turnIndex: number };
		signal: TauAbortSignal | undefined;
		ctx: ExtensionContext;
		/** The run's router (P70, AgentOptions.fallback), when the host gave one. */
		router: RunRouter | undefined;
		/** End the run early (the agent's endRun: queued input goes back, a retry cycle closes as cancelled). */
		endRun: (retryAttempt: number) => AsyncGenerator<AgentEvent>;
	},
): AsyncGenerator<AgentEvent, "again" | Exclude<ActivityOutcome, "completed">> {
	const { failed, failedEntryId, recovery, run, signal, ctx } = input;
	// The failed attempt stays in the log and leaves the context through a context_edit omission
	// (pi _omitRecoveryAttempt), so a resumed session no longer replays it.
	const omitFailed = () =>
		host.enqueueWrite(async () => {
			await host.session.appendContextEdit(failedEntryId, null);
			await host.refresh();
		});
	const retryEligible =
		failed.stopReason === "error" &&
		host.retrySettings.enabled &&
		host.platform.sleep !== undefined &&
		isRetryableAssistantError(failed);
	// Auto-retry, as in pi: exponential backoff and an abortable sleep.
	if (retryEligible && recovery.retryAttempt < host.retrySettings.maxRetries) {
		recovery.retryAttempt++;
		const delayMs = retryDelayMs(host.retrySettings, recovery.retryAttempt);
		const startEvent = {
			attempt: recovery.retryAttempt,
			maxAttempts: host.retrySettings.maxRetries,
			delayMs,
			errorMessage: failed.errorMessage ?? "Unknown error",
		};
		await host.extensions?.notifyAutoRetryStart(startEvent, ctx);
		yield { type: "auto_retry_start", ...startEvent };
		await omitFailed();
		try {
			await host.platform.sleep?.(delayMs, signal);
		} catch {
			yield* input.endRun(recovery.retryAttempt);
			return "aborted";
		}
		return "again";
	}
	if (failed.stopReason === "aborted") {
		run.turnIndex++;
		// An aborted retry closes its cycle as cancelled (pi _finishCancelledRetry).
		yield* input.endRun(recovery.retryAttempt);
		return "aborted";
	}
	if (recovery.retryAttempt > 0) {
		const endEvent = { success: false, attempt: recovery.retryAttempt, finalError: failed.errorMessage };
		await host.extensions?.notifyAutoRetryEnd(endEvent, ctx);
		yield { type: "auto_retry_end", ...endEvent };
		recovery.retryAttempt = 0;
	}
	// P54c: retries spent (or none apply); the host's router (P70) may move a run nothing has answered yet to another route.
	if (input.router?.fallBack(input.failure)) {
		await omitFailed();
		return "again";
	}
	run.turnIndex++;
	await host.flushWrites();
	await host.extensions?.notifyAgentEnd(host.messages, ctx);
	yield { type: "agent_end", messages: host.messages };
	return "error";
}
