// P111: only a tool-enabled host imports this adapter. A fixed set of trusted, direct tools.
import { TauError } from "../../packages/kernel/src/errors.ts";
import { toToolDeclaration } from "../../packages/kernel/src/projection.ts";
import { PreflightLock, ToolBatchRunner } from "../../packages/kernel/src/tool-batch.ts";
import { assertToolSchema, type Tool } from "../../packages/kernel/src/tools.ts";
import type { LoopOptions } from "./loop.ts";

function unavailable(): never {
	throw new TauError("no_host", "No platform I/O in this tool scheduler");
}

export function fixedTools(tools: readonly Tool[]): NonNullable<LoopOptions["tools"]> {
	return (commit) => {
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
		const runner = new ToolBatchRunner({
			// The scheduler uses no timers here. Tools own their I/O, as does the transport.
			platform: { fetch: async () => unavailable(), createUtf8Decoder: unavailable, randomBytes: unavailable },
			extensions: undefined,
			preflightLock: new PreflightLock(),
			toolContext: (ctx, _id, signal) => ({ ...ctx, signal }),
			commit: (call, outcome, ctx, batch) => commit.commitToolResult(call, outcome, ctx, batch),
		});
		return {
			clearPending() {},
			clearNested() {},
			computeLoadout: () => ({ declared: [...active.values()].map(toToolDeclaration), hidden: new Set() }),
			requestTools: () => ({
				has: (name) => active.has(name),
				executionMode: (name) => active.get(name)?.executionMode,
			}),
			runSequential: (calls, _view, ctx, signal, batch) => runner.runSequential(calls, active, ctx, signal, batch),
			runParallel: (calls, _view, ctx, signal, batch) => runner.runParallel(calls, active, ctx, signal, batch),
		};
	};
}
