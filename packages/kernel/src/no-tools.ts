// The tool execution of an agent that runs no tools (P97). Nothing is declared to the model; a call it
// makes anyway gets a paired error result through the agent's committer, so the transcript stays
// valid and the loop decides what follows. Imports no scheduler: a composition with it bundles none
// of tool-batch.ts or tool-scheduling.ts (p97-agent-binding.test.ts checks the metafile).
// P114: the refusal itself is refuseToolCalls, shared with the lightweight loop (loop.ts).
import type { AgentEvent } from "./agent-core.ts";
import type { ToolExecution, ToolExecutionHost } from "./agent-parts.ts";
import type { ExtensionContext } from "./extensions.ts";
import type { ToolCall } from "./messages.ts";
import type { ToolBatch } from "./tool-outcome.ts";
import { errorResult, type ToolResult } from "./tools.ts";

/** The error text every call gets from an agent composed with noToolExecution. */
export const NO_TOOLS_TEXT = "This agent runs no tools";

const refusal = (toolCall: ToolCall): ToolResult => errorResult(`${NO_TOOLS_TEXT}: ${toolCall.name}`);

/** A batch that runs nothing: every call gets tool_start and a paired error result through `host.commit`. */
export const refuseToolCalls = (host: Pick<ToolExecutionHost, "commit">) =>
	async function* (
		toolCalls: ToolCall[],
		_tools: unknown,
		ctx: ExtensionContext,
		_signal: unknown,
		batch: ToolBatch,
	): AsyncGenerator<AgentEvent> {
		for (const toolCall of toolCalls) {
			yield { type: "tool_start", toolCall };
			yield await host.commit(toolCall, refusal(toolCall), ctx, batch);
		}
	};

export const noToolExecution = (host: ToolExecutionHost): ToolExecution & { readonly runsTools: false } => {
	const refuse = refuseToolCalls(host);
	return {
		runsTools: false,
		runSequential: refuse,
		runParallel: refuse,
		runNested: async (toolCall) => refusal(toolCall),
	};
};
