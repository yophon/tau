// A tool call cancelled while it waits for approval, without the turn being interrupted (P117: a
// script's nested call that timed out, a background subagent that was stopped): the prompt is taken
// back. The hub withdraws the request from every client and the session can go idle; an answer
// that comes afterwards saves no rule and runs nothing. The REPL takes its question back: the next
// line typed is not read as the answer. Interrupting the whole turn behaves as it did.

import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { hostUiContext, uiHostOf } from "@yophon/tau-host-ext";
import {
	Agent,
	type AgentMessage,
	ExtensionRegistry,
	type Platform,
	type SessionRecorder,
	type Tool,
	textResult,
} from "@yophon/tau-kernel";
import type { ApprovalHandler } from "@yophon/tau-permissions";
import {
	createLineTransport,
	createMemoryTransportPair,
	type ServerNotification,
	type ServerRequests,
	TauClient,
} from "@yophon/tau-protocol";
import { InMemorySessionRepo } from "@yophon/tau-sessions";
import {
	type MockTurnResponse,
	mockTextTurn,
	mockToolCallTurn,
	startMockOpenAI,
} from "../../../test-fixtures/mock-openai.ts";
import { withCompat } from "../../kernel/test/compat.ts";
import { fakePlatform, makeSseResponse, textTurn, toolCallTurn } from "../../kernel/test/helpers.ts";
import { readlineApprovalPrompt, runTurn } from "../src/modes/repl.ts";
import { openAlwaysOptions } from "../src/permissions.ts";
import { SessionHub } from "../src/server/hub.ts";
import type { HubHost } from "../src/server/thread.ts";
import type { Readline } from "../src/util.ts";
import type { Workspace, WorkspaceSpec } from "../src/workspace.ts";
import { installPermissions, withMode } from "./agent-mode.ts";

type Approval = ServerRequests["item/tool/requestApproval"]["result"];

/**
 * A host whose model calls `outer`, which calls `probe` with a signal of its own (as a codemode
 * script does for its calls): `nested.controller` cancels that one call and nothing else.
 */
function testHost() {
	const requests: unknown[] = [];
	const executions: string[] = [];
	/** The tool call ids whose "always allow" was saved. */
	const saved: string[] = [];
	const nested: { controller?: AbortController } = {};
	const platform: Platform = fakePlatform(
		[makeSseResponse(toolCallTurn("outer", {})), makeSseResponse(textTurn("went on"))],
		requests,
	);
	const repo = new InMemorySessionRepo(platform, "/work");
	const probe: Tool = {
		name: "probe",
		description: "Probe",
		parameters: { type: "object", properties: { n: { type: "number" } } },
		execute: async (args) => {
			executions.push(JSON.stringify(args));
			return textResult("probed");
		},
	};
	const outer: Tool = {
		name: "outer",
		description: "Calls probe",
		effects: { risk: "low" },
		parameters: { type: "object", properties: {} },
		execute: async (_args, _signal, _onUpdate, ctx) => {
			if (!ctx?.executeTool) throw new Error("no tool context");
			nested.controller = new AbortController();
			const outcome = await ctx.executeTool("probe", { n: 1 }, { signal: nested.controller.signal });
			const text = outcome.result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
			return textResult(`probe said: ${text}`);
		},
	};
	const host: HubHost = {
		cwd: "/work",
		modelDisplay: () => "mock-model",
		modelChoices: ["mock-model"],
		openWorkspace: async (spec: WorkspaceSpec) => {
			// As the workspace does (withAlwaysOption): the prompt learns what "always allow" would save.
			const ask: ApprovalHandler = async (request, signal) => {
				if (!spec.onApproval) return false;
				openAlwaysOptions.set(request.toolCallId, {
					kind: "rules",
					label: "Always allow probe",
					rules: ["probe"],
					apply: () => saved.push(request.toolCallId),
				});
				try {
					return await spec.onApproval(request, signal);
				} finally {
					openAlwaysOptions.delete(request.toolCallId);
				}
			};
			const extensions = await installPermissions(await ExtensionRegistry.load([]), ask);
			const workspace = {
				cwd: spec.cwd,
				extensions,
				sessionRepo: repo,
				shell: { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) },
				setPermissionMode: () => undefined,
				buildAgent: (
					messages: AgentMessage[] | undefined,
					session: SessionRecorder | undefined,
					registry: ExtensionRegistry,
				) =>
					withMode(
						"supervised",
						registry,
						() =>
							new Agent(
								withCompat({
									config: { baseUrl: "http://mock/v1", apiKey: "k", model: "mock-model" },
									platform,
									tools: [probe, outer],
									extensions: registry,
									hostContext: hostUiContext(spec.ui, uiHostOf(registry)),
									...(messages ? { initialMessages: messages } : {}),
									...(session ? { session } : {}),
								}),
							),
					),
			};
			return workspace as unknown as Workspace;
		},
	};
	return { host, requests, executions, saved, nested };
}

