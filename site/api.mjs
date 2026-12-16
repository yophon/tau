// Generates the API reference of the library packages into site/.content/en/reference/api, as
// Markdown the site renders like any other page: one TypeDoc run per package, one page per entry
// point (package.json "exports"). Run after scripts/site-prepare.mjs, which clears the directory.
//
// Usage (from the repository root): node site/api.mjs [package …]
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const siteDir = dirname(fileURLToPath(import.meta.url));
const root = join(siteDir, "..");
const out = join(siteDir, ".content", "en", "reference", "api");
const version = JSON.parse(readFileSync(join(siteDir, ".content", "version.json"), "utf8"));

// Not libraries: the CLI's main entry starts the program, and the web client exports nothing.
const SKIP = new Set(["cli", "web"]);
const only = process.argv.slice(2);

const packages = readdirSync(join(root, "packages"))
	.filter((dir) => !SKIP.has(dir) && (only.length === 0 || only.includes(dir)))
	.map((dir) => {
		const manifest = JSON.parse(readFileSync(join(root, "packages", dir, "package.json"), "utf8"));
		const entries = Object.entries(manifest.exports ?? {})
			.filter(([, file]) => typeof file === "string" && file.endsWith(".ts"))
			.map(([subpath, file]) => ({ subpath, file: join(root, "packages", dir, file) }));
		return { dir, name: manifest.name, description: manifest.description ?? "", entries };
	})
	.filter((pkg) => pkg.entries.length > 0);

