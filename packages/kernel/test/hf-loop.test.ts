// P21-HF loop fixes: HF-8 (schemaless tools), HF-9 (loop compaction failure: ext-compaction's tests since P74),
// HF-10 (resume applies before_agent_start), HF-11 (start-window sendUserMessage),
// HF-12 (notification handler isolation), HF-16 (lazy session file, --continue order).

import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { NodeFileSystem } from "../../host-node/src/fs.ts";
import { JsonlSessionRepo } from "../../sessions/src/index.ts";
import { Agent, type AgentEvent } from "../src/agent.ts";
import { TauError } from "../src/errors.ts";
import { ExtensionRegistry } from "../src/extensions.ts";
import { SessionRecorder } from "../src/session.ts";
import type { Tool } from "../src/tools.ts";
import { withCompat } from "./compat.ts";
import { fakePlatform, makeSseResponse, textTurn, toolCallTurn } from "./helpers.ts";

const config = { baseUrl: "https://fake.test/v1", model: "fake" };

async function drain(run: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of run) events.push(event);
	return events;
}

const schemaless = {
	name: "loose",
	description: "no schema",
	execute: async () => ({ content: [{ type: "text", text: "x" }] }),
} as unknown as Tool;

test("schemaless tools are rejected at registerTool and by the Agent constructor (HF-8)", async () => {
	// P23c: a failing setup no longer throws from load(); it is rolled back and reported.
	const registry = await ExtensionRegistry.load([(api) => api.registerTool(schemaless)]);
	assert.equal(registry.loadErrors.length, 1);
	const failure = registry.loadErrors[0].error;
	assert.ok(failure instanceof TauError && failure.code === "invalid_tool");
	assert.equal(registry.tools.size, 0);
	assert.throws(
		() => new Agent(withCompat({ config, platform: fakePlatform([]), tools: [schemaless] })),
		(error: unknown) => error instanceof TauError && error.code === "invalid_tool",
	);
});

test("a schemaless tool that bypassed registration gets a paired error result, not a crash (HF-8)", async () => {
	const registry = await ExtensionRegistry.load([]);
	registry.tools.set("loose", schemaless);
	const agent = new Agent(
		withCompat({
			config,
			platform: fakePlatform([makeSseResponse(toolCallTurn("loose", {})), makeSseResponse(textTurn("ok"))]),
			extensions: registry,
		}),
	);
	await drain(agent.prompt("go"));
	const result = agent.messages.find((message) => message.role === "toolResult");
	assert.ok(result && result.role === "toolResult");
	assert.equal(result.isError, true);
	assert.match(JSON.stringify(result.content), /no parameters schema/);
	assert.equal(agent.messages.at(-1)?.role, "assistant");
});

test("resume() applies before_agent_start like prompt() (HF-10)", async () => {
	const requests: unknown[] = [];
	const prompts: string[] = [];
	const registry = await ExtensionRegistry.load([
		(api) => {
			api.on("before_agent_start", (event) => {
				prompts.push(event.prompt);
				return { systemPrompt: `${event.systemPrompt}\n<skills>` };
			});
		},
	]);
	const agent = new Agent(
		withCompat({
			config,
			systemPrompt: "BASE",
			platform: fakePlatform([makeSseResponse(textTurn("hi"))], requests),
			extensions: registry,
		}),
	);
	registry.attachHostActions({ resumeTurn: () => {} });
	agent.extensionContext();
	// An idle custom message (what sendMessage({ triggerTurn }) records) then a resumed run.
	await agent.appendMessage({ role: "custom", customType: "note", content: "ping", display: true, timestamp: 1 });
	await drain(agent.resume());
	const request = requests[0] as { messages: { role: string; content: string }[] };
	assert.equal(request.messages[0].role, "system");
	assert.equal(request.messages[0].content, "BASE\n<skills>");
	assert.deepEqual(prompts, ["ping"]);
});

test("sendUserMessage between prompt() start and the loop throws busy instead of vanishing (HF-11)", async () => {
	let caught: unknown;
	let submitted = false;
	const registry = await ExtensionRegistry.load([
		(api) => {
			api.on("before_agent_start", () => {
				try {
					api.sendUserMessage("extra");
				} catch (error) {
					caught = error;
				}
			});
		},
	]);
	registry.attachHostActions({
		submitPrompt: () => {
			submitted = true;
		},
	});
	const agent = new Agent(
		withCompat({ config, platform: fakePlatform([makeSseResponse(textTurn("ok"))]), extensions: registry }),
	);
	await drain(agent.prompt("go"));
	assert.ok(caught instanceof TauError && caught.code === "busy", String(caught));
	assert.equal(submitted, false);
});

test("a failing notification handler is reported and the others still run, with or without an error sink (HF-12, P117)", async () => {
	const seen: string[] = [];
	const registry = await ExtensionRegistry.load([
		(api) => {
			api.on("session_start", () => {
				throw new Error("mcp server unreachable");
			});
			api.on("session_start", () => {
				seen.push("second handler ran");
			});
		},
	]);
	const agent = new Agent(withCompat({ config, platform: fakePlatform([]), extensions: registry }));
	// P117: without a sink the notification is isolated all the same; the error waits in unhandledErrors.
	await registry.notifySessionStart("startup", agent.extensionContext());
	assert.deepEqual(seen, ["second handler ran"]);
	assert.deepEqual(
		registry.unhandledErrors.map(({ event, error }) => `${event}: ${error.message}`),
		["session_start: mcp server unreachable"],
	);

	seen.length = 0;
	const errors: string[] = [];
	registry.setErrorSink(({ event, error }) => errors.push(`${event}: ${error.message}`));
	await registry.notifySessionStart("startup", agent.extensionContext());
	assert.deepEqual(errors, ["session_start: mcp server unreachable"]);
	assert.deepEqual(seen, ["second handler ran"]);
	assert.equal(registry.unhandledErrors.length, 1);
});

test("a fresh JSONL session writes no file until its first message; list sorts by last activity (HF-16)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "tau-hf16-"));
	try {
		const repo = new JsonlSessionRepo(new NodeFileSystem(dir), fakePlatform([]), dir, "/test");
		const older = await repo.create();
		await new Promise((resolve) => setTimeout(resolve, 5));
		const newer = await repo.create();
		await newer.setLeafId(null); // a non-message entry alone does not create the file
		assert.deepEqual(await readdir(dir), []);

		const newerRecorder = await SessionRecorder.open(newer);
		await newerRecorder.recordMessage({ role: "user", content: "newer", timestamp: 1 });
		await new Promise((resolve) => setTimeout(resolve, 5));
		const olderRecorder = await SessionRecorder.open(older);
		await olderRecorder.recordMessage({ role: "user", content: "older but active", timestamp: 2 });

		const listed = await repo.list();
		assert.equal(listed.length, 2);
		// Created first, active last: --continue must pick it.
		assert.equal(listed[0].id, (await older.getMetadata()).id);
		const reopened = await repo.open(listed[1]);
		// The buffered leaf entry was flushed together with the first message.
		assert.equal((await reopened.getEntries()).length, 2);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
