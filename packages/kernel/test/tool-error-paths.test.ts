// P124: what a tool or its caller gets wrong stays with that call.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	Agent,
	type AgentEvent,
	type AgentMessage,
	type AgentOptions,
	createTracer,
	defaultPlatform,
	type Extension,
	ExtensionRegistry,
	type ExtensionToolContext,
	emptyUsage,
	messageText,
	type Tool,
	type ToolCallOutcome,
	type ToolResult,
	type TraceSpan,
	textResult,
} from "../src/index.ts";
import { runLoop } from "../src/loop.ts";
import { fixedTools } from "../src/loop-tools.ts";
import { type ScriptedReply, scriptedTransport } from "../src/testing.ts";

const tool = (name: string, execute: Tool["execute"], extra: Partial<Tool> = {}): Tool => ({
	name,
	description: "",
	parameters: { type: "object", properties: {} },
	execute,
	...extra,
});

async function setup(
	replies: ScriptedReply[],
	tools: Tool[],
	extensions?: Extension[],
	options?: Partial<AgentOptions>,
) {
	const registry = extensions && (await ExtensionRegistry.load(extensions, { strict: true }));
	const agent = new Agent({
		platform: defaultPlatform(),
		model: { id: "m" },
		transport: scriptedTransport(replies),
		tools,
		...(registry ? { extensions: registry } : {}),
		...options,
	});
	return { agent, registry };
}

async function collect(run: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of run) events.push(event);
	return events;
}

const calls = (...names: string[]): ScriptedReply => ({ toolCalls: names.map((name) => ({ name })) });
const results = (messages: readonly AgentMessage[]) =>
	messages.flatMap((message) =>
		message.role === "toolResult" ? [`${message.toolName} ${message.isError}: ${messageText(message)}`] : [],
	);

for (const extensions of [undefined, []] as (Extension[] | undefined)[]) {
	describe(extensions ? "with a registry" : "without a registry", () => {
		it("a result that is not JSON fails its own call only", async () => {
			const circular: Record<string, unknown> = {};
			circular.self = circular;
			const bad = tool("bad", async () => ({ ...textResult("secret"), details: circular as never }));
			const good = tool("good", async () => textResult("fine"));
			const { agent } = await setup([calls("bad", "good"), "done"], [bad, good], extensions);
			const events = await collect(agent.prompt("go"));
			const [first, second] = results(agent.messages);
			assert.match(first ?? "", /^bad true: Tool bad already ran, but its result is not JSON/);
			assert.equal(second, "good false: fine");
			assert.equal(events.at(-1)?.type, "agent_settled");
		});

		it("ctx.executeTool() never rejects for what the inner tool or its arguments are", async () => {
			const outcomes: ToolCallOutcome[] = [];
			const inner = tool("inner", async () => ({ output: "old shape" }) as unknown as ToolResult);
			const nothing = tool("nothing", async () => undefined as unknown as ToolResult);
			const outer = tool("outer", async (_args, _signal, _update, ctx) => {
				for (const [name, args] of [
					["inner", {}],
					["nothing", {}],
					["inner", { big: 1n }],
				] as const)
					outcomes.push((await (ctx as ExtensionToolContext).executeTool?.(name, args)) as ToolCallOutcome);
				return textResult("ok");
			});
			const { agent } = await setup([calls("outer"), "done"], [outer, inner, nothing], extensions);
			await collect(agent.prompt("go"));
			assert.deepEqual(
				outcomes.map((outcome) => outcome.isError),
				[true, true, true],
			);
			const result = agent.messages.find((message) => message.role === "toolResult");
			assert.deepEqual(result?.role === "toolResult" && result.nestedCalls?.calls.map((call) => call.status), [
				"error",
				"error",
				"error",
			]);
		});

		it("a nested onUpdate that throws leaves the inner tool alone", async () => {
			let inner: ToolCallOutcome | undefined;
			const work = tool("work", async (_args, _signal, onUpdate) => {
				onUpdate?.("half");
				await new Promise<void>((resolve) =>
					setTimeout(() => {
						onUpdate?.("most");
						resolve();
					}, 1),
				);
				return textResult("inner done");
			});
			const outer = tool("outer", async (_args, _signal, _update, ctx) => {
				inner = await ctx?.executeTool?.(
					"work",
					{},
					{
						onUpdate: () => {
							throw new Error("consumer bug");
						},
					},
				);
				return textResult("ok");
			});
			const { agent } = await setup([calls("outer"), "done"], [outer, work], extensions);
			await collect(agent.prompt("go"));
			assert.equal(inner?.isError, false);
		});
	});
}

