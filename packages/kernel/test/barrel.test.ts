// Every name a kernel module exports is re-exported by the barrel, unless listed
// as internal below (pi 0.86.0 #9642: hook and signature types must be importable).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const SRC = join(import.meta.dirname, "..", "src");

/** Module exports deliberately kept out of the public surface. */
const INTERNAL = new Set([
	// The agent's tool batch machinery (P23b split); tools and hooks are the public surface.
	"tool-batch.ts:ToolBatchHost",
	"tool-batch.ts:ToolBatch",
	"tool-batch.ts:ToolOutcome",
	"tool-batch.ts:ToolBatchRunner",
	// P97: what a tool call settles into and what a batch commits (the committer's, the batch's).
	"tool-outcome.ts:ToolOutcome",
	"tool-outcome.ts:ToolBatch",
	"tool-outcome.ts:normalizeToolOutcome",
	// Scheduling primitives of a batch (P88 split, P85a relay); hosts pass AgentOptions.toolScheduling.
	"tool-scheduling.ts:validateScheduling",
	"tool-scheduling.ts:pushBounded",
	"tool-scheduling.ts:ToolUpdate",
	"tool-scheduling.ts:ProgressRelay",
	"tool-scheduling.ts:ToolSlots",
	"tool-scheduling.ts:CallTimeout",
	// The agent's parts (P88 split); hosts use Agent and AgentRun.
	// P95: one extension's record (scope, staged contributions); hosts use the registry and api.
	// P124: the event half of ExtensionRegistry, its base class.
	"extension-dispatch.ts:ExtensionDispatch",
	"extension-scope.ts:ExtensionScope",
	"extension-scope.ts:Contribution",
	"extension-scope.ts:ScopeState",
	"extension-scope.ts:ScopeOptions",
	"extension-scope.ts:createEventBus",
	"extension-scope.ts:staleRegistryError",
	"extension-scope.ts:staleBindingError",
	"extension-scope.ts:ownedBy",
	"extension-scope.ts:ownedContext",
	"message-delivery.ts:MessageDelivery",
	"message-delivery.ts:MessageDeliveryHost",
	// P101: one registry's service table; extensions use api.provide / api.service.
	"services.ts:ServiceTable",
	"agent-binding.ts:AgentBindings",
	"message-copy.ts:isDeepFrozen",
	"message-copy.ts:deepFreeze",
	"message-copy.ts:copyJson",
	"message-copy.ts:copyMessages",
	"message-copy.ts:requestMessages",
	"extension-tasks.ts:ExtensionTasks",
	"run-lifecycle.ts:startRun",
	"run-lifecycle.ts:RunLifecycleHost",
	"run-lifecycle.ts:RunLifecycle",
	"session-coordinator.ts:SessionCoordinatorOptions",
	"session-coordinator.ts:SessionCoordinator",
	// P94 split; P100: the composition surface is public through @yophon/tau-kernel/compose and
	// /standard (compose.ts, standard.ts; kernel-surface.test.ts), not the root barrel.
	"agent-core.ts:AgentCore",
	"agent-parts.ts:AgentLog",
	"agent-parts.ts:SessionFactory",
	"agent-parts.ts:ToolExecutionHost",
	"agent-parts.ts:ToolExecution",
	"agent-parts.ts:ToolExecutionFactory",
	"agent-parts.ts:AgentParts",
	"batch-tools.ts:batchToolExecution",
	"no-tools.ts:NO_TOOLS_TEXT",
	"no-tools.ts:noToolExecution",
	// P114: the refusal noToolExecution and the lightweight loop share, and that loop's internal seams.
	"no-tools.ts:refuseToolCalls",
	"no-tools.ts:refuseCalls",
	"loop-commit.ts:LoopCommitLog",
	"loop-contract.ts:LoopToolSource",
	"session-coordinator.ts:createSessionLog",
	"loop-contract.ts:RequestTools",
	"loop-contract.ts:LoopHooks",
	"loop-ports.ts:LoopPortParts",
	"loop-ports.ts:buildLoopPorts",
	"loop-commit.ts:LoopCommitHost",
	"loop-commit.ts:LoopCommitter",
	"loop-contract.ts:LoopDriver",
	"loop-contract.ts:TurnLoopSettings",
	"loop-contract.ts:LoopInputPort",
	"loop-contract.ts:LoopRunPort",
	"loop-contract.ts:LoopSessionPort",
	"loop-contract.ts:LoopCommitPort",
	"loop-contract.ts:LoopModelPort",
	"loop-contract.ts:LoopToolPort",
	"loop-contract.ts:LoopHookPort",
	"loop-contract.ts:LoopPorts",
	"loop-contract.ts:LoopFactory",
	// P108: what a loop takes and dispatches, and whether an agent declares tools; ./compose has the type.
	"loop-contract.ts:LoopCapabilities",
	"loop-ports.ts:loopRunsTools",
	"loop-input.ts:LoopInputHost",
	"loop-input.ts:LoopInput",
	"loop-input.ts:handledInput",
	"nested-calls.ts:NestedCallRecords",
	"nested-calls.ts:createNestedCalls",
	"turn-loop.ts:createTurnLoop",
	"turn-loop.ts:TurnLoop",
	// What the modules split out of agent.ts read from it (P51); not part of Agent's surface.
	"agent-internals.ts:AgentInternals",
	// The agent's tool set (P50 split); the agent's tool methods are the public surface.
	"tool-state.ts:ToolStateHost",
	"tool-state.ts:ToolState",
	"tool-state.ts:withoutHiddenDeclarations",
	// The agent's steering and follow-up queues (P53c split); hosts use steer/followUp.
	"pending-queue.ts:PendingMessageQueue",
	// P113: what the agent does over a session log with only part of AgentLog; hosts implement AgentLog.
	"agent-log.ts:unsupportedByLog",
	"agent-log.ts:logWith",
	"agent-log.ts:recordConfirmed",
	"agent-log.ts:noteChange",
	"agent-log.ts:labelEntry",
	"agent-log.ts:usageEntry",
	"agent-log.ts:missingToolResults",
	"agent-log.ts:recoverFromMessages",
	// The agent drives nested calls; tools reach them through ctx.executeTool (P24c).
	"nested-calls.ts:NestedToolCallHost",
	"nested-calls.ts:NestedToolCallRunner",
	// Each event's handlers, kept by the registry (P62: with the events in extension-events.ts).
	"kernel-events.ts:HandlerLists",
	"kernel-events.ts:KERNEL_EVENTS",
	"kernel-events.ts:sameMessages",
	"kernel-events.ts:checkedVerdict",
	// The kernel's abort check (P62); hosts pass signals. P122: a run whose consumer left.
	"abort.ts:throwIfAborted",
	"abort.ts:consumerLeft",
	"abort.ts:abandonRun",
	// P122: what an agent's extensionContext() is built from; hosts call the method.
	"agent-context.ts:ExtensionContextParts",
	"agent-context.ts:buildExtensionContext",
	"agent-context.ts:assertHostContext",
	"extension-tasks.ts:assertCloseDeadlines",
	// P122: which messages a request leaves out; the kernel applies it to every channel.
	"messages.ts:isSent",
	// P122: how scriptedTransport's reply functions fail a test (testing.ts is an entry of its own).
	"script-faults.ts:markScriptFault",
	"script-faults.ts:isScriptFault",
	// Pieces of the agent loop (P62 split); hosts call agent.prompt. P100: a driver's, through ./compose.
	"turn-stream.ts:TurnStreamHost",
	"turn-stream.ts:StreamedResponse",
	"turn-stream.ts:pullResponse",
]);

