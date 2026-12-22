/**
 * P107 (kernel-design-p106.md §1 instance.close(), §3 Draining → Closing → Closed/Degraded): the work
 * one extension instance still has running, and the order its owner closes in. A task (a subagent, a
 * scheduled job) registers before it starts and says how to cancel it; the handle it gets back ends
 * it exactly once. Closing refuses new tasks, asks every live one to cancel, waits until each one
 * confirmed its end, and only then releases the resources. Cancelling is a request: a task that was
 * told to stop still counts as running until it calls finish().
 *
 * DeepSeek DSH 0.2.2-rc.5 (dsh-agent/src/index.ts 377) takes back its active agents when an instance
 * is released; tau's ExtensionScope releases latest first. tau's choices here: the kernel has no
 * timers, so the host passes each deadline as a promise it settles when the time is up, one for
 * draining and one for releasing (§3); a deadline proves nothing was released, so after a drain
 * timeout the resources are left alone (the tasks may still be using them) and after a release
 * timeout they are reported as not known to be released; close() does not reject, every failure is
 * in its report, and the report says "closed" only when nothing at all went wrong.
 */
import { TauError, toError } from "./errors.ts";

/**
 * open: takes tasks. draining: refuses tasks, the live ones were asked to cancel. closing: they all
 * ended, dispose runs. closed: dispose completed and nothing failed. degraded: a deadline passed or
 * something failed; resources may still be held. The last two are final.
 */
export type ExtensionTasksState = "open" | "draining" | "closing" | "closed" | "degraded";

export interface ExtensionTaskHandle {
	/**
	 * The task has ended; call it once the work really stopped (in a finally). True: it ended on its
	 * own and its result may be delivered. False: it was asked to cancel (by cancel() or by close())
	 * and its result must be dropped, or it had finished before.
	 */
	finish(): boolean;
	/**
	 * Ask the task to stop: runs the cancel callback given to register(), at most once, and rethrows
	 * what it throws. The task stays registered until finish(). No effect once it finished.
	 */
	cancel(): void;
}

export interface ExtensionTasksCloseOptions {
	/**
	 * The host settles it when cancelled tasks have had long enough to end. Absent: wait for all of
	 * them. Either deadline counts as passed whether it fulfils or rejects; close() takes over its
	 * rejection (a timer the host aborts afterwards is not an unhandled rejection).
	 */
	drainDeadline?: Promise<unknown>;
	/** The host settles it when dispose has had long enough. Absent: wait for it. */
	disposeDeadline?: Promise<unknown>;
}

export interface ExtensionTasksCloseReport {
	/** "closed" exactly when errors is empty: every task confirmed its end and dispose completed. */
	state: "closed" | "degraded";
	drain: "completed" | "timeout";
	/** The tasks still running when the drain deadline passed, in registration order. */
	pending: string[];
	/**
	 * skipped: the drain timed out, so dispose was not called (the pending tasks may be using what it
	 * releases). timeout: dispose was still running at its deadline and keeps running. failed: it threw.
	 */
	dispose: "completed" | "failed" | "timeout" | "skipped";
	/** Cancel callbacks that failed, the timeouts (TauError "timeout") and the dispose failure. */
	errors: Error[];
}

interface Task {
	readonly label: string;
	cancel: (() => void) | undefined;
	cancelled: boolean;
	/** P121: who registered it (the registry passes the extension), if known. */
	readonly owner: object | undefined;
}

type DisposeOutcome = "completed" | "failed" | "timeout";

const quoted = (labels: readonly string[]) => labels.map((label) => `"${label}"`).join(", ");

function cancelFailure(label: string, cause: unknown): Error {
	return new Error(`Cancelling task "${label}" failed; it may still be running: ${toError(cause).message}`, {
		cause,
	});
}

function assertDeadline(name: string, deadline: unknown): void {
	if (deadline === undefined || typeof (deadline as { then?: unknown } | null)?.then === "function") return;
	throw new TauError(
		"invalid_options",
		`ExtensionTasks.close() ${name} must be a promise the host settles when the time is up (the kernel has no timers)`,
	);
}

