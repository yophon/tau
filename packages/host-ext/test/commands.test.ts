// Slash commands (P78, D78): moved from the kernel with their tests — sendUserMessage's
// expandPromptTemplates (packages/kernel/test/base64-and-sse-fields.test.ts) is runCommandText, the command table and
// commandPromptContent (p44.test.ts), getCommands (registry.test.ts). The assertions are as they
// were; the registry is loaded with createUiHost().points, a command's text reaches ctx.ui.notify
// (the kernel's commandOutput host action in P77b, ui.notify before). New: UiHost.runCommand, the one
// dispatch the hosts share, and runCommandText's edges.
import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import {
	Agent,
	type ChatStreamEvent,
	type ChatTransport,
	type Extension,
	type ExtensionAPI,
	ExtensionRegistry,
	emptyUsage,
	type InlineExtension,
	userContentText,
} from "@yophon/tau-kernel";
import { withCompat } from "../../kernel/test/compat.ts";
import { fakePlatform, makeSseResponse, textTurn, toolCallTurn } from "../../kernel/test/helpers.ts";
import {
	type CommandOutcome,
	commandPromptContent,
	createUiHost,
	hostUiContext,
	type UiCapability,
	type UiHost,
	type UiHostApi,
} from "../src/index.ts";

const CONFIG = { baseUrl: "https://fake.test/v1", apiKey: "test-key", model: "fake-model", stallTimeoutMs: 0 };

async function loadWithUi(
	extensions: (Extension<UiHostApi> | InlineExtension<UiHostApi>)[],
): Promise<ExtensionRegistry<UiHostApi> & { ui: UiHost }> {
	const host = createUiHost();
	const registry = await ExtensionRegistry.load<UiHostApi>(extensions, { host: host.points });
	return Object.assign(registry, { ui: host });
}

/** A ui that records its notices (the rest is never asked here). */
function noticeUi(notices: string[]): UiCapability {
	return {
		confirm: async () => false,
		select: async () => undefined,
		input: async () => undefined,
		notify: (message, level) => void notices.push(`${level ?? "info"}: ${message}`),
	};
}

function scripted(): ChatTransport {
	return () =>
		(async function* (): AsyncGenerator<ChatStreamEvent> {
			yield {
				type: "response_end",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "ok" }],
					api: "x",
					provider: "x",
					model: "m",
					usage: emptyUsage(),
					stopReason: "stop",
					timestamp: 1,
				},
			};
		})();
}

