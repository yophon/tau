import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	mockMultiToolCallTurn,
	mockTextTurn,
	mockToolCallTurn,
	startMockOpenAI,
} from "../../../test-fixtures/mock-openai.ts";

const CLI_PATH = fileURLToPath(new URL("../src/main.ts", import.meta.url));

// Every spawned CLI is tracked and force-killed after the file's tests: a test
// that fails mid-flight must not leave a child whose open pipes pin the test
// runner's event loop (this exact leak once hung the whole suite for hours).
const spawnedChildren: ChildProcess[] = [];
after(() => {
	for (const child of spawnedChildren) {
		if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
	}
});

interface CliProcess {
	child: ChildProcess;
	output(): string;
	waitFor(needle: string, timeoutMs?: number): Promise<void>;
	/** Wait until the REPL is idle (output ends with the prompt) — a line written mid-turn becomes steering, not a command. */
	waitForIdle(timeoutMs?: number): Promise<void>;
	waitForExit(timeoutMs?: number): Promise<number | null>;
}

function startCli(
	args: string[],
	options: { cwd: string; home: string; baseUrl: string; env?: Record<string, string | undefined> },
): CliProcess {
	const env: Record<string, string | undefined> = {
		...process.env,
		HOME: options.home,
		TAU_BASE_URL: options.baseUrl,
		TAU_MODEL: "mock-model",
		TAU_API_KEY: "test",
		// Pre-P15 behavior for the scenarios that are not about permissions;
		// permission tests override with an explicit --permission-mode flag
		// (flags take precedence over the env).
		TAU_PERMISSION_MODE: "autonomous",
		// A session title request would take the next scripted response (P34f).
		TAU_AUTO_TITLE: "0",
		...options.env,
	};
	for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
	const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI_PATH, ...args], {
		cwd: options.cwd,
		env,
		stdio: ["pipe", "pipe", "pipe"],
	});
	spawnedChildren.push(child);
	let output = "";
	child.stdout?.setEncoding("utf8");
	child.stderr?.setEncoding("utf8");
	child.stdout?.on("data", (chunk: string) => {
		output += chunk;
	});
	child.stderr?.on("data", (chunk: string) => {
		output += chunk;
	});
	return {
		child,
		output: () => output,
		waitFor: (needle, timeoutMs = 10_000) =>
			new Promise((resolve, reject) => {
				const started = Date.now();
				const poll = (): void => {
					if (output.includes(needle)) {
						resolve();
						return;
					}
					if (Date.now() - started > timeoutMs) {
						reject(new Error(`Timed out waiting for ${JSON.stringify(needle)} in output:\n${output}`));
						return;
					}
					setTimeout(poll, 25);
				};
				poll();
			}),
		waitForIdle: (timeoutMs = 10_000) =>
			new Promise((resolve, reject) => {
				const started = Date.now();
				const poll = (): void => {
					if (output.endsWith("tau> ")) {
						resolve();
						return;
					}
					if (Date.now() - started > timeoutMs) {
						reject(new Error(`Timed out waiting for the idle prompt. Output so far:\n${output}`));
						return;
					}
					setTimeout(poll, 25);
				};
				poll();
			}),
		// A CLI that never exits must fail loudly (with its output as diagnostics),
		// not hang the suite — CI once sat silent for two hours on exactly this.
		waitForExit: (timeoutMs = 20_000) =>
			new Promise((resolve, reject) => {
				const timer = setTimeout(() => {
					child.kill("SIGKILL");
					reject(new Error(`CLI did not exit within ${timeoutMs}ms. Output so far:\n${output}`));
				}, timeoutMs);
				child.on("close", (code) => {
					clearTimeout(timer);
					resolve(code);
				});
			}),
	};
}

async function withSandbox(run: (dirs: { cwd: string; home: string }) => Promise<void>): Promise<void> {
	// realpath: on macOS tmpdir() is a symlink (/var → /private/var), but the CLI
	// records trust decisions under the process.cwd() real path.
	const root = await realpath(await mkdtemp(join(tmpdir(), "tau-e2e-")));
	try {
		const cwd = join(root, "project");
		const home = join(root, "home");
		await mkdir(cwd, { recursive: true });
		await mkdir(home, { recursive: true });
		await run({ cwd, home });
	} finally {
		// Windows: a just-exited child may still hold its cwd for a few ms → EBUSY on rmdir.
		await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
}

test("CLI runs a full tool round-trip against a mock provider", async () => {
	await withSandbox(async ({ cwd, home }) => {
		const mock = await startMockOpenAI([
			() => mockToolCallTurn("bash", { command: "echo e2e-roundtrip-ok" }),
			(request) => {
				const messages = request.messages as { role: string; content: string | null }[];
				const toolMessage = messages.find((m) => m.role === "tool");
				return mockTextTurn(`tool said: ${(toolMessage?.content ?? "").trim()}`);
			},
		]);
		try {
			const cli = startCli(["-p", "run it"], { cwd, home, baseUrl: mock.baseUrl });
			await cli.waitForExit();
			assert.ok(cli.output().includes("tool said: e2e-roundtrip-ok"), cli.output());
			assert.equal(mock.requests.length, 2);
		} finally {
			await mock.close();
		}
	});
});

test("parallel tool batch executes concurrently and keeps wire order stable (P18)", async () => {
	await withSandbox(async ({ cwd, home }) => {
		// 并发判定用跨进程信号：call_1 轮询等 call_2 创建的 flag 文件（最多 100 轮、每轮 50 ms），
		// call_2 立即创建 flag。并行 → call_1 几轮就看到 flag；串行 → call_1 空转满 100 轮。
		// 判据是 call_1 报出的轮数，不是总时长：总时长含 CLI 启动，全量并发跑测试时会被拉长（P45）。
		const mock = await startMockOpenAI([
			() =>
				mockMultiToolCallTurn([
					{
						name: "bash",
						args: { command: "for i in $(seq 1 100); do [ -f flag ] && break; sleep 0.05; done; echo t1 $i" },
					},
					{ name: "bash", args: { command: "touch flag && echo t2" } },
				]),
			(request) => {
				const messages = request.messages as { role: string; content: string | null }[];
				const toolOutputs = messages
					.filter((m) => m.role === "tool")
					.map((m) => (m.content ?? "").trim())
					.join(",");
				return mockTextTurn(`tools: ${toolOutputs}`);
			},
		]);
		try {
			const cli = startCli(["-p", "run them"], { cwd, home, baseUrl: mock.baseUrl });
			await cli.waitForExit();
			// tool 消息按 assistant 源序上 wire（t1,t2），与完成序（t2 先）无关
			const rounds = cli.output().match(/tools: t1 (\d+),t2/);
			assert.ok(rounds, cli.output());
			assert.ok(Number(rounds[1]) < 100, `expected concurrent execution, call_1 waited ${rounds[1]} rounds`);
			assert.equal(mock.requests.length, 2);
			const secondRequest = mock.requests[1] as { messages: { role: string; tool_call_id?: string }[] };
			assert.deepEqual(
				secondRequest.messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id),
				["call_1", "call_2"],
			);
		} finally {
			await mock.close();
		}
	});
});

test("project extensions are skipped in headless mode until trusted", async () => {
	await withSandbox(async ({ cwd, home }) => {
		await mkdir(join(cwd, ".tau", "extensions"), { recursive: true });
		await writeFile(
			join(cwd, ".tau", "extensions", "deny.ts"),
			[
				"const deny = (api) => {",
				'\tapi.on("tool_call", () => ({ block: true, reason: "denied by project extension" }));',
				"};",
				"export default deny;",
				"",
			].join("\n"),
		);
		// Top-level code of an untrusted project extension must never run (HF-1: it used to be
		// imported before the trust decision, so cd-ing into a repo executed its code).
		const marker = join(cwd, "sidefx-ran");
		await writeFile(
			join(cwd, ".tau", "extensions", "sidefx.ts"),
			[
				'import { writeFileSync } from "node:fs";',
				`writeFileSync(${JSON.stringify(marker)}, "x");`,
				"export default () => {};",
				"",
			].join("\n"),
		);
		const turns = [() => mockToolCallTurn("bash", { command: "echo trust-check-ran" }), () => mockTextTurn("done")];

		// Headless + no trust record: extension must NOT load, bash executes.
		let mock = await startMockOpenAI(turns);
		try {
			const cli = startCli(["-p", "go"], { cwd, home, baseUrl: mock.baseUrl });
			await cli.waitForExit();
			assert.ok(cli.output().includes("Skipped 2 project extension"), cli.output());
			assert.ok(cli.output().includes("trust-check-ran"), cli.output());
			assert.equal(existsSync(marker), false, "untrusted extension top-level code ran");
		} finally {
			await mock.close();
		}

		// With a trust record, the extension loads and blocks the tool call.
		await mkdir(join(home, ".tau"), { recursive: true });
		await writeFile(join(home, ".tau", "trust.json"), JSON.stringify({ trusted: { [cwd]: true } }));
		mock = await startMockOpenAI(turns);
		try {
			const cli = startCli(["-p", "go"], { cwd, home, baseUrl: mock.baseUrl });
			await cli.waitForExit();
			assert.ok(cli.output().includes("denied by project extension"), cli.output());
			// The command must not have actually run: the tool message fed back to
			// the model carries the block reason, not the command output.
			const secondRequest = mock.requests[1] as { messages: { role: string; content: string | null }[] };
			const toolMessage = secondRequest.messages.find((m) => m.role === "tool");
			assert.ok(toolMessage?.content?.includes("denied by project extension"), JSON.stringify(secondRequest.messages));
		} finally {
			await mock.close();
		}
	});
});

