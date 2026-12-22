// The agent's run lifecycle (P88 split it out of agent.ts): the AgentRun handle (P83, P85a), the
// operation that holds the agent (prompt, resume, navigate) with its abort handle, and settlement —
// agent_settled once the agent is idle, with runs its handlers start held until they returned
// (pi 0.87.1 AgentSession settle; pi agent.ts subscribe for the handle's listener rules).
// P108: the loop flag belongs to the run — enterLoop() only inside a prompt or resume, and releasing
// the operation leaves the loop also when a driver threw or was stopped before exitLoop().
import { AbortHandle, abandonRun } from "./abort.ts";
import type { AgentEvent, AgentOperation, AgentRun } from "./agent-core.ts";
import { TauError, toError } from "./errors.ts";
import type { ActivityOutcome, ExtensionContext, ExtensionRegistry } from "./extensions.ts";
import type { TauAbortSignal } from "./platform.ts";

function isThenable(value: unknown): value is PromiseLike<unknown> {
	return typeof value === "object" && value !== null && "then" in value && typeof value.then === "function";
}

/**
 * Keep consuming independently of observers, without buffering a second transcript (P83).
 * P85a: a listener that throws, or returns a promise that rejects, is removed and never stops
 * the run or reaches another listener; the run does not wait for listeners. `done` settles after
 * the run ended (also by throwing) and released its signal and listeners, and after every promise
 * a listener returned has settled: it rejects with the run's error, else the first listener failure.
 */
