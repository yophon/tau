// What a tool call settles into and what a batch commits (P97: moved out of tool-batch.ts, so the
// committer (loop-commit.ts) and a composition without tools never reach the batch scheduler).
import type { ToolResultMessage } from "./messages.ts";
import { errorResult, type ToolResult } from "./tools.ts";

/** A tool result plus how long tool.execute took (absent when it never ran). */
export type ToolOutcome = ToolResult & { durationMs?: number };

/** What a tool batch committed: result messages, their entry ids, and each result's terminate hint. */
export interface ToolBatch {
	messages: ToolResultMessage[];
	entryIds: string[];
	terminate: boolean[];
}

/**
 * Validate what a tool (or a tool_result handler) returned. A result without a
 * `content` array — e.g. an extension still returning the pre-P23 `{ output }`
 * — becomes an error result the model can see, instead of an empty success.
 */
export function normalizeToolOutcome(toolName: string, outcome: ToolOutcome): ToolOutcome {
	if (Array.isArray(outcome?.content)) return outcome;
	const legacy = typeof (outcome as { output?: unknown } | undefined)?.output === "string";
	return {
		...errorResult(
			legacy
				? `Tool ${toolName} returned { output } — tools return { content: [{ type: "text", text }] } since P23`
				: `Tool ${toolName} returned an invalid result (expected { content })`,
		),
		...(outcome?.durationMs !== undefined ? { durationMs: outcome.durationMs } : {}),
	};
}
