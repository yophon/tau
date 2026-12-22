// createCompaction (P74, D74; the compactor contract of P67): the policy prepares and summarizes,
// createCompaction keeps the timing, the events, the checks and the write — from outside the kernel.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	type Agent,
	type AgentMessage,
	type AssistantMessage,
	type ChatStreamEvent,
	type ChatTransport,
	type CompactionResult,
	type Extension,
	emptyUsage,
	type SessionEntry,
	type StopReason,
	TauError,
	type TransportRequest,
} from "@yophon/tau-kernel";
import { createProviderEvents, type ProviderRequest, type ProviderTransport } from "@yophon/tau-providers";
// P78: /tree's navigation is @yophon/tau-sessions' (was Agent.navigateTo).
import { createTreeNavigation } from "@yophon/tau-sessions";
import { createChildAgent, parentAgentConfig } from "../../ext-subagents/src/spawn.ts";
import { runSubagent } from "../../kernel/test/child.ts";
import { fakePlatform, makeSseResponse, textTurn } from "../../kernel/test/helpers.ts";
import { type CompactionEvent, type Compactor, createCompaction } from "../src/index.ts";
import { compactingAgent, drain } from "./agents.ts";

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

/** A policy that records what it is handed and keeps the last two messages. */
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
	return { compactor: compactor as Compactor, seen };
}

