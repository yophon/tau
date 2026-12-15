// P110. Run at the repo root. Optional argument: consumer directory with pi-agent-core installed.
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { build, version } from "esbuild";

const root = process.cwd();
console.log("Node", process.version, "esbuild", version, "minified ESM / gzip -9, bytes");

async function measure(name, contents, resolveDir = root, external = []) {
	const bundle = await build({
		stdin: { contents, resolveDir },
		bundle: true,
		write: false,
		metafile: true,
		format: "esm",
		platform: "neutral",
		target: "es2020",
		minify: true,
		legalComments: "none",
		external,
	});
	const [result] = Object.values(bundle.metafile.outputs);
	const bytes = bundle.outputFiles[0].contents;
	const packages = new Map();
	for (const [file, input] of Object.entries(result.inputs)) {
		if (!input.bytesInOutput) continue;
		const pkg = file
			.split("node_modules/")
			.at(-1)
			.match(/^(?:@[^/]+\/)?[^/]+/)?.[0];
		if (file.includes("node_modules/")) packages.set(pkg, (packages.get(pkg) ?? 0) + input.bytesInOutput);
	}
	const imports = result.imports.map((item) => item.path);
	if (!external.length && imports.length) throw Error(`${name} unresolved imports: ${imports.join(", ")}`);
	console.log(name, bytes.length, gzipSync(bytes, { level: 9 }).length, Object.fromEntries(packages));
}

await measure("tau Agent", 'export { Agent } from "@yophon/tau-kernel"');
await measure("tau registry", 'export { ExtensionRegistry } from "@yophon/tau-kernel"');
await measure("tau both", 'export { Agent, ExtensionRegistry } from "@yophon/tau-kernel"');
await measure("tau MiniAgent", 'export { MiniAgent } from "./test-fixtures/mini-agent/mini.ts"');
const parts = 'import { AgentCore, createSessionLog, noToolExecution } from "@yophon/tau-kernel/compose";';
const custom =
	'const loop = (ports) => ({ prompt: async function* () { ports.run.enterLoop(); ports.run.exitLoop(); return "completed"; }, resume: async function* () { return "completed"; } });';
const standard = 'import { createTurnLoop as loop } from "@yophon/tau-kernel/standard";';
for (const [name, driver] of [
	["standard", standard],
	["custom", custom],
]) {
	await measure(
		`tau ${name} without tools`,
		`${parts} ${driver}
export const make = (o) => new AgentCore(o, { loop, session: createSessionLog, tools: noToolExecution });`,
	);
}

await measure("tau turn factory only", 'export { createTurnLoop } from "@yophon/tau-kernel/standard"');
// P114: the lightweight loop's public entries (P111 measured the fixture: 22,501 and 35,323 bytes).
const standalone = 'export { runLoop } from "@yophon/tau-kernel/loop";';
await measure("tau loop", standalone);
await measure("tau loop with fixed tools", `${standalone}export { fixedTools } from "@yophon/tau-kernel/loop/tools"`);

if (process.argv[2]) {
	const consumer = resolve(process.argv[2]);
	for (const entry of ["Agent", "agentLoop"]) {
		const src = `export { ${entry} } from "@earendil-works/pi-agent-core"`;
		await measure(`pi ${entry} (external dependencies)`, src, consumer, ["@earendil-works/pi-ai", "typebox"]);
		await measure(`pi ${entry} (bundled)`, src, consumer);
	}
}