const settle = async () => {
	for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

test("runCommandText runs the extension command it names (pi 0.84.2's expandPromptTemplates)", async () => {
	const submitted: string[] = [];
	const notices: string[] = [];
	const ran: string[] = [];
	let api!: ExtensionAPI<UiHostApi>;
	const registry = await loadWithUi([
		(extensionApi) => {
			api = extensionApi;
			extensionApi.registerCommand("review", {
				description: "a prompt template",
				handler: (args) => ({ action: "prompt", text: `Review this carefully: ${args}` }),
			});
			extensionApi.registerCommand("skill:lint", {
				description: "a skill",
				hidden: true,
				handler: (args) => ({ action: "prompt", text: `<skill lint>${args}` }),
			});
			extensionApi.registerCommand("count", {
				description: "a command with output",
				handler: (args) => {
					ran.push(args);
					return `counted ${args}`;
				},
			});
		},
	]);
	registry.attachHostActions({ submitPrompt: (content) => submitted.push(userContentText(content)) });
	const agent = new Agent(
		withCompat({
			config: CONFIG,
			platform: fakePlatform([]),
			extensions: registry,
			// The command's text reaches the host's ui (P77b: commandOutput; ui.notify before).
			hostContext: hostUiContext(noticeUi(notices), registry.ui),
		}),
	);
	assert.ok(agent);
	const send = (text: string, expand: boolean) => {
		if (!(expand && api.runCommandText(text))) api.sendUserMessage(text);
	};
	send("/review src/a.ts", true);
	send("/skill:lint  strict", true);
	send("/count 3", true);
	send("/nope keep me", true);
	send("/review not expanded", false);
	await settle();
	assert.deepEqual(submitted.sort(), [
		"/nope keep me",
		"/review not expanded",
		"<skill lint>strict",
		"Review this carefully: src/a.ts",
	]);
	assert.deepEqual(ran, ["3"]);
	assert.deepEqual(notices, ["info: counted 3"]);
});

test("runCommandText queues the command's prompt mid-run", async () => {
	const registry = await loadWithUi([
		(api) => {
			api.registerCommand("note", {
				description: "template",
				handler: (args) => ({ action: "prompt", text: `expanded ${args}` }),
			});
			api.on("tool_execution_start", () => {
				if (!api.runCommandText("/note mid-run", { deliverAs: "steer" })) api.sendUserMessage("/note mid-run");
			});
		},
	]);
	const echo = {
		name: "echo",
		description: "echo",
		parameters: { type: "object", properties: {} },
		execute: async () => {
			await new Promise((resolve) => setTimeout(resolve, 5));
			return { content: [{ type: "text" as const, text: "done" }] };
		},
	};
	const requests: { messages?: { role: string; content: string | null }[] }[] = [];
	const agent = new Agent(
		withCompat({
			config: CONFIG,
			platform: fakePlatform([makeSseResponse(toolCallTurn("echo", {})), makeSseResponse(textTurn("ok"))], requests),
			tools: [echo],
			extensions: registry,
		}),
	);
	for await (const _event of agent.prompt("go")) {
		// drain
	}
	const wire = (requests[1]?.messages ?? []).map((m) => `${m.role}:${m.content ?? ""}`);
	assert.ok(wire.includes("user:expanded mid-run"), JSON.stringify(wire));
});

test("the same extension registering a command name again replaces it; another extension's gets a suffix", async () => {
	const registry = await loadWithUi([
		(api) => {
			api.registerCommand("p", { description: "first", handler: () => "1" });
			api.registerCommand("p", { description: "second", hidden: true, handler: () => "2" });
		},
		(api) => {
			api.registerCommand("p", { description: "other", handler: () => "3" });
		},
	]);
	assert.deepEqual([...registry.ui.commands.keys()].sort(), ["p", "p:1"]);
	assert.equal(registry.ui.commands.get("p")?.description, "second");
	assert.equal(registry.ui.commands.get("p")?.hidden, true);
	assert.equal(registry.ui.commands.get("p:1")?.description, "other");
	assert.equal(registry.warnings.length, 1, "replacing one's own command is no conflict");
});

test("a command prompt with images becomes text followed by the images", () => {
	assert.equal(commandPromptContent({ text: "hi" }), "hi");
	assert.deepEqual(
		commandPromptContent({ text: "hi", images: [{ type: "image", data: "AA", mimeType: "image/png" }] }),
		[
			{ type: "text", text: "hi" },
			{ type: "image", data: "AA", mimeType: "image/png" },
		],
	);
});

test("getCommands mirrors pi", async () => {
	let api!: ExtensionAPI<UiHostApi>;
	await loadWithUi([
		{
			name: "cmds.ts",
			factory: (extensionApi) => {
				api = extensionApi;
				extensionApi.registerCommand("hello", { description: "say hi", handler: () => "hi" });
			},
		},
	]);
	assert.deepEqual(api.getCommands(), [{ name: "hello", description: "say hi", source: "cmds.ts" }]);
});

describe("P78: UiHost.runCommand", () => {
	async function commands(prompts: string[] = []) {
		const registry = await loadWithUi([
			{
				name: "cmds.ts",
				factory: (api) => {
					api.registerCommand("text", { description: "text", handler: (args) => `said ${args}` });
					api.registerCommand("ask", {
						description: "prompt",
						source: "prompt",
						handler: (args) => ({
							action: "prompt",
							text: `asked ${args}`,
							images: [{ type: "image", data: "AA", mimeType: "image/png" }],
						}),
					});
					api.registerCommand("quiet", { description: "nothing", handler: () => undefined });
					api.registerCommand("fail", {
						description: "throws",
						handler: () => {
							throw new Error("handler failed");
						},
					});
					api.on("command_prompt", (event) => {
						prompts.push(`${event.command} ${event.args} ${event.source} ${event.text}`);
						return event.args === "stop" ? { cancel: true, reason: "stopped" } : undefined;
					});
				},
			},
		]);
		const agent = new Agent({ model: { id: "m" }, transport: scripted(), extensions: registry });
		return { host: registry.ui, ctx: agent.extensionContext() };
	}
	const image = { type: "image" as const, data: "BB", mimeType: "image/png" };

	it("comes to one of five outcomes; a handler's error is thrown", async () => {
		const { host, ctx } = await commands();
		const outcomes: CommandOutcome[] = [
			await host.runCommand("missing", "", ctx),
			await host.runCommand("text", "hi", ctx),
			await host.runCommand("ask", "it", ctx, { images: [image] }),
			await host.runCommand("ask", "stop", ctx, { typed: true }),
			await host.runCommand("quiet", "", ctx),
		];
		assert.deepEqual(outcomes, [
			{ kind: "unknown" },
			{ kind: "output", text: "said hi" },
			{
				kind: "prompt",
				content: [{ type: "text", text: "asked it" }, { type: "image", data: "AA", mimeType: "image/png" }, image],
			},
			{ kind: "blocked", reason: "stopped" },
			{ kind: "done" },
		]);
		await assert.rejects(host.runCommand("fail", "", ctx), /handler failed/);
	});

	it("command_prompt runs for typed commands only (P44), after afterHandler", async () => {
		const prompts: string[] = [];
		const { host, ctx } = await commands(prompts);
		const order: string[] = [];
		await host.runCommand("ask", "typed", ctx, { typed: true, afterHandler: () => void order.push("after") });
		order.push(...prompts);
		await host.runCommand("ask", "sent", ctx);
		assert.deepEqual(order, ["after", "ask typed prompt asked typed"]);
		assert.deepEqual(prompts, ["ask typed prompt asked typed"]);
	});
});

describe("P78: runCommandText", () => {
	it("a failing command is reported as send_user_message; images and deliverAs reach the prompt", async () => {
		const errors: string[] = [];
		const sent: unknown[] = [];
		let api!: ExtensionAPI<UiHostApi>;
		const registry = await loadWithUi([
			(extensionApi) => {
				api = extensionApi;
				extensionApi.registerCommand("fail", {
					description: "throws",
					handler: () => {
						throw new Error("nope");
					},
				});
				extensionApi.registerCommand("ask", {
					description: "prompt",
					handler: (args) => ({ action: "prompt", text: args }),
				});
			},
		]);
		registry.setErrorSink(({ event, error }) => errors.push(`${event}: ${error.message}`));
		new Agent({ model: { id: "m" }, transport: scripted(), extensions: registry });
		registry.attachHostActions({ sendUserMessage: (content, options) => sent.push({ content, options }) });
		const image = { type: "image" as const, data: "CC", mimeType: "image/png" };
		assert.equal(api.runCommandText("/fail"), true);
		assert.equal(api.runCommandText([{ type: "text", text: "/ask look" }, image], { deliverAs: "followUp" }), true);
		await settle();
		assert.deepEqual(errors, ["send_user_message: nope"]);
		assert.deepEqual(sent, [{ content: [{ type: "text", text: "look" }, image], options: { deliverAs: "followUp" } }]);
	});

	it("is false for text that names no command, and without an attached agent", async () => {
		let api!: ExtensionAPI<UiHostApi>;
		const registry = await loadWithUi([
			(extensionApi) => {
				api = extensionApi;
				extensionApi.registerCommand("ask", { description: "prompt", handler: () => "x" });
			},
		]);
		assert.equal(api.runCommandText("/ask"), false, "no agent: nothing to run it with");
		new Agent({ model: { id: "m" }, transport: scripted(), extensions: registry });
		assert.equal(api.runCommandText("ask"), false);
		assert.equal(api.runCommandText("/other"), false);
		assert.equal(api.runCommandText("/ask"), true);
	});
});
