// One agent's commits (P94: split out of turn-loop.ts so every loop driver and the tool batch runner
// share them): a message through message_start/message_end and into the log, a streamed reply through
// message_end, and a tool result with its nested calls and usage. The tool batch runner and the loop
// driver both get this object when the agent is built; neither reaches the other through it.
// P114: a tool result's terminate hint is stripped before the log sees the message, so the committer
// tells the log, with the write, whether the batch still unanimously asks to end the run (`ending`).
// A reply is frozen once its message_end handlers are done: the loop publishes that object and runs
// its tool calls from it, so nothing an event's consumer does can make the run differ from the log.
// A tool result is committed as the kernel's own copy of what its message_end handlers left, frozen
// the same way: the tool keeps the object it returned, and neither it nor a tool_result event's
// consumer can edit what was committed.
import type { AgentEvent } from "./agent-core.ts";
import { toError } from "./errors.ts";
import type { ExtensionContext, ExtensionRegistry } from "./extensions.ts";
import { copyJson, deepFreeze } from "./message-copy.ts";
import {
	type AgentMessage,
	type AssistantMessage,
	combineUsage,
	type ToolCall,
	type ToolResultMessage,
} from "./messages.ts";
import type { NestedCallRecords } from "./nested-calls.ts";
import { normalizeToolOutcome, type ToolBatch, type ToolOutcome } from "./tool-outcome.ts";
import { errorResult, type ToolResult } from "./tools.ts";

/** The log writer a committer records through (the agent's SessionCoordinator.record fits). */
export interface LoopCommitLog {
	/**
	 * Log a message after every queued write; returns its entry id. P114: `ending` comes with a tool
	 * result only — true when it and every result its batch committed before it asked to end the run
	 * (terminate). The last result of a batch with `ending` set is where the standard loop stops
	 * requesting, known here before the write so a log can store it with the message.
	 */
	record(message: AgentMessage, onRecorded?: () => void, ending?: boolean): Promise<string>;
}

/** What committing reads: the hooks, the log writer and the nested-call records. */
export interface LoopCommitHost {
	readonly extensions: ExtensionRegistry | undefined;
	readonly log: LoopCommitLog;
	readonly nested: Pick<NestedCallRecords, "take">;
}

export class LoopCommitter {
	private readonly host: LoopCommitHost;

	constructor(host: LoopCommitHost) {
		this.host = host;
	}

	/** Fire message_start/message_end for a non-streamed message, then log it. */
	async commitMessage(message: AgentMessage, ctx: ExtensionContext): Promise<AgentMessage> {
		return (await this.commitMessageWithId(message, ctx)).message;
	}

	/** commitMessage, also returning the session entry id. */
	async commitMessageWithId(
		message: AgentMessage,
		ctx: ExtensionContext,
		onRecorded?: () => void,
	): Promise<{ message: AgentMessage; entryId: string }> {
		const final = await this.ended(message, ctx);
		const entryId = await this.host.log.record(final, onRecorded);
		return { message: final, entryId };
	}

	/** message_start and message_end for a message that was not streamed: what the handlers left of it. */
	private async ended(message: AgentMessage, ctx: ExtensionContext): Promise<AgentMessage> {
		const extensions = this.host.extensions;
		if (!extensions) return message;
		await extensions.notifyMessageStart(message, ctx);
		return extensions.runMessageEnd(message, ctx);
	}

	/**
	 * A streamed reply (message_start fired when it began): message_end handlers, then the log. P114:
	 * the reply the handlers left is frozen in place before it is logged, and returned as it is — the
	 * one object the log copies, the assistant_message event carries and the loop takes tool calls from.
	 */
	async commitReply(
		message: AssistantMessage,
		ctx: ExtensionContext,
	): Promise<{ message: AssistantMessage; entryId: string }> {
		const extensions = this.host.extensions;
		const final = deepFreeze(
			extensions ? ((await extensions.runMessageEnd(message, ctx)) as AssistantMessage) : message,
		);
		const entryId = await this.host.log.record(final);
		return { message: final, entryId };
	}

	/** Commit one tool result to messages/session and produce the AgentEvent pair tail (ToolBatchHost.commit). */
	async commitToolResult(
		toolCall: ToolCall,
		outcome: ToolOutcome,
		ctx: ExtensionContext,
		batch: ToolBatch,
	): Promise<AgentEvent> {
		const { durationMs, usage: ownUsage, terminate, input, ...returned } = normalizeToolOutcome(toolCall.name, outcome);
		let result: ToolResult = returned;
		// The calls this tool made through ctx.executeTool() and their usage (pi).
		const nested = this.host.nested.take(toolCall.id);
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
		// Early termination needs every result of the batch to ask for it (turn-loop.ts reads batch.terminate).
		const ending = terminate === true && batch.terminate.every(Boolean);
		// P114: the message_end handlers get the tool's own blocks (a tool result's images are shrunk
		// there, and @yophon/tau-tools' createToolResultImages knows the ones its tool_result handler
		// already did by identity). What they left is committed as a copy, as JSON (what a log keeps),
		// frozen like a reply: it shares nothing with the object the tool returned, so a tool that keeps
		// and edits its result changes no history, and finishTurn, turn_end and the tool_result event
		// read an object none of them can edit.
		const ended = await this.ended(toolResultMessage, ctx);
		let logged: ToolResultMessage;
		try {
			logged = deepFreeze(copyJson(ended)) as ToolResultMessage;
		} catch (cause) {
			// P124: a cycle or a bigint in the details fails this call, not the run and the calls beside it.
			result = errorResult(
				`Tool ${toolCall.name} already ran, but its result is not JSON (${toError(cause).message}), so it is withheld.`,
			);
			const { details: _details, usage: _usage, ...rest } = toolResultMessage;
			logged = deepFreeze({ ...rest, content: result.content, isError: true });
		}
		const entryId = await this.host.log.record(logged, undefined, ending);
		batch.messages.push(logged);
		batch.entryIds.push(entryId);
		batch.terminate.push(terminate === true);
		// P77a: the event carries the result as logged, as assistant_message does — its content and
		// details are the committed message's, so they are frozen too.
		const shown = loggedToolResult(result, logged);
		return {
			type: "tool_result",
			toolCall,
			result: terminate ? { ...shown, terminate } : shown,
			...(input ? { input } : {}),
			...(durationMs !== undefined ? { durationMs } : {}),
		};
	}
}

/** A tool result as its logged message has it (P77a): content, isError and details from the message. */
function loggedToolResult(result: ToolResult, logged: ToolResultMessage): ToolResult & { isError: boolean } {
	const { details: _details, ...rest } = result;
	return {
		...rest,
		content: logged.content,
		isError: logged.isError,
		...(logged.details !== undefined ? { details: logged.details } : {}),
	};
}
