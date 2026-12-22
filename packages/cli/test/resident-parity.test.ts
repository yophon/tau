// P126: a session in the resident server behaves as one in the client's own process. The hub opens the
// CLI's real workspaces as `tau serve` does, on a scripted model: the client's name decides the tools and
// what the audit says; what loading has to report reaches the client; an import or a fork keeps the mode;
// turn/interrupt with a turnId touches that turn only; `!` commands follow the session into a worktree;
// a subagent's calls are audited as its own.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { defaultPlatform, type ExtensionContext, ExtensionRegistry } from "@yophon/tau-kernel";
import { type ScriptedReply, scriptedTransport } from "@yophon/tau-kernel/testing";
import { createMemoryTransportPair, type ServerNotification, TauClient } from "@yophon/tau-protocol";
import { parseArgs } from "../src/args.ts";
import { ApprovalLog, AuditLedger, type AuditRecord, createAuditExtension } from "../src/audit.ts";
import { ignoredOpening } from "../src/local-hub.ts";
import { SessionHub } from "../src/server/hub.ts";
import type { HubHost } from "../src/server/thread.ts";
import { openWorkspaceIn, type WorkspaceContext } from "../src/workspace.ts";

const made: string[] = [];
const hubs: SessionHub[] = [];
const saved = { HOME: process.env.HOME, TAU_DISABLE_CRON: process.env.TAU_DISABLE_CRON };
let home = "";