let hubs: SessionHub[] = [];
afterEach(async () => {
	for (const hub of hubs) await hub.close();
	hubs = [];
});

/** A client connected to the hub; its approvals wait until the test answers them. */
async function connect(hub: SessionHub, name: string) {
	const [clientEnd, serverEnd] = createMemoryTransportPair();
	hub.connect(serverEnd);
	const client = new TauClient(clientEnd, { name });
	const events: ServerNotification[] = [];
	client.on("*", (params, method) => events.push({ method, params } as ServerNotification));
	const asked: { always: string | undefined; answer: (result: Approval) => void }[] = [];
	client.handle(
		"item/tool/requestApproval",
		(params) =>
			new Promise<Approval>((resolve) => {
				asked.push({ always: params.always, answer: resolve });
			}),
	);
	await client.initialize();
	return { client, events, asked };
}

/** `what` may be a function: what to say when the wait ran out (a process's output so far). */
async function until(test: () => boolean, what: string | (() => string), ms = 3000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!test()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${typeof what === "string" ? what : what()}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

const count = (events: ServerNotification[], method: ServerNotification["method"]) =>
	events.filter((event) => event.method === method).length;

/** Two clients on a session whose turn waits on the nested call's approval. */
async function asking() {
	const h = testHost();
	const hub = new SessionHub(h.host, { version: "test", unloadAfterMs: 20 });
	hubs.push(hub);
	const a = await connect(hub, "a");
	const b = await connect(hub, "b");
	const { thread } = await a.client.startThread();
	await b.client.resumeThread(thread.id);
	await a.client.startTurn(thread.id, "go");
	await until(() => a.asked.length === 1 && b.asked.length === 1, "both clients asked");
	assert.equal(a.asked[0]?.always, "Always allow probe");
	return { ...h, hub, a, b, threadId: thread.id };
}

/** Then that one call is cancelled; the turn is not interrupted. */
async function cancelledWhileAsking() {
	const h = await asking();
	h.nested.controller?.abort();
	// The permission step settles the call as cancelled by itself: the turn goes on without an answer.
	await until(() => count(h.a.events, "turn/completed") === 1, "the turn");
	assert.match(JSON.stringify(h.requests[1]), /approval cancelled/);
	return h;
}

describe("the hub and an approval whose call was cancelled", () => {
	it("withdraws the request from every client; the session goes idle and unloads", async () => {
		const { hub, a, b, threadId } = await cancelledWhileAsking();
		assert.equal(count(a.events, "serverRequest/resolved"), 1, "a is told the request is closed");
		assert.equal(count(b.events, "serverRequest/resolved"), 1, "b is told the request is closed");
		assert.equal(hub.loadedThreads[0]?.waiting, 0, "nothing waits for an answer");
		await a.client.unsubscribe(threadId);
		await b.client.unsubscribe(threadId);
		await until(() => hub.loadedThreads.length === 0, "the unload");
	});

	it("an answer that comes afterwards saves no rule and runs nothing", async () => {
		const { a, b, saved, executions } = await cancelledWhileAsking();
		a.asked[0]?.answer({ decision: "always" });
		b.asked[0]?.answer({ decision: "once" });
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.deepEqual(saved, [], '"always allow" was not saved');
		assert.deepEqual(executions, [], "the tool did not run");
	});

	it("interrupting the turn closes the approval as before", async () => {
		const { hub, a, b, threadId, saved, executions, requests } = await asking();
		await a.client.interrupt(threadId);
		await until(() => count(a.events, "turn/completed") === 1, "the interrupted turn");
		assert.equal(count(a.events, "serverRequest/resolved"), 1);
		assert.equal(count(b.events, "serverRequest/resolved"), 1);
		assert.equal(hub.loadedThreads[0]?.waiting, 0);
		a.asked[0]?.answer({ decision: "always" });
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.deepEqual(saved, []);
		assert.deepEqual(executions, []);
		assert.equal(requests.length, 1, "the model is not asked again");
	});
});

const CLI_PATH = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const children: ChildProcess[] = [];
const roots: string[] = [];
// Every spawned CLI is killed after the file's tests, and waited for: its directory can go only then.
after(async () => {
	const alive = children.filter((child) => child.exitCode === null && child.signalCode === null);
	await Promise.all(
		alive.map(
			(child) =>
				new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, 5000);
					child.once("close", () => {
						clearTimeout(timer);
						resolve();
					});
					child.kill("SIGKILL");
				}),
		),
	);
	for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function sandbox(): { cwd: string; home: string } {
	const root = mkdtempSync(join(tmpdir(), "tau-approval-cancel-"));
	roots.push(root);
	const cwd = join(root, "project");
	const home = join(root, "home");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(join(home, ".tau"), { recursive: true });
	return { cwd, home };
}

