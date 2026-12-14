// One agent's input state (P94: split out of turn-loop.ts so the agent and any loop driver share it):
// the steering and follow-up queues, input extensions queue while a run is in flight, custom messages
// held for the next run or until the current turn ends, and the declarations the last loadout hid
// from requests. The agent writes it (steer, followUp, sendMessage); the loop decides when it is
// consumed. Input handlers that fail while queued fail the run that consumes them (finishInputs).
import { toError } from "./errors.ts";
import type { ExtensionContext, ExtensionRegistry, InputSource, QueuedInputDisposition } from "./extensions.ts";
import {
	type CustomMessage,
	type ImageContent,
	type UserContent,
	type UserMessage,
	userContentText,
} from "./messages.ts";
import { PendingMessageQueue, type QueueMode } from "./pending-queue.ts";

/** What queueing input reads: the input hooks and their context. */
export interface LoopInputHost {
	readonly extensions: ExtensionRegistry | undefined;
	extensionContext(): ExtensionContext;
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
	private inputFailure: Error | undefined;
	/** Declared tools that prepareLoadout hooks leave out of requests (pi _hiddenDeclarations). */
	private hidden: ReadonlySet<string> = new Set();

	constructor(host: LoopInputHost, steeringMode: QueueMode, followUpMode: QueueMode) {
		this.host = host;
		this.steering = new PendingMessageQueue(steeringMode);
		this.followUp = new PendingMessageQueue(followUpMode);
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

	/** Take the messages held until the current turn ended. */
	takeAfterTurn(): CustomMessage[] {
		return this.afterTurn.splice(0);
	}

	hasQueuedMessages(): boolean {
		return this.steering.hasItems() || this.followUp.hasItems();
	}

	/** Whether input from extensions is still passing the input handlers. */
	get hasPendingInputs(): boolean {
		return this.extensionInputs !== undefined;
	}

	/** Input handlers can await session writes, so they must never hold the log writer. */
	enqueueExtensionInput(content: UserContent, behavior: "steer" | "followUp"): void {
		const previous = this.extensionInputs ?? Promise.resolve();
		this.extensionInputs = previous.then(async () => {
			try {
				await this.queueInput(content, behavior, "extension");
			} catch (error) {
				this.inputFailure ??= toError(error);
			}
		});
	}

	/** Wait for input from extensions to be queued; rethrow the first input handler failure. */
	async finishInputs(): Promise<void> {
		while (this.extensionInputs) {
			const pending = this.extensionInputs;
			await pending;
			if (pending === this.extensionInputs) this.extensionInputs = undefined;
		}
		if (this.inputFailure) {
			const error = this.inputFailure;
			this.inputFailure = undefined;
			throw error;
		}
	}

	/** Run input handlers on queued input, then enqueue what survives (pi _queueUserInput). */
	async queueInput(
		content: UserContent,
		behavior: "steer" | "followUp",
		source: InputSource,
	): Promise<QueuedInputDisposition> {
		const queue = behavior === "steer" ? this.steering : this.followUp;
		const extensions = this.host.extensions;
		if (!extensions) {
			queue.enqueue({ role: "user", content, timestamp: Date.now() } satisfies UserMessage);
			return "queued";
		}
		const text = userContentText(content);
		const images = typeof content === "string" ? undefined : content.filter((block) => block.type === "image");
		const result = await extensions.runInput(text, this.host.extensionContext(), {
			source,
			streamingBehavior: behavior,
			...(images && images.length > 0 ? { images } : {}),
		});
		if (result.handled) return "handled";
		queue.enqueue({ role: "user", content: rewrittenInput(content, text, result), timestamp: Date.now() });
		return "queued";
	}
}

/** Input content after input handlers: rewritten text replaces the text blocks; images follow the handlers. */
export function rewrittenInput(
	original: UserContent,
	originalText: string,
	result: { text: string; images?: ImageContent[] },
): UserContent {
	const originalImages = typeof original === "string" ? [] : original.filter((block) => block.type === "image");
	const images = result.images ?? originalImages;
	if (result.text === originalText && images === originalImages) return original;
	if (images.length === 0) return result.text;
	return [{ type: "text", text: result.text }, ...images];
}
