// P101: the workspace's scheduler and background notices across a /reload candidate. The timer and
// the task list belong to the workspace; what sends belongs to the binding in use, so a candidate
// that is discarded, switched to, restored from or disposed never sends for the binding in use, and
// no due task or ended command is lost in between.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";
import type { NodeBackgroundShell } from "@yophon/tau-host-node";
import { type BackgroundTaskInfo, type ExtensionContext, ExtensionRegistry, TauError } from "@yophon/tau-kernel";
import { createBackgroundExtension } from "../src/background.ts";
import { createSchedulerExtension, type SchedulerHandle } from "../src/loop.ts";
import type { CliExtension } from "../src/ui-host.ts";
import { createUiHost } from "../src/ui-host.ts";

const dirs: string[] = [];
after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "tau-p101-"));
	dirs.push(dir);
	return dir;
}

const wait = () => new Promise((resolve) => setTimeout(resolve, 25));

/** One load of the workspace's extensions: its own host actions, what it sent, its session. */
async function load(extension: CliExtension | SchedulerHandle["extension"], log: Array<{ data: unknown }> = []) {
	const registry = await ExtensionRegistry.load([extension], { host: createUiHost().points });
	const sent: string[] = [];
	let fail: Error | undefined;
	registry.attachHostActions({
		getActiveTools: () => [],
		setActiveTools: () => {},
		sendUserMessage: (content) => {
			if (fail) throw fail;
			sent.push(typeof content === "string" ? content : "");
		},
		sendMessage: (message) => {
			if (fail) throw fail;
			sent.push(String(message.content));
		},
		appendEntry: (_customType, data) => {
			log.push({ data });
		},
	});
	const ctx = {
		ui: { notify: () => {} },
		isIdle: () => true,
		hasPendingMessages: () => false,
		sessionManager: {
			getSessionId: () => "s1",
			getBranch: () =>
				log.map((entry, index) => ({ id: `e${index}`, type: "custom", customType: "tau.cron", data: entry.data })),
		},
	} as unknown as ExtensionContext;
	return {
		registry,
		sent,
		ctx,
		failWith: (error: Error | undefined) => {
			fail = error;
		},
	};
}

describe("the scheduler across a /reload candidate (P101)", () => {
	const open: SchedulerHandle[] = [];
	afterEach(() => {
		for (const handle of open.splice(0)) handle.dispose();
	});

	let now = new Date(2026, 9, 21, 10, 0, 30).getTime();
	const scheduling = () => {
		now = new Date(2026, 9, 21, 10, 0, 30).getTime();
		const handle = createSchedulerExtension({
			home: tempDir(),
			cwd: tempDir(),
			projectTrusted: () => false,
			now: () => now,
			tickMs: 5,
		});
		open.push(handle);
		return handle;
	};
	const dueOnce = (handle: SchedulerHandle, prompt: string) => {
		// Due at the next minute.
		handle.scheduler.create({ cron: "* * * * *", prompt, recurring: false });
	};

	it("a candidate discarded before it started leaves the tasks with the binding in use", async () => {
		const handle = scheduling();
		const old = await load(handle.extension);
		await old.registry.notifySessionStart("startup", old.ctx);
		const candidate = await load(handle.extension);
		await candidate.registry.dispose();
		dueOnce(handle, "first");
		now += 61_000;
		await wait();
		dueOnce(handle, "second");
		now += 61_000;
		await wait();
		await wait();
		assert.deepEqual(old.sent, ["first", "second"]);
		assert.deepEqual(candidate.sent, []);
	});

	it("after a switch only the new binding sends; the old one, shut down and disposed, sends nothing", async () => {
		const handle = scheduling();
		const log: Array<{ data: unknown }> = [];
		const old = await load(handle.extension, log);
		await old.registry.notifySessionStart("startup", old.ctx);
		dueOnce(handle, "after the switch");
		const candidate = await load(handle.extension, log);
		await old.registry.notifySessionShutdown("quit", old.ctx);
		// Between the old shutdown and the new session_start nothing fires: the task waits.
		now += 61_000;
		await wait();
		assert.deepEqual(old.sent, []);
		await candidate.registry.notifySessionStart("reload", candidate.ctx);
		await old.registry.dispose();
		await wait();
		assert.deepEqual(candidate.sent, ["after the switch"]);
		assert.deepEqual(old.sent, []);
		assert.equal(handle.scheduler.list().length, 0);
	});

	it("a candidate that started and was discarded hands the tasks back to the restarted old binding", async () => {
		const handle = scheduling();
		const old = await load(handle.extension);
		await old.registry.notifySessionStart("startup", old.ctx);
		const candidate = await load(handle.extension);
		await old.registry.notifySessionShutdown("quit", old.ctx);
		await candidate.registry.notifySessionStart("reload", candidate.ctx);
		await candidate.registry.dispose();
		await old.registry.notifySessionStart("resume", old.ctx);
		dueOnce(handle, "back");
		now += 61_000;
		await wait();
		assert.deepEqual(old.sent, ["back"]);
		assert.deepEqual(candidate.sent, []);
	});

	it("a send that finds its binding stale puts the task back for the next binding, once", async () => {
		const handle = scheduling();
		const log: Array<{ data: unknown }> = [];
		const old = await load(handle.extension, log);
		await old.registry.notifySessionStart("startup", old.ctx);
		dueOnce(handle, "kept");
		old.failWith(new TauError("stale_extension", "stale"));
		now += 61_000;
		await wait();
		assert.deepEqual(
			handle.scheduler.list().map((job) => job.prompt),
			["kept"],
		);
		const next = await load(handle.extension, log);
		await next.registry.notifySessionStart("reload", next.ctx);
		await old.registry.dispose();
		await wait();
		await wait();
		assert.deepEqual(next.sent, ["kept"]);
		assert.equal(handle.scheduler.list().length, 0);
	});

	it("a stale UI after delivery never requeues the prompt", async () => {
		const handle = scheduling();
		const loaded = await load(handle.extension);
		const ctx = {
			...loaded.ctx,
			ui: {
				...loaded.ctx.ui!,
				notify: () => {
					throw new TauError("stale_extension", "stale UI");
				},
			},
		};
		await loaded.registry.notifySessionStart("startup", ctx);
		dueOnce(handle, "delivered");
		now += 61_000;
		await wait();
		assert.deepEqual(loaded.sent, ["delivered"]);
		assert.equal(handle.scheduler.list().length, 0);
	});

	it("closed with the workspace: nothing fires and a later session_start binds nothing", async () => {
		const handle = scheduling();
		const loaded = await load(handle.extension);
		await loaded.registry.notifySessionStart("startup", loaded.ctx);
		dueOnce(handle, "never");
		handle.dispose();
		handle.dispose();
		now += 61_000;
		await loaded.registry.notifySessionStart("resume", loaded.ctx);
		await wait();
		assert.deepEqual(loaded.sent, []);
	});
});