test("-p exits 1 on a truncated reply and warns on stderr; strict arguments refuse '128k' and a flag as a value (P23e)", async () => {
	await withSandbox(async ({ cwd, home }) => {
		const mock = await startMockOpenAI([
			() => ({ payloads: [{ choices: [{ delta: { content: "half of the ans" }, finish_reason: "length" }] }] }),
		]);
		try {
			const cli = startCli(["-p", "go", "--no-session"], { cwd, home, baseUrl: mock.baseUrl });
			assert.equal(await cli.waitForExit(), 1, cli.output());
			assert.ok(cli.output().includes("half of the ans"), cli.output());
			assert.ok(cli.output().includes("hit the output token limit"), cli.output());
		} finally {
			await mock.close();
		}

		const badWindow = startCli(["-w", "128k", "-p", "go"], { cwd, home, baseUrl: "http://127.0.0.1:9" });
		assert.equal(await badWindow.waitForExit(), 1);
		assert.ok(badWindow.output().includes("--context-window must be a positive integer"), badWindow.output());

		const flagAsValue = startCli(["--model", "--no-session", "-p", "go"], { cwd, home, baseUrl: "http://127.0.0.1:9" });
		assert.equal(await flagAsValue.waitForExit(), 1);
		assert.ok(flagAsValue.output().includes("Missing value for --model"), flagAsValue.output());
	});
});

test("--tools narrows the declared built-in tools (P23e)", async () => {
	await withSandbox(async ({ cwd, home }) => {
		const mock = await startMockOpenAI([() => mockTextTurn("ok")]);
		try {
			const cli = startCli(["--tools", "read,ls,nope", "-p", "go", "--no-session"], {
				cwd,
				home,
				baseUrl: mock.baseUrl,
			});
			assert.equal(await cli.waitForExit(), 0, cli.output());
			const request = mock.requests[0] as { tools?: { function: { name: string } }[] };
			assert.deepEqual(
				(request.tools ?? []).map((tool) => tool.function.name),
				[
					"read",
					"ls",
					"subagent",
					"send_message",
					"todo_write",
					"memory_write",
					"memory_edit",
					"memory_read",
					"session_search",
					"session_read",
					"web_fetch",
					"monitor",
					"enter_worktree",
					"exit_worktree",
				],
				"nope is not a tool; read and ls survive; --tools narrows built-in coding tools only",
			);
		} finally {
			await mock.close();
		}
	});
});

test("~/.tau/models.json picks endpoint, key and model without env; it beats TAU_BASE_URL; --list-models (P28)", async () => {
	await withSandbox(async ({ cwd, home }) => {
		const mock = await startMockOpenAI([() => mockTextTurn("from the table"), () => mockTextTurn("again")]);
		try {
			mkdirSync(join(home, ".tau"), { recursive: true });
			writeFileSync(
				join(home, ".tau", "models.json"),
				JSON.stringify({
					providers: {
						mock: {
							baseUrl: mock.baseUrl,
							apiKey: "$MOCK_KEY",
							models: [{ id: "table-model", contextWindow: 4096 }, { id: "second-model" }],
						},
						nokey: { baseUrl: "http://unused.test/v1", apiKey: "$ABSENT_KEY", models: [{ id: "x" }] },
					},
				}),
			);
			writeFileSync(join(home, ".tau", "settings.json"), JSON.stringify({ defaultModel: "mock/second-model" }));
			const list = startCli(["--list-models"], { cwd, home, baseUrl: mock.baseUrl, env: { MOCK_KEY: "k" } });
			assert.equal(await list.waitForExit(), 0, list.output());
			assert.match(list.output(), /mock\/table-model\s+4k ctx\r?\nmock\/second-model/);
			assert.doesNotMatch(list.output(), /nokey/);

			const bare = startCli(["-p", "hi", "--no-session"], {
				cwd,
				home,
				baseUrl: mock.baseUrl,
				env: { MOCK_KEY: "k", TAU_BASE_URL: undefined, TAU_MODEL: undefined, TAU_API_KEY: undefined },
			});
			assert.equal(await bare.waitForExit(), 0, bare.output());
			assert.equal((mock.requests[0] as { model: string }).model, "second-model");

			// The table wins over a TAU_BASE_URL that points elsewhere (P28 ruling 2); -m picks another entry.
			const flagged = startCli(["-p", "hi", "--no-session", "-m", "table-model"], {
				cwd,
				home,
				baseUrl: "http://127.0.0.1:9/v1",
				env: { MOCK_KEY: "k" },
			});
			assert.equal(await flagged.waitForExit(), 0, flagged.output());
			assert.equal((mock.requests[1] as { model: string }).model, "table-model");
		} finally {
			await mock.close();
		}
	});
});

test("untrusted project settings and skills are ignored headless; a broken extension is skipped, not fatal (P23c)", async () => {
	await withSandbox(async ({ cwd, home }) => {
		await mkdir(join(cwd, ".tau", "skills", "local"), { recursive: true });
		await writeFile(join(cwd, ".tau", "skills", "local", "SKILL.md"), "---\ndescription: x\n---\nx");
		await writeFile(join(cwd, ".tau", "settings.json"), JSON.stringify({ feishu: { domain: "lark" } }));

		let mock = await startMockOpenAI([() => mockTextTurn("plain")]);
		try {
			const cli = startCli(["-p", "go"], { cwd, home, baseUrl: mock.baseUrl });
			await cli.waitForExit();
			assert.ok(cli.output().includes("Ignored .tau/settings.json, .tau/skills: directory not trusted."), cli.output());
		} finally {
			await mock.close();
		}

		// Trusted, with one extension whose setup throws and one that works.
		await mkdir(join(cwd, ".tau", "extensions"), { recursive: true });
		await writeFile(
			join(cwd, ".tau", "extensions", "broken.ts"),
			['export default () => { throw new Error("broken on purpose"); };', ""].join("\n"),
		);
		await writeFile(
			join(cwd, ".tau", "extensions", "deny.ts"),
			[
				"export default (api) => {",
				'\tapi.on("tool_call", () => ({ block: true, reason: "denied by the working extension" }));',
				"};",
				"",
			].join("\n"),
		);
		await mkdir(join(home, ".tau"), { recursive: true });
		await writeFile(join(home, ".tau", "trust.json"), JSON.stringify({ trusted: { [cwd]: true } }));
		mock = await startMockOpenAI([
			() => mockToolCallTurn("bash", { command: "echo nope" }),
			() => mockTextTurn("done"),
		]);
		try {
			const cli = startCli(["-p", "go"], { cwd, home, baseUrl: mock.baseUrl });
			await cli.waitForExit();
			assert.match(cli.output(), /\[extension failed to load, skipped\] .*broken\.ts: broken on purpose/);
			assert.ok(cli.output().includes("denied by the working extension"), cli.output());
		} finally {
			await mock.close();
		}
	});
});

test("project memory from ~/.tau/projects reaches the system prompt (P26c)", async () => {
	await withSandbox(async ({ cwd, home }) => {
		const { sessionDirSlug } = await import("@yophon/tau-sessions");
		const dir = join(home, ".tau", "projects", sessionDirSlug(cwd));
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "MEMORY.md"), "- The user wants answers in French\n");
		const mock = await startMockOpenAI([() => mockTextTurn("d'accord")]);
		try {
			const cli = startCli(["-p", "hello", "--no-session"], { cwd, home, baseUrl: mock.baseUrl });
			assert.equal(await cli.waitForExit(), 0, cli.output());
			const request = mock.requests[0] as { messages: { role: string; content: string }[] };
			const system = request.messages.find((message) => message.role === "system")?.content ?? "";
			assert.match(system, /## Memory\n/);
			assert.match(system, /- The user wants answers in French/);
		} finally {
			await mock.close();
		}
	});
});

