// P115: what the smoke scripts share to run the scenario set (test-fixtures/scenarios) in their
// environment and compare its summary with Node's. Node's summary is produced here, on each run,
// over the in-memory wire (packages/kernel/test/host-scenarios.test.ts pins what it says).
import { join } from "node:path";
import { build } from "esbuild";
import { runScenarios } from "../test-fixtures/scenarios/scenarios.ts";
import { memoryHost } from "../test-fixtures/scenarios/wire.ts";

/** The summary every environment must reproduce. */
export function nodeSummary() {
	return runScenarios(memoryHost());
}

/** Where two summaries differ, one line an item; empty when they are equal. */
export function differences(expected, actual, path = "summary") {
	if (JSON.stringify(expected) === JSON.stringify(actual)) return [];
	const plain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
	if (plain(expected) && plain(actual)) {
		const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])];
		return keys.flatMap((key) => differences(expected[key], actual[key], `${path}.${key}`));
	}
	return [`${path}: Node has ${JSON.stringify(expected)}, this environment ${JSON.stringify(actual)}`];
}

/**
 * Evaluate `code` in a fresh runtime of the given QuickJS module, pump its jobs until none is left
 * (the engine has no event loop of its own) and read the global `__RESULT` the code set.
 */
export function runInQuickJS(QuickJS, code, name = "entry.js") {
	const runtime = QuickJS.newRuntime();
	const context = runtime.newContext();
	try {
		const evalResult = context.evalCode(code, name);
		if (evalResult.error) {
			const error = context.dump(evalResult.error);
			evalResult.error.dispose();
			return { error: `eval error: ${JSON.stringify(error)}` };
		}
		evalResult.value.dispose();
		let pumps = 0;
		while (runtime.hasPendingJob()) {
			const jobResult = runtime.executePendingJobs(50);
			if (jobResult.error) {
				const error = context.dump(jobResult.error);
				jobResult.error.dispose();
				return { error: `pending job error: ${JSON.stringify(error)}` };
			}
			if (++pumps > 10_000) return { error: "event loop never drained" };
		}
		const resultHandle = context.getProp(context.global, "__RESULT");
		const raw = context.dump(resultHandle);
		resultHandle.dispose();
		// "(pending)": the jobs ran out while a scenario still waited, e.g. for a hold that was never reached.
		if (typeof raw !== "string" || raw.startsWith("ERROR") || raw === "(pending)") return { error: String(raw) };
		return { result: JSON.parse(raw) };
	} finally {
		context.dispose();
		runtime.dispose();
	}
}

/** Bundle a scenario entry, run it on the given QuickJS module and return what differs from Node's summary. */
export async function checkScenarios(QuickJS, root, entry, target) {
	const bundle = await build({
		entryPoints: [join(root, entry)],
		bundle: true,
		platform: "neutral",
		format: "iife",
		...(target ? { target } : {}),
		write: false,
		logLevel: "silent",
	});
	const run = runInQuickJS(QuickJS, bundle.outputFiles[0].text, "vm-entry-scenarios.js");
	if (run.error) return [`scenarios: ${run.error}`];
	return differences(await nodeSummary(), run.result).map((line) => `scenarios ${line}`);
}
