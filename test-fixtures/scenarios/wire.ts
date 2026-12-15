// P115: the scripted model behind the scenarios (scenarios.ts), on the harness side of the seam. Pure
// ECMAScript too, since it is bundled into the bare engines: OpenAI-compatible SSE frames of a reply,
// an in-memory fetch that serves them, a client for the HTTP server of http-wire.ts, and the host a
// harness hands to runScenarios() — its own Platform (an adapter's, or the in-memory one) under the
// OpenAI-compatible transport of @yophon/tau-providers.
import {
	createIncrementalUtf8Decoder,
	type Platform,
	type PlatformFetch,
	type PlatformResponse,
} from "@yophon/tau-kernel";
import { createOpenAICompatTransport } from "@yophon/tau-providers";
import type { ScenarioHost, ScenarioReply } from "./scenarios.ts";

/** UTF-8 bytes of a string (no TextEncoder on a bare engine). */
export function utf8Bytes(text: string): Uint8Array {
	const out: number[] = [];
	for (const char of text) {
		const cp = char.codePointAt(0) ?? 0;
		if (cp < 0x80) out.push(cp);
		else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
		else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
		else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
	}
	return new Uint8Array(out);
}

const frame = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;

/**
 * A reply as an OpenAI-compatible SSE body, one frame a stream event. A held reply stops before any
 * finish_reason or [DONE]: whoever serves it keeps the stream open after these frames.
 */
export function sseFrames(reply: ScenarioReply): string[] {
	const frames: string[] = [];
	const text = reply.text ?? [];
	text.forEach((content, index) => {
		const last = !reply.hold && !reply.call && index === text.length - 1;
		frames.push(frame({ choices: [{ delta: { content }, finish_reason: last ? "stop" : null }] }));
	});
	if (reply.call) {
		const { id, name, args } = reply.call;
		const call = { index: 0, id, function: { name, arguments: JSON.stringify(args) } };
		frames.push(frame({ choices: [{ delta: { tool_calls: [call] }, finish_reason: "tool_calls" }] }));
	}
	if (!reply.hold) frames.push("data: [DONE]\n\n");
	return frames;
}

/** Where a harness serves a script from: requests go to `${baseUrl}/chat/completions`. */
export interface ScenarioWire {
	serve(replies: readonly ScenarioReply[]): ServedScript | Promise<ServedScript>;
}

export interface ServedScript {
	baseUrl: string;
	requests(): number | Promise<number>;
}

/** The scripts of an in-memory wire, addressed by URL as a server's would be. */
export class MemoryScripts implements ScenarioWire {
	private readonly scripts: { replies: readonly ScenarioReply[]; served: number }[] = [];

	serve(replies: readonly ScenarioReply[]): ServedScript {
		const script = { replies, served: 0 };
		this.scripts.push(script);
		return { baseUrl: `https://scenario.invalid/${this.scripts.length - 1}/v1`, requests: () => script.served };
	}

	/** The reply to the next request to `url`. */
	take(url: string): ScenarioReply {
		const script = this.scripts[Number(/\/(\d+)\/v1\/chat\/completions$/.exec(url)?.[1])];
		const reply = script?.replies[script.served];
		if (!script || !reply) throw new Error(`No scripted reply for ${url}`);
		script.served++;
		return reply;
	}
}

/** A reply's body as it arrives: three bytes a chunk, so multi-byte characters are split between chunks. */
export function bodyChunks(reply: ScenarioReply): Uint8Array[] {
	const bytes = utf8Bytes(sseFrames(reply).join(""));
	const chunks: Uint8Array[] = [];
	for (let offset = 0; offset < bytes.length; offset += 3) chunks.push(bytes.slice(offset, offset + 3));
	return chunks;
}

