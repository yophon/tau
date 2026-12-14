// P94 second loop driver: one streamed question and answer per run, on the same Agent body as the
// standard loop (packages/kernel/src/agent-core.ts). It only proves the LoopDriver contract — the run
// slot, log, input queues, commits and cancellation are the agent's; this file writes none of them.
// It never imports the standard loop (turn-loop.ts) or the default entry (agent.ts), so a bundle of
// MiniAgent carries no standard loop bytes (packages/kernel/test/p94-loop-contract.test.ts checks it).
//
// Refuses, with TauError("unsupported"), what only the standard loop does: tool calls (answered with
// paired error results so the transcript stays valid, then the run fails), a second turn (input queued
// while it ran stays queued), image input and continueAfterLength. It never falls back to the
// standard loop.
import { AgentCore, type AgentEvent, type AgentOptions } from "../../packages/kernel/src/agent-core.ts";
import { TauError } from "../../packages/kernel/src/errors.ts";
import type { ActivityOutcome, ExtensionContext } from "../../packages/kernel/src/extensions.ts";
import type { LoopDriver, LoopFactory, LoopPorts, TurnLoopSettings } from "../../packages/kernel/src/loop-contract.ts";
import {
	type AgentMessage,
	type AssistantMessage,
	emptyUsage,
	type SystemMessage,
	toolCallsOf,
	type UserContent,
} from "../../packages/kernel/src/messages.ts";
import { noToolExecution } from "../../packages/kernel/src/no-tools.ts";
import type { TauAbortSignal } from "../../packages/kernel/src/platform.ts";
import { diffSystemPromptSections, getCurrentSystemMessage } from "../../packages/kernel/src/projection.ts";
import { createSessionLog } from "../../packages/kernel/src/session-coordinator.ts";
import type { ToolBatch } from "../../packages/kernel/src/tool-outcome.ts";
import { errorResult } from "../../packages/kernel/src/tools.ts";
import { pullResponse } from "../../packages/kernel/src/turn-stream.ts";

export const MINI_TOOL_REFUSAL = "MiniAgent does not run tools";

class MiniLoop implements LoopDriver {
	private readonly ports: LoopPorts;
	private readonly settings: TurnLoopSettings;

	constructor(ports: LoopPorts, settings: TurnLoopSettings) {
		if (settings.continueAfterLength > 0) {
			throw new TauError("unsupported", "MiniAgent answers once: continueAfterLength is not supported");
		}
		this.ports = ports;
		this.settings = settings;
	}

	async *prompt(input: UserContent, signal: TauAbortSignal): AsyncGenerator<AgentEvent, ActivityOutcome | undefined> {
		if (typeof input !== "string" && input.some((block) => block.type !== "text")) {
			throw new TauError("unsupported", "MiniAgent accepts text input only");
		}
		this.refuseQueuedInput();
		const { session, commit, hooks } = this.ports;
		await session.recoverInterruptedBatch();
		const ctx = hooks.context();
		await this.declarePrompt();
		await commit.commitMessage({ role: "user", content: input, timestamp: Date.now() }, ctx);
		return yield* this.answer(ctx, signal);
	}

	async *resume(signal: TauAbortSignal): AsyncGenerator<AgentEvent, ActivityOutcome> {
		this.refuseQueuedInput();
		const { session, hooks } = this.ports;
		await session.recoverInterruptedBatch();
		const last = [...session.messages].reverse().find((message) => message.role !== "system");
		if (!last || (last.role !== "user" && last.role !== "custom")) {
			throw new TauError("invalid_state", "MiniAgent resumes only a conversation that ends in user input");
		}
		await this.declarePrompt();
		return yield* this.answer(hooks.context(), signal);
	}

	/** Input queued before a run would need a second turn. */
	private refuseQueuedInput(): void {
		if (this.ports.input.hasQueuedMessages()) {
			throw new TauError("unsupported", "MiniAgent answers once: steering and follow-up input is not supported");
		}
	}

