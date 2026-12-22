// @yophon/tau-kernel/loop (P114): the standard turn loop for a host that keeps its own messages. One
// call answers an input or resumes an unanswered history, with no AgentCore, session log or extension
// registry: this entry has no value path to them or to the tool batch (loop-entry.test.ts checks
// the metafile). Tools come from @yophon/tau-kernel/loop/tools.
// From pi 1.4.0 packages/agent/src/agent-loop.ts (agentLoop, agentLoopContinue): the caller passes the
// history and the model stream on every call. tau deviates: one function (an omitted `input` resumes),
// and a history with a missing tool result is refused, never repaired (toolResultMessage writes one). From pi
// coding-agent/src/core/session-manager.ts: messages are appended one at a time; here the append also
// says whether the message ends the run, so a host stores both in one write.
// Only assembly: turn control, stream reading, commits and input state are the standard TurnLoop
// (what createTurnLoop builds; taken directly, since no agent reads the factory's capabilities),
// LoopCommitter and LoopInput, as in the default Agent (standalone-loop.test.ts compares the two).
import { AbortHandle, abandonRun } from "./abort.ts";
import type { AgentEvent } from "./agent-core.ts";
import { TauError } from "./errors.ts";
import type { ExtensionContext, ThinkingLevel } from "./extensions.ts";
import { type LoopCommitLog, LoopCommitter } from "./loop-commit.ts";
import type { LoopSessionPort, LoopToolPort, LoopToolSource } from "./loop-contract.ts";
import { LoopInput } from "./loop-input.ts";
import { copyJson, deepFreeze, isDeepFrozen } from "./message-copy.ts";
import {
	type AgentMessage,
	isSent,
	type ToolCall,
	type ToolResultMessage,
	toolCallsOf,
	type UserContent,
} from "./messages.ts";
import { refuseToolCalls } from "./no-tools.ts";
import type { TauAbortSignal } from "./platform.ts";
import type { ChatTransport } from "./transport.ts";
import { TurnLoop } from "./turn-loop.ts";

/** Marks what fixedTools() returns; registered, so two copies of the kernel agree on it. */
const loopTools: unique symbol = Symbol.for("@yophon/tau-kernel/loop/tools");

/** The tools of a run, made by fixedTools() of @yophon/tau-kernel/loop/tools. Opaque: a host only passes it on. */
export interface LoopTools {
	readonly [loopTools]: true;
}

export interface LoopOptions {
	model: string;
	transport: ChatTransport;
	/** Omitted: resume a history whose last message is not yet answered. */
	input?: UserContent;
	/** Every tool call in it has its result (inspectHistory). Copied unless frozen all the way down. */
	history?: readonly AgentMessage[];
	systemPrompt?: string;
	thinkingLevel?: ThinkingLevel;
	signal?: TauAbortSignal;
	/** As AgentOptions.maxTurnsPerPrompt: a cap on model turns, TauError("max_turns") past it. Omitted: none. */
	maxTurns?: number;
	/** What fixedTools() returned. Omitted: nothing is declared, and a call the model makes anyway gets a paired error result. */
	tools?: LoopTools;
	/**
	 * Called with each message, in order, before its event is published and before a tool it calls
	 * starts; a rejection stops the run there. The message is frozen. `info.final`: once this message
	 * is stored, the run asks the model nothing more — a reply that runs no tool call, or the last
	 * result of a batch whose every result asked to end (terminate). Store it with the message, in one
	 * write. It describes the history, not how the run ended: a batch that unanimously asked to end is
	 * final also when the run was cancelled meanwhile or its consumer had left, and a failed or cancelled
	 * reply is final too (inspectHistory's `ended` is false for it: it can be resumed). Any other last message
	 * is not final and that history can be resumed: after the turn limit, three replies in a row cut
	 * off inside a tool call, a rejected write, or a cancelled or abandoned batch whose results are
	 * abort errors (they carry no terminate).
	 */
	append?: (message: AgentMessage, info: { readonly final: boolean }) => void | Promise<void>;
}

const invalid = (message: string): TauError => new TauError("invalid_options", `Invalid history: ${message}`);
const invalidReply = (message: string): TauError => new TauError("invalid_response", `Invalid reply: ${message}`);
const MISSING_RESULT = "missing tool result";

/** What inspectHistory found. */
export interface HistoryState {
	/** The last message that is not a system message. */
	last?: AgentMessage;
	/** The tool calls still missing a result, in call order. */
	pending: ToolCall[];
	/** The last run finished: `last` is a complete reply (not failed or cancelled) and nothing is pending. */
	ended: boolean;
}

/**
 * What a host reads back from its store. A run takes a history only when `pending` is empty: append a
 * toolResultMessage() for each call first. With `ended`, there is nothing to resume.
 * Throws TauError("invalid_options") for a result without its call, a call id used twice at once, or a call
 * left without its result while other messages follow.
 */
export function inspectHistory(history: readonly AgentMessage[]): HistoryState {
	return inspect(history, invalid);
}

function inspect(history: readonly AgentMessage[], invalid: (message: string) => TauError): HistoryState {
	const pending = new Map<string, ToolCall>();
	let last: AgentMessage | undefined;
	for (const message of history) {
		if (message.role === "system") continue;
		if (message.role === "toolResult") {
			if (pending.get(message.toolCallId)?.name !== message.toolName || !pending.delete(message.toolCallId))
				throw invalid("unpaired tool result");
		} else {
			if (pending.size) throw invalid(MISSING_RESULT);
			// A failed or cancelled reply runs none of its calls, so they wait for no result.
			if (message.role === "assistant" && isSent(message))
				for (const call of toolCallsOf(message)) {
					if (pending.has(call.id)) throw invalid("duplicate tool call");
					pending.set(call.id, call);
				}
		}
		last = message;
	}
	return { last, pending: [...pending.values()], ended: last?.role === "assistant" && isSent(last) && !pending.size };
}

