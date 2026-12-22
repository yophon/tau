// P121 (#62, #63): in a resident server every session keeps its own permission mode and its own
// worktree. The hub opens the CLI's real workspaces (openWorkspaceIn) as `tau serve` does, on a
// scripted model: a /mode or a project's defaultMode in one session does not reach a session opened
// after it in another directory; two sessions each enter a worktree, one leaves removing its own, and
// the other's worktree and uncommitted work stay; the server's working directory never moves, while
// the moved session's commands, background commands and hooks run in its worktree. The TUI passes its
// current mode when /new or /resume opens a session.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { defaultPlatform, messageText, type ToolResultMessage } from "@yophon/tau-kernel";
import { type ScriptedReply, scriptedTransport } from "@yophon/tau-kernel/testing";
import { createMemoryTransportPair, type ServerNotification, TauClient } from "@yophon/tau-protocol";
import { parseArgs } from "../src/args.ts";
import { SessionHub } from "../src/server/hub.ts";
import type { HubHost } from "../src/server/thread.ts";
import { TuiSessions } from "../src/tui/sessions.ts";
import { openWorkspaceIn, type WorkspaceContext } from "../src/workspace.ts";

const GIT_ENV = {
	...process.env,
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@example.com",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@example.com",
};
const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] }).trim();

const made: string[] = [];
const hubs: SessionHub[] = [];
const startCwd = process.cwd();
const saved = { HOME: process.env.HOME, TAU_DISABLE_CRON: process.env.TAU_DISABLE_CRON };
let home = "";

