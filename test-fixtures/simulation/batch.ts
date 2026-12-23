// P127: many seeds at once, spread over worker threads. Also what makes them quick under `node --test`,
// whose hooks on every promise make a simulated session several times slower.
import { Worker } from "node:worker_threads";
import type { ProtocolName } from "./protocols.ts";

export interface Batch {
	from: number;
	count: number;
	protocol?: ProtocolName;
}

export interface BatchReport {
	/** How often what happened. */
	counts: Record<string, number>;
	/** The seeds that broke a rule, in order. */
	failures: { seed: number; protocol: ProtocolName; violations: string[] }[];
}

/** What one worker does: every `step`-th seed. */
export interface Share extends Batch {
	step: number;
}

export async function simulateMany(batch: Batch, jobs: number): Promise<BatchReport> {
	const shares = await Promise.all(
		Array.from(
			{ length: Math.min(jobs, batch.count) },
			(_, index) =>
				new Promise<BatchReport>((resolve, reject) => {
					const share: Share = { ...batch, from: batch.from + index, count: batch.count - index, step: jobs };
					const worker = new Worker(new URL("./batch-worker.ts", import.meta.url), { workerData: share });
					worker.once("message", resolve);
					worker.once("error", reject);
				}),
		),
	);
	const counts: Record<string, number> = {};
	for (const share of shares)
		for (const [what, times] of Object.entries(share.counts)) counts[what] = (counts[what] ?? 0) + times;
	return { counts, failures: shares.flatMap((share) => share.failures).sort((a, b) => a.seed - b.seed) };
}