/** P122: checked before the owner closes or unloads anything. */
export function assertCloseDeadlines(options: ExtensionTasksCloseOptions): void {
	assertDeadline("drainDeadline", options.drainDeadline);
	assertDeadline("disposeDeadline", options.disposeDeadline);
}

const ignore = () => {};

export class ExtensionTasks {
	private readonly live = new Set<Task>();
	private readonly failures: Error[] = [];
	private phase: ExtensionTasksState = "open";
	private closing: Promise<ExtensionTasksCloseReport> | undefined;
	private drained: (() => void) | undefined;
	/** P121: the owner register() records, set only while owned() runs its callback. */
	private owner: object | undefined;
	/** P121: cancelOwned() calls waiting for their tasks; each checks again whenever a task finishes. */
	private readonly waiters = new Set<() => void>();

	get state(): ExtensionTasksState {
		return this.phase;
	}

	/** Labels of the tasks registered and not finished, oldest first; still accurate after a timeout. */
	pending(): string[] {
		return [...this.live].map((task) => task.label);
	}

	/**
	 * Register a task before starting its work. `cancel` asks the work to stop (synchronously; a
	 * promise it returns is not awaited, its rejection is kept for the close report). The registry
	 * refuses new tasks once it was closed (stale_extension), so none arrives here after close().
	 */
	register(label: string, cancel?: () => void): ExtensionTaskHandle {
		if (typeof label !== "string" || label.trim() === "") {
			throw new TauError(
				"invalid_extension",
				"A task needs a label: it names what is still running when closing times out",
			);
		}
		if (cancel !== undefined && typeof cancel !== "function") {
			throw new TauError("invalid_extension", `The cancel callback of task "${label}" must be a function`);
		}
		const task: Task = { label, cancel, cancelled: false, owner: this.owner };
		this.live.add(task);
		return {
			finish: () => {
				if (!this.live.delete(task)) return false;
				task.cancel = undefined;
				if (this.live.size === 0) this.drained?.();
				for (const waiter of [...this.waiters]) waiter();
				return !task.cancelled;
			},
			cancel: () => {
				if (this.live.has(task)) this.askToCancel(task, (error) => this.failures.push(error));
			},
		};
	}

	/** P121: run `register` (one that calls register() synchronously) with the tasks it registers owned by `owner`. */
	owned<T>(owner: object, register: () => T): T {
		const previous = this.owner;
		this.owner = owner;
		try {
			return register();
		} finally {
			this.owner = previous;
		}
	}

	/**
	 * P121 (registry.unload): ask the live tasks whose owner `owns` accepts to cancel, latest first, and
	 * wait until they all finished or `deadline` settled. Resolves with the labels of those still running;
	 * never rejects. `cancelFailed` hears of every cancel callback that failed, also of a promise it
	 * returned that rejects later. The others are left alone. The caller has checked `deadline`
	 * (assertCloseDeadlines).
	 */
	async cancelOwned(
		owns: (owner: object) => boolean,
		cancelFailed: (error: Error) => void,
		deadline?: Promise<unknown>,
	): Promise<string[]> {
		deadline?.then(undefined, ignore);
		const tasks = [...this.live].filter((task) => task.owner !== undefined && owns(task.owner));
		for (const task of [...tasks].reverse()) this.requestCancel(task, cancelFailed);
		const left = () => tasks.filter((task) => this.live.has(task));
		if (left().length > 0) {
			await new Promise<void>((resolve) => {
				const done = () => {
					this.waiters.delete(check);
					resolve();
				};
				const check = () => {
					if (left().length === 0) done();
				};
				this.waiters.add(check);
				// A deadline that rejects has passed too.
				deadline?.then(done, done);
			});
		}
		return left().map((task) => task.label);
	}