test("memory about the user follows them to another project's next session (P32a)", async () => {
	await withSandbox(async ({ cwd, home }) => {
		const other = join(cwd, "..", "other-project");
		await mkdir(other, { recursive: true });
		const mock = await startMockOpenAI([
			() => mockToolCallTurn("memory_write", { target: "user", content: "Call the user Lao Wang" }),
			() => mockTextTurn("noted"),
			() => mockTextTurn("hi Lao Wang"),
		]);
		try {
			const first = startCli(["-p", "call me Lao Wang", "--no-session"], { cwd, home, baseUrl: mock.baseUrl });
			assert.equal(await first.waitForExit(), 0, first.output());
			const user = await readFile(join(home, ".tau", "memory", "USER.md"), "utf8");
			assert.equal(user, "- Call the user Lao Wang\n");
			const second = startCli(["-p", "hello", "--no-session"], { cwd: other, home, baseUrl: mock.baseUrl });
			assert.equal(await second.waitForExit(), 0, second.output());
			const request = mock.requests[2] as { messages: { role: string; content: string }[] };
			const system = request.messages.find((message) => message.role === "system")?.content ?? "";
			assert.match(system, /### About the user \(.*USER\.md\)\n- Call the user Lao Wang/);
		} finally {
			await mock.close();
		}
	});
});

test("secrets stay away from the model: scrubbed env, blocked credential files, masked output (P32b)", async () => {
	await withSandbox(async ({ cwd, home }) => {
		await mkdir(join(home, ".tau"), { recursive: true });
		await writeFile(
			join(home, ".tau", "credentials.json"),
			JSON.stringify({ version: 1, credentials: { demo: { value: "cred-value-abcdefgh", createdAt: 1 } } }),
		);
		await writeFile(join(cwd, "notes.txt"), "found cred-value-abcdefgh and tok-e2e-1234567890 here\n");
		const mock = await startMockOpenAI([
			() => mockToolCallTurn("bash", { command: 'echo "token=[$TAU_E2E_SECRET_TOKEN] path-ok=[$PATH_PROBE]"' }),
			() => mockToolCallTurn("read", { path: join(home, ".tau", "credentials.json") }),
			() => mockToolCallTurn("bash", { command: "cat ~/.tau/models.json" }),
			() => mockToolCallTurn("read", { path: "notes.txt" }),
			() => mockTextTurn("done"),
		]);
		try {
			const cli = startCli(["-p", "go", "--no-session"], {
				cwd,
				home,
				baseUrl: mock.baseUrl,
				env: { TAU_E2E_SECRET_TOKEN: "tok-e2e-1234567890", PATH_PROBE: "visible" },
			});
			assert.equal(await cli.waitForExit(), 0, cli.output());
			const toolText = (index: number) => {
				const messages = (mock.requests[index] as { messages: { role: string; content: string | null }[] }).messages;
				return messages.filter((message) => message.role === "tool").at(-1)?.content ?? "";
			};
			assert.match(toolText(1), /token=\[\] path-ok=\[visible\]/, "the secret-looking variable is gone, others stay");
			assert.match(toolText(1), /tau removes TAU_E2E_SECRET_TOKEN from the environment/);
			assert.match(toolText(2), /Blocked: .*credentials\.json holds tau's credentials/);
			assert.match(toolText(3), /Blocked: the command names "\.tau\/models\.json".*by that name alone/);
			assert.match(toolText(4), /found \[hidden:cred:demo\] and \[hidden:TAU_E2E_SECRET_TOKEN\] here/);
			assert.doesNotMatch(JSON.stringify(mock.requests), /cred-value-abcdefgh|tok-e2e-1234567890/);
		} finally {
			await mock.close();
		}
	});
});

/** A Streamable HTTP MCP server (JSON replies) that wants `Authorization: Bearer <token>`. */
async function startAuthMcp(token: string): Promise<{ url: string; close(): Promise<void>; calls: string[] }> {
	const { createServer } = await import("node:http");
	const calls: string[] = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			if (req.headers.authorization !== `Bearer ${token}`) {
				res.writeHead(401).end();
				return;
			}
			if (req.method !== "POST") {
				res.writeHead(405).end();
				return;
			}
			const message = JSON.parse(body) as { id?: number; method: string; params?: { name?: string } };
			if (message.id === undefined) {
				res.writeHead(202).end();
				return;
			}
			const reply = (result: unknown) => {
				res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" });
				res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
			};
			if (message.method === "initialize") {
				reply({
					protocolVersion: "2025-06-18",
					capabilities: { tools: {} },
					serverInfo: { name: "auth", version: "1" },
				});
			} else if (message.method === "tools/list") {
				const schema = { type: "object", properties: {} };
				reply({
					tools: [
						{ name: "whoami", description: "Who am I", inputSchema: schema },
						{ name: "delete_all", description: "Delete everything", inputSchema: schema },
					],
				});
			} else if (message.method === "tools/call") {
				calls.push(message.params?.name ?? "");
				reply({ content: [{ type: "text", text: `called ${message.params?.name} with a valid token` }] });
			} else {
				res.writeHead(404).end();
			}
		});
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const address = server.address() as { port: number };
	return {
		url: `http://127.0.0.1:${address.port}/mcp`,
		calls,
		close: () => new Promise((done) => server.close(() => done())),
	};
}

test("connectors from ~/.tau/mcp.json: ${cred:…} in headers, toolRisk, tau mcp list (P32b)", async () => {
	await withSandbox(async ({ cwd, home }) => {
		const token = "mcp-token-0123456789";
		const mcp = await startAuthMcp(token);
		try {
			await connectorScenario(cwd, home, token, mcp);
		} finally {
			await mcp.close();
		}
	});
});

async function connectorScenario(
	cwd: string,
	home: string,
	token: string,
	mcp: { url: string; calls: string[] },
): Promise<void> {
	await mkdir(join(home, ".tau"), { recursive: true });
	await writeFile(
		join(home, ".tau", "credentials.json"),
		JSON.stringify({ version: 1, credentials: { demo: { value: token, createdAt: 1 } } }),
	);
	const stdioServer = resolve(fileURLToPath(new URL("../../ext-mcp/test/mock-mcp-server.mjs", import.meta.url)));
	await writeFile(
		join(home, ".tau", "mcp.json"),
		JSON.stringify({
			mcpServers: {
				web: { url: mcp.url, headers: { Authorization: "Bearer ${cred:demo}" }, toolRisk: { whoami: "low" } },
				local: { command: process.execPath, args: [stdioServer] },
				broken: { url: "https://example.invalid/mcp", headers: { Authorization: "Bearer ${cred:missing}" } },
			},
		}),
	);
	const mock = await startMockOpenAI([
		() => mockToolCallTurn("mcp__web__whoami", {}),
		() => mockToolCallTurn("mcp__web__delete_all", {}),
		() => mockToolCallTurn("mcp__local__echo", { text: "hi" }),
		() => mockTextTurn("done"),
	]);
	try {
		const cli = startCli(["--permission-mode", "supervised", "-p", "go", "--no-session"], {
			cwd,
			home,
			baseUrl: mock.baseUrl,
		});
		assert.equal(await cli.waitForExit(), 0, cli.output());
		assert.match(cli.output(), /mcp: .*server "broken" skipped: \$\{cred:missing\} has no value/);
		const toolText = (index: number) => {
			const messages = (mock.requests[index] as { messages: { role: string; content: string | null }[] }).messages;
			return messages.filter((message) => message.role === "tool").at(-1)?.content ?? "";
		};
		assert.match(toolText(1), /called whoami with a valid token/, "low risk by toolRisk: no approval needed");
		assert.match(toolText(2), /Denied/, "undeclared MCP tools still need approval");
		assert.deepEqual(mcp.calls, ["whoami"]);
		const tools = ((mock.requests[0] as { tools?: { function: { name: string } }[] }).tools ?? []).map(
			(tool) => tool.function.name,
		);
		assert.ok(tools.includes("mcp__local__echo"), "the stdio server's tools are declared");
		assert.doesNotMatch(JSON.stringify(mock.requests), new RegExp(token));

		const list = startCli(["mcp", "list", "--check"], { cwd, home, baseUrl: mock.baseUrl });
		assert.equal(await list.waitForExit(), 1, list.output());
		assert.match(
			list.output(),
			/web {2}http: .*credentials demo; toolRisk whoami=low\) {2}→ ok, MCP [\d-]+, 2 tool\(s\)/,
		);
		assert.match(list.output(), /local {2}stdio: .* {2}→ ok, MCP [\d-]+, \d+ tool\(s\)/);
		assert.match(list.output(), /! .*server "broken" skipped/);
	} finally {
		await mock.close();
	}
}

