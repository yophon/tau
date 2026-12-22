// P100: the kernel's public entries. "." keeps the default Agent; "./compose" builds an agent from named
// parts with no value path to the standard loop or the tool batch; "./standard" names the standard
// parts. A driver written against ./compose gets narrow ports: tool declarations and an opaque request
// view (no executable tool), the loop's hook calls and custom entries. Publishing maps each entry to dist.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import {
	AgentCore,
	createSessionLog,
	type LoopDriver,
	type LoopFactory,
	type LoopPorts,
	noToolExecution,
	pullResponse,
	type RequestTools,
} from "../src/compose.ts";
import {
	type AgentEvent,
	type AssistantMessage,
	type ChatStreamEvent,
	type ChatTransport,
	emptyUsage,
	TauError,
	type Tool,
	type TransportRequest,
	textResult,
} from "../src/index.ts";
import { batchToolExecution } from "../src/standard.ts";

const ROOT = resolve(import.meta.dirname, "..", "..", "..");
const KERNEL = join(ROOT, "packages", "kernel");
const SRC = join(KERNEL, "src");

function exportedNames(source: string): string[] {
	const names: string[] = [];
	for (const match of source.matchAll(/^export\s+(?:type\s+)?\{([^}]*)\}/gm)) {
		for (const part of match[1].split(",")) {
			const name = part.trim().replace(/^type\s+/, "");
			if (name) names.push(name);
		}
	}
	return names.sort();
}

test("P100: the package exports the default, compose and standard entries, published from dist", async () => {
	const pkg = JSON.parse(readFileSync(join(KERNEL, "package.json"), "utf8"));
	assert.deepEqual(pkg.exports, {
		".": "./src/index.ts",
		"./compose": "./src/compose.ts",
		"./standard": "./src/standard.ts",
		// P114: the lightweight loop and its fixed tools (loop-entry.test.ts).
		"./loop": "./src/loop.ts",
		"./loop/tools": "./src/loop-tools.ts",
		// P117: the scripted model channel for tests (testing-transport.test.ts).
		"./testing": "./src/testing.ts",
		"./package.json": "./package.json",
	});
	const lib = await import(pathToFileURL(join(ROOT, "scripts", "release-lib.mjs")).href);
	assert.deepEqual(lib.toPublishManifest(pkg, "kernel").exports, {
		".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
		"./compose": { types: "./dist/compose.d.ts", default: "./dist/compose.js" },
		"./standard": { types: "./dist/standard.d.ts", default: "./dist/standard.js" },
		"./loop": { types: "./dist/loop.d.ts", default: "./dist/loop.js" },
		"./loop/tools": { types: "./dist/loop-tools.d.ts", default: "./dist/loop-tools.js" },
		"./testing": { types: "./dist/testing.d.ts", default: "./dist/testing.js" },
		"./package.json": "./package.json",
	});
});

test("P100: compose and standard export exactly the composition surface", () => {
	assert.deepEqual(exportedNames(readFileSync(join(SRC, "compose.ts"), "utf8")), [
		"AgentCore",
		"AgentEvent",
		"AgentLog",
		"AgentOperation",
		"AgentOptions",
		"AgentParts",
		"AgentRun",
		"LoopCapabilities",
		"LoopCommitPort",
		"LoopDriver",
		"LoopFactory",
		"LoopHookPort",
		"LoopHooks",
		"LoopInputPort",
		"LoopModelPort",
		"LoopPorts",
		"LoopRunPort",
		"LoopSessionPort",
		"LoopToolPort",
		"NO_TOOLS_TEXT",
		"RequestTools",
		"SessionCoordinator",
		"SessionCoordinatorOptions",
		"SessionFactory",
		"SetModelOptions",
		"StreamedResponse",
		"ToolBatch",
		"ToolExecution",
		"ToolExecutionFactory",
		"ToolExecutionHost",
		"ToolOutcome",
		"TurnLoopSettings",
		"TurnStreamHost",
		"createNestedCalls",
		"createSessionLog",
		"noToolExecution",
		"pullResponse",
	]);
	assert.deepEqual(exportedNames(readFileSync(join(SRC, "standard.ts"), "utf8")), [
		"PreflightLock",
		"ToolScheduling",
		"batchToolExecution",
		"createTurnLoop",
	]);
});

