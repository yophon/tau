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

/** A build this extension knows about: running, or finished and its result not yet in its session's log. */
interface Build {
	readonly id: number;
	readonly target: string;
	/** The session that started it. One registry serves several sessions, one after another. */
	readonly sessionId: string;
	/** What ctx.tasks.register() returned for it. */
	readonly task: ExtensionTaskHandle;
	/** Set once the build ended on its own. The record stays until the result is in the log. */
	result?: string;
	/** True while a message with the result is on its way: taken by the agent, not yet in the log. */
	sending?: boolean;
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

/** The message that reports finished builds. */
const resultMessage = (finished: readonly Build[]): CustomMessageInput => ({
	customType: "build_result",
	content: finished.map((build) => build.result).join("\n"),
});

/**
 * The session a tool call runs in. During a run the session is loaded, so the id is there; before it is
 * loaded (in session_start, for example) this is "": await ctx.sessionManager.ready() there.
 */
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

		// Runs when this extension is unloaded or its registry closes. Either one first asks the builds that
		// still run to cancel (the tasks registered through ctx.tasks) and waits until they stopped.
		api.onDispose(() => builds.clear(), "builds");
		// #endregion

		// #region provide
		// Offer the count to the other extensions of this registry. Only allowed here, during setup;
		// the value becomes visible once this setup has finished without throwing.
		const service: BuildWatchService = { running };
		api.provide(buildWatchKey, service);
		// #endregion

		// #region deliver
		/** Send finished builds' results to a session; a record goes once its result is in that log. */
		function deliver(finished: Build[], writer: SessionWriter): void {
			// `writer` is the one the tool call (or the handler) received: it only ever writes to its session.
			const delivery = writer.trySendMessage(resultMessage(finished));
			// "stale" or "switching": the host moved this registry on to another session (registry.handover).
			// Nothing was sent. The records stay, and session_start sends them when that session is back.
			if (delivery.status !== "queued") return;
			for (const build of finished) build.sending = true;
			delivery.recorded.then(
				() => {
					for (const build of finished) builds.delete(build.id);
				},
				() => {
					// Never written: the store failed, the host dropped it from the queue, or it switched
					// sessions first. The host's error sink got the reason; session_start sends it again.
					for (const build of finished) build.sending = false;
				},
			);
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
			// Keep the result first, where this extension can find it again, then send it.
			build.result = `Build #${build.id} (${build.target}) ${outcome.ok ? "succeeded" : "failed"}: ${outcome.summary}`;
			deliver([build], writer);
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
				const build: Build = { id, target, sessionId: sessionOf(ctx), task };
				builds.set(id, build);
				// Not awaited: the tool returns now, the build goes on.
				void runInBackground(build, abort.signal, writer);
				return textResult(`Started build #${id} (${target}). Its result will arrive as a message.`);
			},
		});
		// #endregion

		// #region redeliver
		// session_start: the host started or resumed a session, and ctx is that session's. Results that
		// could not be written to it before are sent now, so the model sees them in the next run.
		api.on("session_start", async (_event, ctx) => {
			if (!ctx.writer || !ctx.sessionManager) return;
			// ready(): the session's id once it is loaded. getSessionId() may still be "" here.
			const { id } = await ctx.sessionManager.ready();
			const waiting = [...builds.values()].filter(
				(build) => build.result !== undefined && !build.sending && build.sessionId === id,
			);
			if (waiting.length > 0) deliver(waiting, ctx.writer);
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
