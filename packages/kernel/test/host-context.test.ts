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
	it("host members reach event handlers, the extension context and tools; `ctx` is the context being built", async () => {
		const seen: string[] = [];
		const registry = await ExtensionRegistry.load([
			(api) => {
				api.on("agent_start", (_event, ctx) => {
					seen.push(`event ${marked(ctx).marker}`);
					assert.equal(marked(ctx).built?.(), ctx, "the member's ctx is the context it joined");
				});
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
		// P78: commands are host-ext's; the context a host runs one with is agent.extensionContext().
		assert.equal(marked(agent.extensionContext()).marker, "host");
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

	it("a member named like a kernel member is refused when the agent is built, and by setHostContext (P122)", async () => {
		const options = { model: { id: "m" }, transport: scripted() };
		const refused = (name: string) => (error: unknown) =>
			error instanceof TauError && error.code === "invalid_options" && error.message.includes(`"${name}"`);
		const registry = await ExtensionRegistry.load([]);
		for (const name of ["cwd", "writer", "tasks"]) {
			assert.throws(
				() => new Agent({ ...options, extensions: registry, hostContext: () => ({ [name]: "x" }) }),
				refused(name),
			);
		}
		// The registry was not bound by the agents that failed.
		const agent = new Agent({ ...options, extensions: registry });
		assert.throws(() => agent.setHostContext(() => ({ messages: [] })), refused("messages"));
		assert.deepEqual(agent.extensionContext().messages, []);
	});

	it("a hostContext that needs the agent it belongs to can still be passed to its constructor", () => {
		const agent: Agent = new Agent({
			model: { id: "m" },
			transport: scripted(),
			hostContext: () => ({ hostModel: agent.model }),
		});
		assert.equal((agent.extensionContext() as { hostModel?: string }).hostModel, "m");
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