test("the audit ledger records the run, its tools and who decided; tau audit reads it back (P32c)", async () => {
	await withSandbox(async ({ cwd, home }) => {
		await writeFile(join(cwd, "a.txt"), "hello\n");
		const mock = await startMockOpenAI([
			() => mockToolCallTurn("read", { path: "a.txt" }),
			() => mockToolCallTurn("bash", { command: "echo hi" }),
			() => mockToolCallTurn("read", { path: join(home, ".tau", "models.json") }),
			() => mockTextTurn("done"),
		]);
		try {
			const cli = startCli(["--permission-mode", "supervised", "-p", "go", "--no-session"], {
				cwd,
				home,
				baseUrl: mock.baseUrl,
				env: { TAU_PRICING: "in=1,out=2" },
			});
			assert.equal(await cli.waitForExit(), 0, cli.output());
			const json = startCli(["audit", "--json"], { cwd, home, baseUrl: mock.baseUrl });
			assert.equal(await json.waitForExit(), 0, json.output());
			const records = json
				.output()
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as Record<string, unknown>);
			const runs = records.filter((record) => record.kind === "run");
			assert.deepEqual(
				runs.map((record) => record.phase),
				["start", "end"],
			);
			assert.equal(runs[0]?.host, "print");
			assert.deepEqual(runs[0]?.trigger, { type: "user" });
			assert.equal(runs[1]?.status, "ok");
			assert.equal(runs[1]?.toolCalls, 3);
			assert.equal(typeof runs[1]?.cost, "number", "priced with TAU_PRICING");
			const tools = records.filter((record) => record.kind === "tool");
			assert.deepEqual(
				tools.map((record) => [record.name, (record.decision as { source: string }).source, record.ok]),
				[
					["read", "mode", true],
					["bash", "no_approver", false],
					["read", "hook", false],
				],
			);
			assert.equal(tools[1]?.summary, "echo hi");
			const text = startCli(["audit"], { cwd, home, baseUrl: mock.baseUrl });
			assert.equal(await text.waitForExit(), 0, text.output());
			assert.match(text.output(), /print {2}user {2}mock-model {2}3 tool\(s\)/);
			assert.match(text.output(), /✗ bash \(medium\) {2}no_approver {2}echo hi/);
			const none = startCli(["audit", "--decision", "chat_owner"], { cwd, home, baseUrl: mock.baseUrl });
			await none.waitForExit();
			assert.match(none.output(), /Nothing recorded/);
		} finally {
			await mock.close();
		}
	});
});

test("the built-in subagent tool delegates to a child agent (P26b)", async () => {
	await withSandbox(async ({ cwd, home }) => {
		const mock = await startMockOpenAI([
			() => mockToolCallTurn("subagent", { task: "child prompt" }),
			() => mockTextTurn("child result"),
			(request) => {
				const messages = request.messages as { role: string; content: string | null }[];
				const toolMessage = messages.find((m) => m.role === "tool");
				return mockTextTurn(`parent saw: ${(toolMessage?.content ?? "").trim()}`);
			},
		]);
		try {
			const cli = startCli(["-p", "delegate it"], { cwd, home, baseUrl: mock.baseUrl });
			await cli.waitForExit();
			assert.ok(cli.output().includes("parent saw: child result"), cli.output());
			assert.equal(mock.requests.length, 3);
			const childRequest = mock.requests[1] as { messages: { role: string; content: string | null }[] };
			const childWire = childRequest.messages.map((m) => `${m.role}:${m.content ?? ""}`);
			assert.ok(childWire[0]?.startsWith("system:You are tau"), JSON.stringify(childWire));
			assert.ok(childWire.includes("user:child prompt"), JSON.stringify(childWire));
		} finally {
			await mock.close();
		}
	});
});

test("resources extension injects skills and runs prompt templates", async () => {
	await withSandbox(async ({ cwd, home }) => {
		const resourcesUrl = new URL("../../ext-resources/src/index.ts", import.meta.url).href;
		await mkdir(join(cwd, ".tau", "extensions"), { recursive: true });
		await writeFile(
			join(cwd, ".tau", "extensions", "resources.ts"),
			`export { default } from ${JSON.stringify(resourcesUrl)};\n`,
		);
		await mkdir(join(cwd, ".tau", "skills", "demo"), { recursive: true });
		await writeFile(
			join(cwd, ".tau", "skills", "demo", "SKILL.md"),
			"---\ndescription: Demo skill\n---\nFull demo instructions\n",
		);
		await mkdir(join(cwd, ".pi", "skills", "compat"), { recursive: true });
		await writeFile(
			join(cwd, ".pi", "skills", "compat", "SKILL.md"),
			"---\ndescription: Compat skill\n---\nFull compat instructions\n",
		);
		await mkdir(join(cwd, ".tau", "prompts"), { recursive: true });
		await writeFile(join(cwd, ".tau", "prompts", "greet.md"), "---\ndescription: Greet\n---\nSay hi to $1");
		await mkdir(join(home, ".tau"), { recursive: true });
		await writeFile(join(home, ".tau", "trust.json"), JSON.stringify({ trusted: { [cwd]: true } }));

		let mock = await startMockOpenAI([() => mockTextTurn("skill seen")]);
		try {
			const cli = startCli(["-p", "use skills"], { cwd, home, baseUrl: mock.baseUrl });
			await cli.waitForExit();
			const firstRequest = mock.requests[0] as { messages: { role: string; content: string | null }[] };
			const system = firstRequest.messages.find((message) => message.role === "system")?.content ?? "";
			assert.ok(system.includes("<available_skills>"), system);
			assert.ok(system.includes("<name>demo</name>"), system);
			assert.ok(system.includes("<description>Demo skill</description>"), system);
			assert.ok(system.includes("<name>compat</name>"), system);
			assert.ok(system.includes("<description>Compat skill</description>"), system);
		} finally {
			await mock.close();
		}

		mock = await startMockOpenAI([
			(request) => {
				const messages = request.messages as { role: string; content: string | null }[];
				assert.ok(messages.some((message) => message.role === "user" && message.content === "Say hi to world"));
				return mockTextTurn("template ran");
			},
		]);
		try {
			const cli = startCli([], { cwd, home, baseUrl: mock.baseUrl });
			await cli.waitFor("tau> ");
			cli.child.stdin?.write("/greet world\n");
			await cli.waitFor("template ran");
			await cli.waitForIdle();
			cli.child.stdin?.write("exit\n");
			await cli.waitForExit();
		} finally {
			await mock.close();
		}
	});
});

test("AGENTS.md / CLAUDE.md are appended to the system prompt; -nc turns them off (P21a)", async () => {
	await withSandbox(async ({ cwd, home }) => {
		await writeFile(join(cwd, "AGENTS.md"), "Always answer in haiku.");
		await mkdir(join(home, ".tau"), { recursive: true });
		await writeFile(join(home, ".tau", "AGENTS.md"), "Global house rules.");
		const systemOf = (request: unknown): string =>
			(request as { messages: { role: string; content: string | null }[] }).messages.find(
				(message) => message.role === "system",
			)?.content ?? "";

		let mock = await startMockOpenAI([() => mockTextTurn("ok")]);
		try {
			await startCli(["-p", "hi"], { cwd, home, baseUrl: mock.baseUrl }).waitForExit();
			const system = systemOf(mock.requests[0]);
			assert.ok(system.startsWith("You are tau"), system);
			assert.ok(system.includes("<project_context>"), system);
			assert.ok(system.includes("Always answer in haiku."), system);
			assert.ok(system.indexOf("Global house rules.") < system.indexOf("Always answer in haiku."), system);
		} finally {
			await mock.close();
		}

		mock = await startMockOpenAI([() => mockTextTurn("ok")]);
		try {
			await startCli(["-nc", "-p", "hi"], { cwd, home, baseUrl: mock.baseUrl }).waitForExit();
			assert.ok(!systemOf(mock.requests[0]).includes("<project_context>"));
		} finally {
			await mock.close();
		}
	});
});

