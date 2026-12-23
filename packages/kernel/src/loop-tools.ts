// @yophon/tau-kernel/loop/tools (P114): the tools of a lightweight loop run (loop.ts). Only a host with
// tools imports this entry, so a run without them bundles no batch scheduler. A fixed set of trusted
// tools the model calls directly, through the default Agent's ToolBatchRunner: argument validation,
// sequential or parallel execution, results committed in call order. No approval step, nested calls,
// dynamic tool set or lock shared between runs — a host that needs those uses Agent.
import { TauError } from "./errors.ts";
import type { LoopTools } from "./loop.ts";
import type { LoopToolSource } from "./loop-contract.ts";
import type { Platform } from "./platform.ts";
import { toToolDeclaration } from "./projection.ts";
import { PreflightLock, ToolBatchRunner } from "./tool-batch.ts";
import { validateScheduling } from "./tool-scheduling.ts";
import { assertToolSchema, type Tool } from "./tools.ts";

/**
 * `timeoutMs` is ToolScheduling.timeoutMs: a cooperative timeout of each execution, which needs
 * `sleep` (Platform.sleep). Without a timeout the scheduler uses no timer and nothing of a platform.
 * Throws for a tool without a schema, a repeated name, or a tool that is not active and direct.
 */
export function fixedTools(
	tools: readonly Tool[],
	options: { timeoutMs?: number; sleep?: Platform["sleep"] } = {},
): LoopTools {
	const active = new Map<string, Tool>();
	for (const tool of tools) {
		assertToolSchema(tool);
		if (
			active.has(tool.name) ||
			(tool.exposure && tool.exposure !== "direct") ||
			tool.prepareLoadout ||
			tool.defaultActive === false
		)
			throw new TauError("unsupported", "Expected distinct active direct tools");
		active.set(tool.name, tool);
	}
	const platform = { sleep: options.sleep };
	const scheduling = validateScheduling(
		options.timeoutMs === undefined ? undefined : { timeoutMs: options.timeoutMs },
		platform,
	);
	const source: LoopToolSource = (commit) => {
		// One runner a run: its preflight lock and commits belong to that run alone.
		const runner = new ToolBatchRunner({
			platform,
			scheduling,
			extensions: undefined,
			preflightLock: new PreflightLock(),
			toolContext: (ctx, _id, signal) => ({ ...ctx, signal }),
			commit,
		});
		return {
			clearPending() {},
			clearNested() {},
			computeLoadout: () => ({ declared: [...active.values()].map(toToolDeclaration), hidden: new Set() }),
			requestTools: () => ({
				has: (name) => active.has(name),
				isExclusive: (name) => active.get(name)?.effects?.exclusive === true,
			}),
			runSequential: (calls, _view, ctx, signal, batch) => runner.runSequential(calls, active, ctx, signal, batch),
			runParallel: (calls, _view, ctx, signal, batch) => runner.runParallel(calls, active, ctx, signal, batch),
		};
	};
	return Object.assign(source, { [Symbol.for("@yophon/tau-kernel/loop/tools")]: true }) as unknown as LoopTools;
}
