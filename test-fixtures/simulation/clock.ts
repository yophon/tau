// P127: virtual time. Every wait of a simulated run is a timer here, and time only moves when nothing
// else can: once the microtasks have run dry, the earliest timer fires. Nothing waits for real, and
// the order depends on the seed alone.
import { type TauAbortSignal, TauError } from "@yophon/tau-kernel";

interface Timer {
	at: number;
	order: number;
	owner: object;
	what: string;
	fire: () => void;
}

/** The run cannot go on: it is waiting for something that no timer will bring. */
export class DeadlockError extends Error {}

export class VirtualClock {
	now: number;
	private order = 0;
	private timers: Timer[] = [];

	constructor(start: number) {
		this.now = start;
	}

	/** Run `fire` after `ms`. Returns the way to call it off. */
	after(owner: object, ms: number, what: string, fire: () => void): () => void {
		const timer: Timer = { at: this.now + ms, order: this.order++, owner, what, fire };
		this.timers.push(timer);
		return () => {
			this.timers = this.timers.filter((other) => other !== timer);
		};
	}

	/** Platform.sleep over this clock. */
	sleep(owner: object, ms: number, signal?: TauAbortSignal): Promise<void> {
		return new Promise((resolve, reject) => {
			const fail = (): void => {
				cancel();
				reject(new TauError("aborted", "Sleep aborted"));
			};
			const cancel = this.after(owner, ms, "platform.sleep", () => {
				signal?.removeEventListener("abort", fail);
				resolve();
			});
			if (signal?.aborted) fail();
			else signal?.addEventListener("abort", fail, { once: true });
		});
	}

	/** What `owner` still waits for. */
	pending(owner: object): string[] {
		return this.timers.filter((timer) => timer.owner === owner).map((timer) => timer.what);
	}

	/** Forget every timer of `owner` (its process is gone). */
	drop(owner: object): void {
		this.timers = this.timers.filter((timer) => timer.owner !== owner);
	}

	/** Let everything that can run now run. */
	settle(): Promise<void> {
		return new Promise((resolve) => setImmediate(resolve));
	}

	/** Move time forward until `work` settles. */
	async drive<T>(work: Promise<T>): Promise<T> {
		let settled = false;
		const mark = (): void => {
			settled = true;
		};
		work.then(mark, mark);
		for (let steps = 0; ; steps++) {
			await this.settle();
			if (settled) return work;
			if (steps > 200_000) throw new DeadlockError("The run goes on without end");
			let next = this.timers[0];
			if (!next) throw new DeadlockError("The run waits for something that never comes");
			for (const timer of this.timers) {
				if (timer.at < next.at || (timer.at === next.at && timer.order < next.order)) next = timer;
			}
			const due = next;
			this.timers = this.timers.filter((timer) => timer !== due);
			this.now = Math.max(this.now, due.at);
			due.fire();
		}
	}

	/** Run `body` with Date reading this clock: message timestamps and entry ids repeat with the seed. */
	async withDate<T>(body: () => Promise<T>): Promise<T> {
		const real = globalThis.Date;
		const clock = this;
		class VirtualDate extends real {
			constructor(...args: [] | [string | number | Date]) {
				if (args.length === 0) super(clock.now);
				else super(args[0]);
			}
			static override now(): number {
				return clock.now;
			}
		}
		globalThis.Date = VirtualDate as DateConstructor;
		try {
			return await body();
		} finally {
			globalThis.Date = real;
		}
	}
}
