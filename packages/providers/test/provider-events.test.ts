// P77a (D77a): the provider events and prices around an agent's transport, outside the kernel.
// createProviderEvents() bridges before_provider_headers / before_provider_request /
// after_provider_response / provider_stream_event (the kernel's events until P76, names, fields and
// dispatch unchanged); withPricing fills each reply's cost. The four protocols run against a real
// HTTP server here, and what the server received is what is asserted. The P40d cases moved from
// packages/kernel/test/powershell-permission-rules.test.ts, the request-header case from packages/kernel/test/next-request-and-usage.test.ts.
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { after, describe, it } from "node:test";
import {
	Agent,
	type AgentEvent,
	type AssistantMessage,
	type ChatTransport,
	defaultPlatform,
	type Extension,
	type ExtensionContext,
	ExtensionRegistry,
	emptyUsage,
	TauError,
	type TransportRequest,
} from "@yophon/tau-kernel";
import { createChildAgent, parentAgentConfig } from "../../ext-subagents/src/spawn.ts";
import { fakePlatform, makeSseResponse, textTurn } from "../../kernel/test/helpers.ts";
import {
	annotateFailure,
	classifyFailure,
	createAnthropicTransport,
	createGoogleTransport,
	createOpenAICompatTransport,
	createOpenAIResponsesTransport,
	createProviderEvents,
	type ProviderRequest,
	type ProviderTransport,
	unwrapProviderEvents,
	withPricing,
} from "../src/index.ts";

// --- a real HTTP server ---

const data = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
const ev = (type: string, o: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`;
/** Each protocol's reply saying `text`, as stream chunks (the first one alone, then the rest). */
const replies: Record<string, (text: string) => string[]> = {
	openai: (text) => [
		data({ id: "c", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] }),
		data({
			id: "c",
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 1000, completion_tokens: 500 },
		}) + "data: [DONE]\n\n",
	],
	anthropic: (text) => [
		ev("message_start", {
			message: {
				id: "msg_1",
				type: "message",
				role: "assistant",
				model: "m",
				content: [],
				stop_reason: null,
				usage: { input_tokens: 1000, output_tokens: 1 },
			},
		}),
		ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
			ev("content_block_delta", { index: 0, delta: { type: "text_delta", text } }) +
			ev("content_block_stop", { index: 0 }) +
			ev("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 500 } }) +
			ev("message_stop", {}),
	],
	responses: (text) => [
		ev("response.created", { response: { id: "resp_1" } }),
		ev("response.output_item.added", { output_index: 0, item: { type: "message", id: "msg_a", content: [] } }) +
			ev("response.output_text.delta", { output_index: 0, delta: text }) +
			ev("response.output_item.done", {
				output_index: 0,
				item: { type: "message", id: "msg_a", content: [{ type: "output_text", text }] },
			}) +
			ev("response.completed", {
				response: { id: "resp_1", status: "completed", usage: { input_tokens: 1000, output_tokens: 500 }, output: [] },
			}),
	],
	google: (text) => [
		data({ candidates: [{ content: { role: "model", parts: [{ text }] } }] }),
		data({
			candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP" }],
			usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 500, totalTokenCount: 1500 },
			responseId: "r1",
		}),
	],
};

interface Received {
	headers: IncomingHttpHeaders;
	body: Record<string, unknown>;
}

const servers: Array<{ close(): void }> = [];
after(() => {
	for (const server of servers) server.close();
});

/** Answers every request with `chunks`, `gapMs` apart, and a response header x-mock. */
async function startServer(chunks: string[], gapMs = 0): Promise<{ url: string; received: Received[] }> {
	const received: Received[] = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", () => {
			received.push({ headers: req.headers, body: JSON.parse(body || "{}") });
			res.writeHead(200, { "content-type": "text/event-stream", "x-mock": "yes" });
			let index = 0;
			const next = () => {
				if (res.destroyed) return;
				if (index >= chunks.length) return void res.end();
				res.write(chunks[index++]);
				setTimeout(next, index === 1 ? gapMs : 0);
			};
			next();
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	servers.push({
		close: () => {
			server.closeAllConnections?.();
			server.close();
		},
	});
	const address = server.address();
	if (typeof address !== "object" || !address) throw new Error("no address");
	return { url: `http://127.0.0.1:${address.port}`, received };
}

