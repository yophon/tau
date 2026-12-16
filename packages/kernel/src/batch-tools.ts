// The standard tool execution (P97): tool-batch.ts's preflight, scheduling and source-order commits
// behind the ToolExecutionFactory contract (agent-parts.ts). The default Agent uses it; a composition
// names it through @yophon/tau-kernel/standard.
import type { ToolExecution, ToolExecutionHost } from "./agent-parts.ts";
import { createNestedCalls } from "./nested-calls.ts";
import { PreflightLock, ToolBatchRunner } from "./tool-batch.ts";

export const batchToolExecution = (host: ToolExecutionHost): ToolExecution & { readonly runsTools: true } => {
	const runner = new ToolBatchRunner({
		platform: host.platform,
		scheduling: host.scheduling,
		extensions: host.extensions,
		preflightLock: host.preflightLock ?? new PreflightLock(),
		toolContext: (ctx, toolCallId, signal, tool) => host.toolContext(ctx, toolCallId, signal, tool),
		commit: (toolCall, outcome, ctx, batch) => host.commit(toolCall, outcome, ctx, batch),
	});
	return {
		runsTools: true,
		createNestedCalls,
		runSequential: (calls, tools, ctx, signal, batch) => runner.runSequential(calls, tools, ctx, signal, batch),
		runParallel: (calls, tools, ctx, signal, batch) => runner.runParallel(calls, tools, ctx, signal, batch),
		runNested: (call, tools, ctx, parentToolCallId, signal, onUpdate) =>
			runner.runNested(call, tools, ctx, parentToolCallId, signal, onUpdate),
	};
};
