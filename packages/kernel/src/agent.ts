// The default entry (P94): the Agent body (agent-core.ts) with the standard loop (turn-loop.ts). The
// only module that imports the standard loop's factory; an entry with another loop builds on
// AgentCore with its own factory and never imports this file.
import { AgentCore, type AgentOptions } from "./agent-core.ts";
import { createTurnLoop } from "./turn-loop.ts";

export type { AgentEvent, AgentOperation, AgentOptions, AgentRun, SetModelOptions } from "./agent-core.ts";

/**
 * Minimal agent loop: send conversation, stream the reply, execute requested
 * tools, repeat until the model stops asking for tools and no follow-up is
 * queued. Conversation state lives in the session log (P22): every write is an
 * append, `messages` is the log's projection, and each LLM request is built
 * from it. P94: the body is AgentCore's; this entry gives it the standard loop.
 *
 * Event ordering per turn (extensions are notified before the host sees the
 * corresponding AgentEvent, so extensions can rewrite content first):
 * turn_start → context → message_start → message_update* → message_end →
 * tool batch → drain steering → turn_end.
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
		super(options, createTurnLoop);
	}
}
