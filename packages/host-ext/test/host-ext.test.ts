// P71 (D71): the user interface extension points and host events moved out of the kernel's
// ExtensionRegistry. These tests moved with them from packages/kernel/test (extensions, hooks,
// registry and p40 tests); only the assembly changed — the registry is loaded with
// createUiHost().points and the host members are read from the UiHost. The assertions are as
// they were. P77b (D77b): ctx.ui reaches extensions through AgentOptions.hostContext (hostUiContext),
// whose bracketing was the registry's decorateUi; the kernel's decorateUi case moved here.
// P79 (D79): thinking_level_select too (from packages/kernel/test/extensions.test.ts).
import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import {
	Agent,
	type Extension,
	type ExtensionAPI,
	ExtensionRegistry,
	emptyUsage,
	type InlineExtension,
	TauError,
	type Tool,
} from "@yophon/tau-kernel";
import { withCompat } from "../../kernel/test/compat.ts";
import { fakePlatform } from "../../kernel/test/helpers.ts";
import {
	createUiHost,
	hostUiContext,
	UI_HOST_EVENTS,
	type UiCapability,
	type UiHost,
	type UiHostApi,
} from "../src/index.ts";

type UiExtension = Extension<UiHostApi>;

/** A registry with the user interface extension points, and the UiHost that holds what they registered. */
async function loadWithUi(
	extensions: (Extension<UiHostApi> | InlineExtension<UiHostApi>)[],
): Promise<ExtensionRegistry<UiHostApi> & { ui: UiHost }> {
	const host = createUiHost();
	const registry = await ExtensionRegistry.load<UiHostApi>(extensions, { host: host.points });
	return Object.assign(registry, { ui: host });
}

const ctx = { messages: [] };

function tool(name: string): Tool {
	return {
		name,
		description: name,
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: name }] }),
	};
}

const isStale = (error: unknown) => error instanceof TauError && error.code === "stale_extension";

test("user_bash handlers can rewrite, change recording, or cancel", async () => {
	const seen: string[] = [];
	const extension: UiExtension = (api) => {
		api.on("user_bash", (event) => {
			seen.push(`${event.command}:${event.recordInContext}`);
			if (event.command === "blocked") return { cancel: true, reason: "denied" };
			return { command: `${event.command} rewritten`, recordInContext: false };
		});
		api.on("user_bash", (event) => {
			seen.push(`${event.command}:${event.recordInContext}`);
			return undefined;
		});
	};

	const registry = await loadWithUi([extension]);
	const rewritten = await registry.ui.runUserBash(
		{ command: "echo hi", recordInContext: true, cwd: "/repo" },
		{ messages: [], capabilities: { platform: fakePlatform([]) } },
	);
	const blocked = await registry.ui.runUserBash(
		{ command: "blocked", recordInContext: true, cwd: "/repo" },
		{ messages: [], capabilities: { platform: fakePlatform([]) } },
	);

	assert.deepEqual(rewritten, { command: "echo hi rewritten", recordInContext: false });
	assert.deepEqual(blocked, { cancel: true, reason: "denied", command: "blocked", recordInContext: true });
	assert.deepEqual(seen, ["echo hi:true", "echo hi rewritten:false", "blocked:true"]);
});

