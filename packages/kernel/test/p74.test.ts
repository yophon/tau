// P74 (D74): the kernel has no compaction. It keeps the data layer (compaction, branch_summary and
// context_edit entries and how they project) and neutral interfaces: appendCompaction,
// appendContextEdit, navigateTo({ summarizer }), and a turn_end handler that fixed the context may
// ask for an errored turn again. Compaction itself is @yophon/tau-ext-compaction's (its tests).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent, type AgentEvent } from "../src/agent.ts";
import { TauError } from "../src/errors.ts";
import { type Extension, ExtensionRegistry } from "../src/extensions.ts";
import { type AgentMessage, type AssistantMessage, emptyUsage, type StopReason } from "../src/messages.ts";
import type { PlatformResponse } from "../src/platform.ts";
import type { ChatStreamEvent, ChatTransport, TransportRequest } from "../src/transport.ts";
import { withCompat } from "./compat.ts";
import { fakePlatform, makeSseResponse, textTurn } from "./helpers.ts";

const config = { baseUrl: "https://fake.test/v1", model: "fake" };

function reply(text: string, stopReason: StopReason = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: text === "" ? [] : [{ type: "text", text }],
		api: "openai-completions",
		provider: "openai-compat",
		model: "fake",
		usage: emptyUsage(),
		stopReason,
		timestamp: 1,
	};
}

function scripted(texts: string[], requests: TransportRequest[] = []): ChatTransport {
	let call = 0;
	return (request) => {
		requests.push(request);
		const text = texts[call++] ?? "extra";
		return (async function* (): AsyncGenerator<ChatStreamEvent> {
			yield { type: "response_end", message: reply(text) };
		})();
	};
}

const history: AgentMessage[] = [
	{ role: "user", content: "q1 ".repeat(50), timestamp: 1 },
	reply("a1 ".repeat(50)),
	{ role: "user", content: "q2 ".repeat(50), timestamp: 2 },
	reply("a2 ".repeat(50)),
];

async function drain(run: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
	const events: AgentEvent[] = [];
	for await (const event of run) events.push(event);
	return events;
}

const overflowResponse = (): PlatformResponse => ({
	ok: false,
	status: 400,
	text: async () => JSON.stringify({ error: { message: "prompt is too long: 300000 tokens > 200000 maximum" } }),
	body: null,
});

describe("P74: the kernel never compacts", () => {
	it("no compaction with a window, however full; no compact or context usage on the agent or ctx", async () => {
		const requests: TransportRequest[] = [];
		const agent = new Agent(
			withCompat({
				config: { ...config, contextWindow: 100 },
				transport: scripted(["one", "two"], requests),
				platform: fakePlatform([]),
				initialMessages: history,
			}),
		);
		await drain(agent.prompt("q3 ".repeat(200)));
		await drain(agent.prompt("q4"));
		assert.equal(requests.length, 2, "no summary request");
		assert.ok(!agent.messages.some((message) => message.role === "compactionSummary"));
		const surface = agent as unknown as Record<string, unknown>;
		assert.equal(surface.compact, undefined);
		assert.equal(surface.getContextUsage, undefined);
		const ctx = agent.extensionContext() as unknown as Record<string, unknown>;
		assert.equal(ctx.compact, undefined);
		assert.equal(ctx.getContextUsage, undefined);
		assert.equal(typeof ctx.appendCompaction, "function");
		assert.equal(typeof ctx.appendContextEdit, "function");
	});

	it("an overflow ends the run with the error; the attempt stays in context", async () => {
		const agent = new Agent(withCompat({ config, platform: fakePlatform([overflowResponse()]) }));
		const events = await drain(agent.prompt("hi"));
		assert.ok(events.some((event) => event.type === "agent_end"));
		const last = agent.messages.at(-1);
		assert.ok(last?.role === "assistant" && last.stopReason === "error", "the failed attempt is still in context");
		assert.match(last.errorMessage ?? "", /prompt is too long/);
	});

	it("navigateTo without a summarizer moves the leaf without a branch summary and without a request", async () => {
		const requests: TransportRequest[] = [];
		const agent = new Agent(
			withCompat({ config, transport: scripted(["one", "two"], requests), platform: fakePlatform([]) }),
		);
		await drain(agent.prompt("q1"));
		await drain(agent.prompt("q2"));
		const firstAnswer = agent.extensionContext().sessionManager?.getBranch()[1];
		assert.ok(firstAnswer);
		assert.deepEqual(await agent.navigateTo(firstAnswer.id), { cancelled: false });
		assert.equal(requests.length, 2);
		assert.deepEqual(
			agent.messages.map((message) => message.role),
			["user", "assistant"],
		);
		assert.ok(
			!agent
				.extensionContext()
				.sessionManager?.getEntries()
				.some((entry) => entry.type === "branch_summary"),
		);
	});
});

