// P127: a provider's prompt cache serves a request as far as it begins like an earlier one. Two
// requests in a row are compared the way each endpoint does — tools, system prompt, messages — and
// the second must begin with all of the first. Where it cannot, the test says what changes and why;
// a change nobody planned costs money without any other sign.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createAssembly } from "@yophon/tau-assembly";
import { createToolSearchExtension } from "@yophon/tau-ext-tool-search";
import {
	type Agent,
	createIncrementalUtf8Decoder,
	type Extension,
	InMemorySessionStore,
	type Platform,
	restoreSession,
	SessionRecorder,
	type Tool,
	type ToolResult,
	textResult,
} from "@yophon/tau-kernel";
import { createDefaultPolicy } from "@yophon/tau-permissions";
import {
	type ModelReply,
	PROTOCOLS,
	type ProtocolName,
	protocols,
} from "../../../test-fixtures/simulation/protocols.ts";
import { Random } from "../../../test-fixtures/simulation/random.ts";
import { askAside } from "../src/aside.ts";

type Answer = Partial<Omit<ModelReply, "id">> | { status: number };

const say = (text: string): Answer => ({ thinking: ["想一想"], text: [text] });
const call = (...names: string[]): Answer => ({
	thinking: ["先查"],
	text: ["我看看"],
	calls: names.map((name, index) => ({ id: `${name}_${index}`, name, args: { n: index } })),
});

/** A session whose requests are kept, answered in order. */
class Session {
	readonly bodies: Record<string, unknown>[] = [];
	readonly platform: Platform;
	readonly store: InMemorySessionStore;
	private replies = 0;
	private readonly answers: Answer[] = [];
	readonly protocol: ProtocolName;

	constructor(protocol: ProtocolName) {
		this.protocol = protocol;
		const random = new Random(7);
		this.platform = {
			createUtf8Decoder: createIncrementalUtf8Decoder,
			randomBytes: (length) => random.bytes(length),
			sleep: async () => {},
			fetch: async (_url, init) => {
				this.bodies.push(JSON.parse(init?.body ?? "{}"));
				const answer = this.answers.shift() ?? say("好");
				const failed = "status" in answer;
				const id = `r${++this.replies}`;
				const reply: ModelReply = { id, thinking: [], text: [], calls: [], ...(failed ? {} : answer) };
				// Ids are unique in a conversation, whatever the script calls them.
				reply.calls = reply.calls.map((made) => ({ ...made, id: `${made.id}_${id}` }));
				const { frames } = protocols[protocol].frames(reply);
				const bytes = new TextEncoder().encode(frames.join(""));
				let read = false;
				return {
					ok: !failed,
					status: failed ? answer.status : 200,
					text: async () => "overloaded",
					body: {
						getReader: () => ({
							read: async () => {
								if (read) return { done: true };
								read = true;
								return { done: false, value: bytes };
							},
							cancel: () => undefined,
						}),
					},
				};
			},
		};
		this.store = new InMemorySessionStore({ id: "s", cwd: "/", timestamp: "" }, this.platform.randomBytes);
	}

	async agent(options: { tools?: Tool[]; extensions?: Extension[]; contextWindow?: number } = {}) {
		const assembly = createAssembly({
			permissions: { policy: createDefaultPolicy({ mode: "autonomous" }) },
			compaction: { settings: { reserveTokens: 300, keepRecentTokens: 100 } },
		});
		await assembly.load(options.extensions ?? [], { strict: true });
		const agent = assembly.createAgent({
			model: { id: "m1", contextWindow: options.contextWindow ?? 200_000 },
			transport: protocols[this.protocol].transport(this.platform, { model: "m1" }),
			platform: this.platform,
			systemPrompt: "你是助手。",
			tools: options.tools ?? [tool("look"), tool("list")],
			initialMessages: (await restoreSession(this.store)).messages,
			session: await SessionRecorder.open(this.store),
		});
		return { agent, assembly };
	}

	async ask(agent: Agent, text: string, ...answers: Answer[]): Promise<void> {
		this.answers.push(...answers);
		for await (const _event of agent.prompt(text)) {
			// drained
		}
		await agent.flush();
		assert.equal(this.answers.length, 0, "every scripted answer was asked for");
	}

	/** Where request `index` stops beginning like `earlier`: "tools", "system", "message 3 of 5", or "" when it only adds. */
	divergence(index: number, earlier = index - 1): string {
		const { cacheKey } = protocols[this.protocol];
		const [before, after] = [cacheKey(this.bodies[earlier] ?? {}), cacheKey(this.bodies[index] ?? {})];
		if (JSON.stringify(before.tools) !== JSON.stringify(after.tools)) return "tools";
		if (before.system !== after.system) return "system";
		const at = before.messages.findIndex((message, i) => after.messages[i] !== message);
		return at < 0 ? "" : `message ${at} of ${before.messages.length}`;
	}

