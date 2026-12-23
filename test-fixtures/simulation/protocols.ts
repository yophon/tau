// P127: the server side of the four protocols, as far as the simulated model needs it: what a request
// must look like to be accepted, and a reply as the frames each protocol streams.
import type { Platform } from "@yophon/tau-kernel";
import {
	createAnthropicTransport,
	createGoogleTransport,
	createOpenAICompatTransport,
	createOpenAIResponsesTransport,
	type ProviderTransport,
} from "@yophon/tau-providers";

export type ProtocolName = "openai" | "anthropic" | "google" | "responses";
export const PROTOCOLS: readonly ProtocolName[] = ["openai", "anthropic", "google", "responses"];

export interface ModelCall {
	id: string;
	name: string;
	args: Record<string, unknown>;
}

/** What the model says, before a protocol dresses it. `text` and `thinking` come in pieces. */
export interface ModelReply {
	id: string;
	thinking: string[];
	text: string[];
	calls: ModelCall[];
}

export interface Protocol {
	transport(platform: Platform, options: { model: string; baseUrl?: string }): ProviderTransport;
	/** What the endpoint would refuse the request for. */
	problems(body: Record<string, unknown>): string[];
	/**
	 * The parts a prompt cache compares, in the order the endpoint does: tools, system prompt, then
	 * each message. Marks that are not content (cache_control) are left out.
	 */
	cacheKey(body: Record<string, unknown>): { tools: string[]; system: string; messages: string[] };
	/** The reply's frames. `complete`: how many of them carry the whole reply; the rest only close the stream. */
	frames(reply: ModelReply): { frames: string[]; complete: number };
	/** A frame that reports a failure in the middle of the stream. */
	errorFrame(message: string): string;
}

type Json = Record<string, unknown>;
const list = (value: unknown): Json[] => (Array.isArray(value) ? (value as Json[]) : []);
const data = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;
const event = (payload: Json): string => `event: ${String(payload.type)}\n${data(payload)}`;

/** Split a string between characters, never inside one (a model streams whole characters). */
function pieces(text: string, size: number): string[] {
	const characters = [...text];
	const out: string[] = [];
	for (let i = 0; i < characters.length; i += size) out.push(characters.slice(i, i + size).join(""));
	return out;
}

/** Calls and results must pair up: each call answered once, in the messages right after it. */
class Pairing {
	readonly problems: string[] = [];
	private open = new Set<string>();
	private seen = new Set<string>();

	call(id: string): void {
		if (id === "") this.problems.push("a tool call has no id");
		if (this.seen.has(id)) this.problems.push(`tool call id ${id} is used twice`);
		this.seen.add(id);
		this.open.add(id);
	}

	result(id: string): void {
		if (!this.open.delete(id)) this.problems.push(`a result for ${id}, which no open call has`);
	}

	/** Something other than a result comes next: every call must have been answered. */
	close(before: string): void {
		for (const id of this.open) this.problems.push(`tool call ${id} has no result before ${before}`);
		this.open.clear();
	}
}

const without = (value: unknown, key: string): unknown =>
	JSON.parse(JSON.stringify(value, (name, inner) => (name === key ? undefined : inner)) ?? "null");
const key = (value: unknown): string => JSON.stringify(value) ?? "";
/** A bare string and one text block are the same content to the endpoint. */
const anthropicContent = (content: unknown): unknown =>
	typeof content === "string" ? [{ type: "text", text: content }] : without(content, "cache_control");