before(() => {
	home = temp("tau-p121-home-");
	mkdirSync(join(home, ".tau"), { recursive: true });
	process.env.HOME = home;
	process.env.TAU_DISABLE_CRON = "1";
});
afterEach(async () => {
	for (const hub of hubs.splice(0)) await hub.close();
	// A move that changed the process's directory must not leak into the next test.
	process.chdir(startCwd);
});
after(() => {
	for (const [name, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	for (const dir of made) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function temp(prefix: string): string {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
	made.push(dir);
	return dir;
}

function repository(): string {
	const repo = temp("tau-p121-repo-");
	git(repo, "init", "-q", "-b", "main");
	writeFileSync(join(repo, "a.txt"), "one\n");
	writeFileSync(join(repo, ".gitignore"), ".tau/\n");
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "first");
	return repo;
}

/** A hub over the CLI's own workspaces, set up as `tau serve` sets them up (no mode from a flag). */
function residentHub(replies: ScriptedReply[] = []): SessionHub {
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
		// `tau serve` runs its workspaces as the REPL's (main.ts auditHost).
		auditHost: "repl",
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
	const hub = new SessionHub(host, { version: "test" });
	hubs.push(hub);
	return hub;
}

/** A client of `hub` that trusts project directories and approves every tool call. */
async function connect(hub: SessionHub) {
	const [clientEnd, serverEnd] = createMemoryTransportPair();
	hub.connect(serverEnd);
	const client = new TauClient(clientEnd, { name: "test" });
	const events: ServerNotification[] = [];
	client.on("*", (params, method) => events.push({ method, params } as ServerNotification));
	client.handle("ui/request", async (params) =>
		params.kind === "confirm" ? { confirmed: true } : { cancelled: true },
	);
	client.handle("item/tool/requestApproval", async () => ({ decision: "once" }));
	await client.initialize();
	const count = (method: string, threadId: string) =>
		events.filter(
			(event) =>
				event.method === method &&
				event.params.threadId === threadId &&
				(method !== "thread/task/ended" || (event.params as { kind?: string }).kind === "reload"),
		).length;
	/** A turn to its end; one that moved the session also waits for the reload the hub runs after it. */
	const turn = async (threadId: string, text: string, options: { moves?: boolean } = {}): Promise<void> => {
		const turns = count("turn/completed", threadId);
		const reloads = count("thread/task/ended", threadId);
		await client.startTurn(threadId, text);
		await until(() => count("turn/completed", threadId) > turns, `the turn "${text}"`);
		if (options.moves) await until(() => count("thread/task/ended", threadId) > reloads, `the reload after "${text}"`);
	};
	return { client, events, turn };
}

/** The file has its content: another process creates it first and writes it a moment later. */
const written = (path: string): boolean => existsSync(path) && readFileSync(path, "utf8") !== "";

async function until(test: () => boolean, what: string, ms = 20_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!test()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

const modeOf = async (client: TauClient, threadId: string): Promise<string> =>
	(await client.call("thread/state", { threadId })).permissionMode;

/** The text of every tool result in a held session, in order. */
function toolOutputs(hub: SessionHub, threadId: string): string[] {
	const held = hub.loadedThreads.find((thread) => thread.id === threadId);
	assert.ok(held, threadId);
	return held.session.agent.messages
		.filter((message): message is ToolResultMessage => message.role === "toolResult")
		.map((message) => messageText(message));
}

describe("P121 permission modes belong to their session", () => {
	it("a /mode in one session does not reach sessions opened after it", async () => {
		const hub = residentHub();
		const a = await connect(hub);
		const b = await connect(hub);
		const dirA = temp("tau-p121-a-");
		const dirB = temp("tau-p121-b-");
		const first = await a.client.startThread({ cwd: dirA });
		await a.client.call("thread/setPermissionMode", { threadId: first.thread.id, mode: "bypass" });
		assert.equal(await modeOf(a.client, first.thread.id), "bypass");

		const other = await b.client.startThread({ cwd: dirB });
		assert.equal(await modeOf(b.client, other.thread.id), "supervised", "another directory's new session");
		const sameDir = await b.client.startThread({ cwd: dirA });
		assert.equal(await modeOf(b.client, sameDir.thread.id), "supervised", "a new session in the same directory");
		assert.equal(await modeOf(a.client, first.thread.id), "bypass", "the first session keeps its own");
	});

	it("a project's defaultMode starts that project's sessions only; a client's mode wins over it", async () => {
		const hub = residentHub();
		const a = await connect(hub);
		const project = temp("tau-p121-project-");
		mkdirSync(join(project, ".tau"));
		writeFileSync(
			join(project, ".tau", "settings.json"),
			JSON.stringify({ permissions: { defaultMode: "acceptEdits" } }),
		);
		const plain = temp("tau-p121-plain-");

		const inProject = await a.client.startThread({ cwd: project });
		assert.equal(await modeOf(a.client, inProject.thread.id), "accept-edits");
		const elsewhere = await a.client.startThread({ cwd: plain });
		assert.equal(await modeOf(a.client, elsewhere.thread.id), "supervised");
		const chosen = await a.client.startThread({ cwd: project, permissionMode: "read-only" });
		assert.equal(await modeOf(a.client, chosen.thread.id), "read-only");
	});

	it("the TUI's /new and /resume pass the mode it is in", async () => {
		const joined: Array<{ method: string; params: Record<string, unknown> }> = [];
		const session = {
			id: "current",
			state: { permissionMode: "bypass" },
			messages: [],
			where: () => ({ cwd: "/work" }),
			join: async (method: string, params: Record<string, unknown>) => {
				joined.push({ method, params });
			},
		};
		const noop = () => undefined;
		const sessions = new TuiSessions({
			session,
			model: "m",
			checkShortcuts: noop,
			clearScreen: noop,
			dispatch: noop,
			notice: noop,
			refreshSurfaces: async () => undefined,
			inputBox: {},
			runs: { markCustomShown: noop, prefetchReplay: async () => undefined },
		} as unknown as ConstructorParameters<typeof TuiSessions>[0]);
		await sessions.switchSession({ kind: "new" });
		await sessions.switchSession({ kind: "resume", threadId: "saved" });
		assert.deepEqual(
			joined.map(({ method, params }) => [method, params.permissionMode]),
			[
				["thread/start", "bypass"],
				["thread/resume", "bypass"],
			],
		);
	});
});

describe("P121 worktrees belong to their session", () => {
	it("two sessions each in a worktree: one removing its own leaves the other's work; the server does not move", async () => {
		const repo = repository();
		const hub = residentHub([
			{ toolCalls: [{ name: "enter_worktree", arguments: { name: "alpha" } }] },
			"A is in alpha",
			{ toolCalls: [{ name: "enter_worktree", arguments: { name: "beta" } }] },
			"B is in beta",
			{ toolCalls: [{ name: "exit_worktree", arguments: { action: "remove", discard_changes: true } }] },
			"B is back",
			{ toolCalls: [{ name: "exit_worktree", arguments: { action: "keep" } }] },
			"A is back",
		]);
		const a = await connect(hub);
		const b = await connect(hub);
		const alpha = join(repo, ".tau", "worktrees", "alpha");
		const beta = join(repo, ".tau", "worktrees", "beta");
		const serverCwd = process.cwd();

		const inA = await a.client.startThread({ cwd: repo });
		const inB = await b.client.startThread({ cwd: repo });
		await a.turn(inA.thread.id, "enter alpha", { moves: true });
		assert.ok(existsSync(alpha), toolOutputs(hub, inA.thread.id).join("\n"));
		assert.equal(process.cwd(), serverCwd, "the server's working directory stays where it was");
		writeFileSync(join(alpha, "work-in-progress.txt"), "not committed\n");

		await b.turn(inB.thread.id, "enter beta", { moves: true });
		const [entered] = toolOutputs(hub, inB.thread.id);
		assert.match(entered ?? "", /Created worktree beta/, "B gets a worktree of its own");
		await b.turn(inB.thread.id, "leave and remove", { moves: true });
		const [, removed] = toolOutputs(hub, inB.thread.id);
		assert.match(removed ?? "", /Removed worktree beta/);
		assert.equal(existsSync(beta), false);

		assert.ok(existsSync(alpha), "A's worktree is still there");
		assert.equal(readFileSync(join(alpha, "work-in-progress.txt"), "utf8"), "not committed\n");
		await a.turn(inA.thread.id, "leave", { moves: true });
		const [, kept] = toolOutputs(hub, inA.thread.id);
		assert.match(kept ?? "", /Kept worktree alpha/, "A still knew it was in alpha");
		assert.equal(process.cwd(), serverCwd);
	});

	it("a moved session's commands, background commands and hooks run in its worktree, not the server's directory", async () => {
		const repo = repository();
		const hookOut = join(home, "hook-cwd.txt");
		writeFileSync(
			join(home, ".tau", "settings.json"),
			JSON.stringify({
				hooks: {
					PostToolUse: [
						{ matcher: "bash", hooks: [{ type: "command", command: `pwd > "${hookOut.replaceAll("\\", "/")}"` }] },
					],
				},
			}),
		);
		try {
			const hub = residentHub([
				{ toolCalls: [{ name: "enter_worktree", arguments: { name: "moved" } }] },
				{ toolCalls: [{ name: "bash", arguments: { command: "pwd" } }] },
				{ toolCalls: [{ name: "bash", arguments: { command: "pwd > bg-cwd.txt", run_in_background: true } }] },
				"done",
			]);
			const a = await connect(hub);
			const serverCwd = process.cwd();
			const { thread } = await a.client.startThread({ cwd: repo });
			await a.turn(thread.id, "go", { moves: true });
			const worktree = join(repo, ".tau", "worktrees", "moved");
			const slash = (text: string) => text.replaceAll("\\", "/");
			const [, pwd] = toolOutputs(hub, thread.id);
			assert.match(pwd ?? "", /\/\.tau\/worktrees\/moved/, "bash ran in the worktree");
			await until(() => written(join(worktree, "bg-cwd.txt")), "the background command's output");
			assert.match(readFileSync(join(worktree, "bg-cwd.txt"), "utf8"), /\/\.tau\/worktrees\/moved/);
			await until(() => written(hookOut), "the hook's output");
			assert.match(slash(readFileSync(hookOut, "utf8")), /\/\.tau\/worktrees\/moved/, "the hook ran in the worktree");
			assert.equal(process.cwd(), serverCwd);
		} finally {
			rmSync(join(home, ".tau", "settings.json"), { force: true });
		}
	});

	it("in a worktree, a relative path to tau's credential files is still refused", async () => {
		const repo = repository();
		const secret = join(home, ".tau", "models.json");
		writeFileSync(secret, JSON.stringify({ providers: { x: { apiKey: "SECRET-P121" } } }));
		const worktree = join(repo, ".tau", "worktrees", "guarded");
		try {
			const hub = residentHub([
				{ toolCalls: [{ name: "enter_worktree", arguments: { name: "guarded" } }] },
				{ toolCalls: [{ name: "read", arguments: { path: relative(worktree, secret) } }] },
				"done",
			]);
			const a = await connect(hub);
			const { thread } = await a.client.startThread({ cwd: repo });
			await a.turn(thread.id, "go", { moves: true });
			const [, read] = toolOutputs(hub, thread.id);
			assert.match(read ?? "", /holds tau's credentials/);
			assert.doesNotMatch(read ?? "", /SECRET-P121/);
		} finally {
			rmSync(secret, { force: true });
		}
	});

	it("a session's stdio MCP server starts in the session's directory, not the server's", async () => {
		const dir = temp("tau-p121-mcp-");
		const out = join(home, "mcp-cwd.txt");
		// Not a real MCP server: it only says where it was started, then exits (the session goes on without it).
		const script = join(home, "where.mjs");
		writeFileSync(script, `import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], process.cwd());\n`);
		writeFileSync(
			join(home, ".tau", "mcp.json"),
			JSON.stringify({ mcpServers: { where: { command: process.execPath, args: [script, out] } } }),
		);
		try {
			const hub = residentHub();
			const a = await connect(hub);
			await a.client.startThread({ cwd: dir });
			await until(() => written(out), "the MCP server's start");
			assert.equal(readFileSync(out, "utf8"), dir);
		} finally {
			rmSync(join(home, ".tau", "mcp.json"), { force: true });
		}
	});
});
