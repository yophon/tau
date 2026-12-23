// P55a: apply_patch's permission and compaction seams (they test the permissions and compaction
// packages with patch strings). Parsing, locating, applying and the tool moved with the tools (P68):
// packages/tools/test/apply-patch.test.ts.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeFileLists, extractFileOpsFromMessage } from "../../ext-compaction/src/compaction.ts";
// P66: the default policy and the rules live in the permissions package (test-only import).
import {
	createDefaultPolicy,
	type PermissionMode,
	type PermissionRuleKind,
	type PermissionRules,
	parsePermissionRule,
} from "../../permissions/src/index.ts";
import { effectsOf } from "../../permissions/test/builtin.ts";
import { emptyUsage } from "../src/messages.ts";

const wrap = (body: string): string => `*** Begin Patch\n${body}\n*** End Patch`;

function rules(spec: Partial<Record<PermissionRuleKind, string[]>>): PermissionRules {
	const out: { allow: unknown[]; ask: unknown[]; deny: unknown[] } = { allow: [], ask: [], deny: [] };
	for (const kind of ["allow", "ask", "deny"] as const) {
		for (const text of spec[kind] ?? []) {
			const parsed = parsePermissionRule(text, kind, {});
			if ("error" in parsed) throw new Error(parsed.error);
			out[kind].push(parsed.rule);
		}
	}
	return out as unknown as PermissionRules;
}

describe("P55a apply_patch: permissions see every path in the patch", () => {
	const CWD = "/work/proj";
	const patch = (path: string) => ({ input: wrap(`*** Add File: src/ok.ts\n+x\n*** Add File: ${path}\n+y`) });

	it("accept-edits allows inside the working directory and asks outside it", () => {
		const policy = createDefaultPolicy();
		const action = (args: Record<string, unknown>, mode: PermissionMode) =>
			policy.assess({ toolName: "apply_patch", ...effectsOf("apply_patch"), args, cwd: CWD }, mode).action;
		assert.equal(action(patch("src/b.ts"), "accept-edits"), "allow");
		assert.equal(action(patch("../elsewhere.ts"), "accept-edits"), "ask");
		assert.equal(action(patch("src/b.ts"), "read-only"), "deny");
		const protectedCall = policy.assess(
			{ toolName: "apply_patch", ...effectsOf("apply_patch"), args: patch(".git/config"), cwd: CWD },
			"autonomous",
		);
		assert.equal(protectedCall.risk, "high");
		assert.equal(protectedCall.protectedPath, ".git");
	});

	it("Edit rules apply to each path of the patch", () => {
		const policy = createDefaultPolicy({ rules: () => rules({ deny: ["Edit(secrets/**)"], allow: ["Edit(src/**)"] }) });
		const action = (args: Record<string, unknown>) =>
			policy.assess({ toolName: "apply_patch", ...effectsOf("apply_patch"), args, cwd: CWD }, "supervised").action;
		assert.equal(action(patch("secrets/key.txt")), "deny");
		assert.equal(action({ input: wrap("*** Add File: src/a.ts\n+x") }), "allow");
	});
});

describe("P55a apply_patch: compaction counts patched files as modified", () => {
	it("lists every file of the patch", () => {
		const fileOps = { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() };
		extractFileOpsFromMessage(
			{
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "c1",
						name: "apply_patch",
						arguments: { input: wrap("*** Add File: a.ts\n+x\n*** Update File: b.ts\n*** Move to: c.ts\n@@\n-1\n+2") },
					},
				],
				api: "fake",
				provider: "fake",
				model: "m",
				usage: emptyUsage(),
				stopReason: "toolUse",
				timestamp: 1,
			},
			fileOps,
		);
		assert.deepEqual(computeFileLists(fileOps).modifiedFiles, ["a.ts", "b.ts", "c.ts"]);
	});
});
