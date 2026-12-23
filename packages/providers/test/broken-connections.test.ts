// P127: what the fault simulation found in the four protocols — each connection that ends badly is
// reported as what it is, is let go, and takes nothing with it that had arrived.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
	AssistantMessage,
	Platform,
	PlatformRequestInit,
	PlatformResponse,
	TauAbortSignal,
} from "@yophon/tau-kernel";
import { PROTOCOLS, type ProtocolName, protocols } from "../../../test-fixtures/simulation/protocols.ts";
import { fakePlatform } from "../../kernel/test/helpers.ts";
import { isRetryableAssistantError } from "../src/shared/retry.ts";

const REPLY = { id: "r1", thinking: [], text: ["你好"], calls: [] };

/** The body of a reply, delivered as one piece; then the stream ends, or `after` decides. */
function reply(text: string, after?: () => Promise<{ done: boolean }>): PlatformResponse {
	const pieces = text === "" ? [] : [new TextEncoder().encode(text)];
	return {
		ok: true,
		status: 200,
		text: async () => text,
		body: {
			getReader: () => ({
				read: async () => {
					const value = pieces.shift();
					return value ? { done: false, value } : after ? await after() : { done: true };
				},
				cancel: () => undefined,
			}),
		},
	};
}

/** Send one request; the reply it ends with, or a reply carrying the error it threw. */
async function send(
	protocol: ProtocolName,
	respond: PlatformResponse | ((init?: PlatformRequestInit) => Promise<PlatformResponse>),
	options: { model?: string } = {},
): Promise<{ message?: AssistantMessage; error?: Error }> {
	const platform: Platform = { ...fakePlatform([respond]), sleep: async () => {} };
	const transport = protocols[protocol].transport(platform, { model: "configured" });
	try {
		for await (const event of transport({
			messages: [{ role: "user", content: "hi", timestamp: 1 }],
			...options,
		}))
			if (event.type === "response_end") return { message: event.message };
	} catch (error) {
		return { error: error as Error };
	}
	return {};
}

const failure = (error: Error | undefined) =>
	({
		role: "assistant",
		stopReason: "error",
		errorMessage: error?.message,
		content: [],
	}) as unknown as AssistantMessage;

for (const protocol of PROTOCOLS) {
	describe(`broken connections: ${protocol}`, () => {
		const { frames } = protocols[protocol].frames(REPLY);

		it("a stream cut in the middle of an event lacks its ending, and can be tried again", async () => {
			const whole = frames.join("");
			const middle = whole.indexOf('"', whole.indexOf("data: ") + 12);
			const { message, error } = await send(protocol, reply(whole.slice(0, middle)));
			assert.equal(message, undefined);
			assert.match(error?.message ?? "", /ended/i);
			assert.ok(isRetryableAssistantError(failure(error)), error?.message);
		});

		it("an empty body is no reply", async () => {
			const { message, error } = await send(protocol, reply(""));
			assert.equal(message, undefined);
			assert.ok(isRetryableAssistantError(failure(error)), error?.message);
		});

		it("a refusal whose text never ends still says its status", { timeout: 5000 }, async () => {
			const { error } = await send(protocol, {
				ok: false,
				status: 503,
				text: () => new Promise(() => {}),
				body: null,
			});
			assert.match(error?.message ?? "", /503/);
		});

		it("a request that got no headers in time is let go", async () => {
			let signal: TauAbortSignal | undefined;
			const { error } = await send(protocol, (init) => {
				signal = init?.signal;
				return new Promise(() => {});
			});
			assert.match(error?.message ?? "", /headers timed out/);
			assert.equal(signal?.aborted, true);
		});

		it("the reply names the model that was asked", async () => {
			const { message } = await send(protocol, reply(frames.join("")), { model: "other" });
			assert.equal(message?.model, "other");
		});
	});
}

it("openai: what breaks after finish_reason takes nothing of the reply with it", async () => {
	const { frames, complete } = protocols.openai.frames(REPLY);
	const said = frames.slice(0, complete).join("");
	const broken = await send(
		"openai",
		reply(said, async () => {
			throw new Error("other side closed");
		}),
	);
	assert.equal(broken.message?.stopReason, "stop", broken.error?.message);
	const quiet = await send(
		"openai",
		reply(said, () => new Promise(() => {})),
	);
	assert.deepEqual(quiet.message?.content, [{ type: "text", text: "你好" }], quiet.error?.message);
});