const configured = { "X-Drop": "configured", "X-Keep": "kept" };
/** Each protocol's transport against `url`, with a configured header to delete and one to keep. */
const protocols: Record<string, (url: string) => ProviderTransport> = {
	openai: (url) =>
		createOpenAICompatTransport(
			{ baseUrl: `${url}/v1`, apiKey: "k", model: "m", headers: configured },
			defaultPlatform(),
		),
	anthropic: (url) =>
		createAnthropicTransport(
			{ baseUrl: url, apiKey: "k", model: "m", headers: configured } as never,
			defaultPlatform(),
		),
	responses: (url) =>
		createOpenAIResponsesTransport(
			{ baseUrl: `${url}/v1`, apiKey: "k", model: "m", headers: configured },
			defaultPlatform(),
		),
	google: (url) =>
		createGoogleTransport({ baseUrl: url, apiKey: "k", model: "m", headers: configured } as never, defaultPlatform()),
};

/** An agent on `base`, its provider events bridged, with `extensions` after the events' extension. */
async function bridged(base: ChatTransport, extensions: Extension[], sink?: (event: string, error: Error) => void) {
	const events = createProviderEvents();
	const registry = await ExtensionRegistry.load([events.extension, ...extensions]);
	if (sink) registry.setErrorSink(({ event, error }) => sink(event, error));
	let agent: Agent | undefined;
	agent = new Agent({
		model: { id: "m" },
		transport: events.wrap(base, () => (agent as Agent).extensionContext()),
		platform: defaultPlatform(),
		extensions: registry,
	});
	return { agent, events, registry };
}

async function drain(agent: Agent, prompt: string): Promise<AgentEvent[]> {
	const out: AgentEvent[] = [];
	for await (const event of agent.prompt(prompt)) out.push(event);
	return out;
}

const lastReply = (agent: Agent): AssistantMessage | undefined =>
	agent.messages.filter((message): message is AssistantMessage => message.role === "assistant").at(-1);

describe("P77a: provider events change what the server receives (four protocols)", () => {
	for (const name of Object.keys(protocols)) {
		it(`${name}: request body, headers, response and stream events`, async () => {
			const server = await startServer(replies[name]?.("HELLO") ?? []);
			const base = protocols[name]?.(server.url) as ProviderTransport;
			const log: string[] = [];
			const streamed: Array<{ provider: string; api: string; model: string; data: unknown }> = [];
			const { agent } = await bridged(base, [
				(api) => {
					api.on("message_start", (event) => {
						if (event.message.role === "assistant") log.push("message_start");
					});
					api.on("before_provider_headers", (event) => {
						log.push("headers#1");
						event.headers["x-p77"] = "one";
						event.headers["x-drop"] = null;
						event.headers["X-Keep"] = "replaced";
					});
					api.on("before_provider_headers", (event) => {
						log.push(`headers#2 ${event.headers["x-p77"]}`);
						event.headers["x-p77-second"] = "two";
					});
					api.on("before_provider_request", (event) => {
						log.push("request#1");
						return { ...(event.payload as object), p77a: 1 };
					});
					api.on("before_provider_request", (event) => {
						const payload = event.payload as Record<string, number>;
						log.push(`request#2 ${payload.p77a}`);
						payload.p77b = (payload.p77a ?? 0) + 1;
						return undefined;
					});
					api.on("after_provider_response", async (event) => {
						await new Promise((resolve) => setTimeout(resolve, 20));
						log.push(`response ${event.status} ${event.headers["x-mock"]}`);
					});
					api.on("provider_stream_event", (event) => {
						if (streamed.length === 0) log.push("stream");
						streamed.push({ provider: event.provider, api: event.api, model: event.model, data: event.data });
					});
				},
			]);
			await drain(agent, "hi");
			assert.equal(lastReply(agent)?.stopReason, "stop");
			assert.deepEqual(log, [
				"message_start",
				"headers#1",
				"headers#2 one",
				"request#1",
				"request#2 1",
				"response 200 yes",
				"stream",
			]);
			const [request] = server.received;
			assert.ok(request);
			assert.equal(request.body.p77a, 1, "the first handler's new body was sent");
			assert.equal(request.body.p77b, 2, "the second handler saw it and changed it in place");
			assert.equal(request.headers["x-p77"], "one");
			assert.equal(request.headers["x-p77-second"], "two");
			assert.equal(request.headers["x-drop"], undefined, "null deletes a configured header, case-insensitively");
			assert.equal(request.headers["x-keep"], "replaced", "the changes apply after the configured headers");
			assert.ok(streamed.length > 0);
			assert.deepEqual(
				{ provider: streamed[0]?.provider, api: streamed[0]?.api, model: streamed[0]?.model },
				{ provider: base.provider, api: base.api, model: "m" },
			);
			assert.ok(JSON.stringify(streamed.map((event) => event.data)).includes("HELLO"), "the raw stream events");
		});
	}

	it("without handlers the wrapped transport gets the request untouched", async () => {
		const seen: TransportRequest[] = [];
		const inner: ChatTransport = async function* (request) {
			seen.push(request);
			yield* replyOf("plain");
		};
		const { agent } = await bridged(inner, []);
		await drain(agent, "hi");
		const sent = seen[0] as ProviderRequest;
		assert.deepEqual(Object.keys(sent).sort(), ["messages", "model", "signal"]);
		const next = await agent.nextRequest();
		const request = { ...next.request };
		for await (const _event of next.transport(request)) {
			// drain
		}
		assert.equal(seen[1], request, "the same request object");
	});
});

