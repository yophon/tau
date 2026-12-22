// The default entry (P94): the Agent body (agent-core.ts) with the standard parts (P97): the standard
// loop (turn-loop.ts), the session log (session-coordinator.ts) and the tool batch (batch-tools.ts).
// The root barrel's only Agent; a composition with other parts builds on AgentCore through
// @yophon/tau-kernel/compose (compose.ts) and never imports this file.
import { AgentCore, type AgentOptions } from "./agent-core.ts";
import type { AgentParts } from "./agent-parts.ts";
import { batchToolExecution } from "./batch-tools.ts";
import { createSessionLog } from "./session-coordinator.ts";
import { createTurnLoop } from "./turn-loop.ts";

export type { AgentEvent, AgentOperation, AgentOptions, AgentRun, SetModelOptions } from "./agent-core.ts";

/** The parts every Agent is built from (P97). A plain literal: bundles without Agent drop it. */
const STANDARD_PARTS: AgentParts = { loop: createTurnLoop, session: createSessionLog, tools: batchToolExecution };

/**
 * Minimal agent loop: send conversation, stream the reply, execute requested
 * tools, repeat until the model stops asking for tools and no follow-up is
 * queued. Conversation state lives in the session log (P22): every write is an
 * append, `messages` is the log's projection, and each LLM request is built
 * from it. P94: the body is AgentCore's; P97: this entry gives it the standard parts.
 *
 * Event ordering per turn (extensions are notified before the host sees the
 * corresponding AgentEvent, so extensions can rewrite content first):
 * turn_start → context → message_start → message_update* → message_end →
 * tool batch → turn_end → drain steering.
 *
 * Tool batch ordering depends on the execution mode (P18). Sequential (explicit
 * config, or any tool in the batch marked executionMode:"sequential"): per tool
 * [tool_call → tool_execution_start → tool_execution_update* →
 * tool_execution_end → tool_result], one tool at a time. Parallel (default,
 * pi's): [tool_call → tool_execution_start] serially in source order for the
 * whole batch, then execution_update/end in completion order interleaved, then
 * tool_result messages committed in source order.
 */
export class Agent extends AgentCore {
	constructor(options: AgentOptions) {
		super(options, STANDARD_PARTS);
	}
}
