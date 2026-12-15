// build-status: a second extension that works with build-watch without importing it. It reads the
// service build-watch provides, and it calls build-watch's tool through ctx.executeTool.
import type { CommandHostApi } from "@yophon/tau-host-ext/commands";
import { type Extension, type ExtensionAPI, errorResult, textResult, toolResultText } from "@yophon/tau-kernel";
import type {} from "@yophon/tau-permissions";
import { buildWatchKey } from "./build-contract.ts";

// #region command-host
/**
 * Commands are an extension point of the host, not of the kernel: the CLI adds registerCommand to
 * `api`, another host may not. This view of `api` makes the command members optional.
 */
const commandsOf = (api: ExtensionAPI): Partial<CommandHostApi> => api as ExtensionAPI & Partial<CommandHostApi>;
// #endregion

const plural = (count: number): string => `${count} ${count === 1 ? "build" : "builds"}`;

const buildStatus: Extension = (api) => {
	// #region consume
	api.registerTool({
		name: "build_status",
		description: "How many background builds are running right now.",
		parameters: { type: "object", properties: {} },
		// Only reads: with the standard approval step, a "low" tool runs without asking.
		risk: "low",
		async execute(_args, _signal, _onUpdate, ctx) {
			// Look the service up each time it is needed. Do not keep the value from setup: it is
			// undefined until the provider is loaded, and again once the provider is unloaded.
			const watch = api.service(buildWatchKey);
			if (!watch) return errorResult("build-watch is not loaded");
			return textResult(`${plural(watch.running(ctx?.sessionManager?.getSessionId()))} running`);
		},
	});
	// #endregion

	// #region nested
	api.registerTool({
		name: "build_all",
		description: "Start a background build for each of several targets.",
		parameters: {
			type: "object",
			properties: { targets: { type: "array", items: { type: "string" }, description: "The targets to build" } },
			required: ["targets"],
		},
		// Low on its own: every start_build call it makes is assessed separately.
		risk: "low",
		// When the model calls several tools in one reply they normally run in parallel. A reply that
		// contains a "sequential" tool runs all of its calls one at a time instead.
		executionMode: "sequential",
		async execute(args, signal, onUpdate, ctx) {
			if (!ctx?.executeTool) return errorResult("build_all needs an agent");
			const targets = args.targets as string[];
			const started: string[] = [];
			for (const target of targets) {
				// Cancellation: the signal fires when the host aborts the run. Stop before the next step.
				if (signal?.aborted) return errorResult(`Cancelled after starting ${started.length} of ${targets.length}`);
				// Another tool, by name. The call passes the same handlers and checks as a call the model
				// makes (argument validation, approval). A failure comes back as isError, never as a throw.
				const outcome = await ctx.executeTool("start_build", { target });
				if (outcome.isError) return errorResult(`Could not start ${target}: ${toolResultText(outcome.result)}`);
				started.push(target);
				// Progress: the host can show it while the tool runs. The model only gets the final result.
				onUpdate?.(`started ${target}\n`);
			}
			// The text goes to the model; `details` stays on the result message for the host.
			return textResult(`Started ${plural(started.length)}: ${started.join(", ")}`, { started });
		},
	});
	// #endregion

	// #region command
	// Optional call: on a host without commands this line does nothing and the extension still loads.
	commandsOf(api).registerCommand?.("builds", {
		description: "Show how many background builds are running",
		// The returned text is shown to the user; it does not enter the conversation.
		handler: (_args, ctx) => {
			const watch = api.service(buildWatchKey);
			return watch
				? `${plural(watch.running(ctx.sessionManager?.getSessionId()))} running`
				: "build-watch is not loaded";
		},
	});
	// #endregion
};

export default buildStatus;
