// P121: a key only goes to the URL configured with it. Each row of the rule gets a real CLI run against
// a local mock that records the credential header; the vendor default URL (a real host) is checked
// through adHocCredentials instead, so nothing leaves the machine.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { anthropicTextTurn, startMockAnthropic } from "../../../test-fixtures/mock-anthropic.ts";
import { mockTextTurn } from "../../../test-fixtures/mock-openai.ts";
import { adHocCredentials } from "../src/endpoint.ts";

const CLI_PATH = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const children: ChildProcess[] = [];
after(() => {
	for (const child of children) if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
});

/** Every variable the endpoint reads; a run starts with none of them. */
const ENDPOINT_VARS = [
	"TAU_BASE_URL",
	"TAU_API_KEY",
	"TAU_MODEL",
	"TAU_PROVIDER",
	"OPENAI_BASE_URL",
	"OPENAI_API_KEY",
	"ANTHROPIC_BASE_URL",
	"ANTHROPIC_API_KEY",
	"GEMINI_API_KEY",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"http_proxy",
	"https_proxy",
];

function run(args: string[], env: Record<string, string>): Promise<{ code: number | null; output: string }> {
	const home = mkdtempSync(join(tmpdir(), "tau-endpoint-key-"));
	const childEnv: Record<string, string | undefined> = {
		...process.env,
		HOME: home,
		TAU_PERMISSION_MODE: "autonomous",
		TAU_AUTO_TITLE: "0",
		TAU_MAX_RETRIES: "0",
	};
	for (const name of ENDPOINT_VARS) delete childEnv[name];
	Object.assign(childEnv, env);
	const child = spawn(
		process.execPath,
		["--disable-warning=ExperimentalWarning", CLI_PATH, "-m", "mock-model", "--no-session", "-p", "hi", ...args],
		{ cwd: home, env: childEnv as Record<string, string>, stdio: ["ignore", "pipe", "pipe"] },
	);
	children.push(child);
	let output = "";
	child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
		output += chunk;
	});
	child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
		output += chunk;
	});
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`CLI did not exit. Output so far:\n${output}`));
		}, 30_000);
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code, output });
		});
	});
}