function cliEnv(home: string, baseUrl: string): Record<string, string> {
	const env: Record<string, string | undefined> = {
		...process.env,
		HOME: home,
		TAU_BASE_URL: baseUrl,
		TAU_API_KEY: "test",
		TAU_MODEL: "mock",
		TAU_PROVIDER: undefined,
		TAU_PERMISSION_MODE: "supervised",
		TAU_AUTO_TITLE: "0",
		TAU_MAX_RETRIES: "0",
	};
	for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) delete env[name];
	for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
	return env as Record<string, string>;
}

function exited(child: ChildProcess, output: () => string, ms = 20_000): Promise<number | null> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`The CLI did not exit within ${ms}ms:\n${output()}`));
		}, ms);
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve(code);
		});
	});
}

type Wire = { messages: { role: string; content: unknown }[] };
const systemOf = (request: Wire) =>
	JSON.stringify(request.messages.find((message) => message.role === "system")?.content ?? "");
const toolMessages = (request: Wire) => request.messages.filter((message) => message.role === "tool");

/** The audit ledger's tool records (~/.tau/audit). */
function auditedTools(home: string): { name: string; ok: boolean; decision: { source: string } }[] {
	const dir = join(home, ".tau", "audit");
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.flatMap((name) => readFileSync(join(dir, name), "utf8").trim().split("\n"))
		.map((line) => JSON.parse(line) as { kind: string; name: string; ok: boolean; decision: { source: string } })
		.filter((record) => record.kind === "tool");
}

/**
 * The child's call, with an id of its own: the audit tells calls apart by id, and the fixture's
 * turns all say "call_1" (the parent's subagent call has it).
 */
const CHILD_BASH_CALL: MockTurnResponse = {
	payloads: [
		{
			choices: [
				{
					delta: {
						tool_calls: [
							{
								index: 0,
								id: "call_child_bash",
								function: { name: "bash", arguments: JSON.stringify({ command: "echo ran > ran.txt" }) },
							},
						],
					},
					finish_reason: "tool_calls",
				},
			],
		},
	],
};

