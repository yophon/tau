// docs/zh and docs/en are the same documentation in two languages: the same files, and in each
// pair the same heading levels in the same order, the same code blocks word for word, and tables
// with the same number of rows. Prose is free to differ. A code block whose Chinese version contains
// Chinese text (a diagram, a sample prompt, a string in an example) may be translated: the English one
// then needs the same language tag and the same number of lines, and no Chinese left in it. Blocks
// taken from a source file (snippet or excerpt markers) are never translated.
//
// Usage: node scripts/check-docs-i18n.mjs [--list-missing]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { codeBlocks, proseLines, repoFiles, root } from "./doc-files.mjs";

const tree = (lang) => new Set(repoFiles(`docs/${lang}/**/*.md`).map((file) => file.slice(`docs/${lang}/`.length)));
const zh = tree("zh");
const en = tree("en");
const problems = [];
const HAN = /[\u3400-\u9fff]/;
for (const file of zh) if (!en.has(file)) problems.push(`docs/en/${file}: missing (docs/zh/${file} exists)`);
for (const file of en) if (!zh.has(file)) problems.push(`docs/zh/${file}: missing (docs/en/${file} exists)`);

function shape(path) {
	const text = readFileSync(join(root, path), "utf8");
	const prose = proseLines(text);
	const headings = prose.flatMap((line) => {
		const match = /^ {0,3}(#{1,6})\s/.exec(line);
		return match ? [match[1].length] : [];
	});
	const tables = [];
	let rows = 0;
	for (const line of [...prose, ""]) {
		if (/^\s*\|/.test(line)) rows++;
		else if (rows > 0) {
			tables.push(rows);
			rows = 0;
		}
	}
	const blocks = codeBlocks(text).map((block) => ({
		lang: block.lang,
		count: block.lines.length,
		marked: /<!-- (snippet|excerpt):/.test(block.before ?? ""),
		text: block.lines.join("\n").replace(/\s+$/gm, ""),
	}));
	return { headings, tables, blocks };
}

let pairs = 0;
for (const file of zh) {
	if (!en.has(file)) continue;
	pairs++;
	const a = shape(`docs/zh/${file}`);
	const b = shape(`docs/en/${file}`);
	if (a.headings.join(",") !== b.headings.join(",")) {
		problems.push(`${file}: heading levels differ (zh ${a.headings.join("")} / en ${b.headings.join("")})`);
	}
	if (a.tables.join(",") !== b.tables.join(",")) {
		problems.push(`${file}: tables differ in rows (zh ${a.tables.join(",")} / en ${b.tables.join(",")})`);
	}
	if (a.blocks.length !== b.blocks.length) {
		problems.push(`${file}: ${a.blocks.length} code blocks in zh, ${b.blocks.length} in en`);
	} else {
		a.blocks.forEach((block, index) => {
			const other = b.blocks[index];
			if (block.lang === other.lang && block.text === other.text) {
				// Taken from a source file: it stays as the source has it. Otherwise it is to be translated.
				if (HAN.test(other.text) && !other.marked)
					problems.push(`${file}: code block ${index + 1} still has Chinese in en`);
				return;
			}
			const translated = HAN.test(block.text) && block.lang === other.lang && block.count === other.count;
			if (!translated) problems.push(`${file}: code block ${index + 1} differs between zh and en`);
			else if (HAN.test(other.text)) problems.push(`${file}: code block ${index + 1} still has Chinese in en`);
		});
	}
}

if (problems.length > 0) {
	console.error(problems.join("\n"));
	console.error(`\n${problems.length} difference(s) between docs/zh and docs/en`);
	process.exit(1);
}
console.log(`docs i18n: ${pairs} pages, zh and en have the same structure and code`);
