// P123: tau -p --output-schema, end to end against the mock OpenAI server: stdout is the value or nothing.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type MockTurnResponse,
	mockMultiToolCallTurn,
	mockTextTurn,
	mockToolCallTurn,
	startMockOpenAI,
} from "../../../test-fixtures/mock-openai.ts";

const CLI_PATH = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const children: ChildProcess[] = [];
let dir = "";
before(async () => {
	dir = await mkdtemp(join(tmpdir(), "tau-output-"));
	await writeFile(
		join(dir, "city.json"),
		JSON.stringify({
			type: "object",
			properties: { city: { type: "string" }, population: { type: "integer", minimum: 1 } },
			required: ["city", "population"],
		}),
	);
	await writeFile(join(dir, "bad.json"), JSON.stringify({ not: { type: "string" } }));
});
after(async () => {
	for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
	await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function tau(args: string[], turns: MockTurnResponse[]) {
	const server = await startMockOpenAI(turns.map((turn) => () => turn));
	try {
		const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", CLI_PATH, ...args], {
			cwd: dir,
			env: {
				...process.env,
				HOME: dir,
				USERPROFILE: dir,
				TAU_BASE_URL: server.baseUrl,
				TAU_MODEL: "mock-model",
				TAU_API_KEY: "test",
				TAU_PERMISSION_MODE: "supervised",
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		children.push(child);
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			stderr += chunk;
		});
		const code = await new Promise<number | null>((done, reject) => {
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				reject(new Error(`tau did not exit\n${stdout}\n${stderr}`));
			}, 45_000);
			child.once("close", (exit) => {
				clearTimeout(timer);
				done(exit);
			});
		});
		return { code, stdout, stderr, requests: server.requests };
	} finally {
		await server.close();
	}
}

const answer = (args: Record<string, unknown>) => mockToolCallTurn("final_output", args);
const PARIS = { city: "Paris", population: 2100000 };

describe("tau -p --output-schema", () => {
	it("prints the value alone, after other tools and a correction", async () => {
		const run = await tau(
			["-p", "Largest city?", "--output-schema", "city.json"],
			[
				mockMultiToolCallTurn([{ name: "read", args: { path: "city.json" } }]),
				answer({ city: "Paris", population: 0 }),
				answer(PARIS),
			],
		);
		assert.equal(run.code, 0, run.stderr);
		assert.deepEqual(JSON.parse(run.stdout), PARIS);
		assert.equal(run.requests.length, 3);
	});

	it("continues a session, and still prints the value alone", async () => {
		const run = await tau(["-c", "-p", "Again", "--output-schema", "city.json"], [answer(PARIS)]);
		assert.equal(run.code, 0, run.stderr);
		assert.deepEqual(JSON.parse(run.stdout), PARIS);
		assert.match(run.stderr, /Resumed session/);
	});

	it("prints nothing on stdout when the model gives no valid value", async () => {
		const run = await tau(
			["-p", "Largest city?", "--output-schema", "city.json", "--no-session"],
			["a", "b", "c"].map(mockTextTurn),
		);
		assert.equal(run.code, 1);
		assert.equal(run.stdout, "");
		assert.match(run.stderr, /no valid structured output/);
		assert.match(run.stderr, /Last answer: c/);
	});

	it("refuses a bad schema or a wrong combination before asking the model", async () => {
		const cases: [args: string[], message: RegExp][] = [
			[["-p", "q", "--output-schema", "bad.json"], /bad\.json.*"not" is not supported/],
			[["-p", "q", "--output-schema", "none.json"], /none\.json.*ENOENT/],
			[["--output-schema", "city.json"], /works with -p/],
			[["--mode", "json", "-p", "q", "--output-schema", "city.json"], /works with -p/],
			[["-p", "q", "--output-schema", "city.json", "more"], /Unexpected argument: more/],
		];
		const runs = await Promise.all(cases.map(([args]) => tau(args, [])));
		for (const [i, run] of runs.entries()) {
			assert.equal(run.code, 1);
			assert.equal(run.stdout, "");
			assert.match(run.stderr, cases[i]?.[1] ?? /$^/);
			assert.equal(run.requests.length, 0);
		}
	});
});
