// Scheduling primitives of a tool batch (P84; P88 split them out of tool-batch.ts): the host's
// limits, execution slots, the cooperative timeout and the bounded progress relay (P85a).
// ToolBatchRunner decides when each primitive applies; nothing here knows about hooks or the log.
// The relay follows pi agent-loop.ts executePreparedToolCall (each update notifies on its own,
// execution waits for every notification before tool_execution_end) and adds tau's bound.
import { AbortHandle } from "./abort.ts";
import { TauError } from "./errors.ts";
import type { Platform, TauAbortSignal } from "./platform.ts";
import type { ToolUpdateStream } from "./tools.ts";

/**
 * Host limits on tool execution (P84, AgentOptions.toolScheduling). Every field is
 * optional; leaving one out keeps the pre-P84 behavior for it.
 */
export interface ToolScheduling {
	/**
	 * Most top-level calls of one parallel batch executing at once (a positive integer).
	 * Calls past the cap wait in source order. Nested calls (ctx.executeTool) are not
	 * scheduled: they run under the slot their parent holds and never wait for one.
	 */
	maxConcurrency?: number;
	/**
	 * Mutual-exclusion key of a call of a parallel batch, from the tool name and the final
	 * arguments (after tool_call rewrites and validation). Calls sharing a key run one at a
	 * time in source order; calls with different keys, or none (`undefined`), run in parallel.
	 * Throwing or returning a non-string fails that call before tool_execution_start.
	 */
	resourceKey?: (toolName: string, args: Readonly<Record<string, unknown>>) => string | undefined;
	/**
	 * Cooperative timeout of each tool execution, nested calls included, in milliseconds
	 * (positive, finite). When it elapses the call's own signal aborts with a
	 * TauError("timeout") — the run's signal is untouched — and, once the tool exits, its
	 * result becomes an error. A tool that ignores its signal keeps its slot and resource key
	 * until it exits. Needs Platform.sleep.
	 */
	timeoutMs?: number;
	/**
	 * Bound on unread progress (a positive integer). One batch keeps at most this many
	 * tool_update events its consumer has not read, dropping the oldest. P85a: each call's
	 * tool_execution_update hooks then run one update at a time, with at most this many
	 * updates waiting behind the one in flight; newer progress coalesces the oldest waiting
	 * away, so a slow hook sees the latest progress, not every update. Tool results,
	 * tool_execution_end and tool_result hooks are never dropped and follow the last
	 * progress notification.
	 */
	maxPendingUpdates?: number;
}

function invalidScheduling(message: string): TauError {
	return new TauError("invalid_options", `toolScheduling: ${message}`);
}

function isPositiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/** Check a host's ToolScheduling (JS callers get past the types) and snapshot it. */
export function validateScheduling(
	scheduling: unknown,
	platform: Pick<Platform, "sleep"> | undefined,
): ToolScheduling | undefined {
	if (scheduling === undefined) return undefined;
	if (scheduling === null || typeof scheduling !== "object") throw invalidScheduling("expected an object");
	const { maxConcurrency, resourceKey, timeoutMs, maxPendingUpdates } = scheduling as Record<string, unknown>;
	if (maxConcurrency !== undefined && !isPositiveInteger(maxConcurrency)) {
		throw invalidScheduling(`maxConcurrency must be a positive integer, got ${String(maxConcurrency)}`);
	}
	if (resourceKey !== undefined && typeof resourceKey !== "function") {
		throw invalidScheduling("resourceKey must be a function");
	}
	if (timeoutMs !== undefined) {
		if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
			throw invalidScheduling(`timeoutMs must be a positive finite number, got ${String(timeoutMs)}`);
		}
		if (typeof platform?.sleep !== "function") {
			throw invalidScheduling("timeoutMs needs Platform.sleep, which this platform does not provide");
		}
	}
	if (maxPendingUpdates !== undefined && !isPositiveInteger(maxPendingUpdates)) {
		throw invalidScheduling(`maxPendingUpdates must be a positive integer, got ${String(maxPendingUpdates)}`);
	}
	return {
		...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
		...(resourceKey !== undefined ? { resourceKey: resourceKey as ToolScheduling["resourceKey"] } : {}),
		...(timeoutMs !== undefined ? { timeoutMs } : {}),
		...(maxPendingUpdates !== undefined ? { maxPendingUpdates } : {}),
	};
}

/** Queue an item, dropping the oldest unread ones beyond `max` (P84 maxPendingUpdates). */
export function pushBounded<T>(queue: T[], item: T, max: number | undefined): void {
	if (max !== undefined) while (queue.length >= max) queue.shift();
	queue.push(item);
}

/** One progress report of a running tool. */
export interface ToolUpdate {
	partialOutput: string;
	stream?: ToolUpdateStream;
}

/**
 * One call's progress on its way out (P85a): each update goes through `notify` (the
 * tool_execution_update hooks), then to `deliver`. Without extensions an update is delivered
 * at once, synchronously, as before. Unbounded (`max` undefined) every update notifies at
 * once, as pi does; bounded, one notification is in flight and at most `max` updates wait,
 * the oldest waiting dropped first. A failing notification or delivery never becomes an
 * unhandled rejection: the first failure is rethrown by close().
 */
export class ProgressRelay {
	private readonly notify: ((update: ToolUpdate) => Promise<void>) | undefined;
	private readonly deliver: ((update: ToolUpdate) => void) | undefined;
	private readonly max: number | undefined;
	private readonly waiting: ToolUpdate[] = [];
	private open = true;
	private inFlight = 0;
	private failure: { error: unknown } | undefined;
	private drained: (() => void) | undefined;

