// The custom messages extensions send (P121, split out of agent-core.ts): where each one goes by the
// agent's state (pi agent-session.sendCustomMessage: nextTurn always holds; while streaming deliverAs
// picks the queue; while idle the message lands at once and triggerTurn may start a run), and, for one
// accepted through trySendMessage, the promise that settles once the log has it. Such a message's
// failed write rejects that promise and goes to the error sink; it is never held for the host's next
// flush(), as a sendMessage write is (the log's own state is unchanged by a failed append).
// P122: a message written outside a run passes message_start and message_end as one written in a run
// does. Those handlers may await session writes, so they run in this module's own queue, never in the
// log writer; whoever needs the messages written awaits idle() first.
import { logWith, recordConfirmed } from "./agent-log.ts";
import type { AgentLog } from "./agent-parts.ts";
import { TauError, toError } from "./errors.ts";
import { staleBindingError } from "./extension-scope.ts";
import type { CustomMessageInput, SendMessageOptions } from "./extensions.ts";
import type { LoopCommitter } from "./loop-commit.ts";
import type { LoopInput } from "./loop-input.ts";
import type { AgentMessage, CustomMessage } from "./messages.ts";
import type { RunLifecycle } from "./run-lifecycle.ts";

/**
 * What SessionWriter.trySendMessage did with a message. queued: the agent took it; `recorded` resolves
 * once the session log has it and rejects when it never will (the write failed, the host dropped it from
 * the queue, or the agent was replaced before it ran). switching: the host is handing the registry to
 * another agent (registry.handover) and took nothing. stale: the writer no longer belongs to the
 * registry's current agent (handed over, or the registry closed); nothing was taken.
 */
export type Delivery = { status: "queued"; recorded: Promise<void> } | { status: "switching" } | { status: "stale" };

interface Pending {
	resolve(): void;
	reject(error: Error): void;
	/** Taken out of a queue by the host (clearQueue): dropped unless the host writes it before the next operation. */
	released: boolean;
}

export interface MessageDeliveryHost {
	readonly input: LoopInput;
	readonly lifecycle: RunLifecycle;
	readonly log: AgentLog;
	/** Write one message through the hooks (LoopCommitter.commitMessageWithId, with the agent's context). */
	commit(message: CustomMessage, stored: () => void): ReturnType<LoopCommitter["commitMessageWithId"]>;
	/** Whether an extension handles message_start or message_end; without one a write needs no queue of its own. */
	hooked(): boolean;
	/** False once another agent bound the registry (undefined: no registry). */
	current(): boolean | undefined;
	/** The host's resumeTurn, through this agent's binding. */
	resumeTurn(): (() => void) | undefined;
	report(event: string, error: Error): void;
}

const ignore = () => {};

export class MessageDelivery {
	private readonly host: MessageDeliveryHost;
	private readonly pending = new Map<AgentMessage, Pending>();
	/** Sent while a navigation holds the agent; appended when it ends. */
	private readonly held: { message: CustomMessage; triggerTurn: boolean }[] = [];
	/** Messages being written outside a run, one after the other; undefined when there are none. */
	private writing: Promise<void> | undefined;

	constructor(host: MessageDeliveryHost) {
		this.host = host;
	}

	/** sendMessage: write, queue or hold `input`; a background write's failure is the log's to rethrow. */
	send(input: CustomMessageInput, options: SendMessageOptions | undefined): void {
		this.route(customMessage(input), options, false);
	}

	/** trySendMessage: as send(), with the message's own promise of being recorded. */
	trySend(input: CustomMessageInput, options: SendMessageOptions | undefined): Delivery {
		const message = customMessage(input);
		const recorded = new Promise<void>((resolve, reject) => {
			this.pending.set(message, { resolve, reject, released: false });
		});
		// Reported to the error sink; an extension that never awaits it gets no unhandled rejection.
		recorded.catch(ignore);
		try {
			this.route(message, options, true);
		} catch (error) {
			this.pending.delete(message);
			throw error;
		}
		return { status: "queued", recorded };
	}

	private route(message: CustomMessage, options: SendMessageOptions | undefined, tracked: boolean): void {
		const { input, lifecycle } = this.host;
		if (options?.deliverAs === "nextTurn") {
			input.holdForNextTurn(message);
			return;
		}
		if (lifecycle.looping) {
			// Streaming with triggerTurn:false must not steer: it lands after the current
			// turn_end without asking for a request (pi 0.84.2/0.84.4).
			if (options?.triggerTurn === false) input.holdAfterTurn(message);
			else if (options?.deliverAs === "followUp") input.followUp.enqueue(message);
			else input.steering.enqueue(message);
			return;
		}
		if (!tracked) logWith(this.host.log, "background");
		// A navigation is moving the leaf: append once it ends, so the message lands on the
		// resulting path instead of an abandoned one.
		if (lifecycle.operation === "navigate") {
			this.held.push({ message, triggerTurn: options?.triggerTurn === true });
			return;
		}
		this.write(message);
		if (options?.triggerTurn) {
			const resume = this.host.resumeTurn();
			if (resume) lifecycle.startOrDefer(resume);
			else this.host.report(tracked ? "trySendMessage" : "sendMessage", noResumeTurn());
		}
	}

