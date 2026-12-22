// SessionWriter.trySendMessage and what an extension learns about its messages (P121): the delivery
// status, `recorded` settling once the log has the message (or never will), a failed write that no
// longer surfaces in the host's next prompt()/flush(), the writer's identity, the missing resumeTurn
// report, and messages the host takes out of the queue.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	Agent,
	type AgentMessage,
	type ExtensionContext,
	ExtensionRegistry,
	InMemorySessionStore,
	type SessionEntry,
	SessionRecorder,
} from "../src/index.ts";
import { scriptedTransport } from "../src/testing.ts";

/** A store whose appends fail while `failing` is set. */
class FlakyStore extends InMemorySessionStore {
	failing = false;
	override async appendEntry(entry: SessionEntry): Promise<void> {
		if (this.failing) throw new Error("disk full");
		await super.appendEntry(entry);
	}
}

const randomBytes = (n: number) => new Uint8Array(n).map(() => Math.floor(Math.random() * 256));

function flakySession(id = "s1") {
	const store = new FlakyStore({ id, cwd: "/", timestamp: new Date(0).toISOString() }, randomBytes);
	return { store, session: SessionRecorder.attach(store, null) };
}

async function setup(replies: Parameters<typeof scriptedTransport>[0] = [], session?: SessionRecorder) {
	const registry = await ExtensionRegistry.load([]);
	const errors: { event: string; error: Error }[] = [];
	registry.setErrorSink((failure) => errors.push(failure));
	const agent = new Agent({ model: { id: "m" }, transport: scriptedTransport(replies), extensions: registry, session });
	return { registry, agent, errors, ctx: agent.extensionContext() };
}

const customs = (messages: readonly AgentMessage[]) =>
	messages.flatMap((message) => (message.role === "custom" ? [message.content] : []));

async function drain(run: AsyncGenerator<unknown>): Promise<void> {
	for await (const _ of run);
}

describe("trySendMessage", () => {
	it("idle: queued, and recorded resolves once the message is in the log", async () => {
		const { agent, ctx, errors } = await setup();
		const delivery = ctx.writer!.trySendMessage({ customType: "build", content: "done" });
		assert.equal(delivery.status, "queued");
		assert.ok(delivery.status === "queued");
		await delivery.recorded;
		assert.deepEqual(customs(agent.messages), ["done"]);
		assert.deepEqual(errors, []);
	});

	it("a failed write rejects recorded and reaches the error sink, not the host's next prompt() or flush()", async () => {
		const { store, session } = flakySession();
		const { agent, ctx, errors } = await setup(["ok"], session);
		await agent.flush();
		store.failing = true;
		const delivery = ctx.writer!.trySendMessage({ customType: "build", content: "lost" });
		assert.ok(delivery.status === "queued");
		await assert.rejects(delivery.recorded, /disk full/);
		assert.deepEqual(
			errors.map((failure) => [failure.event, failure.error.message]),
			[["trySendMessage", "disk full"]],
		);
		store.failing = false;
		await agent.flush();
		await drain(agent.prompt("next"));
		assert.deepEqual(
			agent.messages.map((message) => message.role),
			["user", "assistant"],
		);
	});

	it("sendMessage keeps its behavior: the failed write is rethrown by the host's next flush()", async () => {
		const { store, session } = flakySession();
		const { agent, ctx } = await setup([], session);
		await agent.flush();
		store.failing = true;
		ctx.writer!.sendMessage({ customType: "build", content: "lost" });
		await assert.rejects(agent.flush(), /disk full/);
	});

	it("while a run is in flight: queued for the run, recorded once the loop committed it", async () => {
		let recorded: Promise<void> | undefined;
		const registry = await ExtensionRegistry.load([
			(api) => {
				api.registerTool({
					name: "report",
					description: "",
					parameters: { type: "object", properties: {} },
					async execute(_args, _signal, _onUpdate, ctx) {
						const delivery = ctx!.writer!.trySendMessage({ customType: "build", content: "mid-run" });
						if (delivery.status === "queued") recorded = delivery.recorded;
						return { content: [{ type: "text", text: "ok" }] };
					},
				});
			},
		]);
		const agent = new Agent({
			model: { id: "m" },
			transport: scriptedTransport([{ toolCalls: [{ name: "report" }] }, "seen"]),
			extensions: registry,
		});
		await drain(agent.prompt("go"));
		assert.ok(recorded);
		await recorded;
		assert.deepEqual(customs(agent.messages), ["mid-run"]);
	});

	it("switching while a handover drains the old agent, stale after it and after close()", async () => {
		const { registry, ctx } = await setup();
		const handover = registry.handover(
			() => new Agent({ model: { id: "m" }, transport: scriptedTransport([]), extensions: registry }),
		);
		assert.deepEqual(ctx.writer!.trySendMessage({ customType: "x", content: "during" }), { status: "switching" });
		const next = await handover;
		assert.deepEqual(ctx.writer!.trySendMessage({ customType: "x", content: "after" }), { status: "stale" });
		const writer = next.extensionContext().writer!;
		await registry.close();
		assert.deepEqual(writer.trySendMessage({ customType: "x", content: "closed" }), { status: "stale" });
	});

	it("a message the replaced agent still held is rejected at the handover", async () => {
		const { registry, ctx, errors } = await setup();
		const delivery = ctx.writer!.trySendMessage({ customType: "x", content: "held" }, { deliverAs: "nextTurn" });
		assert.ok(delivery.status === "queued");
		await registry.handover(
			() => new Agent({ model: { id: "m" }, transport: scriptedTransport([]), extensions: registry }),
		);
		await assert.rejects(delivery.recorded, { code: "stale_extension" });
		assert.equal(errors.length, 1);
	});
});

