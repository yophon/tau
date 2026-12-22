// request() over a scripted model: what the model does wrong, how it is corrected, and how each ending is reported.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	Agent,
	type AgentEvent,
	ExtensionRegistry,
	getCurrentTools,
	type JsonSchema,
	messageText,
	TauError,
	type Tool,
	textResult,
} from "@yophon/tau-kernel";
import { runLoop } from "@yophon/tau-kernel/loop";
import { fixedTools } from "@yophon/tau-kernel/loop/tools";
import { type ScriptedReply, scriptedTransport } from "@yophon/tau-kernel/testing";
import {
	createStructuredOutput,
	OUTPUT_REMINDER,
	OUTPUT_TOOL,
	outputTool,
	StructuredOutputError,
} from "../src/index.ts";

const CITY: JsonSchema = {
	type: "object",
	properties: { city: { type: "string" }, population: { type: "integer", minimum: 1 } },
	required: ["city", "population"],
	additionalProperties: false,
};
const PARIS = { city: "Paris", population: 2_100_000 };

const answer = (args: Record<string, unknown>) => ({ toolCalls: [{ name: OUTPUT_TOOL, arguments: args }] });
const lookup: Tool = {
	name: "lookup",
	description: "Look a city up.",
	parameters: { type: "object", properties: {} },
	execute: async () => textResult("Paris has 2.1 million people"),
};

async function setup(replies: ScriptedReply[], options: { maxTurnsPerPrompt?: number; tools?: Tool[] } = {}) {
	const output = createStructuredOutput();
	const extensions = await ExtensionRegistry.load([output.extension], { strict: true });
	const transport = scriptedTransport(replies);
	const agent = new Agent({ model: { id: "m" }, transport, extensions, systemPrompt: "s", ...options });
	return { output, extensions, transport, agent };
}

const declared = (request: { messages: Parameters<typeof getCurrentTools>[0] } | undefined): string[] =>
	getCurrentTools(request?.messages ?? []).map((tool) => tool.name);

const failsWith = (problem: RegExp) => (error: unknown) => {
	assert.ok(error instanceof StructuredOutputError, String(error));
	assert.equal(error.code, "invalid_response");
	assert.match(error.problems.join("\n"), problem);
	return true;
};