	/**
	 * Close once; later calls return the first call's report and their arguments are ignored. In this
	 * call: new tasks are refused and every live task is asked to cancel, latest first. Then: wait
	 * until all of them finished or `drainDeadline` settled; if any is left, stop there (dispose is
	 * not called); otherwise call `dispose` and wait until it settled or `disposeDeadline` settled.
	 * Resolves with the report, also when something failed.
	 */
	close(dispose: () => unknown, options: ExtensionTasksCloseOptions = {}): Promise<ExtensionTasksCloseReport> {
		if (this.closing) return this.closing;
		if (typeof dispose !== "function") {
			throw new TauError("invalid_options", "ExtensionTasks.close() needs the function that releases the resources");
		}
		assertCloseDeadlines(options);
		// A deadline is not always waited for (nothing pending, dispose skipped): its rejection is handled here.
		options.drainDeadline?.then(undefined, ignore);
		options.disposeDeadline?.then(undefined, ignore);
		// Assigned before any callback runs, so a close() from inside a cancel callback gets this one.
		let adopt!: (report: Promise<ExtensionTasksCloseReport>) => void;
		this.closing = new Promise<ExtensionTasksCloseReport>((resolve) => {
			adopt = resolve;
		});
		adopt(this.closeNow(dispose, options));
		return this.closing;
	}

	private async closeNow(
		dispose: () => unknown,
		options: ExtensionTasksCloseOptions,
	): Promise<ExtensionTasksCloseReport> {
		this.phase = "draining";
		for (const task of [...this.live].reverse()) this.requestCancel(task, (error) => this.failures.push(error));
		await this.waitForTasks(options.drainDeadline);
		// Decided by what is still registered, not by which promise settled first.
		const pending = this.pending();
		if (pending.length > 0) {
			this.failures.push(
				new TauError(
					"timeout",
					`${pending.length} task(s) had not ended at the drain deadline after being asked to cancel: ${quoted(pending)}. They may still be using this instance's resources, so nothing was released.`,
				),
			);
			return this.report("timeout", pending, "skipped");
		}
		this.phase = "closing";
		const disposed = await this.release(dispose, options.disposeDeadline);
		if (disposed === "timeout") {
			this.failures.push(
				new TauError(
					"timeout",
					"Releasing this instance's resources had not finished at the dispose deadline; they are not known to be released.",
				),
			);
		}
		return this.report("completed", pending, disposed);
	}

	/** Ask a task to cancel; `failed` hears of a callback that threw or whose promise rejected. */
	private requestCancel(task: Task, failed: (error: Error) => void): void {
		try {
			this.askToCancel(task, failed);
		} catch (error) {
			failed(cancelFailure(task.label, error));
		}
	}

	/** Once per task; what the callback throws is the caller's, a promise it returned that rejects goes to `failed`. */
	private askToCancel(task: Task, failed: (error: Error) => void): void {
		if (task.cancelled) return;
		task.cancelled = true;
		const cancel = task.cancel;
		task.cancel = undefined;
		const result = cancel?.() as unknown;
		if (typeof (result as { then?: unknown } | null | undefined)?.then === "function") {
			(result as Promise<unknown>).then(undefined, (error: unknown) => failed(cancelFailure(task.label, error)));
		}
	}

	private waitForTasks(deadline: Promise<unknown> | undefined): Promise<void> {
		if (this.live.size === 0) return Promise.resolve();
		return new Promise<void>((resolve) => {
			this.drained = resolve;
			// A deadline that rejects has passed too.
			deadline?.then(
				() => resolve(),
				() => resolve(),
			);
		});
	}

	private release(dispose: () => unknown, deadline: Promise<unknown> | undefined): Promise<DisposeOutcome> {
		const disposal = new Promise<unknown>((resolve) => resolve(dispose())).then(
			(): DisposeOutcome => "completed",
			(error: unknown): DisposeOutcome => {
				this.failures.push(
					new Error(
						`Releasing this instance's resources failed; they are not known to be released: ${toError(error).message}`,
						{ cause: error },
					),
				);
				return "failed";
			},
		);
		if (!deadline) return disposal;
		const timeout = (): DisposeOutcome => "timeout";
		return Promise.race([disposal, deadline.then(timeout, timeout)]);
	}

	private report(
		drain: ExtensionTasksCloseReport["drain"],
		pending: string[],
		dispose: ExtensionTasksCloseReport["dispose"],
	): ExtensionTasksCloseReport {
		const errors = [...this.failures];
		const state = errors.length === 0 ? "closed" : "degraded";
		this.phase = state;
		return { state, drain, pending, dispose, errors };
	}
}