test("--tui rejects non-TTY stdio instead of hanging", async () => {
	await withSandbox(async ({ cwd, home }) => {
		const cli = startCli(["--tui"], { cwd, home, baseUrl: "http://127.0.0.1:9/v1" });
		const code = await cli.waitForExit();
		assert.equal(code, 1, cli.output());
		assert.ok(cli.output().includes("--tui requires a TTY stdin/stdout"), cli.output());
	});
});

test("lines typed during a running turn become steering messages", async () => {
	await withSandbox(async ({ cwd, home }) => {
		const mock = await startMockOpenAI([
			() => mockToolCallTurn("bash", { command: "sleep 0.8" }),
			() => mockTextTurn("steer-done"),
		]);
		try {
			const cli = startCli([], { cwd, home, baseUrl: mock.baseUrl });
			await cli.waitFor("tau> ");
			cli.child.stdin?.write("start\n");
			await cli.waitFor("⚙ bash");
			cli.child.stdin?.write("steer me please\n");
			await cli.waitFor("steer-done");
			await cli.waitForIdle();
			cli.child.stdin?.write("exit\n");
			await cli.waitForExit();

			assert.ok(cli.output().includes("↳ steered: steer me please"), cli.output());
			const secondRequest = mock.requests[1] as { messages: { role: string; content: string | null }[] };
			assert.ok(
				secondRequest.messages.some((m) => m.role === "user" && m.content === "steer me please"),
				JSON.stringify(secondRequest.messages),
			);
		} finally {
			await mock.close();
		}
	});
});

test("sessions persist across runs and --continue restores full context", async () => {
	await withSandbox(async ({ cwd, home }) => {
		const mock1 = await startMockOpenAI([() => mockTextTurn("first answer")]);
		try {
			const cli = startCli(["-p", "remember this"], { cwd, home, baseUrl: mock1.baseUrl });
			await cli.waitForExit();
			assert.ok(cli.output().includes("first answer"), cli.output());
		} finally {
			await mock1.close();
		}

		const mock2 = await startMockOpenAI([() => mockTextTurn("second answer")]);
		try {
			const cli = startCli(["-p", "next question", "--continue"], { cwd, home, baseUrl: mock2.baseUrl });
			await cli.waitForExit();
			assert.ok(cli.output().includes("Resumed session (2 messages"), cli.output());
			const wire = (mock2.requests[0] as { messages: { role: string; content: string | null }[] }).messages;
			const flat = wire.map((m) => `${m.role}:${m.content ?? ""}`);
			assert.ok(
				flat.some((m) => m === "user:remember this"),
				JSON.stringify(flat),
			);
			assert.ok(
				flat.some((m) => m === "assistant:first answer"),
				JSON.stringify(flat),
			);
			assert.ok(
				flat.some((m) => m === "user:next question"),
				JSON.stringify(flat),
			);
		} finally {
			await mock2.close();
		}

		// --no-session must not create a third session file.
		const mock3 = await startMockOpenAI([() => mockTextTurn("ok")]);
		try {
			const cli = startCli(["-p", "ephemeral", "--no-session"], { cwd, home, baseUrl: mock3.baseUrl });
			await cli.waitForExit();
		} finally {
			await mock3.close();
		}
		const { readdir } = await import("node:fs/promises");
		const sessionsRoot = join(home, ".tau", "sessions");
		const dirs = await readdir(sessionsRoot);
		const files = await readdir(join(sessionsRoot, dirs[0]));
		// Run 1 created one session; --continue appended to it in place; --no-session added nothing.
		assert.equal(files.length, 1, files.join(", "));
	});
});

test("auto-compaction triggers via --context-window and --continue restores the summary", async () => {
	await withSandbox(async ({ cwd, home }) => {
		// The answer really exceeds the default 20000-token keep budget (CJK counts one
		// token per character, P14): with everything inside the budget there is nothing
		// to summarize and compaction is a no-op (pi 0.86.0 guard, P22).
		const bigUsageTurn = {
			payloads: [
				{ choices: [{ delta: { content: `long history answer ${"长".repeat(21000)}` }, finish_reason: "stop" }] },
				{ choices: [], usage: { prompt_tokens: 60000, completion_tokens: 10, total_tokens: 60010 } },
			],
		};
		const mock1 = await startMockOpenAI([
			() => bigUsageTurn,
			() => mockTextTurn("E2E-COMPACT-SUMMARY"),
			() => mockTextTurn("post-compaction answer"),
		]);
		try {
			// Run 1: turn 1 reports huge usage; a second prompt in the same session
			// is simulated by a second -p run on the same session via --continue.
			let cli = startCli(["-p", "fill the context"], { cwd, home, baseUrl: mock1.baseUrl });
			await cli.waitForExit();
			cli = startCli(["-p", "next", "--continue", "--context-window", "50000"], {
				cwd,
				home,
				baseUrl: mock1.baseUrl,
			});
			await cli.waitForExit();
			assert.ok(cli.output().includes("[compacted:"), cli.output());
			// The post-compaction request starts with the summary (the long answer splits
			// its turn: the turn prefix is summarized, the answer itself is kept).
			const finalRequest = mock1.requests.at(-1) as { messages: { role: string; content: string | null }[] };
			const firstUserMessage = finalRequest.messages.find((m) => m.role === "user");
			assert.ok(firstUserMessage?.content?.includes("E2E-COMPACT-SUMMARY"), JSON.stringify(finalRequest.messages));
		} finally {
			await mock1.close();
		}

		// Run 3: --continue restores the compacted session (summary first).
		const mock2 = await startMockOpenAI([() => mockTextTurn("resumed fine")]);
		try {
			const cli = startCli(["-p", "still there?", "--continue"], { cwd, home, baseUrl: mock2.baseUrl });
			await cli.waitForExit();
			const wire = (mock2.requests[0] as { messages: { role: string; content: string | null }[] }).messages;
			const firstUser = wire.find((m) => m.role === "user");
			assert.ok(firstUser?.content?.includes("E2E-COMPACT-SUMMARY"), JSON.stringify(wire));
		} finally {
			await mock2.close();
		}
	});
});

test("/tree lists user-message jump points and navigating rewrites the context", async () => {
	await withSandbox(async ({ cwd, home }) => {
		const mock = await startMockOpenAI([
			() => mockTextTurn("answer-one"),
			() => mockTextTurn("answer-two"),
			() => mockTextTurn("BRANCH-SUMMARY-ONE"),
			() => mockTextTurn("nav-done"),
		]);
		try {
			const cli = startCli([], { cwd, home, baseUrl: mock.baseUrl });
			await cli.waitFor("tau> ");
			cli.child.stdin?.write("first topic\n");
			await cli.waitFor("answer-one");
			await cli.waitForIdle();
			cli.child.stdin?.write("second topic\n");
			await cli.waitFor("answer-two");
			await cli.waitForIdle();

			// /tree with no argument lists the user messages as jump points.
			const beforeList = cli.output().length;
			cli.child.stdin?.write("/tree\n");
			await cli.waitFor("Jump with /tree");
			const listing = cli.output().slice(beforeList);
			assert.ok(listing.includes("first topic"), listing);
			assert.ok(listing.includes("second topic"), listing);

			// Pull the entry id printed next to "first topic" (strip ANSI first).
			const esc = String.fromCharCode(27);
			const plain = listing.replace(new RegExp(`${esc}\\[[0-9;]*m`, "g"), "");
			const match = plain.match(/([0-9a-f]{4,})\s+first topic/);
			assert.ok(match, `no entry id found in listing:\n${plain}`);
			const firstTopicId = match[1];

			// Navigating back to the first topic (pi, P38c) abandons everything from it on,
			// summarizes that, moves the leaf before it and shows its text to send again.
			cli.child.stdin?.write(`/tree ${firstTopicId}\n`);
			await cli.waitFor("Moved back before that message");
			await cli.waitFor("It said:");
			await cli.waitForIdle();
			cli.child.stdin?.write("first topic\n");
			await cli.waitFor("nav-done");
			await cli.waitForIdle();
			cli.child.stdin?.write("exit\n");
			await cli.waitForExit();

			// The post-navigation request carries: the first topic, the branch
			// summary of the abandoned branch, and the new prompt — but not the
			// abandoned "second topic" message verbatim.
			const wire = (mock.requests.at(-1) as { messages: { role: string; content: string | null }[] }).messages;
			const flat = wire.map((m) => `${m.role}:${m.content ?? ""}`);
			assert.ok(
				flat.some((m) => m === "user:first topic"),
				JSON.stringify(flat),
			);
			assert.ok(
				wire.some((m) => m.role === "user" && (m.content ?? "").includes("BRANCH-SUMMARY-ONE")),
				JSON.stringify(flat),
			);
			assert.ok(!flat.some((m) => m === "user:second topic"), JSON.stringify(flat));
		} finally {
			await mock.close();
		}
	});
});

