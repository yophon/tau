// P111 experiment. Like pi's agentLoop, the caller supplies history per run.
// Reuse tau's actual turn loop and message committer with a private in-memory transcript.
import { AbortHandle } from "../../packages/kernel/src/abort.ts";
import type { AgentEvent } from "../../packages/kernel/src/agent-core.ts";
import { TauError } from "../../packages/kernel/src/errors.ts";
import type { ExtensionContext } from "../../packages/kernel/src/extensions.ts";
import { LoopCommitter } from "../../packages/kernel/src/loop-commit.ts";
import type { LoopSessionPort, LoopToolPort } from "../../packages/kernel/src/loop-contract.ts";
import { LoopInput } from "../../packages/kernel/src/loop-input.ts";
import { copyJson, isDeepFrozen } from "../../packages/kernel/src/message-copy.ts";
import type { AgentMessage, ToolCall, UserContent } from "../../packages/kernel/src/messages.ts";
import { toolCallsOf } from "../../packages/kernel/src/messages.ts";
import { NO_TOOLS_TEXT } from "../../packages/kernel/src/no-tools.ts";
import type { TauAbortSignal } from "../../packages/kernel/src/platform.ts";
import { errorResult } from "../../packages/kernel/src/tools.ts";
import type { ChatTransport } from "../../packages/kernel/src/transport.ts";
import { createTurnLoop } from "../../packages/kernel/src/turn-loop.ts";

export interface LoopOptions {
	model: string;
	transport: ChatTransport;
	input?: UserContent;
	history?: readonly AgentMessage[];
	/** P112: a rejected write stops the loop before publication or tool dispatch. */
	append?: (message: AgentMessage) => void | Promise<void>;
	systemPrompt?: string;
	signal?: TauAbortSignal;
	maxTurns?: number;
	tools?: (commit: LoopCommitter) => LoopToolPort;
}

function freeze<T>(value: T): T {
	if (value && typeof value === "object") {
		for (const child of Object.values(value)) freeze(child);
		Object.freeze(value);
	}
	return value;
}

// The host may inspect an incomplete tail, but the driver only accepts paired history.
export function inspectHistory(history: readonly AgentMessage[]) {
	const pending = new Map<string, ToolCall>();
	let last: AgentMessage | undefined;
	for (const message of history) {
		if (message.role === "system") continue;
		if (message.role === "toolResult") {
			if (pending.get(message.toolCallId)?.name !== message.toolName || !pending.delete(message.toolCallId))
				throw new TauError("invalid_state", "Unpaired tool result");
		} else {
			if (pending.size) throw new TauError("invalid_state", "Missing tool result");
			if (message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted") {
				for (const call of toolCallsOf(message)) {
					if (pending.has(call.id)) throw new TauError("invalid_state", "Duplicate tool call");
					pending.set(call.id, call);
				}
			}
		}
		last = message;
	}
	return { last, pending: [...pending.values()] };
}

function withoutTools(commit: LoopCommitter): LoopToolPort {
	const refuse: LoopToolPort["runSequential"] = async function* (calls, _view, ctx, _signal, batch) {
		for (const call of calls) {
			yield { type: "tool_start", toolCall: call };
			yield await commit.commitToolResult(call, errorResult(`${NO_TOOLS_TEXT}: ${call.name}`), ctx, batch);
		}
	};
	return {
		clearPending() {},
		clearNested() {},
		computeLoadout: () => ({ declared: [], hidden: new Set() }),
		requestTools: () => ({ has: () => false, executionMode: () => undefined }),
		runSequential: refuse,
		runParallel: refuse,
	};
}

/** Consume to agent_end for the snapshot. An optional host sees each commit even on early exit. */
export async function* runLoop(options: LoopOptions): AsyncGenerator<AgentEvent> {
	const { model, transport, input, maxTurns = 16 } = options;
	if (!Number.isSafeInteger(maxTurns) || maxTurns < 1) throw new TauError("invalid_options", "Invalid turn limit");
	const messages = (options.history ?? []).map((message) =>
		isDeepFrozen(message) ? message : freeze(copyJson(message)),
	);
	let snapshot: readonly AgentMessage[] | undefined;
	const { last, pending } = inspectHistory(messages);
	if (pending.length) throw new TauError("invalid_state", "Missing tool result");
	if (input === undefined && (!last || last.role === "assistant"))
		throw new TauError("invalid_state", "Nothing to resume");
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
	const session: LoopSessionPort = {
		get messages() {
			return current();
		},
		async record(message, onRecorded) {
			const entry = freeze(copyJson(message));
			if (options.append) await options.append(entry);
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
	const driver = createTurnLoop(
		{
			input: new LoopInput({ extensions: undefined, extensionContext: () => ctx }, queues),
			session,
			commit,
			tools: (options.tools ?? withoutTools)(commit),
			run: { enterLoop() {}, exitLoop() {}, abort: () => abort.abort() },
			model: {
				model,
				transport,
				thinkingLevel: undefined,
				labels: () => ({
					api: transport.api ?? "unknown",
					provider: transport.provider ?? "unknown",
				}),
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
	let finished = false;
	try {
		const outcome =
			input === undefined ? yield* driver.resume(abort.signal) : yield* driver.prompt(input, abort.signal);
		finished = true;
		yield { type: "agent_settled", aborted: abort.signal.aborted || outcome === "aborted" };
	} finally {
		if (!finished) abort.abort();
		abort.unfollow();
	}
}
