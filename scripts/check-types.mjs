// Type-check every workspace package and the examples: each packages/*/tsconfig.json, its
// tsconfig.test.json when it has one, then examples/tsconfig.json and site/playground/tsconfig.json. The kernel goes first (every other
// package builds on it), the rest in name order. Stops at the first project that fails.
//
// Usage: node scripts/check-types.mjs [--list]
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packages = readdirSync(join(root, "packages"), { withFileTypes: true })
	.filter((entry) => entry.isDirectory())
	.map((entry) => entry.name)
	.sort((a, b) => (a === "kernel" ? -1 : b === "kernel" ? 1 : a.localeCompare(b)));

const projects = [];
for (const name of packages) {
	for (const config of ["tsconfig.json", "tsconfig.test.json"]) {
		if (existsSync(join(root, "packages", name, config))) projects.push(`packages/${name}/${config}`);
	}
}
if (existsSync(join(root, "examples", "tsconfig.json"))) projects.push("examples/tsconfig.json");
// The site's playground runs the kernel in a browser page.
if (existsSync(join(root, "site", "playground", "tsconfig.json"))) projects.push("site/playground/tsconfig.json");

if (process.argv.includes("--list")) {
	console.log(projects.join("\n"));
	process.exit(0);
}

const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
// The playground imports a module its bundle script generates (the scenario sources it shows).
if (projects.includes("site/playground/tsconfig.json")) {
	const generated = spawnSync(process.execPath, [join(root, "scripts", "site-playground.mjs"), "--sources-only"], {
		cwd: root,
		stdio: "inherit",
	});
	if (generated.status !== 0) process.exit(generated.status ?? 1);
}
for (const project of projects) {
	const result = spawnSync(process.execPath, [tsc, "-p", project], { cwd: root, stdio: "inherit" });
	if (result.status !== 0) {
		console.error(`\ntype check failed in ${project}`);
		process.exit(result.status ?? 1);
	}
}
console.log(`types: ${projects.length} projects`);
