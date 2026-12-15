// The ready-made coding tools: file tools over a directory of the host's choosing.
// Run: node examples/embed/tools-coding.ts
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFileSystem, NodeShell } from "@yophon/tau-host-node";
import { Agent, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import { createCodingTools } from "@yophon/tau-tools";

const workspace = mkdtempSync(join(tmpdir(), "tau-example-tools-"));
writeFileSync(join(workspace, "notes.txt"), "Ship the release on Friday.");

// #region coding-tools
// The tools work through capabilities the host provides. On Node they come from host-node: a
// FileSystem rooted at a directory (relative paths resolve against it) and a Shell.
const fs = new NodeFileSystem(workspace);
const shell = new NodeShell(workspace);

// Which tools you get follows from what you pass. A file system gives read, grep, find, ls, write,
// edit and apply_patch; a shell adds bash. `readOnly` leaves out everything that changes something.
const everything = createCodingTools({ fs, shell });
const readOnly = createCodingTools({ fs, shell }, { readOnly: true });
// #endregion
console.log(`fs + shell: ${everything.map((tool) => tool.name).join(", ")}`);
console.log(`read only:  ${readOnly.map((tool) => tool.name).join(", ")}`);

// #region use
const agent = new Agent({
	model: { id: "scripted" },
	transport: scriptedTransport([
		{ toolCalls: [{ name: "read", arguments: { path: "notes.txt" } }] },
		"The note says to ship the release on Friday.",
	]),
	// A bare Agent has no approval step: every call runs. Give it only the tools it may use
	// unasked, or install the approval step before adding write, edit or bash.
	tools: readOnly,
});
// #endregion

try {
	for await (const event of agent.prompt("What does notes.txt say?")) {
		if (event.type === "tool_start") {
			console.log(`[tool] ${event.toolCall.name}(${JSON.stringify(event.toolCall.arguments)})`);
		}
		if (event.type === "tool_result") console.log(`[tool result] ${toolResultText(event.result).trimEnd()}`);
		if (event.type === "text_delta") process.stdout.write(event.delta);
	}
	console.log();
} finally {
	rmSync(workspace, { recursive: true, force: true });
}
