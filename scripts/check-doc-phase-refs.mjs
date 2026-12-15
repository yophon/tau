// Reader-facing documentation says why, not when: no phase numbers (P117), decision numbers (D115)
// or hotfix tags (HF-12). docs/*/internals is for maintainers and may keep them, as may code.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { proseLines, readerDocs, root } from "./doc-files.mjs";

const PATTERN = /(?<![\w/#-])(P\d{1,3}[a-z]?|D\d{1,3}|HF-\d+)(?![\w-])/g;
const problems = [];
let files = 0;
for (const file of readerDocs()) {
	if (/^docs\/(zh|en)\/internals\//.test(file)) continue;
	files++;
	proseLines(readFileSync(join(root, file), "utf8")).forEach((line, index) => {
		for (const match of line.matchAll(PATTERN)) problems.push(`${file}:${index + 1}: ${match[1]}`);
	});
}
if (problems.length > 0) {
	console.error(problems.join("\n"));
	console.error(`\n${problems.length} phase or decision reference(s) in reader-facing documentation`);
	process.exit(1);
}
console.log(`doc phase refs: none in ${files} reader-facing files`);