/** An OpenAI-compatible endpoint that answers every request and records its Authorization header. */
async function recordingEndpoint(): Promise<{
	baseUrl: string;
	authorization: (string | undefined)[];
	close: () => Promise<void>;
}> {
	const authorization: (string | undefined)[] = [];
	const server: Server = createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			authorization.push(req.headers.authorization);
			res.writeHead(200, { "content-type": "text/event-stream" });
			for (const payload of mockTextTurn("KEY_TEST_OK").payloads) res.write(`data: ${JSON.stringify(payload)}\n\n`);
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address() as { port: number };
	return {
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		authorization,
		close: () =>
			new Promise((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

async function withEndpoint(body: (endpoint: Awaited<ReturnType<typeof recordingEndpoint>>) => Promise<void>) {
	const endpoint = await recordingEndpoint();
	try {
		await body(endpoint);
	} finally {
		await endpoint.close();
	}
}

const ELSEWHERE = "http://127.0.0.1:9/v1";

describe("a key only goes to the URL configured with it", () => {
	it("TAU_BASE_URL with only OPENAI_API_KEY: no key is sent, and startup says what to set", async () => {
		await withEndpoint(async (endpoint) => {
			const result = await run([], { TAU_BASE_URL: endpoint.baseUrl, OPENAI_API_KEY: "sk-openai-secret" });
			assert.equal(result.code, 0, result.output);
			assert.match(result.output, /KEY_TEST_OK/);
			assert.deepEqual(endpoint.authorization, [undefined]);
			assert.match(result.output, /Not sending OPENAI_API_KEY to the TAU_BASE_URL endpoint.*set TAU_API_KEY/);
			assert.ok(!result.output.includes("sk-openai-secret"));
		});
	});

	it("TAU_BASE_URL takes TAU_API_KEY, and --api-key over it", async () => {
		await withEndpoint(async (endpoint) => {
			const env = { TAU_BASE_URL: endpoint.baseUrl, TAU_API_KEY: "sk-tau", OPENAI_API_KEY: "sk-openai" };
			const fromEnv = await run([], env);
			assert.equal(fromEnv.code, 0, fromEnv.output);
			assert.doesNotMatch(fromEnv.output, /Not sending/);
			const fromFlag = await run(["--api-key", "sk-flag"], env);
			assert.equal(fromFlag.code, 0, fromFlag.output);
			assert.deepEqual(endpoint.authorization, ["Bearer sk-tau", "Bearer sk-flag"]);
		});
	});

	it("--base-url takes --api-key; never OPENAI_API_KEY", async () => {
		await withEndpoint(async (endpoint) => {
			const vendorOnly = await run(["--base-url", endpoint.baseUrl], { OPENAI_API_KEY: "sk-openai-secret" });
			assert.equal(vendorOnly.code, 0, vendorOnly.output);
			assert.match(vendorOnly.output, /Not sending OPENAI_API_KEY to the --base-url endpoint.*pass --api-key/);
			const withFlag = await run(["--base-url", endpoint.baseUrl, "--api-key", "sk-flag"], {
				OPENAI_API_KEY: "sk-openai-secret",
			});
			assert.equal(withFlag.code, 0, withFlag.output);
			assert.doesNotMatch(withFlag.output, /Not sending/);
			assert.deepEqual(endpoint.authorization, [undefined, "Bearer sk-flag"]);
		});
	});

	it("--base-url takes TAU_API_KEY only when TAU_BASE_URL is unset or the same URL", async () => {
		await withEndpoint(async (endpoint) => {
			const unset = await run(["--base-url", endpoint.baseUrl], { TAU_API_KEY: "sk-tau" });
			assert.equal(unset.code, 0, unset.output);
			const same = await run(["--base-url", endpoint.baseUrl], {
				TAU_BASE_URL: `${endpoint.baseUrl}/`,
				TAU_API_KEY: "sk-tau",
			});
			assert.equal(same.code, 0, same.output);
			const other = await run(["--base-url", endpoint.baseUrl], { TAU_BASE_URL: ELSEWHERE, TAU_API_KEY: "sk-tau" });
			assert.equal(other.code, 0, other.output);
			assert.match(other.output, /Not sending TAU_API_KEY to the --base-url endpoint/);
			assert.deepEqual(endpoint.authorization, ["Bearer sk-tau", "Bearer sk-tau", undefined]);
		});
	});

	it("OPENAI_BASE_URL takes OPENAI_API_KEY, never TAU_API_KEY", async () => {
		await withEndpoint(async (endpoint) => {
			const both = await run([], {
				OPENAI_BASE_URL: endpoint.baseUrl,
				OPENAI_API_KEY: "sk-openai",
				TAU_API_KEY: "sk-tau",
			});
			assert.equal(both.code, 0, both.output);
			assert.match(both.output, /Not sending TAU_API_KEY to the OPENAI_BASE_URL endpoint: .*using OPENAI_API_KEY/);
			const tauOnly = await run([], { OPENAI_BASE_URL: endpoint.baseUrl, TAU_API_KEY: "sk-tau" });
			assert.equal(tauOnly.code, 0, tauOnly.output);
			assert.match(tauOnly.output, /set OPENAI_API_KEY or pass --api-key/);
			assert.deepEqual(endpoint.authorization, ["Bearer sk-openai", undefined]);
		});
	});

	it("ANTHROPIC_BASE_URL takes ANTHROPIC_API_KEY, never TAU_API_KEY", async () => {
		const mock = await startMockAnthropic([() => anthropicTextTurn("ANTHROPIC_KEY_OK")]);
		try {
			const env = {
				TAU_PROVIDER: "anthropic",
				ANTHROPIC_BASE_URL: mock.baseUrl,
				ANTHROPIC_API_KEY: "sk-ant",
				TAU_API_KEY: "sk-tau",
			};
			const result = await run([], env);
			assert.equal(result.code, 0, result.output);
			assert.match(result.output, /ANTHROPIC_KEY_OK/);
			assert.equal(mock.headers[0]?.["x-api-key"], "sk-ant");
			// Without the vendor's key the protocol has none to use, and says so instead of sending TAU_API_KEY.
			const tauOnly = await run([], { ...env, ANTHROPIC_API_KEY: "" });
			assert.notEqual(tauOnly.code, 0);
			assert.match(tauOnly.output, /Not sending TAU_API_KEY to the ANTHROPIC_BASE_URL endpoint/);
			assert.match(tauOnly.output, /requires an API key/);
			assert.equal(mock.headers.length, 1);
		} finally {
			await mock.close();
		}
	});

	it("the vendor's default URL takes --api-key, the vendor's key, or TAU_API_KEY when TAU_PROVIDER names it", () => {
		const flags = { baseUrl: undefined, apiKey: undefined };
		const anthropic = { provider: "anthropic" as const, tauEnvApplies: false, flags };
		assert.deepEqual(adHocCredentials({ ...anthropic, env: { ANTHROPIC_API_KEY: "sk-ant", OPENAI_API_KEY: "sk-o" } }), {
			baseUrl: undefined,
			apiKey: "sk-ant",
		});
		assert.equal(
			adHocCredentials({
				...anthropic,
				flags: { baseUrl: undefined, apiKey: "sk-flag" },
				env: { ANTHROPIC_API_KEY: "a" },
			}).apiKey,
			"sk-flag",
		);
		// TAU_API_KEY belongs to the protocol TAU_PROVIDER names; another vendor's key never applies.
		assert.equal(adHocCredentials({ ...anthropic, env: { TAU_API_KEY: "sk-tau" } }).apiKey, undefined);
		assert.equal(
			adHocCredentials({ ...anthropic, tauEnvApplies: true, env: { TAU_API_KEY: "sk-tau" } }).apiKey,
			"sk-tau",
		);
		const google = adHocCredentials({
			provider: "google",
			tauEnvApplies: false,
			flags,
			env: { OPENAI_API_KEY: "sk-o", GEMINI_API_KEY: "g" },
		});
		assert.deepEqual(google, { baseUrl: undefined, apiKey: "g" });
		const googleNoKey = adHocCredentials({
			provider: "google",
			tauEnvApplies: true,
			flags,
			env: { OPENAI_API_KEY: "sk-o", OPENAI_BASE_URL: "http://relay" },
		});
		assert.deepEqual(googleNoKey, { baseUrl: undefined, apiKey: undefined });
	});
});
