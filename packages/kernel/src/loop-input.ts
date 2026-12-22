// One agent's input state (P94: split out of turn-loop.ts so the agent and any loop driver share it):
// the steering and follow-up queues, input extensions queue while a run is in flight, custom messages
// held for the next run or until the current turn ends, and the declarations the last loadout hid
// from requests. The agent writes it (steer, followUp, sendMessage); the loop decides when it is
// consumed. P122: an input handler that throws on queued input refuses that input alone: it goes to the
// error sink and, for steer()/followUp(), to the caller; the run in flight goes on.
// P108: input the loop declared it does not take (LoopCapabilities) is refused before an input
// handler sees it or a queue holds it, so nothing waits for a loop that never consumes it.
import { TauError } from "./errors.ts";
import type { ExtensionContext, ExtensionRegistry, InputSource, QueuedInputDisposition } from "./extensions.ts";
import type { LoopCapabilities } from "./loop-contract.ts";
import { type CustomMessage, type UserContent, type UserMessage, userContentText } from "./messages.ts";
import { PendingMessageQueue, type QueueMode } from "./pending-queue.ts";

/** What queueing input reads: the input hooks and their context. */
export interface LoopInputHost {
	readonly extensions: ExtensionRegistry | undefined;
	extensionContext(): ExtensionContext;
	/** Whether a run is there to take queued input. */
	takesInput(): boolean;
}

/** A queue the loop never consumes (P108): enqueueing is refused, so no input waits there for nothing. */
class RefusedQueue extends PendingMessageQueue {
	private readonly kind: string;

	constructor(mode: QueueMode, kind: string) {
		super(mode);
		this.kind = kind;
	}

	override enqueue(): void {
		throw this.refusal();
	}

	refusal(): TauError {
		return new TauError("unsupported", `This agent's loop takes no ${this.kind} input; nothing was queued`);
	}
}

export class LoopInput {
	readonly steering: PendingMessageQueue;
	readonly followUp: PendingMessageQueue;
	private readonly host: LoopInputHost;
	/** Custom messages held for the next run's context (sendMessage deliverAs:"nextTurn"). */
	private readonly nextTurn: CustomMessage[] = [];
	/** Custom messages sent with triggerTurn:false while the loop runs; committed after the current turn_end (pi 0.84.4). */
	private readonly afterTurn: CustomMessage[] = [];
	private extensionInputs: Promise<void> | undefined;
	/** Declared tools that prepareLoadout hooks leave out of requests (pi _hiddenDeclarations). */
	private hidden: ReadonlySet<string> = new Set();

	/** How the queues drain, and whether the loop consumes them (P108: undeclared = consumed, as before). */
	constructor(
		host: LoopInputHost,
		queues: { steeringMode: QueueMode; followUpMode: QueueMode } & Pick<LoopCapabilities, "steering" | "followUp">,
	) {
		this.host = host;
		const { steeringMode, followUpMode } = queues;
		this.steering =
			queues.steering === false ? new RefusedQueue(steeringMode, "steering") : new PendingMessageQueue(steeringMode);
		this.followUp =
			queues.followUp === false ? new RefusedQueue(followUpMode, "follow-up") : new PendingMessageQueue(followUpMode);
	}

	/** Tools the last loadout left out of requests. */
	get hiddenDeclarations(): ReadonlySet<string> {
		return this.hidden;
	}

	/** The loop declared a loadout: these declarations stay out of requests until the next one. */
	setHiddenDeclarations(hidden: ReadonlySet<string>): void {
		this.hidden = hidden;
	}

	/** Hold a custom message for the next run's first request (sendMessage deliverAs:"nextTurn"). */
	holdForNextTurn(message: CustomMessage): void {
		this.nextTurn.push(message);
	}

	/** Hold a custom message until the current turn_end (sendMessage triggerTurn:false while looping). */
	holdAfterTurn(message: CustomMessage): void {
		this.afterTurn.push(message);
	}

	/** Take the messages held for the next run. */
	takeNextTurn(): CustomMessage[] {
		return this.nextTurn.splice(0);
	}

	/** Put messages taken for a run but never logged back at the front, in order (P113: a write failed). */
	restoreNextTurn(messages: CustomMessage[]): void {
		this.nextTurn.unshift(...messages);
	}

