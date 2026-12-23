// The standard agent loop (P88 split it out of agent.ts; structure from pi agent-loop.ts runLoop and
// agent-session.ts _runAgentPrompt/_handlePostAgentRun): input hooks, before_agent_start, the
// loadout declaration, a prompt's runs and their turns, the turn_end and agent_before_settle
// boundaries, tool batches and their results. P94: a LoopDriver over the agent's ports
// (loop-contract.ts) — the input state is loop-input.ts's, commits loop-commit.ts's, the run's
// operation and settlement run-lifecycle.ts's, the log session-coordinator.ts's. Only the default
// entry (agent.ts), the standard parts' entry (standard.ts, P100) and the lightweight loop (loop.ts)
// import this module.
// P108: createTurnLoop declares what the loop takes and dispatches (LoopCapabilities): every input,
// tool batches and every run event.

import type { AgentEvent } from "./agent-core.ts";
import { TauError, toError } from "./errors.ts";
import type { ActivityOutcome, BoundaryDraft, ExtensionContext } from "./extensions.ts";
import type { LoopCapabilities, LoopDriver, LoopFactory, LoopPorts, TurnLoopSettings } from "./loop-contract.ts";
import { handledInput } from "./loop-input.ts";
import { requestMessages } from "./message-copy.ts";
import {
	type AgentMessage,
	type AssistantMessage,
	type CustomMessage,
	emptyUsage,
	isSent,
	type SystemMessage,
	type ToolResultMessage,
	toolCallsOf,
	type UserContent,
	type UserMessage,
	userContentText,
} from "./messages.ts";
import { refuseCalls } from "./no-tools.ts";
import type { PendingMessageQueue } from "./pending-queue.ts";
import type { TauAbortSignal } from "./platform.ts";
import {
	diffSystemPromptSections,
	getCurrentSystemMessage,
	getCurrentTools,
	getToolStateChanges,
} from "./projection.ts";
import type { ToolBatch } from "./tool-outcome.ts";
import { withoutHiddenDeclarations } from "./tool-state.ts";
import { pullResponse } from "./turn-stream.ts";

/** Consecutive turns whose tool calls were cut off by the output cap before the run ends (tau guard). */
const MAX_LENGTH_TRUNCATED_TURNS = 3;

/** P53c: the hidden message that asks for the rest of a reply the output cap cut off (yo-agent's "请继续"). */
const CONTINUE_AFTER_LENGTH = "continue_after_length";
const CONTINUE_AFTER_LENGTH_TEXT =
	"Your previous reply was cut off by the output limit. Continue exactly where it stopped, without repeating what you already wrote.";

export class TurnLoop implements LoopDriver {
	private readonly ports: LoopPorts;
	private readonly settings: TurnLoopSettings;
	/** Whether the run in progress had its agent_end. */
	private ended = false;

	constructor(ports: LoopPorts, settings: TurnLoopSettings) {
		this.ports = ports;
		this.settings = settings;
	}

	/** A prompt's body: recover an interrupted batch, input hooks, the user message, the runs. */
	async *prompt(input: UserContent, signal: TauAbortSignal): AsyncGenerator<AgentEvent, ActivityOutcome | undefined> {
		const { session, hooks } = this.ports;
		await session.recoverInterruptedBatch();
		const ctx = hooks.context();
		const extensions = hooks.extensions;

		const content = extensions ? await handledInput(extensions, input, ctx, { source: "interactive" }) : input;
		if (content === undefined) {
			yield { type: "agent_end", messages: session.messages };
			return undefined;
		}

		const systemPrompt = await this.applyBeforeAgentStart(userContentText(content), ctx);
		await this.ports.commit.commitMessage({ role: "user", content, timestamp: Date.now(), origin: "prompt" }, ctx);
		await extensions?.notifyAgentStart(ctx);
		return yield* this.runLoop(ctx, systemPrompt, signal);
	}

	/**
	 * A resume's body: the loop without new user input — the continuation behind
	 * sendMessage({triggerTurn:true}) while idle (pi's _runAgentPrompt for app messages). P122: refused
	 * when the model has nothing to answer and no queued or held message brings something new.
	 */
	async *resume(signal: TauAbortSignal): AsyncGenerator<AgentEvent, ActivityOutcome> {
		const { session, hooks, input } = this.ports;
		await session.recoverInterruptedBatch();
		const held = input.takeNextTurn();
		input.restoreNextTurn(held);
		if (!endsOpen(session.messages.filter(isSent)) && held.length === 0 && !input.hasQueuedMessages())
			throw new TauError("invalid_state", "Nothing to resume: the conversation is empty or already answered");
		const ctx = hooks.context();
		const systemPrompt = await this.applyBeforeAgentStart(lastPromptText(session.messages), ctx);
		await hooks.extensions?.notifyAgentStart(ctx);
		return yield* this.runLoop(ctx, systemPrompt, signal);
	}

