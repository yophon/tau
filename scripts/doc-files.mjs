// Shared by the documentation checks: which Markdown files are written for readers, and how to
// walk one without mistaking code for prose.
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Tracked and untracked (not ignored) files matching the patterns, repository-relative. */
export function repoFiles(...patterns) {
	return execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...patterns], {
		cwd: root,
		encoding: "utf8",
		maxBuffer: 1 << 26,
	})
		.split("\0")
		.filter(Boolean);
}

/** The reader-facing documentation: both language trees, the root READMEs and each package's. */
export function readerDocs() {
	return repoFiles("docs/zh/**/*.md", "docs/en/**/*.md", "README.md", "README.zh-CN.md", "packages/*/README*.md");
}

/**
 * The fenced code blocks of a Markdown text: { lang, start (1-based line of the opening fence),
 * lines, before (the last non-blank line above the fence, since the previous block if any) }.
 */
export function codeBlocks(text) {
	const lines = text.split(/\r?\n/);
	const blocks = [];
	let open;
	let lastProse = "";
	lines.forEach((line, index) => {
		const fence = /^(\s*)(```+|~~~+)\s*([^\s`]*)/.exec(line);
		if (open) {
			if (fence && fence[2][0] === open.fence[0] && fence[2].length >= open.fence.length && fence[3] === "") {
				blocks.push({ lang: open.lang, start: open.start, lines: open.lines, before: open.before });
				open = undefined;
				lastProse = ""; // a marker belongs to the block right below it, not to every block after
			} else {
				open.lines.push(line);
			}
			return;
		}
		if (fence) {
			open = { fence: fence[2], lang: fence[3], start: index + 1, lines: [], before: lastProse };
			return;
		}
		if (line.trim() !== "") lastProse = line.trim();
	});
	return blocks;
}

/** The text with fenced blocks blanked and inline code removed, line numbers kept. */
export function proseLines(text) {
	let fence;
	return text.split(/\r?\n/).map((line) => {
		const mark = /^\s*(```+|~~~+)\s*([^\s`]*)/.exec(line);
		if (fence) {
			if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && mark[2] === "") fence = undefined;
			return "";
		}
		if (mark) {
			fence = mark[1];
			return "";
		}
		return line.replace(/`[^`]*`/g, "");
	});
}

/** Lines with their common leading whitespace removed and blank lines at both ends dropped. */
export function dedent(lines) {
	const body = [...lines];
	while (body.length && body[0].trim() === "") body.shift();
	while (body.length && body[body.length - 1].trim() === "") body.pop();
	const indent = Math.min(...body.filter((line) => line.trim() !== "").map((line) => /^\s*/.exec(line)[0].length));
	return body.map((line) =>
		(line.trim() === "" ? "" : line.slice(Number.isFinite(indent) ? indent : 0)).replace(/\s+$/, ""),
	);
}
