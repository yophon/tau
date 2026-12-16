// Runs the extensions of this directory from start to finish and prints what happens:
//
//   node examples/extension/main.ts
//
// The model is a script (scriptedTransport): no key is needed and the output is the same on every
// run (expected-output.txt). To run the same steps against your own OpenAI-compatible endpoint:
//
//   TAU_BASE_URL=… TAU_MODEL=… TAU_API_KEY=… node examples/extension/main.ts --live
//
// --live is required: a shell that happens to have these variables set never sends a billed request
// by accident. With --live the output is whatever the model does.
import { createAssembly } from "@yophon/tau-assembly";
import { createUiHost } from "@yophon/tau-host-ext";
import {
	Agent,
	type AgentMessage,
	type AgentOptions,
	type ChatTransport,
	defaultPlatform,
	type Extension,
	ExtensionRegistry,
	InMemorySessionStore,
	restoreSession,
	SessionRecorder,
	toolResultText,
} from "@yophon/tau-kernel";
import { type ScriptedReply, scriptedTransport } from "@yophon/tau-kernel/testing";
import { createOpenAICompatTransport } from "@yophon/tau-providers";
import { buildWatchKey } from "./build-contract.ts";
import buildStatus from "./build-status.ts";
import { type BuildOutcome, createBuildWatch } from "./build-watch.ts";
import wordCount from "./word-count.ts";

const platform = defaultPlatform();
const print = (line = ""): void => console.log(line);

// ---------------------------------------------------------------------------------------------
// Helpers of this demo: the model channel, printing, sessions and builds it finishes by hand.
// ---------------------------------------------------------------------------------------------

/** One message on one line. */
function describe(message: AgentMessage | undefined): string {
	if (!message || !("content" in message)) return String(message?.role);
	const role = message.role === "custom" ? `custom(${message.customType})` : message.role;
	const content =
		typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
	const parts = content.map((block) => {
		if (block.type === "text") return block.text;
		if (block.type === "toolCall") return `calls ${block.name}(${JSON.stringify(block.arguments)})`;
		return `<${block.type}>`;
	});
	return `${role}: ${parts.join(" ")}`;
}

/** What the model received in the latest request, system messages left out. */
let lastRequest: readonly AgentMessage[] = [];

/**
 * The model channel of one agent: a script, or with --live the endpoint TAU_BASE_URL and TAU_MODEL
 * name. Either way every request is printed: how many messages it carries and the last of them.
 */
function modelChannel(script: readonly ScriptedReply[]): { transport: ChatTransport; model: string } {
	let inner: ChatTransport = scriptedTransport(script);
	let model = "scripted";
	if (process.argv.includes("--live")) {
		const { TAU_BASE_URL: baseUrl, TAU_API_KEY: apiKey, TAU_MODEL: liveModel } = process.env;
		if (!baseUrl || !liveModel) throw new Error("--live needs TAU_BASE_URL and TAU_MODEL (TAU_API_KEY is the key)");
		inner = createOpenAICompatTransport({ baseUrl, apiKey, model: liveModel }, platform);
		model = liveModel;
	}
	let requests = 0;
	const transport: ChatTransport = (request) => {
		lastRequest = request.messages.filter((message) => message.role !== "system");
		print(`  request ${++requests}: ${lastRequest.length} messages, the last is ${describe(lastRequest.at(-1))}`);
		return inner(request);
	};
	// Keep the labels assistant messages are recorded with.
	return { transport: Object.assign(transport, { provider: inner.provider, api: inner.api }), model };
}

// #region run
/** Send one user message and print what the agent does with it. */
async function ask(agent: Agent, input: string): Promise<void> {
	print(`user: ${input}`);
	for await (const event of agent.prompt(input)) {
		if (event.type === "tool_start") {
			print(`  model calls ${event.toolCall.name}(${JSON.stringify(event.toolCall.arguments)})`);
		} else if (event.type === "tool_update") {
			print(`  progress: ${event.partialOutput.trim()}`);
		} else if (event.type === "tool_result") {
			print(`  tool ${event.toolCall.name} -> ${toolResultText(event.result)}`);
		} else if (event.type === "assistant_message") {
			const text = event.message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
			if (event.message.stopReason === "error") print(`  model request failed: ${event.message.errorMessage}`);
			else if (text) print(`  model: ${text}`);
		}
	}
}
// #endregion