	/** Every request but the first, by where it diverges from the one before. */
	divergences(): string[] {
		return this.bodies.slice(1).map((_body, index) => this.divergence(index + 1));
	}
}

function tool(name: string, result: ToolResult = textResult(`${name} 的结果`), extra: Partial<Tool> = {}): Tool {
	return {
		name,
		description: `Simulated ${name}`,
		parameters: { type: "object", properties: { n: { type: "number" } } },
		...extra,
		execute: async () => result,
	};
}

for (const protocol of PROTOCOLS) {
	describe(`the prompt prefix stays the same: ${protocol}`, () => {
		it("over prompts, tool calls, failed tools and images", async () => {
			const session = new Session(protocol);
			const image: ToolResult = { content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }] };
			const broken: ToolResult = { ...textResult("坏了"), isError: true };
			const { agent } = await session.agent({ tools: [tool("look"), tool("photo", image), tool("broken", broken)] });
			await session.ask(agent, "第一问", say("答"));
			await session.ask(agent, "第二问", call("look"), call("look", "photo", "broken"), say("答"));
			await session.ask(agent, "第三问", say("答"));
			assert.deepEqual(session.divergences(), ["", "", "", ""]);
		});

		it("when a request fails and is made again", async () => {
			const session = new Session(protocol);
			const { agent } = await session.agent();
			await session.ask(agent, "第一问", call("look"), { status: 529 }, { status: 503 }, say("答"));
			await session.ask(agent, "第二问", say("答"));
			assert.deepEqual(session.divergences(), ["", "", "", ""]);
		});

		it("when the session is opened again", async () => {
			const session = new Session(protocol);
			const first = await session.agent();
			await session.ask(first.agent, "第一问", call("look", "list"), say("答"));
			const second = await session.agent();
			await session.ask(second.agent, "第二问", say("答"));
			assert.deepEqual(session.divergences(), ["", ""]);
		});

		it("for a side question", async () => {
			const session = new Session(protocol);
			const { agent } = await session.agent();
			await session.ask(agent, "第一问", call("look"), say("答"));
			await askAside(agent, "顺便问一句");
			assert.deepEqual(session.divergences(), ["", ""]);
		});

		it("when the thinking level changes", async () => {
			const session = new Session(protocol);
			const { agent } = await session.agent();
			await session.ask(agent, "第一问", say("答"));
			agent.setThinkingLevel("high");
			await session.ask(agent, "第二问", say("答"));
			assert.deepEqual(session.divergences(), [""]);
		});

		it("until a tool is loaded: the tools come first, so all after them is read again", async () => {
			const session = new Session(protocol);
			const { agent } = await session.agent({
				tools: [tool("look"), tool("weather", undefined, { exposure: "deferred", description: "查天气 weather" })],
				extensions: [createToolSearchExtension()],
			});
			const search = { calls: [{ id: "s", name: "tool_search", args: { query: "weather" } }] };
			await session.ask(agent, "天气怎么样", search, call("weather"), say("晴"));
			await session.ask(agent, "第二问", say("答"));
			assert.deepEqual(session.divergences(), ["tools", "", ""]);
			// The new tool goes last: the declarations before it still match.
			const tools = session.bodies.map((body) => protocols[protocol].cacheKey(body).tools);
			assert.deepEqual(tools[1]?.slice(0, tools[0]?.length), tools[0]);
		});

		it("until a compaction, which keeps the tools and the system prompt", async () => {
			const session = new Session(protocol);
			const { agent, assembly } = await session.agent();
			await session.ask(agent, `第一问${"长".repeat(400)}`, say("答"));
			await session.ask(agent, `第二问${"长".repeat(400)}`, say("答"));
			assert.ok(await assembly.compaction?.compact(agent), "it compacted");
			await session.ask(agent, "第三问", say("答"));
			await session.ask(agent, "第四问", say("答"));
			// Request 2 is the summary: another conversation, with no tools.
			assert.match(session.divergence(3, 1), /^message 0 /);
			assert.equal(session.divergence(4), "");
		});

		it("for each model on its own, when the model changes and changes back", async () => {
			const session = new Session(protocol);
			const { agent } = await session.agent();
			await session.ask(agent, "第一问", call("look"), say("答"));
			agent.setModel("m2");
			await session.ask(agent, "第二问", call("look"), say("答"));
			agent.setModel("m1");
			await session.ask(agent, "第三问", say("答"));
			// The other model gets the thinking as text; caches are per model, so that costs nothing more.
			assert.match(session.divergence(2), /^message 1 /);
			assert.equal(session.divergence(3), "");
			assert.equal(session.divergence(4, 1), "", "back on the first model, its own requests go on");
		});
	});
}
