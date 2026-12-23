// 故障模拟长跑（P127，不进 CI）：每个种子是一段随机的会话，见 test-fixtures/simulation/。
//
// 用法：
//   node scripts/simulate-faults.mjs [--seeds 2000] [--from 1] [--jobs 4] [--protocol openai]   跑一批种子，列出出错的
//   node scripts/simulate-faults.mjs --seed 42 [--protocol openai]                              重放一个种子并打印过程
import { parseArgs } from "node:util";
import { simulateMany } from "../test-fixtures/simulation/batch.ts";
import { simulate } from "../test-fixtures/simulation/simulate.ts";

const { values } = parseArgs({
	options: {
		seeds: { type: "string", default: "2000" },
		from: { type: "string", default: "1" },
		jobs: { type: "string", default: "4" },
		seed: { type: "string" },
		protocol: { type: "string" },
	},
});
const only = values.protocol ? { protocol: values.protocol } : {};

if (values.seed !== undefined) {
	const report = await simulate({ seed: Number(values.seed), stacks: true, ...only });
	console.log(report.trace.join("\n"));
	console.log(`\n${report.protocol}: ${report.violations.length} violations`);
	process.exit(report.violations.length > 0 ? 1 : 0);
}

const started = performance.now();
const batch = { from: Number(values.from), count: Number(values.seeds), ...only };
const { counts, failures } = await simulateMany(batch, Number(values.jobs));
const kinds = new Map();
for (const { seed, protocol, violations } of failures) {
	// Numbers and ids differ between seeds; the same mistake reads the same without them.
	const text = violations[0].split("\n")[0].replace(/"[^"]*"/g, '"…"');
	const kind = `${protocol}: ${text.replace(/[0-9a-f-]{8,}|\d+/g, "#")}`;
	kinds.set(kind, [...(kinds.get(kind) ?? []), seed]);
}
for (const [kind, seeds] of [...kinds].sort((a, b) => b[1].length - a[1].length))
	console.log(
		`${String(seeds.length).padStart(5)}  ${kind.slice(0, 220)}\n       seeds ${seeds.slice(0, 6).join(", ")}`,
	);
const times = Object.entries(counts).sort((a, b) => b[1] - a[1]);
console.log(
	`${batch.count} seeds, ${failures.length} failed, ${((performance.now() - started) / 1000).toFixed(1)} s; ` +
		times.map(([what, n]) => `${what} ${n}`).join(", "),
);
process.exit(failures.length > 0 ? 1 : 0);
