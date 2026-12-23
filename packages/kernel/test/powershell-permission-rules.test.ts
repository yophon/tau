// P40 in the kernel: the PowerShell tool's risk and permission rules (40b; the tool itself moved to
// packages/tools/test/powershell-tool.test.ts, P68); the rest of pi's
// extension surface (40d): UI prompt events, markdown transformers, and the tree preparation's
// summary choice and label. Overflow recovery is ext-compaction's (P74: its tests); the provider
// events are @yophon/tau-providers' (P77a: packages/providers/test/provider-events.test.ts).

import assert from "node:assert/strict";
import { describe, it } from "node:test";
// P66: the default policy and the rules live in the permissions package (test-only import).
import {
	createDefaultPolicy,
	matchPermissionRules,
	type PermissionRule,
	type PermissionRules,
	parsePermissionRule,
	parsePowerShellCommand,
} from "../../permissions/src/index.ts";
import { effectsOf } from "../../permissions/test/builtin.ts";

// P78: P40d's tree navigation tests moved to packages/sessions/test/navigation.test.ts.

const tick = String.fromCharCode(96);

function rule(text: string, kind: PermissionRule["kind"]): PermissionRule {
	const parsed = parsePermissionRule(text, kind);
	if ("error" in parsed) throw new Error(parsed.error);
	return parsed.rule;
}

function rules(spec: { allow?: string[]; ask?: string[]; deny?: string[] }): PermissionRules {
	return {
		allow: (spec.allow ?? []).map((text) => rule(text, "allow")),
		ask: (spec.ask ?? []).map((text) => rule(text, "ask")),
		deny: (spec.deny ?? []).map((text) => rule(text, "deny")),
	};
}

const decide = (set: PermissionRules, command: string) =>
	matchPermissionRules(set, { toolName: "powershell", ...effectsOf("powershell"), args: { command } })?.kind;

describe("P40b: PowerShell commands taken apart", () => {
	it("splits at | ; && || and line breaks, resolves aliases, keeps quoted separators", () => {
		assert.deepEqual(parsePowerShellCommand("gci -Recurse | sort Name").segments, [
			"Get-ChildItem -Recurse",
			"Sort-Object Name",
		]);
		assert.deepEqual(parsePowerShellCommand("Get-Process && echo ok || echo bad").segments, [
			"Get-Process",
			"Write-Output ok",
			"Write-Output bad",
		]);
		assert.deepEqual(parsePowerShellCommand("cd src\nls").segments, ["Set-Location src", "Get-ChildItem"]);
		assert.deepEqual(parsePowerShellCommand(`Write-Output 'a;b' "c|d" e${tick};f`).segments, [
			"Write-Output a;b c|d e;f",
		]);
		assert.deepEqual(parsePowerShellCommand("git commit -m 'it''s done'").segments, ["git commit -m it's done"]);
		assert.deepEqual(parsePowerShellCommand(`Get-ChildItem ${tick}\n  -Force`).segments, ["Get-ChildItem -Force"]);
		assert.deepEqual(parsePowerShellCommand("ls # list it").segments, ["Get-ChildItem"]);
	});

	it("redirection targets are writes; stream merges and $null are not", () => {
		const parsed = parsePowerShellCommand("Get-Content a.txt > out.txt 2>&1; echo x 2> $null");
		assert.deepEqual(parsed.segments, ["Get-Content a.txt", "Write-Output x"]);
		assert.deepEqual(parsed.writes, ["out.txt"]);
	});

	it("what the tokenizer cannot take apart is not ok", () => {
		for (const command of [
			"Write-Output $(Get-Date)",
			'Write-Output "now: $(Get-Date)"',
			"Get-ChildItem | Where-Object { $_.Length -gt 1 }",
			"& .\\build.ps1",
			"Start-Job -ScriptBlock {}",
			"@(1, 2)",
			"Get-Content < in.txt",
			"a |",
			"| a",
			"'open",
			'"open',
		]) {
			assert.equal(parsePowerShellCommand(command).ok, false, command);
		}
	});
});

describe("P40b: PowerShell permission rules (Claude Code)", () => {
	const set = rules({
		allow: ["PowerShell(Get-ChildItem *)", "PowerShell(git commit:*)"],
		deny: ["PowerShell(Remove-Item *)"],
	});

	it("a cmdlet rule covers its aliases, without regard to case", () => {
		assert.equal(decide(set, "gci"), "allow");
		assert.equal(decide(set, "DIR -Force"), "allow");
		assert.equal(decide(set, "get-childitem src"), "allow");
		assert.equal(decide(set, "git commit -m 'x'"), "allow");
		assert.equal(decide(rules({ allow: ["PowerShell(gci *)"] }), "Get-ChildItem x"), "allow");
	});

	it("every command of a compound must be allowed; any denied one denies it", () => {
		assert.equal(decide(set, "gci; Get-Date"), undefined);
		assert.equal(decide(set, "gci; Remove-Item x"), "deny");
		assert.equal(decide(set, "ls | rm x"), "deny");
		assert.equal(decide(set, "gci && git commit -m y"), "allow");
	});

	it("an unparseable command is never allowed by a rule; a bare PowerShell rule allows everything", () => {
		assert.equal(decide(set, "dir $(pwd)"), undefined);
		assert.equal(decide(rules({ allow: ["PowerShell"] }), "anything | at all"), "allow");
		assert.equal(decide(rules({ allow: ["PowerShell(*)"] }), "a; b"), "allow");
	});

	it("Bash rules do not cover PowerShell, nor PowerShell rules bash", () => {
		assert.equal(decide(rules({ allow: ["Bash(ls *)"] }), "ls"), undefined);
		assert.equal(
			matchPermissionRules(rules({ allow: ["PowerShell(ls *)"] }), {
				toolName: "bash",
				...effectsOf("bash"),
				args: { command: "ls" },
			}),
			undefined,
		);
	});

	it("Edit deny rules apply to redirection targets", () => {
		assert.equal(decide(rules({ deny: ["Edit(secret.txt)"] }), "Get-Date > secret.txt"), "deny");
	});
});

describe("P40b: the powershell tool's risk", () => {
	it("risk is bash's: medium, high for a dangerous command", () => {
		const policy = createDefaultPolicy();
		assert.equal(
			policy.assess({ toolName: "powershell", ...effectsOf("powershell"), args: { command: "Get-Date" } }, "supervised")
				.risk,
			"medium",
		);
		assert.equal(
			policy.assess({ toolName: "powershell", ...effectsOf("powershell"), args: { command: "rm -rf /" } }, "supervised")
				.risk,
			"high",
		);
	});
});
