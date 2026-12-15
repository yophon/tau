// The failures that are not recorded as a reply: these reach the host as an exception, from the
// constructor or from the loop that reads the run.
// Run: node examples/embed/errors-thrown.ts
// The model is scripted, so this needs no API key and prints the same text every time.
import {
	Agent,
	type AgentOptions,
	type ChatTransport,
	defaultPlatform,
	ExtensionRegistry,
	InMemorySessionStore,
	SessionRecorder,
	TauError,
} from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

const platform = defaultPlatform();
const model = { id: "scripted" };

/** "code: message" for a TauError, "Error: message" for anything else. */
function describe(error: unknown): string {
	if (error instanceof TauError) return `${error.code}: ${error.message}`;
	return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

// #region guard
/** Run one prompt. Returns the exception, if the run threw one. */
async function run(agent: Agent, input: string): Promise<unknown> {
	try {
		for await (const _event of agent.prompt(input)) {
			// Draw the events here.
		}
		return undefined;
	} catch (error) {
		// The run is over and the agent is idle: it can be prompted again.
		return error;
	}
}
// #endregion

function state(agent: Agent): string {
	const roles = agent.messages.map((message) => message.role).join(", ");
	return `idle: ${agent.isIdle}, conversation: ${roles || "(empty)"}`;
}

console.log("== Options the constructor refuses ==");
// #region constructor
try {
	// A JavaScript caller, or options built at run time, can get past the types.
	new Agent({ platform, model } as AgentOptions);
} catch (error) {
	console.log(describe(error));
}
try {
	const noSchema = { name: "ping", description: "Ping.", execute: async () => ({ content: [] }) };
	new Agent({ platform, model, transport: scriptedTransport([]), tools: [noSchema as never] });
} catch (error) {
	console.log(describe(error));
}
// #endregion

console.log("\n== A channel that throws when it is called ==");
{
	// #region channel-throws
	// A transport reports a failed request by throwing from its stream: that becomes a reply with
	// stopReason "error". Throwing from the call itself, before any stream exists, is a bug in the
	// channel, and the run rejects with it.
	const broken: ChatTransport = () => {
		throw new Error("transport is not configured");
	};
	const agent = new Agent({ platform, model, transport: broken });
	console.log(describe(await run(agent, "Hello.")));
	// The question was already written to the conversation; there is no reply to it.
	console.log(state(agent));
	// #endregion
}

console.log("\n== A session store that fails to write ==");
{
	// #region store-fails
	const store = new InMemorySessionStore(
		{ id: "s1", cwd: "/", timestamp: "2026-01-01T00:00:00.000Z" },
		platform.randomBytes,
	);
	let writes = 0;
	const append = store.appendEntry.bind(store);
	// The second write, the model's reply, fails.
	store.appendEntry = async (entry) => {
		if (++writes === 2) throw new Error("disk full");
		await append(entry);
	};
	const agent = new Agent({
		platform,
		model,
		transport: scriptedTransport(["Hello!", "Hello again!"]),
		session: await SessionRecorder.open(store),
	});
	console.log(describe(await run(agent, "Hello.")));
	// The reply was streamed to the host, but it is not in the conversation: only what was stored is.
	console.log(state(agent));
	// #endregion
}

console.log("\n== An extension handler whose answer the run needs ==");
{
	const registry = await ExtensionRegistry.load([
		(api) => {
			api.on("context", () => {
				throw new Error("context builder failed");
			});
		},
	]);
	const agent = new Agent({ platform, model, transport: scriptedTransport(["Hello!"]), extensions: registry });
	console.log(describe(await run(agent, "Hello.")));
	console.log(state(agent));
}

console.log("\n== A finishTurn callback that throws ==");
{
	const agent = new Agent({
		platform,
		model,
		transport: scriptedTransport(["Hello!"]),
		finishTurn: () => {
			throw new Error("finishTurn failed");
		},
	});
	console.log(describe(await run(agent, "Hello.")));
	// The reply was already written when the callback ran.
	console.log(state(agent));
}

console.log("\n== A hostContext member named like a kernel member ==");
{
	// The constructor accepts it: the clash is found when the first extension context is built.
	const agent = new Agent({
		platform,
		model,
		transport: scriptedTransport(["Hello!"]),
		hostContext: () => ({ messages: [] }),
	});
	console.log(describe(await run(agent, "Hello.")));
	console.log(state(agent));
}
