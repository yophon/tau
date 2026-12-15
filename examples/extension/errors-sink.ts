// What happens when extension code fails, and where the host finds the error.
// Run: node examples/extension/errors-sink.ts
// The model is scripted (no key, no network); the output is the same on every run.
import {
	Agent,
	type Extension,
	type ExtensionAPI,
	ExtensionRegistry,
	messageText,
	TauError,
	type Tool,
	textResult,
	toolResultText,
} from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

const tool = (name: string): Tool => ({
	name,
	description: `The ${name} tool.`,
	parameters: { type: "object", properties: {} },
	execute: async () => textResult(`${name} output`),
});

const script = () => scriptedTransport([{ toolCalls: [{ name: "risky" }, { name: "lookup" }] }, "All done."]);
const newAgent = (registry: ExtensionRegistry, transport = script()) =>
	new Agent({ model: { id: "scripted" }, transport, tools: [tool("risky"), tool("lookup")], extensions: registry });
const describe = (error: unknown) =>
	error instanceof TauError ? `${error.code}: ${error.message}` : `${(error as Error).message}`;

// #region faulty
/** Three handlers that throw: a notification, a guard and a result transform. */
const faulty: Extension = (api) => {
	api.on("agent_start", () => {
		throw new Error("metrics endpoint is down");
	});
	api.on("tool_call", (event) => {
		if (event.toolName === "risky") throw new Error("policy file is unreadable");
	});
	api.on("tool_result", (event) => {
		if (event.toolName === "lookup") throw new Error("formatter crashed");
	});
};
// #endregion faulty

console.log("== 1. Handlers that throw, with an error sink");
// #region sink
const registry = await ExtensionRegistry.load([{ name: "faulty", factory: faulty }]);
// The sink only chooses where isolated errors go. The run does the same with or without it.
registry.setErrorSink(({ event, error }) => {
	console.log(`sink <- ${event}: ${error.message}`);
});

const agent = newAgent(registry);
for await (const event of agent.prompt("Go.")) {
	if (event.type === "tool_result") console.log(`model reads <- ${toolResultText(event.result)}`);
	if (event.type === "agent_settled") console.log(`run settled, aborted: ${event.aborted}`);
}
console.log(
	`answer: ${agent.messages
		.filter((message) => message.role === "assistant")
		.map(messageText)
		.at(-1)}`,
);
console.log(`unhandledErrors: ${registry.unhandledErrors.length}`);
// #endregion sink
await registry.close();

console.log("\n== 2. The same run without a sink");
// #region unhandled
const quiet = await ExtensionRegistry.load([{ name: "faulty", factory: faulty }]);
for await (const _event of newAgent(quiet).prompt("Go.")) {
	// Nothing to do: the run completes as before.
}
// Without a sink the last 100 failures are kept here, oldest first.
for (const failure of quiet.unhandledErrors) console.log(`unhandled: ${failure.event}: ${failure.error.message}`);
// #endregion unhandled
await quiet.close();

console.log("\n== 3. A handler the run needs an answer from");
// #region thrown
const strictContext = await ExtensionRegistry.load([
	(api) => {
		api.on("context", () => {
			throw new Error("context builder failed");
		});
	},
]);
strictContext.setErrorSink(() => console.log("never called for this event"));
const stopped = newAgent(strictContext);
try {
	for await (const _event of stopped.prompt("Go.")) {
		// Not reached: the first request is never sent.
	}
} catch (error) {
	console.log(`prompt() rejected: ${(error as Error).message}`);
}
console.log(`idle: ${stopped.isIdle}, conversation: ${stopped.messages.map((message) => message.role).join(", ")}`);
// #endregion thrown
await strictContext.close();

console.log("\n== 4. An extension that fails to load");
// #region load-errors
const broken: Extension = () => {
	throw new Error("missing API token");
};
const entries = [
	{ name: "faulty", factory: faulty },
	{ name: "broken", factory: broken },
];

// Default: the others load, load() resolves, and the failure waits in loadErrors.
const lenient = await ExtensionRegistry.load(entries);
for (const failure of lenient.loadErrors) console.log(`loadErrors: ${failure.extension}: ${failure.error.message}`);
await lenient.close();

// strict: what did load is released and load() rejects.
try {
	await ExtensionRegistry.load(entries, { strict: true });
} catch (error) {
	console.log(`strict load rejected: ${describe(error)}`);
}
// #endregion load-errors

console.log("\n== 5. stale_extension: an api or ctx kept past its time");
// #region stale
let captured!: ExtensionAPI;
const keeper: Extension = (api) => {
	captured = api;
};
const attempt = (label: string, use: () => unknown) => {
	try {
		use();
		console.log(`${label}: ok`);
	} catch (error) {
		console.log(`${label}: ${describe(error)}`);
	}
};
const note = { customType: "note", content: "hello" };

// (a) Another agent took over the registry (a new, resumed or forked session).
const shared = await ExtensionRegistry.load([{ name: "keeper", factory: keeper }]);
const first = newAgent(shared);
attempt("before handover", () => captured.sendMessage(note));
await shared.handover(() => newAgent(shared));
attempt("(a) after handover", () => captured.sendMessage(note));
attempt("(a) the first agent's ctx", () => first.extensionContext().writer?.sendMessage(note));

// (b) The extension was unloaded.
await shared.unload("keeper");
attempt("(b) after unload", () => captured.registerTool(tool("late")));

// (c) The registry was closed (or replaced on reload).
await shared.close();
attempt("(c) after close", () => captured.registerTool(tool("late")));

// (d) The extension's setup failed, so it was never loaded.
const failed = await ExtensionRegistry.load([
	{
		name: "half",
		factory: (api) => {
			captured = api;
			throw new Error("setup failed");
		},
	},
]);
attempt("(d) after a failed setup", () => captured.registerTool(tool("late")));
await failed.close();
// #endregion stale
