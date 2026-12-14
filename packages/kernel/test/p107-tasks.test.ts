// P107 (kernel-design-p106.md §1 instance.close(), §3): ExtensionTasks on its own, before the
// registry uses it. A task is pending from register() until finish(); cancelling only asks.
// close() refuses new tasks, asks the live ones to cancel, waits for them, then releases; the
// host's deadlines end each wait, and a wait that was cut short is never reported as released.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TauError } from "../src/errors.ts";
import { ExtensionTasks } from "../src/extension-tasks.ts";

const isCode = (code: string) => (error: unknown) => error instanceof TauError && error.code === code;
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function gate(): { wait: Promise<void>; open: () => void; fail: (error: Error) => void } {
	let open!: () => void;
	let fail!: (error: Error) => void;
	const wait = new Promise<void>((resolve, reject) => {
		open = resolve;
		fail = reject;
	});
	return { wait, open, fail };
}

describe("P107 ExtensionTasks: a task's handle", () => {
	it("a task is pending until finish(), which takes effect once", () => {
		const tasks = new ExtensionTasks();
		let cancelled = 0;
		const first = tasks.register("job", () => {
			cancelled++;
		});
		const second = tasks.register("job");
		assert.deepEqual(tasks.pending(), ["job", "job"]);

		assert.equal(first.finish(), true);
		assert.deepEqual(tasks.pending(), ["job"]);
		assert.equal(first.finish(), false);
		first.cancel();
		assert.equal(cancelled, 0, "a finished task is not cancelled");

		assert.equal(second.finish(), true);
		assert.deepEqual(tasks.pending(), []);
		assert.equal(tasks.state, "open");
	});

	it("cancel() asks once; the task stays pending until it confirms its end, and its result is dropped", () => {
		const tasks = new ExtensionTasks();
		let cancelled = 0;
		const task = tasks.register("subagent", () => {
			cancelled++;
		});
		task.cancel();
		task.cancel();
		assert.equal(cancelled, 1);
		assert.deepEqual(tasks.pending(), ["subagent"], "asked to stop is not stopped");

		assert.equal(task.finish(), false, "a cancelled task's result is not delivered");
		assert.deepEqual(tasks.pending(), []);
		assert.equal(task.finish(), false);
	});

	it("cancel() rethrows what the callback throws, and close() does not ask again", async () => {
		const tasks = new ExtensionTasks();
		let calls = 0;
		const task = tasks.register("subagent", () => {
			calls++;
			throw new Error("no handle");
		});
		assert.throws(() => task.cancel(), /no handle/);
		task.cancel();
		assert.equal(calls, 1);

		const closing = tasks.close(() => {});
		assert.equal(calls, 1);
		assert.equal(task.finish(), false);
		assert.deepEqual((await closing).errors, [], "the caller of cancel() got that error");
	});

	it("refuses a task without a label or with a cancel that is no function", () => {
		const tasks = new ExtensionTasks();
		assert.throws(() => tasks.register(""), isCode("invalid_extension"));
		assert.throws(() => tasks.register("  "), isCode("invalid_extension"));
		assert.throws(() => tasks.register("job", "abort" as never), isCode("invalid_extension"));
		assert.deepEqual(tasks.pending(), []);
	});
});

