// P71 (D71): the registry's host extension points and non-kernel events — host members join an
// extension's api, roll back with its setup and go stale with the registry; any extension may
// subscribe to any name; hosts and packages define events and dispatch them through a channel;
// decorateUi wraps only the ui extensions get.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent } from "../src/agent.ts";
import { TauError } from "../src/errors.ts";
import {
	type EventChannel,
	type ExtensionAPI,
	ExtensionRegistry,
	type ExtensionRegistryHandle,
	type HostExtensionPoints,
	isKernelEvent,
	type UiCapability,
} from "../src/extensions.ts";
import { withCompat } from "./compat.ts";
import { fakePlatform, makeSseResponse, textTurn, toolCallTurn } from "./helpers.ts";

declare module "../src/extension-events.ts" {
	interface ExtensionEventMap {
		p71_ping: { event: { type: "p71_ping"; n: number }; result: { n?: number; stop?: boolean } | undefined };
		p71_host_event: { event: { type: "p71_host_event" }; result: undefined };
	}
}

interface TestHostApi {
	registerThing(name: string): void;
}

/** A host with one registration point, recording what is registered and what is undone. */
function testHost(events: string[] = []): HostExtensionPoints<TestHostApi> & {
	things: string[];
	attached: ExtensionRegistryHandle[];
} {
	const things: string[] = [];
	const attached: ExtensionRegistryHandle[] = [];
	return {
		things,
		attached,
		events: events as never,
		attach: (registry) => attached.push(registry),
		api: (_extension, staging) => ({
			registerThing: (name) => {
				things.push(name);
				staging.onRollback(() => things.splice(things.indexOf(name), 1));
				if (name.startsWith("dup")) staging.warn(`Thing "${name}" conflicts`);
			},
		}),
	};
}

const ctx = { messages: [] };
const isStale = (error: unknown) => error instanceof TauError && error.code === "stale_extension";

describe("P71: host extension points", () => {
	it("host members join each extension's api; a failing setup rolls them back; warnings join the registry's", async () => {
		const host = testHost();
		const registry = await ExtensionRegistry.load<TestHostApi>(
			[
				(api) => api.registerThing("kept"),
				{
					name: "broken.ts",
					factory: (api) => {
						api.registerThing("undone");
						throw new Error("boom");
					},
				},
				(api) => api.registerThing("dup-x"),
			],
			{ host },
		);
		assert.deepEqual(host.things, ["kept", "dup-x"]);
		assert.deepEqual(
			registry.loadErrors.map((failure) => `${failure.extension}: ${failure.error.message}`),
			["broken.ts: boom"],
		);
		assert.deepEqual(registry.warnings, ['Thing "dup-x" conflicts']);
		assert.equal(host.attached[0], registry, "attach() gets the registry once");
		assert.equal(host.attached.length, 1);
	});

	it("a host member named like a kernel member fails that extension's load", async () => {
		const registry = await ExtensionRegistry.load<{ registerTool: () => void }>([() => undefined], {
			host: { api: () => ({ registerTool: () => undefined }) },
		});
		assert.match(registry.loadErrors[0]?.error.message ?? "", /Host extension point "registerTool" clashes/);
	});

	it("host members go stale with the registry", async () => {
		let captured!: ExtensionAPI<TestHostApi>;
		const host = testHost();
		const registry = await ExtensionRegistry.load<TestHostApi>(
			[
				(api) => {
					captured = api;
				},
			],
			{ host },
		);
		registry.invalidate();
		assert.throws(() => captured.registerThing("late"), isStale);
		assert.deepEqual(host.things, []);
	});

	it("a registry without host points gives extensions only the kernel api", async () => {
		const members: string[] = [];
		await ExtensionRegistry.load([
			(api) => {
				members.push(...Object.keys(api).filter((key) => key.startsWith("register")));
			},
		]);
		assert.deepEqual(members.sort(), ["registerCommand", "registerTool"]);
	});
});