describe("P74: the policy contract (P67's compactor contract, now createCompaction's)", () => {
	it("nothing prepared: no session_before_compact, compact() resolves undefined", async () => {
		const events: string[] = [];
		const spy: Extension = (api) => {
			api.on("session_before_compact", () => {
				events.push("session_before_compact");
			});
		};
		const { compactor } = fakeCompactor({ prepare: () => undefined });
		const { agent, compaction } = await compactingAgent({
			config,
			transport: scripted([]),
			platform: fakePlatform([]),
			initialMessages: history,
			compaction: { policy: compactor },
			after: [spy],
		});
		assert.equal(await compaction.compact(agent), undefined);
		assert.deepEqual(events, []);
	});

	it("session_before_compact sees the policy's own preparation; the result is recorded and projected", async () => {
		const preparations: unknown[] = [];
		const spy: Extension = (api) => {
			api.on("session_before_compact", (event) => {
				preparations.push(event.preparation);
			});
		};
		const { compactor, seen } = fakeCompactor();
		const { agent, compaction } = await compactingAgent({
			config,
			transport: scripted(["SUMMARY"]),
			platform: fakePlatform([]),
			initialMessages: history,
			compaction: { policy: compactor },
			after: [spy],
		});
		const result = await compaction.compact(agent, { customInstructions: "focus" });
		assert.equal(result?.summary, "FAKE:SUMMARY");
		assert.equal(preparations.length, 1);
		assert.equal(preparations[0], seen.prepared[0], "the same object, as the policy made it");
		assert.equal(seen.compacted[0], seen.prepared[0]);
		assert.deepEqual(
			agent.messages.map((message) => message.role),
			["compactionSummary", "user", "assistant"],
		);
	});

	it("a handler's result skips the policy's summary", async () => {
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
		const { agent, compaction } = await compactingAgent({
			config,
			transport: scripted([]),
			platform: fakePlatform([]),
			initialMessages: history,
			compaction: { policy: compactor },
			after: [takeover],
		});
		assert.equal((await compaction.compact(agent))?.summary, "EXT");
		assert.equal(seen.compacted.length, 0);
		const entry = agent.extensionContext().sessionManager?.getLeafEntry();
		assert.ok(entry?.type === "compaction" && entry.fromHook === true, "a handler's content is marked fromHook");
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
		const { agent, compaction } = await compactingAgent({
			config,
			transport: scripted([]),
			platform: fakePlatform([]),
			initialMessages: history,
			compaction: { policy: compactor },
			after: [spy],
		});
		await agent.flush();
		const entriesBefore = agent.extensionContext().sessionManager?.getEntries().length;
		await assert.rejects(
			compaction.compact(agent),
			(error: unknown) => error instanceof TauError && error.code === "compaction_failed",
		);
		assert.deepEqual(failed, ["Compaction failed: firstKeptEntryId not-on-this-branch is not on the current branch"]);
		assert.equal(agent.extensionContext().sessionManager?.getEntries().length, entriesBefore);
		assert.ok(!agent.messages.some((message) => message.role === "compactionSummary"));
	});

	it("the reserve comes from the policy; the threshold check sees the context usage", async () => {
		const { compactor, seen } = fakeCompactor();
		const { agent, compaction } = await compactingAgent({
			config: { ...config, contextWindow: 1000 },
			transport: scripted(["one"]),
			platform: fakePlatform([]),
			compaction: { policy: compactor },
		});
		assert.equal(compaction.usage(agent).reserveTokens, 100);
		await drain(agent.prompt("hi"));
		assert.equal(seen.usages.length, 1, "asked once, before the turn");
		assert.equal((seen.usages[0] as { contextWindow?: number }).contextWindow, 1000);
	});

	it("complete runs on the agent's request path, or on the request's route without the thinking level", async () => {
		const agentRequests: ProviderRequest[] = [];
		const routeRequests: ProviderRequest[] = [];
		// P77a: the header hook is the provider events' bridge, around the agent's transport and a route's.
		const events = createProviderEvents();
		let built: Agent | undefined;
		const context = () => (built as Agent).extensionContext();
		const route = scripted(["ROUTED"], routeRequests) as ProviderTransport;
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
					route: { transport: events.wrap(route, context), model: "cheap" },
				});
				return { summary: `${own.text}+${other.text}`, firstKeptEntryId: keep as string, tokensBefore: 1 };
			},
		};
		const transport = scripted(["OWN"], agentRequests) as ProviderTransport;
		transport.supportsHeaders = true;
		route.supportsHeaders = true;
		const { agent, compaction } = await compactingAgent({
			config,
			transport: events.wrap(transport, context),
			platform: fakePlatform([]),
			initialMessages: history,
			thinkingLevel: "high",
			compaction: { policy: routedOnce },
			after: [events.extension, headers],
		});
		built = agent;
		assert.equal((await compaction.compact(agent))?.summary, "OWN+ROUTED");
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
		const { agent, compaction } = await compactingAgent({
			config,
			transport: flaky,
			platform: { ...fakePlatform([]), sleep: async () => {} },
			initialMessages: history,
			compaction: { policy: compactor },
		});
		const events: CompactionEvent[] = [];
		await compaction.compact(agent, { onEvent: (event) => events.push(event) });
		assert.deepEqual(
			events.filter((event) => event.type === "summarization_retry_attempt_start"),
			[{ type: "summarization_retry_attempt_start", source: "compaction", reason: "manual" }],
		);
	});

	it("a manual compaction reports its outcome to its own onEvent, as the loop's compactions do", async () => {
		const loopEvents: CompactionEvent[] = [];
		let prepared = true;
		let failing = false;
		let cancelling = false;
		const { compactor } = fakeCompactor();
		const policy: Compactor = {
			...compactor,
			prepare: (path, options) => (prepared ? compactor.prepare(path, options) : undefined),
			compact: (preparation, request) => {
				if (failing) throw new Error("summary broke");
				return compactor.compact(preparation, request);
			},
		};
		const { agent, compaction } = await compactingAgent({
			config,
			transport: scripted(["SUMMARY"]),
			platform: fakePlatform([]),
			initialMessages: history,
			compaction: { policy, onEvent: (event) => loopEvents.push(event) },
			after: [
				(api) => {
					api.on("session_before_compact", () => (cancelling ? { cancel: true } : undefined));
				},
			],
		});
		const compact = async () => {
			const events: CompactionEvent[] = [];
			const result = await compaction
				.compact(agent, { onEvent: (event) => events.push(event) })
				.catch((error: unknown) => error);
			return { events, result };
		};
		const done = await compact();
		assert.deepEqual(done.events, [{ type: "compaction", result: done.result, reason: "manual" }]);

		failing = true;
		const failed = await compact();
		assert.ok(failed.result instanceof TauError && failed.result.code === "compaction_failed");
		assert.deepEqual(failed.events, [
			{
				type: "compaction_failed",
				reason: "manual",
				errorMessage: "Compaction failed: summary broke",
				aborted: false,
			},
		]);

		cancelling = true;
		const cancelled = await compact();
		assert.ok(cancelled.result instanceof TauError && cancelled.result.code === "cancelled");
		assert.deepEqual(cancelled.events, [{ type: "compaction_failed", reason: "manual", aborted: true }]);

		prepared = false;
		assert.deepEqual(await compact(), { events: [], result: undefined }, "nothing to compact is no event");
		assert.deepEqual(loopEvents, [], "createCompaction's onEvent reports the loop's compactions only");
	});

	it("a child given the compaction extension checks the threshold against its narrower window", async () => {
		const { compactor, seen } = fakeCompactor();
		const { agent } = await compactingAgent({
			config: { ...config, contextWindow: 100_000 },
			transport: scripted(["child answer"]),
			platform: fakePlatform([]),
			compaction: { policy: compactor },
		});
		// What the CLI does (ParentAgentConfig.childExtensions): each child runs a compaction of its own.
		const child = await createChildAgent(
			parentAgentConfig(
				agent,
				{ model: agent.modelInfo, transport: agent.transport, platform: fakePlatform([]) },
				{ childExtensions: () => [createCompaction({ policy: compactor }).extension] },
			),
			{ contextWindow: 5000 },
		);
		await drain(child.prompt("child work"));
		assert.deepEqual(
			seen.usages.map((usage) => (usage as { contextWindow?: number }).contextWindow),
			[5000],
		);
	});

	it("children without the compaction extension never compact (it is the host's to give)", async () => {
		const { compactor, seen } = fakeCompactor();
		const { agent } = await compactingAgent({
			config: { ...config, contextWindow: 100_000 },
			transport: scripted(["child answer"]),
			platform: fakePlatform([]),
			compaction: { policy: compactor },
		});
		await runSubagent(
			() => ({ agent, options: { model: agent.modelInfo, transport: agent.transport, platform: fakePlatform([]) } }),
			"child work",
		);
		assert.deepEqual(seen.usages, []);
	});
});

