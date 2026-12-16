// Builds the content directory of the documentation site (site/.content) from docs/en and docs/zh:
//   - copies both trees and docs/images;
//   - rewrites every relative link that leaves the documentation tree (source files, examples,
//     package READMEs, specs) to its GitHub address at the commit being built;
//   - escapes what Vue would take for template syntax in prose ("<name>", "{{");
//   - adds the hand-written pages of site/pages (home, playground);
//   - writes version.json (commit, date) for the footer.
//
// Usage: node scripts/site-prepare.mjs [--check]
//   --check   only report links that point outside the repository; write nothing
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import { root } from "./doc-files.mjs";

const REPO = "https://github.com/yophon/tau";
const content = join(root, "site", ".content");
const LANGS = ["en", "zh"];

function git(...args) {
	return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}
const commit = process.env.GITHUB_SHA ?? git("rev-parse", "HEAD");
const date = git("show", "-s", "--format=%cs", "HEAD");

/** Every file under a directory, relative to it, with forward slashes. */
function walk(dir, prefix = "") {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
		entry.isDirectory() ? walk(join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`],
	);
}

// HTML that Markdown pages may use as HTML. Anything else in angle brackets is text.
const HTML_TAGS = new Set([
	"a",
	"br",
	"img",
	"kbd",
	"sub",
	"sup",
	"details",
	"summary",
	"div",
	"span",
	"script",
	"style",
]);

/** Applies `change` to the prose of a line: the parts outside inline code. */
function outsideInlineCode(line, change) {
	return line
		.split(/(`+[^`]*`+)/)
		.map((part, index) => (index % 2 === 1 ? part : change(part)))
		.join("");
}

function escapeTemplateSyntax(text) {
	return text
		.replace(/<(?!!--)(\/?)([A-Za-z][^>\s/]*)/g, (match, slash, name) =>
			// "<https://…>" is an autolink, not a tag.
			HTML_TAGS.has(name.toLowerCase()) || name.includes(":") ? match : `&lt;${slash}${name}`,
		)
		.replace(/\{\{/g, "&#123;&#123;");
}

const outside = [];

/**
 * A link of `file` (repository-relative): unchanged when it stays inside the same language tree,
 * a GitHub address when it points elsewhere in the repository.
 */
function rewriteLink(file, href) {
	if (/^(?:[a-z][a-z0-9+.-]*:|#|\/)/i.test(href)) return href;
	const [path, anchor] = href.split("#");
	if (path === "") return href;
	const target = posix.normalize(posix.join(posix.dirname(file), decodeURI(path)));
	const tree = file.split("/").slice(0, 2).join("/"); // docs/en or docs/zh
	if (target.startsWith(`${tree}/`)) return href;
	if (target.startsWith("..")) {
		outside.push(`${file}: ${href}`);
		return href;
	}
	// Pictures are served by the site itself (copied to public/images below).
	if (target.startsWith("docs/images/")) return `/${target.slice("docs/".length)}`;
	const absolute = join(root, target);
	const kind = existsSync(absolute) && statSync(absolute).isDirectory() ? "tree" : "blob";
	return `${REPO}/${kind}/${commit}/${target.split("/").map(encodeURIComponent).join("/")}${anchor ? `#${anchor}` : ""}`;
}

function transform(file, text) {
	let fence;
	return text
		.split(/\r?\n/)
		.map((line) => {
			const mark = /^\s*(```+|~~~+)\s*([^\s`]*)/.exec(line);
			if (fence) {
				if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && mark[2] === "") fence = undefined;
				return line;
			}
			if (mark) {
				fence = mark[1];
				return line;
			}
			return outsideInlineCode(line, (prose) =>
				escapeTemplateSyntax(
					prose.replace(/(\]\()([^)\s]+)((?:\s+"[^"]*")?\))/g, (_, open, href, close) => {
						return `${open}${rewriteLink(file, href)}${close}`;
					}),
				),
			);
		})
		.join("\n");
}

const check = process.argv.includes("--check");
if (!check) {
	rmSync(content, { recursive: true, force: true });
	mkdirSync(content, { recursive: true });
}

let pages = 0;
for (const lang of LANGS) {
	const source = join(root, "docs", lang);
	for (const name of walk(source)) {
		const from = join(source, name);
		const to = join(content, lang, name);
		if (!name.endsWith(".md")) {
			if (!check) {
				mkdirSync(dirname(to), { recursive: true });
				cpSync(from, to);
			}
			continue;
		}
		const text = transform(`docs/${lang}/${name}`, readFileSync(from, "utf8"));
		pages++;
		if (check) continue;
		mkdirSync(dirname(to), { recursive: true });
		writeFileSync(to, text);
	}
}

if (outside.length > 0) {
	console.error(outside.join("\n"));
	console.error(`\n${outside.length} link(s) point outside the repository`);
	process.exit(1);
}
if (check) {
	console.log(`site-prepare: ${pages} pages, every link stays in the repository`);
	process.exit(0);
}

/**
 * In a hand-written page, "<!-- inject: file#region -->" becomes that region of the file as a ts
 * block and "<!-- inject: file -->" the whole file as a text block, so the page cannot drift from
 * the example it shows.
 */
function inject(text) {
	return text.replace(/^<!-- inject: (\S+?)(?:#(\S+))? -->$/gm, (_, file, region) => {
		const lines = readFileSync(join(root, file), "utf8").split(/\r?\n/);
		if (!region) return ["```text", ...lines.join("\n").trimEnd().split("\n"), "```"].join("\n");
		const start = lines.findIndex((line) => line.trim() === `// #region ${region}`);
		const end = lines.findIndex((line, index) => index > start && line.trim() === "// #endregion");
		if (start < 0 || end < 0) throw new Error(`no region ${region} in ${file}`);
		return ["```ts", ...lines.slice(start + 1, end), "```"].join("\n");
	});
}

// Hand-written pages (home, playground): site/pages/<lang>/… is laid over the copied tree.
const extra = join(root, "site", "pages");
let added = 0;
if (existsSync(extra)) {
	for (const name of walk(extra)) {
		const to = join(content, name);
		if (existsSync(to)) throw new Error(`site/pages/${name} would overwrite a page of docs/`);
		mkdirSync(dirname(to), { recursive: true });
		if (name.endsWith(".md")) writeFileSync(to, inject(readFileSync(join(extra, name), "utf8")));
		else cpSync(join(extra, name), to);
		added++;
	}
}

cpSync(join(root, "docs", "images"), join(content, "public", "images"), { recursive: true });
writeFileSync(
	join(content, "version.json"),
	`${JSON.stringify({ commit, short: commit.slice(0, 7), date }, null, "\t")}\n`,
);
console.log(
	`site-prepare: ${pages} pages from docs/, ${added} from site/pages, commit ${commit.slice(0, 7)} -> ${relative(root, content)}`,
);