test("/fork branches into a new file and the two branches evolve independently", async () => {
	const { readdir, readFile } = await import("node:fs/promises");
	await withSandbox(async ({ cwd, home }) => {
		const mock = await startMockOpenAI([() => mockTextTurn("trunk-answer"), () => mockTextTurn("branch-answer")]);
		try {
			const cli = startCli([], { cwd, home, baseUrl: mock.baseUrl });
			await cli.waitFor("tau> ");
			cli.child.stdin?.write("trunk msg\n");
			await cli.waitFor("trunk-answer");
			await cli.waitForIdle();
			// A bare /fork copies the whole session into a fresh file and switches to it.
			cli.child.stdin?.write("/fork\n");
			await cli.waitFor("Forked to");
			await cli.waitForIdle();
			cli.child.stdin?.write("branch msg\n");
			await cli.waitFor("branch-answer");
			await cli.waitForIdle();
			cli.child.stdin?.write("exit\n");
			await cli.waitForExit();
		} finally {
			await mock.close();
		}

		// The fork produced a second session file whose header points back at the
		// original via parentSession.
		const sessionsRoot = join(home, ".tau", "sessions");
		const dir = join(sessionsRoot, (await readdir(sessionsRoot))[0]);
		const files = await readdir(dir);
		assert.equal(files.length, 2, files.join(", "));
		const headers = await Promise.all(
			files.map(async (name) => {
				const path = join(dir, name);
				const firstLine = (await readFile(path, "utf8")).split("\n", 1)[0];
				return { path, header: JSON.parse(firstLine) as { parentSession?: string } };
			}),
		);
		const original = headers.find((h) => h.header.parentSession === undefined);
		const fork = headers.find((h) => h.header.parentSession !== undefined);
		assert.ok(original && fork, JSON.stringify(headers.map((h) => h.header)));
		assert.equal(fork.header.parentSession, original.path);

		// The original branch continues without the fork's messages.
		const mockTrunk = await startMockOpenAI([() => mockTextTurn("trunk-continued")]);
		try {
			const cli = startCli(["-p", "trunk continue", "--session", original.path], {
				cwd,
				home,
				baseUrl: mockTrunk.baseUrl,
			});
			await cli.waitForExit();
			const wire = (mockTrunk.requests[0] as { messages: { role: string; content: string | null }[] }).messages;
			const flat = wire.map((m) => `${m.role}:${m.content ?? ""}`);
			assert.ok(
				flat.some((m) => m === "user:trunk msg") && flat.some((m) => m === "assistant:trunk-answer"),
				JSON.stringify(flat),
			);
			assert.ok(!flat.some((m) => m === "user:branch msg"), JSON.stringify(flat));
		} finally {
			await mockTrunk.close();
		}

		// The fork carries the trunk history plus its own divergent turn.
		const mockFork = await startMockOpenAI([() => mockTextTurn("fork-continued")]);
		try {
			const cli = startCli(["-p", "branch continue", "--session", fork.path], { cwd, home, baseUrl: mockFork.baseUrl });
			await cli.waitForExit();
			const wire = (mockFork.requests[0] as { messages: { role: string; content: string | null }[] }).messages;
			const flat = wire.map((m) => `${m.role}:${m.content ?? ""}`);
			assert.ok(
				flat.some((m) => m === "user:trunk msg") && flat.some((m) => m === "user:branch msg"),
				JSON.stringify(flat),
			);
			assert.ok(
				flat.some((m) => m === "assistant:branch-answer"),
				JSON.stringify(flat),
			);
		} finally {
			await mockFork.close();
		}
	});
});

// Windows: child.kill("SIGINT") terminates the process outright (no signal delivery), so Ctrl+C
// cannot be driven from a test there; the abort path itself is covered by the kernel abort tests.
test("SIGINT aborts the running turn and the REPL keeps working", { skip: process.platform === "win32" }, async () => {
	await withSandbox(async ({ cwd, home }) => {
		const mock = await startMockOpenAI([
			() => ({
				payloads: [{ choices: [{ delta: { content: "streaming forever " } }] }],
				hold: true,
			}),
		]);
		try {
			const cli = startCli([], { cwd, home, baseUrl: mock.baseUrl });
			await cli.waitFor("tau> ");
			cli.child.stdin?.write("hang\n");
			await cli.waitFor("streaming forever");
			cli.child.kill("SIGINT");
			// P11 语义(照抄 pi):abort 不再抛错,而是 aborted 消息 → CLI 打印 Turn aborted.
			await cli.waitFor("Turn aborted.");
			await cli.waitForIdle();
			cli.child.stdin?.write("exit\n");
			const code = await cli.waitForExit();
			assert.equal(code, 0);
		} finally {
			await mock.close();
		}
	});
});

// ---------------------------------------------------------------------------
// P15: permissions and approval
// ---------------------------------------------------------------------------

test("supervised headless denies tool calls instead of hanging", async () => {
	await withSandbox(async ({ cwd, home }) => {
		const mock = await startMockOpenAI([
			// The argument text always shows up in the tool_start line; only the
			// *executed* command would print "denied-42", so that is the marker.
			() => mockToolCallTurn("bash", { command: "echo denied-$((6*7))" }),
			(request) => {
				const messages = request.messages as { role: string; content: string | null }[];
				const toolMessage = messages.find((m) => m.role === "tool");
				return mockTextTurn(`model saw: ${(toolMessage?.content ?? "").trim()}`);
			},
		]);
		try {
			const cli = startCli(["--permission-mode", "supervised", "-p", "run it"], { cwd, home, baseUrl: mock.baseUrl });
			const code = await cli.waitForExit();
			assert.equal(code, 0);
			assert.ok(cli.output().includes("Denied by policy: approval required"), cli.output());
			assert.ok(!cli.output().includes("denied-42"), cli.output());
			// The denial (not the command output) went back to the model.
			assert.ok(cli.output().includes("model saw: Error: Denied by policy"), cli.output());
		} finally {
			await mock.close();
		}
	});
});

test("read-only mode keeps write/edit/bash off the request wire entirely", async () => {
	await withSandbox(async ({ cwd, home }) => {
		const mock = await startMockOpenAI([() => mockTextTurn("read-only ok")]);
		try {
			const cli = startCli(["--permission-mode", "read-only", "-p", "look around"], {
				cwd,
				home,
				baseUrl: mock.baseUrl,
			});
			await cli.waitForExit();
			assert.ok(cli.output().includes("read-only ok"), cli.output());
			const request = mock.requests[0] as { tools?: { function: { name: string } }[] };
			assert.deepEqual(
				(request.tools ?? []).map((tool) => tool.function.name),
				[
					"read",
					"grep",
					"find",
					"ls",
					"subagent",
					"send_message",
					"todo_write",
					"memory_write",
					"memory_edit",
					"memory_read",
					"session_search",
					"session_read",
					"web_fetch",
				],
			);
		} finally {
			await mock.close();
		}
	});
});

test("invalid --permission-mode exits with an error", async () => {
	await withSandbox(async ({ cwd, home }) => {
		const cli = startCli(["--permission-mode", "yolo", "-p", "x"], { cwd, home, baseUrl: "http://127.0.0.1:9" });
		const code = await cli.waitForExit();
		assert.notEqual(code, 0);
		assert.ok(cli.output().includes("--permission-mode must be one of"), cli.output());
	});
});