test("handlers chain in registration order and TUI registrations are exposed to hosts", async () => {
	const first: UiExtension = (api) => {
		api.on("input", (event) => ({ action: "transform", text: `${event.text}-a` }));
		api.registerCommand("ping", { description: "Ping", handler: () => "pong" });
		api.registerShortcut("ping-shortcut", {
			key: "ctrl+g",
			description: "Ping shortcut",
			handler: () => "shortcut pong",
		});
		api.registerMessageRenderer("ping-renderer", {
			roles: ["assistant"],
			description: "Ping renderer",
			handler: (message) => `rendered:${message.role}`,
		});
		api.registerEntryRenderer("ping-entry-renderer", {
			entryTypes: ["custom"],
			customTypes: ["state"],
			description: "Ping entry renderer",
			handler: (entry) => `entry:${entry.type}`,
		});
		api.registerToolRenderer("ping-tool-renderer", {
			toolNames: ["ping-tool"],
			phases: ["result"],
			description: "Ping tool renderer",
			handler: (event) => `tool:${event.phase}:${event.toolCall.name}`,
		});
		api.registerWidget("ping-widget", {
			placement: "below-editor",
			description: "Ping widget",
			handler: (ctx) => `widget:${ctx.messages.length}`,
		});
		api.registerHeaderItem("ping-header", {
			description: "Ping header",
			handler: () => "header:ok",
		});
		api.registerFooterItem("ping-footer", {
			description: "Ping footer",
			handler: (ctx) => `footer:${ctx.messages.length}`,
		});
		api.registerDiagnostic("ping-diagnostic", {
			description: "Ping diagnostic",
			handler: (ctx) => ({ label: "ping", value: ctx.messages.length, details: ["ok"] }),
		});
	};
	const second: UiExtension = (api) => {
		api.on("input", (event) => ({ action: "transform", text: `${event.text}-b` }));
	};
	const registry = await loadWithUi([first, second]);
	assert.deepEqual(await registry.runInput("x", { messages: [] }), { handled: false, text: "x-a-b" });
	assert.equal(await registry.ui.commands.get("ping")?.handler("", { messages: [] }), "pong");
	const shortcut = registry.ui.shortcuts.get("ping-shortcut");
	assert.equal(shortcut?.key, "ctrl+g");
	assert.equal(await shortcut?.handler({ messages: [] }), "shortcut pong");
	const renderer = registry.ui.messageRenderers.get("ping-renderer");
	assert.deepEqual(renderer?.roles, ["assistant"]);
	assert.equal(
		await renderer?.handler(
			{
				role: "assistant",
				content: [{ type: "text", text: "hello" }],
				api: "openai-chat",
				provider: "mock",
				model: "mock",
				usage: emptyUsage(),
				stopReason: "stop",
				timestamp: 0,
			},
			{ messages: [] },
		),
		"rendered:assistant",
	);
	const entryRenderer = registry.ui.entryRenderers.get("ping-entry-renderer");
	assert.deepEqual(entryRenderer?.entryTypes, ["custom"]);
	assert.deepEqual(entryRenderer?.customTypes, ["state"]);
	assert.equal(
		await entryRenderer?.handler(
			{
				type: "custom",
				id: "abc12345",
				parentId: null,
				timestamp: "2026-07-06T00:00:00.000Z",
				customType: "state",
				data: { ok: true },
			},
			{ messages: [] },
		),
		"entry:custom",
	);
	const toolRenderer = registry.ui.toolRenderers.get("ping-tool-renderer");
	assert.deepEqual(toolRenderer?.toolNames, ["ping-tool"]);
	assert.deepEqual(toolRenderer?.phases, ["result"]);
	assert.equal(
		await toolRenderer?.handler(
			{
				phase: "result",
				toolCall: { type: "toolCall", id: "call_1", name: "ping-tool", arguments: { ok: true } },
				result: { content: [{ type: "text", text: "pong" }] },
				liveOutput: "stdout\npong",
			},
			{ messages: [] },
		),
		"tool:result:ping-tool",
	);
	const widget = registry.ui.widgets.get("ping-widget");
	assert.equal(widget?.placement, "below-editor");
	assert.equal(await widget?.handler({ messages: [] }), "widget:0");
	assert.equal(await registry.ui.headerItems.get("ping-header")?.handler({ messages: [] }), "header:ok");
	assert.equal(await registry.ui.footerItems.get("ping-footer")?.handler({ messages: [] }), "footer:0");
	const diagnostic = registry.ui.diagnostics.get("ping-diagnostic");
	assert.equal(diagnostic?.description, "Ping diagnostic");
	assert.deepEqual(await diagnostic?.handler({ messages: [] }), { label: "ping", value: 0, details: ["ok"] });
});

test("flags: declared defaults and host-supplied values", async () => {
	let flagAtRuntime: boolean | string | undefined;
	const extension: UiExtension = (api) => {
		api.registerFlag("verbose", { type: "boolean", default: false, description: "extra output" });
		api.registerFlag("label", { type: "string" });
		api.on("input", () => {
			flagAtRuntime = api.getFlag("verbose");
			return { action: "continue" };
		});
	};
	const registry = await loadWithUi([extension]);
	assert.equal(registry.ui.getFlag("verbose"), false);
	assert.equal(registry.ui.getFlag("label"), undefined);
	registry.ui.setFlagValues({ verbose: true, label: "x" });
	assert.equal(registry.ui.getFlag("verbose"), true);
	assert.equal(registry.ui.getFlag("label"), "x");
	await registry.runInput("hi", { messages: [] });
	assert.equal(flagAtRuntime, true);
});

