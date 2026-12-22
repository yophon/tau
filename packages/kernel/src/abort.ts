import { TauError } from "./errors.ts";
import type { TauAbortSignal } from "./platform.ts";

/** Stop with TauError("aborted") once the signal fired (the agent: "Aborted"; a request: "Request aborted"). */
export function throwIfAborted(signal: TauAbortSignal | undefined, message = "Aborted"): void {
	if (signal?.aborted) throw new TauError("aborted", message);
}

/** Signals of runs whose consumer stopped iterating (P122). */
const abandoned = new WeakSet<TauAbortSignal>();

/** Whether nobody reads this run's events any more: a stream is closed instead of read on. */
export function consumerLeft(signal: TauAbortSignal): boolean {
	return abandoned.has(signal);
}

/**
 * P122: leaving a run early (break, return(), throw()) is abort() with nobody listening: the run is
 * cancelled and its driver pulled to its end, so the reply being streamed is recorded as aborted, the
 * batch in flight gets its results, and turn_end and agent_end run as after any abort. A driver (a host's
 * own) that streams text on after the abort does not follow it and is closed where it stands.
 */
export async function abandonRun(
	handle: AbortHandle,
	driver: AsyncGenerator<{ type: string }, unknown>,
): Promise<void> {
	abandoned.add(handle.signal);
	try {
		handle.abort(new TauError("aborted", "The run's consumer stopped iterating"));
	} finally {
		for (let step = await driver.next(); !step.done; step = await driver.next())
			if (step.value.type.endsWith("_delta")) await driver.return(undefined);
	}
}

/**
 * Pure-ES abort handle over the structural TauAbortSignal. The kernel cannot
 * assume AbortController exists (bare engines), so it grows its own minimal
 * one: `signal` satisfies TauAbortSignal, `abort()` fires it, `follow()`
 * bridges an upstream host signal in (one-way propagation).
 */
export class AbortHandle {
	readonly signal: TauAbortSignal;
	private aborted = false;
	private reason: unknown;
	private readonly listeners = new Set<() => void>();
	private readonly upstream = new Set<() => void>();
	private readonly onError: ((error: unknown) => void) | undefined;

	/** `onError` gets what a listener or an upstream signal throws while aborting or letting go; without it, that is dropped. */
	constructor(onError?: (error: unknown) => void) {
		this.onError = onError;
		const self = this;
		this.signal = {
			get aborted() {
				return self.aborted;
			},
			get reason() {
				return self.reason;
			},
			addEventListener: (_type, listener) => {
				if (self.aborted) listener();
				else self.listeners.add(listener);
			},
			removeEventListener: (_type, listener) => {
				self.listeners.delete(listener);
			},
		};
	}

	get isAborted(): boolean {
		return this.aborted;
	}

	/**
	 * P114: every listener hears the abort. One that throws stops neither the others nor the caller —
	 * cancelling is how a run lets go of what it holds, and the caller still has a driver to close and
	 * results to record. What a listener throws goes to `onError` (P124), never to the caller.
	 */
	abort(reason?: unknown): void {
		if (this.aborted) return;
		this.aborted = true;
		this.reason = reason;
		this.unfollow();
		for (const listener of [...this.listeners]) this.guarded(listener);
		this.listeners.clear();
	}

	private guarded(run: () => void): void {
		try {
			run();
		} catch (error) {
			this.onError?.(error);
		}
	}

	/** Propagate aborts from an upstream (host) signal into this handle. */
	follow(upstream: TauAbortSignal | undefined): void {
		if (!upstream || this.aborted) return;
		if (upstream.aborted) {
			this.abort(upstream.reason);
			return;
		}
		const propagate = () => this.abort(upstream.reason);
		this.upstream.add(() => upstream.removeEventListener("abort", propagate));
		upstream.addEventListener("abort", propagate, { once: true });
	}

	/** Release upstream listeners when the operation ends without cancellation; one that throws keeps none of the others. */
	unfollow(): void {
		for (const release of this.upstream) this.guarded(release);
		this.upstream.clear();
	}
}
