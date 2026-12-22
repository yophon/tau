// Kernel purity gate: @yophon/tau-kernel must bundle for a neutral platform with no
// external imports, and its sources must not reference host globals. Anything
// beyond ECMAScript must flow through the Platform seam.
// Pure-Platform packages (ext-mcp-http, the providers, tools, …) run
// under the same gate: identical source scan, neutral bundle with only the
// kernel left external.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));

// dir (under packages/), entry, and externals allowed in the neutral bundle.
const PURE_PACKAGES = [
	{ dir: "kernel", external: [] },
	// P68: the coding tools over the capability interfaces.
	{ dir: "tools", external: ["@yophon/tau-kernel"] },
	// P69: session repositories and JSONL files over the FileSystem capability.
	{ dir: "sessions", external: ["@yophon/tau-kernel"] },
	{ dir: "host-ext", external: ["@yophon/tau-kernel"] },
	{ dir: "ext-mcp-http", external: ["@yophon/tau-kernel", "@yophon/tau-host-ext"] },
	{ dir: "providers", external: ["@yophon/tau-kernel"] },
	{ dir: "ext-tool-search", external: ["@yophon/tau-kernel"] },
	{ dir: "ext-loop-detection", external: ["@yophon/tau-kernel"] },
	// P123: structured output through an answer tool.
	{ dir: "ext-output", external: ["@yophon/tau-kernel"] },
	{ dir: "ext-checkpoint", external: ["@yophon/tau-kernel", "@yophon/tau-tools"] },
	{ dir: "ext-subagents", external: ["@yophon/tau-kernel", "@yophon/tau-host-ext", "@yophon/tau-permissions"] },
	{ dir: "ext-resources", external: ["@yophon/tau-kernel", "@yophon/tau-host-ext"] },
	{ dir: "protocol", external: [] },
	{ dir: "ext-web", external: ["@yophon/tau-kernel"] },
	{ dir: "ext-memory", external: ["@yophon/tau-kernel"] },
	// P67, P74: compaction and branch summaries, entirely outside the kernel (summaries through providers' completeText).
	{ dir: "ext-compaction", external: ["@yophon/tau-kernel", "@yophon/tau-providers", "@yophon/tau-tools"] },
	{ dir: "ext-retry", external: ["@yophon/tau-kernel", "@yophon/tau-providers"] },
	// P80: the standard assembly of the packages above, for any host.
	{
		dir: "assembly",
		external: [
			"@yophon/tau-kernel",
			"@yophon/tau-tools",
			"@yophon/tau-sessions",
			"@yophon/tau-providers",
			"@yophon/tau-permissions",
			"@yophon/tau-ext-subagents",
			"@yophon/tau-ext-compaction",
			"@yophon/tau-ext-retry",
		],
	},
	// P66: modes, the default policy and the permission rules.
	{ dir: "permissions", external: ["@yophon/tau-kernel", "@yophon/tau-tools"] },
	// The pure entry only; ./node wires the worker-thread sandbox (D30).
	{ dir: "ext-codemode", external: ["@yophon/tau-kernel", "@yophon/tau-ext-tool-search"], skip: ["node.ts"] },
	// The pure entry only; ./node starts the server processes (P45).
	{ dir: "ext-lsp", external: ["@yophon/tau-kernel", "@yophon/tau-tools"], skip: ["node.ts", "cross-spawn.d.ts"] },
];