describe("messages the host takes out of the queue", () => {
	/** An agent whose run is aborted while an extension's message waits in the steering queue. */
	async function queuedAfterAbort(typed?: string) {
		let delivery: ReturnType<NonNullable<ExtensionContext["writer"]>["trySendMessage"]> | undefined;
		const registry = await ExtensionRegistry.load([
			(api) => {
				api.registerTool({
					name: "report",
					description: "",
					parameters: { type: "object", properties: {} },
					async execute(_args, _signal, _onUpdate, ctx) {
						delivery = ctx!.writer!.trySendMessage({ customType: "build", content: "queued" });
						if (typed) await agent.steer(typed);
						ctx!.abort!();
						return { content: [{ type: "text", text: "ok" }] };
					},
				});
			},
		]);
		const errors: string[] = [];
		registry.setErrorSink((failure) => errors.push(failure.error.message));
		const agent = new Agent({
			model: { id: "m" },
			transport: scriptedTransport([{ toolCalls: [{ name: "report" }] }, "next"]),
			extensions: registry,
		});
		await drain(agent.prompt("go"));
		assert.ok(delivery?.status === "queued");
		return { agent, delivery, errors };
	}

	it("clearQueue(take) takes only what `take` accepts; the rest stays queued in order", async () => {
		const { agent } = await queuedAfterAbort("typed");
		const taken = agent.clearQueue((message) => message.role === "user");
		assert.deepEqual(
			taken.steering.map((message) => message.role),
			["user"],
		);
		assert.equal(agent.hasQueuedMessages(), true);
		assert.deepEqual(
			agent.clearQueue().steering.map((message) => message.role),
			["custom"],
		);
	});

	it("written back with appendMessage(): recorded resolves, the message is in the log", async () => {
		const { agent, delivery } = await queuedAfterAbort();
		const { steering } = agent.clearQueue();
		for (const message of steering) await agent.appendMessage(message);
		await delivery.recorded;
		assert.deepEqual(customs(agent.messages), ["queued"]);
	});

	it("not written back before the next prompt(): recorded rejects and the sink hears of it", async () => {
		const { agent, delivery, errors } = await queuedAfterAbort();
		agent.clearQueue();
		await drain(agent.prompt("again"));
		await assert.rejects(delivery.recorded, { code: "cancelled" });
		assert.equal(errors.length, 1);
		assert.deepEqual(customs(agent.messages), []);
	});
});

describe("ctx.writer and triggerTurn", () => {
	it("one writer object per agent: every ctx it builds, handlers' and tools' included", async () => {
		const seen: unknown[] = [];
		const registry = await ExtensionRegistry.load([
			(api) => {
				api.on("before_agent_start", (_event, ctx) => {
					seen.push(ctx.writer);
				});
				api.registerTool({
					name: "probe",
					description: "",
					parameters: { type: "object", properties: {} },
					async execute(_args, _signal, _onUpdate, ctx) {
						seen.push(ctx?.writer);
						return { content: [{ type: "text", text: "ok" }] };
					},
				});
			},
		]);
		const agent = new Agent({
			model: { id: "m" },
			transport: scriptedTransport([{ toolCalls: [{ name: "probe" }] }, "done"]),
			extensions: registry,
		});
		const writer = agent.extensionContext().writer;
		assert.ok(writer);
		assert.equal(agent.extensionContext().writer, writer);
		await drain(agent.prompt("go"));
		assert.deepEqual(seen, [writer, writer]);
		const next = await registry.handover(
			() => new Agent({ model: { id: "m" }, transport: scriptedTransport([]), extensions: registry }),
		);
		assert.notEqual(next.extensionContext().writer, writer);
	});

	it("triggerTurn without a host resumeTurn: the message is written and no_host is reported", async () => {
		const { agent, ctx, errors } = await setup();
		ctx.writer!.sendMessage({ customType: "x", content: "one" }, { triggerTurn: true });
		const delivery = ctx.writer!.trySendMessage({ customType: "x", content: "two" }, { triggerTurn: true });
		assert.ok(delivery.status === "queued");
		await delivery.recorded;
		await agent.flush();
		assert.deepEqual(customs(agent.messages), ["one", "two"]);
		assert.deepEqual(
			errors.map((failure) => [failure.event, (failure.error as { code?: string }).code]),
			[
				["sendMessage", "no_host"],
				["trySendMessage", "no_host"],
			],
		);
		assert.match(errors[0].error.message, /resumeTurn/);
	});

	it("triggerTurn with a host resumeTurn reports nothing", async () => {
		const { registry, ctx, errors } = await setup();
		let resumed = 0;
		registry.attachHostActions({ resumeTurn: () => resumed++ });
		ctx.writer!.sendMessage({ customType: "x", content: "one" }, { triggerTurn: true });
		assert.equal(resumed, 1);
		assert.deepEqual(errors, []);
	});
});
