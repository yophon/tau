// P99: /reload in the hub switches extensions only while the session is idle. The candidate loads
// beside the extensions in use; one that fails is discarded and the old ones never notice (no
// shutdown, their `@` completion kept: technical debt 49). A switch shuts the old ones down, starts
// the new ones, then disposes the old registry (its resources released, its api stale). A new one
// that fails to start brings the old ones back with their completion.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { type HostUi, hostUiContext, uiHostOf } from "@yophon/tau-host-ext";
import {
	Agent,
	type AgentMessage,
	type ExtensionAPI,
	ExtensionRegistry,
	type Platform,
	type SessionRecorder,
	textResult,
} from "@yophon/tau-kernel";
import {
	createMemoryTransportPair,
	ERROR_CODES,
	type JsonRpcError,
	type ServerNotification,
	TauClient,
} from "@yophon/tau-protocol";
import { InMemorySessionRepo } from "@yophon/tau-sessions";
import { withCompat } from "../../kernel/test/compat.ts";
import { fakePlatform, makeSseResponse, textTurn } from "../../kernel/test/helpers.ts";
import { appendExtensions, loadExtensionRegistry, resolveExtensionFlags } from "../src/extension-loading.ts";
import { SessionHub } from "../src/server/hub.ts";
import type { HubHost, HubThread } from "../src/server/thread.ts";
import { type CliExtension, createUiHost } from "../src/ui-host.ts";
import type { ReloadCandidate, Workspace, WorkspaceSpec } from "../src/workspace.ts";
import { installPermissions, withMode } from "./agent-mode.ts";

type Scripted = Parameters<typeof fakePlatform>[0][number];

/** What one extension instance saw: its session events and its disposal. */
interface Probe {
	log: string[];
	api?: ExtensionAPI;
}

/**
 * An extension like ext-mcp-http's `@` mentions: it adds its completion once per host ui, a tool,
 * and a resource it releases on dispose (P95 api.onDispose).
 */
function probeExtension(name: string, probe: Probe, options: { failStart?: boolean; failDispose?: boolean } = {}) {
	const completing = new WeakSet<object>();
	const extension: CliExtension = (api) => {
		probe.api = api as unknown as ExtensionAPI;
		api.registerTool({
			name: `${name}_tool`,
			description: name,
			parameters: { type: "object", properties: {} },
			execute: async () => textResult(name),
		});
		api.on("session_start", (event, ctx) => {
			probe.log.push(`start:${event.reason}`);
			if (options.failStart) throw new Error(`${name} cannot start`);
			const ui = ctx.ui as HostUi | undefined;
			if (ui?.addAutocompleteProvider && !completing.has(ui)) {
				completing.add(ui);
				ui.addAutocompleteProvider((current) => ({
					getSuggestions: async (lines, line, col, opts) =>
						lines[line]?.startsWith("@")
							? { items: [{ value: `@${name}`, label: name }], prefix: "@" }
							: current.getSuggestions(lines, line, col, opts),
					applyCompletion: (...args) => current.applyCompletion(...args),
				}));
			}
		});
		api.on("session_shutdown", () => {
			probe.log.push("shutdown");
		});
		api.onDispose(() => {
			probe.log.push("disposed");
			if (options.failDispose) throw new Error(`${name} socket stuck`);
		}, `${name} connection`);
	};
	return extension;
}

/**
 * A hub whose workspace starts with `initial` and whose next /reload calls `next`. `isolate`: a
 * resident server's sessions keep their model, which the switch picks again (keepModel); with
 * `failSwitch` that fails after the old extensions shut down.
 */