describe("request", () => {
	it("returns the value the model hands in, after its other tools", async () => {
		const { output, agent, transport } = await setup([{ toolCalls: [{ name: "lookup" }] }, answer(PARIS)], {
			tools: [lookup],
		});
		const events: AgentEvent["type"][] = [];
		const value = await output.request(agent, "Largest city of France?", {
			schema: CITY,
			onEvent: (event) => void events.push(event.type),
		});
		assert.deepEqual(value, PARIS);
		assert.equal(transport.requests.length, 2);
		assert.deepEqual(declared(transport.requests[0]), ["lookup", OUTPUT_TOOL]);
		assert.equal(events.at(-1), "agent_settled");
	});

	it("corrects a wrong type, a broken bound and a failed check", async () => {
		const { output, agent, transport } = await setup([
			answer({ city: "Paris", population: "many" }),
			answer({ city: "Paris", population: 0 }),
			answer({ city: "Lyon", population: 5 }),
			answer(PARIS),
		]);
		const value = await output.request<typeof PARIS>(agent, "q", {
			schema: CITY,
			retries: 3,
			check: async ({ city }) => (city === "Lyon" ? "Lyon is not the capital" : undefined),
		});
		assert.deepEqual(value, PARIS);
		const results = agent.messages.filter((message) => message.role === "toolResult").map(messageText);
		assert.match(results[0] ?? "", /population/);
		assert.match(results[1] ?? "", /population: must be >= 1, got 0/);
		assert.match(results[2] ?? "", /Lyon is not the capital/);
		assert.equal(transport.requests.length, 4);
	});

	it("reminds a model that answers in text", async () => {
		const { output, agent, transport } = await setup(["Paris, 2.1 million", answer(PARIS)]);
		assert.deepEqual(await output.request(agent, "q", { schema: CITY }), PARIS);
		const last = transport.requests[1]?.messages.at(-1);
		assert.equal(last?.role === "custom" && last.customType, OUTPUT_REMINDER);
	});

	it("tells a cut-off answer apart, and goes on after it", async () => {
		const cut = { ...answer({ city: "Paris" }), stopReason: "length" as const };
		const fixed = await setup([cut, answer(PARIS)]);
		assert.deepEqual(await fixed.output.request(fixed.agent, "q", { schema: CITY }), PARIS);
		const lost = await setup([cut]);
		await assert.rejects(
			lost.output.request(lost.agent, "q", { schema: CITY, retries: 0 }),
			failsWith(/output token limit/),
		);
	});

	it("fails once the tries are used up, whatever used them", async () => {
		const bad = answer({ city: "Paris", population: 0 });
		const calls = await setup([bad, bad, bad, answer(PARIS)]);
		await assert.rejects(calls.output.request(calls.agent, "q", { schema: CITY }), (error) => {
			assert.equal((error as StructuredOutputError).received, JSON.stringify({ city: "Paris", population: 0 }));
			return failsWith(/must be >= 1/)(error);
		});
		assert.equal(calls.transport.requests.length, 3);
		// Refused by the kernel's own argument check, which never reaches the tool.
		const typed = await setup([answer({ city: 1 }), answer(PARIS)]);
		await assert.rejects(typed.output.request(typed.agent, "q", { schema: CITY, retries: 0 }), failsWith(/population/));
		assert.equal(typed.transport.requests.length, 1);
		const text = await setup(["a", bad, "c", answer(PARIS)]);
		await assert.rejects(text.output.request(text.agent, "q", { schema: CITY }), (error) => {
			assert.equal((error as StructuredOutputError).received, "c");
			return failsWith(/without a call/)(error);
		});
		assert.equal(text.transport.requests.length, 3);
	});

	it("lists at most eight problems of one answer", async () => {
		const properties = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`p${i}`, { minimum: 1 }]));
		const zeros = Object.fromEntries(Object.keys(properties).map((key) => [key, 0]));
		const { output, agent } = await setup([answer(zeros), "no"]);
		await assert.rejects(output.request(agent, "q", { schema: { type: "object", properties }, retries: 1 }));
		const result = agent.messages.find((message) => message.role === "toolResult");
		const text = result ? messageText(result) : "";
		assert.equal(text.match(/must be >= 1/g)?.length, 8);
		assert.match(text, /…and 4 more/);
	});

	it("keeps an answer handed in next to another tool, unless the model replaces it", async () => {
		const both = { toolCalls: [{ name: OUTPUT_TOOL, arguments: PARIS }, { name: "lookup" }] };
		const kept = await setup([both, "That was it."], { tools: [lookup] });
		assert.deepEqual(await kept.output.request(kept.agent, "q", { schema: CITY }), PARIS);
		const replaced = await setup([both, answer({ ...PARIS, population: 3 })], { tools: [lookup] });
		assert.deepEqual(await replaced.output.request(replaced.agent, "q", { schema: CITY }), { ...PARIS, population: 3 });
		// Taken back with one that does not do: the first is not returned in its place.
		for (const wrong of [{ city: "Paris", population: 0 }, { city: 1 }]) {
			const withdrawn = await setup([both, answer(wrong)], { tools: [lookup] });
			await assert.rejects(
				withdrawn.output.request(withdrawn.agent, "q", { schema: CITY, retries: 0 }),
				failsWith(/population/),
			);
		}
	});

	it("refuses an answer split over several calls", async () => {
		const split = {
			toolCalls: [
				{ name: OUTPUT_TOOL, arguments: { value: ["a"] } },
				{ name: OUTPUT_TOOL, arguments: { value: ["b"] } },
			],
		};
		const { output, agent } = await setup([split, answer({ value: ["a", "b"] })]);
		const schema = { type: "array", items: { type: "string" } };
		assert.deepEqual(await output.request(agent, "q", { schema }), ["a", "b"]);
		assert.match(agent.messages.map(messageText).join("\n"), /called 2 times in one reply/);
	});

	it("takes a different schema each time, and declares nothing in between", async () => {
		const { output, agent, transport } = await setup([answer(PARIS), "plain", answer({ value: "red" }), "plain again"]);
		assert.deepEqual(await output.request(agent, "q", { schema: CITY }), PARIS);
		for await (const _ of agent.prompt("hello")) {
		}
		assert.equal(await output.request(agent, "q", { schema: { type: "string", enum: ["red", "blue"] } }), "red");
		for await (const _ of agent.prompt("hello")) {
		}
		assert.deepEqual(transport.requests.map(declared), [[OUTPUT_TOOL], [], [OUTPUT_TOOL], []]);
	});

	it("moves the definitions of a wrapped schema up, so its references still resolve", async () => {
		const schema = { $defs: { name: { type: "string" } }, type: "array", items: { $ref: "#/$defs/name" } };
		const { output, agent, transport } = await setup([answer({ value: [1] }), answer({ value: ["a"] })]);
		assert.deepEqual(await output.request(agent, "q", { schema }), ["a"]);
		const parameters = getCurrentTools(transport.requests[0]?.messages ?? [])[0]?.parameters;
		assert.deepEqual(parameters?.$defs, { name: { type: "string" } });
		assert.deepEqual((parameters?.properties as Record<string, unknown> | undefined)?.value, {
			type: "array",
			items: { $ref: "#/$defs/name" },
		});
		const stray = { type: "array", items: { anyOf: [{ type: "string" }, { $ref: "#" }] } };
		await assert.rejects(output.request(agent, "q", { schema: stray }), { code: "invalid_options" });
	});
});

