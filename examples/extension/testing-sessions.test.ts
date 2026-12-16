// Tests of the same extension (testing-extension.ts) across sessions: the host switches to another
// session, and the process restarts and resumes one. Sessions live in memory, so no files are written.
// Run: node --test examples/extension/testing-sessions.test.ts
// #region sessions-setup
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	Agent,
	type AgentMessage,
	defaultPlatform,
	ExtensionRegistry,
	InMemorySessionStore,
	messageText,
	SessionRecorder,
} from "@yophon/tau-kernel";
import { type ScriptedReply, scriptedTransport } from "@yophon/tau-kernel/testing";
import { createTodoExtension } from "./testing-extension.ts";

const platform = defaultPlatform();

/** An empty session kept in memory. The metadata and the random source are both required. */
const createSession = (id: string) =>
	new InMemorySessionStore({ id, cwd: "/", timestamp: "2026-01-01T00:00:00.000Z" }, platform.randomBytes);

/** What an agent on `store` needs; the awaiting happens here, before registry.handover(). */
async function optionsOn(registry: ExtensionRegistry, store: InMemorySessionStore, replies: ScriptedReply[]) {
	const transport = scriptedTransport(replies);
	const session = await SessionRecorder.open(store);
	return { transport, options: { platform, model: { id: "scripted" }, transport, extensions: registry, session } };
}

async function ask(agent: Agent, prompt: string): Promise<void> {
	for await (const _event of agent.prompt(prompt)) {
		// drain
	}
}

const addTodo = (item: string) => ({ toolCalls: [{ name: "todo_add", arguments: { item } }] });
const lastText = (messages: readonly AgentMessage[]) => messageText(messages.at(-1) as AgentMessage);
/** The messages a request carried, the system message left out. */
const conversation = (messages: readonly AgentMessage[]) => messages.filter((message) => message.role !== "system");
// #endregion sessions-setup

// #region test-handover
test("handover: the next session gets a new agent on the same registry", async () => {
	const registry = await ExtensionRegistry.load([{ name: "todo", factory: createTodoExtension() }], { strict: true });
	const first = await optionsOn(registry, createSession("session-a"), [addTodo("buy milk"), "Noted."]);
	let agent = new Agent(first.options);
	await ask(agent, "Remind me to buy milk.");

	const second = await optionsOn(registry, createSession("session-b"), ["Nothing."]);
	// The function must build the agent synchronously: an async one makes handover() reject.
	agent = await registry.handover(() => new Agent(second.options));
	// The session's id is read once the agent has loaded the session: flush() first.
	await agent.flush();
	assert.equal(agent.sessionManager().getSessionId(), "session-b");
	// The kernel does not fire session_start; the host (here, the test) does.
	await registry.notifySessionStart("startup", agent.extensionContext());

	await ask(agent, "What is on my list?");
	// The extension emptied its list in session_start, and session-a's conversation is not sent.
	assert.deepEqual(conversation(second.transport.requests[0].messages).map(messageText), ["What is on my list?"]);
	assert.deepEqual(registry.unhandledErrors, []);
	await registry.close();
});
// #endregion test-handover

// #region test-restart
test("restart: a new registry and agent on the same store resume the session", async () => {
	const store = createSession("session-a");
	const before = await ExtensionRegistry.load([{ name: "todo", factory: createTodoExtension() }], { strict: true });
	await ask(new Agent((await optionsOn(before, store, [addTodo("buy milk"), "Noted."])).options), "Remind me.");
	// The process ends: close the registry. The store keeps the session.
	await before.close();

	// The process starts again: a new registry, a new agent, the same store.
	const after = await ExtensionRegistry.load([{ name: "todo", factory: createTodoExtension() }], { strict: true });
	const resumed = await optionsOn(after, store, ["You asked me to remember to buy milk."]);
	const agent = new Agent(resumed.options);
	await agent.flush();
	assert.equal(agent.sessionManager().getSessionId(), "session-a");
	await after.notifySessionStart("resume", agent.extensionContext());

	await ask(agent, "What did I ask?");
	const sent = conversation(resumed.transport.requests[0].messages);
	// The earlier conversation comes back from the store...
	assert.equal(messageText(sent[0]), "Remind me.");
	// ...but the extension's list lived in its setup closure and did not survive: no "Open to-dos" line.
	assert.equal(lastText(sent), "What did I ask?");
	await after.close();
});
// #endregion test-restart
