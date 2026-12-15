// P111. A new branch from the same JSON history each time. No network, tools or persistence.
// P114: measures the public entry.
import assert from "node:assert/strict";
import { emptyUsage } from "@yophon/tau-kernel";
import { runLoop } from "@yophon/tau-kernel/loop";

const transport = async function* ({ messages }) {
	yield {
		type: "response_end",
		message: {
			role: "assistant",
			api: "mock",
			provider: "mock",
			model: "m",
			usage: emptyUsage(),
			content: [{ type: "text", text: String(messages.length) }],
			timestamp: 1,
			stopReason: "stop",
		},
	};
};

for (const size of [0, 32, 1024, 8192]) {
	const raw = Array.from({ length: size }, (_, i) => ({
		role: "user",
		content: [{ type: "text", text: `short ${i}` }],
		timestamp: i,
	}));
	let snapshot;
	for await (const event of runLoop({ model: "m", input: "q", history: raw, transport })) {
		if (event.type === "agent_end") snapshot = event.messages.slice(0, size);
	}
	assert.ok(snapshot);
	for (const [kind, history] of [
		["import", raw],
		["reuse", snapshot],
	]) {
		const times = [];
		for (let round = 0; round < 9; round++) {
			const start = performance.now();
			const samples = size > 1024 ? 3 : size > 32 ? 12 : 100;
			for (let i = 0; i < samples; i++) {
				let count;
				for await (const event of runLoop({ model: "m", input: "q", history, transport })) {
					if (event.type === "agent_end") count = event.messages.length;
				}
				assert.equal(count, size + 2);
			}
			if (round >= 2) times.push((performance.now() - start) / samples);
		}
		times.sort((a, b) => a - b);
		console.log(
			kind,
			size,
			"prior messages, ms/run median [min,max]",
			...[times[3], times[0], times[6]].map((n) => n.toFixed(3)),
		);
	}
}
