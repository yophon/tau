// P109: who owns a message, end to end. The history (agent.messages, the projection) is a read-only
// snapshot and a request belongs to its holder: with no registry, an empty one or context handlers
// editing nested values in place, over the in-memory log and over a store that keeps its entries
// mutable, nothing done to a request reaches the history, the log or the branch, and handlers keep
// their order and in-place edits.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Agent } from "../src/agent.ts";
import { ExtensionRegistry } from "../src/extensions.ts";
import { isDeepFrozen } from "../src/message-copy.ts";
import { type AgentMessage, type AssistantMessage, emptyUsage } from "../src/messages.ts";
import { InMemorySessionStore, type SessionEntry, SessionRecorder, type SessionStore } from "../src/session.ts";
import type { ChatStreamEvent, ChatTransport, TransportRequest } from "../src/transport.ts";
import { seededRandomBytes } from "./helpers.ts";

const model = { id: "m" };

/** Write through every object and array a value holds; returns how many writes landed. */
function scribble(value: unknown, seen = new Set<object>()): number {
	if (typeof value !== "object" || value === null || seen.has(value)) return 0;
	seen.add(value);
	let landed = 0;
	for (const [key, child] of Object.entries(value)) {
		landed += scribble(child, seen);
		if (typeof child === "string") landed += attempt(() => Reflect.set(value, key, `${child}!`) || fail());
	}
	if (Array.isArray(value)) landed += attempt(() => value.push("scribbled"));
	return landed;
}

function fail(): never {
	throw new TypeError("read-only");
}

function attempt(write: () => unknown): number {
	try {
		write();
		return 1;
	} catch (error) {
		assert.ok(error instanceof TypeError, String(error));
		return 0;
	}
}

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "s",
		provider: "s",
		model: model.id,
		usage: emptyUsage(),
		stopReason: "stop",
		timestamp: 1,
	};
}

/** A transport that keeps its requests and, when asked, writes over everything in them. */
function transport(options: { scribble?: boolean; final?: () => AssistantMessage } = {}) {
	const requests: TransportRequest[] = [];
	const send = async function* (request: TransportRequest): AsyncGenerator<ChatStreamEvent> {
		requests.push(request);
		if (options.scribble) scribble(request.messages);
		yield { type: "text_delta", delta: "ok" };
		yield { type: "response_end", message: options.final?.() ?? reply("ok") };
	};
	return { requests, send: Object.assign(send, { provider: "s", api: "s" }) as ChatTransport };
}

/** A store that hands out its entries as they are, unfrozen (P109: correct, only copied per request). */
class MutableStore implements SessionStore {
	readonly entries: SessionEntry[] = [];
	private leaf: string | null = null;
	private next = 0;
	async getMetadata() {
		return { id: "mutable", cwd: "/", timestamp: "2026-12-14T00:00:00.000Z" };
	}
	async getLeafId() {
		return this.leaf;
	}
	async setLeafId(leafId: string | null) {
		await this.appendEntry({ type: "leaf", id: await this.createEntryId(), parentId: null, timestamp: "", leafId });
	}
	async createEntryId() {
		return `e${this.next++}`;
	}
	async appendEntry(entry: SessionEntry) {
		this.entries.push(entry);
		this.leaf = entry.type === "leaf" ? entry.leafId : entry.id;
	}
	async getEntry(id: string) {
		return this.entries.find((entry) => entry.id === id);
	}
	async getPathToRoot(leafId: string | null) {
		const path: SessionEntry[] = [];
		for (let entry = leafId === null ? undefined : await this.getEntry(leafId); entry; ) {
			path.unshift(entry);
			entry = entry.parentId === null ? undefined : await this.getEntry(entry.parentId);
		}
		return path;
	}
	async getEntries() {
		return [...this.entries];
	}
}

type Handlers = "none" | "empty" | "handlers";
const STORES = {
	"in-memory log": () => new InMemorySessionStore({ id: "s", cwd: "/", timestamp: "" }, seededRandomBytes()),
	"mutable store": () => new MutableStore(),
};

