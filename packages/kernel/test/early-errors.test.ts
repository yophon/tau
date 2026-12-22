// P122: mistakes are said where they are made — when something is built, loaded or closed — with what
// to do about them; and what the lightweight loop offers a host that keeps its own history.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	Agent,
	type AgentMessage,
	type Extension,
	ExtensionRegistry,
	InMemorySessionStore,
	messageText,
	SessionRecorder,
	type SessionStore,
	type Tool,
	textResult,
} from "../src/index.ts";
import { inspectHistory, type LoopTools, runLoop, toolResultMessage } from "../src/loop.ts";
import { fixedTools } from "../src/loop-tools.ts";
import { scriptedTransport } from "../src/testing.ts";
import { fakePlatform } from "./helpers.ts";

const options = () => ({ model: { id: "m" }, transport: scriptedTransport(["ok", "ok", "ok"]) });
const noop: Extension = () => {};
async function drain(run: AsyncGenerator<unknown>): Promise<void> {
	for await (const _ of run);
}

describe("loading extensions", () => {
	it("an object that holds an extension is recognized", async () => {
		const retry = { extension: { name: "retry", factory: noop } };
		const registry = await ExtensionRegistry.load([retry as never, null as never, {} as never]);
		assert.deepEqual(
			registry.loadErrors.map(({ extension, error }) => [extension, (error as { code?: string }).code]),
			[1, 2, 3].map((n) => [`extension #${n}`, "invalid_extension"]),
		);
		assert.match(registry.loadErrors[0].error.message, /\.extension/);
		assert.match(registry.loadErrors[1].error.message, /setup function or \{ name, factory \}/);
	});

	it("a second extension of the same name does not load; the name still unloads the first", async () => {
		let second = 0;
		const entries = [
			{ name: "x", factory: noop },
			{ name: "x", factory: () => void second++ },
		];
		await assert.rejects(ExtensionRegistry.load(entries, { strict: true }), { code: "invalid_extension" });
		const registry = await ExtensionRegistry.load(entries);
		assert.equal(second, 0);
		assert.match(registry.loadErrors[0].error.message, /"x" is already loaded/);
		await registry.unload("x");
		assert.deepEqual((await registry.add([entries[1]])).errors, []);
		assert.equal(second, 1);
	});

	it("awaiting an optional child that failed resolves; the parent loads and the failure is recorded", async () => {
		let result: unknown = "not reached";
		const registry = await ExtensionRegistry.load([
			{
				name: "parent",
				factory: async (api) => {
					const child = { name: "child", factory: () => Promise.reject(new Error("no server")) };
					result = await api.plugin(child, { optional: true });
				},
			},
		]);
		assert.equal(result, undefined);
		assert.deepEqual(
			registry.loadErrors.map((failure) => `${failure.extension}: ${failure.error.message}`),
			["parent/child: no server"],
		);
	});
});

describe("closing and handing over a registry", () => {
	it("a deadline that is not a promise throws before anything is closed or unloaded", async () => {
		let released = 0;
		const registry = await ExtensionRegistry.load([
			{ name: "x", factory: (api) => void api.onDispose(() => void released++) },
		]);
		const wrong = { drainDeadline: 5000 as never };
		assert.throws(() => registry.close(wrong), { code: "invalid_options" });
		await assert.rejects(registry.unload("x", wrong), { code: "invalid_options" });
		registry.assertActive();
		await registry.unload("x");
		assert.equal(released, 1);
		assert.equal((await registry.close()).state, "closed");
	});

	it("an async handover callback is named as the mistake, and leaves no unhandled rejection", async () => {
		const unhandled: unknown[] = [];
		const note = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", note);
		try {
			const registry = await ExtensionRegistry.load([]);
			const agent = new Agent({ ...options(), extensions: registry });
			const late = async () => {
				await Promise.resolve();
				return new Agent({ ...options(), extensions: registry });
			};
			for (const build of [late, async () => new Agent({ ...options(), extensions: registry })]) {
				await assert.rejects(registry.handover(build as never), { code: "invalid_options", message: /synchronously/ });
			}
			await new Promise((resolve) => setTimeout(resolve, 5));
			assert.deepEqual(unhandled, []);
			await drain(agent.prompt("still the registry's agent"));
			await registry.handover(() => new Agent({ ...options(), extensions: registry }));
		} finally {
			process.off("unhandledRejection", note);
		}
	});
});

