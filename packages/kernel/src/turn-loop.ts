// The agent loop (P88 split it out of agent.ts; structure from pi agent-loop.ts runLoop and
// agent-session.ts _runAgentPrompt/_handlePostAgentRun): input hooks, before_agent_start, the
// loadout declaration, a prompt's runs and their turns, the turn_end and agent_before_settle
// boundaries, tool batches and their results. The agent holds the state the loop reads; the run's
// operation and settlement are run-lifecycle.ts's, the log is session-coordinator.ts's.
import type { AgentEvent, AgentOptions } from "./agent.ts";
import { TauError, toError } from "./errors.ts";
import type {
	ActivityOutcome,
	BoundaryDraft,
	ExtensionContext,
	ExtensionRegistry,
	InputSource,
	QueuedInputDisposition,
	ThinkingLevel,
} from "./extensions.ts";
import {
	type AgentMessage,
	type AssistantMessage,
	type CustomMessage,
	combineUsage,
	emptyUsage,
	type ImageContent,
	type SystemMessage,
	type ToolCall,
	type ToolResultMessage,
	toolCallsOf,
	type UserContent,
	type UserMessage,
	userContentText,
} from "./messages.ts";
import type { NestedToolCallRunner } from "./nested-calls.ts";
import { PendingMessageQueue, type QueueMode } from "./pending-queue.ts";
import type { TauAbortSignal } from "./platform.ts";
import {
	diffSystemPromptSections,
	getCurrentSystemMessage,
	getCurrentTools,
	getToolStateChanges,
	toToolDeclaration,
} from "./projection.ts";
import type { RunLifecycle } from "./run-lifecycle.ts";
import type { SessionCoordinator } from "./session-coordinator.ts";
import { normalizeToolOutcome, type ToolBatch, type ToolBatchRunner, type ToolOutcome } from "./tool-batch.ts";
import { type ToolState, withoutHiddenDeclarations } from "./tool-state.ts";
import { errorResult, hasToolSchema, type ToolExecutionMode, type ToolResult } from "./tools.ts";
import type { ChatTransport } from "./transport.ts";
import { pullResponse } from "./turn-stream.ts";

/** What the loop reads from its agent, live. */
export interface TurnLoopHost {
	readonly extensions: ExtensionRegistry | undefined;
	readonly log: SessionCoordinator;
	readonly lifecycle: RunLifecycle;
	readonly toolState: ToolState;
	readonly toolRunner: ToolBatchRunner;
	readonly nestedCalls: NestedToolCallRunner;
	/** The model requests use (Agent.setModel may change it mid-run). */
	readonly model: string;
	/** The model channel; a run keeps the one it started with (P70). */
	readonly transport: ChatTransport;
	readonly thinkingLevel: ThinkingLevel | undefined;
	/** The provider and api labels messages carry (P70). */
	labels(): { provider: string; api: string };
	extensionContext(): ExtensionContext;
	/** Abort the operation in flight (a consumer stopped before the batch was recorded). */
	abort(): void;
}

/** The loop's fixed options (AgentOptions). */
export interface TurnLoopSettings {
	systemPrompt: string | undefined;
	maxTurnsPerPrompt: number;
	continueAfterLength: number;
	toolExecution: ToolExecutionMode;
	verifyTranscript: boolean;
	finishTurn: AgentOptions["finishTurn"];
	steeringMode: QueueMode;
	followUpMode: QueueMode;
}

/** Consecutive turns whose tool calls were cut off by the output cap before the run ends (tau guard). */
const MAX_LENGTH_TRUNCATED_TURNS = 3;

/** P53c: the hidden message that asks for the rest of a reply the output cap cut off (yo-agent's "请继续"). */
const CONTINUE_AFTER_LENGTH = "continue_after_length";
const CONTINUE_AFTER_LENGTH_TEXT =
	"Your previous reply was cut off by the output limit. Continue exactly where it stopped, without repeating what you already wrote.";