test("project_trust: first decisive handler wins", async () => {
	const undecided: UiExtension = (api) => {
		api.on("project_trust", () => ({ trusted: "undecided" }));
	};
	const decisive: UiExtension = (api) => {
		api.on("project_trust", (event) => ({ trusted: event.cwd.includes("safe") ? "yes" : "no", remember: true }));
	};
	const registry = await loadWithUi([undecided, decisive]);
	assert.deepEqual(await registry.ui.runProjectTrust("/safe/project", { messages: [] }), {
		trusted: "yes",
		remember: true,
	});
	assert.deepEqual(await registry.ui.runProjectTrust("/evil/project", { messages: [] }), {
		trusted: "no",
		remember: true,
	});
	const empty = await loadWithUi([]);
	assert.deepEqual(await empty.ui.runProjectTrust("/x", { messages: [] }), { trusted: "undecided" });
});

// P79 (D79): thinking_level_select is this package's host event (a kernel event until P78). The case
// moved from packages/kernel/test/extensions.test.ts; the assertions are as they were, the registry
// is loaded with the points and the UiHost runs the handlers.
test("thinking_level_select handlers can rewrite, cancel, and observe after selection", async () => {
	const seen: string[] = [];
	const extension: UiExtension = (api) => {
		api.on("thinking_level_select", (event) => {
			seen.push(
				`${event.phase}:${event.currentLevel ?? "default"}:${event.requestedLevel ?? "default"}:${event.selectedLevel ?? "default"}`,
			);
			if (event.phase === "after") return undefined;
			if (event.requestedLevel === "xhigh") return { cancel: true, reason: "too expensive" };
			return { level: event.selectedLevel === "low" ? "medium" : event.selectedLevel };
		});
		api.on("thinking_level_select", (event) => {
			seen.push(`second:${event.phase}:${event.selectedLevel ?? "default"}`);
			return undefined;
		});
	};

	const registry = await loadWithUi([extension]);
	const ctx = { messages: [], capabilities: { platform: fakePlatform([]) } };
	const rewritten = await registry.ui.runThinkingLevelSelectBefore(
		{ currentLevel: undefined, requestedLevel: "low" },
		ctx,
	);
	await registry.ui.notifyThinkingLevelSelected(
		{
			previousLevel: undefined,
			requestedLevel: "low",
			selectedLevel: rewritten.level,
		},
		ctx,
	);
	const blocked = await registry.ui.runThinkingLevelSelectBefore(
		{ currentLevel: "medium", requestedLevel: "xhigh" },
		ctx,
	);

	assert.deepEqual(rewritten, { level: "medium" });
	assert.deepEqual(blocked, { cancel: true, reason: "too expensive", level: "xhigh" });
	assert.deepEqual(seen, [
		"before:default:low:low",
		"second:before:medium",
		"after:default:low:medium",
		"second:after:medium",
		"before:medium:xhigh:xhigh",
	]);
});

test("thinking_level_select is the host's: defined with its points, unowned without them", async () => {
	assert.ok((UI_HOST_EVENTS as readonly string[]).includes("thinking_level_select"));
	const subscriber: Extension = (api) => {
		api.on("thinking_level_select", () => ({ cancel: true }));
	};
	const withPoints = await loadWithUi([subscriber]);
	assert.equal(withPoints.eventOwner("thinking_level_select"), "host");
	assert.deepEqual(withPoints.undefinedEvents(), []);

	const bare = await ExtensionRegistry.load([subscriber]);
	assert.deepEqual(bare.undefinedEvents(), ["thinking_level_select"]);
	// A UiHost no registry was loaded with runs no handlers: the level goes through as requested.
	assert.deepEqual(await createUiHost().runThinkingLevelSelectBefore({ requestedLevel: "high" }, ctx), {
		level: "high",
	});
});