/**
 * Builds the demo ends by hand, so nothing here depends on timing. `runBuild` is what build-watch
 * gets as its runBuild option; a real one would start a compiler.
 */
function manualBuilds() {
	const running = new Map<string, (outcome: BuildOutcome) => void>();
	return {
		runBuild: (target: string, signal: AbortSignal) =>
			new Promise<BuildOutcome>((resolve, reject) => {
				running.set(target, resolve);
				signal.addEventListener(
					"abort",
					() => {
						running.delete(target);
						print(`  the build of ${target} was asked to cancel`);
						// A real build needs a moment to stop: this one stops a little later.
						setImmediate(() => {
							print(`  the build of ${target} has stopped`);
							reject(new Error("cancelled"));
						});
					},
					{ once: true },
				);
			}),
		/** End every running build with `outcome`, then let the extension handle the results. */
		async finishAll(outcome: BuildOutcome): Promise<void> {
			for (const [target, resolve] of [...running]) {
				running.delete(target);
				print(`  the build of ${target} ends: ${outcome.summary}`);
				resolve(outcome);
			}
			await new Promise((resolve) => setImmediate(resolve));
		},
	};
}

// ---------------------------------------------------------------------------------------------
// Part 1: a first extension.
// ---------------------------------------------------------------------------------------------

async function firstExtension(): Promise<void> {
	print("== 1. A first extension: one tool, one event handler ==");
	// The model is scripted: its first reply calls the tool, its second one answers the user.
	const { transport, model } = modelChannel([
		{ toolCalls: [{ name: "count_words", arguments: { text: "the quick brown fox" } }] },
		"That text has 4 words.",
	]);

	// strict: a setup function that throws makes load() reject. Without it the failure is only
	// recorded in registry.loadErrors and the other extensions still load.
	const registry = await ExtensionRegistry.load([{ name: "word-count", factory: wordCount }], { strict: true });
	const agent = new Agent({ platform, model: { id: model }, transport, extensions: registry });
	print(`tools: ${[...registry.tools.keys()].join(", ")}`);

	await ask(agent, "wc: the quick brown fox");
	// When the host is done: release what the extensions hold.
	await registry.close();
	print();
}

// ---------------------------------------------------------------------------------------------
// Part 2: background builds, across two sessions, until the host closes.
// ---------------------------------------------------------------------------------------------

// #region lifecycle-probe
/** Prints when each stage of an extension's life happens. */
const lifecycleProbe: Extension = (api) => {
	print("  [probe] setup runs: once per registry, before any agent exists");
	api.on("session_start", (event, ctx) => {
		print(`  [probe] session_start (${event.reason}) in ${ctx.sessionManager?.getSessionId()}`);
	});
	api.on("session_shutdown", (event, ctx) => {
		print(`  [probe] session_shutdown (${event.reason}) in ${ctx.sessionManager?.getSessionId()}`);
	});
	api.onDispose(() => print("  [probe] onDispose cleanup runs"), "probe");
};
// #endregion

// #region create-session
/** A session the host can come back to. The fixed id and timestamp keep the output the same on every run. */
const createSession = (id: string): InMemorySessionStore =>
	// Both arguments are required: the session's metadata, and the platform's random source for entry ids.
	new InMemorySessionStore({ id, cwd: "/", timestamp: "2026-01-01T00:00:00.000Z" }, platform.randomBytes);
// #endregion

/** How many messages of one custom type a conversation holds. */
const countCustom = (messages: readonly AgentMessage[], customType: string): number =>
	messages.filter((message) => message.role === "custom" && message.customType === customType).length;