	/** Append one message outside a run: a tracked one settles by its own write, others are background writes. */
	private write(message: CustomMessage): void {
		const { log } = this.host;
		const previous = this.writing;
		const tracked = this.pending.has(message);
		if (!previous && !this.host.hooked()) {
			// The log's own promise, so its next flushWrites() knows of a failure.
			if (tracked) void this.settle(message, (stored) => recordConfirmed(log, message, stored));
			else logWith(log, "background").background(log.record(message));
			return;
		}
		const commit = (stored: () => void): Promise<unknown> =>
			Promise.resolve(previous).then(() => this.host.commit(message, stored));
		const written = tracked ? this.settle(message, commit) : commit(ignore);
		if (!tracked) logWith(log, "background").background(written);
		const done: Promise<void> = written.then(ignore, ignore).then(() => {
			if (this.writing === done) this.writing = undefined;
		});
		this.writing = done;
	}

	/** Wait until every message sent outside a run is written (or failed: the log keeps a background failure). */
	async idle(): Promise<void> {
		while (this.writing) await this.writing;
	}

	/** Messages held during a navigation land once it released the agent. */
	land(): void {
		const held = this.held.splice(0);
		for (const { message } of held) this.write(message);
		if (!held.some((entry) => entry.triggerTurn)) return;
		// P97: a stale agent finishes its own log, but never starts a run on the agent that replaced it.
		if (this.host.current() === false) {
			this.host.report("sendMessage", staleBindingError());
			return;
		}
		// P124: the move is done; what the start after it throws is reported, not the move's failure.
		try {
			const resume = this.host.resumeTurn();
			if (!resume) throw noResumeTurn();
			resume();
		} catch (error) {
			this.host.report("sendMessage", toError(error));
		}
	}

	/**
	 * Run `write` for `message`; a tracked message's delivery settles by it: recorded once it resolved
	 * (the message is in the log and its view), or when it failed after the log confirmed the message
	 * (`stored`: a read after the write failed); else rejected with the failure. Failures are reported. Returns the write itself, for a caller that awaits it (Agent.appendMessage).
	 */
	settle<T>(message: AgentMessage, write: (stored: () => void) => Promise<T>): Promise<T> {
		const pending = this.pending.get(message);
		if (!pending) return write(ignore);
		pending.released = false;
		this.pending.delete(message);
		let stored = false;
		const written = write(() => {
			stored = true;
		});
		written.then(pending.resolve, (cause: unknown) => {
			const error = toError(cause);
			if (stored) pending.resolve();
			else pending.reject(error);
			this.host.report("trySendMessage", error);
		});
		return written;
	}

	/** The loop committed a queued or held message (LoopPortParts.delivered). */
	delivered(message: AgentMessage): void {
		this.pending.get(message)?.resolve();
		this.pending.delete(message);
	}

	/** The host took these out of the queues (Agent.clearQueue): kept until it writes them or moves on. */
	release(messages: readonly AgentMessage[]): void {
		for (const message of messages) {
			const pending = this.pending.get(message);
			if (pending) pending.released = true;
		}
	}

	/** An operation starts: what the host took out of the queues and did not write is lost. */
	dropReleased(): void {
		for (const [message, pending] of this.pending) {
			if (!pending.released) continue;
			this.pending.delete(message);
			this.fail(pending, droppedError());
		}
	}

	/** The agent was replaced (registry.handover): nothing it still holds will reach a log. */
	dropAll(): void {
		const pending = [...this.pending.values()];
		this.pending.clear();
		for (const entry of pending) this.fail(entry, staleBindingError());
	}

	private fail(pending: Pending, error: Error): void {
		pending.reject(error);
		this.host.report("trySendMessage", error);
	}
}

function customMessage(input: CustomMessageInput): CustomMessage {
	return {
		role: "custom",
		customType: input.customType,
		content: input.content,
		display: input.display ?? true,
		details: input.details,
		timestamp: Date.now(),
	};
}

function noResumeTurn(): TauError {
	return new TauError(
		"no_host",
		"sendMessage({ triggerTurn: true }) needs a host that provides resumeTurn (registry.attachHostActions): the message was written, but no run started",
	);
}

function droppedError(): TauError {
	return new TauError(
		"cancelled",
		"The host took this message out of the queue (clearQueue) and did not write it to the session",
	);
}