describe("P77a: provider events keep their order and abort semantics", () => {
	it("an abort while a header handler runs sends nothing and ends the turn aborted", async () => {
		const server = await startServer(replies.openai?.("never") ?? []);
		const { agent } = await bridged(protocols.openai?.(server.url) as ChatTransport, [
			(api) => {
				api.on("before_provider_headers", async () => {
					agent.abort("stop");
					await new Promise((resolve) => setTimeout(resolve, 10));
				});
			},
		]);
		await drain(agent, "hi");
		assert.equal(lastReply(agent)?.stopReason, "aborted");
		assert.equal(server.received.length, 0, "no request went out");
	});

	it("an abort mid-stream ends the turn aborted and no later stream event is dispatched", async () => {
		const server = await startServer(replies.openai?.("HELLO") ?? [], 300);
		let count = 0;
		const { agent } = await bridged(protocols.openai?.(server.url) as ChatTransport, [
			(api) => {
				api.on("provider_stream_event", () => {
					count++;
					agent.abort("enough");
				});
			},
		]);
		await drain(agent, "hi");
		assert.equal(lastReply(agent)?.stopReason, "aborted");
		await new Promise((resolve) => setTimeout(resolve, 400));
		assert.equal(count, 1);
	});

	it("a failing provider_stream_event handler goes to the error sink; the stream is read to the end", async () => {
		const server = await startServer(replies.openai?.("HELLO") ?? []);
		const reported: string[] = [];
		const { agent } = await bridged(
			protocols.openai?.(server.url) as ChatTransport,
			[
				(api) => {
					api.on("provider_stream_event", () => {
						throw new Error("observer bug");
					});
				},
			],
			(event, error) => reported.push(`${event}: ${error.message}`),
		);
		await drain(agent, "hi");
		assert.equal(lastReply(agent)?.stopReason, "stop");
		assert.ok(reported.length > 0);
		assert.ok(reported.every((line) => line === "provider_stream_event: observer bug"));
	});

	it("handlers with a transport that cannot honor them fail the request, not prompt() (never retried)", async () => {
		const unlabelled: ChatTransport = async function* () {
			yield* replyOf("unused");
		};
		const failures: unknown[] = [];
		const watch: Extension = (api) => {
			api.on("turn_end", (event) => {
				failures.push(event.failure);
				return undefined;
			});
		};
		for (const [event, flag] of [
			["provider_stream_event", "supportsProviderEvents"],
			["before_provider_headers", "supportsHeaders"],
		] as const) {
			const { agent } = await bridged(unlabelled, [
				(api) => {
					api.on(event, () => undefined);
				},
				watch,
			]);
			await drain(agent, "hi");
			const reply = lastReply(agent);
			assert.equal(reply?.stopReason, "error");
			assert.match(reply?.errorMessage ?? "", new RegExp(flag));
			const verdict = classifyFailure(failures.at(-1), reply);
			assert.equal(verdict.retryable, false);
			assert.equal(verdict.overflow, false);
		}
	});

	it("a header handler that throws fails this request with its text", async () => {
		const server = await startServer(replies.openai?.("never") ?? []);
		const { agent } = await bridged(protocols.openai?.(server.url) as ChatTransport, [
			(api) => {
				api.on("before_provider_headers", () => {
					throw new Error("header bug");
				});
			},
		]);
		await drain(agent, "hi");
		assert.equal(lastReply(agent)?.errorMessage, "header bug");
		assert.equal(server.received.length, 0);
	});

	it("what the transport throws comes out as thrown, its failureInfo kept (P76)", async () => {
		const thrown = annotateFailure(new TauError("http_error", "HTTP 429: slow down"), {
			retryable: true,
			retryAfterMs: 5,
		});
		const failing: ProviderTransport = async function* () {
			yield* [];
			throw thrown;
		};
		failing.supportsProviderEvents = true;
		for (const handlers of [[], [(api) => void api.on("provider_stream_event", () => undefined)]] as Extension[][]) {
			let failure: unknown;
			const { agent } = await bridged(failing, [
				...handlers,
				(api) => {
					api.on("turn_end", (event) => {
						failure = event.failure;
						return undefined;
					});
				},
			]);
			await drain(agent, "hi");
			assert.equal(failure, thrown);
			assert.deepEqual((failure as TauError).failureInfo, { retryable: true, retryAfterMs: 5 });
		}
	});
});

