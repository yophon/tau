// The code in the documentation is the code that runs. A block marked
//   <!-- snippet: examples/embed/main.ts#tools -->
// must equal the lines between `// #region tools` and `// #endregion` of that file; one marked
//   <!-- excerpt: packages/host-rn/src/index.ts -->
// must appear in that file as consecutive lines. Both compare after removing the common
// indentation. An unmarked TypeScript or JavaScript block may only be short (a signature, a few
// lines of illustration): longer ones would drift from the code unnoticed. docs/*/internals is for
// maintainers and is not checked.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { codeBlocks, dedent, readerDocs, root } from "./doc-files.mjs";

const UNMARKED_LIMIT = 15;
const CODE = new Set(["ts", "tsx", "js", "mjs", "jsx", "typescript", "javascript"]);
const problems = [];
let marked = 0;

function region(file, name) {
	const lines = readFileSync(join(root, file), "utf8").split(/\r?\n/);
	const start = lines.findIndex((line) => new RegExp(`^\\s*//\\s*#region\\s+${name}\\s*$`).test(line));
	if (start < 0) return undefined;
	let depth = 0;
	const body = [];
	for (let index = start + 1; index < lines.length; index++) {
		if (/^\s*\/\/\s*#region\b/.test(lines[index])) {
			depth++;
			continue; // nested markers are not part of what the reader sees
		}
		if (/^\s*\/\/\s*#endregion\b/.test(lines[index])) {
			if (depth === 0) return dedent(body);
			depth--;
			continue;
		}
		body.push(lines[index]);
	}
	return undefined;
}

for (const file of readerDocs()) {
	if (/^docs\/(zh|en)\/internals\//.test(file)) continue;
	const text = readFileSync(join(root, file), "utf8");
	for (const block of codeBlocks(text)) {
		const at = `${file}:${block.start}`;
		const mark = /^<!--\s*(snippet|excerpt):\s*(\S+?)(?:#([\w-]+))?\s*-->$/.exec(block.before);
		if (!mark) {
			if (CODE.has(block.lang) && block.lines.filter((line) => line.trim() !== "").length > UNMARKED_LIMIT) {
				problems.push(
					`${at}: a ${block.lang} block of more than ${UNMARKED_LIMIT} lines needs a snippet or excerpt marker`,
				);
			}
			continue;
		}
		marked++;
		const [, kind, source, name] = mark;
		if (!existsSync(join(root, source))) {
			problems.push(`${at}: ${kind} source ${source} does not exist`);
			continue;
		}
		const shown = dedent(block.lines);
		if (kind === "snippet") {
			if (!name) {
				problems.push(`${at}: a snippet marker names a region (file#region)`);
				continue;
			}
			const expected = region(source, name);
			if (!expected) problems.push(`${at}: ${source} has no region "${name}"`);
			else if (expected.join("\n") !== shown.join("\n")) problems.push(`${at}: differs from ${source}#${name}`);
			continue;
		}
		const haystack = readFileSync(join(root, source), "utf8").split(/\r?\n/);
		const found = haystack.some((_, from) => {
			const window = haystack.slice(from, from + shown.length);
			return window.length === shown.length && dedent(window).join("\n") === shown.join("\n");
		});
		if (!found) problems.push(`${at}: not found as consecutive lines of ${source}`);
	}
}

if (problems.length > 0) {
	console.error(problems.join("\n"));
	console.error(`\n${problems.length} problem(s) with documentation code blocks`);
	process.exit(1);
}
console.log(`doc snippets: ${marked} marked code blocks match their sources`);