const BANNED_PATTERNS = [
	{ pattern: /from\s+["']node:/, reason: "node: builtin import" },
	{ pattern: /\brequire\s*\(/, reason: "CommonJS require" },
	{ pattern: /\bprocess\.\w/, reason: "process global" },
	{ pattern: /\bBuffer\b/, reason: "Buffer global" },
	{ pattern: /__dirname|__filename/, reason: "CommonJS path global" },
	{ pattern: /\bimport\s*\(/, reason: "dynamic import" },
	{ pattern: /\beval\s*\(|\bnew\s+Function\b/, reason: "code evaluation (eval/new Function)" },
];

// Globals outside the Platform seam that pure packages may not touch directly.
// TextDecoder/fetch/crypto are allowed ONLY in platform.ts (the seam itself).
const SEAM_ONLY_PATTERNS = [
	{ pattern: /(?<!\.)\bfetch\s*\(/, reason: "direct fetch call (use Platform.fetch)" },
	{ pattern: /\bnew\s+TextDecoder\b|\bnew\s+TextEncoder\b/, reason: "direct TextDecoder/TextEncoder (use Platform)" },
	{ pattern: /\bnew\s+AbortController\b/, reason: "direct AbortController (use the kernel's AbortHandle)" },
	{ pattern: /\bcrypto\./, reason: "direct crypto access (extend Platform instead)" },
	{ pattern: /\bsetTimeout\b|\bsetInterval\b/, reason: "direct timer (extend Platform instead)" },
];

function listTsFiles(dir) {
	const files = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) files.push(...listTsFiles(path));
		else if (entry.name.endsWith(".ts")) files.push(path);
	}
	return files;
}

/** Single files of host packages that promise to run anywhere. */
const PURE_FILES = ["packages/host-browser/src/memory-fs.ts"];

const violations = [];
const pureFiles = PURE_PACKAGES.flatMap(({ dir, skip = [] }) =>
	listTsFiles(join(root, "packages", dir, "src")).filter((file) => !skip.some((name) => file.endsWith(name))),
);
for (const file of [...pureFiles, ...PURE_FILES.map((file) => join(root, file))]) {
	const text = readFileSync(file, "utf8");
	const relPath = relative(root, file);
	const isSeam = relPath.endsWith("platform.ts");
	const lines = text.split("\n");
	for (const { pattern, reason } of [...BANNED_PATTERNS, ...(isSeam ? [] : SEAM_ONLY_PATTERNS)]) {
		lines.forEach((line, i) => {
			if (pattern.test(line)) violations.push(`${relPath}:${i + 1}: ${reason}\n    ${line.trim()}`);
		});
	}
}

if (violations.length > 0) {
	console.error("Purity violations:\n");
	for (const violation of violations) console.error(`  ${violation}`);
	process.exit(1);
}

/** P100: every entry the package exports from src (the kernel's ./compose and ./standard too), minus `skip`. */
function entryPoints(dir, skip) {
	const pkg = JSON.parse(readFileSync(join(root, "packages", dir, "package.json"), "utf8"));
	const targets = Object.values(pkg.exports ?? {}).filter(
		(target) => typeof target === "string" && target.startsWith("./src/") && target.endsWith(".ts"),
	);
	const entries = new Set([join(root, "packages", dir, "src", "index.ts")]);
	for (const target of targets) {
		if (!skip.some((name) => target.endsWith(name))) entries.add(join(root, "packages", dir, target));
	}
	return [...entries];
}

for (const { dir, external, skip = [] } of PURE_PACKAGES) {
	try {
		await build({
			entryPoints: entryPoints(dir, skip),
			outdir: join(root, "packages", dir, "purity-out"),
			bundle: true,
			platform: "neutral",
			format: "esm",
			external,
			write: false,
			logLevel: "silent",
		});
	} catch (error) {
		console.error(`packages/${dir} failed to bundle for a neutral platform:\n`);
		const errors = error && typeof error === "object" && Array.isArray(error.errors) ? error.errors : [];
		for (const entry of errors) {
			const location = entry.location ? `${entry.location.file}:${entry.location.line}` : "";
			console.error(`  ${[location, entry.text].filter(Boolean).join(" ")}`);
		}
		if (errors.length === 0) console.error(error);
		process.exit(1);
	}
}

console.log(`Purity check passed (${PURE_PACKAGES.map(({ dir }) => dir).join(", ")}).`);
