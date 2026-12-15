import { TauError } from "./errors.ts";
import type { TauAbortSignal } from "./platform.ts";

/** Stop with TauError("aborted") once the signal fired (the agent: "Aborted"; a request: "Request aborted"). */
export function throwIfAborted(signal: TauAbortSignal | undefined, message = "Aborted"): void {
	if (signal?.aborted) throw new TauError("aborted", message);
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

	constructor() {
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
	 * results to record. The handle has no error sink to report to, so what a listener throws is
	 * dropped here (as a DOM AbortSignal keeps a listener's exception away from abort()).
	 */
	abort(reason?: unknown): void {
		if (this.aborted) return;
		this.aborted = true;
		this.reason = reason;
		try {
			this.unfollow();
		} finally {
			for (const listener of [...this.listeners]) {
				try {
					listener();
				} catch {
					// A listener's own failure; see above.
				}
			}
			this.listeners.clear();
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

	/** Release upstream listeners when the operation ends without cancellation. */
	unfollow(): void {
		for (const release of this.upstream) release();
		this.upstream.clear();
	}
}
