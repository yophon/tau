// P70: the kernel speaks no protocol. AgentOptions carries the model information and a required
// transport; the provider/api labels come from AgentOptions.model, else the transport, else
// "unknown". P76: the per-run router (AgentOptions.fallback) left with the retries — its case is
// packages/ext-retry/test/fallback.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Agent, type AgentOptions } from "../src/agent.ts";
import { TauError } from "../src/errors.ts";
import { type AssistantMessage, emptyUsage } from "../src/messages.ts";
import type { ChatStreamEvent, ChatTransport, TransportRequest } from "../src/transport.ts";
import { fakePlatform } from "./helpers.ts";

/** A transport answering `text`, labelled when asked. */
function answering(text: string, labels?: { provider?: string; api?: string }): ChatTransport {
	const transport: ChatTransport = async function* (request: TransportRequest): AsyncGenerator<ChatStreamEvent> {
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text }],
			api: labels?.api ?? "x",
			provider: labels?.provider ?? "x",
			model: request.model ?? "",
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: Date.now(),
		};
		yield { type: "text_delta", delta: text };
		yield { type: "response_end", message };
	};
	if (labels?.provider !== undefined) transport.provider = labels.provider;
	if (labels?.api !== undefined) transport.api = labels.api;
	return transport;
}

/**
 * A transport that fails before answering, labelled when asked: the failed attempt is the agent's
 * own partial message turned into an error, so it carries the labels the agent chose.
 */
function failing(labels?: { provider?: string; api?: string }): ChatTransport {
	const transport: ChatTransport = async function* (): AsyncGenerator<ChatStreamEvent> {
		yield* [];
		throw new TauError("network_error", "down");
	};
	if (labels?.provider !== undefined) transport.provider = labels.provider;
	if (labels?.api !== undefined) transport.api = labels.api;
	return transport;
}

/** The labels and model of the agent's last assistant message after a run. */
async function lastLabels(agent: Agent, prompt: string): Promise<[string, string, string]> {
	for await (const _event of agent.prompt(prompt)) {
		// drain
	}
	const last = agent.messages.filter((message) => message.role === "assistant").at(-1) as AssistantMessage;
	return [last.provider, last.api, last.model];
}

describe("P70 the model channel", () => {
	it("requires a transport: a JS caller without one gets invalid_options", () => {
		assert.throws(
			() => new Agent({ model: { id: "m" }, platform: fakePlatform([]) } as unknown as AgentOptions),
			(error: unknown) => error instanceof TauError && error.code === "invalid_options",
		);
	});

	it("labels: AgentOptions.model, else the transport, else unknown", async () => {
		const own = new Agent({
			model: { id: "m", provider: "mine", api: "my-api" },
			transport: failing({ provider: "p", api: "t" }),
			platform: fakePlatform([]),
		});
		assert.deepEqual(await lastLabels(own, "hi"), ["mine", "my-api", "m"]);
		assert.equal(own.provider, "mine");

		const fromTransport = new Agent({
			model: { id: "m" },
			transport: failing({ provider: "p", api: "t" }),
			platform: fakePlatform([]),
		});
		assert.deepEqual(await lastLabels(fromTransport, "hi"), ["p", "t", "m"]);

		const unlabelled = new Agent({ model: { id: "m" }, transport: failing(), platform: fakePlatform([]) });
		assert.deepEqual(await lastLabels(unlabelled, "hi"), ["unknown", "unknown", "m"]);
		assert.equal(unlabelled.provider, "unknown");
	});

	it("a transport's own answer keeps the labels it put on its message", async () => {
		const agent = new Agent({
			model: { id: "m", provider: "mine" },
			transport: answering("ok", { provider: "p", api: "t" }),
			platform: fakePlatform([]),
		});
		assert.deepEqual(await lastLabels(agent, "hi"), ["p", "t", "m"]);
	});

	it("setModel with a transport takes its labels unless the options name them", async () => {
		const agent = new Agent({
			model: { id: "m", provider: "mine" },
			transport: failing({ provider: "p", api: "t" }),
			platform: fakePlatform([]),
		});
		agent.setModel("n", { transport: failing({ provider: "q", api: "u" }) });
		assert.deepEqual(await lastLabels(agent, "hi"), ["q", "u", "n"]);
		agent.setModel("o", { transport: failing({ provider: "r", api: "v" }), provider: "named" });
		assert.deepEqual(await lastLabels(agent, "again"), ["named", "v", "o"]);
		const changes = agent.extensionContext().sessionManager?.getBranch() ?? [];
		assert.deepEqual(
			changes.flatMap((entry) => (entry.type === "model_change" ? [[entry.provider, entry.modelId]] : [])),
			[
				["q", "n"],
				["named", "o"],
			],
		);
	});

	it("the kernel's public surface names no protocol", () => {
		const index = readFileSync(join(import.meta.dirname, "..", "src", "index.ts"), "utf8");
		const names = [...index.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}\s+from/g)].flatMap((match) =>
			(match[1] ?? "")
				.split(",")
				.map((part) => part.replace(/\btype\b/, "").trim())
				.filter(Boolean),
		);
		const protocolish = names.filter((name) =>
			/openai|anthropic|gemini|google|fallback|transformMessages|stall|resolveTranscript|SUMMARY_PREFIX/i.test(name),
		);
		assert.deepEqual(protocolish, []);
		// P76: the per-run router (RunRoute, RunRouter) and the retry tables left with the retries.
		for (const name of ["ChatTransport", "TransportRequest", "ChatStreamEvent", "ModelInfo", "PrepareRequestEvent"]) {
			assert.ok(names.includes(name), `${name} is exported`);
		}
		assert.deepEqual(
			names.filter((name) => /retry|RunRoute|RunRouter|ContextOverflow|repairJson|parseToolCallArguments/i.test(name)),
			[],
		);
	});
});