describe("tool results", () => {
	it("a tool_result handler that returns something other than content blocks fails the call", async () => {
		let inner: ToolCallOutcome | undefined;
		const work = tool("work", async () => textResult("x"));
		const outer = tool("outer", async (_args, _signal, _update, ctx) => {
			inner = await ctx?.executeTool?.("work", {});
			return textResult("ok");
		});
		const { agent } = await setup(
			[calls("outer"), "done"],
			[outer, work],
			[
				(api) =>
					void api.on("tool_result", (event) =>
						event.toolName === "work" ? { content: "text" as unknown as ToolResult["content"] } : undefined,
					),
			],
		);
		await collect(agent.prompt("go"));
		assert.equal(inner?.isError, true);
	});

	it("tool_execution_end carries the result the model will get, also for an invalid one", async () => {
		const seen: unknown[] = [];
		const { agent } = await setup(
			[calls("bad"), "done"],
			[tool("bad", async () => undefined as unknown as ToolResult)],
			[(api) => void api.on("tool_execution_end", (event) => void seen.push(event.result?.isError))],
		);
		await collect(agent.prompt("go"));
		assert.deepEqual(seen, [true]);
	});

	it("the host's tool_result event always says whether it is an error", async () => {
		for (const extensions of [undefined, []]) {
			const { agent } = await setup([calls("ok"), "done"], [tool("ok", async () => textResult("x"))], extensions);
			const event = (await collect(agent.prompt("go"))).find((event) => event.type === "tool_result");
			assert.equal(event?.type === "tool_result" && event.result.isError, false);
		}
	});

	it("the lightweight loop: a result that is not JSON is stored as an error", async () => {
		const stored: AgentMessage[] = [];
		const run = runLoop({
			model: "m",
			input: "go",
			transport: scriptedTransport([calls("bad"), "done"]),
			tools: fixedTools([tool("bad", async () => ({ ...textResult("x"), details: { n: 1n } as never }))]),
			append: (message) => void stored.push(message),
		});
		await collect(run);
		assert.match(results(stored)[0] ?? "", /^bad true: .*not JSON/);
	});

	it("nested calls of an earlier run are not counted again when a call id comes back", async () => {
		const usage = { ...emptyUsage(), output: 100, totalTokens: 100 };
		const inner = tool("inner", async () => ({ ...textResult("x"), usage }));
		let fail = true;
		const outer = tool("outer", async (_args, _signal, _update, ctx) => {
			await ctx?.executeTool?.("inner", {});
			return textResult("ok");
		});
		const reply: ScriptedReply = {
			toolCalls: [
				{ id: "a", name: "first" },
				{ id: "b", name: "outer" },
			],
		};
		const { agent } = await setup(
			[reply, reply, "done"],
			[tool("first", async () => textResult("1")), outer, inner],
			[
				(api) =>
					void api.on("message_end", (event) => {
						if (fail && event.message.role === "toolResult") throw new Error("boom");
						return undefined;
					}),
			],
		);
		await assert.rejects(collect(agent.prompt("one")), /boom/);
		fail = false;
		await collect(agent.prompt("two"));
		const last = agent.messages.findLast((message) => message.role === "toolResult" && message.toolName === "outer");
		assert.equal(last?.role === "toolResult" && last.nestedCalls?.calls.length, 1);
		assert.equal(last?.role === "toolResult" && last.usage?.output, 100);
	});
});

