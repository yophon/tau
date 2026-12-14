// @yophon/tau-kernel/compose (P100): static composition. A host builds an agent from the parts it names —
// a loop driver, a session log and a tool execution — with `new AgentCore(options, parts)`; each
// factory runs once, at construction (P97, agent-parts.ts). Only loop is required (P110). This entry has no value path to the
// standard loop (turn-loop.ts), the tool batch scheduler (tool-batch.ts) or the default entry
// (agent.ts): those come from @yophon/tau-kernel/standard when named, so a composition without them
// bundles none of their bytes (p100-kernel-surface.test.ts checks the graph and the metafile).
//
// A loop driver is trusted host code: the ports are narrow (tool declarations and an opaque request
// view, the hook calls a loop makes, custom entries) but nothing here sandboxes it.
// P108: its factory may declare what the loop takes and dispatches (LoopCapabilities).
export {
	AgentCore,
	type AgentEvent,
	type AgentOperation,
	type AgentOptions,
	type AgentRun,
	type SetModelOptions,
} from "./agent-core.ts";
export type {
	AgentLog,
	AgentParts,
	SessionFactory,
	ToolExecution,
	ToolExecutionFactory,
	ToolExecutionHost,
} from "./agent-parts.ts";
export type {
	LoopCapabilities,
	LoopCommitPort,
	LoopDriver,
	LoopFactory,
	LoopHookPort,
	LoopHooks,
	LoopInputPort,
	LoopModelPort,
	LoopPorts,
	LoopRunPort,
	LoopSessionPort,
	LoopToolPort,
	RequestTools,
	TurnLoopSettings,
} from "./loop-contract.ts";
export { createNestedCalls } from "./nested-calls.ts";
export { NO_TOOLS_TEXT, noToolExecution } from "./no-tools.ts";
export { createSessionLog, SessionCoordinator, type SessionCoordinatorOptions } from "./session-coordinator.ts";
export type { ToolBatch, ToolOutcome } from "./tool-outcome.ts";
export { pullResponse, type StreamedResponse, type TurnStreamHost } from "./turn-stream.ts";