describe("tau serve and a stopped subagent's approval", () => {
	it("stopping the subagent withdraws its approval; a late 'always' saves no rule and runs nothing", async () => {
		const { cwd, home } = sandbox();
		const mock = await startMockOpenAI([
			(raw): MockTurnResponse => {
				const request = raw as unknown as Wire;
				if (systemOf(request).includes("worker agent")) {
					return toolMessages(request).length === 0 ? CHILD_BASH_CALL : mockTextTurn("CHILD_DONE");
				}
				// The parent's turn stays open until the test ends it: the audit writes a subagent's refused
				// calls when the parent's run ends (one still waiting then is written as denied by policy).
				return toolMessages(request).length === 0
					? mockToolCallTurn("subagent", { task: "a job", background: true })
					: { ...mockTextTurn("PARENT_WAITS"), hold: true };
			},
		]);
		try {
			const child = spawn(
				process.execPath,
				["--disable-warning=ExperimentalWarning", CLI_PATH, "serve", "--listen", "stdio"],
				{ cwd, env: cliEnv(home, mock.baseUrl), stdio: ["pipe", "pipe", "pipe"] },
			);
			children.push(child);
			let stderr = "";
			child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
				stderr += chunk;
			});
			const transport = createLineTransport({ write: (line) => child.stdin?.write(line) });
			child.stdout?.setEncoding("utf8").on("data", (chunk: string) => transport.feed(chunk));
			child.stdout?.on("end", () => transport.end());
			const client = new TauClient(transport, { name: "e2e" });
			const events: ServerNotification[] = [];
			client.on("*", (params, method) => events.push({ method, params } as ServerNotification));
			type Params = ServerRequests["item/tool/requestApproval"]["params"];
			const asked: { params: Params; answer: (result: Approval) => void }[] = [];
			client.handle("item/tool/requestApproval", (params) => {
				// The subagent call itself may be asked about; only the child's bash call is left waiting.
				if (params.toolName !== "bash") return { decision: "once" };
				return new Promise<Approval>((resolve) => {
					asked.push({ params, answer: resolve });
				});
			});
			await client.initialize();
			const { thread } = await client.startThread();
			await client.startTurn(thread.id, "go");
			await until(
				() => asked.length === 1,
				() => `the child's approval (stderr: ${stderr})`,
				15_000,
			);
			const open = asked[0];
			assert.ok(open);
			assert.equal(open.params.subagent, "worker");
			assert.match(String(open.params.always), /Always allow in this project/);

			const stopped = await client.call("command/run", { threadId: thread.id, name: "tasks", args: "stop sub-1" });
			assert.match(JSON.stringify(stopped), /Stopped sub-1/);
			await until(
				() =>
					events.some(
						(event) => event.method === "serverRequest/resolved" && event.params.requestId === open.params.requestId,
					),
				() => `the approval withdrawn (stderr: ${stderr})`,
				5000,
			);
			open.answer({ decision: "always" });
			// The answer went first on the same connection: the server has read it when this call returns.
			const loaded = (await client.call("thread/loaded/list", {})).threads;
			assert.deepEqual(
				loaded.map((held) => held.waiting),
				[0],
			);
			assert.equal(existsSync(join(cwd, "ran.txt")), false, "the command did not run");
			assert.equal(existsSync(join(cwd, ".tau", "settings.local.json")), false, "no rule was saved");

			assert.equal(count(events, "turn/completed"), 0, "the parent's turn went on all along");
			await client.interrupt(thread.id);
			await until(() => count(events, "turn/completed") === 1, "the interrupted turn", 15_000);
			const audited = () => auditedTools(home).filter((record) => record.name === "bash");
			await until(() => audited().length > 0, "the stopped subagent's call in the audit", 5000);
			assert.deepEqual(
				audited().map((record) => [record.decision.source, record.ok]),
				[["cancelled", false]],
				"cancelled: neither refused by the user nor denied by policy",
			);
			child.stdin?.end();
			assert.equal(await exited(child, () => stderr), 0, stderr);
		} finally {
			await mock.close();
		}
	});
});

