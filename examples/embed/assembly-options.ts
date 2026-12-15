// createAssembly(): what the standard combination installs, how the parts are turned off, and
// where your own extensions go.
// Run: node examples/embed/assembly-options.ts
import { createAssembly } from "@yophon/tau-assembly";
import { describeError, type Extension, type Tool, textResult, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import type {} from "@yophon/tau-permissions";

const sendEmail: Tool = {
	name: "send_email",
	description: "Send an email.",
	parameters: { type: "object", properties: { to: { type: "string" } }, required: ["to"] },
	// No `risk` declared: "medium", which the default policy asks about.
	execute: async (args) => textResult(`sent to ${args.to}`),
};
const script = () =>
	scriptedTransport([{ toolCalls: [{ name: "send_email", arguments: { to: "ada@example.com" } }] }, "Done."]);
const model = { id: "scripted" };

// #region own-extension
/** An extension of your own: here, a log of every tool call the model makes. */
const audit: Extension = (api) => {
	api.on("tool_call", (event) => {
		console.log(`  [audit] ${event.toolName}(${JSON.stringify(event.input)})`);
		return undefined;
	});
};
const broken: Extension = () => {
	throw new Error("could not read its config file");
};
// #endregion

console.log("1. createAgent() before load()");
// #region needs-load
try {
	createAssembly().createAgent({ model, transport: script(), tools: [sendEmail] });
} catch (error) {
	// The standard extensions live in a registry that load() builds. Without one the agent would
	// have no approval step and no retries, so createAgent() refuses.
	console.log(`  ${describeError(error)}`);
}
// #endregion

console.log("2. The defaults, with two extensions of the host's own");
// #region defaults
// Everything standard is on: compaction, provider events, navigation, the approval step, retries.
const assembly = createAssembly();
// Your extensions load after compaction, provider events and navigation, and before the approval
// step and the retries. One that fails is skipped and recorded, unless `strict` is set.
const registry = await assembly.load([audit, broken]);
for (const failure of registry.loadErrors) console.log(`  not loaded: ${failure.extension}: ${failure.error.message}`);

// No `extensions` given: the agent uses the registry load() just built.
const agent = assembly.createAgent({ model, transport: script(), tools: [sendEmail] });
for await (const event of agent.prompt("Email Ada.")) {
	// The approval step is installed, but this assembly was given no `ask`: the call is denied.
	if (event.type === "tool_result") console.log(`  ${toolResultText(event.result)}`);
}
await registry.close();
// #endregion

console.log("3. Parts turned off");
// #region off
const plain = createAssembly({
	compaction: false,
	retry: false,
	// No approval step: every call runs, as with a bare Agent.
	permissions: false,
	providerEvents: false,
	navigation: false,
});
// With nothing standard left there is no registry to need, and load() may be skipped.
const unguarded = plain.createAgent({ model, transport: script(), tools: [sendEmail] });
for await (const event of unguarded.prompt("Email Ada.")) {
	if (event.type === "tool_result") console.log(`  ${toolResultText(event.result)}`);
}
// #endregion

console.log("4. Subagents");
// #region subagents
// `subagents` registers the subagent tools; the children are built by this assembly, with its
// compaction, approval step and retries. An empty object takes every default.
const withChildren = createAssembly({ subagents: {} });
const childRegistry = await withChildren.load([]);
const parent = withChildren.createAgent({ model, transport: script(), tools: [sendEmail] });
console.log(`  tools: ${parent.getActiveTools().join(", ")}`);
await childRegistry.close();
// #endregion

console.log("5. A second agent on the same registry");
const shared = createAssembly();
const sharedRegistry = await shared.load([]);
const firstAgent = shared.createAgent({ model, transport: scriptedTransport(["First session."]) });
// #region handover
// A registry serves one agent at a time: a second createAgent() over it is refused.
try {
	shared.createAgent({ model, transport: scriptedTransport([]) });
} catch (error) {
	console.log(`  ${describeError(error)}`);
}

// To move on to another session, hand the registry over while the current agent is idle.
// handover() waits for that agent's pending writes, then calls the function, which builds the
// next agent without awaiting anything. It resolves to the new agent, so await it.
const secondAgent = await sharedRegistry.handover(() =>
	shared.createAgent({ model, transport: scriptedTransport(["Second session."]) }),
);
// The extensions are told about the session the new agent works on.
await sharedRegistry.notifySessionStart("startup", secondAgent.extensionContext());
// #endregion
for await (const event of secondAgent.prompt("Hello?")) {
	if (event.type === "text_delta") console.log(`  second agent: ${event.delta}`);
}
try {
	for await (const _event of firstAgent.prompt("Hello?")) {
		// Never reached: the first agent no longer has the registry.
	}
} catch (error) {
	console.log(`  first agent: ${describeError(error).split(":")[0]}`);
}
await sharedRegistry.notifySessionShutdown("quit", secondAgent.extensionContext());
await sharedRegistry.close();