async function registryFor(kind: Handlers, seen: string[] = []): Promise<ExtensionRegistry | undefined> {
	if (kind === "none") return undefined;
	if (kind === "empty") return new ExtensionRegistry();
	return ExtensionRegistry.load([
		(api) => {
			api.on("context", (event) => {
				seen.push("context:edit");
				const user = event.messages.find((message) => message.role === "user");
				if (user && Array.isArray(user.content) && user.content[0].type === "text") user.content[0].text += " +a";
			});
			api.on("context", (event) => {
				seen.push("context:replace");
				return {
					messages: [
						...event.messages,
						{ role: "custom", customType: "added", content: "b", display: false, timestamp: 3 },
					],
				};
			});
			api.on("context_with_system", (event) => {
				seen.push(`with_system:${event.messages.map((message) => message.role).join(",")}`);
				const custom = event.messages.find((message) => message.role === "custom" && message.customType === "note");
				if (custom?.role === "custom" && typeof custom.content === "string") custom.content += " +c";
			});
		},
	]);
}

/** An agent over `store` with a user message (nested content) and a custom message in its history. */
async function agentWith(store: SessionStore, kind: Handlers, send: ChatTransport, seen?: string[]) {
	const extensions = await registryFor(kind, seen);
	const agent = new Agent({
		model,
		transport: send,
		extensions,
		session: await SessionRecorder.open(store),
		systemPrompt: "BASE",
	});
	await agent.appendMessage({ role: "user", content: [{ type: "text", text: "original" }], timestamp: 1 });
	await agent.appendMessage({ role: "custom", customType: "note", content: "note", display: true, timestamp: 2 });
	return { agent, extensions };
}

/** What must not move: the projection, every entry of the log and the leaf. */
async function state(agent: Agent, store: SessionStore) {
	return JSON.stringify({ messages: agent.messages, entries: await store.getEntries(), leaf: await store.getLeafId() });
}

/** The entries that were there when `before` was taken, as they are now. */
async function earlier(store: SessionStore, before: string): Promise<string> {
	return JSON.stringify((await store.getEntries()).slice(0, JSON.parse(before).length));
}

describe("P109: a request is its holder's", () => {
	for (const [storeName, makeStore] of Object.entries(STORES)) {
		for (const kind of ["none", "empty", "handlers"] as const) {
			it(`nextRequest, ${kind} registry, ${storeName}: writes all the way down stay in the request`, async () => {
				const store = makeStore();
				const { agent, extensions } = await agentWith(store, kind, transport().send);
				const before = await state(agent, store);
				const { request } = await agent.nextRequest();
				const fresh = JSON.stringify((await agent.nextRequest()).request.messages);
				assert.equal(JSON.stringify(request.messages), fresh, "the same request twice");
				for (const message of request.messages) {
					const alias = agent.messages.includes(message);
					// Handlers edit copies; otherwise only what is frozen through is shared.
					assert.ok(!alias || (kind !== "handlers" && isDeepFrozen(message)), `${message.role} shared`);
				}
				assert.ok(scribble(request.messages) > 0);
				assert.equal(await state(agent, store), before);
				assert.equal(JSON.stringify((await agent.nextRequest()).request.messages), fresh, "a later request is clean");
				await extensions?.dispose();
			});
		}
	}

	for (const kind of ["empty", "handlers"] as const) {
		it(`a turn, ${kind} registry, mutable store: the transport writing over its request changes nothing logged`, async () => {
			const store = new MutableStore();
			const wire = transport({ scribble: true });
			const { agent, extensions } = await agentWith(store, kind, wire.send);
			const before = JSON.stringify(await store.getEntries());
			for await (const _ of agent.prompt("next")) {
				// drain
			}
			assert.equal(await earlier(store, before), before, "the earlier entries are as they were");
			assert.ok(agent.messages.every((message) => !JSON.stringify(message).includes("scribbled")));
			const prompt = agent.messages.at(-2);
			assert.equal(prompt?.role === "user" && prompt.content, "next");
			await extensions?.dispose();
		});
	}

	it("a turn, no registry, mutable store: the transport writing over its request changes nothing logged", async () => {
		const store = new MutableStore();
		const { agent } = await agentWith(store, "none", transport({ scribble: true }).send);
		const before = JSON.stringify(await store.getEntries());
		for await (const _ of agent.prompt("next")) {
			// drain
		}
		assert.equal(await earlier(store, before), before);
	});

	it("seed messages before the log has them are the caller's: requests copy them", async () => {
		const seed: AgentMessage = { role: "user", content: [{ type: "text", text: "seed" }], timestamp: 1 };
		const agent = new Agent({ model, transport: transport().send, initialMessages: [seed] });
		const pending = agent.nextRequest();
		scribble((await pending).request.messages);
		assert.deepEqual(seed.content, [{ type: "text", text: "seed" }]);
		await agent.flush();
		assert.ok(agent.messages.every((message) => isDeepFrozen(message)));
	});

	it("context handlers keep their order, see their predecessors' edits, and the log keeps none of them", async () => {
		const seen: string[] = [];
		const store = new MutableStore();
		const wire = transport();
		const { agent, extensions } = await agentWith(store, "handlers", wire.send, seen);
		for await (const _ of agent.prompt("next")) {
			// drain
		}
		assert.deepEqual(seen, ["context:edit", "context:replace", "with_system:system,user,custom,user,custom"]);
		const sent = wire.requests[0].messages;
		assert.deepEqual(
			sent.map((message) => (message.role === "custom" ? `${message.customType}:${message.content}` : message.role)),
			["system", "user", "note:note +c", "user", "added:b"],
		);
		assert.deepEqual(sent[1].role === "user" && sent[1].content, [{ type: "text", text: "original +a" }]);
		const logged = agent.messages.filter((message) => message.role !== "system").slice(0, 2);
		assert.deepEqual(
			logged.map((message) => ("content" in message ? message.content : message.role)),
			[[{ type: "text", text: "original" }], "note"],
		);
		await extensions?.dispose();
	});
});

