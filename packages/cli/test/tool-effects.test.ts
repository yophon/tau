// P128: every tool the CLI brings says what it does, and what each permission mode makes of it is
// written down here: a change in a declaration that lets a call through unasked shows as a diff.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { defaultPlatform } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import { createDefaultPolicy, type PermissionMode } from "@yophon/tau-permissions";
import { parseArgs } from "../src/args.ts";
import { openWorkspaceIn } from "../src/workspace.ts";

const MODES: PermissionMode[] = ["read-only", "supervised", "ci", "accept-edits", "autonomous", "bypass"];

it("what each mode makes of the built-in tools", async () => {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "tau-p128-")));
	const before = process.env.HOME;
	process.env.HOME = root;
	const workspace = await openWorkspaceIn(
		{
			options: parseArgs([]),
			userSettings: {},
			platform: defaultPlatform(),
			endpoint: {
				activeModel: undefined,
				config: { baseUrl: "http://scripted.invalid/v1", apiKey: "k", model: "scripted" },
				native: undefined,
				transport: scriptedTransport([]),
			},
			run: { permissionMode: "supervised", thinkingLevel: undefined, worktreeSession: undefined },
			retry: { maxRetries: 0, enabled: false },
			toolExecution: undefined,
			explicitMode: false,
			modelTakesImages: () => false,
			auditHost: "tui",
			defaultTrigger: { type: "user" },
			sharedProcess: true,
		},
		{ cwd: root, ui: undefined, onApproval: undefined, report: () => {} },
	);
	try {
		const policy = createDefaultPolicy();
		const table: Record<string, string[]> = {};
		for (const { name, effects } of workspace.buildAgent(undefined, undefined, workspace.extensions).getAllTools()) {
			if (name === "powershell") continue; // only on Windows, and like bash
			assert.ok(effects, `${name} says what it does`);
			const call = { toolName: name, effects, args: { path: "a.txt", input: "", command: "ls" }, cwd: root };
			const row = MODES.map((mode) => policy.assess(call, mode).action).join(" ");
			table[row] = [...(table[row] ?? []), name].sort();
		}
		assert.deepEqual(table, {
			"allow allow allow allow allow allow": [
				"codemode",
				"cron_create",
				"cron_delete",
				"cron_list",
				"enter_worktree",
				"exit_worktree",
				"find",
				"grep",
				"ls",
				"memory_edit",
				"memory_read",
				"memory_write",
				"push_notification",
				"read",
				"schedule_wakeup",
				"send_message",
				"session_read",
				"session_search",
				"subagent",
				"task_stop",
				"todo_write",
				"tool_search",
			],
			"deny ask allow allow allow allow": ["apply_patch", "edit", "write"],
			"deny ask ask ask allow allow": ["bash", "web_fetch"],
			"deny ask ask ask ask allow": ["monitor"],
		});
	} finally {
		await workspace.close();
		if (before === undefined) delete process.env.HOME;
		else process.env.HOME = before;
		rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});