describe("P71: non-kernel events", () => {
	it("subscribing to a name nobody defines is not an error; undefinedEvents() lists it", async () => {
		const registry = await ExtensionRegistry.load([
			(api) => {
				api.on("p71_ping", () => undefined);
				api.on("tool_call", () => undefined);
			},
		]);
		assert.deepEqual(registry.loadErrors, []);
		assert.deepEqual(registry.undefinedEvents(), ["p71_ping"]);
		assert.equal(registry.channel("p71_ping"), undefined, "no owner, no channel");
		assert.equal(registry.channel("tool_call"), undefined, "kernel events have no channel");
		assert.equal(isKernelEvent("tool_call"), true);
		assert.equal(isKernelEvent("p71_ping"), false);
	});

	it("an extension package defines an event; the owner runs its handlers with its own semantics", async () => {
		let channel: EventChannel<"p71_ping"> | undefined;
		const registry = await ExtensionRegistry.load([
			// A subscriber before the owner: subscriptions are by name, the order of loading does not matter.
			(api) => {
				api.on("p71_ping", (event) => ({ n: event.n + 1 }));
			},
			{
				name: "owner.ts",
				factory: (api) => {
					channel = api.defineEvent("p71_ping");
				},
			},
			{
				name: "second-owner.ts",
				factory: (api) => {
					assert.equal(api.defineEvent("p71_ping"), undefined);
					assert.equal(api.defineEvent("tool_call"), undefined);
				},
			},
			(api) => {
				api.on("p71_ping", (event) => ({ n: event.n * 10, stop: true }));
				api.on("p71_ping", () => {
					throw new Error("never reached");
				});
			},
		]);
		assert.deepEqual(registry.warnings, [
			'Event "p71_ping" conflicts with owner.ts',
			'Event "tool_call" conflicts with the kernel',
		]);
		assert.equal(registry.eventOwner("p71_ping"), "owner.ts");
		assert.deepEqual(registry.undefinedEvents(), []);
		assert.ok(channel);
		// The owner's semantics: chain n, stop at the first `stop`.
		let n = 1;
		for (const handler of channel.handlers()) {
			const result = await handler({ type: "p71_ping", n }, ctx);
			if (result?.n !== undefined) n = result.n;
			if (result?.stop) break;
		}
		assert.equal(n, 20);
		assert.ok(registry.channel("p71_ping"), "the registry hands the owner's channel to hosts too");
	});

	it("a defineEvent in a failing setup is rolled back", async () => {
		const registry = await ExtensionRegistry.load([
			{
				name: "broken.ts",
				factory: (api) => {
					api.defineEvent("p71_ping");
					throw new Error("boom");
				},
			},
			{ name: "next.ts", factory: (api) => void api.defineEvent("p71_ping") },
		]);
		assert.equal(registry.eventOwner("p71_ping"), "next.ts");
	});

	it("a host's events are defined before any extension loads; channel errors follow the registry's sink", async () => {
		const host = testHost(["p71_host_event"]);
		const seen: string[] = [];
		const registry = await ExtensionRegistry.load<TestHostApi>(
			[
				(api) => {
					assert.equal(api.defineEvent("p71_host_event"), undefined, "the host owns it");
					api.on("p71_host_event", () => {
						throw new Error("bad handler");
					});
					api.on("p71_host_event", () => {
						seen.push("second");
					});
				},
			],
			{ host },
		);
		assert.equal(registry.eventOwner("p71_host_event"), "host");
		const channel = registry.channel("p71_host_event");
		assert.ok(channel);
		// Without a sink a notification's error propagates (as the kernel's own notifications do).
		await assert.rejects(channel.notify({ type: "p71_host_event" }, ctx), /bad handler/);
		const errors: string[] = [];
		registry.setErrorSink(({ event, error }) => errors.push(`${event}: ${error.message}`));
		await channel.notify({ type: "p71_host_event" }, ctx);
		assert.deepEqual(seen, ["second"]);
		assert.deepEqual(errors, ["p71_host_event: bad handler"]);
		const guarded = await channel.guarded(() => {
			throw new Error("guarded failure");
		});
		assert.equal(guarded, undefined);
		assert.deepEqual(errors.at(-1), "p71_host_event: guarded failure");
	});
});

describe("P71: decorateUi", () => {
	it("wraps the ui extensions get, not the one approvals use", async () => {
		const seen: string[] = [];
		const ui: UiCapability = {
			confirm: async (title) => {
				seen.push(`confirm ${title}`);
				return true;
			},
			input: async () => undefined,
			select: async () => undefined,
			notify: () => undefined,
		};
		const registry = await ExtensionRegistry.load(
			[
				(api) => {
					api.registerTool({
						name: "risky",
						description: "needs approval",
						parameters: { type: "object", properties: {} },
						execute: async () => ({ content: [{ type: "text", text: "done" }] }),
					});
					api.registerCommand("ask", {
						description: "ask",
						handler: async (_args, context) => String(await context.ui?.confirm("From extension?")),
					});
				},
			],
			{
				host: {
					api: () => ({}),
					decorateUi: (inner) => ({
						...inner,
						confirm: async (title) => {
							seen.push(`decorated ${title}`);
							return inner.confirm(title);
						},
					}),
				},
			},
		);
		const agent = new Agent(
			withCompat({
				config: { baseUrl: "https://fake.test/v1", model: "m" },
				platform: fakePlatform([makeSseResponse(toolCallTurn("risky", {})), makeSseResponse(textTurn("ok"))]),
				extensions: registry,
				ui,
				policy: { assess: () => ({ risk: "high", action: "ask" }) },
			}),
		);
		assert.equal(await registry.commands.get("ask")?.handler("", agent.extensionContext()), "true");
		for await (const _event of agent.prompt("go")) {
			// drain
		}
		assert.deepEqual(seen.slice(0, 2), ["decorated From extension?", "confirm From extension?"]);
		assert.equal(seen.length, 3, "the approval asked once");
		assert.match(seen[2] ?? "", /^confirm /, "the approval went to the plain ui");
	});
});
