// The tool execution of an agent that runs no tools (P97). Nothing is declared to the model; a call it
// makes anyway gets a paired error result through the agent's committer, so the transcript stays
// valid and the loop decides what follows. Imports no scheduler: a composition with it bundles none
// of tool-batch.ts or tool-scheduling.ts (agent-binding.test.ts checks the metafile).
// P114, P124: the refusal itself is refuseCalls, shared with the lightweight loop (loop.ts) and with
// the standard loop's batches the output cap cut off (turn-loop.ts).
import type { AgentEvent } from "./agent-core.ts";
import type { ToolExecution, ToolExecutionHost } from "./agent-parts.ts";
import type { ExtensionContext } from "./extensions.ts";
import type { ToolCall } from "./messages.ts";
import type { ToolBatch } from "./tool-outcome.ts";
import { errorResult } from "./tools.ts";

/** The error text every call gets from an agent composed with noToolExecution. */
export const NO_TOOLS_TEXT = "This agent runs no tools";

const refusal = (name: string): string => `${NO_TOOLS_TEXT}: ${name}`;

/** Run none of `toolCalls`: each gets tool_start and a paired error result saying `text` of its name. */
export async function* refuseCalls(
	host: { commitToolResult: ToolExecutionHost["commit"] },
	toolCalls: ToolCall[],
	text: (name: string) => string,
	ctx: ExtensionContext,
	batch: ToolBatch,
): AsyncGenerator<AgentEvent> {
	for (const toolCall of toolCalls) {
		yield { type: "tool_start", toolCall };
		yield await host.commitToolResult(toolCall, errorResult(text(toolCall.name)), ctx, batch);
	}
}

/** The batch of a loop without tools. */
export const refuseToolCalls =
	(commitToolResult: ToolExecutionHost["commit"]) =>
	(toolCalls: ToolCall[], _tools: unknown, ctx: ExtensionContext, _signal: unknown, batch: ToolBatch) =>
		refuseCalls({ commitToolResult }, toolCalls, refusal, ctx, batch);

export const noToolExecution = (host: ToolExecutionHost): ToolExecution & { readonly runsTools: false } => {
	const refuse = refuseToolCalls(host.commit);
	return {
		runsTools: false,
		runSequential: refuse,
		runParallel: refuse,
		runNested: async (toolCall) => errorResult(refusal(toolCall.name)),
	};
};