export class TurnLoop {
	readonly steering: PendingMessageQueue;
	readonly followUp: PendingMessageQueue;
	private readonly host: TurnLoopHost;
	private readonly settings: TurnLoopSettings;
	/** Custom messages held for the next run's context (sendMessage deliverAs:"nextTurn"). */
	private readonly nextTurn: CustomMessage[] = [];
	/** Custom messages sent with triggerTurn:false while the loop runs; committed after the current turn_end (pi 0.84.4). */
	private readonly afterTurn: CustomMessage[] = [];
	/** Custom messages boundary handlers appended, for the run loop to announce as user_message events. */
	private readonly boundaryMessages: CustomMessage[] = [];
	private extensionInputs: Promise<void> | undefined;
	private inputFailure: Error | undefined;
	/** Declared tools that prepareLoadout hooks leave out of requests (pi _hiddenDeclarations). */
	private hidden: ReadonlySet<string> = new Set();

	constructor(host: TurnLoopHost, settings: TurnLoopSettings) {
		this.host = host;
		this.settings = settings;
		this.steering = new PendingMessageQueue(settings.steeringMode);
		this.followUp = new PendingMessageQueue(settings.followUpMode);
	}

	/** Tools the last loadout left out of requests. */
	get hiddenDeclarations(): ReadonlySet<string> {
		return this.hidden;
	}

	/** Hold a custom message for the next run's first request (sendMessage deliverAs:"nextTurn"). */
	holdForNextTurn(message: CustomMessage): void {
		this.nextTurn.push(message);
	}

	/** Hold a custom message until the current turn_end (sendMessage triggerTurn:false while looping). */
	holdAfterTurn(message: CustomMessage): void {
		this.afterTurn.push(message);
	}