describe("request: other endings", () => {
	/** Each ending leaves an agent whose next prompt does not declare the tool. */
	const cleanAfter = async (
		replies: ScriptedReply[],
		run: (kit: Awaited<ReturnType<typeof setup>>) => Promise<unknown>,
		options: Parameters<typeof setup>[1] = {},
	): Promise<void> => {
		const kit = await setup([...replies, "after"], options);
		await run(kit);
		for await (const _ of kit.agent.prompt("next")) {
		}
		assert.deepEqual(
			declared(kit.transport.requests.at(-1)),
			(options.tools ?? []).map((tool) => tool.name),
		);
	};

	it("cancelled", async () => {
		const controller = new AbortController();
		await cleanAfter(
			[
				() => {
					controller.abort();
					return "late";
				},
			],
			({ output, agent }) =>
				assert.rejects(output.request(agent, "q", { schema: CITY, signal: controller.signal }), { code: "aborted" }),
		);
		const { output, agent, transport } = await setup([]);
		await assert.rejects(output.request(agent, "q", { schema: CITY, signal: AbortSignal.abort() }), {
			code: "aborted",
		});
		assert.equal(transport.requests.length, 0);
	});

	it("a failed request throws its error", async () => {
		await cleanAfter([{ error: new TauError("network_error", "connection reset") }], ({ output, agent }) =>
			assert.rejects(output.request(agent, "q", { schema: CITY }), {
				code: "network_error",
				message: "connection reset",
			}),
		);
	});

	it("out of turns", async () => {
		await cleanAfter(
			[{ toolCalls: [{ name: "lookup" }] }],
			({ output, agent }) => assert.rejects(output.request(agent, "q", { schema: CITY }), { code: "max_turns" }),
			{ tools: [lookup], maxTurnsPerPrompt: 1 },
		);
	});

	it("a throwing onEvent ends the run", async () => {
		await cleanAfter(["text"], ({ output, agent }) =>
			assert.rejects(
				output.request(agent, "q", {
					schema: CITY,
					onEvent: () => {
						throw new Error("listener");
					},
				}),
				/listener/,
			),
		);
	});

	it("a busy agent, a bad option, a missing extension", async () => {
		const { output, agent, transport } = await setup([answer(PARIS)]);
		const first = output.request(agent, "q", { schema: CITY });
		await assert.rejects(output.request(agent, "q", { schema: CITY }), { code: "busy" });
		assert.deepEqual(await first, PARIS);
		await assert.rejects(output.request(agent, "q", { schema: { not: {} } }), { code: "invalid_options" });
		await assert.rejects(output.request(agent, "q", { schema: CITY, retries: -1 }), { code: "invalid_options" });
		const stranger = new Agent({ model: { id: "m" }, transport });
		await assert.rejects(output.request(stranger, "q", { schema: CITY }), /not loaded in this agent's registry/);
		await assert.rejects(createStructuredOutput().request(agent, "q", { schema: CITY }), /not loaded/);
		assert.equal(transport.requests.length, 1);
	});
});

describe("outputTool in a lightweight loop", () => {
	const run = async (replies: ScriptedReply[]) => {
		const output = outputTool<typeof PARIS>({ schema: CITY });
		const transport = scriptedTransport(replies);
		for await (const _ of runLoop({ model: "m", input: "q", transport, tools: fixedTools([output.tool]) })) {
		}
		return { result: output.result(), requests: transport.requests.length };
	};

	it("corrects a wrong answer; an answer in text leaves no result", async () => {
		const bad = answer({ city: "Paris", population: 0 });
		assert.deepEqual(await run([bad, answer(PARIS)]), { result: { value: PARIS }, requests: 2 });
		assert.deepEqual(await run(["Paris"]), { result: undefined, requests: 1 });
	});
});