	/**
	 * before_agent_start for a run: extensions rewrite the system prompt and may
	 * inject custom messages. Shared by prompt() and resume() — resume() used the
	 * base prompt, dropping e.g. injected skills and the provider's prompt cache (HF-10).
	 */
	private async applyBeforeAgentStart(promptText: string, ctx: ExtensionContext): Promise<string> {
		const base = this.settings.systemPrompt ?? "";
		const extensions = this.ports.hooks.extensions;
		// The run records the loadout in the transcript; restored tools that did not
		// register by now are dropped, so a tool that never registers does not stay pending (pi).
		if (!extensions) {
			this.ports.tools.clearPending();
			await this.declareLoadout(base);
			return base;
		}
		const beforeStart = await extensions.runBeforeAgentStart(promptText, base, ctx);
		this.ports.tools.clearPending();
		// The rewritten prompt is logged like any other (D27, deviation from pi's
		// unrecorded forced prompt): the model must only ever see what the log holds.
		await this.declareLoadout(beforeStart.systemPrompt);
		for (const injected of beforeStart.messages) {
			await this.ports.commit.commitMessage(customMessage(injected), ctx);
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
		const { session } = this.ports;
		await session.flushWrites();
		const current = getCurrentSystemMessage(session.messages);
		const sections = diffSystemPromptSections(current?.sections ?? {}, promptText === "" ? {} : { prompt: promptText });
		const loadout = this.ports.tools.computeLoadout();
		this.ports.input.setHiddenDeclarations(loadout.hidden);
		// The port declares only tools with a schema; the preflight guard answers a call to a
		// schemaless one with a paired error result (HF-8).
		const tools = getToolStateChanges(getCurrentTools(session.messages), loadout.declared);
		if (!sections && tools.toolsAdded.length === 0 && tools.toolsRemoved.length === 0) return;
		const update: SystemMessage = {
			role: "system",
			content: "",
			...(sections ? { sections } : {}),
			...(tools.toolsAdded.length > 0 ? { toolsAdded: tools.toolsAdded } : {}),
			...(tools.toolsRemoved.length > 0 ? { toolsRemoved: tools.toolsRemoved } : {}),
			timestamp: Date.now(),
		};
		await session.record(update);
	}

	/**
	 * Commit custom messages that were held. P113: each leaves `held` when the log confirms it, and
	 * `restore` puts what a failed write left back to the front of its queue, as steering does (P81).
	 */
	private async land(
		held: CustomMessage[],
		restore: (left: CustomMessage[]) => void,
		ctx: ExtensionContext,
	): Promise<void> {
		try {
			while (held.length > 0) await this.ports.commit.commitMessageWithId(held[0], ctx, () => held.shift());
		} finally {
			restore(held);
		}
	}

	/** Commit the custom messages held for after a turn (triggerTurn:false; pi 0.84.4). */
	private landAfterTurn(ctx: ExtensionContext): Promise<void> {
		const { input } = this.ports;
		return this.land(input.takeAfterTurn(), (left) => input.restoreAfterTurn(left), ctx);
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
		const { input, hooks, run: boundary, session } = this.ports;
		const extensions = hooks.extensions;
		boundary.enterLoop();
		// What an earlier run left, or a tool's late executeTool(), belongs to no call of this run.
		this.ports.tools.clearNested();
		this.ended = false;
		const state = { turnIndex: 0 };
		let outcome: ActivityOutcome = "completed";
		let queuedRun: boolean;
		try {
			// Custom messages held for "the next turn" (sendMessage deliverAs:"nextTurn")
			// enter the conversation before this run's first LLM call, as in pi.
			await this.land(input.takeNextTurn(), (left) => input.restoreNextTurn(left), ctx);
			// P127: a resume that only the queue gives a reason for starts with what is queued. A request
			// without it would end with the model's own answer, which some endpoints refuse.
			queuedRun = !endsOpen(session.messages.filter(isSent)) && input.hasQueuedMessages();
			for (let run = 0; ; run++) {
				this.ended = false;
				if (run > 0) await extensions?.notifyAgentStart(ctx);
				// agent_start can withdraw the only reason for starting this run.
				if (!queuedRun || input.hasQueuedMessages())
					outcome = yield* this.runTurns(ctx, systemPrompt, signal, state, queuedRun);
				yield* this.announceEnd(ctx);
				if (input.hasPendingInputs) await input.finishInputs();
				if (signal.aborted || outcome === "aborted") break;
				queuedRun = input.hasQueuedMessages();
				if (queuedRun) continue;
				const settle: { entries: BoundaryDraft[]; continue: boolean } = extensions
					? await extensions.runBeforeSettle(outcome, ctx)
					: { entries: [], continue: false };
				yield* this.commitBoundaryDrafts(settle.entries, "agent_before_settle", ctx);
				if (signal.aborted) break;
				if (input.hasPendingInputs) await input.finishInputs();
				if (!settle.continue && !input.hasQueuedMessages()) break;
				// An explicit continuation with its own context can answer that first.
				queuedRun = !settle.continue || !endsOpen(session.messages);
				if (!this.canContinue()) {
					// Nothing is queued, so it was the handler that asked.
					extensions?.reportError(
						"agent_before_settle",
						"agent_before_settle requested continuation without runnable model context",
					);
					break;
				}
			}
		} catch (error) {
			// P122: a run that throws (a channel that threw before it returned a stream, max_turns, a failed
			// write) still ends for the extensions; the error goes on to the host.
			if (!this.ended) await extensions?.notifyAgentEnd(this.ports.session.messages, ctx, toError(error));
			throw error;
		} finally {
			boundary.exitLoop();
			// Custom messages held for after a turn (triggerTurn:false) still land (pi flushes them).
			await this.landAfterTurn(ctx);
		}
		return outcome;
	}

	/** Whether a request now has something to answer: the context does not end with the assistant, or messages are queued. */
	private canContinue(): boolean {
		return endsOpen(this.ports.session.messages) || this.ports.input.hasQueuedMessages();
	}

	/**
	 * Append a boundary handler's drafts in order (custom entries and custom messages). P45: hosts see
	 * the messages as they land (the TUI draws LSP diagnostics under the turn).
	 */
	private async *commitBoundaryDrafts(
		drafts: BoundaryDraft[],
		event: string,
		ctx: ExtensionContext,
	): AsyncGenerator<AgentEvent> {
		for (const draft of drafts) {
			if (draft.type === "custom") {
				await this.ports.session.appendCustom(draft.customType, draft.data);
			} else if (draft.type === "custom_message") {
				const message = customMessage(draft);
				const committed = await this.ports.commit.commitMessage(message, ctx);
				yield { type: "user_message", message: committed.role === "custom" ? committed : message };
			} else {
				this.ports.hooks.extensions?.reportError(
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
	 * the run would stop. Returns how the run ended; agent_end is the caller's.
	 */
	private async *runTurns(
		ctx: ExtensionContext,
		systemPrompt: string,
		signal: TauAbortSignal,
		state: { turnIndex: number },
		queuedRun: boolean,
	): AsyncGenerator<AgentEvent, ActivityOutcome> {
		const { input, session: log, tools, model, commit, hooks } = this.ports;
		const extensions = hooks.extensions;
		const { finishTurn, maxTurnsPerPrompt } = this.settings;
		let lengthStreak = 0;
		/** P53c: replies cut off by the output cap continued in a row. */
		let continuedReplies = 0;
		// The run's transport: a setModel mid-run changes the model sent, the channel from the next run
		// (P70). prepare_request handlers may route a single request elsewhere (P76).
		const runTransport = model.transport;
		let explicitContinue = false;
		// The initial request has its own input. Queue-driven runs take the input
		// that woke them, prioritizing steering over follow-ups (P81).
		let pendingQueue: PendingMessageQueue | undefined =
			queuedRun && !input.steering.hasItems() ? input.followUp : input.steering;
		let pending = pendingQueue.drain();
		while (true) {
			let hasMoreToolCalls = true;
			while (hasMoreToolCalls || pending.length > 0) {
				// Abort observed between turns (e.g. signalled during tool execution) ends
				// the run before the next LLM call instead of waiting to fail inside it.
				if (signal.aborted) {
					pendingQueue?.restore(pending);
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
					pending = input.steering.drain();
					pendingQueue = input.steering;
				}

				const turnIndex = state.turnIndex;
				// Advance before yielding: the consumer may stop after any user_message.
				let delivered = 0;
				try {
					await extensions?.notifyTurnStart(turnIndex, ctx);
					while (delivered < pending.length && !signal.aborted) {
						const { message } = await commit.commitMessageWithId(pending[delivered], ctx, () => {
							// A projection read may fail after the log accepted this input. P113: the commit port
							// confirms exactly once per stored message, also for a log that never calls back.
							delivered++;
						});
						yield { type: "user_message", message: message as UserMessage | CustomMessage };
					}
				} finally {
					if (delivered < pending.length) pendingQueue?.restore(pending.slice(delivered));
				}
				pending = [];
				if (signal.aborted) return "aborted";

				// The request is the log's projection: declare prompt/tool changes as a system
				// message first, then check the projection against one rebuilt from the log.
				await this.declareLoadout(systemPrompt);
				// The tools this request declares are the ones its calls may use: a tool that
				// changes mid-batch (registered, deactivated) takes effect from the next request (pi).
				const toolSnapshot = tools.requestTools();
				await log.flushWrites();
				if (this.settings.verifyTranscript) await log.assertTranscriptMatchesLog();
				const requested = log.messages;
				let request: AgentMessage[] = extensions
					? await extensions.runContext(log.messages, ctx)
					: requestMessages(log.messages);
				// P122: failed and aborted replies stay in the history and are never sent, whatever the channel.
				request = withoutHiddenDeclarations(request, input.hiddenDeclarations).filter(isSent);
				// P76 (pi prepareRequest): where this one request goes; the agent's model stays as it is.
				const route = extensions
					? await extensions.runPrepareRequest({ turnIndex, transport: runTransport, model: model.model, signal }, ctx)
					: { transport: runTransport, model: model.model };

				const labels = model.labels();
				const partial: AssistantMessage = {
					role: "assistant",
					content: [],
					api: labels.api,
					provider: labels.provider,
					model: model.model,
					usage: emptyUsage(),
					// A streaming partial is unfinished (pi 0.83.0); the final message lands a concrete reason.
					stopReason: "pending",
					timestamp: Date.now(),
				};
				const requestStart = partial.timestamp;
				await extensions?.notifyMessageStart(partial, ctx);

				// P77a: headers, provider events and prices are the host's wrapped transport's
				// (@yophon/tau-providers createProviderEvents, withPricing), inside the stream.
				const thinkingLevel = model.thinkingLevel;
				const stream = route.transport({
					messages: request,
					signal,
					model: route.model,
					...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
				});
				const streamed = yield* pullResponse(hooks, stream, partial, ctx, requestStart, signal);
				// P78a: the response_end message is final; without one the transport threw or the stream ran
				// out, and that failure is what turn_end carries.
				const streamFailure = streamed.failure;
				if (streamFailure) {
					// As in pi (agent-loop.ts streamAssistantResponse): a stream failure does not
					// throw — it becomes an assistant message with stopReason error/aborted that
					// enters the conversation and the session, then the run ends normally.
					// The partial keeps its request-start timestamp (pi), whatever the failure time.
					partial.stopReason = streamFailure.code === "aborted" ? "aborted" : "error";
					partial.errorMessage = streamFailure.message;
					partial.durationMs = Math.max(0, Date.now() - requestStart);
				}
				const reply = await commit.commitReply(streamed.message ?? partial, ctx);
				const assistantMessage = reply.message;
				const messageEntryId = reply.entryId;
				yield { type: "assistant_message", message: assistantMessage };

				// P78a: one path for a failed turn, whether the transport threw or handed back an error/aborted
				// reply with response_end. Its tool calls never run (P76, pi agent-loop.ts); error/aborted are
				// hard exits (D14): finishTurn's decision is ignored and no queue is polled — queued messages
				// get a continuation run, or wait out an abort. Drafts still land. P74: a turn_end handler that
				// took the failed reply out of the context, or (P122) changed what the request would say, may ask
				// for an errored turn again, not counted
				// against the turn budget — @yophon/tau-ext-compaction's overflow recovery, @yophon/tau-ext-retry's
				// retries and model fallback (P76: the kernel retries nothing itself; turn_end gets the failure).
				const outcome = replyOutcome(assistantMessage, streamFailure);
				if (outcome !== "completed") {
					await finishTurn?.({ message: assistantMessage, toolResults: [] }, signal);
					const again = yield* this.runTurnEndBoundary(
						turnIndex,
						assistantMessage,
						messageEntryId,
						[],
						[],
						ctx,
						requested,
						streamFailure,
					);
					// As after any turn: custom messages sent with triggerTurn:false while it ran land now (pi 0.84.4).
					await this.landAfterTurn(ctx);
					if (again) {
						// An abort meanwhile ends the run at the top.
						hasMoreToolCalls = true;
						continue;
					}
					state.turnIndex++;
					return outcome;
				}

				const toolCalls = toolCallsOf(assistantMessage);
				const batch: ToolBatch = { messages: [], entryIds: [], terminate: [] };
				const toolResults = batch.messages;
				if (toolCalls.length > 0 && assistantMessage.stopReason === "length") {
					// A length stop may have cut the arguments off: fail every call instead of
					// running possibly borked ones (pi 0.80.4). tau routes them through the
					// immediate-result path, like any call that never executes.
					yield* refuseCalls(commit, toolCalls, truncatedToolCallText, ctx, batch);
				} else {
					// pi dispatch semantics (agent-loop.ts): global sequential config or any
					// sequential-marked tool in the batch downgrades the whole batch.
					const forceSequential =
						this.settings.toolExecution === "sequential" ||
						toolCalls.some((tc) => toolSnapshot.executionMode(tc.name) === "sequential");
					yield* forceSequential || toolCalls.length <= 1
						? tools.runSequential(toolCalls, toolSnapshot, ctx, signal, batch)
						: tools.runParallel(toolCalls, toolSnapshot, ctx, signal, batch);
				}
				// Early termination needs every finalized result of the batch to ask for it (pi).
				const terminate = batch.terminate.length > 0 && batch.terminate.every(Boolean);
				hasMoreToolCalls = toolCalls.length > 0 && !terminate;
				lengthStreak = assistantMessage.stopReason === "length" && toolCalls.length > 0 ? lengthStreak + 1 : 0;

				const decision = await finishTurn?.({ message: assistantMessage, toolResults }, signal);
				const boundaryContinue = yield* this.runTurnEndBoundary(
					turnIndex,
					assistantMessage,
					messageEntryId,
					toolResults,
					batch.entryIds,
					ctx,
					requested,
				);
				state.turnIndex++;
				// Custom messages sent with triggerTurn:false while the turn ran land now (pi 0.84.4).
				await this.landAfterTurn(ctx);

				// tau guard: a model whose output keeps hitting the cap cannot finish its tool
				// call; end the run instead of spinning to max_turns.
				const truncatedOut = lengthStreak >= MAX_LENGTH_TRUNCATED_TURNS;
				if (decision?.action === "end" || truncatedOut) {
					// P122: the run ends all the same, but a dropped request is said, not swallowed.
					if (boundaryContinue)
						extensions?.reportError(
							"turn_end",
							`turn_end asked to continue, but ${truncatedOut ? "the output limit cut off too many replies in a row" : "the host's finishTurn ended the run"}`,
						);
					return "completed";
				}
				explicitContinue = boundaryContinue;
				if (input.hasPendingInputs) await input.finishInputs();
				pending = input.steering.drain();
				pendingQueue = input.steering;
				// P53c (yo-agent): a reply the output cap cut off goes on with one more request, not an error.
				const cutOff = assistantMessage.stopReason === "length" && toolCalls.length === 0;
				continuedReplies = cutOff ? continuedReplies + 1 : 0;
				if (cutOff && continuedReplies <= this.settings.continueAfterLength && pending.length === 0) {
					pendingQueue = undefined; // Synthetic continuation, never returned to either queue.
					pending.push(
						customMessage({
							customType: CONTINUE_AFTER_LENGTH,
							content: CONTINUE_AFTER_LENGTH_TEXT,
							display: false,
						}),
					);
				}
			}

			// The run would stop here: follow-ups continue it — not an aborted one, which leaves them queued (P78a).
			const followUps = signal.aborted ? [] : input.followUp.drain();
			if (followUps.length > 0) {
				pending = followUps;
				pendingQueue = input.followUp;
				continue;
			}
			// No natural request was selected: fulfill a turn_end continue with one context-only request.
			if (!explicitContinue) break;
		}
		return "completed";
	}

	/**
	 * Run the actionable turn_end boundary: drafts land in order, and a continue
	 * request is honored for a completed turn with runnable context, or (P74, P122) for an
	 * errored turn, unless the failed reply is still in the history and nothing else changed:
	 * that would send the same request again.
	 */
	private async *runTurnEndBoundary(
		turnIndex: number,
		message: AssistantMessage,
		messageEntryId: string,
		toolResults: ToolResultMessage[],
		toolResultEntryIds: string[],
		ctx: ExtensionContext,
		requested: readonly AgentMessage[],
		failure?: TauError,
	): AsyncGenerator<AgentEvent, boolean> {
		const extensions = this.ports.hooks.extensions;
		if (!extensions) return false;
		const outcome = replyOutcome(message, failure);
		const boundary = await extensions.runTurnEnd(
			{ turnIndex, message, toolResults, messageEntryId, toolResultEntryIds, outcome, ...(failure ? { failure } : {}) },
			ctx,
		);
		yield* this.commitBoundaryDrafts(boundary.entries, "turn_end", ctx);
		if (!boundary.continue || outcome === "aborted") return false;
		if (outcome === "error") {
			if (!repeatsRequest(requested, this.ports.session.messages)) return true;
			extensions.reportError(
				"turn_end",
				"turn_end asked to run an errored turn again without changing its request: omit the failed reply or append a message",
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
		const { input, session, hooks } = this.ports;
		if (input.hasPendingInputs) await input.finishInputs();
		await session.flushWrites();
		this.ended = true;
		await hooks.extensions?.notifyAgentEnd(session.messages, ctx);
		yield { type: "agent_end", messages: session.messages };
	}
}

/**
 * What the standard loop takes and dispatches (P108): steering, follow-ups, tool batches (their events
 * need a tool execution that runs tools) and every event of a run. Pure, so bundles without it drop it.
 */
const STANDARD_CAPABILITIES: LoopCapabilities = /* @__PURE__ */ Object.freeze({
	events: /* @__PURE__ */ Object.freeze([
		"input",
		"before_agent_start",
		"agent_start",
		"turn_start",
		"context",
		"context_with_system",
		"prepare_request",
		"message_start",
		"message_update",
		"message_end",
		"tool_call",
		"before_tool_execution",
		"tool_execution_start",
		"tool_execution_update",
		"tool_execution_end",
		"tool_result",
		"turn_end",
		"agent_before_settle",
		"agent_end",
		"agent_settled",
	]),
	steering: true,
	followUp: true,
	tools: true,
});

/** The standard loop's factory: the default entry (agent.ts) passes it, and standard.ts exports it. */
export const createTurnLoop: LoopFactory = /* @__PURE__ */ Object.assign(
	(ports: LoopPorts, settings: TurnLoopSettings): LoopDriver => new TurnLoop(ports, settings),
	{ capabilities: STANDARD_CAPABILITIES },
);

/** Whether the last message that is not a system message is there to be answered. */
function endsOpen(messages: readonly AgentMessage[]): boolean {
	const said = messages.filter((message) => message.role !== "system");
	return said.length > 0 && said[said.length - 1].role !== "assistant";
}

/** What an extension injects or a boundary handler drafts, as the message it becomes: shown unless it says otherwise. */
function customMessage({
	customType,
	content,
	display = true,
	details,
}: Pick<CustomMessage, "customType" | "content"> & Partial<Pick<CustomMessage, "display" | "details">>): CustomMessage {
	return { role: "custom", customType, content, display, details, timestamp: Date.now() };
}

/** Text of the latest user/custom message — the "prompt" a resumed run answers. */
function lastPromptText(messages: readonly AgentMessage[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role === "user" || message.role === "custom") return userContentText(message.content);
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

/**
 * Whether running a failed turn again would send the request that just failed: its reply is still in the
 * history (which leaves it out of requests) and every other message is the one that was sent.
 */
function repeatsRequest(requested: readonly AgentMessage[], now: readonly AgentMessage[]): boolean {
	const before = requested.filter(isSent);
	const after = now.filter(isSent);
	return (
		now.length - after.length > requested.length - before.length &&
		after.length === before.length &&
		after.every((message, index) => message === before[index])
	);
}

/** Error text for a tool call of a length-truncated response, verbatim from pi 0.80.4. */
function truncatedToolCallText(toolName: string): string {
	return `Tool call "${toolName}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`;
}