	hasQueuedMessages(): boolean {
		return this.steering.hasItems() || this.followUp.hasItems();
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

	private async finishInputs(): Promise<void> {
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
			queue.enqueue({ role: "user", content, timestamp: Date.now() });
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

	/** A prompt's body: recover an interrupted batch, input hooks, the user message, the runs. */
	async *prompt(input: UserContent, signal: TauAbortSignal): AsyncGenerator<AgentEvent, ActivityOutcome | undefined> {
		await this.host.log.recoverInterruptedBatch();
		const ctx = this.host.extensionContext();
		const extensions = this.host.extensions;

		// Input hooks (pi semantics) operate on text. Image blocks ride along untouched:
		// a rewrite replaces the text blocks with the rewritten text and keeps the images.
		let finalInput: UserContent = input;
		if (extensions) {
			const inputText = userContentText(input);
			const images = typeof input === "string" ? undefined : input.filter((block) => block.type === "image");
			const inputResult = await extensions.runInput(inputText, ctx, {
				source: "interactive",
				...(images && images.length > 0 ? { images } : {}),
			});
			if (inputResult.handled) {
				yield { type: "agent_end", messages: this.host.log.messages };
				return undefined;
			}
			finalInput = rewrittenInput(input, inputText, inputResult);
		}

		const systemPrompt = await this.applyBeforeAgentStart(userContentText(finalInput), ctx);
		await this.commitMessage({ role: "user", content: finalInput, timestamp: Date.now() }, ctx);
		await extensions?.notifyAgentStart(ctx);
		return yield* this.runLoop(ctx, systemPrompt, signal);
	}

	/**
	 * A resume's body: the loop without new user input — the continuation behind
	 * sendMessage({triggerTurn:true}) while idle (pi's _runAgentPrompt for app messages).
	 */
	async *resume(signal: TauAbortSignal): AsyncGenerator<AgentEvent, ActivityOutcome> {
		await this.host.log.recoverInterruptedBatch();
		const ctx = this.host.extensionContext();
		const systemPrompt = await this.applyBeforeAgentStart(lastPromptText(this.host.log.messages), ctx);
		await this.host.extensions?.notifyAgentStart(ctx);
		return yield* this.runLoop(ctx, systemPrompt, signal);
	}

	/**
	 * before_agent_start for a run: extensions rewrite the system prompt and may
	 * inject custom messages. Shared by prompt() and resume() — resume() used the
	 * base prompt, dropping e.g. injected skills and the provider's prompt cache (HF-10).
	 */
	private async applyBeforeAgentStart(promptText: string, ctx: ExtensionContext): Promise<string> {
		const base = this.settings.systemPrompt ?? "";
		const extensions = this.host.extensions;
		// The run records the loadout in the transcript; restored tools that did not
		// register by now are dropped, so a tool that never registers does not stay pending (pi).
		if (!extensions) {
			this.host.toolState.pendingTools.clear();
			await this.declareLoadout(base);
			return base;
		}
		const beforeStart = await extensions.runBeforeAgentStart(promptText, base, ctx);
		this.host.toolState.pendingTools.clear();
		// The rewritten prompt is logged like any other (D27, deviation from pi's
		// unrecorded forced prompt): the model must only ever see what the log holds.
		await this.declareLoadout(beforeStart.systemPrompt);
		for (const injected of beforeStart.messages) {
			await this.commitMessage(
				{
					role: "custom",
					customType: injected.customType,
					content: injected.content,
					display: injected.display ?? true,
					details: injected.details,
					timestamp: Date.now(),
				},
				ctx,
			);
		}
		return beforeStart.systemPrompt;
	}

	/**
	 * Log a system message when the prompt or the tool set differs from what the
	 * transcript replays to (pi _preparePromptAndToolLoadout + declareToolChanges).
	 * The kernel has one section, `prompt`, holding the effective prompt text, so
	 * the folded wire prompt equals the plain prompt byte for byte.
	 */
	private async declareLoadout(promptText: string): Promise<void> {
		const log = this.host.log;
		await log.flushWrites();
		const current = getCurrentSystemMessage(log.messages);
		const sections = diffSystemPromptSections(current?.sections ?? {}, promptText === "" ? {} : { prompt: promptText });
		const loadout = this.host.toolState.computeLoadout();
		this.hidden = loadout.hidden;
		const tools = getToolStateChanges(
			getCurrentTools(log.messages),
			// A schemaless tool that slipped past registration cannot be declared; the
			// preflight guard still answers a call to it with a paired error result (HF-8).
			loadout.declared.filter(hasToolSchema).map(toToolDeclaration),
		);
		if (!sections && tools.toolsAdded.length === 0 && tools.toolsRemoved.length === 0) return;
		const update: SystemMessage = {
			role: "system",
			content: "",
			...(sections ? { sections } : {}),
			...(tools.toolsAdded.length > 0 ? { toolsAdded: tools.toolsAdded } : {}),
			...(tools.toolsRemoved.length > 0 ? { toolsRemoved: tools.toolsRemoved } : {}),
			timestamp: Date.now(),
		};
		await log.record(update);
	}

	/** Fire message_start/message_end for a non-streamed message, then log it. */
	private async commitMessage(message: AgentMessage, ctx: ExtensionContext): Promise<AgentMessage> {
		return (await this.commitMessageWithId(message, ctx)).message;
	}

	/** commitMessage, also returning the session entry id. */
	private async commitMessageWithId(
		message: AgentMessage,
		ctx: ExtensionContext,
		onRecorded?: () => void,
	): Promise<{ message: AgentMessage; entryId: string }> {
		let final = message;
		const extensions = this.host.extensions;
		if (extensions) {
			await extensions.notifyMessageStart(final, ctx);
			final = await extensions.runMessageEnd(final, ctx);
		}
		const entryId = await this.host.log.record(final, onRecorded);
		return { message: final, entryId };
	}

	/**
	 * A prompt's runs (pi _runAgentPrompt). The turn loop ends with agent_end;
	 * messages queued meanwhile — e.g. by agent_end handlers — start a
	 * continuation run in the same generator (pi _handlePostAgentRun, no timers);
	 * then agent_before_settle may append drafts and ask for one more run. The
	 * turn budget spans all runs of the prompt. Returns how the last run ended.
	 */
	private async *runLoop(
		ctx: ExtensionContext,
		systemPrompt: string,
		signal: TauAbortSignal,
	): AsyncGenerator<AgentEvent, ActivityOutcome> {
		const extensions = this.host.extensions;
		// Custom messages held for "the next turn" (sendMessage deliverAs:"nextTurn")
		// enter the conversation before this run's first LLM call, as in pi.
		for (const held of this.nextTurn.splice(0)) {
			await this.commitMessage(held, ctx);
		}

		this.host.lifecycle.enterLoop();
		const state = { turnIndex: 0 };
		let outcome: ActivityOutcome = "completed";
		let queuedRun = false;
		try {
			for (let run = 0; ; run++) {
				if (run > 0) await extensions?.notifyAgentStart(ctx);
				// agent_start can withdraw the only reason for starting this run.
				if (queuedRun && !this.hasQueuedMessages()) {
					yield* this.endRun(ctx);
				} else {
					outcome = yield* this.runTurns(ctx, systemPrompt, signal, state, queuedRun);
				}
				if (this.extensionInputs) await this.finishInputs();
				if (signal.aborted || outcome === "aborted") break;
				queuedRun = this.hasQueuedMessages();
				if (queuedRun) continue;
				const settle: { entries: BoundaryDraft[]; continue: boolean } = extensions
					? await extensions.runBeforeSettle(outcome, ctx)
					: { entries: [], continue: false };
				await this.commitBoundaryDrafts(settle.entries, "agent_before_settle", ctx);
				for (const message of this.boundaryMessages.splice(0)) yield { type: "user_message", message };
				if (signal.aborted) break;
				if (this.extensionInputs) await this.finishInputs();
				if (!settle.continue && !this.hasQueuedMessages()) break;
				// An explicit continuation with its own context can answer that first.
				queuedRun = !settle.continue || !this.hasRunnableContext();
				if (!this.canContinue()) {
					if (settle.continue) {
						extensions?.reportError(
							"agent_before_settle",
							"agent_before_settle requested continuation without runnable model context",
						);
					}
					break;
				}
			}
		} finally {
			this.host.lifecycle.exitLoop();
			// Custom messages held for after a turn (triggerTurn:false) still land (pi flushes them).
			for (const held of this.afterTurn.splice(0)) await this.commitMessage(held, ctx);
		}
		return outcome;
	}

	/** Whether a request now has something to answer: the context does not end with the assistant, or messages are queued. */
	private canContinue(): boolean {
		return this.hasRunnableContext() || this.hasQueuedMessages();
	}

	private hasRunnableContext(): boolean {
		const last = this.lastContextMessage();
		return last !== undefined && last.role !== "assistant";
	}

	/** The last message of the context that is not a system message. */
	private lastContextMessage(): AgentMessage | undefined {
		const messages = this.host.log.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			if (messages[i].role !== "system") return messages[i];
		}
		return undefined;
	}

	/** Append a boundary handler's drafts in order (custom entries and custom messages). */
	private async commitBoundaryDrafts(drafts: BoundaryDraft[], event: string, ctx: ExtensionContext): Promise<void> {
		for (const draft of drafts) {
			if (draft.type === "custom") {
				await this.host.log.appendEntry((session) => session.appendCustom(draft.customType, draft.data));
			} else if (draft.type === "custom_message") {
				const message: CustomMessage = {
					role: "custom",
					customType: draft.customType,
					content: draft.content,
					display: draft.display ?? true,
					details: draft.details,
					timestamp: Date.now(),
				};
				const committed = await this.commitMessage(message, ctx);
				// P45: hosts see them as they land (the TUI draws LSP diagnostics under the turn).
				this.boundaryMessages.push(committed.role === "custom" ? committed : message);
			} else {
				this.host.extensions?.reportError(
					event,
					`Unsupported boundary draft type: ${(draft as { type: string }).type}`,
				);
			}
		}
	}

	/**
	 * One run's turns, in pi runLoop order: steering is polled at the start;
	 * each turn polls steering again if none was pending → turn_start (P74: where
	 * @yophon/tau-ext-compaction compacts) → commits pending messages → requests → runs the tool batch →
	 * finishTurn → turn_end; steering is polled after turn_end, follow-ups when
	 * the run would stop. Returns how the run ended; agent_end has fired.
	 */
	private async *runTurns(
		ctx: ExtensionContext,
		systemPrompt: string,
		signal: TauAbortSignal,
		state: { turnIndex: number },
		queuedRun: boolean,
	): AsyncGenerator<AgentEvent, ActivityOutcome> {
		const { extensions, log, toolState, toolRunner } = this.host;
		const { finishTurn, maxTurnsPerPrompt } = this.settings;
		let lengthStreak = 0;
		/** P53c: replies cut off by the output cap continued in a row. */
		let continuedReplies = 0;
		// The run's transport: a setModel mid-run changes the model sent, the channel from the next run
		// (P70). prepare_request handlers may route a single request elsewhere (P76).
		const runTransport = this.host.transport;
		let explicitContinue = false;
		// The initial request has its own input. Queue-driven runs take the input
		// that woke them, prioritizing steering over follow-ups (P81).
		let pendingQueue: PendingMessageQueue | undefined =
			queuedRun && !this.steering.hasItems() ? this.followUp : this.steering;
		let pending = pendingQueue.drain();
		while (true) {
			let hasMoreToolCalls = true;
			while (hasMoreToolCalls || pending.length > 0) {
				// Abort observed between turns (e.g. signalled during tool execution) ends
				// the run before the next LLM call instead of waiting to fail inside it.
				if (signal.aborted) {
					pendingQueue?.restore(pending);
					yield* this.endRun(ctx);
					return "aborted";
				}
				if (state.turnIndex >= maxTurnsPerPrompt) {
					pendingQueue?.restore(pending);
					throw new TauError("max_turns", `Prompt exceeded ${maxTurnsPerPrompt} turns without completing`);
				}

				// Pick up steering queued since the last poll (e.g. while a turn_end handler waited before a
				// turn ran again, @yophon/tau-ext-retry's backoff). Only when
				// nothing is pending, or one-at-a-time would deliver two messages (pi).
				if (pending.length === 0) {
					pending = this.steering.drain();
					pendingQueue = this.steering;
				}

				const turnIndex = state.turnIndex;
				// Advance before yielding: the consumer may stop after any user_message.
				let delivered = 0;
				try {
					await extensions?.notifyTurnStart(turnIndex, ctx);
					while (delivered < pending.length && !signal.aborted) {
						const { message } = await this.commitMessageWithId(pending[delivered], ctx, () => {
							// A projection read may fail after the log accepted this input.
							delivered++;
						});
						yield { type: "user_message", message: message as UserMessage | CustomMessage };
					}
				} finally {
					if (delivered < pending.length) pendingQueue?.restore(pending.slice(delivered));
				}
				pending = [];
				if (signal.aborted) {
					yield* this.endRun(ctx);
					return "aborted";
				}

				// The request is the log's projection: declare prompt/tool changes as a system
				// message first, then check the projection against a JSON replay of the log.
				await this.declareLoadout(systemPrompt);
				// The tools this request declares are the ones its calls may use: a tool that
				// changes mid-batch (registered, deactivated) takes effect from the next request (pi).
				const toolSnapshot = toolState.activeTools();
				await log.flushWrites();
				if (this.settings.verifyTranscript) await log.assertTranscriptMatchesLog();
				let request: AgentMessage[] = [...log.messages];
				if (extensions) request = await extensions.runContext(request, ctx);
				request = withoutHiddenDeclarations(request, this.hidden);
				// P76 (pi prepareRequest): where this one request goes; the agent's model stays as it is.
				const route = extensions
					? await extensions.runPrepareRequest(
							{ turnIndex, transport: runTransport, model: this.host.model, signal },
							ctx,
						)
					: { transport: runTransport, model: this.host.model };

				const labels = this.host.labels();
				const partial: AssistantMessage = {
					role: "assistant",
					content: [],
					api: labels.api,
					provider: labels.provider,
					model: this.host.model,
					usage: emptyUsage(),
					// A streaming partial is unfinished (pi 0.83.0); the final message lands a concrete reason.
					stopReason: "pending",
					timestamp: Date.now(),
				};
				const requestStart = partial.timestamp;
				await extensions?.notifyMessageStart(partial, ctx);

				// P77a: headers, provider events and prices are the host's wrapped transport's
				// (@yophon/tau-providers createProviderEvents, withPricing), inside the stream.
				const thinkingLevel = this.host.thinkingLevel;
				const stream = route.transport({
					messages: request,
					signal,
					model: route.model,
					...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
				});
				const streamed = yield* pullResponse(this.host, stream, partial, ctx, requestStart);
				// P78a: the response_end message is final; without one the transport threw or the stream ran
				// out, and that failure is what turn_end carries.
				const streamFailure = streamed.failure;
				let assistantMessage: AssistantMessage = streamed.message ?? partial;
				if (streamFailure) {
					// As in pi (agent-loop.ts streamAssistantResponse): a stream failure does not
					// throw — it becomes an assistant message with stopReason error/aborted that
					// enters the conversation and the session, then the run ends normally.
					// The partial keeps its request-start timestamp (pi), whatever the failure time.
					partial.stopReason = streamFailure.code === "aborted" ? "aborted" : "error";
					partial.errorMessage = streamFailure.message;
					partial.durationMs = Math.max(0, Date.now() - requestStart);
				}
				if (extensions) {
					assistantMessage = (await extensions.runMessageEnd(assistantMessage, ctx)) as AssistantMessage;
				}
				const messageEntryId = await log.record(assistantMessage);
				let received = false;
				try {
					yield { type: "assistant_message", message: assistantMessage };
					received = true;
				} finally {
					if (!received && replyOutcome(assistantMessage, streamFailure) === "completed") {
						const calls = toolCallsOf(assistantMessage);
						if (calls.length) {
							this.host.abort();
							await this.cancelUnstarted(calls, ctx);
						}
					}
				}

				// P78a: one path for a failed turn, whether the transport threw or handed back an error/aborted
				// reply with response_end. Its tool calls never run (P76, pi agent-loop.ts); error/aborted are
				// hard exits (D14): finishTurn's decision is ignored and no queue is polled — queued messages
				// get a continuation run, or wait out an abort. Drafts still land. P74: a turn_end handler that
				// fixed the context (the failed reply left it) may ask for an errored turn again, not counted
				// against the turn budget — @yophon/tau-ext-compaction's overflow recovery, @yophon/tau-ext-retry's
				// retries and model fallback (P76: the kernel retries nothing itself; turn_end gets the failure).
				const outcome = replyOutcome(assistantMessage, streamFailure);
				if (outcome !== "completed") {
					await finishTurn?.({ message: assistantMessage, toolResults: [] }, signal);
					const again = await this.runTurnEndBoundary(
						turnIndex,
						assistantMessage,
						messageEntryId,
						[],
						[],
						ctx,
						streamFailure,
					);
					for (const message of this.boundaryMessages.splice(0)) yield { type: "user_message", message };
					// As after any turn: custom messages sent with triggerTurn:false while it ran land now (pi 0.84.4).
					for (const held of this.afterTurn.splice(0)) await this.commitMessage(held, ctx);
					if (again) {
						if (signal.aborted) {
							yield* this.endRun(ctx);
							return "aborted";
						}
						hasMoreToolCalls = true;
						continue;
					}
					state.turnIndex++;
					if (outcome === "aborted") {
						yield* this.endRun(ctx);
						return "aborted";
					}
					yield* this.announceEnd(ctx);
					return "error";
				}

				const toolCalls = toolCallsOf(assistantMessage);
				const batch: ToolBatch = { messages: [], entryIds: [], terminate: [] };
				const toolResults = batch.messages;
				if (toolCalls.length > 0 && assistantMessage.stopReason === "length") {
					// A length stop may have cut the arguments off: fail every call instead of
					// running possibly borked ones (pi 0.80.4). tau routes them through the
					// immediate-result path, like any call that never executes.
					yield* this.publishBatch(this.truncatedBatch(toolCalls, ctx, batch));
				} else {
					// pi dispatch semantics (agent-loop.ts): global sequential config or any
					// sequential-marked tool in the batch downgrades the whole batch.
					const forceSequential =
						this.settings.toolExecution === "sequential" ||
						toolCalls.some((tc) => toolSnapshot.get(tc.name)?.executionMode === "sequential");
					const execution =
						forceSequential || toolCalls.length <= 1
							? toolRunner.runSequential(toolCalls, toolSnapshot, ctx, signal, batch)
							: toolRunner.runParallel(toolCalls, toolSnapshot, ctx, signal, batch);
					yield* this.publishBatch(execution);
				}
				// Early termination needs every finalized result of the batch to ask for it (pi).
				const terminate = batch.terminate.length > 0 && batch.terminate.every(Boolean);
				hasMoreToolCalls = toolCalls.length > 0 && !terminate;
				lengthStreak = assistantMessage.stopReason === "length" && toolCalls.length > 0 ? lengthStreak + 1 : 0;

				const decision = await finishTurn?.({ message: assistantMessage, toolResults }, signal);
				const boundaryContinue = await this.runTurnEndBoundary(
					turnIndex,
					assistantMessage,
					messageEntryId,
					toolResults,
					batch.entryIds,
					ctx,
				);
				for (const message of this.boundaryMessages.splice(0)) yield { type: "user_message", message };
				state.turnIndex++;
				// Custom messages sent with triggerTurn:false while the turn ran land now (pi 0.84.4).
				for (const held of this.afterTurn.splice(0)) await this.commitMessage(held, ctx);

				// tau guard: a model whose output keeps hitting the cap cannot finish its tool
				// call; end the run instead of spinning to max_turns.
				const truncatedOut = lengthStreak >= MAX_LENGTH_TRUNCATED_TURNS;
				if (decision?.action === "end" || truncatedOut) {
					yield* this.announceEnd(ctx);
					return "completed";
				}
				explicitContinue = boundaryContinue;
				if (this.extensionInputs) await this.finishInputs();
				pending = this.steering.drain();
				pendingQueue = this.steering;
				// P53c (yo-agent): a reply the output cap cut off goes on with one more request, not an error.
				const cutOff = assistantMessage.stopReason === "length" && toolCalls.length === 0;
				continuedReplies = cutOff ? continuedReplies + 1 : 0;
				if (cutOff && continuedReplies <= this.settings.continueAfterLength && pending.length === 0) {
					pendingQueue = undefined; // Synthetic continuation, never returned to either queue.
					pending.push({
						role: "custom",
						customType: CONTINUE_AFTER_LENGTH,
						content: CONTINUE_AFTER_LENGTH_TEXT,
						display: false,
						timestamp: Date.now(),
					});
				}
				if (hasMoreToolCalls || pending.length > 0) explicitContinue = false;
			}

			// The run would stop here: follow-ups continue it — not an aborted one, which leaves them queued (P78a).
			const followUps = signal.aborted ? [] : this.followUp.drain();
			if (followUps.length > 0) {
				pending = followUps;
				pendingQueue = this.followUp;
				explicitContinue = false;
				continue;
			}
			// No natural request was selected: fulfill a turn_end continue with one context-only request.
			if (explicitContinue) {
				explicitContinue = false;
				continue;
			}
			break;
		}
		yield* this.announceEnd(ctx);
		return "completed";
	}

	/**
	 * Run the actionable turn_end boundary: drafts land in order, and a continue
	 * request is honored for a completed turn with runnable context, or (P74) for an
	 * errored turn whose failed reply has left the context (the last non-system message
	 * is not the assistant's).
	 */
	private async runTurnEndBoundary(
		turnIndex: number,
		message: AssistantMessage,
		messageEntryId: string,
		toolResults: ToolResultMessage[],
		toolResultEntryIds: string[],
		ctx: ExtensionContext,
		failure?: TauError,
	): Promise<boolean> {
		const extensions = this.host.extensions;
		if (!extensions) return false;
		const outcome = replyOutcome(message, failure);
		const boundary = await extensions.runTurnEnd(
			{ turnIndex, message, toolResults, messageEntryId, toolResultEntryIds, outcome, ...(failure ? { failure } : {}) },
			ctx,
		);
		await this.commitBoundaryDrafts(boundary.entries, "turn_end", ctx);
		if (!boundary.continue || outcome === "aborted") return false;
		if (outcome === "error") {
			if (this.lastContextMessage()?.role !== "assistant") return true;
			extensions.reportError(
				"turn_end",
				"turn_end asked to run an errored turn again with the failed reply still in context",
			);
			return false;
		}
		if (!this.canContinue()) {
			extensions.reportError("turn_end", "turn_end requested continuation without runnable model context");
			return false;
		}
		return true;
	}

	/** agent_end after every queued write landed. */
	private async *announceEnd(ctx: ExtensionContext): AsyncGenerator<AgentEvent> {
		if (this.extensionInputs) await this.finishInputs();
		await this.host.log.flushWrites();
		await this.host.extensions?.notifyAgentEnd(this.host.log.messages, ctx);
		yield { type: "agent_end", messages: this.host.log.messages };
	}

	/** End an aborted run or one whose queued input was withdrawn before the first turn. */
	private async *endRun(ctx: ExtensionContext): AsyncGenerator<AgentEvent> {
		this.host.nestedCalls.clear();
		yield* this.announceEnd(ctx);
	}

	/** Closing a consumer must not close the producer before it records the batch. */
	private async *publishBatch(execution: AsyncGenerator<AgentEvent>): AsyncGenerator<AgentEvent> {
		for (;;) {
			const next = await execution.next();
			if (next.done) return;
			let received = false;
			try {
				yield next.value;
				received = true;
			} finally {
				if (!received) {
					this.host.abort();
					for await (const _event of execution) {
						// Drain in source order, including tools already running at cancellation.
					}
				}
			}
		}
	}

	private async cancelUnstarted(calls: ToolCall[], ctx: ExtensionContext): Promise<void> {
		const batch: ToolBatch = { messages: [], entryIds: [], terminate: [] };
		for (const call of calls) await this.commitToolResult(call, errorResult("Operation aborted"), ctx, batch);
	}

	private async *truncatedBatch(
		calls: ToolCall[],
		ctx: ExtensionContext,
		batch: ToolBatch,
	): AsyncGenerator<AgentEvent> {
		for (const toolCall of calls) {
			yield { type: "tool_start", toolCall };
			yield await this.commitToolResult(toolCall, errorResult(truncatedToolCallText(toolCall.name)), ctx, batch);
		}
	}

	/** Commit one tool result to messages/session and produce the AgentEvent pair tail (ToolBatchHost.commit). */
	async commitToolResult(
		toolCall: ToolCall,
		outcome: ToolOutcome,
		ctx: ExtensionContext,
		batch: ToolBatch,
	): Promise<AgentEvent> {
		const { durationMs, usage: ownUsage, terminate, ...result } = normalizeToolOutcome(toolCall.name, outcome);
		// The calls this tool made through ctx.executeTool() and their usage (pi).
		const nested = this.host.nestedCalls.takeRecord(toolCall.id);
		const usage = nested?.usage ? (ownUsage ? combineUsage(ownUsage, nested.usage) : nested.usage) : ownUsage;
		const toolResultMessage: ToolResultMessage = {
			role: "toolResult",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			content: result.content,
			isError: result.isError === true,
			timestamp: Date.now(),
			...(result.details !== undefined ? { details: result.details } : {}),
			...(durationMs !== undefined ? { durationMs } : {}),
			...(usage ? { usage } : {}),
			...(nested?.calls ? { nestedCalls: nested.calls } : {}),
		};
		const committed = await this.commitMessageWithId(toolResultMessage, ctx);
		const logged = committed.message as ToolResultMessage;
		batch.messages.push(logged);
		batch.entryIds.push(committed.entryId);
		batch.terminate.push(terminate === true);
		// P77a: the event carries the result as logged — after message_end handlers (a tool result's
		// images are shrunk there, @yophon/tau-tools' createToolResultImages), as assistant_message does.
		const shown = logged === toolResultMessage ? result : loggedToolResult(result, logged);
		return {
			type: "tool_result",
			toolCall,
			result: terminate ? { ...shown, terminate } : shown,
			...(durationMs !== undefined ? { durationMs } : {}),
		};
	}
}

/** Text of the latest user/custom message — the "prompt" a resumed run answers. */
function lastPromptText(messages: readonly AgentMessage[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role === "user") return userContentText(message.content);
		if (message.role === "custom") {
			return typeof message.content === "string" ? message.content : userContentText(message.content);
		}
	}
	return "";
}

/**
 * How a reply ends its turn (P78a): one rule whether the transport threw or answered with response_end.
 * Read after message_end handlers, as the tool calls are; a thrown failure is never a completed turn.
 */
function replyOutcome(message: AssistantMessage, failure: TauError | undefined): ActivityOutcome {
	if (message.stopReason === "aborted") return "aborted";
	return failure || message.stopReason === "error" ? "error" : "completed";
}

/** Error text for a tool call of a length-truncated response, verbatim from pi 0.80.4. */
function truncatedToolCallText(toolName: string): string {
	return `Tool call "${toolName}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`;
}

/** A tool result as its logged message has it (P77a): content, isError and details from the message. */
function loggedToolResult(result: ToolResult, logged: ToolResultMessage): ToolResult {
	const { details: _details, isError, ...rest } = result;
	return {
		...rest,
		content: logged.content,
		...(isError !== undefined || logged.isError ? { isError: logged.isError } : {}),
		...(logged.details !== undefined ? { details: logged.details } : {}),
	};
}

/** Input content after input handlers: rewritten text replaces the text blocks; images follow the handlers. */
function rewrittenInput(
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
