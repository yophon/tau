// Every relative link in a tracked Markdown file must point at a file that exists, and a link to a
// heading must match a heading of the target file (GitHub's id rules). External links are not
// fetched. Specs and the changelog are checked for files only: their anchors point into documents
// that kept changing after they were written. Archives (docs/archive, archive) are snapshots moved
// out of their original place and are not checked at all.
//
// Usage: node scripts/check-doc-links.mjs [--anchors-everywhere]
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative, sep } from "node:path";
import { repoFiles, root } from "./doc-files.mjs";

const anchorsEverywhere = process.argv.includes("--anchors-everywhere");
const HISTORY = [/^docs\/specs\//, /^CHANGELOG\.md$/];
const SNAPSHOTS = [/^docs\/archive\//, /^archive\//];

// Untracked files count too, so a page is checked before it is first committed.
const tracked = repoFiles("*.md").filter((file) => !SNAPSHOTS.some((pattern) => pattern.test(file)));

/** Markdown without fenced code and inline code: links inside them are examples, not links. */
function prose(text) {
	const lines = text.split(/\r?\n/);
	let fence;
	return lines.map((line) => {
		const open = /^\s*(```+|~~~+)/.exec(line);
		if (fence) {
			if (open && open[1][0] === fence[0] && open[1].length >= fence.length) fence = undefined;
			return "";
		}
		if (open) {
			fence = open[1];
			return "";
		}
		return line.replace(/`[^`]*`/g, "");
	});
}

/** GitHub's heading id: lower case, punctuation dropped, spaces to hyphens, repeats numbered. */
function headingIds(text) {
	const ids = new Set();
	const seen = new Map();
	// prose() blanks fenced blocks; a heading keeps the text of its inline code, as on GitHub.
	const kept = prose(text);
	text.split(/\r?\n/).forEach((raw, index) => {
		if (kept[index] === "" && raw.trim() !== "") return; // inside a fenced block
		const match = /^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(raw);
		if (!match) return;
		const title = match[1]
			.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
			.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
			.replace(/<[^>]+>/g, "")
			.replace(/`/g, "")
			.replace(/[*~]/g, "");
		const base = title
			.toLowerCase()
			.replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
			.replace(/ /g, "-");
		const count = seen.get(base) ?? 0;
		seen.set(base, count + 1);
		ids.add(count === 0 ? base : `${base}-${count}`);
	});
	return ids;
}

const idCache = new Map();
function idsOf(file) {
	let ids = idCache.get(file);
	if (!ids) {
		ids = headingIds(readFileSync(file, "utf8"));
		// Explicit anchors count too.
		for (const match of readFileSync(file, "utf8").matchAll(/<a\s+(?:name|id)="([^"]+)"/g)) ids.add(match[1]);
		idCache.set(file, ids);
	}
	return ids;
}

/**
 * The hand-written pages of the site (site/pages/<lang>/…) sit next to docs/<lang>/… once the site is
 * built, and their links are written that way: resolve them from there.
 */
function siteLocation(absolute) {
	const match = /^site[\\/]pages[\\/](en|zh)[\\/](.*)$/.exec(relative(root, absolute));
	return match ? join(root, "docs", match[1], match[2]) : absolute;
}

const problems = [];
let checked = 0;
for (const file of tracked) {
	const absolute = join(root, file);
	if (!existsSync(absolute)) continue; // deleted in the work tree, not yet staged
	const history = HISTORY.some((pattern) => pattern.test(file));
	const lines = prose(readFileSync(absolute, "utf8"));
	lines.forEach((line, index) => {
		for (const match of line.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
			const target = match[1];
			if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) continue;
			checked++;
			const [rawPath, rawAnchor] = target.split("#", 2);
			let path;
			let anchor;
			try {
				path = decodeURIComponent(rawPath);
				anchor = rawAnchor === undefined ? undefined : decodeURIComponent(rawAnchor);
			} catch {
				problems.push(`${file}:${index + 1}: malformed link ${target}`);
				continue;
			}
			// From a hand-written site page: the docs tree first, then the other hand-written pages.
			const destination =
				path === ""
					? absolute
					: // The site serves docs/images at /images (scripts/site-prepare.mjs).
						siteLocation(absolute) !== absolute && path.startsWith("/images/")
						? join(root, "docs", path)
						: ([siteLocation(absolute), absolute]
								.map((from) => normalize(join(dirname(from), path)))
								.find((candidate) => existsSync(candidate)) ?? normalize(join(dirname(absolute), path)));
			if (!existsSync(destination)) {
				problems.push(`${file}:${index + 1}: ${target} -> no such file`);
				continue;
			}
			if (relative(root, destination).split(sep)[0] === "..") {
				problems.push(`${file}:${index + 1}: ${target} -> outside the repository`);
				continue;
			}
			if (!anchor || (history && !anchorsEverywhere)) continue;
			if (statSync(destination).isDirectory() || !destination.endsWith(".md")) continue; // #L12 on source files
			if (!idsOf(destination).has(anchor.toLowerCase())) {
				problems.push(`${file}:${index + 1}: ${target} -> no heading "#${anchor}" in the target`);
			}
		}
	});
}

if (problems.length > 0) {
	console.error(problems.join("\n"));
	console.error(
		`\n${problems.length} broken link(s) in ${tracked.length} Markdown files (${checked} relative links checked)`,
	);
	process.exit(1);
}
console.log(`doc links: ${checked} relative links in ${tracked.length} Markdown files, all resolve`);
