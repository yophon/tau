// P126: what is written wrong says so — settings of the wrong type, hooks keys that do nothing, options
// that do not go together, unknown `tau audit` arguments — and what a project brings is asked about when
// it is read. Command lines run the real CLI with a throwaway HOME; none of them reaches a model.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { importExtensionFiles } from "@yophon/tau-host-node";
import { defaultPlatform, ExtensionRegistry } from "@yophon/tau-kernel";
import { type ScriptedReply, scriptedTransport } from "@yophon/tau-kernel/testing";
import { permissionVote } from "@yophon/tau-permissions";
import { mockTextTurn, mockToolCallTurn, startMockOpenAI } from "../../../test-fixtures/mock-openai.ts";
import { uiHostOf } from "../../host-ext/src/index.ts";
import { parseArgs } from "../src/args.ts";
import { restartArgs } from "../src/daemon.ts";
import { approvalDecision, type HookOutcome, parseHooks } from "../src/hooks.ts";
import { createLspHost } from "../src/lsp.ts";
import { mcpAuthStore } from "../src/mcp-config.ts";
import { presentGatedResources } from "../src/project-trust.ts";
import { settingsDiagnostics } from "../src/settings-check.ts";
import { shadowedCommands } from "../src/tui/commands.ts";
import type { TuiSession } from "../src/tui/session-client.ts";
import { createUiHost } from "../src/ui-host.ts";
import { openWorkspaceIn, type WorkspaceContext, type WorkspaceSpec } from "../src/workspace.ts";
import { openWorktree } from "../src/worktree.ts";
import { createWorktreeToolsExtension } from "../src/worktree-tools.ts";

const CLI_PATH = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const made: string[] = [];
const temp = (): string => {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "tau-p126-")));
	made.push(dir);
	return dir;
};
after(() => {
	for (const dir of made) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const put = (path: string, content: unknown): void => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
};

/** Run the CLI to its end, with an endpoint nobody listens on. */
async function tau(args: string[], options: { home?: string; cwd?: string; input?: string } = {}) {
	const env: Record<string, string | undefined> = {
		...process.env,
		HOME: options.home ?? temp(),
		TAU_BASE_URL: "http://127.0.0.1:9/v1",
		TAU_MODEL: "mock",
		TAU_API_KEY: "test",
		TAU_MAX_RETRIES: "0",
	};
	for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "TAU_PERMISSION_MODE"])
		delete env[name];
	const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI_PATH, ...args], {
		cwd: options.cwd ?? temp(),
		env,
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		stdout += chunk;
	});
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	child.stdin.end(options.input ?? "");
	const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
	return { code, stdout, stderr };
}

describe("P126 settings files", () => {
	it("names each value that is not used, a file that is not JSON, and keys a project cannot set", () => {
		const home = temp();
		const cwd = temp();
		put(join(home, ".tau", "settings.json"), {
			retry: { baseDelayMs: 0, maxRetries: 2 },
			daemon: { shutdownGraceSeconds: 500 },
			tui: "fullscreen",
			fallback: { on: ["network", "rain"] },
			loopDetection: true,
			permissions: { allow: 3 },
			somethingElse: 1,
		});
		put(join(cwd, ".tau", "settings.json"), { httpProxy: "http://x", tui: { mode: "inline" }, checkpoints: "no" });
		const trusted = settingsDiagnostics({ home, cwd, projectTrusted: true });
		const said = (pattern: RegExp) =>
			assert.equal(trusted.filter((line) => pattern.test(line)).length, 1, String(pattern));
		said(/retry\.baseDelayMs must be a whole number of at least 1/);
		said(/daemon\.shutdownGraceSeconds must be a whole number from 0 to 300/);
		said(/tui must be an object/);
		said(/fallback\.on must be a list of /);
		said(/httpProxy is read from ~\/\.tau\/settings\.json only/);
		said(/tui is read from ~\/\.tau\/settings\.json only/);
		said(/checkpoints must be true or false/);
		assert.equal(trusted.length, 7);
		assert.equal(settingsDiagnostics({ home, cwd, projectTrusted: false }).length, 4);
		put(join(home, ".tau", "settings.json"), "{ // no\n}");
		assert.match(
			settingsDiagnostics({ home, cwd, projectTrusted: false }).join(),
			/not valid JSON .*none of its settings/,
		);
	});
});