	/** The system prompt as a logged system message, as the standard loop declares it (no tools). */
	private async declarePrompt(): Promise<void> {
		const { session } = this.ports;
		await session.flushWrites();
		const prompt = this.settings.systemPrompt ?? "";
		const current = getCurrentSystemMessage(session.messages);
		const sections = diffSystemPromptSections(current?.sections ?? {}, prompt === "" ? {} : { prompt });
		if (!sections) return;
		const update: SystemMessage = { role: "system", content: "", sections, timestamp: Date.now() };
		await session.record(update);
	}

	private async *answer(ctx: ExtensionContext, signal: TauAbortSignal): AsyncGenerator<AgentEvent, ActivityOutcome> {
		const { run, session, commit, model, hooks, input } = this.ports;
		const extensions = hooks.extensions;
		await extensions?.notifyAgentStart(ctx);
		run.enterLoop();
		try {
			if (signal.aborted) {
				yield* this.announceEnd(ctx);
				return "aborted";
			}
			await session.flushWrites();
			if (this.settings.verifyTranscript) await session.assertTranscriptMatchesLog();
			let request: AgentMessage[] = [...session.messages];
			if (extensions) request = await extensions.runContext(request, ctx);
			const labels = model.labels();
			const partial: AssistantMessage = {
				role: "assistant",
				content: [],
				api: labels.api,
				provider: labels.provider,
				model: model.model,
				usage: emptyUsage(),
				stopReason: "pending",
				timestamp: Date.now(),
			};
			const requestStart = partial.timestamp;
			await extensions?.notifyMessageStart(partial, ctx);
			const thinkingLevel = model.thinkingLevel;
			const stream = model.transport({
				messages: request,
				signal,
				model: model.model,
				...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
			});
			const streamed = yield* pullResponse(hooks, stream, partial, ctx, requestStart);
			if (streamed.failure) {
				partial.stopReason = streamed.failure.code === "aborted" ? "aborted" : "error";
				partial.errorMessage = streamed.failure.message;
				partial.durationMs = Math.max(0, Date.now() - requestStart);
			}
			const { message } = await commit.commitReply(streamed.message ?? partial, ctx);
			yield { type: "assistant_message", message };
			if (message.stopReason === "aborted") {
				yield* this.announceEnd(ctx);
				return "aborted";
			}
			if (message.stopReason === "error") {
				yield* this.announceEnd(ctx);
				return "error";
			}
			const calls = toolCallsOf(message);
			if (calls.length > 0) {
				// Paired error results keep the transcript valid for any later run, then the run fails.
				const batch: ToolBatch = { messages: [], entryIds: [], terminate: [] };
				for (const toolCall of calls) {
					yield { type: "tool_start", toolCall };
					yield await commit.commitToolResult(toolCall, errorResult(MINI_TOOL_REFUSAL), ctx, batch);
				}
				throw new TauError("unsupported", `${MINI_TOOL_REFUSAL}: ${calls.map((call) => call.name).join(", ")}`);
			}
			await input.finishInputs();
			if (input.hasQueuedMessages()) {
				throw new TauError("unsupported", "MiniAgent answers once: input queued during the run stays queued");
			}
			yield* this.announceEnd(ctx);
			return "completed";
		} finally {
			run.exitLoop();
		}
	}

	private async *announceEnd(ctx: ExtensionContext): AsyncGenerator<AgentEvent> {
		const { session, hooks } = this.ports;
		await session.flushWrites();
		await hooks.extensions?.notifyAgentEnd(session.messages, ctx);
		yield { type: "agent_end", messages: session.messages };
	}
}

export const createMiniLoop: LoopFactory = (ports, settings) => new MiniLoop(ports, settings);

/**
 * The Agent body with the one-shot driver: same constructor, prompt and resume as Agent. P97: with the
 * standard session log and no tool execution, so its bundle has no tool batch scheduler either.
 */
export class MiniAgent extends AgentCore {
	constructor(options: AgentOptions) {
		super(options, { loop: createMiniLoop, session: createSessionLog, tools: noToolExecution });
	}
}