describe("P107 ExtensionTasks: close() drains before it releases", () => {
	it("with nothing running it releases at once and reports closed", async () => {
		const tasks = new ExtensionTasks();
		const seen: string[] = [];
		const report = await tasks.close(async () => {
			seen.push(tasks.state);
		});
		assert.deepEqual(seen, ["closing"]);
		assert.deepEqual(report, { state: "closed", drain: "completed", pending: [], dispose: "completed", errors: [] });
		assert.equal(tasks.state, "closed");
	});

	it("refuses new tasks from the call on, without running their cancel callback", async () => {
		const tasks = new ExtensionTasks();
		let cancelled = 0;
		const late = () =>
			tasks.register("late", () => {
				cancelled++;
			});
		let fromCallback: unknown;
		const running = tasks.register("running", () => {
			try {
				late();
			} catch (error) {
				fromCallback = error;
			}
		});
		const closing = tasks.close(() => {});
		assert.ok(isCode("stale_extension")(fromCallback), "already refused while the tasks are being cancelled");
		assert.throws(late, (error) => isCode("stale_extension")(error) && /"late"/.test((error as Error).message));

		running.finish();
		await closing;
		assert.throws(late, isCode("stale_extension"));
		assert.equal(cancelled, 0);
		assert.deepEqual(tasks.pending(), []);
	});

	it("asks the live tasks to cancel latest first, in the call, and releases only once all ended", async () => {
		const tasks = new ExtensionTasks();
		const order: string[] = [];
		const a = tasks.register("a", () => {
			order.push("cancel a");
		});
		const b = tasks.register("b", () => {
			order.push("cancel b");
		});
		const quiet = tasks.register("quiet");
		const closing = tasks.close(async () => {
			order.push("dispose");
		});
		assert.deepEqual(order, ["cancel b", "cancel a"]);
		assert.equal(tasks.state, "draining");

		await tick();
		assert.equal(b.finish(), false, "close() cancelled it: its result is dropped");
		assert.equal(quiet.finish(), false, "also without a cancel callback");
		await tick();
		assert.deepEqual(tasks.pending(), ["a"]);
		assert.deepEqual(order, ["cancel b", "cancel a"], "one task left: nothing released yet");

		assert.equal(a.finish(), false);
		const report = await closing;
		assert.deepEqual(order, ["cancel b", "cancel a", "dispose"]);
		assert.deepEqual(report, { state: "closed", drain: "completed", pending: [], dispose: "completed", errors: [] });
	});

	it("a task that ends inside its cancel callback needs no deadline", async () => {
		const tasks = new ExtensionTasks();
		const delivered: boolean[] = [];
		const task = tasks.register("sync", () => {
			delivered.push(task.finish());
		});
		const report = await tasks.close(() => {});
		assert.deepEqual(delivered, [false]);
		assert.equal(report.state, "closed");
	});

	it("a drain timeout releases nothing and names the tasks still running", async () => {
		const tasks = new ExtensionTasks();
		let disposed = 0;
		const dispose = () => {
			disposed++;
		};
		const done = tasks.register("done");
		const stuck = tasks.register("subagent:stuck", () => {});
		const other = tasks.register("loop:other");
		const deadline = gate();
		const closing = tasks.close(dispose, { drainDeadline: deadline.wait, disposeDeadline: gate().wait });
		done.finish();
		await tick();
		assert.equal(tasks.state, "draining");

		deadline.open();
		const report = await closing;
		assert.equal(report.state, "degraded");
		assert.equal(report.drain, "timeout");
		assert.deepEqual(report.pending, ["subagent:stuck", "loop:other"]);
		assert.equal(report.dispose, "skipped");
		assert.equal(report.errors.length, 1);
		assert.ok(isCode("timeout")(report.errors[0]));
		assert.match(report.errors[0]!.message, /"subagent:stuck", "loop:other".*nothing was released/);
		assert.equal(disposed, 0, "the tasks may still be using the resources");
		assert.equal(tasks.state, "degraded");

		// Ending late is visible, but it neither releases anything nor turns the close into a clean one.
		assert.equal(stuck.finish(), false);
		assert.deepEqual(tasks.pending(), ["loop:other"]);
		other.finish();
		await tick();
		assert.deepEqual(tasks.pending(), []);
		assert.equal(tasks.state, "degraded");
		assert.equal(await tasks.close(dispose), report);
		assert.equal(disposed, 0);
		assert.deepEqual(report.pending, ["subagent:stuck", "loop:other"], "the report is what was true at the deadline");
	});

	it("a deadline that passed is no timeout once every task ended", async () => {
		const idle = new ExtensionTasks();
		const elapsed = { drainDeadline: Promise.resolve(), disposeDeadline: Promise.resolve() };
		assert.equal((await idle.close(() => {}, elapsed)).state, "closed");

		const tasks = new ExtensionTasks();
		const task = tasks.register("last");
		const deadline = gate();
		const closing = tasks.close(() => {}, { drainDeadline: deadline.wait });
		deadline.open();
		task.finish();
		const report = await closing;
		assert.deepEqual(report, { state: "closed", drain: "completed", pending: [], dispose: "completed", errors: [] });
	});

	it("a deadline that rejects has passed too, and close() handles the rejection", async () => {
		const tasks = new ExtensionTasks();
		tasks.register("stuck");
		const report = await tasks.close(() => {}, {
			drainDeadline: Promise.reject(new Error("timer aborted")),
			disposeDeadline: Promise.reject(new Error("timer aborted")),
		});
		assert.equal(report.drain, "timeout");
		assert.equal(report.dispose, "skipped");

		// Not waited for at all (nothing pending), then rejected by the host after the close.
		const idle = new ExtensionTasks();
		const drain = gate();
		const dispose = gate();
		const clean = await idle.close(() => {}, { drainDeadline: drain.wait, disposeDeadline: dispose.wait });
		drain.fail(new Error("timer aborted"));
		dispose.fail(new Error("timer aborted"));
		await tick();
		assert.equal(clean.state, "closed");
	});
});

