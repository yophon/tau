// P40b: the powershell tool (P68: moved from packages/kernel/test/powershell-permission-rules.test.ts with the tools;
// its risk under the default policy stays there).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BackgroundShell, Shell } from "@yophon/tau-kernel";
import { createCodingTools } from "../src/index.ts";

describe("P40b: the powershell tool", () => {
	const shell = (seen: string[]): Shell => ({
		exec: async (command) => {
			seen.push(command);
			return { stdout: "ok", stderr: "", exitCode: 0 };
		},
	});

	it("comes with the shell when the host gives one, with pi's snippet and Claude Code's primary-shell guideline", () => {
		const tools = createCodingTools({ shell: shell([]), powershell: { shell: shell([]) } });
		const powershell = tools.find((tool) => tool.name === "powershell");
		assert.ok(powershell);
		assert.equal(powershell.promptSnippet, "Execute PowerShell commands");
		assert.match(powershell.promptGuidelines?.join("\n") ?? "", /primary shell/);
		assert.match(powershell.description ?? "", /^Run a PowerShell command/);
		assert.ok(!createCodingTools({ shell: shell([]) }).some((tool) => tool.name === "powershell"));
		assert.ok(
			!createCodingTools({ shell: shell([]), powershell: { shell: shell([]) } }, { readOnly: true }).some(
				(tool) => tool.name === "powershell",
			),
		);
	});

	it("runs through its own shell; Start-Sleep stops at its timeout, other commands move to the background", async () => {
		const bashSeen: string[] = [];
		const psSeen: string[] = [];
		const runs: Array<{ command: string; onTimeout?: string }> = [];
		const background: BackgroundShell = {
			start: async () => ({ id: "b1", command: "", outputPath: "/t/b1", status: "running", startedAt: 0 }),
			stop: async () => ({ id: "b1", command: "", outputPath: "/t/b1", status: "killed", startedAt: 0 }),
			list: () => [],
			run: async (command, options) => {
				runs.push({ command, ...(options?.onTimeout ? { onTimeout: options.onTimeout } : {}) });
				return { kind: "exited", result: { stdout: "done", stderr: "", exitCode: 0 } };
			},
		};
		const tools = createCodingTools({
			shell: shell(bashSeen),
			background,
			powershell: { shell: shell(psSeen), background },
		});
		const powershell = tools.find((tool) => tool.name === "powershell");
		assert.ok(powershell);
		await powershell.execute({ command: "Start-Sleep 5" }, undefined);
		await powershell.execute({ command: "npm run build" }, undefined);
		assert.deepEqual(runs, [
			{ command: "Start-Sleep 5", onTimeout: "stop" },
			{ command: "npm run build", onTimeout: "background" },
		]);
		assert.deepEqual(bashSeen, []);
		assert.match(tools.find((tool) => tool.name === "task_stop")?.description ?? "", /bash or powershell/);
	});
});