describe("P77a: the bridge around the agent's other requests", () => {
	it("a request through agent.transport (as /btw sends nextRequest) carries the header changes", async () => {
		const seen: ProviderRequest[] = [];
		const inner: ProviderTransport = async function* (request) {
			seen.push(request);
			yield* replyOf("ok");
		};
		inner.supportsHeaders = true;
		const { agent } = await bridged(inner, [
			(api) => {
				api.on("before_provider_headers", (event) => {
					event.headers["x-probe"] = "1";
				});
			},
		]);
		await drain(agent, "hi");
		const next = await agent.nextRequest();
		for await (const _event of next.transport(next.request)) {
			// drain
		}
		assert.deepEqual(
			seen.map((request) => request.headers),
			[{ "x-probe": "1" }, { "x-probe": "1" }],
		);
	});

	it("unwrapProviderEvents gives the transport under the bridge (a child's requests skip the parent's handlers)", async () => {
		const inner: ChatTransport = async function* () {
			yield* replyOf("child");
		};
		inner.provider = "lab";
		const events = createProviderEvents();
		const wrapped = events.wrap(inner, () => ({}) as ExtensionContext);
		assert.equal(wrapped.provider, "lab");
		assert.equal(unwrapProviderEvents(wrapped), inner);
		assert.equal(unwrapProviderEvents(inner), inner);
	});

	it("a child built with childTransport: unwrapProviderEvents runs none of the parent's handlers and is still priced", async () => {
		const seen: string[] = [];
		const inner: ProviderTransport = async function* (request) {
			seen.push(JSON.stringify((request as ProviderRequest).headers ?? {}));
			yield* replyOf("x", request.model);
		};
		inner.supportsHeaders = true;
		const priced = withPricing(inner, { inputPerMTok: 2, outputPerMTok: 4 });
		const { agent: parent } = await bridged(priced, [
			(api) => {
				api.on("before_provider_headers", (event) => {
					event.headers["x-parent"] = "1";
				});
			},
		]);
		await drain(parent, "hi");
		const config = parentAgentConfig(
			parent,
			{ model: { id: "m" }, transport: parent.transport },
			{ childTransport: unwrapProviderEvents },
		);
		const child = await createChildAgent(config, {});
		await drain(child, "child task");
		assert.deepEqual(seen, ['{"x-parent":"1"}', "{}"]);
		assert.equal(lastReply(child)?.usage.cost.total, 4, "priced inside the bridge");
	});

	it("handlers in a registry whose agent's transport was never wrapped are reported at agent_start", async () => {
		const events = createProviderEvents();
		const registry = await ExtensionRegistry.load([
			events.extension,
			(api) => {
				api.on("provider_stream_event", () => undefined);
			},
		]);
		const reported: string[] = [];
		registry.setErrorSink(({ event, error }) => reported.push(`${event}: ${error.message}`));
		const agent = new Agent({ model: { id: "m" }, transport: replyTransport("x"), extensions: registry });
		await drain(agent, "hi");
		assert.equal(reported.length, 1);
		assert.match(reported[0] ?? "", /never wrapped/);
	});

	it("the P40d case on the fake platform: payload replaced and changed in place, response and stream reported", async () => {
		const requests: unknown[] = [];
		const responses: Array<{ status: number; headers: Record<string, string> }> = [];
		const streamed: Array<{ provider: string; api: string; model: string }> = [];
		const config = { baseUrl: "https://fake.test/v1", model: "fake-model" };
		const response = makeSseResponse(textTurn("hello"));
		const map = new Map([["x-request-id", "r1"]]);
		const withHeader = {
			...response,
			headers: {
				get: (name: string) => map.get(name.toLowerCase()) ?? null,
				forEach: (callback: (value: string, key: string) => void) => {
					for (const [key, value] of map) callback(value, key);
				},
			},
		};
		const { agent } = await bridged(
			createOpenAICompatTransport(config, fakePlatform([withHeader as never], requests)),
			[
				(api) => {
					api.on("before_provider_request", (event) => ({ ...(event.payload as object), custom_field: "set" }));
					api.on("before_provider_request", (event) => {
						(event.payload as Record<string, unknown>).second = (event.payload as Record<string, unknown>).custom_field;
						return undefined;
					});
					api.on("after_provider_response", (event) => {
						responses.push({ status: event.status, headers: event.headers });
					});
					api.on("provider_stream_event", (event) => {
						streamed.push({ provider: event.provider, api: event.api, model: event.model });
					});
				},
			],
		);
		agent.setModel("fake-model");
		await drain(agent, "hi");
		assert.equal((requests[0] as Record<string, unknown>).custom_field, "set");
		assert.equal((requests[0] as Record<string, unknown>).second, "set");
		assert.deepEqual(responses, [{ status: 200, headers: { "x-request-id": "r1" } }]);
		assert.deepEqual(streamed[0], { provider: "openai-compat", api: "openai-completions", model: "fake-model" });
	});
});

