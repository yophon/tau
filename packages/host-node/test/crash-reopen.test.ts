import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { call, scenario } from "../../../test-fixtures/loop-host/crash.ts";
import { LoopHost } from "../../../test-fixtures/loop-host/host.ts";
import { type AgentMessage, textResult } from "../../kernel/src/index.ts";

const worker = fileURLToPath(new URL("../../../test-fixtures/loop-host/crash.ts", import.meta.url));
// Where the child exits, and how often the tool ran by then. P114: the last point exits right after
// the result of a tool that asked to end the run was stored.
const points = [
	{ name: "assistant_message", at: "assistant_message", executions: 0, terminate: false },
	{ name: "effect", at: "effect", executions: 1, terminate: false },
	{ name: "tool_result", at: "tool_result", executions: 1, terminate: false },
	{ name: "the final tool_result", at: "tool_result", executions: 1, terminate: true },
];
for (const point of points) {
	test(`P112: reopen after process exit at ${point.name} without replaying a tool`, async (t) => {
		const dir = mkdtempSync(join(tmpdir(), "tau-p112-"));
		const database = join(dir, "loop.db");
		const receipt = join(dir, "receipt");
		let host: LoopHost | undefined;
		t.after(() => {
			host?.close();
			rmSync(dir, { recursive: true, force: true });
		});
		const child = spawnSync(
			process.execPath,
			[worker, database, receipt, point.at, point.terminate ? "terminate" : "continue"],
			{ timeout: 30000, encoding: "utf8" },
		);
		assert.ifError(child.error);
		assert.equal(child.status, 42, child.stderr);

		const effects = () => (existsSync(receipt) ? readFileSync(receipt, "utf8") : "");
		const evidence = effects();
		assert.equal(evidence, `${call.id}\n`.repeat(point.executions));
		host = new LoopHost(database);
		const requests: AgentMessage[][] = [];
		const options = scenario(receipt, requests);
		const before = host.read();
		const committed = point.at === "tool_result";
		assert.deepEqual(before.pending, committed ? [] : [call]);
		assert.equal(before.ended, point.terminate);
		if (point.terminate) {
			// The result and the run's end were one write: nothing is left to ask the model.
			await assert.rejects(host.run(options).next(), { code: "invalid_state" });
			assert.equal(requests.length, 0);
			assert.deepEqual(host.read(), before);
			assert.deepEqual(
				before.history.map((m) => m.role),
				["system", "user", "assistant", "toolResult"],
			);
			// The conversation goes on with a new prompt, and the tool is not replayed.
			for await (const _event of host.run({ ...options, input: "next" })) {
				// Consume the answer.
			}
			assert.equal(requests.length, 1);
			assert.equal(host.read().ended, true);
			assert.equal(effects(), evidence);
			return;
		}
		if (!committed) {
			await assert.rejects(host.run(options).next(), { code: "invalid_state" });
			await assert.rejects(host.run({ ...options, input: "again" }).next(), { code: "invalid_state" });
			assert.deepEqual(host.read(), before);
			assert.equal(requests.length, 0);
			// The file append is the entire effect here. An absent remote receipt could be inconclusive.
			host.reconcile(before.version, {
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: textResult(evidence.trim() || "Not written").content,
				isError: !evidence,
				timestamp: Date.now(),
			});
		}
		const ready = host.read();
		assert.deepEqual(ready.pending, []);
		const result = ready.history.at(-1);
		assert.ok(result?.role === "toolResult");
		assert.equal(result.toolCallId, call.id);
		assert.equal(result.isError, !evidence);
		assert.deepEqual(result.content, textResult(evidence.trim() || "Not written").content);
		for await (const _event of host.run(options)) {
			// Consume the resumed answer to completion.
		}
		await assert.rejects(host.run(options).next(), { code: "invalid_state" });
		assert.deepEqual(requests, [ready.history]);
		assert.deepEqual(
			host.read().history.map((m) => m.role),
			["system", "user", "assistant", "toolResult", "assistant"],
		);
		assert.equal(effects(), evidence);
	});
}
