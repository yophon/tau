// The coding tools' own unit tests that lived in packages/kernel/test/tools.test.ts (P68: moved with the tools).
import assert from "node:assert/strict";
import { test } from "node:test";
import { ShellError, TauError, toolResultText } from "@yophon/tau-kernel";
import { createCodingTools as createCodingToolsForEdit, mutationQueueKey } from "../src/index.ts";

test("edit writes newText literally: $ replacement patterns are not interpreted (HF-13)", async () => {
	const files = new Map<string, string>([["a.sh", "echo OLD\n"]]);
	const fsCap = {
		cwd: "/w",
		readTextFile: async (path: string) => {
			const value = files.get(path);
			if (value === undefined) throw new Error("missing");
			return value;
		},
		writeTextFile: async (path: string, content: string) => {
			files.set(path, content);
		},
		listDir: async () => [],
		stat: async () => undefined,
	};
	const tools = createCodingToolsForEdit({ fs: fsCap as never });
	const edit = tools.find((tool) => tool.name === "edit");
	assert.ok(edit);
	const newText = "echo $$ && echo $& $` $' $HOME";
	const result = await edit.execute({ path: "a.sh", oldText: "echo OLD", newText }, undefined, () => {}, {} as never);
	assert.equal(result.isError, undefined, toolResultText(result));
	assert.equal(files.get("a.sh"), `${newText}\n`);
});

test("mutation queue key folds Windows spellings of one file (HF-14)", () => {
	assert.equal(mutationQueueKey("C:\\work\\a.ts"), mutationQueueKey("c:/work/a.ts"));
	assert.equal(mutationQueueKey("C:/work/./src/../a.ts"), "c:/work/a.ts");
	assert.equal(mutationQueueKey("src\\a.ts"), mutationQueueKey("src/a.ts"));
	assert.notEqual(mutationQueueKey("C:/a.ts"), mutationQueueKey("D:/a.ts"));
	assert.equal(mutationQueueKey("/usr/./lib/x"), "/usr/lib/x");
});

test("mutationQueueKey resolves relative paths against the filesystem cwd (P23e)", () => {
	assert.equal(mutationQueueKey("src/a.ts", "D:\\repo"), mutationQueueKey("D:/repo/src/a.ts"));
	assert.equal(mutationQueueKey("./src/../src/a.ts", "/repo"), mutationQueueKey("/repo/src/a.ts"));
	assert.equal(mutationQueueKey("/abs/a.ts", "/repo"), "/abs/a.ts");
});

test("bash stopped by its timeout reports what it printed and how to give it longer", async () => {
	const shell = {
		exec: async (_command: string, options: { onStdout?: (chunk: string) => void; timeoutSeconds?: number }) => {
			options.onStdout?.("compiling 1/3\ncompiling 2/3\n");
			throw new ShellError("timeout", `Command timed out after ${options.timeoutSeconds}s`);
		},
	};
	const bash = createCodingToolsForEdit({ shell: shell as never }).find((tool) => tool.name === "bash");
	assert.ok(bash);
	const result = await bash.execute({ command: "make", timeoutSeconds: 5 }, undefined);
	assert.equal(result.isError, true);
	const text = toolResultText(result);
	assert.match(text, /compiling 2\/3/);
	assert.match(text, /stopped after the 5s timeout/);
	assert.match(text, /larger timeoutSeconds/);
});

test("background or powershell without shell is refused instead of registering nothing", () => {
	const seam = {} as never;
	const refusal = (match: RegExp) => (error: unknown) =>
		error instanceof TauError && error.code === "invalid_options" && match.test(error.message);
	assert.throws(() => createCodingToolsForEdit({ background: seam }), refusal(/background.*\bshell\b/));
	assert.throws(() => createCodingToolsForEdit({ powershell: { shell: seam } }), refusal(/powershell.*\bshell\b/));
	assert.throws(
		() => createCodingToolsForEdit({ background: seam, powershell: { shell: seam } }, { readOnly: true }),
		refusal(/background and powershell/),
	);
	assert.deepEqual(createCodingToolsForEdit({ background: undefined, powershell: undefined }), []);
});