describe("P126 hooks", () => {
	it("says that async does nothing on an HTTP hook and that statusMessage is not shown", () => {
		const diagnostics: string[] = [];
		const config = parseHooks(
			{
				Stop: [
					{ hooks: [{ type: "http", url: "http://x", async: true }] },
					{ hooks: [{ command: "a", async: true, statusMessage: "…" }] },
				],
			},
			"f",
			diagnostics,
		);
		assert.equal(config.Stop?.length, 2);
		assert.equal(diagnostics.length, 2);
		assert.match(diagnostics[0] ?? "", /async works with command hooks only/);
		assert.match(diagnostics[1] ?? "", /statusMessage is not shown/);
	});

	it("a top-level block denies a PermissionRequest, over another hook's allow", () => {
		const outcome = (json: HookOutcome["json"]) => ({ handler: { command: "x" }, exitCode: 0, json }) as HookOutcome;
		const allow = outcome({ hookSpecificOutput: { decision: { behavior: "allow" } } });
		assert.equal(approvalDecision([outcome({ decision: "block" })]), false);
		assert.equal(approvalDecision([allow, outcome({ decision: "block" })]), false);
		assert.equal(approvalDecision([allow]), true);
	});
});

describe("P126 the command line", () => {
	it("refuses options that do not go together, and words nobody reads", async () => {
		const runs = await Promise.all([
			tau(["--no-session", "-c", "-p", "x"]),
			tau(["--no-session", "--session", "s", "-p", "x"]),
			tau(["--mode", "rpc", "-p", "x"]),
			tau(["--mode", "acp", "-p", "x"]),
			tau(["--mode", "acp", "hello"]),
		]);
		assert.deepEqual(
			runs.map((run) => run.code),
			[1, 1, 1, 1, 1],
		);
		assert.match(runs[0].stderr, /--no-session cannot be combined with --continue/);
		assert.match(runs[1].stderr, /--no-session cannot be combined with --session/);
		assert.match(runs[2].stderr, /-p does not work with --mode rpc/);
		assert.match(runs[3].stderr, /-p does not work with --mode acp/);
		assert.match(runs[4].stderr, /Unexpected argument: hello/);
	});

	it("-c with nothing to continue says so; an rpc command's number id comes back", async () => {
		const [fresh, rpc] = await Promise.all([
			tau(["-c", "-p", "x"]),
			tau(["--mode", "rpc"], { input: '{"id":7,"type":"get_state"}\n{"id":"s","type":"get_state"}\n' }),
		]);
		assert.match(fresh.stderr, /No session to continue in this directory/);
		const ids = rpc.stdout
			.split("\n")
			.filter((line) => line.includes('"get_state"'))
			.map((line) => JSON.parse(line).id);
		assert.deepEqual(ids, [7, "s"], rpc.stderr);
	});

	it("tau audit takes --flag=value and refuses what it does not know", async () => {
		const [equals, unknown, missing, stray] = await Promise.all([
			tau(["audit", "--since=7d", "--json"]),
			tau(["audit", "--sinec", "7d"]),
			tau(["audit", "--tool"]),
			tau(["audit", "--since=soon"]),
		]);
		assert.equal(equals.code, 0, equals.stderr);
		assert.equal(unknown.code, 1);
		assert.match(unknown.stderr, /Unknown argument: --sinec/);
		assert.match(missing.stderr, /Missing value for --tool/);
		assert.equal(stray.code, 1, "the value after = is read");
	});

	it("--help only prints help, on every subcommand", async () => {
		const commands = [
			["serve", "pair"],
			["serve", "remote"],
			["serve", "devices"],
			["serve", "revoke"],
			["serve", "start"],
			["mcp"],
			["credentials", "set"],
			["audit"],
		];
		const runs = await Promise.all(commands.map((command) => tau([...command, "-h"])));
		for (const [i, run] of runs.entries()) {
			assert.equal(run.code, 0, `${commands[i]}: ${run.stderr}`);
			assert.match(run.stdout, /^tau.* - /, String(commands[i]));
			assert.match(run.stdout, /Usage: ?/);
		}
	});

	it("a server's options are kept for its restart, never an API key", () => {
		assert.deepEqual(restartArgs(["serve", "--listen", "unix://", "-m", "p/m", "--no-mcp"]), {
			args: ["-m", "p/m", "--no-mcp"],
		});
		assert.deepEqual(restartArgs(["serve", "-k", "sk-secret", "-b", "http://x"]), {
			args: ["-b", "http://x"],
			apiKeyArg: true,
		});
		assert.deepEqual(restartArgs(["serve"]), {});
	});

	it("tau mcp list --check signs in as a session does", async () => {
		const seen: (string | undefined)[] = [];
		const server = createServer((request: IncomingMessage, response) => {
			seen.push(request.headers.authorization);
			let body = "";
			request.on("data", (chunk) => {
				body += chunk;
			});
			request.on("end", () => {
				const message = body ? (JSON.parse(body) as { id?: number; method: string }) : { method: "" };
				if (request.headers.authorization !== "Bearer good") return void response.writeHead(401).end();
				if (message.id === undefined) return void response.writeHead(202).end();
				const result =
					message.method === "tools/list"
						? { tools: [] }
						: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } };
				response.writeHead(200, { "content-type": "application/json" });
				response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
			});
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		try {
			const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
			const home = temp();
			put(join(home, ".tau", "mcp.json"), { mcpServers: { s: { type: "http", url, auth: "oauth" } } });
			await mcpAuthStore(home)
				.forServer("s", url)
				.save({ tokens: { access_token: "good", token_type: "Bearer" } } as never);
			const run = await tau(["mcp", "list", "--check"], { home });
			assert.match(run.stdout, /→ ok/, `${run.stdout}${run.stderr} ${seen}`);
		} finally {
			server.close();
			server.closeAllConnections();
		}
	});
});