describe("P74: navigation's branch summary from the compaction's summarizer", () => {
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
		const { agent, compaction } = await compactingAgent({
			config,
			platform: fakePlatform([
				makeSseResponse(textTurn("one")),
				makeSseResponse(textTurn("two")),
				makeSseResponse(textTurn("SUM")),
			]),
			compaction: { policy: compactor },
		});
		await drain(agent.prompt("q1"));
		await drain(agent.prompt("q2"));
		const firstAnswer = agent.extensionContext().sessionManager?.getBranch()[1];
		assert.ok(firstAnswer);
		const summarizer = compaction.summarizer(agent);
		assert.ok(summarizer);
		assert.deepEqual(await createTreeNavigation().navigate(agent, firstAnswer.id, { summarizer }), {
			cancelled: false,
		});
		assert.deepEqual(asked, [["message", "message"]]);
		const entry = agent.extensionContext().sessionManager?.getEntries().at(-1);
		assert.equal(entry?.type, "branch_summary");
		if (entry?.type !== "branch_summary") return;
		assert.equal(entry.summary, "BRANCH:SUM");
		assert.deepEqual(entry.details, { custom: true });
		assert.notEqual(entry.fromHook, true);
	});

	it("a policy without summarizeBranch gives no summarizer", () => {
		const compaction = createCompaction({
			policy: {
				prepare: () => undefined,
				compact: async () => ({ summary: "", firstKeptEntryId: "", tokensBefore: 0 }),
			},
		});
		assert.equal(compaction.summarizer({} as Parameters<typeof compaction.summarizer>[0]), undefined);
	});
});

describe("P53c: a separate model for summaries (moved from the kernel's p53 tests in P74)", () => {
	it("compaction goes to the summary model's transport, with its model and output cap", async () => {
		const chat: TransportRequest[] = [];
		const summary: TransportRequest[] = [];
		const { agent, compaction } = await compactingAgent({
			config,
			transport: scripted(["reply"], chat),
			platform: fakePlatform([]),
			thinkingLevel: "high",
			compaction: {
				settings: { keepRecentTokens: 1 },
				summaryModel: {
					transport: scripted(["## Goal\nsummarized"], summary),
					model: "cheap-model",
					maxOutputTokens: 777,
				},
			},
		});
		await drain(agent.prompt("hello"));
		const result = await compaction.compact(agent);
		assert.ok(result?.summary.includes("summarized"));
		assert.equal(chat.length, 1, "the agent's own transport only carried the conversation");
		assert.equal(summary.length, 1);
		assert.equal(summary[0]?.model, "cheap-model");
		assert.equal(summary[0]?.maxTokens, 777);
		assert.equal(summary[0]?.thinkingLevel, undefined, "the agent model's thinking level does not carry over");
	});
});

describe("P74: a requested compaction runs inside turn_start", () => {
	it("request() compacts before the next request; handlers registered after it see the turn start after it", async () => {
		const seen: string[] = [];
		const spy: Extension = (api) => {
			api.on("session_compact", (event) => {
				seen.push(`compact:${event.reason}`);
			});
			api.on("turn_start", () => {
				seen.push("turn_start");
			});
		};
		const requests: TransportRequest[] = [];
		const { agent, compaction, events } = await compactingAgent({
			config,
			transport: scripted(["SUMMARY", "answer"], requests),
			platform: fakePlatform([]),
			initialMessages: history,
			compaction: { policy: fakeCompactor().compactor },
			after: [spy],
		});
		compaction.request("focus");
		const run = await drain(agent.prompt("next"), events);
		assert.deepEqual(seen, ["compact:manual", "turn_start"]);
		assert.equal(run[0]?.type, "compaction");
		assert.equal(requests.length, 2, "the summary, then the turn");
		assert.equal(agent.messages[0]?.role, "compactionSummary");
	});
});