describe("background notices across a /reload candidate (P101)", () => {
	/** A shell whose commands end when the test says. */
	function fakeShell() {
		let onEnd: ((task: BackgroundTaskInfo) => void) | undefined;
		const shell = {
			onTaskEnd: (listener: (task: BackgroundTaskInfo) => void) => {
				onEnd = listener;
			},
			list: () => [],
			running: 0,
		} as unknown as NodeBackgroundShell;
		const end = (id: string) =>
			onEnd?.({
				id,
				command: `echo ${id}`,
				status: "completed",
				exitCode: 0,
				startedAt: 0,
				endedAt: 1,
				outputPath: join(tempDir(), "missing.log"),
			} as BackgroundTaskInfo);
		return { shell, end };
	}

	it("a discarded candidate does not take the notices; after a switch the new binding gets them", async () => {
		const { shell, end } = fakeShell();
		const extension = createBackgroundExtension(shell);
		const old = await load(extension);
		await old.registry.notifySessionStart("startup", old.ctx);
		const discarded = await load(extension);
		await discarded.registry.dispose();
		end("b1");
		assert.equal(old.sent.length, 1);
		assert.match(old.sent[0] ?? "", /\[Background task b1 completed/);
		assert.deepEqual(discarded.sent, []);

		// The switch: what ends between the old shutdown and the new start waits for the new session.
		const next = await load(extension);
		end("b2");
		assert.equal(old.sent.length, 2, "the candidate is not in use yet");
		await old.registry.notifySessionShutdown("quit", old.ctx);
		end("b3");
		assert.equal(old.sent.length, 2);
		await next.registry.notifySessionStart("reload", next.ctx);
		await old.registry.dispose();
		end("b4");
		assert.deepEqual(
			next.sent.map((text) => /task (b\d)/.exec(text)?.[1]),
			["b3", "b4"],
		);
	});

	it("a failed switch: the candidate that started and went hands the notices back to the old binding", async () => {
		const { shell, end } = fakeShell();
		const extension = createBackgroundExtension(shell);
		const old = await load(extension);
		await old.registry.notifySessionStart("startup", old.ctx);
		const candidate = await load(extension);
		await old.registry.notifySessionShutdown("quit", old.ctx);
		await candidate.registry.notifySessionStart("reload", candidate.ctx);
		await candidate.registry.dispose();
		end("b1");
		await old.registry.notifySessionStart("resume", old.ctx);
		end("b2");
		assert.deepEqual(
			old.sent.map((text) => /task (b\d)/.exec(text)?.[1]),
			["b1", "b2"],
		);
		assert.deepEqual(candidate.sent, []);
	});

	it("a stale send keeps the notice for the session that takes over", async () => {
		const { shell, end } = fakeShell();
		const extension = createBackgroundExtension(shell);
		const old = await load(extension);
		await old.registry.notifySessionStart("startup", old.ctx);
		old.failWith(new TauError("stale_extension", "stale"));
		end("b1");
		const next = await load(extension);
		await next.registry.notifySessionStart("reload", next.ctx);
		assert.deepEqual(
			next.sent.map((text) => /task (b\d)/.exec(text)?.[1]),
			["b1"],
		);
	});
});
