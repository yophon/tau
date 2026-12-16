// P121: when the CLI clears the queues — the REPL after every run, the server's thread/clearQueue when
// the user takes queued input back — only the user's own messages leave; an extension's queued custom
// message is written into the session as it is, and the model sees it in the next run. Before, the
// REPL printed "[dropped queued message: [type]]" and the server dropped it without a word.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { afterEach, describe, it } from "node:test";
import { hostUiContext, uiHostOf } from "@yophon/tau-host-ext";
import {
	Agent,
	type AgentMessage,
	type Delivery,
	type Extension,
	ExtensionRegistry,
	type SessionRecorder,
} from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import { createMemoryTransportPair, type ServerNotification, TauClient } from "@yophon/tau-protocol";
import { InMemorySessionRepo } from "@yophon/tau-sessions";
import { withCompat } from "../../kernel/test/compat.ts";
import { fakePlatform, makeSseResponse, textTurn, toolCallTurn } from "../../kernel/test/helpers.ts";
import { runTurn } from "../src/modes/repl.ts";
import { SessionHub } from "../src/server/hub.ts";
import type { HubHost } from "../src/server/thread.ts";
import type { Readline } from "../src/util.ts";
import type { Workspace, WorkspaceSpec } from "../src/workspace.ts";
import { installPermissions, withMode } from "./agent-mode.ts";

const customs = (messages: readonly AgentMessage[]) =>
	messages.flatMap((message) => (message.role === "custom" ? [message.content] : []));

async function until(test: () => boolean, what: string, ms = 3000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!test()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

/** `promise`, or a failure once `ms` passed: every wait in these tests has a deadline. */
function within<T>(promise: Promise<T>, what: string, ms = 3000): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error(`Timed out waiting for ${what}`)), ms);
	});
	return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

describe("the REPL after a run", () => {
	it("drops the user's queued line and writes the extension's queued message for the next run", async (t) => {
		const written: string[] = [];
		t.mock.method(process.stdout, "write", (chunk: unknown) => {
			written.push(String(chunk));
			return true;
		});
		t.mock.method(process.stderr, "write", (chunk: unknown) => {
			written.push(String(chunk));
			return true;
		});
		const readline = new EventEmitter() as unknown as Readline;
		let delivery: Delivery | undefined;
		const registry = await ExtensionRegistry.load([
			(api) => {
				api.registerTool({
					name: "report",
					description: "",
					parameters: { type: "object", properties: {} },
					async execute(_args, _signal, _onUpdate, ctx) {
						// The user types a line, a background result arrives, then the run is stopped.
						readline.emit("line", "typed while running");
						delivery = ctx!.writer!.trySendMessage({ customType: "build_result", content: "build done" });
						await new Promise((resolve) => setTimeout(resolve, 10));
						ctx!.abort!();
						return { content: [{ type: "text", text: "ok" }] };
					},
				});
			},
		]);
		const transport = scriptedTransport([{ toolCalls: [{ name: "report" }] }, "next answer"]);
		const agent = new Agent({ model: { id: "m" }, transport, extensions: registry });
		await within(runTurn(agent, "go", readline), "the first run");
		assert.ok(delivery?.status === "queued");
		await within(delivery.recorded, "the message to be recorded");
		const output = written.join("");
		assert.match(output, /\[dropped queued message: typed while running\]/);
		assert.doesNotMatch(output, /dropped queued message: \[build_result\]/);
		assert.deepEqual(customs(agent.messages), ["build done"]);
		assert.equal(agent.hasQueuedMessages(), false);

		await within(runTurn(agent, "anything new?", readline), "the next run");
		const request = JSON.stringify(transport.requests.at(-1)?.messages);
		assert.match(request, /build done/, "the next run's model sees the message");
		assert.doesNotMatch(request, /typed while running/);
	});
});

describe("thread/clearQueue", () => {
	let hubs: SessionHub[] = [];
	afterEach(async () => {
		for (const hub of hubs) await hub.close();
		hubs = [];
	});

	/** A hub whose workspaces load `extensions` and share one scripted model, as hub-shared-session.test.ts. */
	function newHub(responses: Parameters<typeof fakePlatform>[0], extensions: Extension[]) {
		const requests: unknown[] = [];
		const platform = fakePlatform(responses, requests);
		const repo = new InMemorySessionRepo(platform, "/work");
		const host: HubHost = {
			cwd: "/work",
			modelDisplay: () => "mock-model",
			modelChoices: ["mock-model"],
			openWorkspace: async (spec: WorkspaceSpec) => {
				const registry = await installPermissions(await ExtensionRegistry.load(extensions), spec.onApproval);
				const workspace = {
					cwd: spec.cwd,
					extensions: registry,
					sessionRepo: repo,
					shell: { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
					setPermissionMode: () => undefined,
					buildAgent: (
						messages: AgentMessage[] | undefined,
						session: SessionRecorder | undefined,
						extensionRegistry: ExtensionRegistry,
					) =>
						withMode(
							"bypass",
							extensionRegistry,
							() =>
								new Agent(
									withCompat({
										config: { baseUrl: "http://mock/v1", apiKey: "k", model: "mock-model" },
										platform,
										extensions: extensionRegistry,
										hostContext: hostUiContext(spec.ui, uiHostOf(extensionRegistry)),
										...(messages ? { initialMessages: messages } : {}),
										...(session ? { session } : {}),
									}),
								),
						),
				};
				return workspace as unknown as Workspace;
			},
		};
		const hub = new SessionHub(host, { version: "test" });
		hubs.push(hub);
		return { hub, requests };
	}

	it("gives back only the user's messages; the extension's is written and the next run's model sees it", async () => {
		let delivery: Delivery | undefined;
		let toolRunning = false;
		const build: Extension = (api) => {
			api.registerTool({
				name: "report",
				description: "",
				parameters: { type: "object", properties: {} },
				async execute(_args, signal, _onUpdate, ctx) {
					delivery = ctx!.writer!.trySendMessage({ customType: "build_result", content: "build done" });
					toolRunning = true;
					await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
					return { content: [{ type: "text", text: "stopped" }] };
				},
			});
		};
		const { hub, requests } = newHub(
			[makeSseResponse(toolCallTurn("report", {})), makeSseResponse(textTurn("noted"))],
			[build],
		);
		const [clientEnd, serverEnd] = createMemoryTransportPair();
		hub.connect(serverEnd);
		const client = new TauClient(clientEnd, { name: "a" });
		const events: ServerNotification[] = [];
		client.on("*", (params, method) => events.push({ method, params } as ServerNotification));
		await client.initialize();
		const { thread } = await client.startThread();
		const completed = () => events.filter((event) => event.method === "turn/completed").length;

		await client.startTurn(thread.id, "go");
		await until(() => toolRunning, "the tool");
		await client.steer(thread.id, "typed while running");
		await client.interrupt(thread.id);
		await until(() => completed() === 1, "the interrupted turn");

		const taken = await client.call("thread/clearQueue", { threadId: thread.id });
		assert.deepEqual(taken, { steering: ["typed while running"], followUp: [] });
		assert.ok(delivery?.status === "queued");
		await within(delivery.recorded, "the message to be recorded");

		await client.startTurn(thread.id, "anything new?");
		await until(() => completed() === 2, "the next turn");
		const request = JSON.stringify(requests.at(-1));
		assert.match(request, /build done/, "the next run's model sees the message");
		assert.doesNotMatch(request, /typed while running/);
	});
});