function testHost(initial: CliExtension[], responses: Scripted[] = [], isolate = false) {
	const platform: Platform = fakePlatform(responses);
	const repo = new InMemorySessionRepo(platform, "/work");
	const control: {
		next: () => Promise<CliExtension[]>;
		/** buildAgent throws for the candidate's registry. */
		failBuild?: boolean;
		/** The model table throws (keepModel, inside the switch). */
		failSwitch?: boolean;
		commits: number;
		discards: number;
	} = { next: async () => [], commits: 0, discards: 0 };
	const host: HubHost = {
		cwd: "/work",
		modelDisplay: () => "mock-model",
		modelChoices: ["mock-model"],
		...(isolate
			? {
					isolateModels: true,
					resolveModelSwitch: (requested: string) => {
						if (control.failSwitch) throw new Error("the model table cannot be read");
						return { error: `No model ${requested}` };
					},
				}
			: {}),
		openWorkspace: async (spec: WorkspaceSpec) => {
			const load = async (extensions: CliExtension[]) =>
				installPermissions(await ExtensionRegistry.load(extensions, { host: createUiHost().points }), spec.onApproval);
			const extensions = await load(initial);
			const buildAgent = (
				messages: AgentMessage[] | undefined,
				session: SessionRecorder | undefined,
				registry: ExtensionRegistry,
			) => {
				if (control.failBuild && registry !== extensions) throw new Error("agent cannot be built");
				return withMode(
					"supervised",
					registry,
					() =>
						new Agent(
							withCompat({
								config: { baseUrl: "http://mock/v1", apiKey: "k", model: "mock-model" },
								platform,
								extensions: registry,
								hostContext: hostUiContext(spec.ui, uiHostOf(registry)),
								...(messages ? { initialMessages: messages } : {}),
								...(session ? { session } : {}),
							}),
						),
				);
			};
			const workspace = {
				cwd: spec.cwd,
				extensions,
				sessionRepo: repo,
				shell: { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
				setPermissionMode: () => undefined,
				buildAgent,
				prepareReload: async (): Promise<ReloadCandidate> => {
					const registry = await load(await control.next());
					return {
						registry,
						commit: () => {
							control.commits++;
						},
						discard: async () => {
							control.discards++;
							await registry.dispose();
						},
					};
				},
				consumeReload: () => false,
			};
			return workspace as unknown as Workspace;
		},
	};
	return { host, control };
}

let hubs: SessionHub[] = [];
afterEach(async () => {
	for (const hub of hubs) await hub.close();
	hubs = [];
});

async function open(host: HubHost) {
	const hub = new SessionHub(host, { version: "test" });
	hubs.push(hub);
	const [clientEnd, serverEnd] = createMemoryTransportPair();
	hub.connect(serverEnd);
	const client = new TauClient(clientEnd, { name: "tui" });
	const events: ServerNotification[] = [];
	client.on("*", (params, method) => events.push({ method, params } as ServerNotification));
	await client.initialize({ nativeEvents: true, width: 100 });
	const { thread: info } = await client.startThread();
	const thread = hub.loadedThreads.find((candidate) => candidate.id === info.id) as HubThread;
	return { client, events, thread, threadId: info.id };
}

async function until(test: () => boolean, what: string, ms = 3000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!test()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

async function rejects(promise: Promise<unknown>, code: number): Promise<JsonRpcError> {
	try {
		await promise;
	} catch (error) {
		assert.equal((error as JsonRpcError).code, code, (error as Error).message);
		return error as JsonRpcError;
	}
	throw new Error(`expected an error with code ${code}`);
}

const of = <M extends ServerNotification["method"]>(events: ServerNotification[], method: M) =>
	events.filter((event): event is Extract<ServerNotification, { method: M }> => event.method === method);

const mention = (thread: HubThread) => thread.completion(["@"], 0, 1);

describe("P99 idle reload: a failed candidate", () => {
	it("leaves the extensions in use untouched: no shutdown, completion kept (debt 49), candidate released", async () => {
		const old: Probe = { log: [] };
		const next: Probe = { log: [] };
		const { host, control } = testHost([probeExtension("old", old)]);
		const { client, thread, threadId } = await open(host);
		assert.equal(thread.autocompleteProviderCount, 1);

		// A required extension failed while loading: prepareReload throws, nothing was committed.
		control.next = async () => {
			throw new Error("The hooks extension failed to load");
		};
		const refused = await rejects(client.call("thread/reload", { threadId }), ERROR_CODES.internalError);
		assert.match(refused.message, /Reload failed: The hooks extension failed to load/);

		// The candidate loaded but its agent could not be built: it is discarded, the old ones go on.
		control.next = async () => [probeExtension("next", next)];
		control.failBuild = true;
		await rejects(client.call("thread/reload", { threadId }), ERROR_CODES.internalError);
		assert.equal(control.commits, 1);
		assert.equal(control.discards, 1);
		assert.deepEqual(next.log, ["disposed"], "the candidate's resources are released, it never started");

		assert.deepEqual(old.log, ["start:startup"], "the old extensions are never shut down");
		assert.equal(thread.autocompleteProviderCount, 1);
		assert.deepEqual((await mention(thread))?.items[0]?.value, "@old");
		assert.equal(thread.state().extensionsVersion, 0);
		assert.ok(
			old.api?.getAllTools().some((tool) => tool.name === "old_tool"),
			"the old api still works",
		);
	});
});

describe("P99 idle reload: the switch", () => {
	it("shuts the old ones down, starts the new ones, disposes the old registry and revokes its api", async () => {
		const old: Probe = { log: [] };
		const next: Probe = { log: [] };
		const { host, control } = testHost([probeExtension("old", old, { failDispose: true })]);
		const { client, events, thread, threadId } = await open(host);
		control.next = async () => [probeExtension("next", next)];

		await client.call("thread/reload", { threadId });
		assert.deepEqual(old.log, ["start:startup", "shutdown", "disposed"]);
		assert.deepEqual(next.log, ["start:reload"]);
		assert.equal(control.commits, 1);
		assert.equal(control.discards, 0);
		const state = thread.state();
		assert.equal(state.extensionsVersion, 1);
		assert.equal(state.lastSessionStart, "reload");
		// One provider, the new one's: the old one went with the reset.
		assert.equal(thread.autocompleteProviderCount, 1);
		assert.equal((await mention(thread))?.items[0]?.value, "@next");
		// Revoked: the old tool is gone from the agent, the old api is stale.
		const tools = thread.session.agent.getAllTools().map((tool) => tool.name);
		assert.ok(tools.includes("next_tool") && !tools.includes("old_tool"), tools.join(","));
		assert.throws(() => old.api?.getAllTools(), /stale|invalidated|no longer/i);
		// A cleanup that failed is reported, not taken for a release, and does not undo the switch.
		await until(
			() => of(events, "thread/notice").some((event) => /socket stuck/.test(event.params.text)),
			"the cleanup failure",
		);
	});

	it("reports a new extension whose session_start throws; the switch stands (HF-12)", async () => {
		const old: Probe = { log: [] };
		const next: Probe = { log: [] };
		const { host, control } = testHost([probeExtension("old", old)]);
		const { client, events, thread, threadId } = await open(host);
		control.next = async () => [probeExtension("next", next, { failStart: true })];

		await client.call("thread/reload", { threadId });
		assert.deepEqual(next.log, ["start:reload"]);
		assert.deepEqual(old.log, ["start:startup", "shutdown", "disposed"]);
		assert.equal(thread.state().extensionsVersion, 1);
		await until(
			() => of(events, "thread/notice").some((event) => /next cannot start/.test(event.params.text)),
			"the start failure",
		);
	});

	it("brings the old ones back, completion included, when the switch fails after they shut down", async () => {
		const old: Probe = { log: [] };
		const next: Probe = { log: [] };
		const { host, control } = testHost([probeExtension("old", old)], [], true);
		const { client, thread, threadId } = await open(host);
		const before = thread.session.agent;
		control.next = async () => [probeExtension("next", next)];
		control.failSwitch = true;

		const failed = await rejects(client.call("thread/reload", { threadId }), ERROR_CODES.internalError);
		assert.match(failed.message, /the model table cannot be read/);
		assert.deepEqual(old.log, ["start:startup", "shutdown", "start:resume"]);
		assert.deepEqual(next.log, ["disposed"], "the candidate never started and is released");
		assert.equal(control.discards, 1);
		assert.equal(thread.session.agent, before);
		assert.equal(thread.session.extensions, thread.workspace.extensions);
		// Debt 49: the old extension added its `@` completion once per ui and does not add it again.
		assert.equal(thread.autocompleteProviderCount, 1);
		assert.equal((await mention(thread))?.items[0]?.value, "@old");
		assert.equal(thread.state().extensionsVersion, 0);
	});
});

describe("P99 idle reload: mutual exclusion", () => {
	it("refuses while a turn runs; prompts the extensions submit during the reload wait for it", async () => {
		const old: Probe = { log: [] };
		const next: Probe = { log: [] };
		let releaseLoad = (): void => undefined;
		let releaseTurn = (): void => undefined;
		const turnGate = new Promise<void>((resolve) => {
			releaseTurn = resolve;
		});
		const { host, control } = testHost(
			[probeExtension("old", old)],
			[
				async () => {
					await turnGate;
					return makeSseResponse(textTurn("first"));
				},
				makeSseResponse(textTurn("after reload")),
			],
		);
		const { client, events, thread, threadId } = await open(host);

		// While a turn runs, the reload is refused as busy (the job slot).
		await client.startTurn(threadId, "hello");
		await until(() => thread.busy, "the turn");
		await rejects(client.call("thread/reload", { threadId }), ERROR_CODES.busy);
		releaseTurn();
		await until(() => of(events, "turn/completed").length === 1, "the first turn");

		control.next = async () => {
			// Mid-reload: an old extension submits a prompt; it must not start on the agent being replaced.
			old.api?.sendUserMessage("from the old extension");
			await new Promise<void>((resolve) => {
				releaseLoad = resolve;
			});
			return [probeExtension("next", next)];
		};
		const reloading = client.call("thread/reload", { threadId });
		await until(() => old.log.length === 1 && thread.busy, "the reload job");
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(of(events, "turn/started").length, 1, "no run starts while the reload prepares");
		assert.equal(thread.session.isRunning, false);
		releaseLoad();
		await reloading;
		await until(() => of(events, "turn/completed").length === 2, "the held prompt");
		const messages = thread.session.agent.messages;
		assert.ok(
			messages.some((message) => message.role === "user" && JSON.stringify(message.content).includes("old extension")),
			"the held prompt ran on the agent in use after the switch",
		);
		const taskEnd = events.findIndex((event) => event.method === "thread/task/ended");
		const secondTurn = events.findIndex(
			(event, index) => event.method === "turn/started" && index > events.indexOf(of(events, "turn/started")[0]),
		);
		assert.ok(taskEnd >= 0 && secondTurn > taskEnd, "the held prompt starts after the reload job ended");
	});
});

describe("P99 loading: required and optional extensions, serial appends", () => {
	it("a required extension that fails stops the load and releases what loaded; a user one is skipped", async () => {
		const home = await mkdtemp(join(tmpdir(), "tau-p99-home-"));
		const cwd = await mkdtemp(join(tmpdir(), "tau-p99-cwd-"));
		const previousHome = process.env.HOME;
		process.env.HOME = home;
		try {
			const released: string[] = [];
			const ok: CliExtension = (api) => {
				api.onDispose(() => {
					released.push("ok");
				});
			};
			const broken: CliExtension = () => {
				throw new Error("cannot set up");
			};
			await assert.rejects(
				loadExtensionRegistry(cwd, undefined, [ok, broken], false),
				/Required extension cli:host:1 failed: cannot set up/,
			);
			assert.deepEqual(released, ["ok"], "what the failed load set up is released");

			// A user extension (~/.tau/extensions) that fails is reported and skipped; the load goes on.
			await mkdir(join(home, ".tau", "extensions"), { recursive: true });
			await writeFile(
				join(home, ".tau", "extensions", "bad.ts"),
				'export default function bad() { throw new Error("user bug"); }\n',
			);
			const loaded = await loadExtensionRegistry(cwd, undefined, [ok], false);
			assert.deepEqual(
				loaded.registry.loadErrors.map(({ error }) => error.message),
				["user bug"],
			);
			await loaded.registry.dispose();
		} finally {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
			await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
			await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		}
	});

	it("an obsolete extension flag rejects the candidate without exiting the host", async () => {
		const registry = await ExtensionRegistry.load([] as CliExtension[], { host: createUiHost().points });
		assert.throws(() => resolveExtensionFlags(registry, ["--removed-flag"]), /Unknown option: --removed-flag/);
		await registry.dispose();
	});

	it("host appends to one registry run one after another instead of meeting a busy registry", async () => {
		const registry = await ExtensionRegistry.load([] as CliExtension[], { host: createUiHost().points });
		const order: string[] = [];
		let open = (): void => undefined;
		const gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		const slow: CliExtension = async () => {
			order.push("slow:start");
			await gate;
			order.push("slow:end");
		};
		const fast: CliExtension = () => {
			order.push("fast");
		};
		const first = appendExtensions(registry, [slow]);
		const second = appendExtensions(registry, [fast]);
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.deepEqual(order, ["slow:start"]);
		open();
		const results = await Promise.all([first, second]);
		assert.deepEqual(order, ["slow:start", "slow:end", "fast"]);
		assert.deepEqual(
			results.map((result) => result.errors.length),
			[0, 0],
		);
	});
});