describe("P126 what a project brings", () => {
	it("agent definitions are asked about; .pi/settings.json is not; parents count up to the repository root", () => {
		const outer = temp();
		const repo = join(outer, "repo");
		const cwd = join(repo, "pkg");
		mkdirSync(join(repo, ".git"), { recursive: true });
		for (const dir of [outer, repo]) put(join(dir, ".agents", "skills", "s", "SKILL.md"), "x");
		put(join(cwd, ".tau", "agents", "a.md"), "x");
		put(join(cwd, ".pi", "agents", "a.md"), "x");
		put(join(cwd, ".pi", "settings.json"), {});
		assert.deepEqual(presentGatedResources(cwd).sort(), [".pi/agents", ".tau/agents", "../.agents/skills"].sort());
	});

	it("/lsp says why an untrusted project's lsp.json is not used", async () => {
		const home = temp();
		const cwd = temp();
		put(join(cwd, ".tau", "lsp.json"), {});
		const listing = async (projectTrusted: boolean) => {
			const lsp = createLspHost({
				home,
				cwd,
				projectTrusted,
				clientVersion: "1",
				recommend: false,
				findProgram: () => undefined,
			});
			const registry = await ExtensionRegistry.load([lsp.extension], { host: createUiHost().points });
			return String(
				await uiHostOf(registry)
					?.commands.get("lsp")
					?.handler("", {} as never),
			);
		};
		assert.match(await listing(false), /\.tau\/lsp\.json is not used: this directory is not trusted/);
		assert.doesNotMatch(await listing(true), /not trusted/);
	});

	it("a shared module in an extensions directory: the error says where to put it", async () => {
		const path = join(temp(), "shared.mjs");
		writeFileSync(path, "export const x = 1;\n");
		const registry = await ExtensionRegistry.load(await importExtensionFiles([path]));
		assert.match(registry.loadErrors[0]?.error.message ?? "", /keep modules they share in a subdirectory/);
	});

	it("a template or command that tau's own hides is named", () => {
		const session = {
			commands: new Map([
				["compact", { name: "compact", description: "", source: "prompt" }],
				["model", { name: "model", description: "" }],
				["mine", { name: "mine", description: "" }],
			]),
		} as unknown as TuiSession;
		const said = shadowedCommands(session);
		assert.equal(said.length, 2);
		assert.match(said[0] ?? "", /^The prompt template \/compact cannot be used here/);
		assert.match(said[1] ?? "", /^The extension command \/model /);
	});
});

