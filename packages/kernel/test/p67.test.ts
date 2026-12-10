// P67 (D67): compaction behind the compactor seam. Without a compactor the agent never compacts;
// with one, the kernel keeps the timing, the events, the checks and the write.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent, type AgentEvent } from "../src/agent.ts";
import type { CompactionResult, Compactor } from "../src/compactor.ts";
import { TauError } from "../src/errors.ts";
import { type Extension, ExtensionRegistry } from "../src/extensions.ts";
import { type AgentMessage, type AssistantMessage, emptyUsage, type StopReason } from "../src/messages.ts";
import type { PlatformResponse } from "../src/platform.ts";
import type { SessionEntry } from "../src/session.ts";
import type { ChatStreamEvent, ChatTransport, TransportRequest } from "../src/transport.ts";
import { runSubagent } from "./child.ts";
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

/** Transport answering each call with the next text; records every request. */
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

/** A compactor that records what the kernel hands it and keeps the last two messages. */
function fakeCompactor(overrides: Partial<Compactor<{ keep: string; path: readonly SessionEntry[] }>> = {}) {
	const seen = {
		prepared: [] as unknown[],
		compacted: [] as unknown[],
		usages: [] as unknown[],
	};
	const compactor: Compactor<{ keep: string; path: readonly SessionEntry[] }> = {
		shouldCompact(usage) {
			seen.usages.push(usage);
			return false;
		},
		reserveTokens: (window) => Math.floor(window / 10),
		prepare(path) {
			const keep = path.at(-2);
			if (!keep) return undefined;
			const preparation = { keep: keep.id, path };
			seen.prepared.push(preparation);
			return preparation;
		},
		async compact(preparation, request): Promise<CompactionResult> {
			seen.compacted.push(preparation);
			const { text } = await request.complete({ systemPrompt: "S", prompt: "P", maxTokens: 10, label: "Fake" });
			return { summary: `FAKE:${text}`, firstKeptEntryId: preparation.keep, tokensBefore: 1 };
		},
		...overrides,
	};
	return { compactor, seen };
}

