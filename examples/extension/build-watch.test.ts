// Tests of build-watch's delivery (build-watch.ts): a build's result reaches its session's log, or the
// extension knows it did not and sends it again at session_start. The four cases: the agent is idle,
// a run is in flight, the store fails the write, and the host switched to another session.
// Run: node --test examples/extension/build-watch.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	Agent,
	type AgentMessage,
	defaultPlatform,
	ExtensionRegistry,
	InMemorySessionStore,
	type SessionEntry,
	SessionRecorder,
} from "@yophon/tau-kernel";
import { type ScriptedReply, scriptedTransport } from "@yophon/tau-kernel/testing";
import { type BuildOutcome, createBuildWatch } from "./build-watch.ts";

const platform = defaultPlatform();

/** A session in memory whose writes fail while `failing` is set (a full disk, a lost connection). */
class FlakySession extends InMemorySessionStore {
	failing = false;
	constructor(id: string) {
		super({ id, cwd: "/", timestamp: "2026-01-01T00:00:00.000Z" }, platform.randomBytes);
	}
	override async appendEntry(entry: SessionEntry): Promise<void> {
		if (this.failing) throw new Error("disk full");
		await super.appendEntry(entry);
	}
}

/** Builds the test ends by hand. */
function manualBuilds() {
	const running = new Map<string, (outcome: BuildOutcome) => void>();
	return {
		runBuild: (target: string) => new Promise<BuildOutcome>((resolve) => running.set(target, resolve)),
		async finish(target: string): Promise<void> {
			running.get(target)?.({ ok: true, summary: "0 errors" });
			running.delete(target);
			await new Promise((resolve) => setImmediate(resolve));
		},
	};
}

async function setup() {
	const builds = manualBuilds();
	const registry = await ExtensionRegistry.load(
		[{ name: "build-watch", factory: createBuildWatch({ runBuild: builds.runBuild }) }],
		{ strict: true },
	);
	const errors: string[] = [];
	registry.setErrorSink((failure) => errors.push(`${failure.event}: ${failure.error.message}`));
	/** A new agent on `store`, with session_start fired as a host does. */
	const open = async (store: InMemorySessionStore, replies: ScriptedReply[], reason: "startup" | "resume") => {
		const session = await SessionRecorder.open(store);
		const agent = await registry.handover(
			() =>
				new Agent({
					platform,
					model: { id: "scripted" },
					transport: scriptedTransport(replies),
					extensions: registry,
					session,
				}),
		);
		await registry.notifySessionStart(reason, agent.extensionContext());
		await agent.flush();
		return agent;
	};
	return { builds, registry, errors, open };
}

const startBuild = (target: string): ScriptedReply => ({ toolCalls: [{ name: "start_build", arguments: { target } }] });
const results = (messages: readonly AgentMessage[]) =>
	messages.flatMap((message) =>
		message.role === "custom" && message.customType === "build_result" ? [message.content] : [],
	);

async function ask(agent: Agent, prompt: string): Promise<void> {
	for await (const _event of agent.prompt(prompt)) {
		// drain
	}
}

test("idle: the result is written into the session at once", async () => {
	const { builds, registry, open } = await setup();
	// The registry starts with an agent of its own; open() hands it over to one on the session.
	new Agent({ platform, model: { id: "scripted" }, transport: scriptedTransport([]), extensions: registry });
	const agent = await open(new FlakySession("a"), [startBuild("app"), "Started."], "startup");
	await ask(agent, "Build the app.");
	await builds.finish("app");
	await agent.flush();
	assert.deepEqual(results(agent.messages), ["Build #1 (app) succeeded: 0 errors"]);
	await registry.close();
});

test("the store fails the write: the host is not disturbed, and the result is sent again at session_start", async () => {
	const { builds, registry, errors, open } = await setup();
	new Agent({ platform, model: { id: "scripted" }, transport: scriptedTransport([]), extensions: registry });
	const store = new FlakySession("a");
	let agent = await open(store, [startBuild("app"), "Started."], "startup");
	await ask(agent, "Build the app.");
	store.failing = true;
	await builds.finish("app");
	await agent.flush(); // does not throw: the failure belongs to the message, not to the host's next call
	assert.deepEqual(errors, ["trySendMessage: disk full"]);
	assert.deepEqual(results(agent.messages), []);

	store.failing = false;
	agent = await open(store, [], "resume");
	assert.deepEqual(results(agent.messages), ["Build #1 (app) succeeded: 0 errors"]);
	await registry.close();
});

test("the host switched sessions while the build ran: the result waits for its session", async () => {
	const { builds, registry, open } = await setup();
	new Agent({ platform, model: { id: "scripted" }, transport: scriptedTransport([]), extensions: registry });
	const first = new FlakySession("a");
	let agent = await open(first, [startBuild("docs"), "Started."], "startup");
	await ask(agent, "Build the docs.");
	agent = await open(new FlakySession("b"), [], "startup");
	await builds.finish("docs");
	await agent.flush();
	assert.deepEqual(results(agent.messages), [], "never written into another session");
	agent = await open(first, [], "resume");
	assert.deepEqual(results(agent.messages), ["Build #1 (docs) succeeded: 0 errors"]);
	await registry.close();
});

test("the build ends during a run that is then stopped: written for the next run (the CLI's REPL does so)", async () => {
	const { builds, registry, open } = await setup();
	new Agent({ platform, model: { id: "scripted" }, transport: scriptedTransport([]), extensions: registry });
	let finishMidRun: Promise<void> | undefined;
	const agent = await open(
		new FlakySession("a"),
		[
			startBuild("app"),
			() => {
				// The build ends while this reply is being requested; the user then stops the run.
				finishMidRun = builds.finish("app");
				agent.abort();
				return "unused";
			},
		],
		"startup",
	);
	await ask(agent, "Build the app.");
	await finishMidRun;
	// What a host does after the run: the user's queued input is its own, an extension's message is
	// written into the session as it is.
	const { steering, followUp } = agent.clearQueue();
	for (const message of [...steering, ...followUp]) if (message.role === "custom") await agent.appendMessage(message);
	assert.deepEqual(results(agent.messages), ["Build #1 (app) succeeded: 0 errors"]);
	await registry.close();
});