const openai: Protocol = {
	transport: (platform, { model, baseUrl }) =>
		createOpenAICompatTransport({ baseUrl: baseUrl ?? "https://openai.sim/v1", apiKey: "sk-sim", model }, platform),
	problems(body) {
		const pairing = new Pairing();
		list(body.messages).forEach((message, index) => {
			const where = `message ${index} (${String(message.role)})`;
			if (message.role === "tool") {
				pairing.result(String(message.tool_call_id));
				if (typeof message.content !== "string" || message.content === "")
					pairing.problems.push(`${where} has no content`);
				return;
			}
			pairing.close(where);
			const calls = list(message.tool_calls);
			for (const call of calls) pairing.call(String(call.id));
			const empty = message.content === null || message.content === undefined || message.content === "";
			if (empty && calls.length === 0) pairing.problems.push(`${where} is empty`);
		});
		pairing.close("the end");
		return pairing.problems;
	},
	cacheKey(body) {
		const messages = list(body.messages);
		const system = messages[0]?.role === "system" ? messages[0] : undefined;
		return {
			tools: list(body.tools).map(key),
			system: key(system),
			messages: (system ? messages.slice(1) : messages).map(key),
		};
	},
	frames(reply) {
		const chunk = (delta: Json, finish: string | null = null): string =>
			data({ id: reply.id, choices: [{ delta, finish_reason: finish }] });
		const frames = [
			chunk({ role: "assistant", content: "" }),
			...reply.thinking.map((text) => chunk({ reasoning_content: text })),
			...reply.text.map((text) => chunk({ content: text })),
		];
		reply.calls.forEach((call, index) => {
			frames.push(chunk({ tool_calls: [{ index, id: call.id, function: { name: call.name, arguments: "" } }] }));
			for (const part of pieces(JSON.stringify(call.args), 9))
				frames.push(chunk({ tool_calls: [{ index, function: { arguments: part } }] }));
		});
		frames.push(chunk({}, reply.calls.length > 0 ? "tool_calls" : "stop"));
		const complete = frames.length;
		frames.push(data({ id: reply.id, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
		frames.push("data: [DONE]\n\n");
		return { frames, complete };
	},
	errorFrame: (message) => data({ error: { message } }),
};

const anthropic: Protocol = {
	transport: (platform, { model, baseUrl }) =>
		createAnthropicTransport({ baseUrl: baseUrl ?? "https://anthropic.sim", apiKey: "sk-sim", model }, platform),
	problems(body) {
		const pairing = new Pairing();
		const messages = list(body.messages);
		if (messages[0]?.role !== "user") pairing.problems.push("the first message is not the user's");
		messages.forEach((message, index) => {
			const where = `message ${index} (${String(message.role)})`;
			const blocks = list(anthropicContent(message.content));
			if (blocks.length === 0) pairing.problems.push(`${where} is empty`);
			for (const block of blocks) {
				if (block.type === "tool_result") pairing.result(String(block.tool_use_id));
			}
			pairing.close(where);
			for (const block of blocks) {
				if (block.type === "tool_use") pairing.call(String(block.id));
				if (block.type === "text" && String(block.text).trim() === "")
					pairing.problems.push(`${where} has an empty text block`);
				if (block.type === "thinking" && !block.signature)
					pairing.problems.push(`${where} has thinking without a signature`);
			}
		});
		pairing.close("the end");
		if (messages.at(-1)?.role === "assistant") pairing.problems.push("the last message is the assistant's");
		return pairing.problems;
	},
	cacheKey: (body) => ({
		tools: list(body.tools).map((tool) => key(without(tool, "cache_control"))),
		system: key(without(body.system ?? null, "cache_control")),
		messages: list(body.messages).map((message) =>
			key({ role: message.role, content: anthropicContent(message.content) }),
		),
	}),
	frames(reply) {
		const frames = [event({ type: "message_start", message: { id: reply.id, usage: { input_tokens: 10 } } })];
		let index = 0;
		const block = (start: Json, deltas: Json[]): void => {
			frames.push(event({ type: "content_block_start", index, content_block: start }));
			for (const delta of deltas) frames.push(event({ type: "content_block_delta", index, delta }));
			frames.push(event({ type: "content_block_stop", index }));
			index++;
		};
		if (reply.thinking.length > 0) {
			block({ type: "thinking", thinking: "" }, [
				...reply.thinking.map((thinking) => ({ type: "thinking_delta", thinking })),
				{ type: "signature_delta", signature: `sig-${reply.id}` },
			]);
		}
		frames.push("event: ping\ndata: {}\n\n");
		if (reply.text.length > 0)
			block(
				{ type: "text", text: "" },
				reply.text.map((text) => ({ type: "text_delta", text })),
			);
		for (const call of reply.calls) {
			block(
				{ type: "tool_use", id: call.id, name: call.name, input: {} },
				pieces(JSON.stringify(call.args), 9).map((part) => ({ type: "input_json_delta", partial_json: part })),
			);
		}
		frames.push(
			event({
				type: "message_delta",
				delta: { stop_reason: reply.calls.length > 0 ? "tool_use" : "end_turn" },
				usage: { output_tokens: 5 },
			}),
		);
		frames.push(event({ type: "message_stop" }));
		return { frames, complete: frames.length };
	},
	errorFrame: (message) => event({ type: "error", error: { type: "overloaded_error", message } }),
};

const google: Protocol = {
	transport: (platform, { model, baseUrl }) =>
		createGoogleTransport({ baseUrl: baseUrl ?? "https://google.sim/v1beta", apiKey: "sk-sim", model }, platform),
	problems(body) {
		const problems: string[] = [];
		// Calls and responses pair up by position and name: a turn's responses follow it at once.
		let open: string[] = [];
		list(body.contents).forEach((content, index) => {
			const where = `content ${index} (${String(content.role)})`;
			const parts = list(content.parts);
			if (parts.length === 0) problems.push(`${where} is empty`);
			const responses = parts.flatMap((part) => (part.functionResponse ? [part.functionResponse as Json] : []));
			if (responses.length > 0 || open.length > 0) {
				const names = responses.map((response) => String(response.name));
				if (key(names) !== key(open))
					problems.push(`${where}: calls ${open.join(",")} answered by ${names.join(",") || "nothing"}`);
			}
			open = parts.flatMap((part) => (part.functionCall ? [String((part.functionCall as Json).name)] : []));
		});
		if (open.length > 0) problems.push(`calls ${open.join(",")} have no response`);
		return problems;
	},
	cacheKey: (body) => ({
		tools: list(list(body.tools)[0]?.functionDeclarations).map(key),
		system: key(body.systemInstruction),
		messages: list(body.contents).map(key),
	}),
	frames(reply) {
		const chunk = (parts: Json[], finish?: string): string =>
			data({
				responseId: reply.id,
				candidates: [{ content: { parts }, ...(finish ? { finishReason: finish } : {}) }],
			});
		const frames = [
			...reply.thinking.map((text) => chunk([{ text, thought: true }])),
			...reply.text.map((text) => chunk([{ text }])),
			...reply.calls.map((call) => chunk([{ functionCall: { id: call.id, name: call.name, args: call.args } }])),
			chunk([], "STOP"),
		];
		return { frames, complete: frames.length };
	},
	errorFrame: (message) => data({ error: { code: 503, status: "UNAVAILABLE", message } }),
};

const responses: Protocol = {
	transport: (platform, { model, baseUrl }) =>
		createOpenAIResponsesTransport(
			{ baseUrl: baseUrl ?? "https://responses.sim/v1", apiKey: "sk-sim", model },
			platform,
		),
	problems(body) {
		const pairing = new Pairing();
		list(body.input).forEach((item, index) => {
			const where = `item ${index} (${String(item.type ?? item.role)})`;
			if (item.type === "function_call") pairing.call(String(item.call_id));
			else if (item.type === "function_call_output") pairing.result(String(item.call_id));
			else {
				if (item.type !== "reasoning") pairing.close(where);
				const content = item.content;
				if (item.role !== undefined && (content === "" || (Array.isArray(content) && content.length === 0)))
					pairing.problems.push(`${where} is empty`);
			}
		});
		pairing.close("the end");
		return pairing.problems;
	},
	cacheKey(body) {
		const input = list(body.input);
		const system = input[0]?.role === "developer" || input[0]?.role === "system" ? input[0] : undefined;
		return {
			tools: list(body.tools).map(key),
			system: key(system),
			messages: (system ? input.slice(1) : input).map(key),
		};
	},
	frames(reply) {
		const frames = [event({ type: "response.created", response: { id: reply.id } })];
		let index = 0;
		const item = (start: Json, deltas: Json[], finished: Json): void => {
			frames.push(event({ type: "response.output_item.added", output_index: index, item: start }));
			for (const delta of deltas) frames.push(event({ output_index: index, ...delta }));
			frames.push(event({ type: "response.output_item.done", output_index: index, item: finished }));
			index++;
		};
		if (reply.thinking.length > 0) {
			const base = { type: "reasoning", id: `rs_${reply.id}` };
			item(
				{ ...base, summary: [] },
				reply.thinking.map((delta) => ({ type: "response.reasoning_summary_text.delta", delta })),
				{
					...base,
					summary: [{ type: "summary_text", text: reply.thinking.join("") }],
					encrypted_content: `enc-${reply.id}`,
				},
			);
		}
		if (reply.text.length > 0) {
			const base = { type: "message", id: `msg_${reply.id}`, role: "assistant" };
			item(
				{ ...base, content: [] },
				reply.text.map((delta) => ({ type: "response.output_text.delta", delta })),
				{ ...base, content: [{ type: "output_text", text: reply.text.join("") }] },
			);
		}
		for (const call of reply.calls) {
			const base = { type: "function_call", id: `fc_${call.id}`, call_id: call.id, name: call.name };
			const args = JSON.stringify(call.args);
			item(
				{ ...base, arguments: "" },
				pieces(args, 9).map((delta) => ({ type: "response.function_call_arguments.delta", delta })),
				{ ...base, arguments: args },
			);
		}
		frames.push(event({ type: "response.completed", response: { id: reply.id, status: "completed" } }));
		return { frames, complete: frames.length };
	},
	errorFrame: (message) => event({ type: "error", code: "server_error", message }),
};

export const protocols: Record<ProtocolName, Protocol> = { openai, anthropic, google, responses };