export function startRun(
	open: (signal: TauAbortSignal) => AsyncGenerator<AgentEvent>,
	signal?: TauAbortSignal,
	report?: (error: unknown) => void,
): AgentRun {
	const handle = new AbortHandle(report);
	handle.follow(signal);
	const listeners = new Set<(event: AgentEvent) => void>();
	const pending = new Set<Promise<void>>();
	let observerError: Error | undefined;
	let closed = false;
	const fail = (listener: (event: AgentEvent) => void, error: unknown): void => {
		listeners.delete(listener);
		observerError ??= toError(error);
	};
	const publish = (event: AgentEvent): void => {
		for (const listener of [...listeners]) {
			let returned: unknown;
			try {
				returned = listener(event);
			} catch (error) {
				fail(listener, error);
				continue;
			}
			if (!isThenable(returned)) continue;
			const settled = Promise.resolve(returned).then(
				() => undefined,
				(error: unknown) => fail(listener, error),
			);
			pending.add(settled);
			void settled.then(() => pending.delete(settled));
		}
	};
	const done = (async () => {
		let runFailed = false;
		let runError: unknown;
		try {
			for await (const event of open(handle.signal)) publish(event);
		} catch (error) {
			runFailed = true;
			runError = error;
		} finally {
			closed = true;
			listeners.clear();
			handle.unfollow();
		}
		// Also when the run threw. No listener is called after close, so nothing joins `pending`
		// any more, and its promises never reject (`fail` handles that).
		await Promise.all(pending);
		if (runFailed) throw runError;
		if (observerError) throw observerError;
	})();
	return {
		done,
		subscribe(listener) {
			if (!closed) listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		abort(reason = "Aborted") {
			if (!closed) handle.abort(new TauError("aborted", reason));
		},
	};
}

/** What the lifecycle needs from its agent. */
export interface RunLifecycleHost {
	readonly extensions: ExtensionRegistry | undefined;
	extensionContext(): ExtensionContext;
	/** The agent was released: land what waited for it (messages held during a navigation). */
	released(): void;
}

/**
 * Who holds the agent and how its runs end. One operation at a time; a second one throws
 * TauError("busy") (D14: a programming error). P122: a prompt or resume that does not throw ends with
 * exactly one agent_settled, also when an input handler took the input over. One that threw settles
 * for the extensions when it had reached the turn loop, as does one whose consumer stopped early.
 * Runs started meanwhile from agent_settled handlers start once those returned.
 */
export class RunLifecycle {
	private readonly host: RunLifecycleHost;
	private current: AgentOperation | undefined;
	private active: AbortHandle | undefined;
	private streaming = false;
	/** Whether the current run reached the turn loop (one that threw before it does not settle). */
	private entered = false;
	/** True while agent_settled handlers run; runs they start wait until all returned (pi 0.87.1). */
	/** Settlements under way: a prompt started inside one may settle before it is over. */
	private settling = 0;
	private readonly deferred: (() => void)[] = [];
	/** Runs asked for while a prompt or resume holds the agent outside its loop. */
	private readonly early: (() => void)[] = [];
	/** Whether the current run left its turn loop: nothing takes queued input any more. */
	private left = false;

	constructor(host: RunLifecycleHost) {
		this.host = host;
	}

	/** The operation holding the agent, if any. */
	get operation(): AgentOperation | undefined {
		return this.current;
	}

	/** Abort signal of the operation in flight; undefined when idle. */
	get signal(): TauAbortSignal | undefined {
		return this.active?.signal;
	}

	/** Whether a prompt or resume holds the agent. */
	get running(): boolean {
		return this.current === "prompt" || this.current === "resume";
	}

	/** Whether input can be queued for that run: until it left its turn loop. */
	get takesInput(): boolean {
		return this.running && !this.left;
	}

	/**
	 * True only while the LLM turn loop is in flight — pi's isStreaming. Hooks that fire
	 * before the loop (input, before_agent_start) see false.
	 */
	get looping(): boolean {
		return this.streaming;
	}

	/** Abort whatever holds the agent; no-op when idle. */
	abort(reason: string): void {
		this.active?.abort(new TauError("aborted", reason));
	}

	/** Where what a signal's listeners throw goes. */
	private readonly reportAbort = (error: unknown): void => this.host.extensions?.reportError("abort", error);

	/** Claim the agent for one operation; a second one throws busy. A signal that cannot be followed claims nothing. */
	claim(operation: AgentOperation, signal: TauAbortSignal | undefined): AbortHandle {
		if (this.current !== undefined) {
			throw new TauError("busy", `${operation}() while ${this.current} holds the agent`);
		}
		const handle = new AbortHandle(this.reportAbort);
		handle.follow(signal);
		this.current = operation;
		this.left = false;
		this.active = handle;
		return handle;
	}

	/** Release the agent; the host lands what waited for it. No loop outlives its operation (P108). */
	release(): void {
		this.current = undefined;
		this.streaming = false;
		this.active?.unfollow();
		this.active = undefined;
		this.host.released();
	}

	/**
	 * Start a run now, or once agent_settled handlers returned if they are running. P124: asked for while
	 * a prompt or resume holds the agent outside its loop, it waits for that run: the loop, once entered,
	 * answers what asked for it; otherwise the start follows the settlement.
	 */
	startOrDefer(start: () => void): void {
		if (this.running) this.early.push(start);
		else if (this.settling) this.deferred.push(start);
		else start();
	}

	/** Every start gets its turn: what one throws is reported and stops neither the others nor the caller. */
	private startDeferred(): void {
		for (const start of this.deferred.splice(0)) {
			try {
				start();
			} catch (error) {
				this.host.extensions?.reportError("agent_settled", error);
			}
		}
	}

	/** The turn loop starts: the run will settle. P108: only a prompt or resume has a loop. */
	enterLoop(): void {
		if (!this.running) {
			throw new TauError("invalid_state", `enterLoop() outside a prompt or resume (${this.current ?? "idle"})`);
		}
		this.streaming = true;
		this.entered = true;
		this.left = false;
		this.early.length = 0;
	}

	exitLoop(): void {
		this.streaming = false;
		this.left = true;
	}

	/**
	 * One prompt or resume: hold the agent while `body` runs, release it, then settle. A run that threw
	 * in the loop (max_turns, a channel that threw before it returned a stream, a hook bug) or whose
	 * consumer stopped early still settles, without the consumer seeing agent_settled; the extensions'
	 * agent_settled carries the error. P78a: a run that ended aborted settles as aborted also when the
	 * signal never fired (the provider said so). P108: it settles once, and leaves the loop on release
	 * also when the driver never called exitLoop(). P122: a consumer that drops the generator before the
	 * run ended (break, return(), throw()) aborts it, and the driver runs to its end unheard (abandonRun).
	 * A run that throws by itself is not cancelled, and a run started with startPrompt()/startResume()
	 * has no consumer to drop it (unsubscribing is not one).
	 */
	async *run(
		operation: "prompt" | "resume",
		signal: TauAbortSignal | undefined,
		body: (signal: TauAbortSignal) => AsyncGenerator<AgentEvent, ActivityOutcome | undefined>,
	): AsyncGenerator<AgentEvent> {
		const handle = this.claim(operation, signal);
		this.host.extensions?.trace((tracer) => tracer.promptStart());
		this.entered = false;
		let finished = false;
		let dropped = false;
		let failure: Error | undefined;
		let outcome: ActivityOutcome | undefined;
		try {
			const driver = body(handle.signal);
			// Not yield*: that closes the driver before this generator learns its consumer left.
			try {
				for (let step = await driver.next(); ; step = await driver.next()) {
					if (step.done) {
						outcome = step.value;
						break;
					}
					dropped = true;
					yield step.value;
					dropped = false;
				}
			} catch (error) {
				if (!dropped) failure = toError(error);
				throw error;
			} finally {
				if (dropped) {
					await abandonRun(handle, driver).catch((error: unknown) => {
						failure = toError(error);
						throw error;
					});
				}
			}
			finished = true;
		} finally {
			this.release();
			this.deferred.push(...this.early.splice(0));
			if (!finished && (this.entered || dropped)) {
				for await (const _event of this.settle(handle.signal.aborted, failure)) {
					// The original consumer is gone. Settlement still releases deferred starts.
				}
			} else if (!finished) {
				this.host.extensions?.trace((tracer) => tracer.settled(handle.signal.aborted, failure));
				if (!this.settling) this.startDeferred();
			}
		}
		yield* this.settle(handle.signal.aborted || outcome === "aborted");
	}

	/** agent_settled once the agent is idle; runs started from its handlers go to the host afterwards. */
	private async *settle(aborted: boolean, error?: Error): AsyncGenerator<AgentEvent> {
		try {
			this.entered = false;
			this.settling++;
			try {
				await this.host.extensions?.notifyAgentSettled(aborted, this.host.extensionContext(), error);
			} finally {
				this.settling--;
			}
			yield { type: "agent_settled", aborted };
		} finally {
			if (!this.settling) this.startDeferred();
		}
	}
}
