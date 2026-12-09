// The stall watchdog every protocol races its waits against (P70: moved out of the kernel's openai.ts).
import { AbortHandle, type Platform, TauError } from "@yophon/tau-kernel";

export const DEFAULT_STALL_TIMEOUT_MS = 120_000;

/**
 * Race a pending step against the stall clock. Losers are always cleaned up:
 * the sleep is aborted when the step wins, and a timed-out step's eventual
 * rejection is marked handled so it cannot become an unhandled rejection.
 * Exported for alternative transports (P16) so they share the same watchdog.
 */
export async function withStallTimeout<T>(
	step: Promise<T>,
	platform: Platform,
	stallTimeoutMs: number | undefined,
	what: string,
): Promise<T> {
	const timeoutMs = stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
	const sleep = platform.sleep;
	if (!sleep || timeoutMs <= 0) return step;
	const stallClock = new AbortHandle();
	// Mark handled: the losing branch's rejection must never surface on its own.
	const guarded = step.then(
		(value) => ({ ok: true as const, value }),
		(error) => ({ ok: false as const, error }),
	);
	const clock = sleep(timeoutMs, stallClock.signal).then(
		() => "timeout" as const,
		() => "cancelled" as const,
	);
	const winner = await Promise.race([guarded, clock]);
	if (winner === "timeout") {
		// Wording matters: "timed out" keeps this classifiable by the pi retry patterns.
		throw new TauError("timeout", `${what} timed out: no data for ${timeoutMs}ms`);
	}
	stallClock.abort();
	if (winner === "cancelled") {
		// Unreachable: the clock only reports cancelled after stallClock.abort() above.
		throw new TauError("timeout", `${what} stall clock cancelled unexpectedly`);
	}
	if (!winner.ok) throw winner.error;
	return winner.value;
}
