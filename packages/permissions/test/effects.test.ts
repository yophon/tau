// P128: the policy goes by what a tool declares it does (Tool.effects), never by its name.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ToolEffects } from "@yophon/tau-kernel";
import { createDefaultPolicy, type PermissionMode, type RiskLevel } from "../src/index.ts";
import { effectsOf } from "./builtin.ts";

const MODES: PermissionMode[] = ["read-only", "supervised", "ci", "accept-edits", "autonomous", "bypass"];
const policy = createDefaultPolicy();

function assess(toolName: string, effects: ToolEffects | undefined, args = {}, mode: PermissionMode = "supervised") {
	return policy.assess({ toolName, args, cwd: "/work", ...(effects ? { effects } : {}) }, mode);
}
/** The action in each mode, in the order of MODES. */
const actions = (toolName: string, effects: ToolEffects | undefined, args = {}): string =>
	MODES.map((mode) => assess(toolName, effects, args, mode).action).join(" ");

/** An editing tool nobody has heard of. */
const save: ToolEffects = { changes: "files", paths: (args) => args.files as string[] };

describe("P128 the default policy and what a tool declares", () => {
	it("a name vouches for nothing: a tool called read that declares nothing is asked about", () => {
		assert.equal(actions("read", undefined), "deny ask ask ask allow allow");
		assert.equal(actions("read", effectsOf("read").effects), "allow allow allow allow allow allow");
	});

	it("grades each declaration", () => {
		const cases: [ToolEffects | undefined, RiskLevel][] = [
			[undefined, "medium"],
			[{}, "medium"],
			[{ changes: "anything" }, "medium"],
			[{ changes: "nothing" }, "low"],
			[{ changes: "agent" }, "low"],
			[{ changes: "files", paths: () => ["a.txt"] }, "medium"],
			[{ changes: "nothing", risk: "medium" }, "medium"],
			[{ risk: "low" }, "low"],
			[{ risk: "high" }, "high"],
			[{ exclusive: true }, "medium"],
		];
		for (const [effects, risk] of cases) assert.equal(assess("t", effects).risk, risk, JSON.stringify(effects));
	});

	it("an extension's own editing tool gets what write and edit get", () => {
		assert.equal(actions("save", save, { files: ["src/a.ts"] }), "deny ask allow allow allow allow");
		assert.equal(actions("save", save, { files: ["src/a.ts", "../b.ts"] }), "deny ask ask ask allow allow");
		assert.equal(actions("save", save, { files: ["src/a.ts", ".env"] }), "deny ask ask ask ask allow");
		assert.equal(assess("save", save, { files: [".git/config"] }).protectedPath, ".git");
	});

	it("an edit that does not say what it changes is asked about; one that changes nothing is not", () => {
		assert.equal(assess("save", { changes: "files" }, {}, "accept-edits").action, "ask");
		assert.equal(assess("save", save, { files: [] }, "accept-edits").action, "allow");
	});

	it("a command a tool runs is looked at, whatever the tool is called", () => {
		const effects: ToolEffects = { command: (args) => String(args.script) };
		assert.equal(assess("deploy", effects, { script: "ls" }).risk, "medium");
		assert.equal(assess("deploy", effects, { script: "rm -rf /" }).risk, "high");
	});

	it("a declared risk does not lift protected paths and dangerous commands", () => {
		assert.equal(assess("save", { ...save, risk: "low" }, { files: [".env"] }).risk, "high");
		assert.equal(assess("run", { risk: "low", command: () => "rm -rf /" }).risk, "high");
	});

	it("a declaration that fails counts against the call", () => {
		const broken: ToolEffects = {
			changes: "files",
			paths: () => {
				throw new Error("no idea");
			},
		};
		const decision = assess("save", broken, {}, "autonomous");
		assert.deepEqual([decision.action, decision.risk], ["ask", "high"]);
		assert.match(decision.reason ?? "", /save could not say what the call does \(no idea\)/);
		for (const paths of [() => "a.txt", () => [1], () => null] as unknown as (() => string[])[])
			assert.equal(assess("save", { changes: "files", paths }, {}, "accept-edits").action, "ask", String(paths));
		const command = (() => 7) as unknown as () => string;
		assert.equal(assess("run", { command }, {}, "autonomous").action, "ask");
	});
});
