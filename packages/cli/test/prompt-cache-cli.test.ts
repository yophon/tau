// P127: the whole CLI keeps the prompt prefix too — the system prompt is put together here, from the
// working directory, memory, skills and the tools' own lines, and none of that may move between turns.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import { fileURLToPath } from "node:url";
import { mockTextTurn, mockToolCallTurn, startMockOpenAI } from "../../../test-fixtures/mock-openai.ts";
import { protocols } from "../../../test-fixtures/simulation/protocols.ts";

const CLI_PATH = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "tau-p127-")));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

it("over turns and over a session continued in another process", { timeout: 60_000 }, async () => {
	const [home, cwd] = [join(root, "home"), join(root, "project")];
	mkdirSync(join(home, ".tau", "skills", "greet"), { recursive: true });
	mkdirSync(cwd);
	writeFileSync(
		join(home, ".tau", "skills", "greet", "SKILL.md"),
		"---\nname: greet\ndescription: Say hello\n---\nSay hello.\n",
	);
	writeFileSync(join(cwd, "AGENTS.md"), "项目说明。\n");
	spawnSync("git", ["init", "-q"], { cwd });
	const server = await startMockOpenAI([
		// The project changes under the session: a prompt that lists files or the git state would move with it.
		() => mockToolCallTurn("write", { path: "new.txt", content: "一行\n" }),
		() => mockToolCallTurn("bash", { command: "git add -A" }),
		() => mockTextTurn("好了"),
	]);
	const env: Record<string, string | undefined> = {
		...process.env,
		HOME: home,
		TAU_BASE_URL: server.baseUrl,
		TAU_MODEL: "mock",
		TAU_API_KEY: "test",
	};
	for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "TAU_PERMISSION_MODE"])
		delete env[name];
	const tau = async (...args: string[]): Promise<void> => {
		const child = spawn(
			process.execPath,
			["--disable-warning=ExperimentalWarning", CLI_PATH, "--permission-mode", "autonomous", ...args],
			{ cwd, env, stdio: ["ignore", "ignore", "pipe"] },
		);
		let stderr = "";
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			stderr += chunk;
		});
		assert.equal(await new Promise<number | null>((resolve) => child.on("close", resolve)), 0, stderr);
	};
	try {
		await tau("-p", "写个文件");
		await tau("-c", "-p", "再说一句");
	} finally {
		await server.close();
	}
	const turns = server.requests.filter((body) => body.tools).map((body) => protocols.openai.cacheKey(body));
	assert.equal(turns.length, 4);
	for (let i = 1; i < turns.length; i++) {
		const [before, now] = [turns[i - 1], turns[i]];
		assert.deepEqual(now?.tools, before?.tools, `request ${i}: the tools`);
		assert.equal(now?.system, before?.system, `request ${i}: the system prompt`);
		assert.deepEqual(now?.messages.slice(0, before?.messages.length), before?.messages, `request ${i}: the messages`);
	}
});