describe("P74: appendCompaction and appendContextEdit", () => {
	it("appendCompaction records the summary, checkpoints the system message, keeps the usage as given and projects", async () => {
		const agent = new Agent(
			withCompat({
				config,
				systemPrompt: "SYSTEM",
				transport: scripted(["one"]),
				platform: fakePlatform([]),
				initialMessages: history,
			}),
		);
		await drain(agent.prompt("q3"));
		const branch = agent.extensionContext().sessionManager?.getBranch() ?? [];
		const keep = branch.at(-2);
		assert.ok(keep);
		const entry = await agent.appendCompaction({
			summary: "S",
			firstKeptEntryId: keep.id,
			tokensBefore: 7,
			// P77a: priced by the summary's transport (withPricing); the kernel writes it as given.
			usage: {
				...emptyUsage(),
				input: 1_000_000,
				totalTokens: 1_000_000,
				cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
			},
		});
		assert.equal(entry.type, "compaction");
		if (entry.type !== "compaction") return;
		assert.equal(entry.fromHook, undefined);
		assert.equal(entry.systemMessage?.role, "system", "the boundary checkpoints the system message");
		assert.equal(entry.usage?.cost.total, 1, "the usage as given");
		assert.deepEqual(
			agent.messages.map((message) => message.role),
			["system", "compactionSummary", "user", "assistant"],
		);
	});

	it("appendCompaction rejects a firstKeptEntryId off the branch and writes nothing", async () => {
		const agent = new Agent(
			withCompat({ config, transport: scripted([]), platform: fakePlatform([]), initialMessages: history }),
		);
		await agent.flush();
		const before = agent.extensionContext().sessionManager?.getEntries().length;
		await assert.rejects(
			agent.appendCompaction({ summary: "S", firstKeptEntryId: "nowhere", tokensBefore: 1 }),
			(error: unknown) => error instanceof TauError && error.code === "invalid_state",
		);
		assert.equal(agent.extensionContext().sessionManager?.getEntries().length, before);
	});

	it("appendContextEdit omits an entry from the context; fromHook marks a handler's compaction", async () => {
		const agent = new Agent(
			withCompat({ config, transport: scripted([]), platform: fakePlatform([]), initialMessages: history }),
		);
		await agent.flush();
		const branch = agent.extensionContext().sessionManager?.getBranch() ?? [];
		const lastAnswer = branch.at(-1);
		assert.ok(lastAnswer);
		await agent.appendContextEdit(lastAnswer.id, null);
		assert.equal(agent.messages.at(-1)?.role, "user");
		const entry = await agent.appendCompaction({
			summary: "EXT",
			firstKeptEntryId: branch[0].id,
			tokensBefore: 1,
			fromHook: true,
		});
		assert.ok(entry.type === "compaction" && entry.fromHook === true);
	});
});

describe("P74: navigateTo's summarizer", () => {
	async function twoTurns(extensions: Extension[] = []) {
		const agent = new Agent(
			withCompat({
				config,
				platform: fakePlatform([makeSseResponse(textTurn("one")), makeSseResponse(textTurn("two"))]),
				extensions: await ExtensionRegistry.load(extensions),
			}),
		);
		await drain(agent.prompt("q1"));
		await drain(agent.prompt("q2"));
		const firstAnswer = agent.extensionContext().sessionManager?.getBranch()[1];
		assert.ok(firstAnswer);
		return { agent, target: firstAnswer.id };
	}

	it("gets the abandoned entries and the instructions; its summary becomes the branch_summary entry", async () => {
		const { agent, target } = await twoTurns();
		const asked: unknown[] = [];
		const result = await agent.navigateTo(target, {
			customInstructions: "focus",
			summarizer: async (request) => {
				asked.push({ types: request.entries.map((entry) => entry.type), instructions: request.customInstructions });
				return { summary: "BRANCH", details: { custom: true } };
			},
		});
		assert.deepEqual(result, { cancelled: false });
		assert.deepEqual(asked, [{ types: ["message", "message"], instructions: "focus" }]);
		const entry = agent.extensionContext().sessionManager?.getEntries().at(-1);
		assert.ok(entry?.type === "branch_summary" && entry.summary === "BRANCH" && entry.fromHook !== true);
	});

	it("a session_before_tree summary wins over the summarizer; an aborted summarizer cancels", async () => {
		const supplied: Extension = (api) => {
			api.on("session_before_tree", () => ({ summary: { summary: "FROM HOOK" } }));
		};
		const first = await twoTurns([supplied]);
		let called = false;
		await first.agent.navigateTo(first.target, {
			summarizer: async () => {
				called = true;
				return { summary: "unused" };
			},
		});
		assert.equal(called, false);
		const entry = first.agent.extensionContext().sessionManager?.getEntries().at(-1);
		assert.ok(entry?.type === "branch_summary" && entry.summary === "FROM HOOK" && entry.fromHook === true);

		const second = await twoTurns();
		const result = await second.agent.navigateTo(second.target, {
			summarizer: async () => {
				throw new TauError("aborted", "stopped");
			},
		});
		assert.deepEqual(result, { cancelled: true });
	});
});