describe("P126 a workspace follows its settings", () => {
	async function open(settings: unknown, spec: Partial<WorkspaceSpec> = {}, replies: ScriptedReply[] = []) {
		const home = temp();
		const cwd = temp();
		put(join(home, ".tau", "settings.json"), settings);
		const before = process.env.HOME;
		process.env.HOME = home;
		const reported: string[] = [];
		const context: WorkspaceContext = {
			options: parseArgs([]),
			userSettings: {},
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
			auditHost: "tui",
			defaultTrigger: { type: "user" },
			sharedProcess: true,
		};
		const workspace = await openWorkspaceIn(context, {
			cwd,
			ui: undefined,
			onApproval: undefined,
			report: (text) => reported.push(text),
			...spec,
		});
		return {
			home,
			cwd,
			workspace,
			reported,
			close: () => {
				if (before === undefined) delete process.env.HOME;
				else process.env.HOME = before;
			},
		};
	}
	const MODE_TOOLS = ["monitor", "enter_worktree", "exit_worktree"];

	it("defaultMode read-only leaves out the monitor and the worktree tools; other modes have them, after /reload too", async () => {
		for (const [mode, expected] of [
			["plan", []],
			["default", MODE_TOOLS],
		] as const) {
			const { workspace, close } = await open({ permissions: { defaultMode: mode } });
			try {
				const names = (registry: ExtensionRegistry) => MODE_TOOLS.filter((name) => registry.tools.has(name));
				assert.deepEqual(names(workspace.extensions), expected, mode);
				const next = await workspace.prepareReload(undefined);
				assert.deepEqual(names(next.registry), expected, `${mode} after /reload`);
				await next.discard();
			} finally {
				close();
			}
		}
	});

	it("a PermissionRequest hook added before a /reload answers where nobody can be asked", async () => {
		const { home, workspace, close } = await open({}, {}, [
			{ toolCalls: [{ name: "bash", arguments: { command: "echo HOOKED" } }] },
			"done",
		]);
		try {
			const script = join(home, "allow.mjs");
			writeFileSync(
				script,
				'console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } }));',
			);
			put(join(home, ".tau", "settings.json"), {
				hooks: { PermissionRequest: [{ hooks: [{ command: process.execPath, args: [script] }] }] },
			});
			const next = await workspace.prepareReload(undefined);
			next.commit();
			const agent = workspace.buildAgent(undefined, undefined, next.registry);
			for await (const _event of agent.prompt("go")) {
				// drain
			}
			assert.match(JSON.stringify(agent.messages), /HOOKED\\n/);
		} finally {
			close();
		}
	});
});

describe("P126 a subagent's provider/id model", () => {
	it("runs on that provider's endpoint, and the parent goes on with its own", async () => {
		const parent = await startMockOpenAI([
			() => mockToolCallTurn("subagent", { agent: "helper", task: "look" }),
			() => mockTextTurn("parent done"),
		]);
		const other = await startMockOpenAI([() => mockTextTurn("child done")]);
		try {
			const home = temp();
			const provider = (baseUrl: string, id: string) => ({
				baseUrl,
				api: "openai-completions",
				apiKey: "k",
				models: [{ id }],
			});
			put(join(home, ".tau", "models.json"), {
				providers: { one: provider(parent.baseUrl, "big"), two: provider(other.baseUrl, "small") },
			});
			put(join(home, ".tau", "agents", "helper.md"), "---\nname: helper\ndescription: d\nmodel: two/small\n---\nHelp.");
			const run = await tau(["-p", "go", "-m", "one/big", "--no-session"], { home });
			assert.match(run.stdout, /parent done/, run.stderr);
			assert.deepEqual(
				other.requests.map((request) => request.model),
				["small"],
			);
			assert.deepEqual(
				parent.requests.map((request) => request.model),
				["big", "big"],
			);
		} finally {
			await Promise.all([parent.close(), other.close()]);
		}
	});
});

describe("P126 leaving a worktree", () => {
	it("asks before throwing work away, not when there is none", async () => {
		const repo = temp();
		const git = (...args: string[]) => {
			const run = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo });
			assert.equal(run.status, 0, String(run.stderr));
		};
		git("init", "-q", "-b", "main");
		writeFileSync(join(repo, ".gitignore"), ".tau/\n");
		git("add", ".");
		git("commit", "-q", "-m", "first");
		const session = openWorktree({ cwd: repo, name: "w", settings: { baseRef: "head" } });
		const registry = await ExtensionRegistry.load([
			createWorktreeToolsExtension({
				cwd: () => session.path,
				current: () => ({ session, original: repo }),
				move: async () => undefined,
				settings: () => ({}),
				permissionMode: () => "supervised",
			}),
		]);
		const vote = async () => {
			const event = {
				type: "tool_call",
				toolCallId: "c",
				toolName: "exit_worktree",
				input: { action: "remove", discard_changes: true },
			} as never;
			await registry.runToolCall(event, {} as never);
			return permissionVote(event);
		};
		assert.equal(await vote(), undefined);
		writeFileSync(join(session.path, "new.txt"), "work");
		assert.equal(await vote(), "ask");
	});
});