describe("sessions", () => {
	it("InMemorySessionStore says at once what it lacks", () => {
		const Loose = InMemorySessionStore as unknown as new (...args: unknown[]) => unknown;
		assert.throws(() => new Loose(), { code: "invalid_options" });
		assert.throws(() => new Loose({ id: "s", cwd: "/", timestamp: "" }), { code: "invalid_options" });
	});

	it("the name comes from the log, also over a store whose metadata does not keep it", async () => {
		const inner = new InMemorySessionStore(
			{ id: "s", cwd: "/", timestamp: "2026-01-01T00:00:00.000Z", name: "from metadata" },
			fakePlatform([]).randomBytes,
		);
		const store = new Proxy(inner, {
			get: (target, key) => {
				if (key === "getMetadata") return async () => ({ id: "s", cwd: "/", timestamp: "", name: "from metadata" });
				const value = Reflect.get(target, key);
				return typeof value === "function" ? value.bind(target) : value;
			},
		}) as SessionStore;
		const agent = new Agent({ ...options(), session: await SessionRecorder.open(store) });
		await agent.flush();
		assert.equal(agent.sessionManager().getSessionName(), "from metadata");
		await agent.setSessionName("first");
		await agent.setSessionName("second");
		assert.equal(agent.sessionManager().getSessionName(), "second");
		const reopened = new Agent({ ...options(), session: await SessionRecorder.open(store) });
		await reopened.flush();
		assert.equal(reopened.sessionManager().getSessionName(), "second");
	});

	it("system messages at the start of initialMessages are left out: one prompt is recorded, the agent's", async () => {
		const first = new Agent({ ...options(), systemPrompt: "Be brief." });
		await drain(first.prompt("hi"));
		const second = new Agent({ ...options(), systemPrompt: "Be brief.", initialMessages: [...first.messages] });
		await second.flush();
		assert.deepEqual(
			second.messages.map((message) => message.role),
			["user", "assistant"],
		);
		await drain(second.prompt("again"));
		assert.equal(second.messages.filter((message) => message.role === "system").length, 1);
	});
});

describe("the lightweight loop", () => {
	const lookup: Tool = {
		name: "lookup",
		description: "",
		parameters: { type: "object", properties: {} },
		execute: async () => textResult("found"),
	};
	const run = async (input: Partial<Parameters<typeof runLoop>[0]>) => {
		const stored: AgentMessage[] = [];
		const append = (message: AgentMessage) => void stored.push(message);
		await drain(runLoop({ model: "m", transport: scriptedTransport(["ok"]), append, ...input }));
		return stored;
	};

	it("tools that fixedTools() did not make are refused, null included", async () => {
		for (const tools of [null, [lookup], () => {}, {}] as unknown as LoopTools[]) {
			await assert.rejects(run({ input: "hi", tools }), { code: "invalid_options", message: /fixedTools\(\)/ });
		}
		await run({ input: "hi", tools: fixedTools([lookup]) });
	});

	it("an interrupted history: find the calls, answer them, resume; `ended` says whether there is anything to do", async () => {
		const transport = scriptedTransport([{ toolCalls: [{ name: "lookup", id: "c1" }] }, "answer"]);
		const all = await run({ input: "hi", transport, tools: fixedTools([lookup]) });
		assert.deepEqual([inspectHistory(all).ended, inspectHistory([]).ended], [true, false]);
		const cut = all.slice(0, 3);
		const { pending, ended } = inspectHistory(cut);
		assert.equal(ended, false);
		await assert.rejects(run({ history: cut }), { code: "invalid_options", message: /missing tool result/ });
		const history = [...cut, ...pending.map((call) => toolResultMessage(call, "Interrupted", { isError: true }))];
		const { timestamp, ...result } = history.at(-1) as AgentMessage & { timestamp: number };
		assert.equal(typeof timestamp, "number");
		assert.deepEqual(result, {
			role: "toolResult",
			toolCallId: "c1",
			toolName: "lookup",
			content: [{ type: "text", text: "Interrupted" }],
			isError: true,
		});
		assert.equal(messageText((await run({ history })).at(-1) as AgentMessage), "ok");
	});

	it("a failed reply has not ended the history: it can be resumed, and is not sent", async () => {
		const failed = await run({ input: "hi", transport: scriptedTransport([{ error: "HTTP 500" }]) });
		assert.equal(inspectHistory(failed).ended, false);
		const transport = scriptedTransport(["ok"]);
		await run({ history: failed, transport });
		assert.equal(transport.requests[0].messages.at(-1)?.role, "user");
		const done = [...failed, ...(await run({ history: failed }))];
		await assert.rejects(run({ history: done }), { code: "invalid_state", message: /^Nothing to resume/ });
	});

	it("leaving while the reply streams stores the half reply as aborted", async () => {
		const stored: AgentMessage[] = [];
		const transport = scriptedTransport(["abcdef"], { chunkSize: 2 });
		const append = (message: AgentMessage) => void stored.push(message);
		for await (const event of runLoop({ model: "m", input: "hi", transport, append }))
			if (event.type === "text_delta") break;
		const last = stored.at(-1);
		assert.ok(last?.role === "assistant" && last.stopReason === "aborted" && messageText(last) === "ab");
	});
});