	constructor(
		notify: ((update: ToolUpdate) => Promise<void>) | undefined,
		deliver: ((update: ToolUpdate) => void) | undefined,
		max: number | undefined,
	) {
		this.notify = notify;
		this.deliver = deliver;
		this.max = max;
	}

	/** A tool reported progress; ignored once closed (pi acceptingUpdates). */
	push(update: ToolUpdate): void {
		if (!this.open) return;
		if (!this.notify) {
			this.deliver?.(update);
			return;
		}
		if (this.max === undefined || this.inFlight === 0) this.dispatch(this.notify, update);
		else pushBounded(this.waiting, update, this.max);
	}

	/** Stop accepting updates, wait for every accepted one, rethrow the first failure. */
	async close(): Promise<void> {
		this.open = false;
		while (this.inFlight > 0) {
			await new Promise<void>((resolve) => {
				this.drained = resolve;
			});
		}
		if (this.failure) throw this.failure.error;
	}

	private dispatch(notify: (update: ToolUpdate) => Promise<void>, update: ToolUpdate): void {
		this.inFlight++;
		let notified: Promise<void>;
		try {
			notified = notify(update);
		} catch (error) {
			notified = Promise.reject(error);
		}
		notified
			.then(() => this.deliver?.(update))
			.then(undefined, (error: unknown) => {
				this.failure ??= { error };
			})
			.then(() => {
				this.inFlight--;
				const next = this.waiting.shift();
				if (next) this.dispatch(notify, next);
				else if (this.inFlight === 0) {
					const drained = this.drained;
					this.drained = undefined;
					drained?.();
				}
			});
	}
}

interface SlotWaiter {
	key: string | undefined;
	/** Start executing; call `release` once the execution settled. */
	start(release: () => void): void;
	/** The run aborted while this call waited: settle it without a slot. */
	cancel(): void;
}

/**
 * Execution slots of one parallel batch (P84): at most `max` running, one holder per
 * resource key. A freed slot goes to the earliest waiter that can run, so a call blocked
 * on its key does not hold back calls with other keys, while calls sharing a key keep
 * their source order. Aborting the run settles every waiter at once.
 */
export class ToolSlots {
	private readonly max: number;
	private readonly signal: TauAbortSignal | undefined;
	private running = 0;
	private readonly held = new Set<string>();
	private readonly waiting: SlotWaiter[] = [];
	private readonly onAbort = (): void => {
		for (const waiter of this.waiting.splice(0)) waiter.cancel();
	};

	constructor(max: number, signal: TauAbortSignal | undefined) {
		this.max = max;
		this.signal = signal;
		signal?.addEventListener("abort", this.onAbort, { once: true });
	}

	enqueue(waiter: SlotWaiter): void {
		if (this.signal?.aborted) {
			waiter.cancel();
			return;
		}
		this.waiting.push(waiter);
		this.pump();
	}

	/** Drop the run-signal listener once nothing runs or waits any more. */
	dispose(): void {
		this.signal?.removeEventListener("abort", this.onAbort);
	}

	private pump(): void {
		let index = 0;
		while (index < this.waiting.length && this.running < this.max) {
			const waiter = this.waiting[index];
			if (waiter.key !== undefined && this.held.has(waiter.key)) {
				index++;
				continue;
			}
			this.waiting.splice(index, 1);
			this.running++;
			if (waiter.key !== undefined) this.held.add(waiter.key);
			let released = false;
			waiter.start(() => {
				if (released) return;
				released = true;
				this.running--;
				if (waiter.key !== undefined) this.held.delete(waiter.key);
				this.pump();
			});
		}
	}
}

/**
 * Cooperative timeout of one execution (P84): the call runs on its own signal, which
 * follows the run's signal and also aborts when Platform.sleep elapses. `finish()`
 * cancels the timer and removes the run-signal listener.
 */
export class CallTimeout {
	readonly signal: TauAbortSignal;
	private readonly call = new AbortHandle();
	private readonly timer = new AbortHandle();
	private readonly upstream: TauAbortSignal | undefined;
	private timedOut = false;
	private finished = false;
	private readonly onUpstreamAbort = (): void => {
		this.call.abort(this.upstream?.reason);
	};

	constructor(ms: number, message: string, upstream: TauAbortSignal | undefined, platform: Pick<Platform, "sleep">) {
		this.signal = this.call.signal;
		this.upstream = upstream;
		if (upstream?.aborted) {
			this.call.abort(upstream.reason);
			return;
		}
		upstream?.addEventListener("abort", this.onUpstreamAbort, { once: true });
		let elapsed: Promise<void>;
		try {
			elapsed = platform.sleep?.(ms, this.timer.signal) ?? Promise.reject(new Error("Platform.sleep is missing"));
		} catch (cause) {
			elapsed = Promise.reject(cause);
		}
		elapsed.then(
			() => {
				if (this.finished || this.call.isAborted) return;
				this.timedOut = true;
				this.call.abort(new TauError("timeout", message));
			},
			() => {
				// Cancelled by finish(), or a platform whose sleep failed: no timeout.
			},
		);
	}

	/** The execution settled: release the timer and listener; true when it had timed out. */
	finish(): boolean {
		this.finished = true;
		this.timer.abort();
		this.upstream?.removeEventListener("abort", this.onUpstreamAbort);
		return this.timedOut;
	}
}
