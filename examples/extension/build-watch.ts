// build-watch: the tool `start_build` starts a build and returns at once. The build runs in the
// background; when it ends, its result is written into the session as a message the model sees.
import {
	type CustomMessage,
	type CustomMessageInput,
	type Extension,
	type ExtensionContext,
	type ExtensionTaskHandle,
	errorResult,
	requireString,
	type SessionWriter,
	textResult,
} from "@yophon/tau-kernel";
// Types only: this import adds the optional `risk` field to Tool. The approval step reads it.
import type {} from "@yophon/tau-permissions";
import { type BuildWatchService, buildWatchKey } from "./build-contract.ts";

// #region records
export interface BuildOutcome {
	ok: boolean;
	/** One line for the model, for example "0 errors" or the first compiler error. */
	summary: string;
}

/** A build this extension knows about: running, or finished and not yet seen in its session's log. */
interface Build {
	readonly id: number;
	readonly target: string;
	/** The session that started it. One registry serves several sessions, one after another. */
	readonly sessionId: string;
	/** What ctx.tasks.register() returned for it. */
	readonly task: ExtensionTaskHandle;
	/** Goes into the result message's `details`: how the message is recognized in the log later. */
	readonly receipt: string;
	/** Set once the build ended on its own. The record stays until the result is in the log. */
	result?: string;
}
// #endregion

export interface BuildWatchOptions {
	/**
	 * Runs one build: resolves with its outcome, rejects once `signal` aborts. A real extension starts
	 * its build command here (for example with node:child_process) and kills the process when the
	 * signal fires. Left out, a stand-in waits two seconds and reports success. The demo in main.ts
	 * passes a version it finishes by hand, so its output does not depend on timing.
	 */
	runBuild?: (target: string, signal: AbortSignal) => Promise<BuildOutcome>;
}

/** Used when no runBuild is given. */
const simulatedBuild: NonNullable<BuildWatchOptions["runBuild"]> = (_target, signal) =>
	new Promise((resolve, reject) => {
		const timer = setTimeout(() => resolve({ ok: true, summary: "0 errors" }), 2000);
		signal.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				reject(new Error("cancelled"));
			},
			{ once: true },
		);
	});

/** The message that reports finished builds. `details` is stored with it and never sent to the model. */
const resultMessage = (finished: readonly Build[]): CustomMessageInput => ({
	customType: "build_result",
	content: finished.map((build) => build.result).join("\n"),
	details: { receipts: finished.map((build) => build.receipt) },
});

/** The session a handler or a tool call runs in. */
const sessionOf = (ctx: ExtensionContext | undefined): string => ctx?.sessionManager?.getSessionId() ?? "";