/** fetch over in-memory scripts. A held body's read waits for the request's signal and then rejects, as a real fetch's does. */
export function memoryFetch(scripts: MemoryScripts): PlatformFetch {
	return async (url, init) => {
		const signal = init?.signal;
		if (signal?.aborted) throw new Error("The operation was aborted");
		const reply = scripts.take(url);
		const chunks = bodyChunks(reply);
		let index = 0;
		return {
			ok: true,
			status: 200,
			text: async () => "",
			body: {
				getReader: () => ({
					read: () => {
						if (index < chunks.length) return Promise.resolve({ done: false, value: chunks[index++] });
						if (!reply.hold) return Promise.resolve({ done: true });
						return new Promise((_resolve, reject) => {
							const fail = (): void => reject(new Error("The operation was aborted"));
							if (signal?.aborted) fail();
							else signal?.addEventListener("abort", fail, { once: true });
						});
					},
					cancel: () => undefined,
				}),
			},
		};
	};
}

/** Reproducible bytes for ids: a bare engine has no crypto. */
export function seededRandomBytes(seed = 42): Platform["randomBytes"] {
	let state = seed;
	return (length) => {
		const bytes = new Uint8Array(length);
		for (let i = 0; i < length; i++) {
			state = (state * 1103515245 + 12345) & 0x7fffffff;
			bytes[i] = state & 0xff;
		}
		return bytes;
	};
}

/**
 * The script served by http-wire.ts's routes at `origin`. `post` is the environment's plain HTTP
 * call for the two control requests (registering a script, reading its request count); the model
 * requests themselves go through the platform under test.
 */
export function httpWire(origin: string, post: (url: string, body: string) => Promise<string>): ScenarioWire {
	return {
		async serve(replies) {
			const id = await post(`${origin}/scenario/open`, JSON.stringify(replies));
			if (!/^\d+$/.test(id)) throw new Error(`The scenario server refused the script: ${id}`);
			return {
				baseUrl: `${origin}/scenario/${id}/v1`,
				requests: async () => Number(await post(`${origin}/scenario/${id}/requests`, "")),
			};
		},
	};
}

/**
 * `platform` with the hold of a held reply reported: `reached` runs when the body has delivered
 * every byte before the hold and the next read has been issued — the read a cancellation must
 * reject. Counted in bytes at the Platform seam, so it holds for any adapter and any chunking.
 */
function watchHolds(platform: Platform, replies: readonly ScenarioReply[], reached: () => void): Platform {
	let request = 0;
	const fetch: PlatformFetch = async (url, init) => {
		const reply = replies[request++];
		const response = await platform.fetch(url, init);
		const body = response.body;
		if (!reply?.hold || !body) return response;
		let left = utf8Bytes(sseFrames(reply).join("")).length;
		const held: PlatformResponse = {
			ok: response.ok,
			status: response.status,
			text: () => response.text(),
			body: {
				getReader: () => {
					const reader = body.getReader();
					return {
						read: () => {
							const pending = reader.read();
							if (left === 0) {
								left = -1;
								reached();
							}
							return pending.then((result) => {
								if (result.value) left -= result.value.length;
								return result;
							});
						},
						cancel: (reason) => reader.cancel(reason),
					};
				},
			},
		};
		return held;
	};
	return { ...platform, fetch };
}

/** The host of a scenario run: `platform` (an adapter's, or any Platform) reaching the model over `wire`. */
export function scenarioHost(platform: Platform, wire: ScenarioWire): ScenarioHost {
	return {
		platform,
		async open(replies) {
			const served = await wire.serve(replies);
			let listener: (() => void) | undefined;
			const watched = watchHolds(platform, replies, () => {
				const run = listener;
				listener = undefined;
				run?.();
			});
			return {
				transport: createOpenAICompatTransport(
					{ baseUrl: served.baseUrl, apiKey: "sk-scenario", model: "scenario-model" },
					watched,
				),
				requests: served.requests,
				onHold: (next) => {
					listener = next;
				},
			};
		},
	};
}

/** A host with nothing of a runtime under it: the in-memory wire, the kernel's own decoder, seeded ids. */
export function memoryHost(): ScenarioHost {
	const scripts = new MemoryScripts();
	const platform: Platform = {
		fetch: memoryFetch(scripts),
		createUtf8Decoder: createIncrementalUtf8Decoder,
		randomBytes: seededRandomBytes(),
	};
	return scenarioHost(platform, scripts);
}