describe("P107 ExtensionTasks: close() reports what it could not confirm", () => {
	it("a dispose still running at its deadline is not known to be released", async () => {
		const tasks = new ExtensionTasks();
		const releasing = gate();
		const deadline = gate();
		const closing = tasks.close(() => releasing.wait, { disposeDeadline: deadline.wait });
		await tick();
		assert.equal(tasks.state, "closing");

		deadline.open();
		const report = await closing;
		assert.equal(report.state, "degraded");
		assert.equal(report.drain, "completed");
		assert.equal(report.dispose, "timeout");
		assert.equal(report.errors.length, 1);
		assert.ok(isCode("timeout")(report.errors[0]));
		assert.match(report.errors[0]!.message, /not known to be released/);

		// What dispose does afterwards changes nothing that was reported, and its failure is handled.
		releasing.fail(new Error("late failure"));
		await tick();
		assert.equal(tasks.state, "degraded");
		assert.equal(report.errors.length, 1);
	});

	for (const [how, dispose] of [
		[
			"throws",
			() => {
				throw new Error("port busy");
			},
		],
		[
			"rejects",
			async () => {
				throw new Error("port busy");
			},
		],
	] as const) {
		it(`a dispose that ${how} is reported with its cause`, async () => {
			const tasks = new ExtensionTasks();
			const report = await tasks.close(dispose, { disposeDeadline: gate().wait });
			assert.equal(report.state, "degraded");
			assert.equal(report.drain, "completed");
			assert.equal(report.dispose, "failed");
			assert.equal(report.errors.length, 1);
			assert.match(report.errors[0]!.message, /not known to be released: port busy/);
			assert.equal((report.errors[0]!.cause as Error).message, "port busy");
			assert.equal(tasks.state, "degraded");
		});
	}

	it("a failing cancel callback does not stop the others and keeps the close from being clean", async () => {
		const tasks = new ExtensionTasks();
		const asked: string[] = [];
		let disposed = 0;
		const a = tasks.register("a", () => {
			asked.push("a");
		});
		const b = tasks.register("b", () => {
			throw new Error("no handle");
		});
		const c = tasks.register("c", () => {
			asked.push("c");
		});
		const closing = tasks.close(() => {
			disposed++;
		});
		assert.deepEqual(asked, ["c", "a"]);
		assert.deepEqual(tasks.pending(), ["a", "b", "c"], "a cancel that failed ended nothing");

		for (const task of [a, b, c]) task.finish();
		const report = await closing;
		assert.equal(report.drain, "completed");
		assert.equal(report.dispose, "completed");
		assert.equal(disposed, 1);
		assert.equal(report.state, "degraded");
		assert.equal(report.errors.length, 1);
		assert.match(report.errors[0]!.message, /Cancelling task "b" failed; it may still be running: no handle/);
	});

	it("keeps the rejection of a promise a cancel callback returned", async () => {
		const tasks = new ExtensionTasks();
		const task = tasks.register("child", async () => {
			throw new Error("kill failed");
		});
		const closing = tasks.close(() => {});
		await tick();
		task.finish();
		const report = await closing;
		assert.equal(report.state, "degraded");
		assert.equal(report.errors.length, 1);
		assert.match(report.errors[0]!.message, /Cancelling task "child" failed.*kill failed/);
	});
});

describe("P107 ExtensionTasks: close() happens once", () => {
	it("later calls get the first report; their dispose and deadlines are ignored", async () => {
		const tasks = new ExtensionTasks();
		let cancels = 0;
		let first = 0;
		let later = 0;
		const task = tasks.register("job", () => {
			cancels++;
		});
		const closing = tasks.close(() => {
			first++;
		});
		const again = tasks.close(
			() => {
				later++;
			},
			{ drainDeadline: Promise.resolve() },
		);
		assert.equal(again, closing);
		await tick();
		assert.equal(tasks.state, "draining", "the second call's elapsed deadline does not cut the first one short");

		task.finish();
		const report = await closing;
		assert.equal(
			await tasks.close(() => {
				later++;
			}),
			report,
		);
		assert.deepEqual([cancels, first, later], [1, 1, 0]);
	});

	it("a close() from inside a cancel callback joins the one in progress", async () => {
		const tasks = new ExtensionTasks();
		let disposed = 0;
		let inner: unknown;
		const task = tasks.register("job", () => {
			inner = tasks.close(() => {
				disposed += 10;
			});
		});
		const closing = tasks.close(() => {
			disposed++;
		});
		assert.equal(inner, closing);
		task.finish();
		assert.equal((await closing).state, "closed");
		assert.equal(disposed, 1);
	});

	it("refuses a close without a dispose function or with a deadline that is no promise", async () => {
		const tasks = new ExtensionTasks();
		const task = tasks.register("job");
		assert.throws(() => tasks.close(undefined as never), isCode("invalid_options"));
		assert.throws(() => tasks.close(() => {}, { drainDeadline: 5000 as never }), isCode("invalid_options"));
		assert.throws(() => tasks.close(() => {}, { disposeDeadline: 5000 as never }), isCode("invalid_options"));
		assert.equal(tasks.state, "open", "a refused close did not start");
		assert.equal(task.finish(), true);
		assert.equal((await tasks.close(() => {})).state, "closed");
	});
});