describe("P109: the history is a read-only snapshot", () => {
	it("messages the projection makes are frozen through; requests without handlers share them", async () => {
		const store = new InMemorySessionStore({ id: "s", cwd: "/", timestamp: "" }, seededRandomBytes());
		const { agent } = await agentWith(store, "none", transport().send);
		for await (const _ of agent.prompt("second")) {
			// drain
		}
		const assistant = agent.messages.findLast((message) => message.role === "assistant");
		const assistantId = assistant && agent.entryIdOf(assistant);
		assert.ok(assistantId);
		await agent.appendContextEdit(assistantId, { content: "edited reply" });
		const firstUser = agent.messages.find((message) => message.role === "user");
		const keptId = firstUser && agent.entryIdOf(firstUser);
		assert.ok(keptId);
		await agent.appendCompaction({ summary: "summary", firstKeptEntryId: keptId, tokensBefore: 1 });
		const readOnly = async (roles: string[]) => {
			assert.deepEqual(
				agent.messages.map((message) => message.role),
				roles,
			);
			for (const message of agent.messages) {
				assert.ok(isDeepFrozen(message), message.role);
				assert.throws(() => Reflect.set(message, "timestamp", 0) || fail(), TypeError);
			}
			const { request } = await agent.nextRequest();
			assert.ok(request.messages.every((message, index) => message === agent.messages[index]));
		};
		await readOnly(["system", "compactionSummary", "user", "custom", "user", "assistant"]);
		const edited = agent.messages.at(-1);
		assert.deepEqual(edited?.role === "assistant" && edited.content, [{ type: "text", text: "edited reply" }]);
		await agent.moveLeaf(() => ({ leafId: keptId, branchSummary: { summary: "left" } }));
		await readOnly(["user", "branchSummary"]);
	});

	it("a frozen or reused final message from the transport is not written to", async () => {
		const final = Object.freeze(reply("frozen"));
		const agent = new Agent({ model, transport: transport({ final: () => final }).send });
		for (const prompt of ["one", "two"]) {
			for await (const _ of agent.prompt(prompt)) {
				// drain
			}
		}
		assert.equal("durationMs" in final, false);
		const replies = agent.messages.filter((message) => message.role === "assistant");
		assert.deepEqual(
			replies.map((message) => [message.content, typeof message.durationMs]),
			[
				[final.content, "number"],
				[final.content, "number"],
			],
		);
	});
});