describe("P67: without a compactor the agent never compacts", () => {
	it("no threshold compaction with a window, no reserve in the context usage", async () => {
		const requests: TransportRequest[] = [];
		const agent = new Agent(
			withCompat({
				config: { ...config, contextWindow: 100 },
				transport: scripted(["one", "two"], requests),
				platform: fakePlatform([]),
				initialMessages: history,
			}),
		);
		const events = await drain(agent.prompt("q3 ".repeat(200)));
		await drain(agent.prompt("q4"));
		assert.ok(!events.some((event) => event.type === "compaction" || event.type === "compaction_failed"));
		assert.equal(requests.length, 2, "no summary request");
		assert.equal(agent.getContextUsage().contextWindow, 100);
		assert.equal(agent.getContextUsage().reserveTokens, undefined);
	});

	it("an overflow ends the run with the error, no compaction events, the attempt stays in context", async () => {
		const seen: string[] = [];
		const spy: Extension = (api) => {
			api.on("session_before_compact", () => {
				seen.push("session_before_compact");
			});
			api.on("session_compact_failed", () => {
				seen.push("session_compact_failed");
			});
		};
		const agent = new Agent(
			withCompat({
				config,
				platform: fakePlatform([overflowResponse()]),
				extensions: await ExtensionRegistry.load([spy]),
			}),
		);
		const events = await drain(agent.prompt("hi"));
		assert.ok(!events.some((event) => event.type === "compaction" || event.type === "compaction_failed"));
		assert.ok(events.some((event) => event.type === "agent_end"));
		assert.deepEqual(seen, []);
		const last = agent.messages.at(-1);
		assert.ok(last?.role === "assistant" && last.stopReason === "error", "the failed attempt is still in context");
		assert.match(last.errorMessage ?? "", /prompt is too long/);
	});

	it("compact() rejects unsupported without holding the agent; ctx.compact is absent", async () => {
		const agent = new Agent(withCompat({ config, transport: scripted(["after"]), platform: fakePlatform([]) }));
		await assert.rejects(
			agent.compact(),
			(error: unknown) => error instanceof TauError && error.code === "unsupported",
		);
		assert.equal(agent.extensionContext().compact, undefined);
		assert.equal(agent.extensionContext().isIdle?.(), true);
		await drain(agent.prompt("still usable"));
		assert.equal(agent.messages.at(-1)?.role, "assistant");
	});

	it("navigateTo moves the leaf without a branch summary and without a request", async () => {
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

describe("P67: the compactor contract", () => {
	it("nothing prepared: no session_before_compact, compact() resolves undefined", async () => {
		const events: string[] = [];
		const spy: Extension = (api) => {
			api.on("session_before_compact", () => {
				events.push("session_before_compact");
			});
		};
		const { compactor } = fakeCompactor({ prepare: () => undefined });
		const agent = new Agent(
			withCompat({
				config,
				transport: scripted([]),
				platform: fakePlatform([]),
				initialMessages: history,
				compactor,
				extensions: await ExtensionRegistry.load([spy]),
			}),
		);
		assert.equal(await agent.compact(), undefined);
		assert.deepEqual(events, []);
	});

	it("session_before_compact sees the compactor's own preparation; the result is recorded and projected", async () => {
		const preparations: unknown[] = [];
		const spy: Extension = (api) => {
			api.on("session_before_compact", (event) => {
				preparations.push(event.preparation);
			});
		};
		const { compactor, seen } = fakeCompactor();
		const agent = new Agent(
			withCompat({
				config,
				transport: scripted(["SUMMARY"]),
				platform: fakePlatform([]),
				initialMessages: history,
				compactor,
				extensions: await ExtensionRegistry.load([spy]),
			}),
		);
		const result = await agent.compact("focus");
		assert.equal(result?.summary, "FAKE:SUMMARY");
		assert.equal(preparations.length, 1);
		assert.equal(preparations[0], seen.prepared[0], "the same object, as the compactor made it");
		assert.equal(seen.compacted[0], seen.prepared[0]);
		assert.deepEqual(
			agent.messages.map((message) => message.role),
			["compactionSummary", "user", "assistant"],
		);
	});

	it("a handler's result skips the compactor's summary", async () => {
		const { compactor, seen } = fakeCompactor();
		const takeover: Extension = (api) => {
			api.on("session_before_compact", (event) => ({
				result: {
					summary: "EXT",
					firstKeptEntryId: (event.preparation as { keep: string }).keep,
					tokensBefore: 3,
				},
			}));
		};
		const agent = new Agent(
			withCompat({
				config,
				transport: scripted([]),
				platform: fakePlatform([]),
				initialMessages: history,
				compactor,
				extensions: await ExtensionRegistry.load([takeover]),
			}),
		);
		assert.equal((await agent.compact())?.summary, "EXT");
		assert.equal(seen.compacted.length, 0);
	});

	it("a result whose firstKeptEntryId is off the branch fails the compaction and leaves the log alone", async () => {
		const failed: Array<string | undefined> = [];
		const spy: Extension = (api) => {
			api.on("session_compact_failed", (event) => {
				failed.push(event.errorMessage);
			});
		};
		const { compactor } = fakeCompactor({
			compact: async () => ({ summary: "BAD", firstKeptEntryId: "not-on-this-branch", tokensBefore: 1 }),
		});
		const agent = new Agent(
			withCompat({
				config,
				transport: scripted([]),
				platform: fakePlatform([]),
				initialMessages: history,
				compactor,
				extensions: await ExtensionRegistry.load([spy]),
			}),
		);
		await agent.flush();
		const entriesBefore = agent.extensionContext().sessionManager?.getEntries().length;
		await assert.rejects(
			agent.compact(),
			(error: unknown) => error instanceof TauError && error.code === "compaction_failed",
		);
		assert.deepEqual(failed, ["Compaction failed: firstKeptEntryId not-on-this-branch is not on the current branch"]);
		assert.equal(agent.extensionContext().sessionManager?.getEntries().length, entriesBefore);
		assert.ok(!agent.messages.some((message) => message.role === "compactionSummary"));
	});

	it("the reserve comes from the compactor; the threshold check sees the context usage", async () => {
		const { compactor, seen } = fakeCompactor();
		const agent = new Agent(
			withCompat({
				config: { ...config, contextWindow: 1000 },
				transport: scripted(["one"]),
				platform: fakePlatform([]),
				compactor,
			}),
		);
		assert.equal(agent.getContextUsage().reserveTokens, 100);
		await drain(agent.prompt("hi"));
		assert.equal(seen.usages.length, 1, "asked once, before the turn");
		assert.equal((seen.usages[0] as { contextWindow?: number }).contextWindow, 1000);
	});

	it("complete runs on the agent's summary path, or on the request's route without the thinking level", async () => {
		const agentRequests: TransportRequest[] = [];
		const routeRequests: TransportRequest[] = [];
		const route = scripted(["ROUTED"], routeRequests);
		const headers: Extension = (api) => {
			api.on("before_provider_headers", (event) => {
				event.headers["x-test"] = "1";
			});
		};
		const routedOnce: Compactor = {
			prepare: (path) => (path.length >= 2 ? path.at(-2)?.id : undefined),
			async compact(keep, request) {
				const own = await request.complete({ systemPrompt: "S", prompt: "own", maxTokens: 11, label: "Own" });
				const other = await request.complete({
					systemPrompt: "S",
					prompt: "other",
					maxTokens: 12,
					label: "Other",
					route: { transport: route, model: "cheap" },
				});
				return { summary: `${own.text}+${other.text}`, firstKeptEntryId: keep as string, tokensBefore: 1 };
			},
		};
		const transport = scripted(["OWN"], agentRequests);
		transport.supportsHeaders = true;
		route.supportsHeaders = true;
		const agent = new Agent(
			withCompat({
				config,
				transport,
				platform: fakePlatform([]),
				initialMessages: history,
				thinkingLevel: "high",
				compactor: routedOnce,
				extensions: await ExtensionRegistry.load([headers]),
			}),
		);
		assert.equal((await agent.compact())?.summary, "OWN+ROUTED");
		assert.equal(agentRequests[0]?.model, "fake");
		assert.equal(agentRequests[0]?.thinkingLevel, "high");
		assert.equal(agentRequests[0]?.cacheRetention, "none");
		assert.equal(agentRequests[0]?.maxTokens, 11);
		assert.deepEqual(agentRequests[0]?.headers, { "x-test": "1" });
		assert.equal(routeRequests[0]?.model, "cheap");
		assert.equal(routeRequests[0]?.thinkingLevel, undefined);
		assert.equal(routeRequests[0]?.cacheRetention, "none");
		assert.deepEqual(routeRequests[0]?.headers, { "x-test": "1" });
	});

	it("summary retries are reported with their source", async () => {
		let calls = 0;
		const flaky: ChatTransport = () => {
			calls++;
			return (async function* (): AsyncGenerator<ChatStreamEvent> {
				if (calls === 1) throw new TauError("network_error", "503 Service Unavailable");
				yield { type: "response_end", message: reply("SUMMARY") };
			})();
		};
		const { compactor } = fakeCompactor();
		const agent = new Agent(
			withCompat({
				config,
				transport: flaky,
				platform: { ...fakePlatform([]), sleep: async () => {} },
				initialMessages: history,
				compactor,
			}),
		);
		const events: AgentEvent[] = [];
		await agent.compact(undefined, "manual", undefined, (event) => events.push(event));
		assert.deepEqual(
			events.filter((event) => event.type === "summarization_retry_attempt_start"),
			[{ type: "summarization_retry_attempt_start", source: "compaction", reason: "manual" }],
		);
	});

	it("subagents inherit the compactor; its threshold check sees the child's narrower window", async () => {
		const { compactor, seen } = fakeCompactor();
		const options = withCompat({
			config: { ...config, contextWindow: 100_000 },
			transport: scripted(["child answer"]),
			platform: fakePlatform([]),
			compactor,
		});
		const agent = new Agent(options);
		await runSubagent(() => ({ agent, options }), "child work", { contextWindow: 5000 });
		assert.deepEqual(
			seen.usages.map((usage) => (usage as { contextWindow?: number }).contextWindow),
			[5000],
		);
	});
});

describe("P67: navigation asks the compactor for the branch summary", () => {
	it("summarizeBranch gets the abandoned entries and its result becomes the branch_summary entry", async () => {
		const asked: string[][] = [];
		const compactor: Compactor = {
			prepare: () => undefined,
			compact: async () => {
				throw new Error("unused");
			},
			async summarizeBranch(request) {
				asked.push(request.entries.map((entry) => entry.type));
				const { text, usage } = await request.complete({
					systemPrompt: "S",
					prompt: "branch",
					maxTokens: 9,
					label: "Branch",
				});
				return { summary: `BRANCH:${text}`, details: { custom: true }, usage };
			},
		};
		const agent = new Agent(
			withCompat({
				config,
				platform: fakePlatform([
					makeSseResponse(textTurn("one")),
					makeSseResponse(textTurn("two")),
					makeSseResponse(textTurn("SUM")),
				]),
				compactor,
			}),
		);
		await drain(agent.prompt("q1"));
		await drain(agent.prompt("q2"));
		const firstAnswer = agent.extensionContext().sessionManager?.getBranch()[1];
		assert.ok(firstAnswer);
		assert.deepEqual(await agent.navigateTo(firstAnswer.id), { cancelled: false });
		assert.deepEqual(asked, [["message", "message"]]);
		const entry = agent.extensionContext().sessionManager?.getEntries().at(-1);
		assert.equal(entry?.type, "branch_summary");
		if (entry?.type !== "branch_summary") return;
		assert.equal(entry.summary, "BRANCH:SUM");
		assert.deepEqual(entry.details, { custom: true });
		assert.notEqual(entry.fromHook, true);
	});
});