test("a setup that throws is rolled back entirely and the next extension still loads", async () => {
	let failedApi!: ExtensionAPI<UiHostApi>;
	const seen: string[] = [];
	const registry = await loadWithUi([
		{
			name: "guard.ts",
			factory: (api) => {
				failedApi = api;
				api.registerTool(tool("half"));
				api.on("tool_call", () => {
					seen.push("guard");
					return undefined;
				});
				api.registerFlag("guard-mode", { type: "string" });
				throw new Error("guard misconfigured");
			},
		},
		(api) => {
			api.registerTool(tool("ok"));
		},
	]);
	assert.deepEqual([...registry.tools.keys()], ["ok"]);
	assert.equal(registry.ui.flags.size, 0);
	assert.deepEqual(
		registry.loadErrors.map((failure) => `${failure.extension}: ${failure.error.message}`),
		["guard.ts: guard misconfigured"],
	);
	await registry.runToolCall({ type: "tool_call", toolCallId: "1", toolName: "ok", input: {} }, ctx);
	assert.deepEqual(seen, [], "the failed extension's handler is gone");
	assert.throws(() => failedApi.registerTool(tool("late")), isStale);
});

test("same-name tools and flags keep the first registration; later commands get a number (P122)", async () => {
	const registry = await loadWithUi([
		{
			name: "a.ts",
			factory: (api) => {
				api.registerTool(tool("dup"));
				api.registerFlag("mode", { type: "string", default: "a" });
				api.registerCommand("deploy", { description: "from a", handler: () => "a" });
			},
		},
		{
			name: "b.ts",
			factory: (api) => {
				api.registerTool({ ...tool("dup"), description: "from b" });
				api.registerFlag("mode", { type: "string", default: "b" });
				api.registerCommand("deploy", { description: "from b", handler: () => "b" });
			},
		},
	]);
	assert.equal(registry.tools.get("dup")?.description, "dup");
	assert.equal(registry.ui.getFlag("mode"), "a");
	assert.deepEqual(registry.warnings, [
		'Tool "dup" conflicts with a.ts',
		'Flag "--mode" conflicts with a.ts',
		'Command "/deploy" conflicts with a.ts; it is registered under a numbered name',
	]);
	assert.deepEqual([...registry.ui.commands.keys()], ["deploy", "deploy:1"]);
	assert.equal(registry.ui.commands.get("deploy:1")?.description, "from b");
	assert.equal(registry.loadErrors.length, 0);
});

test("malformed registrations fail that extension's load with pi's messages", async () => {
	const registry = await loadWithUi([
		{ name: "flag.ts", factory: (api) => api.registerFlag("n", { type: "boolean", default: "yes" as never }) },
		{
			name: "cmd.ts",
			factory: (api) => api.registerCommand("go", { description: "no handler" } as never),
		},
		{ name: "noname.ts", factory: (api) => api.registerCommand("", { description: "x", handler: () => "" }) },
	]);
	assert.deepEqual(
		registry.loadErrors.map((failure) => failure.error.message),
		[
			'Invalid default for flag "n": expected boolean, got string',
			'Command "/go" registered by extension "cmd.ts" must define handler().',
			'Command registered by extension "noname.ts" must have a non-empty string name. Use api.registerCommand("name", { description, handler }).',
		],
	);
	assert.equal(registry.ui.commands.size, 0);
});

test("user_bash fails closed: a throwing handler or a malformed result cancels the command", async () => {
	const results: unknown[] = [];
	for (const handler of [
		() => {
			throw new Error("policy service down");
		},
		() => true,
		() => ({ command: 42 }),
	]) {
		const registry = await loadWithUi([
			(api) => {
				api.on("user_bash", handler as never);
			},
		]);
		const decision = await registry.ui.runUserBash({ command: "ls", recordInContext: true, cwd: "/repo" }, ctx);
		results.push([decision.cancel, decision.reason]);
	}
	assert.deepEqual(results, [
		[true, "user_bash handler failed: policy service down"],
		[true, "user_bash handler returned an invalid result"],
		[true, "user_bash handler returned an invalid result"],
	]);
});

test("user_bash handlers see cwd; undefined continues", async () => {
	const seen: string[] = [];
	const registry = await loadWithUi([
		(api) => {
			api.on("user_bash", (event) => {
				seen.push(event.cwd);
				return undefined;
			});
		},
	]);
	const decision = await registry.ui.runUserBash({ command: "ls", recordInContext: true, cwd: "/repo" }, ctx);
	assert.deepEqual(seen, ["/repo"]);
	assert.equal(decision.cancel, undefined);
});

