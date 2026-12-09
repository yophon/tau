// P68: the coding tools as their own package. The single-tool factories build the same tools as
// createCodingTools, share its per-file write queue, and the kernel's error classes are the same
// across the package boundary.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type BackgroundShell, type FileSystem, type Shell, ShellError, type Tool } from "@yophon/tau-kernel";
import { ShellError as KernelShellError } from "../../kernel/src/index.ts";
import {
	createApplyPatchTool,
	createBashTool,
	createCodingTools,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createPowerShellTool,
	createReadTool,
	createTaskStopTool,
	createWriteTool,
} from "../src/index.ts";

function memoryFs(files: Map<string, string>, onWrite?: (path: string) => Promise<void>): FileSystem {
	return {
		cwd: "/w",
		readTextFile: async (path) => {
			const value = files.get(path);
			if (value === undefined) throw new Error(`missing ${path}`);
			return value;
		},
		writeTextFile: async (path, content) => {
			await onWrite?.(path);
			files.set(path, content);
		},
		appendFile: async () => undefined,
		listDir: async () => [],
		stat: async (path) => ({ path, name: path, kind: "file", size: 0, mtimeMs: 0 }),
		remove: async () => undefined,
	};
}

const shell: Shell = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
const background: BackgroundShell = {
	start: async () => ({ id: "b1", command: "", outputPath: "/t/b1", status: "running", startedAt: 0 }),
	stop: async () => ({ id: "b1", command: "", outputPath: "/t/b1", status: "killed", startedAt: 0 }),
	list: () => [],
};

/** What a model sees of a tool, and what a host reads off it. */
const shape = (tool: Tool) => ({
	name: tool.name,
	description: tool.description,
	parameters: tool.parameters,
	promptSnippet: tool.promptSnippet,
	promptGuidelines: tool.promptGuidelines,
	risk: tool.risk,
	executionMode: tool.executionMode,
	defaultActive: tool.defaultActive,
});

describe("P68: the single-tool factories", () => {
	it("build the same tools createCodingTools does", () => {
		const fs = memoryFs(new Map());
		const all = createCodingTools({ fs, shell, background, powershell: { shell, background } });
		const single = [
			createReadTool(fs),
			createGrepTool(fs),
			createFindTool(fs),
			createLsTool(fs),
			createWriteTool(fs),
			createEditTool(fs),
			createApplyPatchTool(fs),
			createBashTool(shell, background),
			createPowerShellTool(shell, background),
			createTaskStopTool(background, { powershell: true }),
		];
		assert.deepEqual(
			single.map((tool) => tool.name),
			all.map((tool) => tool.name),
		);
		for (const [index, tool] of single.entries()) assert.deepEqual(shape(tool), shape(all[index] as Tool));
		assert.match(createTaskStopTool(background).description ?? "", /started with bash run_in_background/);
	});

	it("share the per-file write queue with createCodingTools", async () => {
		const files = new Map([["a.txt", "one\n"]]);
		const order: string[] = [];
		let releaseFirst!: () => void;
		const firstHeld = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let writes = 0;
		const fs = memoryFs(files, async () => {
			writes += 1;
			if (writes === 1) {
				order.push("write starts");
				await firstHeld;
				order.push("write ends");
			} else {
				order.push("edit writes");
			}
		});
		const write = createWriteTool(fs);
		const edit = createCodingTools({ fs }).find((tool) => tool.name === "edit") as Tool;
		const writing = write.execute({ path: "a.txt", content: "two\n" }, undefined);
		await new Promise((resolve) => setTimeout(resolve, 10));
		const editing = edit.execute({ path: "a.txt", edits: [{ oldText: "two", newText: "three" }] }, undefined);
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.deepEqual(order, ["write starts"], "the edit waits for the write to the same file");
		releaseFirst();
		await writing;
		const result = await editing;
		assert.equal(result.isError, undefined);
		assert.deepEqual(order, ["write starts", "write ends", "edit writes"]);
		assert.equal(files.get("a.txt"), "three\n");
	});

	it("see the kernel's error classes as the kernel does (one module across the package boundary)", () => {
		assert.equal(ShellError, KernelShellError);
		assert.ok(new ShellError("timeout", "x") instanceof KernelShellError);
	});
});