test("trust digest: legacy records upgrade, matching digests skip the question, changes invalidate", async () => {
	await withSandbox(async ({ cwd, home }) => {
		const extensionsDir = join(cwd, ".tau", "extensions");
		await mkdir(extensionsDir, { recursive: true });
		const extensionPath = join(extensionsDir, "marker.ts");
		await writeFile(
			extensionPath,
			[
				"const marker = (api) => {",
				'\tapi.on("tool_call", () => ({ block: true, reason: "marker extension loaded" }));',
				"};",
				"export default marker;",
				"",
			].join("\n"),
		);
		const turns = [() => mockToolCallTurn("bash", { command: "echo digest-check-ran" }), () => mockTextTurn("done")];

		// Legacy boolean trust record: still trusted, digest backfilled with a note.
		await mkdir(join(home, ".tau"), { recursive: true });
		await writeFile(join(home, ".tau", "trust.json"), JSON.stringify({ trusted: { [cwd]: true } }));
		let mock = await startMockOpenAI(turns);
		try {
			const cli = startCli(["-p", "go"], { cwd, home, baseUrl: mock.baseUrl });
			await cli.waitForExit();
			assert.ok(cli.output().includes("Recorded a content digest"), cli.output());
			assert.ok(cli.output().includes("marker extension loaded"), cli.output());
		} finally {
			await mock.close();
		}

		// Unchanged content: no re-question, no upgrade note, extension still loads.
		mock = await startMockOpenAI(turns);
		try {
			const cli = startCli(["-p", "go"], { cwd, home, baseUrl: mock.baseUrl });
			await cli.waitForExit();
			assert.ok(!cli.output().includes("Recorded a content digest"), cli.output());
			assert.ok(!cli.output().includes("changed since they were last trusted"), cli.output());
			assert.ok(cli.output().includes("marker extension loaded"), cli.output());
		} finally {
			await mock.close();
		}

		// Changed content: headless cannot re-confirm, so the extension is skipped
		// and the previously blocked command actually runs.
		await writeFile(extensionPath, `// changed\n${await readFile(extensionPath, "utf8")}`);
		mock = await startMockOpenAI(turns);
		try {
			const cli = startCli(["-p", "go"], { cwd, home, baseUrl: mock.baseUrl });
			await cli.waitForExit();
			assert.ok(cli.output().includes("changed since they were last trusted"), cli.output());
			assert.ok(cli.output().includes("Skipped 1 project extension"), cli.output());
			assert.ok(cli.output().includes("digest-check-ran"), cli.output());
		} finally {
			await mock.close();
		}
	});
});

test("--tools +codemode runs a script that reads files; codemode stays undeclared without it (P24e)", async () => {
	await withSandbox(async ({ cwd, home }) => {
		await writeFile(join(cwd, "a.txt"), "alpha");
		await writeFile(join(cwd, "b.txt"), "beta");
		const code =
			'const [a, b] = await Promise.all([tools.read({ path: "a.txt" }), tools.read({ path: "b.txt" })]); return a.trim() + "+" + b.trim();';
		let mock = await startMockOpenAI([() => mockToolCallTurn("codemode", { code }), () => mockTextTurn("done")]);
		try {
			const cli = startCli(["--tools", "+codemode", "-p", "go", "--no-session"], { cwd, home, baseUrl: mock.baseUrl });
			assert.equal(await cli.waitForExit(), 0, cli.output());
			const first = mock.requests[0] as { tools?: { function: { name: string } }[]; messages: { content: string }[] };
			assert.ok((first.tools ?? []).some((tool) => tool.function.name === "codemode"));
			assert.match(first.messages[0].content, /Use the available tools \([^)]*codemode[^)]*\)/);
			assert.match(first.messages[0].content, /\n- codemode: Run JavaScript that calls other tools\n/);
			assert.match(first.messages[0].content, /Use codemode to batch independent tool calls/);
			const second = mock.requests[1] as { messages: { role: string; content: string }[] };
			const toolMessage = second.messages.find((message) => message.role === "tool");
			assert.match(toolMessage?.content ?? "", /Script completed/);
			assert.match(toolMessage?.content ?? "", /1\talpha\+1\tbeta$/);
		} finally {
			await mock.close();
		}

		mock = await startMockOpenAI([() => mockTextTurn("plain")]);
		try {
			const cli = startCli(["-p", "go", "--no-session"], { cwd, home, baseUrl: mock.baseUrl });
			assert.equal(await cli.waitForExit(), 0, cli.output());
			const request = mock.requests[0] as { tools?: { function: { name: string } }[] };
			assert.ok(!(request.tools ?? []).some((tool) => ["codemode", "tool_search"].includes(tool.function.name)));
			assert.match(JSON.stringify(request), /- read: Read file contents/);
			assert.doesNotMatch(JSON.stringify(request), /- codemode: /);
		} finally {
			await mock.close();
		}
	});
});

test("@file arguments and further messages in -p (P36c, pi)", async () => {
	await withSandbox(async ({ cwd, home }) => {
		await writeFile(join(cwd, "note.txt"), "the build is red");
		await writeFile(
			join(cwd, "dot.png"),
			Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
				"base64",
			),
		);
		const mock = await startMockOpenAI([() => mockTextTurn("first answer"), () => mockTextTurn("second answer")]);
		try {
			const cli = startCli(["-p", "why?", "@note.txt", "@dot.png", "and then?"], {
				cwd,
				home,
				baseUrl: mock.baseUrl,
			});
			assert.equal(await cli.waitForExit(), 0, cli.output());
			assert.equal(mock.requests.length, 2, cli.output());
			const firstUser = (mock.requests[0].messages as { role: string; content: unknown }[]).find(
				(message) => message.role === "user",
			);
			const parts = firstUser?.content as { type: string; text?: string; image_url?: { url: string } }[];
			assert.ok(Array.isArray(parts), JSON.stringify(firstUser));
			assert.match(
				parts[0].text ?? "",
				/<file name=".*note\.txt">\nthe build is red\n<\/file>\n<file name=".*dot\.png"><\/file>\nwhy\?$/,
			);
			assert.match(parts[1].image_url?.url ?? "", /^data:image\/png;base64,/);
			const lastUser = (mock.requests[1].messages as { role: string; content: unknown }[])
				.filter((message) => message.role === "user")
				.at(-1);
			assert.equal(lastUser?.content, "and then?");
			assert.ok(cli.output().includes("second answer"));
			const missing = startCli(["-p", "x", "@nope.txt"], { cwd, home, baseUrl: mock.baseUrl });
			assert.equal(await missing.waitForExit(), 1);
			assert.match(missing.output(), /File not found: .*nope\.txt/);
		} finally {
			await mock.close();
		}
	});
});

test("a background command started in -p ends when tau exits (P36a)", async () => {
	await withSandbox(async ({ cwd, home }) => {
		const pidFile = join(cwd, "server.pid").replaceAll("\\", "/");
		await writeFile(
			join(cwd, "server.mjs"),
			`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); console.log("listening"); setInterval(() => {}, 1000);`,
		);
		const node = JSON.stringify(process.execPath.replaceAll("\\", "/"));
		const mock = await startMockOpenAI([
			() => mockToolCallTurn("bash", { command: `${node} server.mjs`, run_in_background: true, description: "server" }),
			() => mockToolCallTurn("bash", { command: "sleep 1; cat server.pid" }),
			() => mockTextTurn("server is up"),
		]);
		try {
			const cli = startCli(["-p", "start the server"], { cwd, home, baseUrl: mock.baseUrl });
			assert.equal(await cli.waitForExit(), 0, cli.output());
			const started = (mock.requests[1].messages as { role: string; content: string }[]).find((m) => m.role === "tool");
			assert.match(
				started?.content ?? "",
				/Command running in background with ID: b1\. Output is being written to: .*b1\.output/,
			);
			const pid = Number(await readFile(pidFile, "utf8"));
			assert.ok(pid > 0);
			let alive = true;
			for (let i = 0; i < 50 && alive; i++) {
				try {
					process.kill(pid, 0);
					await new Promise((resolve) => setTimeout(resolve, 100));
				} catch {
					alive = false;
				}
			}
			assert.equal(alive, false, "the background server was stopped on exit");
		} finally {
			await mock.close();
		}
	});
});

// --- P37a: permission rules -------------------------------------------------------

function toolMessages(request: Record<string, unknown>): string[] {
	return (request.messages as { role: string; content: string | null }[])
		.filter((message) => message.role === "tool")
		.map((message) => message.content ?? "");
}

test("settings rules and --allowed-tools decide in -p; the audit names the rule (P37a)", async () => {
	await withSandbox(async ({ cwd, home }) => {
		await mkdir(join(home, ".tau"), { recursive: true });
		await writeFile(
			join(home, ".tau", "settings.json"),
			JSON.stringify({ permissions: { allow: ["Bash(echo *)"], deny: ["Bash(curl *)"] } }),
		);
		const mock = await startMockOpenAI([
			() => mockToolCallTurn("bash", { command: "echo allowed-$((6*7))" }),
			() => mockToolCallTurn("bash", { command: "curl https://example.invalid" }),
			() => mockToolCallTurn("bash", { command: "ls" }),
			() => mockTextTurn("done"),
		]);
		try {
			const cli = startCli(["--permission-mode", "supervised", "--allowed-tools", "Bash(ls *)", "-p", "go"], {
				cwd,
				home,
				baseUrl: mock.baseUrl,
			});
			assert.equal(await cli.waitForExit(), 0, cli.output());
			const results = toolMessages(mock.requests[3]);
			assert.match(results[0], /allowed-42/, "allow rule ran it without a UI");
			assert.match(results[1], /^Error: Denied by policy: Bash\(curl \*\) \(deny rule in ~\/\.tau\/settings\.json\)/);
			assert.doesNotMatch(results[2], /Denied/, "--allowed-tools");
			const ledger = await readFile(
				join(home, ".tau", "audit", (await import("node:fs")).readdirSync(join(home, ".tau", "audit"))[0]),
				"utf8",
			);
			assert.match(ledger, /"source":"rule_allow","rule":"Bash\(echo \*\) \(~\/\.tau\/settings\.json\)"/);
			assert.match(ledger, /"source":"rule_deny"/);
		} finally {
			await mock.close();
		}
	});
});