describe("P40d: ui_prompt_start / ui_prompt_end (pi)", () => {
	it("an extension's prompt is bracketed by the two events; notify and approvals are not", async () => {
		const seen: string[] = [];
		const ui: UiCapability = {
			confirm: async () => {
				seen.push("confirm shown");
				return true;
			},
			input: async () => "typed",
			select: async (_title, options) => options[0],
			notify: () => seen.push("notified"),
			selectMany: async (_title, options) => options,
		};
		const registry = await loadWithUi([
			(api) => {
				api.on("ui_prompt_start", (event) => {
					seen.push(`start ${event.kind} ${event.title} ${event.reason}`);
				});
				api.on("ui_prompt_end", (event) => {
					seen.push(`end ${event.kind} ${event.title}`);
				});
				api.registerCommand("ask", {
					description: "ask",
					handler: async (_args, ctx) => {
						ctx.ui?.notify("hello");
						const sure = await ctx.ui?.confirm("Sure?");
						const many = await ctx.ui?.selectMany?.("Pick", ["a", "b"]);
						return `${sure} ${many?.join(",")}`;
					},
				});
			},
		]);
		const agent = new Agent(
			withCompat({
				config: { baseUrl: "https://fake.test/v1", model: "m" },
				extensions: registry,
				hostContext: hostUiContext(ui, registry.ui),
			}),
		);
		const result = await registry.ui.commands.get("ask")?.handler("", agent.extensionContext());
		assert.equal(result, "true a,b");
		assert.deepEqual(seen, [
			"notified",
			"start confirm Sure? ui_prompt",
			"confirm shown",
			"end confirm Sure?",
			"start select Pick ui_prompt",
			"end select Pick",
		]);
	});
});

describe("P40d: registerMarkdownTransformer (pi)", () => {
	it("one per extension, a later call replaces it, in load order", async () => {
		const registry = await loadWithUi([
			(api) => {
				api.registerMarkdownTransformer((text) => `${text} first`);
				api.registerMarkdownTransformer((text) => `${text} A`);
			},
			(api) => api.registerMarkdownTransformer((text, context) => `${text} B:${context.messageType}`),
		]);
		const transformers = registry.ui.markdownTransformers();
		assert.equal(transformers.length, 2);
		const context = { messageType: "assistant" as const, isStreaming: false, availableWidth: 80 };
		assert.equal(
			transformers.reduce((text, transform) => transform(text, context), "x"),
			"x A B:assistant",
		);
	});
});

describe("P77b: hostUiContext", () => {
	const plain: UiCapability = {
		confirm: async () => true,
		input: async () => undefined,
		select: async () => undefined,
		notify: () => undefined,
		form: async () => undefined,
	};

	it("without a UiHost, or with one nobody listens on, extensions get the ui itself", async () => {
		const registry = await loadWithUi([]);
		const ctx = { messages: [] };
		assert.equal(hostUiContext(plain)(() => ctx).ui, plain);
		assert.equal(hostUiContext(plain, registry.ui)(() => ctx).ui, plain, "no ui_prompt handlers: unwrapped");
		assert.deepEqual(
			hostUiContext(undefined, registry.ui)(() => ctx),
			{},
			"no ui: no member",
		);
	});

	it("wraps only the ui extensions get: the prompt's context is the one the member was built for (was the kernel's decorateUi)", async () => {
		const seen: string[] = [];
		const ui: UiCapability = {
			...plain,
			confirm: async (title) => {
				seen.push(`confirm ${title}`);
				return true;
			},
		};
		const registry = await loadWithUi([
			(api) => {
				api.on("ui_prompt_start", (event, ctx) => {
					seen.push(`start ${event.title} ${(ctx as { marker?: string }).marker}`);
				});
				api.registerCommand("ask", {
					description: "ask",
					handler: async (_args, context) => String(await context.ui?.confirm("From extension?")),
				});
			},
		]);
		const agent = new Agent(
			withCompat({
				config: { baseUrl: "https://fake.test/v1", model: "m" },
				platform: fakePlatform([]),
				extensions: registry,
				hostContext: (ctx) => ({ ...hostUiContext(ui, registry.ui)(ctx), marker: "this agent" }),
			}),
		);
		assert.equal(await registry.ui.commands.get("ask")?.handler("", agent.extensionContext()), "true");
		assert.deepEqual(seen, ["start From extension? this agent", "confirm From extension?"]);
	});
});