/** The message that answers `call` in a history: for a call whose result an interrupted run never stored. */
export function toolResultMessage(
	call: ToolCall,
	content: string | ToolResultMessage["content"],
	{ isError = false }: { isError?: boolean } = {},
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: typeof content === "string" ? [{ type: "text", text: content }] : content,
		isError,
		timestamp: Date.now(),
	};
}

function withoutTools(commit: Parameters<LoopToolSource>[0]): LoopToolPort {
	const refuse = refuseToolCalls(commit);
	return {
		clearPending() {},
		clearNested() {},
		computeLoadout: () => ({ declared: [], hidden: new Set() }),
		requestTools: () => ({ has: () => false, executionMode: () => undefined }),
		runSequential: refuse,
		runParallel: refuse,
	};
}

/**
 * Run the standard loop over a private copy of `history`. Events are the default Agent's, ending with
 * agent_end (the whole history, frozen) and agent_settled. A run that throws or whose consumer leaves
 * has no agent_end: `append` is where a host sees every message either way.
 */
export async function* runLoop(options: LoopOptions): AsyncGenerator<AgentEvent> {
	const { model, transport, input, maxTurns = Infinity } = options;
	if (typeof maxTurns !== "number" || !(maxTurns >= 1)) throw new TauError("invalid_options", "Invalid maxTurns");
	if (options.tools !== undefined && !options.tools?.[loopTools])
		throw new TauError("invalid_options", "tools must be what fixedTools() of @yophon/tau-kernel/loop/tools returns");
	const tools = (options.tools ?? withoutTools) as unknown as LoopToolSource;
	const messages = (options.history ?? []).map((message) =>
		isDeepFrozen(message) ? message : deepFreeze(copyJson(message)),
	);
	if (inspectHistory(messages).pending.length) throw invalid(MISSING_RESULT);
	let snapshot: readonly AgentMessage[] | undefined;
	const current = () => (snapshot ??= Object.freeze([...messages]));
	const abort = new AbortHandle();
	const ctx: ExtensionContext = {
		model,
		signal: abort.signal,
		get messages() {
			return current();
		},
	};
	const unavailable = async () => {
		throw new TauError("unsupported", "No session log");
	};
	// Calls of the last reply whose results are not committed yet.
	let open = 0;
	const session: LoopSessionPort & LoopCommitLog = {
		get messages() {
			return current();
		},
		async record(message: AgentMessage, onRecorded?: () => void, ending?: boolean) {
			// No queue, hook or continuation feeds this loop, so the turn loop requests again only for
			// tool results, and not when the whole batch asked to end (`ending`, from the committer).
			let entry = message;
			let final = false;
			if (message.role === "assistant") {
				// The committer froze the reply (loop-commit.ts): the turn loop publishes this object and
				// runs its calls from it, so it is stored as it is, and an event's consumer cannot add or
				// edit a call. A call id used twice is refused here, before the reply is stored or a tool starts.
				open = inspect([message], invalidReply).pending.length;
				final = !open;
			} else if (message.role === "toolResult") {
				// Also the committer's own, frozen: a copy that shares nothing with what the tool returned.
				final = !--open && ending === true;
			} else {
				// Anything else is stored as a frozen copy; the caller's own object stays theirs.
				entry = deepFreeze(copyJson(message));
			}
			if (options.append) await options.append(entry, { final });
			messages.push(entry);
			snapshot = undefined;
			onRecorded?.();
			return String(messages.length);
		},
		async flushWrites() {},
		async recoverInterruptedBatch() {},
		assertTranscriptMatchesLog: unavailable,
		appendCustom: unavailable,
	};
	const commit = new LoopCommitter({ extensions: undefined, log: session, nested: { take: () => undefined } });
	const queues = { steeringMode: "one-at-a-time", followUpMode: "one-at-a-time" } as const;
	const driver = new TurnLoop(
		{
			input: new LoopInput({ extensions: undefined, extensionContext: () => ctx, takesInput: () => true }, queues),
			session,
			commit,
			tools: tools((call, outcome, context, batch) => commit.commitToolResult(call, outcome, context, batch)),
			run: { enterLoop() {}, exitLoop() {}, abort: () => abort.abort() },
			model: {
				model,
				transport,
				thinkingLevel: options.thinkingLevel,
				labels: () => ({ api: transport.api ?? "unknown", provider: transport.provider ?? "unknown" }),
			},
			hooks: { extensions: undefined, context: () => ctx },
		},
		{
			...queues,
			systemPrompt: options.systemPrompt,
			maxTurnsPerPrompt: maxTurns,
			verifyTranscript: false,
			toolExecution: "parallel",
			continueAfterLength: 0,
			finishTurn: undefined,
		},
	);
	abort.follow(options.signal);
	const run: AsyncGenerator<AgentEvent, unknown> =
		input === undefined ? driver.resume(abort.signal) : driver.prompt(input, abort.signal);
	let step: IteratorResult<AgentEvent, unknown> | undefined;
	let left = false;
	try {
		// Not yield*: that would close the driver when the consumer leaves; abandonRun aborts it and runs
		// it to its end, so `append` gets the reply cut short and the results of the batch in flight.
		for (step = await run.next(); !step.done; step = await run.next()) {
			left = true;
			yield step.value;
			left = false;
		}
		yield { type: "agent_settled", aborted: abort.signal.aborted || step.value === "aborted" };
	} finally {
		try {
			if (left) await abandonRun(abort, run);
			else if (!step?.done) abort.abort();
		} finally {
			abort.unfollow();
		}
	}
}