describe("traces", () => {
	async function traced(
		replies: ScriptedReply[],
		tools: Tool[],
		extension: Extension,
		act?: (agent: Agent) => unknown,
	) {
		const spans: TraceSpan[] = [];
		const { agent, registry } = await setup(replies, tools, [{ name: "ext", factory: extension } as never]);
		registry?.setTracer(createTracer({ sink: (span) => void spans.push(span) }));
		await (act ?? ((agent) => collect(agent.prompt("go"))))(agent);
		return spans;
	}

	it("input and before_agent_start belong to the prompt (#50)", async () => {
		const spans = await traced(["hi"], [], (api) => {
			api.on("input", () => undefined);
			api.on("before_agent_start", () => undefined);
		});
		const roots = spans.filter((span) => span.parentSpanId === undefined);
		assert.deepEqual(
			roots.map((span) => `${span.kind} ${span.outcome}`),
			["prompt ok"],
		);
		assert.deepEqual(
			spans.filter((span) => span.parentSpanId === roots[0]?.spanId).map((span) => span.name),
			["input", "before_agent_start", "run"],
		);
	});

	it("a prompt that fails before its loop, or whose input was taken over, still ends its span", async () => {
		const failed = await traced(
			[],
			[],
			(api) => {
				api.on("before_agent_start", () => {
					throw new Error("no");
				});
			},
			(agent) => assert.rejects(collect(agent.prompt("go"))),
		);
		assert.equal(failed.at(-1)?.kind, "prompt");
		assert.equal(failed.at(-1)?.outcome, "error");
		const taken = await traced([], [], (api) => void api.on("input", () => ({ action: "handled" })));
		assert.equal(taken.at(-1)?.kind, "prompt");
		assert.equal(taken.at(-1)?.outcome, "ok");
	});

	it("nested calls refused before or after the hooks have an error span under their caller (#50)", async () => {
		const strict = tool("strict", async () => textResult("x"), {
			parameters: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] },
		});
		const outer = tool("outer", async (_args, _signal, _update, ctx) => {
			await ctx?.executeTool?.("strict", {});
			await ctx?.executeTool?.("unknown", {});
			await new Promise((resolve) => setTimeout(resolve, 20));
			return textResult("ok");
		});
		const spans = await traced(
			[calls("outer"), "done"],
			[outer, strict],
			(api) => void api.on("tool_call", () => undefined),
		);
		const tools = spans.filter((span) => span.kind === "tool");
		assert.deepEqual(
			tools.map((span) => `${span.name} ${span.outcome}`),
			["strict error", "unknown error", "outer ok"],
		);
		assert.ok(tools.slice(0, 2).every((span) => span.parentSpanId === tools[2]?.spanId && span.durationMs < 15));
	});

	it("calls run through the registry for another agent get no tool span here", async () => {
		const spans = await traced(
			[calls("outer"), "done"],
			[
				tool("outer", async (_args, _signal, _update, ctx) => {
					// What a subagent's guard does: the parent's handlers rule on the child's call, which reuses the id.
					await child?.runToolCall(
						{ type: "tool_call", toolCallId: "call_1", toolName: "childs", input: {} },
						ctx as never,
					);
					return textResult("ok");
				}),
			],
			(api) => void api.on("tool_call", () => undefined),
			async (agent) => {
				child = (agent as unknown as { extensions: ExtensionRegistry }).extensions;
				await collect(agent.prompt("go"));
			},
		);
		assert.deepEqual(
			spans.filter((span) => span.kind === "tool").map((span) => `${span.name} ${span.outcome}`),
			["outer ok"],
		);
	});
	let child: ExtensionRegistry | undefined;

	it("a stream that fails to close after its final message is still a finished request", async () => {
		const spans: TraceSpan[] = [];
		const base = scriptedTransport(["hello"]);
		const registry = await ExtensionRegistry.load([]);
		registry.setTracer(createTracer({ sink: (span) => void spans.push(span) }));
		const agent = new Agent({
			model: { id: "m" },
			extensions: registry,
			transport: async function* (request) {
				try {
					yield* base(request);
				} finally {
					// biome-ignore lint/correctness/noUnsafeFinally: a channel whose cleanup fails
					throw new Error("socket already closed");
				}
			},
		});
		await collect(agent.prompt("hi"));
		const request = spans.find((span) => span.kind === "model_request");
		assert.equal(request?.outcome, "ok");
		assert.equal(request?.attributes.stopReason, "stop");
	});
});

describe("a tool that times out", () => {
	const spent = { ...emptyUsage(), output: 100, totalTokens: 100 };
	/** Ends only when ctx.signal fires, and says what it used. */
	const waits = (same: boolean[]) =>
		tool("waits", async (_args, signal, _update, ctx) => {
			same.push(ctx?.signal === signal);
			await new Promise<void>((resolve) => ctx?.signal?.addEventListener("abort", () => resolve()));
			return { ...textResult("partial"), usage: spent };
		});

	for (const extensions of [undefined, []] as (Extension[] | undefined)[]) {
		it(`hears of it through ctx.signal, and its usage counts (${extensions ? "with" : "without"} a registry)`, async () => {
			const same: boolean[] = [];
			const { agent } = await setup([calls("waits"), "done"], [waits(same)], extensions, {
				toolScheduling: { timeoutMs: 20 },
			});
			const stuck = setTimeout(() => agent.abort(), 2000);
			await collect(agent.prompt("go"));
			clearTimeout(stuck);
			assert.deepEqual(same, [true]);
			assert.deepEqual(results(agent.messages), ["waits true: Tool waits timed out after 20 ms"]);
			assert.equal(agent.getSessionUsage().output, 100);
		});
	}

	it("a nested call's ctx.signal is the one its caller passed", async () => {
		const own = new AbortController();
		let inner: unknown;
		const outer = tool("outer", async (_args, _signal, _update, ctx) => {
			await (ctx as ExtensionToolContext).executeTool?.("inner", {}, { signal: own.signal });
			return textResult("ok");
		});
		const nested = tool("inner", async (_args, _signal, _update, ctx) => {
			inner = ctx?.signal;
			return textResult("ok");
		});
		const { agent } = await setup([calls("outer"), "done"], [outer, nested]);
		await collect(agent.prompt("go"));
		assert.equal(inner, own.signal);
	});

	it("without a usable result there is only the timeout", async () => {
		const nothing = tool("nothing", async (_args, signal) => {
			await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
			return undefined as never;
		});
		const { agent } = await setup([calls("nothing"), "done"], [nothing], undefined, {
			toolScheduling: { timeoutMs: 20 },
		});
		await collect(agent.prompt("go"));
		assert.deepEqual(results(agent.messages), ["nothing true: Tool nothing timed out after 20 ms"]);
	});
});