// Static imports only: `import type` / `export type` are erased (as scripts/check-structure.mjs reads them).
const STATIC_IMPORT = /^(?:import|export)\s+(?!type\b)(?:[^"';]*?\sfrom\s+)?["'](\.[^"']+)["']/gm;

function valueGraph(entry: string): Map<string, string | undefined> {
	const via = new Map<string, string | undefined>([[entry, undefined]]);
	const queue = [entry];
	while (queue.length > 0) {
		const file = queue.shift() as string;
		for (const match of readFileSync(file, "utf8").matchAll(STATIC_IMPORT)) {
			const next = resolve(dirname(file), match[1]);
			if (!existsSync(next) || via.has(next)) continue;
			via.set(next, file);
			queue.push(next);
		}
	}
	return via;
}

test("P100: the compose entry has no value path to the standard parts or the default entry", () => {
	const graph = valueGraph(join(SRC, "compose.ts"));
	for (const name of [
		"turn-loop.ts",
		"tool-batch.ts",
		"tool-scheduling.ts",
		"batch-tools.ts",
		"agent.ts",
		"index.ts",
	]) {
		const file = join(SRC, name);
		const chain: string[] = [];
		for (let at: string | undefined = file; at !== undefined && graph.has(at); at = graph.get(at)) {
			chain.unshift(relative(ROOT, at));
		}
		assert.ok(!graph.has(file), `compose.ts reaches ${chain.join(" → ")}`);
	}
	const standard = valueGraph(join(SRC, "standard.ts"));
	assert.ok(!standard.has(join(SRC, "agent.ts")) && !standard.has(join(SRC, "index.ts")));
});

function scripted(text: string, seen: TransportRequest[]): ChatTransport {
	const transport = async function* (request: TransportRequest): AsyncGenerator<ChatStreamEvent> {
		seen.push(request);
		yield { type: "text_delta", delta: text };
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text }],
			api: "script",
			provider: "script",
			model: request.model ?? "unknown",
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: Date.now(),
		};
		yield { type: "response_end", message };
	} as ChatTransport;
	transport.provider = "script";
	transport.api = "script";
	return transport;
}

/** A one-shot driver written only against the compose entry; it records what its ports expose. */
function oneShot(record: (ports: LoopPorts) => void): LoopFactory {
	return (ports): LoopDriver => {
		const answer = async function* (signal: Parameters<LoopDriver["resume"]>[0]) {
			const ctx = ports.hooks.context();
			ports.run.enterLoop();
			try {
				record(ports);
				await ports.session.flushWrites();
				const labels = ports.model.labels();
				const partial: AssistantMessage = {
					role: "assistant",
					content: [],
					api: labels.api,
					provider: labels.provider,
					model: ports.model.model,
					usage: emptyUsage(),
					stopReason: "pending",
					timestamp: Date.now(),
				};
				const stream = ports.model.transport({
					messages: [...ports.session.messages],
					signal,
					model: ports.model.model,
				});
				const streamed = yield* pullResponse(ports.hooks, stream, partial, ctx, partial.timestamp, signal);
				const { message } = await ports.commit.commitReply(streamed.message ?? partial, ctx);
				yield { type: "assistant_message", message } as AgentEvent;
				await ports.session.appendCustom("one_shot", { done: true });
				yield { type: "agent_end", messages: ports.session.messages } as AgentEvent;
				return "completed" as const;
			} finally {
				ports.run.exitLoop();
			}
		};
		return {
			async *prompt(input, signal) {
				await ports.commit.commitMessage(
					{ role: "user", content: input, timestamp: Date.now() },
					ports.hooks.context(),
				);
				return yield* answer(signal);
			},
			resume: (signal) => answer(signal),
		};
	};
}