const temp = (prefix: string): string => {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
	made.push(dir);
	return dir;
};
before(() => {
	delete process.env.TAU_DISABLE_CRON;
});
beforeEach(() => {
	home = temp("tau-p126-home-");
	mkdirSync(join(home, ".tau"), { recursive: true });
	process.env.HOME = home;
});
afterEach(async () => {
	for (const hub of hubs.splice(0)) await hub.close();
});
after(() => {
	for (const [name, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	for (const dir of made) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function residentHub(replies: ScriptedReply[] = [], unloadAfterMs?: number): SessionHub {
	const context: WorkspaceContext = {
		options: parseArgs([]),
		userSettings: { worktree: { baseRef: "head" } },
		platform: defaultPlatform(),
		endpoint: {
			activeModel: undefined,
			config: { baseUrl: "http://scripted.invalid/v1", apiKey: "k", model: "scripted" },
			native: undefined,
			transport: scriptedTransport(replies),
		},
		run: { permissionMode: "supervised", thinkingLevel: undefined, worktreeSession: undefined },
		retry: { maxRetries: 0, enabled: false },
		toolExecution: undefined,
		explicitMode: false,
		modelTakesImages: () => false,
		auditHost: "serve",
		defaultTrigger: { type: "user" },
		sharedProcess: true,
	};
	const host: HubHost = {
		cwd: home,
		openWorkspace: (spec) => openWorkspaceIn(context, spec),
		modelDisplay: () => "scripted",
		modelChoices: [],
		isolateModels: true,
	};
	const hub = new SessionHub(host, { version: "test", ...(unloadAfterMs !== undefined ? { unloadAfterMs } : {}) });
	hubs.push(hub);
	return hub;
}

async function connect(hub: SessionHub, name = "test") {
	const [clientEnd, serverEnd] = createMemoryTransportPair();
	hub.connect(serverEnd);
	const client = new TauClient(clientEnd, { name });
	const events: ServerNotification[] = [];
	client.on("*", (params, method) => events.push({ method, params } as ServerNotification));
	client.handle("ui/request", async (params) =>
		params.kind === "confirm" ? { confirmed: true } : { cancelled: true },
	);
	client.handle("item/tool/requestApproval", async () => ({ decision: "once" }));
	await client.initialize();
	const done = (turnId?: string) =>
		events.filter(
			(event) => event.method === "turn/completed" && (turnId === undefined || event.params.turnId === turnId),
		).length;
	const turn = async (threadId: string, text: string): Promise<void> => {
		const before = done();
		await client.startTurn(threadId, text);
		await until(() => done() > before, `the turn "${text}"`);
	};
	return { client, events, turn, done };
}

async function until(test: () => boolean, what: string, ms = 20_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!test()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

const notices = (events: ServerNotification[]): string[] =>
	events.flatMap((event) => (event.method === "thread/notice" ? [event.params.text] : []));

describe("P126 a resident session is its client's", () => {
	it("has the client's tools, and the audit names the client", async () => {
		const hub = residentHub(["one", "two", "three"]);
		const seen: Record<string, { tools: string[]; run: AuditRecord | undefined }> = {};
		for (const name of ["tau-tui", "tau-acp", "phone"]) {
			const { client, turn } = await connect(hub, name);
			const { thread } = await client.startThread({ cwd: temp("tau-p126-cwd-") });
			const { tools } = await client.call("thread/state", { threadId: thread.id });
			await turn(thread.id, "hi");
			const records = AuditLedger.at(home).read(0, Number.POSITIVE_INFINITY);
			seen[name] = {
				tools: tools.all.map((tool) => tool.name),
				run: records.filter((record) => record.kind === "run").at(-1),
			};
		}
		const OWN = ["cron_create", "enter_worktree", "push_notification"];
		const own = (name: string) => OWN.filter((tool) => seen[name]?.tools.includes(tool));
		assert.deepEqual([own("tau-tui"), own("tau-acp"), own("phone")], [OWN, [], OWN]);
		const who = (name: string) => {
			const run = seen[name]?.run;
			return run?.kind === "run" ? [run.host, run.trigger.type] : undefined;
		};
		assert.deepEqual(who("tau-tui"), ["tui", "user"]);
		assert.deepEqual(who("tau-acp"), ["acp", "acp"]);
		assert.deepEqual(who("phone"), ["serve", "user"]);
	});

	it("what loading reports is a notice of the session, at opening and at /reload", async () => {
		writeFileSync(join(home, ".tau", "mcp.json"), "{ not json");
		writeFileSync(
			join(home, ".tau", "settings.json"),
			JSON.stringify({ retry: { baseDelayMs: 0 }, hooks: { Nope: [] } }),
		);
		const { client, events } = await connect(residentHub());
		const { thread } = await client.startThread({ cwd: temp("tau-p126-cwd-") });
		await until(() => notices(events).length >= 3, "the notices");
		const has = (pattern: RegExp) => notices(events).filter((text) => pattern.test(text)).length;
		assert.equal(has(/^mcp: .*mcp\.json/), 1);
		assert.equal(has(/^settings: .*retry\.baseDelayMs must be a whole number of at least 1/), 1);
		assert.equal(has(/^hooks: .*"Nope" is not supported/), 1);
		await client.call("thread/reload", { threadId: thread.id });
		assert.equal(has(/^mcp: /), 2);
	});

	it("a fork and an import open in the mode of the session they come from, or the one asked for", async () => {
		const { client, turn } = await connect(residentHub(["hello"]));
		const cwd = temp("tau-p126-cwd-");
		const { thread } = await client.startThread({ cwd });
		const mode = async (threadId: string) => (await client.call("thread/state", { threadId })).permissionMode;
		await client.call("thread/setPermissionMode", { threadId: thread.id, mode: "accept-edits" });
		await turn(thread.id, "hi");
		const forked = await client.call("thread/fork", { threadId: thread.id });
		assert.ok("thread" in forked);
		assert.equal(await mode(forked.thread.id), "accept-edits");
		const asked = await client.call("thread/fork", { threadId: forked.thread.id, permissionMode: "read-only" });
		assert.ok("thread" in asked);
		assert.equal(await mode(asked.thread.id), "read-only");
		const { sessionFile } = await client.call("thread/state", { threadId: asked.thread.id });
		// Another server, where the session is not open yet (an open one keeps its mode).
		const other = await connect(residentHub());
		const imported = await other.client.call("thread/import", {
			path: sessionFile as string,
			copy: false,
			cwd,
			permissionMode: "autonomous",
		});
		assert.ok("thread" in imported);
		const state = await other.client.call("thread/state", { threadId: imported.thread.id });
		assert.equal(state.permissionMode, "autonomous");
	});

	it("an open session keeps its settings, and the client says which of its own did not apply", () => {
		const session = { state: { model: "p/m", permissionMode: "supervised" } };
		assert.deepEqual(ignoredOpening(session, { model: "m", permissionMode: "supervised" }), []);
		assert.deepEqual(ignoredOpening(session, {}), []);
		assert.match(
			ignoredOpening(session, { model: "other", permissionMode: "bypass" })[0] ?? "",
			/already open and keeps its model p\/m \(not other.* and its permission mode supervised \(not bypass/,
		);
	});

	it("a session loaded again answers an old afterSeq with the conversation", async () => {
		const hub = residentHub(["first", "second"], 10);
		const cwd = temp("tau-p126-cwd-");
		const a = await connect(hub);
		const { thread } = await a.client.startThread({ cwd });
		await a.turn(thread.id, "one");
		await until(() => a.events.some((event) => event.method === "turn/completed"), "the turn");
		const last = Math.max(...a.events.map((event) => (event.params as { seq?: number }).seq ?? 0));
		await a.client.unsubscribe(thread.id);
		await until(() => hub.loadedThreads.length === 0, "the session unloaded");
		// Another client's turn numbers the notifications past the old ones when they start from 0.
		const b = await connect(hub);
		await b.client.resumeThread(thread.id, undefined, cwd);
		await b.turn(thread.id, "two");
		const joined = await a.client.resumeThread(thread.id, last, cwd);
		assert.match(JSON.stringify(joined.items ?? null), /first.*second/, "not a replay from the wrong place");
	});
});

describe("P126 turn/interrupt with a turnId", () => {
	it("stops that turn when it runs, takes it out of the queue when it waits, else does nothing", async () => {
		let release = (): void => undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const hub = residentHub([
			async () => {
				await held;
				return "first";
			},
			"third",
		]);
		const { client, done } = await connect(hub);
		const { thread } = await client.startThread({ cwd: temp("tau-p126-cwd-") });
		const first = await client.startTurn(thread.id, "one");
		const second = await client.startTurn(thread.id, "two");
		const third = await client.startTurn(thread.id, "three");
		await client.interrupt(thread.id, "no-such-turn");
		await client.interrupt(thread.id, second.turnId);
		release();
		await until(() => done(third.turnId) === 1, "the third turn");
		assert.equal(done(first.turnId), 1, "the running turn went on");
		assert.equal(done(second.turnId), 0, "the waiting one never ran");
		const texts = JSON.stringify((await client.readThread(thread.id)) ?? {});
		assert.match(texts, /third/);
		assert.doesNotMatch(texts, /"two"/);
	});
});

describe("P126 `!` commands", () => {
	it("run where the session works now", async () => {
		const repo = temp("tau-p126-repo-");
		const git = (...args: string[]) =>
			execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo });
		git("init", "-q", "-b", "main");
		writeFileSync(join(repo, ".gitignore"), ".tau/\n");
		git("add", ".");
		git("commit", "-q", "-m", "first");
		const { client, events, turn } = await connect(
			residentHub([{ toolCalls: [{ name: "enter_worktree", arguments: { name: "w1" } }] }, "there"]),
		);
		const { thread } = await client.startThread({ cwd: repo });
		await turn(thread.id, "move");
		await until(
			() => events.some((event) => event.method === "thread/task/ended" && event.params.kind === "reload"),
			"the reload after the move",
		);
		const { output } = await client.call("thread/bash", {
			threadId: thread.id,
			command: "git rev-parse --show-toplevel",
			record: false,
		});
		assert.match(output, /worktrees\/w1/);
	});
});

describe("P126 the audit keeps agents apart", () => {
	const contextOf = (name: string) =>
		({ sessionManager: { name }, isIdle: () => false }) as unknown as ExtensionContext;
	const call = (toolCallId: string) =>
		({ type: "tool_call", toolCallId, toolName: "bash", input: { command: "x" } }) as never;
	const refused = (toolCallId: string, text: string) =>
		({
			role: "toolResult",
			toolCallId,
			toolName: "bash",
			content: [{ type: "text", text }],
			isError: true,
			timestamp: 0,
		}) as never;

	async function ledger() {
		const approvals = new ApprovalLog();
		const audit = createAuditExtension({
			ledger: AuditLedger.at(home),
			host: "serve",
			workspace: "/w",
			approvals,
			details: "summary",
			current: () => ({ trigger: { type: "user" } }),
		});
		const parent = await ExtensionRegistry.load([audit.extension]);
		const child = await ExtensionRegistry.load([
			(api) => {
				api.on("tool_call", async (event, ctx) => {
					await parent.runToolCall(event, ctx);
				});
			},
			audit.child,
		]);
		const tools = () =>
			AuditLedger.at(home)
				.read(0, Number.POSITIVE_INFINITY)
				.flatMap((record) => (record.kind === "tool" ? [[record.toolCallId, record.decision.source, record.ok]] : []));
		return { approvals, parent, child, tools };
	}

	it("the parent's end leaves a background subagent's waiting call alone; its own end writes the refusal", async () => {
		const { approvals, parent, child, tools } = await ledger();
		const mine = contextOf("parent");
		const theirs = contextOf("child");
		await parent.notifyAgentStart(mine);
		await child.runToolCall(call("c1"), theirs);
		await parent.notifyAgentEnd([], mine);
		assert.deepEqual(tools(), [], "still waiting: nothing to say yet");
		approvals.record("c1", { source: "user_reject" });
		await child.runTurnEnd({ toolResults: [refused("c1", "Denied by the user")] } as never, theirs);
		assert.deepEqual(tools(), [["c1", "user_reject", false]]);
	});

	it("the same call id in both is two calls, each with its own decision", async () => {
		const { approvals, parent, child, tools } = await ledger();
		const mine = contextOf("parent");
		const theirs = contextOf("child");
		await parent.notifyAgentStart(mine);
		await parent.runToolCall(call("call_1"), mine);
		approvals.record("call_1", { source: "user_once" });
		await child.runToolCall(call("call_1"), theirs);
		approvals.record("call_1", { source: "user_reject" });
		await child.runTurnEnd({ toolResults: [refused("call_1", "Denied by the user")] } as never, theirs);
		await parent.runToolResult(
			{ type: "tool_result", toolCallId: "call_1", toolName: "bash", input: {}, content: [], isError: false } as never,
			mine,
		);
		assert.deepEqual(tools(), [
			["call_1", "user_reject", false],
			["call_1", "user_once", true],
		]);
	});
});
