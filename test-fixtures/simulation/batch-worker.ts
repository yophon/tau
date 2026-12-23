import { parentPort, workerData } from "node:worker_threads";
import type { BatchReport, Share } from "./batch.ts";
import { simulate } from "./simulate.ts";

const { from, count, step, protocol } = workerData as Share;
const report: BatchReport = { counts: {}, failures: [] };
for (let seed = from; seed < from + count; seed += step) {
	const { counts, violations, protocol: used } = await simulate({ seed, ...(protocol ? { protocol } : {}) });
	for (const [what, times] of Object.entries(counts)) report.counts[what] = (report.counts[what] ?? 0) + times;
	if (violations.length > 0) report.failures.push({ seed, protocol: used, violations });
}
parentPort?.postMessage(report);