async function backgroundBuilds(): Promise<void> {
	print("== 2. Load build-watch and build-status ==");
	const builds = manualBuilds();
	const registry = await ExtensionRegistry.load(
		[
			{ name: "lifecycle-probe", factory: lifecycleProbe },
			{ name: "build-watch", factory: createBuildWatch({ runBuild: builds.runBuild }) },
			{ name: "build-status", factory: buildStatus },
		],
		{ strict: true },
	);
	print(`tools: ${[...registry.tools.keys()].join(", ")}`);

	// #region agent-on
	/**
	 * Options of an agent on `session`, a new one or one the host returns to, over this registry.
	 * Resuming is the same three steps as starting: open a recorder on the session's store, read the
	 * messages it holds, and give both to the agent. The session keeps its id.
	 */
	const agentOn = async (session: InMemorySessionStore, script: readonly ScriptedReply[]): Promise<AgentOptions> => {
		const { transport, model } = modelChannel(script);
		return {
			platform,
			model: { id: model },
			transport,
			extensions: registry,
			session: await SessionRecorder.open(session),
			initialMessages: (await restoreSession(session)).messages,
		};
	};
	// #endregion

	const sessionA = createSession("session-a");
	const sessionB = createSession("session-b");
	let agent = new Agent(
		await agentOn(sessionA, [
			{ toolCalls: [{ name: "start_build", arguments: { target: "app" } }] },
			"The build is running in the background.",
			{ toolCalls: [{ name: "build_status" }] },
			"One build is running.",
			"Build #1 succeeded with 0 errors.",
			{ toolCalls: [{ name: "start_build", arguments: { target: "docs" } }] },
			"The docs build has started.",
		]),
	);
	// #region session-start
	// The kernel does not fire session_start: the host does, once the agent of a session exists.
	// flush() first, so that the session's id is loaded when the handlers read it.
	await agent.flush();
	await registry.notifySessionStart("startup", agent.extensionContext());
	// #endregion
	print();

	print("== 3. The tool returns at once; the build runs in the background ==");
	await ask(agent, "Build the app.");
	// #region host-service
	// The host reads a service with registry.service(key); undefined when no loaded extension provides it.
	print(`builds running, as the host sees it: ${registry.service(buildWatchKey)?.running()}`);
	// #endregion
	print();

	print("== 4. Another extension asks build-watch through a service ==");
	await ask(agent, "How many builds are running?");
	print();

	print("== 5. The build ends while the agent is idle; its result enters the session ==");
	await builds.finishAll({ ok: true, summary: "0 errors" });
	// A message sent while the agent is idle is written in the background: flush() waits until it is in agent.messages.
	await agent.flush();
	print(`session-a now ends with: ${describe(agent.messages.at(-1))}`);
	await ask(agent, "How did the build go?");
	print("what the model received in that request:");
	for (const message of lastRequest) print(`    ${describe(message)}`);
	print(`status lines stored in the session: ${countCustom(agent.messages, "build_watch_status")}`);
	print();

	print("== 6. The host switches to another session while a build runs ==");
	await ask(agent, "Now build the docs.");
	// #region handover
	// One registry serves one agent at a time. handover() waits for the old agent's pending writes,
	// then calls the function, which must build the new agent on the same registry without awaiting.
	const optionsB = await agentOn(sessionB, ["Hello. Nothing is building in this session."]);
	agent = await registry.handover(() => new Agent(optionsB));
	await agent.flush();
	await registry.notifySessionStart("startup", agent.extensionContext());
	// #endregion
	await ask(agent, "Hello.");
	print(`builds running in the whole registry: ${registry.service(buildWatchKey)?.running()}`);
	await builds.finishAll({ ok: true, summary: "0 errors, 2 warnings" });
	await agent.flush();
	print(`build results in session-b: ${countCustom(agent.messages, "build_result")}`);
	print();

	print("== 7. Back in the first session, the result that could not be written is handed over ==");
	const optionsA = await agentOn(sessionA, [
		"Yes: build #2 (docs) succeeded with 2 warnings.",
		{ toolCalls: [{ name: "start_build", arguments: { target: "installer" } }] },
		"The installer build has started.",
	]);
	agent = await registry.handover(() => new Agent(optionsA));
	await agent.flush();
	await registry.notifySessionStart("resume", agent.extensionContext());
	await ask(agent, "Anything new?");
	print("what the model received in that request:");
	for (const message of lastRequest.slice(-3)) print(`    ${describe(message)}`);
	print();

	print("== 8. The host closes while a build runs ==");
	await ask(agent, "Build the installer.");
	const before = agent.messages.length;
	// #region close
	// Tell the extensions the session ends, then close the registry: every registered task is asked
	// to cancel, close() waits until each one called finish(), then the onDispose cleanups run.
	await registry.notifySessionShutdown("quit", agent.extensionContext());
	const report = await registry.close();
	print(`close() returned: state=${report.state} drain=${report.drain} dispose=${report.dispose}`);
	print(`  still pending: ${report.pending.length}, errors: ${report.errors.length}`);
	// #endregion
	print(`messages written after the cancel: ${agent.messages.length - before}`);
	print(`the service after close: ${registry.service(buildWatchKey)}`);
	print();
}