function typedoc(pkg) {
	const target = join(out, pkg.dir);
	rmSync(target, { recursive: true, force: true });
	const options = {
		// TypeDoc reads entry points as globs: forward slashes, also on Windows.
		entryPoints: pkg.entries.map((entry) => entry.file.replaceAll("\\", "/")),
		tsconfig: join(root, "packages", pkg.dir, "tsconfig.json"),
		out: target,
		name: pkg.name,
		plugin: ["typedoc-plugin-markdown"],
		readme: "none",
		excludeInternal: true,
		excludePrivate: true,
		excludeExternals: true,
		// The packages are type-checked by `npm run check`; here a stray error should not cost the page.
		skipErrorChecking: true,
		gitRevision: version.commit,
		logLevel: "Warn",
		// typedoc-plugin-markdown
		outputFileStrategy: "modules",
		entryFileName: "index",
		hidePageHeader: true,
		hideBreadcrumbs: true,
		useCodeBlocks: true,
		parametersFormat: "table",
		interfacePropertiesFormat: "table",
		classPropertiesFormat: "table",
		typeDeclarationFormat: "table",
		enumMembersFormat: "table",
		indexFormat: "table",
		tableColumnSettings: { hideSources: true },
		sanitizeComments: true,
	};
	const file = join(siteDir, ".content", `.typedoc-${pkg.dir}.json`);
	writeFileSync(file, JSON.stringify(options));
	return new Promise((resolve) => {
		const child = spawn(
			process.execPath,
			[join(siteDir, "node_modules", "typedoc", "bin", "typedoc"), "--options", file],
			{
				cwd: siteDir,
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let log = "";
		child.stdout.on("data", (chunk) => {
			log += chunk;
		});
		child.stderr.on("data", (chunk) => {
			log += chunk;
		});
		child.on("close", (code) => {
			rmSync(file, { force: true });
			resolve({ pkg, code, log: log.trim() });
		});
	});
}

/**
 * TypeDoc names the modules of a package with several entry points after their source files
 * ("loop-tools", and "index" on the page index-1.md). Rename the titles to what a reader imports
 * ("@yophon/tau-kernel/loop/tools") and the page of the main entry to main.md.
 */
function renameModules(pkg) {
	if (pkg.entries.length < 2) return;
	const dir = join(out, pkg.dir);
	const modules = pkg.entries.map((entry) => {
		const source = basename(entry.file, ".ts");
		const main = entry.subpath === ".";
		return {
			source,
			from: source === "index" ? "index-1.md" : `${source}.md`,
			to: main ? "main.md" : `${source}.md`,
			name: main ? pkg.name : pkg.name + entry.subpath.slice(1),
		};
	});
	const moved = new Map([["index.md", "index.md"], ...modules.map((module) => [module.from, module.to])]);
	const texts = new Map();
	for (const [from, to] of moved) {
		const file = join(dir, from);
		if (!existsSync(file)) throw new Error(`${pkg.dir}: TypeDoc did not write ${from}`);
		let text = readFileSync(file, "utf8").replace(/\]\(([^)#\s]+\.md)(#[^)]*)?\)/g, (link, path, anchor = "") => {
			const target = moved.get(path.replace(/^\.\//, ""));
			return target ? `](${target === to ? "" : target}${anchor})` : link;
		});
		for (const module of modules) {
			text = text
				.replace(`# ${module.source}\n`, `# ${module.name}\n`)
				.replaceAll(`[${module.source}](`, `[${module.name}](`);
		}
		texts.set(to, text);
	}
	for (const from of moved.keys()) rmSync(join(dir, from));
	for (const [to, text] of texts) writeFileSync(join(dir, to), text);
}

/** Every Markdown file under a directory. */
function pagesOf(dir) {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
		entry.isDirectory() ? pagesOf(join(dir, entry.name)) : entry.name.endsWith(".md") ? [join(dir, entry.name)] : [],
	);
}

mkdirSync(out, { recursive: true });
const queue = [...packages];
const results = [];
const workers = Array.from({ length: Math.max(1, Math.min(4, cpus().length - 1)) }, async () => {
	for (let pkg = queue.shift(); pkg; pkg = queue.shift()) results.push(await typedoc(pkg));
});
await Promise.all(workers);

const failed = results.filter((result) => result.code !== 0);
for (const result of results) {
	if (result.log) console.error(`[${result.pkg.dir}]\n${result.log}`);
}
for (const result of results) if (result.code === 0) renameModules(result.pkg);
if (failed.length > 0) {
	console.error(`site-api: TypeDoc failed for ${failed.map((result) => result.pkg.dir).join(", ")}`);
	process.exit(1);
}

// The index page, and the list the sidebar is built from.
packages.sort((a, b) => (a.dir === "kernel" ? -1 : b.dir === "kernel" ? 1 : a.dir.localeCompare(b.dir)));
const rows = packages.map((pkg) => {
	const entries = pkg.entries.map(
		(entry) => `\`${entry.subpath === "." ? pkg.name : pkg.name + entry.subpath.slice(1)}\``,
	);
	return `| [${pkg.name}](./${pkg.dir}/) | ${pkg.description.replace(/\|/g, "\\|")} | ${entries.join("<br>")} |`;
});
writeFileSync(
	join(out, "index.md"),
	[
		"# API reference",
		"",
		"Generated from the types and comments of the source at the commit this site was built from: every export of every entry point of the library packages. The terminal agent (`@yophon/tau-cli`) and the web client are programs, not libraries, and are not listed.",
		"",
		"The guides explain how the pieces are used together; this reference is for exact signatures.",
		"",
		"| Package | What it is | Entry points |",
		"|---|---|---|",
		...rows,
		"",
	].join("\n"),
);
writeFileSync(
	join(siteDir, ".content", "api.json"),
	`${JSON.stringify(
		packages.map((pkg) => ({
			name: pkg.name,
			link: `/reference/api/${pkg.dir}/`,
			pages: pagesOf(join(out, pkg.dir))
				.map((file) => relative(join(out, pkg.dir), file).replaceAll("\\", "/").replace(/\.md$/, ""))
				.filter((page) => page !== "index")
				.sort(),
		})),
		null,
		"\t",
	)}\n`,
);
const pages = pagesOf(out).length;
console.log(
	`site-api: ${packages.length} packages, ${packages.reduce((n, pkg) => n + pkg.entries.length, 0)} entry points, ${pages} pages`,
);