function exportedNames(source: string): string[] {
	const names = new Set<string>();
	const declaration =
		/^export\s+(?:declare\s+)?(?:async\s+)?(?:function\*?|class|interface|type|const|let|enum)\s+([A-Za-z_$][\w$]*)/gm;
	for (const match of source.matchAll(declaration)) names.add(match[1]);
	// `export { a, type B } from "./x.ts"` / `export type { C } from …` re-exports inside a module.
	for (const match of source.matchAll(/^export\s+(?:type\s+)?\{([^}]*)\}/gm)) {
		for (const part of match[1].split(",")) {
			const name = part
				.trim()
				.replace(/^type\s+/, "")
				.split(/\s+as\s+/)
				.pop();
			if (name) names.add(name);
		}
	}
	return [...names];
}

test("the kernel barrel re-exports every public module export", () => {
	const barrel = readFileSync(join(SRC, "index.ts"), "utf8");
	const barrelNames = new Set(exportedNames(barrel));
	const missing: string[] = [];
	for (const file of readdirSync(SRC)) {
		// P100: the package's entries re-export; compose.ts and standard.ts are checked by kernel-surface.test.ts.
		// P114: loop.ts and loop-tools.ts are entries of their own (loop-entry.test.ts).
		// P117: so is testing.ts (testing-transport.test.ts).
		const entries = ["index.ts", "compose.ts", "standard.ts", "loop.ts", "loop-tools.ts", "testing.ts"];
		if (!file.endsWith(".ts") || entries.includes(file)) continue;
		for (const name of exportedNames(readFileSync(join(SRC, file), "utf8"))) {
			if (!barrelNames.has(name) && !INTERNAL.has(`${file}:${name}`)) missing.push(`${file}:${name}`);
		}
	}
	assert.deepEqual(
		missing,
		[],
		`not re-exported by index.ts (export them or list them as INTERNAL): ${missing.join(", ")}`,
	);
});
