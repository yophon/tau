// P77b (D77b): the kernel has no user interface and no project trust. A host adds members of its own to
// every ExtensionContext through AgentOptions.hostContext (the CLI's `ui` and `isProjectTrusted`, typed by
// @yophon/tau-host-ext); the kernel passes them on to event handlers, commands and tools as given. A
// command named by sendUserMessage hands its text to the host action commandOutput (was ui.notify).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent } from "../src/agent.ts";
import { TauError } from "../src/errors.ts";
import { type ExtensionContext, ExtensionRegistry } from "../src/extensions.ts";
import { type AssistantMessage, emptyUsage } from "../src/messages.ts";
import type { ChatTransport, TransportRequest } from "../src/transport.ts";

/** A tool call to `probe` first, then text. */
function scripted(): ChatTransport {
	let call = 0;
	return async function* (request: TransportRequest) {
		const first = call++ === 0;
		const message: AssistantMessage = {
			role: "assistant",
			content: first
				? [{ type: "toolCall", id: "call_1", name: "probe", arguments: {} }]
				: [{ type: "text", text: "done" }],
			api: "test-api",
			provider: "test",
			model: request.model ?? "m",
			usage: emptyUsage(),
			stopReason: first ? "toolUse" : "stop",
			timestamp: Date.now(),
		};
		if (first) yield { type: "tool_call", toolCall: message.content[0] as never };
		yield { type: "response_end", message };
	};
}

/** What a host member looks like to the kernel: anything (here a marker and the context it was built for). */
type Marked = ExtensionContext & { marker?: string; built?: () => ExtensionContext };
const marked = (ctx: ExtensionContext): Marked => ctx as Marked;

describe("P77b: hostContext", () => {
	it("host members reach event handlers, commands and tools; `ctx` is the context being built", async () => {
		const seen: string[] = [];
		const registry = await ExtensionRegistry.load([
			(api) => {
				api.on("agent_start", (_event, ctx) => {
					seen.push(`event ${marked(ctx).marker}`);
					assert.equal(marked(ctx).built?.(), ctx, "the member's ctx is the context it joined");
				});
				api.registerCommand("show", { description: "show", handler: (_args, ctx) => `command ${marked(ctx).marker}` });
				api.registerTool({
					name: "probe",
					description: "probe",
					parameters: { type: "object", properties: {} },
					execute: async (_args, _signal, _onUpdate, ctx) => {
						seen.push(`tool ${marked(ctx as ExtensionContext).marker}`);
						return { content: [{ type: "text", text: "ok" }] };
					},
				});
			},
		]);
		const agent = new Agent({
			model: { id: "m" },
			transport: scripted(),
			extensions: registry,
			hostContext: (ctx) => ({ marker: "host", built: ctx }),
		});
		assert.equal(await registry.commands.get("show")?.handler("", agent.extensionContext()), "command host");
		for await (const _event of agent.prompt("go")) {
			// drain
		}
		assert.deepEqual(seen, ["event host", "tool host"]);
	});

	it("setHostContext applies to the next context; without one there is no ui and no trust", () => {
		const agent = new Agent({ model: { id: "m" }, transport: scripted() });
		const bare = agent.extensionContext() as Marked & { ui?: unknown; isProjectTrusted?: unknown };
		assert.equal(bare.ui, undefined);
		assert.equal(bare.isProjectTrusted, undefined, "the kernel says nothing about trust");
		agent.setHostContext(() => ({ marker: "later" }));
		assert.equal(marked(agent.extensionContext()).marker, "later");
		agent.setHostContext(undefined);
		assert.equal(marked(agent.extensionContext()).marker, undefined);
	});

	it("a member named like a kernel member is refused", () => {
		const agent = new Agent({ model: { id: "m" }, transport: scripted(), hostContext: () => ({ cwd: "/elsewhere" }) });
		assert.throws(
			() => agent.extensionContext(),
			(error) => error instanceof TauError && error.code === "invalid_options" && /"cwd"/.test(error.message),
		);
	});

	it("getters stay getters: a member is read when an extension reads it", () => {
		let trusted = false;
		const agent = new Agent({
			model: { id: "m" },
			transport: scripted(),
			hostContext: () => ({
				get trustedNow() {
					return trusted;
				},
			}),
		});
		const ctx = agent.extensionContext() as ExtensionContext & { trustedNow?: boolean };
		trusted = true;
		assert.equal(ctx.trustedNow, true);
	});
});

describe("P77b: commandOutput", () => {
	it("a command named by sendUserMessage hands its text and name to the host", async () => {
		const outputs: string[] = [];
		const registry = await ExtensionRegistry.load([
			(api) => {
				api.registerCommand("echo", { description: "echo", handler: async (args) => `echo: ${args}` });
			},
		]);
		registry.attachHostActions({ commandOutput: (text, command) => outputs.push(`${command}: ${text}`) });
		new Agent({ model: { id: "m" }, transport: scripted(), extensions: registry });
		registry.hostAction("sendUserMessage")?.("/echo hi there", { expandPromptTemplates: true });
		for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
		assert.deepEqual(outputs, ["echo: echo: hi there"]);
	});

	it("without commandOutput the text goes nowhere (as without a ui before P77b)", async () => {
		const registry = await ExtensionRegistry.load([
			(api) => {
				api.registerCommand("echo", { description: "echo", handler: async () => "unseen" });
			},
		]);
		const errors: string[] = [];
		registry.setErrorSink(({ error }) => errors.push(String(error)));
		new Agent({ model: { id: "m" }, transport: scripted(), extensions: registry });
		registry.hostAction("sendUserMessage")?.("/echo", { expandPromptTemplates: true });
		for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
		assert.deepEqual(errors, []);
	});
});