// ---------------------------------------------------------------------------------------------
// Part 3: the same extensions in the standard combination, which asks before risky tool calls.
// ---------------------------------------------------------------------------------------------

async function standardCombination(): Promise<void> {
	print("== 9. The standard combination: approvals, a tool calling a tool, progress ==");
	const builds = manualBuilds();
	const { transport, model } = modelChannel([
		{ toolCalls: [{ name: "build_all", arguments: { targets: ["app", "docs"] } }] },
		"Both builds have started.",
	]);

	// #region assembly
	// createAssembly() adds the standard extensions around yours, among them an approval step: a tool
	// that declares risk "low" runs, any other call is put to `ask` (and denied when there is no ask).
	const assembly = createAssembly({
		permissions: {
			ask: async (request) => {
				const origin = request.parentToolCallId === undefined ? "the model" : "another tool";
				print(`  approval asked: ${request.toolName} (${request.risk} risk, called by ${origin}) -> allowed`);
				return true;
			},
		},
	});
	const registry = await assembly.load(
		[
			{ name: "build-watch", factory: createBuildWatch({ runBuild: builds.runBuild }) },
			{ name: "build-status", factory: buildStatus },
		],
		{ strict: true },
	);
	// Without an `extensions` option, createAgent() uses the registry load() returned.
	const agent = assembly.createAgent({ platform, model: { id: model }, transport });
	// #endregion

	await ask(agent, "Build the app and the docs.");
	const report = await registry.close();
	print(`close() returned: state=${report.state}`);
	print();
}

// ---------------------------------------------------------------------------------------------
// Part 4: a host with commands, and unloading one extension.
// ---------------------------------------------------------------------------------------------

async function commandsAndUnload(): Promise<void> {
	print("== 10. A host with commands; unloading one extension ==");
	const builds = manualBuilds();
	const { transport, model } = modelChannel([
		{ toolCalls: [{ name: "start_build", arguments: { target: "app" } }] },
		"The build has started.",
	]);

	// #region commands
	// createUiHost() is the set of extension points the CLI gives its extensions, commands among
	// them. Loaded with `host`, every extension's api has registerCommand.
	const ui = createUiHost();
	const registry = await ExtensionRegistry.load(
		[
			{ name: "build-watch", factory: createBuildWatch({ runBuild: builds.runBuild }) },
			{ name: "build-status", factory: buildStatus },
		],
		{ host: ui.points, strict: true },
	);
	const agent = new Agent({ platform, model: { id: model }, transport, extensions: registry });

	/** Run a command as the host does when the user types "/name". */
	const runCommand = async (name: string): Promise<void> => {
		const outcome = await ui.runCommand(name, "", agent.extensionContext());
		print(`/${name} -> ${outcome.kind === "output" ? outcome.text : outcome.kind}`);
	};
	// #endregion

	await ask(agent, "Build the app.");
	await runCommand("builds");
	// #region unload
	// Unload one extension: its tools, handlers and services leave at once, the tasks it registered
	// are asked to cancel and awaited, then its onDispose cleanups run. The others stay loaded.
	await registry.unload("build-watch");
	print(`tools after the unload: ${[...registry.tools.keys()].join(", ")}`);
	// #endregion
	await runCommand("builds");
	const report = await registry.close();
	print(`close() returned: state=${report.state}`);
}

await firstExtension();
await backgroundBuilds();
await standardCombination();
await commandsAndUnload();
