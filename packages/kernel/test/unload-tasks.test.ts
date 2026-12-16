// registry.unload(name) and the background tasks the extension registered (P121): its tools' and
// handlers' ctx.tasks record the task as the extension's; unloading asks them to cancel and waits
// for them, until a drain deadline, before its resources are released. Other extensions' tasks and
// tasks registered through a ctx no extension owns are left to close().
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	Agent,
	type ExtensionContext,
	ExtensionRegistry,
	type ExtensionTaskHandle,
	type InlineExtension,
} from "../src/index.ts";
import { scriptedTransport } from "../src/testing.ts";

interface Job {
	handle: ExtensionTaskHandle;
	cancelled: boolean;
}

/** An extension whose tool and session_start handler each register a task that stops when cancelled. */
function worker(name: string, jobs: Job[], log: string[]): InlineExtension {
	const start = (ctx: ExtensionContext | undefined, label: string) => {
		const job = { cancelled: false } as Job;
		job.handle = ctx!.tasks!.register(label, () => {
			job.cancelled = true;
			log.push(`${label} cancelled`);
		});
		jobs.push(job);
	};
	return {
		name,
		factory: (api) => {
			api.registerTool({
				name: `${name}_start`,
				description: "",
				parameters: { type: "object", properties: {} },
				async execute(_args, _signal, _onUpdate, ctx) {
					start(ctx, `${name} tool job`);
					return { content: [{ type: "text", text: "started" }] };
				},
			});
			api.on("session_start", (_event, ctx) => start(ctx, `${name} handler job`));
			api.onDispose(() => {
				log.push(`${name} disposed`);
			});
		},
	};
}

async function setup() {
	const jobs: Job[] = [];
	const log: string[] = [];
	const registry = await ExtensionRegistry.load([worker("a", jobs, log), worker("b", jobs, log)]);
	const errors: { event: string; error: Error }[] = [];
	registry.setErrorSink((failure) => errors.push(failure));
	const agent = new Agent({
		model: { id: "m" },
		transport: scriptedTransport([{ toolCalls: [{ name: "a_start" }, { name: "b_start" }] }, "ok"]),
		extensions: registry,
	});
	await registry.notifySessionStart("startup", agent.extensionContext());
	for await (const _ of agent.prompt("go"));
	return { registry, agent, jobs, log, errors };
}

describe("registry.unload() and tasks", () => {
	it("cancels the extension's tasks (its tools' and its handlers'), waits for them, then releases it", async () => {
		const { registry, jobs, log } = await setup();
		const unloaded = registry.unload("a");
		await new Promise((resolve) => setTimeout(resolve, 5));
		assert.deepEqual(log, ["a tool job cancelled", "a handler job cancelled"]);
		let done = false;
		void unloaded.then(() => {
			done = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 5));
		assert.equal(done, false, "unload waits until the cancelled tasks finished");
		assert.deepEqual(log.length, 2, "nothing released yet");
		for (const job of jobs) if (job.cancelled) assert.equal(job.handle.finish(), false);
		await unloaded;
		assert.deepEqual(log.slice(2), ["a disposed"]);
		assert.equal(jobs.filter((job) => !job.cancelled).length, 2, "b's tasks keep running");
		const report = await registry.close({ drainDeadline: Promise.resolve() });
		assert.deepEqual(report.pending, ["b handler job", "b tool job"]);
	});

	it("drain deadline: tasks still running are reported and the resources are left alone", async () => {
		const { registry, log, errors } = await setup();
		await registry.unload("a", { drainDeadline: Promise.resolve() });
		assert.equal(log.includes("a disposed"), false);
		assert.equal(errors.length, 1);
		assert.equal(errors[0].event, "extension_unload");
		assert.equal((errors[0].error as { code?: string }).code, "timeout");
		assert.match(errors[0].error.message, /a tool job/);
	});

	it("a ctx of the unloaded extension refuses new tasks; a ctx no extension owns is left to close()", async () => {
		let kept: ExtensionContext | undefined;
		const registry = await ExtensionRegistry.load([
			{
				name: "a",
				factory: (api) => {
					api.on("session_start", (_event, ctx) => {
						kept = ctx;
					});
				},
			},
		]);
		const agent = new Agent({ model: { id: "m" }, transport: scriptedTransport([]), extensions: registry });
		await registry.notifySessionStart("startup", agent.extensionContext());
		const hostTask = agent.extensionContext().tasks!.register("host job");
		await registry.unload("a");
		assert.throws(() => kept!.tasks!.register("late"), { code: "stale_extension" });
		const report = await registry.close({ drainDeadline: Promise.resolve() });
		assert.deepEqual(report.pending, ["host job"]);
		assert.equal(hostTask.finish(), false);
	});
});