describe("the REPL and an approval open when the turn is interrupted", () => {
	it("Ctrl+C closes the question as a refusal, with no word of a withdrawal", async (t) => {
		const written: string[] = [];
		const write = process.stdout.write.bind(process.stdout) as (...args: unknown[]) => boolean;
		t.mock.method(process.stdout, "write", (...args: unknown[]) => {
			written.push(String(args[0]));
			return write(...args);
		});
		const executions: string[] = [];
		const choices: string[] = [];
		const modelRequests: unknown[] = [];
		// As main.ts asks at the REPL: the question on the terminal, with the call's signal.
		const ask: ApprovalHandler = async (request, signal) => {
			const choice = await readlineApprovalPrompt(request, signal);
			choices.push(choice);
			return choice !== "deny";
		};
		const registry = await installPermissions(await ExtensionRegistry.load([]), ask);
		const probe: Tool = {
			name: "probe",
			description: "Probe",
			parameters: { type: "object", properties: {} },
			execute: async () => {
				executions.push("probe");
				return textResult("probed");
			},
		};
		const agent = withMode(
			"supervised",
			registry,
			() =>
				new Agent(
					withCompat({
						config: { baseUrl: "http://mock/v1", apiKey: "k", model: "mock-model" },
						platform: fakePlatform(
							[makeSseResponse(toolCallTurn("probe", {})), makeSseResponse(textTurn("unreached"))],
							modelRequests,
						),
						tools: [probe],
						extensions: registry,
					}),
				),
		);
		const before = new Set(process.listeners("SIGINT"));
		const turn = runTurn(agent, "go", new EventEmitter() as unknown as Readline);
		// The turn's own SIGINT listener (the REPL's Ctrl+C), called directly: no signal is sent to the test process.
		const interrupt = process.listeners("SIGINT").find((listener) => !before.has(listener)) as (() => void) | undefined;
		assert.ok(interrupt, "the turn listens for SIGINT");
		await until(() => written.join("").includes("Allow? [y]es once"), "the approval question");
		interrupt();
		await Promise.race([
			turn,
			new Promise<never>((_resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("The interrupted turn did not end")), 5000);
				void turn.finally(() => clearTimeout(timer));
			}),
		]);
		assert.equal(modelRequests.length, 1, "the model is not asked again");
		assert.deepEqual(choices, ["deny"]);
		assert.deepEqual(executions, []);
		assert.doesNotMatch(written.join(""), /Approval withdrawn/);
	});
});

/** Makes the spawned CLI take its piped stdin for a terminal: the REPL then asks its approval question. */
const STDIN_IS_A_TERMINAL = "data:text/javascript,process.stdin.isTTY=true";

describe("the REPL and an approval whose call was cancelled", () => {
	it("the next line typed steers the turn; it is not read as the answer", async () => {
		const { cwd, home } = sandbox();
		// The script's call waits for approval; the script's own deadline then cancels it.
		const code =
			'// @options: {"timeout_ms": 500}\nawait tools.write({ path: "made.txt", content: "x" }); return "written";';
		const mock = await startMockOpenAI([
			() => mockToolCallTurn("codemode", { code }),
			// Slow, so that a line can be typed while the turn still runs.
			() => ({ ...mockTextTurn("SECOND_REPLY"), chunkDelayMs: 1500 }),
			() => mockTextTurn("THIRD_REPLY"),
		]);
		try {
			const child = spawn(
				process.execPath,
				[
					"--disable-warning=ExperimentalWarning",
					"--import",
					STDIN_IS_A_TERMINAL,
					CLI_PATH,
					"--repl",
					"--tools",
					"+codemode",
					"--no-session",
				],
				{ cwd, env: cliEnv(home, mock.baseUrl), stdio: ["pipe", "pipe", "pipe"] },
			);
			children.push(child);
			let output = "";
			for (const stream of [child.stdout, child.stderr]) {
				stream?.setEncoding("utf8").on("data", (chunk: string) => {
					output += chunk;
				});
			}
			const shows = (needle: string) =>
				until(
					() => output.includes(needle),
					() => `${needle} in:\n${output}`,
					15_000,
				);
			const idle = () =>
				until(
					() => output.endsWith("tau> "),
					() => `the idle prompt in:\n${output}`,
					15_000,
				);
			await idle();
			child.stdin?.write("go\n");
			await shows("Approval: write");
			await shows("Allow? [y]es once");
			// The script timed out: its result is in, and the model is asked again (slowly).
			await until(
				() => mock.requests.length === 2,
				() => `the second request in:\n${output}`,
				15_000,
			);
			child.stdin?.write("look at this instead\n");
			await shows("THIRD_REPLY");
			assert.ok(output.includes("↳ steered: look at this instead"), output);
			assert.match(output, /Approval withdrawn: the call was cancelled\./);
			assert.equal(existsSync(join(cwd, "made.txt")), false, "the file was not written");
			// The ledger is written asynchronously: wait for the record rather than read it at once.
			const writes = () => auditedTools(home).filter((record) => record.name === "write");
			await until(
				() => writes().length > 0,
				() => `the audit record of the write in:\n${output}`,
				15_000,
			);
			assert.deepEqual(
				writes().map((record) => [record.decision.source, record.ok]),
				[["cancelled", false]],
			);
			await idle();
			child.stdin?.write("exit\n");
			assert.equal(await exited(child, () => output), 0, output);
		} finally {
			await mock.close();
		}
	});
});
