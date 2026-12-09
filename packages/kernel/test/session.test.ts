import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemorySessionRepo } from "../../sessions/src/index.ts";
import { Agent } from "../src/agent.ts";
import { type Extension, ExtensionRegistry } from "../src/extensions.ts";
import { restoreSession, SessionRecorder } from "../src/session.ts";
import { uuidv7 } from "../src/uuid.ts";
import { withCompat } from "./compat.ts";
import { fakePlatform, makeSseResponse, seededRandomBytes, textTurn, toolCallTurn } from "./helpers.ts";

test("uuidv7: format, time-ordering, same-millisecond monotonicity", () => {
	const randomBytes = seededRandomBytes();
	const ids = Array.from({ length: 100 }, () => uuidv7(randomBytes));
	for (const id of ids) {
		assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
	}
	const sorted = [...ids].sort();
	assert.deepEqual(ids, sorted);
	assert.equal(new Set(ids).size, ids.length);
});

test("agent records the conversation; a second agent restores and continues it", async () => {
	const platform = fakePlatform([makeSseResponse(toolCallTurn("noop", {})), makeSseResponse(textTurn("saved"))]);
	const repo = new InMemorySessionRepo(platform, "/test");
	const store = await repo.create();

	const agent = new Agent(
		withCompat({
			config: { baseUrl: "https://fake.test/v1", model: "fake" },
			platform,
			tools: [
				{
					name: "noop",
					description: "does nothing",
					parameters: { type: "object", properties: {} },
					execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
				},
			],
			session: await SessionRecorder.open(store),
		}),
	);
	for await (const _event of agent.prompt("persist me")) {
		// drain
	}

	const restored = await restoreSession(store);
	assert.deepEqual(
		restored.messages.map((m) => m.role),
		["system", "user", "assistant", "toolResult", "assistant"],
	);

	// Continue in a fresh agent seeded with the restored history.
	const requests: unknown[] = [];
	const continuePlatform = fakePlatform([makeSseResponse(textTurn("continued"))], requests);
	const agent2 = new Agent(
		withCompat({
			config: { baseUrl: "https://fake.test/v1", model: "fake" },
			platform: continuePlatform,
			initialMessages: restored.messages,
			session: await SessionRecorder.open(store),
		}),
	);
	for await (const _event of agent2.prompt("and again")) {
		// drain
	}
	const wire = (requests[0] as { messages: { role: string }[] }).messages;
	// Full prior context (4 messages) + new user message; no system prompt on the wire.
	assert.equal(wire.length, 5);
	// Log: system(+noop), user, assistant, toolResult, assistant, then agent2 — which has
	// no tools — declares toolsRemoved: noop before its user message and reply (P22).
	const path = await store.getPathToRoot(await store.getLeafId());
	assert.deepEqual(
		path.map((entry) => (entry.type === "message" ? entry.message.role : entry.type)),
		["system", "user", "assistant", "toolResult", "assistant", "system", "user", "assistant"],
	);
	const removal = path[5];
	assert.deepEqual(removal.type === "message" && removal.message.role === "system" && removal.message.toolsRemoved, [
		{ name: "noop" },
	]);
});

test("extension actions: sendMessage enters context and session; appendEntry does not enter context", async () => {
	const requests: unknown[] = [];
	const platform = fakePlatform([makeSseResponse(textTurn("ok"))], requests);
	const repo = new InMemorySessionRepo(platform, "/test");
	const store = await repo.create();

	const nameChanges: (string | undefined)[] = [];
	const extension: Extension = (api) => {
		api.on("before_agent_start", () => {
			api.sendMessage({ customType: "memory", content: "remember: the sky is blue" });
			api.appendEntry("memory-state", { seen: 1 });
			api.setSessionName("named-by-extension");
			return undefined;
		});
		api.on("session_info_changed", (event) => {
			nameChanges.push(event.name);
		});
	};

	const agent = new Agent(
		withCompat({
			config: { baseUrl: "https://fake.test/v1", model: "fake" },
			platform,
			extensions: await ExtensionRegistry.load([extension]),
			session: await SessionRecorder.open(store),
		}),
	);
	for await (const _event of agent.prompt("hi")) {
		// drain
	}

	// Injected custom message reached the LLM as a user-role message.
	const wire = (requests[0] as { messages: { role: string; content: string | null }[] }).messages;
	assert.ok(wire.some((m) => m.role === "user" && m.content === "remember: the sky is blue"));
	assert.deepEqual(nameChanges, ["named-by-extension"]);

	const restored = await restoreSession(store);
	assert.ok(restored.messages.some((m) => m.role === "custom"));
	assert.equal(restored.name, "named-by-extension");
	const entries = await store.getEntries();
	assert.ok(entries.some((entry) => entry.type === "custom" && entry.customType === "memory-state"));
});

test("entry ids are 8 random hex digits even within one clock window (pi generateId)", async () => {
	const store = await new InMemorySessionRepo(fakePlatform([]), "/test").create();
	const recorder = await SessionRecorder.open(store);
	for (let i = 0; i < 20; i++) await recorder.recordMessage({ role: "user", content: `m${i}`, timestamp: i });
	const ids = (await store.getEntries()).map((entry) => entry.id);
	assert.ok(
		ids.every((id) => /^[0-9a-f]{8}$/.test(id)),
		ids.join(" "),
	);
	assert.equal(new Set(ids).size, ids.length);
});
