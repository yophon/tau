// Branch summarization's message selection (P67: moved here from the kernel's branch.test.ts;
// the assertions are unchanged).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type AgentMessage,
	type AssistantMessage,
	emptyUsage,
	messageText,
	OPENAI_COMPLETIONS_API,
	type SessionEntry,
} from "@yophon/tau-kernel";
import { computeFileLists, prepareBranchEntries } from "../src/index.ts";

const TS = "2026-01-01T00:00:00.000Z";

function userMessage(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: 1 };
}

function assistantMessage(content: AssistantMessage["content"]): AgentMessage {
	return {
		role: "assistant",
		content,
		api: OPENAI_COMPLETIONS_API,
		provider: "test",
		model: "test",
		usage: emptyUsage(),
		stopReason: "stop",
		timestamp: 2,
	};
}

function messageEntry(id: string, parentId: string | null, message: AgentMessage): SessionEntry {
	return { type: "message", id, parentId, timestamp: TS, message };
}

test("prepareBranchEntries: selects messages, skips tool results, extracts file operations", () => {
	const entries: SessionEntry[] = [
		messageEntry("e1", null, userMessage("explore")),
		messageEntry(
			"e2",
			"e1",
			assistantMessage([{ type: "toolCall", id: "c1", name: "read", arguments: { path: "/a" } }]),
		),
		messageEntry("e3", "e2", {
			role: "toolResult",
			toolCallId: "c1",
			toolName: "read",
			content: [{ type: "text", text: "contents" }],
			isError: false,
			timestamp: 3,
		}),
		messageEntry(
			"e4",
			"e3",
			assistantMessage([{ type: "toolCall", id: "c2", name: "edit", arguments: { path: "/b" } }]),
		),
	];
	const preparation = prepareBranchEntries(entries);
	assert.deepEqual(
		preparation.messages.map((message) => message.role),
		["user", "assistant", "assistant"],
	);
	assert.ok(preparation.totalTokens > 0);
	assert.deepEqual(computeFileLists(preparation.fileOps), { readFiles: ["/a"], modifiedFiles: ["/b"] });
});

test("prepareBranchEntries: budget keeps the newest messages", () => {
	const entries: SessionEntry[] = [
		messageEntry("e1", null, userMessage("x".repeat(400))),
		messageEntry("e2", "e1", userMessage("y".repeat(400))),
	];
	const preparation = prepareBranchEntries(entries, 110);
	assert.equal(preparation.messages.length, 1);
	assert.equal(messageText(preparation.messages[0]), "y".repeat(400));
});

test("prepareBranchEntries: over-budget nested summaries still land under 90% of budget", () => {
	const summaryEntry: SessionEntry = {
		type: "branch_summary",
		id: "b1",
		parentId: null,
		timestamp: TS,
		fromId: "old",
		summary: "s".repeat(360), // 90 tokens
	};
	// 30 tokens used: the 90-token summary overshoots but 30 < 90% of 100.
	const kept = prepareBranchEntries([summaryEntry, messageEntry("e1", "b1", userMessage("x".repeat(120)))], 100);
	assert.deepEqual(
		kept.messages.map((message) => message.role),
		["branchSummary", "user"],
	);
	// 95 tokens used: over the 90% line, the summary is dropped.
	const dropped = prepareBranchEntries([summaryEntry, messageEntry("e1", "b1", userMessage("x".repeat(380)))], 100);
	assert.deepEqual(
		dropped.messages.map((message) => message.role),
		["user"],
	);
});

test("prepareBranchEntries: inherits file lists from generated nested summaries, not hook-provided ones", () => {
	const entries: SessionEntry[] = [
		{
			type: "branch_summary",
			id: "b1",
			parentId: null,
			timestamp: TS,
			fromId: "old",
			summary: "generated",
			details: { readFiles: ["/r"], modifiedFiles: ["/m"] },
		},
		{
			type: "branch_summary",
			id: "b2",
			parentId: "b1",
			timestamp: TS,
			fromId: "old2",
			summary: "from hook",
			details: { readFiles: ["/hook-only"], modifiedFiles: [] },
			fromHook: true,
		},
	];
	const { fileOps } = prepareBranchEntries(entries);
	assert.ok(fileOps.read.has("/r"));
	assert.ok(fileOps.edited.has("/m"));
	assert.ok(!fileOps.read.has("/hook-only"));
});
