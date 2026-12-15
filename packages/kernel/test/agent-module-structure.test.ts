// P88：Agent 内部拆分。公开成员不变；生命周期、回合循环、会话协调、调度原语各在自己的模块，
// 模块之间不靠类型断言读 Agent 的私有状态。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Agent } from "../src/index.ts";

const SRC = join(import.meta.dirname, "..", "src");
const read = (file: string): string => readFileSync(join(SRC, file), "utf8");

const PUBLIC_MEMBERS = [
	"getActiveTools",
	"getAllTools",
	"getCallableTools",
	"setActiveTools",
	"setDefaultTools",
	"getDeclaredTools",
	"messages",
	"appendMessage",
	"sessionManager",
	"flush",
	"entryIdOf",
	"extensionContext",
	"setHostContext",
	"model",
	"provider",
	"modelInfo",
	"transport",
	"setModel",
	"thinkingLevel",
	"setThinkingLevel",
	"getSessionUsage",
	"setSessionName",
	"setLabel",
	"nextRequest",
	"appendUsage",
	"appendCompaction",
	"appendContextEdit",
	"steer",
	"followUp",
	"hasQueuedMessages",
	"clearQueue",
	"isIdle",
	"signal",
	"abort",
	"clearSteeringQueue",
	"clearFollowUpQueue",
	"startPrompt",
	"startResume",
	"prompt",
	"resume",
	"moveLeaf",
];

test("P88: Agent keeps every public member", () => {
	// P94: the default Agent inherits the shared API from its driver-independent core.
	assert.deepEqual(
		PUBLIC_MEMBERS.filter((name) => !(name in Agent.prototype)),
		[],
	);
});

test("P88: each concern lives in its own module and agent.ts only assembles them", () => {
	const agent = read("agent-core.ts");
	assert.ok(read("agent.ts").split("\n").length < 1000);
	// Back under the structure gate's default limit (it was 2053 lines with a 2450 ceiling).
	assert.ok(agent.split("\n").length < 1000, "agent-core.ts stays an assembly, not a loop");
	for (const [file, marker] of [
		["run-lifecycle.ts", "export class RunLifecycle"],
		["turn-loop.ts", "export class TurnLoop"],
		["session-coordinator.ts", "export class SessionCoordinator"],
		["tool-scheduling.ts", "export class ProgressRelay"],
	] as const) {
		assert.match(read(file), new RegExp(marker), file);
		assert.ok(read(file).split("\n").length < 1000, `${file} stays under the default size limit`);
	}
	assert.doesNotMatch(agent, /runTurns|reloadProjection|notifyAgentSettled|class ToolSlots/);
	// ToolBatchRunner and ExtensionRegistry stay their own boundaries.
	assert.match(read("tool-batch.ts"), /export class ToolBatchRunner/);
	assert.doesNotMatch(read("turn-loop.ts"), /class ToolBatchRunner|class ExtensionRegistry/);
});

test("P88: the split modules reach no Agent internals through casts", () => {
	for (const file of [
		"run-lifecycle.ts",
		"turn-loop.ts",
		"session-coordinator.ts",
		"tool-scheduling.ts",
		"agent.ts",
		"agent-core.ts",
		"loop-input.ts",
		"loop-contract.ts",
		"loop-commit.ts",
	]) {
		const source = read(file);
		assert.doesNotMatch(source, /as any\b|as unknown as/, file);
	}
});
