// One agent's commits (P94: split out of turn-loop.ts so every loop driver and the tool batch runner
// share them): a message through message_start/message_end and into the log, a streamed reply through
// message_end, and a tool result with its nested calls and usage. The tool batch runner and the loop
// driver both get this object when the agent is built; neither reaches the other through it.
import type { AgentEvent } from "./agent-core.ts";
import type { ExtensionContext, ExtensionRegistry } from "./extensions.ts";
import {
	type AgentMessage,
	type AssistantMessage,
	combineUsage,
	type ToolCall,
	type ToolResultMessage,
} from "./messages.ts";
import type { NestedCallRecords } from "./nested-calls.ts";
import type { SessionCoordinator } from "./session-coordinator.ts";
import { normalizeToolOutcome, type ToolBatch, type ToolOutcome } from "./tool-outcome.ts";
import type { ToolResult } from "./tools.ts";

/** What committing reads: the hooks, the log writer and the nested-call records. */
export interface LoopCommitHost {
	readonly extensions: ExtensionRegistry | undefined;
	readonly log: Pick<SessionCoordinator, "record">;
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
		let final = message;
		const extensions = this.host.extensions;
		if (extensions) {
			await extensions.notifyMessageStart(final, ctx);
			final = await extensions.runMessageEnd(final, ctx);
		}
		const entryId = await this.host.log.record(final, onRecorded);
		return { message: final, entryId };
	}

	/** A streamed reply (message_start fired when it began): message_end handlers, then the log. */
	async commitReply(
		message: AssistantMessage,
		ctx: ExtensionContext,
	): Promise<{ message: AssistantMessage; entryId: string }> {
		const extensions = this.host.extensions;
		const final = extensions ? ((await extensions.runMessageEnd(message, ctx)) as AssistantMessage) : message;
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
		const { durationMs, usage: ownUsage, terminate, ...result } = normalizeToolOutcome(toolCall.name, outcome);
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