	/** Take the messages held until the current turn ended. */
	takeAfterTurn(): CustomMessage[] {
		return this.afterTurn.splice(0);
	}

	/** Put messages taken at a turn's end but never logged back at the front, in order (P114: a write failed). */
	restoreAfterTurn(messages: CustomMessage[]): void {
		this.afterTurn.unshift(...messages);
	}

	hasQueuedMessages(): boolean {
		return this.steering.hasItems() || this.followUp.hasItems();
	}

	/** Whether input from extensions is still passing the input handlers. */
	get hasPendingInputs(): boolean {
		return this.extensionInputs !== undefined;
	}

	/** Refuse input the loop does not consume (P108) before an input handler sees it. */
	private assertTakes(behavior: "steer" | "followUp"): void {
		const queue = behavior === "steer" ? this.steering : this.followUp;
		if (queue instanceof RefusedQueue) throw queue.refusal();
	}

	/** Input handlers can await session writes, so they must never hold the log writer. */
	enqueueExtensionInput(content: UserContent, behavior: "steer" | "followUp"): void {
		this.assertTakes(behavior);
		const previous = this.extensionInputs ?? Promise.resolve();
		this.extensionInputs = previous.then(async () => {
			try {
				await this.queueInput(content, behavior, "extension");
			} catch (error) {
				// Only this input is lost. queueInput reported what a handler threw; that the run ended
				// meanwhile nobody else would hear of (P124).
				if (error instanceof TauError && error.code === "not_running")
					this.host.extensions?.reportError("sendUserMessage", error);
			}
		});
	}

	/** Wait for input from extensions to be queued (or refused). */
	async finishInputs(): Promise<void> {
		while (this.extensionInputs) {
			const pending = this.extensionInputs;
			await pending;
			if (pending === this.extensionInputs) this.extensionInputs = undefined;
		}
	}

	/** P122: input queued while nothing runs would slip into the next prompt unnoticed. */
	private assertRunning(behavior: "steer" | "followUp"): void {
		if (this.host.takesInput()) return;
		throw new TauError(
			"not_running",
			`${behavior}() needs a run in flight; nothing was queued. Start one with prompt()`,
		);
	}

	/** Run input handlers on queued input, then enqueue what survives (pi _queueUserInput). */
	async queueInput(
		content: UserContent,
		behavior: "steer" | "followUp",
		source: InputSource,
	): Promise<QueuedInputDisposition> {
		this.assertTakes(behavior);
		this.assertRunning(behavior);
		const queue = behavior === "steer" ? this.steering : this.followUp;
		const enqueue = (content: UserContent): "queued" => {
			const origin = source === "extension" ? source : behavior;
			queue.enqueue({ role: "user", content, timestamp: Date.now(), origin } satisfies UserMessage);
			return "queued";
		};
		const extensions = this.host.extensions;
		if (!extensions) return enqueue(content);
		let final: UserContent | undefined;
		try {
			final = await handledInput(extensions, content, this.host.extensionContext(), {
				source,
				streamingBehavior: behavior,
			});
		} catch (error) {
			extensions.reportError("input", error);
			throw error;
		}
		if (final === undefined) return "handled";
		// The run may have ended while the handlers worked.
		this.assertRunning(behavior);
		return enqueue(final);
	}
}

/**
 * Input after the input handlers (pi semantics), or undefined when one took it over. They operate on
 * text: a rewrite replaces the text blocks and keeps the images, unless a handler changed those too.
 */
export async function handledInput(
	extensions: Pick<ExtensionRegistry, "runInput">,
	original: UserContent,
	ctx: ExtensionContext,
	options: { source: InputSource; streamingBehavior?: "steer" | "followUp" },
): Promise<UserContent | undefined> {
	const text = userContentText(original);
	const originalImages = typeof original === "string" ? [] : original.filter((block) => block.type === "image");
	const result = await extensions.runInput(text, ctx, {
		...options,
		...(originalImages.length > 0 ? { images: originalImages } : {}),
	});
	if (result.handled) return undefined;
	const images = result.images ?? originalImages;
	if (result.text === text && images === originalImages) return original;
	if (images.length === 0) return result.text;
	return [{ type: "text", text: result.text }, ...images];
}