describe("P77a: withPricing", () => {
	it("prices each reply by the model that answered; a model without prices keeps the protocol's zero", async () => {
		const inner: ProviderTransport = async function* (request) {
			yield* replyOf("x", request.model);
		};
		inner.supportsHeaders = true;
		inner.provider = "lab";
		inner.api = "lab-api";
		const priced = withPricing(inner, (model) =>
			model === "paid" ? { inputPerMTok: 2, outputPerMTok: 4 } : undefined,
		);
		assert.equal(priced.provider, "lab");
		assert.equal(priced.api, "lab-api");
		assert.equal((priced as ProviderTransport).supportsHeaders, true);
		const costs: number[] = [];
		for (const model of ["paid", "free"]) {
			for await (const event of priced({ messages: [], model })) {
				if (event.type === "response_end") costs.push(event.message.usage.cost.total);
			}
		}
		assert.deepEqual(costs, [2 + 2, 0]);
	});

	it("inside the bridge, a child's unwrapped transport still prices (D19)", async () => {
		const inner: ChatTransport = async function* (request) {
			yield* replyOf("x", request.model);
		};
		const events = createProviderEvents();
		const priced = withPricing(inner, { inputPerMTok: 2, outputPerMTok: 4 });
		const child = unwrapProviderEvents(events.wrap(priced, () => ({}) as ExtensionContext));
		assert.equal(child, priced);
	});
});

/** A reply of `text` with 1M input and 0.5M output tokens and no cost. */
async function* replyOf(text: string, model = "m") {
	yield { type: "text_delta" as const, delta: text };
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "test-api",
		provider: "test",
		model,
		usage: { ...emptyUsage(), input: 1_000_000, output: 500_000, totalTokens: 1_500_000 },
		stopReason: "stop",
		timestamp: Date.now(),
	};
	yield { type: "response_end" as const, message };
}

function replyTransport(text: string): ChatTransport {
	return async function* () {
		yield* replyOf(text);
	};
}