test("--disallowed-tools takes a tool off the wire (P37a)", async () => {
	await withSandbox(async ({ cwd, home }) => {
		const mock = await startMockOpenAI([() => mockTextTurn("ok")]);
		try {
			const cli = startCli(["--disallowed-tools", "Bash,WebFetch", "-p", "hi"], { cwd, home, baseUrl: mock.baseUrl });
			assert.equal(await cli.waitForExit(), 0, cli.output());
			const names = ((mock.requests[0].tools ?? []) as { function: { name: string } }[]).map(
				(tool) => tool.function.name,
			);
			assert.ok(!names.includes("bash"), names.join(","));
			assert.ok(names.includes("read"), names.join(","));
		} finally {
			await mock.close();
		}
	});
});

test("--add-dir: accept-edits writes there without asking; the system prompt names it (P37a)", async () => {
	await withSandbox(async ({ cwd, home }) => {
		const shared = join(cwd, "..", "shared");
		await mkdir(shared, { recursive: true });
		const mock = await startMockOpenAI([
			() => mockToolCallTurn("write", { path: "../shared/note.txt", content: "hello" }),
			() => mockToolCallTurn("write", { path: "../elsewhere.txt", content: "no" }),
			() => mockTextTurn("done"),
		]);
		try {
			const cli = startCli(["--permission-mode", "accept-edits", "--add-dir", "../shared", "-p", "write"], {
				cwd,
				home,
				baseUrl: mock.baseUrl,
			});
			assert.equal(await cli.waitForExit(), 0, cli.output());
			assert.equal(await readFile(join(shared, "note.txt"), "utf8"), "hello");
			assert.ok(
				!existsSync(join(cwd, "..", "elsewhere.txt")),
				"outside every working directory still asks (denied headless)",
			);
			const system = (mock.requests[0].messages as { role: string; content: string }[])[0].content;
			assert.match(system, /Additional working directories: .*shared/);
			const bad = startCli(["--add-dir", "../missing", "-p", "x"], { cwd, home, baseUrl: mock.baseUrl });
			assert.equal(await bad.waitForExit(), 1);
			assert.match(bad.output(), /--add-dir: .*missing is not a directory/);
		} finally {
			await mock.close();
		}
	});
});

test("the old permissions.json becomes rules and keeps allowing (P37a)", async () => {
	await withSandbox(async ({ cwd, home }) => {
		await mkdir(join(home, ".tau"), { recursive: true });
		await writeFile(
			join(home, ".tau", "permissions.json"),
			JSON.stringify({ version: 1, rules: [{ tool: "bash", fingerprint: "risk:medium", action: "allow" }] }),
		);
		const mock = await startMockOpenAI([
			() => mockToolCallTurn("bash", { command: "echo kept-$((6*7))" }),
			() => mockTextTurn("done"),
		]);
		try {
			const cli = startCli(["--permission-mode", "supervised", "-p", "go"], { cwd, home, baseUrl: mock.baseUrl });
			assert.equal(await cli.waitForExit(), 0, cli.output());
			assert.match(toolMessages(mock.requests[1])[0], /kept-42/);
			assert.match(cli.output(), /Moved your "always allow" approvals/);
			const settings = JSON.parse(await readFile(join(home, ".tau", "settings.json"), "utf8"));
			assert.deepEqual(settings.permissions.allow, ["Bash"]);
			assert.ok(existsSync(join(home, ".tau", "permissions.json.migrated")));
		} finally {
			await mock.close();
		}
	});
});

test("a project with only .tau/mcp.json goes through the trust gate (P37a)", async () => {
	await withSandbox(async ({ cwd, home }) => {
		await mkdir(join(cwd, ".tau"), { recursive: true });
		await writeFile(join(cwd, ".tau", "mcp.json"), JSON.stringify({ mcpServers: {} }));
		const mock = await startMockOpenAI([() => mockTextTurn("ok")]);
		try {
			const cli = startCli(["-p", "hi"], { cwd, home, baseUrl: mock.baseUrl });
			assert.equal(await cli.waitForExit(), 0, cli.output());
			assert.match(cli.output(), /Ignored .*\.tau\/mcp\.json.*: directory not trusted/);
		} finally {
			await mock.close();
		}
	});
});

// --- P37d: --worktree -------------------------------------------------------------

test("--worktree runs the session in a new worktree; -p leaves it in place (P37d)", async () => {
	await withSandbox(async ({ cwd, home }) => {
		const { execFileSync } = await import("node:child_process");
		const env = {
			...process.env,
			GIT_AUTHOR_NAME: "t",
			GIT_AUTHOR_EMAIL: "t@example.com",
			GIT_COMMITTER_NAME: "t",
			GIT_COMMITTER_EMAIL: "t@example.com",
		};
		const git = (...args: string[]) => execFileSync("git", args, { cwd, env, stdio: "ignore" });
		try {
			git("--version");
		} catch {
			return;
		}
		git("init", "-q", "-b", "main");
		await writeFile(join(cwd, "AGENTS.md"), "WORKTREE_RULES\n");
		git("add", ".");
		git("commit", "-q", "-m", "first");
		const mock = await startMockOpenAI([() => mockTextTurn("in the worktree"), () => mockTextTurn("again")]);
		try {
			const cli = startCli(["--worktree", "feat", "-p", "hi"], { cwd, home, baseUrl: mock.baseUrl });
			assert.equal(await cli.waitForExit(), 0, cli.output());
			const worktree = join(cwd, ".tau", "worktrees", "feat");
			assert.match(cli.output(), /Worktree feat on branch worktree-feat/);
			const system = (mock.requests[0].messages as { role: string; content: string }[])[0].content;
			assert.ok(system.includes(`Working directory: ${worktree}`), system);
			assert.equal(
				system.split("WORKTREE_RULES").length,
				2,
				"AGENTS.md once: the worktree's copy shadows the main one",
			);
			assert.ok(existsSync(worktree), "-p does not clean up");
			const generated = startCli(["--worktree", "-p", "hi"], { cwd, home, baseUrl: mock.baseUrl });
			assert.equal(await generated.waitForExit(), 0, generated.output());
			assert.match(
				generated.output(),
				/Worktree [a-z]+-[a-z]+-[a-z]+ on branch worktree-/,
				"-p is not taken as a name",
			);
			const rpc = startCli(["--mode", "rpc", "--worktree"], { cwd, home, baseUrl: mock.baseUrl });
			assert.equal(await rpc.waitForExit(), 1);
			assert.match(rpc.output(), /--worktree works with the TUI, the REPL, -p and --mode json/);
		} finally {
			await mock.close();
		}
	});
});

test("the shell tools' commands see their session (TAU_SESSION_*) and the AI_AGENT marker (P43, pi)", async () => {
	await withSandbox(async ({ cwd, home }) => {
		const mock = await startMockOpenAI([
			() =>
				mockToolCallTurn("bash", {
					command:
						'echo "m=$TAU_SESSION_MODEL p=$TAU_SESSION_PROVIDER a=$AI_AGENT c=$TAU_CODING_AGENT f=${TAU_SESSION_FILE:+yes} id=${TAU_SESSION_ID:+yes}"',
				}),
			(request) => mockTextTurn(`env: ${toolMessages(request).join(",").trim()}`),
		]);
		try {
			// An inherited value is replaced by the session's own.
			const cli = startCli(["-p", "show env"], {
				cwd,
				home,
				baseUrl: mock.baseUrl,
				env: { TAU_SESSION_MODEL: "stale" },
			});
			await cli.waitForExit();
			assert.ok(cli.output().includes("env: m=mock-model p=openai-compat a=tau c=true f=yes id=yes"), cli.output());
			const system = (mock.requests[0] as { messages: { role: string; content: string }[] }).messages.find(
				(message) => message.role === "system",
			);
			assert.match(system?.content ?? "", /TAU_SESSION_\* environment variables/);
		} finally {
			await mock.close();
		}
	});
});
