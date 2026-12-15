// The WeChat mini-program stack bundles for a neutral platform with no Node leakage (P10; P62: the
// demo app is archived, so the entry is inline). The kernel, host-weapp and a statically imported
// extension (D8: no dynamic code loading) go into one CommonJS file in a temp directory, which is
// scanned for Node APIs.
// P115: the same file then runs on a bare QuickJS: the scenario set every host environment runs goes
// through createWeappPlatform over a scripted wx.request (test-fixtures/scenarios/weapp-entry.ts), and
// its summary must equal Node's. The engine gets what a mini-program has beyond the language and the
// bundle uses: setTimeout and clearTimeout (the adapter's sleep, behind the transport's stall
// watchdog). They never fire here, and every timer must have been cleared by the end.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { getQuickJS } from "quickjs-emscripten";
import { differences, nodeSummary, runInQuickJS } from "./scenario-matrix.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entry = `
import { createWeappPlatform } from "@yophon/tau-host-weapp";
import { AbortHandle, Agent, ExtensionRegistry } from "@yophon/tau-kernel";
import { createOpenAICompatTransport } from "@yophon/tau-providers";

export { AbortHandle };
export { runWeappScenarios } from "./test-fixtures/scenarios/weapp-entry.ts";

const clock = (api) => {
	api.registerTool({
		name: "get_time",
		description: "The device's time",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: new Date().toString() }] }),
	});
};

export async function createChatAgent(wx, config) {
	const platform = createWeappPlatform(wx);
	return new Agent({
		model: { id: config.model },
		transport: createOpenAICompatTransport(
			{ baseUrl: config.baseUrl, apiKey: config.apiKey, model: config.model },
			platform,
		),
		platform,
		extensions: await ExtensionRegistry.load([clock]),
	});
}
`;

const outdir = await mkdtemp(join(tmpdir(), "tau-weapp-"));
try {
	const outfile = join(outdir, "tau.js");
	await build({
		stdin: { contents: entry, resolveDir: root, loader: "js", sourcefile: "weapp-entry.js" },
		bundle: true,
		format: "cjs",
		platform: "neutral",
		target: "es2020",
		outfile,
		logLevel: "silent",
	});
	const bundled = await readFile(outfile, "utf8");
	for (const banned of ['from "node:', 'require("node:', 'require("fs")', "process.env"]) {
		if (bundled.includes(banned)) throw new Error(`weapp bundle unexpectedly contains ${banned}`);
	}

	const run = runInQuickJS(
		await getQuickJS(),
		`
const timers = new Set();
let nextTimer = 0;
globalThis.setTimeout = () => {
	timers.add(++nextTimer);
	return nextTimer;
};
globalThis.clearTimeout = (timer) => {
	timers.delete(timer);
};
const module = { exports: {} };
(function (module, exports) {
${bundled}
})(module, module.exports);
globalThis.__RESULT = "(pending)";
module.exports.runWeappScenarios().then(
	(result) => {
		globalThis.__RESULT = JSON.stringify({ ...result, timers: timers.size });
	},
	(error) => {
		globalThis.__RESULT = "ERROR: " + (error && error.stack ? error.stack : String(error));
	},
);`,
		"tau.js",
	);
	if (run.error) throw new Error(`weapp scenarios: ${run.error}`);
	const { summary, held, aborted, timers } = run.result;
	const failures = differences(await nodeSummary(), summary);
	// The two cancellations (the loop's, the Agent's) each reached RequestTask.abort() of their held transfer.
	if (held !== 2 || aborted !== 2) failures.push(`held transfers: ${held}, aborted by the adapter: ${aborted}`);
	if (timers !== 0) failures.push(`${timers} timers were left running`);
	if (failures.length > 0) throw new Error(`weapp scenarios differ from Node:\n${failures.join("\n")}`);
	console.log(
		`weapp bundle ok (${bundled.length} bytes): no Node API, and the shared scenarios through createWeappPlatform on a bare QuickJS match Node's summary`,
	);
} finally {
	await rm(outdir, { recursive: true, force: true });
}