test("P100: a driver from the compose entry answers, and its tool port hands out no executable tool", async () => {
	const echo: Tool = {
		name: "echo",
		description: "echo",
		parameters: { type: "object", properties: {} },
		executionMode: "sequential",
		execute: async () => textResult("ran"),
	};
	let view: RequestTools | undefined;
	let declared: object[] = [];
	const seen: TransportRequest[] = [];
	const agent = new AgentCore(
		{ model: { id: "m" }, transport: scripted("composed answer", seen), tools: [echo] },
		{
			loop: oneShot((ports) => {
				view = ports.tools.requestTools();
				declared = ports.tools.computeLoadout().declared;
			}),
			session: createSessionLog,
			tools: batchToolExecution,
		},
	);
	const events: AgentEvent[] = [];
	for await (const event of agent.prompt("hi")) events.push(event);
	assert.equal(events.at(-1)?.type, "agent_settled");
	assert.equal((agent.messages.at(-1) as AssistantMessage).role, "assistant");
	assert.equal(seen.length, 1);
	assert.ok(
		agent
			.sessionManager()
			.getEntries()
			.some((entry) => entry.type === "custom"),
	);

	assert.ok(view && Object.isFrozen(view));
	assert.deepEqual(Object.keys(view).sort(), ["executionMode", "has"]);
	assert.equal(view.has("echo"), true);
	assert.equal(view.executionMode("echo"), "sequential");
	assert.deepEqual(
		declared.map((tool) => Object.keys(tool).sort()),
		[["description", "name", "parameters"]],
	);
	assert.ok(!declared.some((tool) => "execute" in tool));
});

test("P100: a request view the port did not make is refused before any call runs", async () => {
	let failure: unknown;
	const agent = new AgentCore(
		{ model: { id: "m" }, transport: scripted("x", []) },
		{
			loop: oneShot((ports) => {
				try {
					ports.tools.runSequential(
						[],
						{ has: () => false, executionMode: () => undefined },
						ports.hooks.context(),
						undefined,
						{
							messages: [],
							entryIds: [],
							terminate: [],
						},
					);
				} catch (error) {
					failure = error;
				}
			}),
			session: createSessionLog,
			tools: noToolExecution,
		},
	);
	for await (const _event of agent.prompt("hi")) {
		// drain
	}
	assert.ok(failure instanceof TauError && failure.code === "invalid_state");
});

async function bundle(contents: string): Promise<{ size: number; inputs: Record<string, number> }> {
	const output = await build({
		stdin: { contents, resolveDir: SRC },
		bundle: true,
		write: false,
		metafile: true,
		format: "esm",
		platform: "neutral",
		target: "es2020",
		minify: true,
		legalComments: "none",
	});
	const inputs = Object.values(output.metafile.outputs)[0].inputs;
	return {
		size: output.outputFiles[0].contents.length,
		inputs: Object.fromEntries(Object.entries(inputs).map(([name, input]) => [name, input.bytesInOutput])),
	};
}

const carried = (inputs: Record<string, number>, file: string): boolean =>
	Object.entries(inputs).some(([name, bytes]) => name.endsWith(file) && bytes > 0);

test("P100: entry sizes — the default Agent, the standard loop without tools, a custom driver without tools", async (t) => {
	const standard = await bundle('export { Agent } from "./index.ts";');
	const registry = await bundle('export { ExtensionRegistry } from "./index.ts";');
	const loopOnly = await bundle(`
import { AgentCore, createSessionLog, noToolExecution } from "./compose.ts";
import { createTurnLoop } from "./standard.ts";
export const make = (o) => new AgentCore(o, { loop: createTurnLoop, session: createSessionLog, tools: noToolExecution });
`);
	const custom = await bundle(`
import { AgentCore, createSessionLog, noToolExecution } from "./compose.ts";
const loop = (ports) => ({ prompt: async function* () { ports.run.enterLoop(); ports.run.exitLoop(); return "completed"; }, resume: async function* () { return "completed"; } });
export const make = (o) => new AgentCore(o, { loop, session: createSessionLog, tools: noToolExecution });
`);
	t.diagnostic(
		`esbuild minified ESM: Agent ${standard.size} B, ExtensionRegistry ${registry.size} B, standard loop without tools ${loopOnly.size} B, custom driver without tools ${custom.size} B`,
	);
	assert.ok(custom.size < loopOnly.size && loopOnly.size < standard.size);
	assert.ok(!carried(registry.inputs, "turn-loop.ts") && !carried(registry.inputs, "tool-batch.ts"));
	assert.ok(!carried(custom.inputs, "turn-loop.ts") && !carried(custom.inputs, "tool-batch.ts"));
	for (const entry of [loopOnly, custom]) {
		assert.ok(!carried(entry.inputs, "nested-calls.ts"), "a tool-free loop needs no nested call runner");
	}
	assert.ok(carried(standard.inputs, "nested-calls.ts"));
	assert.ok(!carried(custom.inputs, "/agent.ts") && !carried(custom.inputs, "/index.ts"));
});