describe("P74: turn_end may ask for an errored turn again", () => {
	function overflowThenOk(): PlatformResponse[] {
		return [overflowResponse(), makeSseResponse(textTurn("second try"))];
	}

	it("once the failed reply left the context, the turn runs again: no agent_end between, not counted", async () => {
		const turns: number[] = [];
		const fixer: Extension = (api) => {
			api.on("turn_start", (event) => {
				turns.push(event.turnIndex);
			});
			api.on("turn_end", async (event, ctx) => {
				if (event.outcome !== "error") return undefined;
				await ctx.appendContextEdit?.(event.messageEntryId, null);
				return { continue: true };
			});
		};
		const agent = new Agent(
			withCompat({
				config,
				platform: fakePlatform(overflowThenOk()),
				maxTurnsPerPrompt: 1,
				extensions: await ExtensionRegistry.load([fixer]),
			}),
		);
		const events = await drain(agent.prompt("hi"));
		assert.equal(events.filter((event) => event.type === "agent_end").length, 1);
		assert.deepEqual(turns, [0, 0], "the same turn again, within a one-turn budget");
		assert.match(JSON.stringify(agent.messages.at(-1)), /second try/);
		assert.ok(!agent.messages.some((message) => message.role === "assistant" && message.stopReason === "error"));
	});

	it("with the failed reply still in context the request is ignored and reported", async () => {
		const reported: string[] = [];
		const asks: Extension = (api) => {
			api.on("turn_end", (event) => (event.outcome === "error" ? { continue: true } : undefined));
		};
		const registry = await ExtensionRegistry.load([asks]);
		registry.setErrorSink(({ event, error }) => reported.push(`${event}: ${error.message}`));
		const agent = new Agent(withCompat({ config, platform: fakePlatform(overflowThenOk()), extensions: registry }));
		await drain(agent.prompt("hi"));
		assert.equal(agent.messages.at(-1)?.role, "assistant");
		assert.match(JSON.stringify(agent.messages.at(-1)), /prompt is too long/);
		assert.equal(reported.length, 1);
		assert.match(reported[0], /errored turn again/);
	});

	it("a run aborted while the handler ran ends as aborted instead of running the turn again", async () => {
		const fixer: Extension = (api) => {
			api.on("turn_end", async (event, ctx) => {
				if (event.outcome !== "error") return undefined;
				await ctx.appendContextEdit?.(event.messageEntryId, null);
				ctx.abort?.();
				return { continue: true };
			});
		};
		const requests: unknown[] = [];
		const agent = new Agent(
			withCompat({
				config,
				platform: fakePlatform(overflowThenOk(), requests),
				extensions: await ExtensionRegistry.load([fixer]),
			}),
		);
		const events = await drain(agent.prompt("hi"));
		assert.equal(requests.length, 1, "no second request");
		assert.ok(events.some((event) => event.type === "agent_settled" && event.aborted));
	});
});

describe("P74: nextRequest for another model", () => {
	it("names the model the request is for; the channel stays the agent's", async () => {
		const agent = new Agent(withCompat({ config, transport: scripted([]), platform: fakePlatform([]) }));
		const own = await agent.nextRequest({ context: false });
		const other = await agent.nextRequest({ context: false, model: "summary-model" });
		assert.equal(own.request.model, "fake");
		assert.equal(other.request.model, "summary-model");
		assert.equal(other.transport, own.transport);
	});
});
