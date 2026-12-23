// When the calls of one reply run: in parallel by default, and the ways a host or a tool limits that.
// Run: node examples/embed/tools-scheduling.ts
import { Agent, type AgentOptions, errorResult, type Tool, textResult, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";

/** Resolves after `ms`, or as soon as the signal fires. */
function pause(ms: number, signal?: { aborted: boolean; addEventListener(type: "abort", listener: () => void): void }) {
	return new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => {
			clearTimeout(timer);
			resolve();
		});
	});
}

// #region tool
const saveFile: Tool = {
	name: "save_file",
	description: "Save a file. Takes a while.",
	parameters: {
		type: "object",
		properties: { file: { type: "string" }, ms: { type: "number", description: "How long the save takes" } },
		required: ["file", "ms"],
	},
	async execute(args, signal) {
		console.log(`  start ${args.file} (${args.ms} ms)`);
		await pause(Number(args.ms), signal);
		console.log(`  end   ${args.file} (${args.ms} ms)`);
		// A timeout fires the call's own signal. Whatever the tool returns after that, the recorded
		// result is the timeout error.
		if (signal?.aborted) return errorResult("stopped");
		return textResult(`saved ${args.file}`);
	},
};
// #endregion

const calls = [
	{ name: "save_file", arguments: { file: "a.txt", ms: 90 } },
	{ name: "save_file", arguments: { file: "b.txt", ms: 10 } },
	{ name: "save_file", arguments: { file: "a.txt", ms: 40 } },
];

/** One reply with the three calls above, under the given options. */
async function run(title: string, options: Partial<AgentOptions>, tool: Tool = saveFile): Promise<void> {
	console.log(title);
	const agent = new Agent({
		model: { id: "scripted" },
		transport: scriptedTransport([{ toolCalls: calls }, "Done."]),
		tools: [tool],
		...options,
	});
	const results: string[] = [];
	for await (const event of agent.prompt("Save the files.")) {
		if (event.type === "tool_result") results.push(toolResultText(event.result));
	}
	console.log(`  results: ${results.join(" | ")}`);
}

// #region scheduling
// Default: the calls of one reply start together. The results are still recorded in call order.
await run("parallel (default)", {});

// At most this many calls of a batch run at once; the rest wait in call order.
await run("maxConcurrency: 1", { toolScheduling: { maxConcurrency: 1 } });

// Calls that return the same key run one at a time, in call order. Others stay parallel.
await run("resourceKey: one save per file", {
	toolScheduling: { resourceKey: (_toolName, args) => String(args.file) },
});

// Each execution gets this long. Then its signal fires, and once the tool has returned its result
// is replaced by a timeout error. Needs Platform.sleep, which the default platform has.
await run("timeoutMs: 60", { toolScheduling: { timeoutMs: 60 } });

// The whole agent runs tools one at a time.
await run('toolExecution: "sequential"', { toolExecution: "sequential" });

// One tool asks for it: a batch that contains a call to such a tool runs one call at a time.
await run("effects: { exclusive: true } on the tool", {}, { ...saveFile, effects: { exclusive: true } });
// #endregion