export function createBuildWatch(options: BuildWatchOptions = {}): Extension {
	const runBuild = options.runBuild ?? simulatedBuild;

	return (api) => {
		// #region state
		// This function runs once per registry, so its variables outlive any one session: the host may
		// hand the registry on to another session (registry.handover). Whatever belongs to a session
		// is therefore stored with that session's id.
		const builds = new Map<number, Build>();
		let lastId = 0;

		const running = (sessionId?: string): number =>
			[...builds.values()].filter(
				(build) => build.result === undefined && (sessionId === undefined || build.sessionId === sessionId),
			).length;

		// Runs when this extension is unloaded or its registry closes. Unloading one extension does not
		// cancel the tasks it registered, so the builds that still run are asked to stop here.
		api.onDispose(() => {
			for (const build of builds.values()) build.task.cancel();
			builds.clear();
		}, "builds");
		// #endregion

		// #region provide
		// Offer the count to the other extensions of this registry. Only allowed here, during setup;
		// the value becomes visible once this setup has finished without throwing.
		const service: BuildWatchService = { running };
		api.provide(buildWatchKey, service);
		// #endregion

		// #region deliver
		function deliver(build: Build, outcome: BuildOutcome, writer: SessionWriter): void {
			// Keep the result first, where this extension can find it again...
			build.result = `Build #${build.id} (${build.target}) ${outcome.ok ? "succeeded" : "failed"}: ${outcome.summary}`;
			try {
				// ...then send it to the session that started the build. `writer` is the one the tool call
				// received, so it can only ever write to that session.
				writer.sendMessage(resultMessage([build]));
			} catch {
				// Expected cause: TauError("stale_extension"). The host moved the registry on to another
				// session (registry.handover) while the build ran.
			}
			// The record is not deleted here, even when sendMessage returned. Returning only means the
			// message was accepted: it is written in the background, or waits in a queue while a run is in
			// flight, and the write can still fail or the queue be cleared. The before_agent_start
			// handler below deletes the record once the message is in the session's log.
		}
		// #endregion

		// #region background
		async function runInBackground(build: Build, signal: AbortSignal, writer: SessionWriter): Promise<void> {
			let outcome: BuildOutcome;
			try {
				outcome = await runBuild(build.target, signal);
			} catch (error) {
				// runBuild rejects when it was cancelled, and when the build could not run at all.
				outcome = { ok: false, summary: error instanceof Error ? error.message : String(error) };
			}
			// The work has stopped: say so, exactly once. true means it ended on its own. false means the
			// task had been asked to cancel (registry.close() or task.cancel()): drop the result.
			if (!build.task.finish()) {
				builds.delete(build.id);
				return;
			}
			deliver(build, outcome, writer);
		}
		// #endregion

		// #region tool
		api.registerTool({
			name: "start_build",
			description: "Start a build in the background. Returns at once; the result arrives later as a message.",
			// A JSON Schema object. The model's arguments are checked against it before execute runs.
			parameters: {
				type: "object",
				properties: { target: { type: "string", description: 'What to build, for example "app"' } },
				required: ["target"],
			},
			// For the approval step, when the host installed one: a build runs commands, so it asks first.
			risk: "medium",
			// The second argument is the run's abort signal. A background build must outlive the run that
			// started it, so it is not used here; the build has its own AbortController below.
			async execute(args, _signal, _onUpdate, ctx) {
				// ctx is the fourth argument. writer and tasks are there when the tool runs in an agent
				// that has an extension registry; a caller that runs the tool on its own passes no ctx.
				const writer = ctx?.writer;
				const tasks = ctx?.tasks;
				if (!writer || !tasks) return errorResult("start_build needs an agent with an extension registry");

				const target = requireString(args, "target");
				const id = ++lastId;
				const abort = new AbortController();
				// Register before the work starts. registry.close() asks every registered task to cancel
				// and waits until each one called finish(). Once the registry is closing, register()
				// throws, the tool call fails, and the build never starts.
				const task = tasks.register(`build #${id} (${target})`, () => abort.abort());
				const build: Build = { id, target, sessionId: sessionOf(ctx), task, receipt: crypto.randomUUID() };
				builds.set(id, build);
				// Not awaited: the tool returns now, the build goes on.
				void runInBackground(build, abort.signal, writer);
				return textResult(`Started build #${id} (${target}). Its result will arrive as a message.`);
			},
		});
		// #endregion

		// #region redeliver
		/** The receipts of the build results that are in this session's log. */
		function receiptsInLog(ctx: ExtensionContext): Set<unknown> {
			const receipts = new Set<unknown>();
			for (const entry of ctx.sessionManager?.getEntries() ?? []) {
				if (entry.type !== "custom_message" || entry.customType !== "build_result") continue;
				const listed = (entry.details as { receipts?: unknown } | undefined)?.receipts;
				if (Array.isArray(listed)) for (const receipt of listed) receipts.add(receipt);
			}
			return receipts;
		}

		// before_agent_start runs at the start of every prompt(), with the ctx of the session that is
		// current now, after every earlier write to that session's log has finished.
		api.on("before_agent_start", (_event, ctx) => {
			const sessionId = sessionOf(ctx);
			const finished = [...builds.values()].filter(
				(build) => build.result !== undefined && build.sessionId === sessionId,
			);
			if (finished.length === 0) return undefined;
			const logged = receiptsInLog(ctx);
			const missing: Build[] = [];
			for (const build of finished) {
				// In the log: delivered for good, the record can go.
				if (logged.has(build.receipt)) builds.delete(build.id);
				else missing.push(build);
			}
			// A message sent while a run was in flight may still wait in the queue (the run was aborted
			// before it got there). This run takes it from the queue, so do not send it twice.
			if (missing.length === 0 || ctx.hasPendingMessages?.()) return undefined;
			// Not in the log: the session was not current when the build ended, or the write was lost.
			// The returned message enters the conversation before the model's first request of this run.
			// The records stay until a later prompt finds the message in the log.
			return { message: resultMessage(missing) };
		});
		// #endregion

		// #region status-line
		// context runs before every model request with a copy of the conversation (system messages
		// left out). What the handler returns is sent with this one request and never stored.
		api.on("context", (event, ctx) => {
			const count = running(sessionOf(ctx));
			const status: CustomMessage = {
				role: "custom",
				customType: "build_watch_status",
				content: `[build-watch] ${count} ${count === 1 ? "build" : "builds"} running`,
				display: false,
				timestamp: Date.now(),
			};
			return { messages: [...event.messages, status] };
		});
		// #endregion
	};
}

/** A file the CLI loads (`tau --extension <path>`) default-exports its setup function. */
export default createBuildWatch();
