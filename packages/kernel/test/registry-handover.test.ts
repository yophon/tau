import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent, type ChatTransport, ExtensionRegistry } from "../src/index.ts";

const transport: ChatTransport = Object.assign(
	async function* () {
		yield { type: "text_delta" as const, delta: "unused" };
	},
	{ provider: "test", api: "test" },
);
const make = (extensions: ExtensionRegistry) => new Agent({ model: { id: "m" }, transport, extensions });

test("P107: flush queued writes, revoke old callbacks and use the new context", async () => {
	let late!: () => void;
	const registry = await ExtensionRegistry.load([
		(api) => {
			late = () => api.appendEntry("late", {});
			api.on("session_start", (_event, ctx) => {
				ctx.writer?.sendMessage({ customType: "start", content: "new" });
			});
		},
	]);
	const a = make(registry);
	const ctx = a.extensionContext();
	const task = ctx.tasks!.register("follow-up");
	ctx.writer!.sendMessage({ customType: "old", content: "before" });
	const b = await registry.handover(() => make(registry));
	assert.equal(a.messages.length, 1);
	assert.equal(task.finish(), true);
	assert.throws(() => ctx.writer!.sendMessage({ customType: "stale", content: "after" }), { code: "stale_extension" });
	assert.throws(late, { code: "stale_extension" });
	await assert.rejects(a.nextRequest(), { code: "stale_extension" });
	assert.throws(() => ctx.tasks!.register("late"), { code: "stale_extension" });
	await registry.notifySessionStart("resume", b.extensionContext());
	await b.flush();
	assert.deepEqual(
		b.messages.map((m) => (m.role === "custom" ? m.content : m.role)),
		["new"],
	);
	await registry.dispose();
});

test("P107: failed replacement restores old writer and invalidates the candidate", async () => {
	const registry = new ExtensionRegistry();
	const old = make(registry).extensionContext();
	let candidate: Agent | undefined;
	await assert.rejects(
		registry.handover(() => {
			candidate = make(registry);
			throw Error("failed candidate");
		}),
		/failed candidate/,
	);
	assert.throws(() => candidate?.extensionContext().writer?.appendEntry("late", {}), { code: "stale_extension" });
	old.writer!.appendEntry("active", {});
	await registry.handover(() => make(registry));
	await registry.dispose();
});

test("P107: no resource release on drain timeout, cleanup errors reported separately", async () => {
	let cancelled = 0;
	let released = false;
	const registry = await ExtensionRegistry.load([
		(api) => {
			api.onDispose(() => {
				released = true;
			});
		},
	]);
	const task = make(registry)
		.extensionContext()
		.tasks!.register("child", () => {
			cancelled++;
		});
	const result = await registry.close({ drainDeadline: Promise.resolve() });
	assert.equal(result.dispose, "skipped");
	assert.deepEqual(result.pending, ["child"]);
	assert.equal(cancelled, 1);
	assert.equal(released, false);
	assert.equal(task.finish(), false);
	const next = await ExtensionRegistry.load([
		(api) => {
			api.onDispose(() => {
				throw Error("release failed");
			});
		},
	]);
	const report = await next.close();
	assert.equal(report.state, "degraded");
	assert.match(report.errors[0].message, /release failed/);
});
