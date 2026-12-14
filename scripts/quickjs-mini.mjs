// P94: the MiniAgent check shared by smoke-quickjs and smoke-quickjs-legacy. Bundles vm-entry-mini on its
// own (no standard loop, default entry or barrel may be in it), runs it on the given QuickJS module in a
// fresh runtime, and returns the failed expectations: streamed text, what reached the store, settlement.
import { join } from "node:path";
import { build } from "esbuild";

const LOOP_INPUTS = /(^|\/)packages\/kernel\/src\/(turn-loop|agent|index)\.ts$/;

export async function checkMiniAgent(QuickJS, root, entry, target) {
	const bundle = await build({
		entryPoints: [join(root, entry)],
		bundle: true,
		platform: "neutral",
		format: "iife",
		...(target ? { target } : {}),
		write: false,
		metafile: true,
		logLevel: "silent",
	});
	const mixed = Object.keys(bundle.metafile.inputs).filter((name) => LOOP_INPUTS.test(name));
	if (mixed.length > 0) return [`mini: the bundle carries the standard loop: ${mixed.join(", ")}`];

	const runtime = QuickJS.newRuntime();
	const context = runtime.newContext();
	let raw;
	try {
		const evalResult = context.evalCode(bundle.outputFiles[0].text, "vm-entry-mini.js");
		if (evalResult.error) {
			const error = context.dump(evalResult.error);
			evalResult.error.dispose();
			return [`mini eval error: ${JSON.stringify(error)}`];
		}
		evalResult.value.dispose();
		let pumps = 0;
		while (runtime.hasPendingJob()) {
			const jobResult = runtime.executePendingJobs(50);
			if (jobResult.error) {
				const error = context.dump(jobResult.error);
				jobResult.error.dispose();
				return [`mini pending job error: ${JSON.stringify(error)}`];
			}
			if (++pumps > 10_000) return ["mini: event loop never drained"];
		}
		const resultHandle = context.getProp(context.global, "__RESULT");
		raw = context.dump(resultHandle);
		resultHandle.dispose();
	} finally {
		context.dispose();
		runtime.dispose();
	}
	if (typeof raw !== "string" || raw.startsWith("ERROR") || raw === "(pending)") return [`mini: ${String(raw)}`];

	const result = JSON.parse(raw);
	const expectations = [
		[result.streamed === "迷你循环答复 ☀️", `streamed: ${JSON.stringify(result.streamed)}`],
		[result.requests === 1, `requests: ${result.requests}`],
		[result.roles === "system,user,assistant", `roles: ${result.roles}`],
		[result.persistedRoles === "system,user,assistant", `persistedRoles: ${result.persistedRoles}`],
		[result.persistedText === "迷你循环答复 ☀️", `persistedText: ${JSON.stringify(result.persistedText)}`],
		[result.persistedStopReason === "stop", `persistedStopReason: ${result.persistedStopReason}`],
		[
			result.eventTypes.includes("text_delta") &&
				result.eventTypes.at(-2) === "agent_end" &&
				result.eventTypes.at(-1) === "agent_settled",
			`eventTypes: ${result.eventTypes.join(",")}`,
		],
		[result.idle === true, "the agent is not idle after settling"],
	];
	return expectations.filter(([ok]) => !ok).map(([, message]) => `mini ${message}`);
}
