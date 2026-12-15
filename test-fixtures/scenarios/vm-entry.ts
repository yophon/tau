// P115: the scenarios on a bare engine (smoke:quickjs): no fetch, timers, AbortController,
// TextDecoder or crypto in the VM, so the model is the in-memory wire and the platform the
// kernel's own pure-ES pieces. The summary goes to __RESULT for the host to compare with Node's.
import { runScenarios } from "./scenarios.ts";
import { memoryHost } from "./wire.ts";

const globals = globalThis as typeof globalThis & { __RESULT?: string } & Record<string, unknown>;
globals.__RESULT = "(pending)";
(async () => {
	for (const name of ["fetch", "setTimeout", "AbortController", "TextDecoder", "crypto", "process"]) {
		if (typeof globals[name] !== "undefined") throw new Error(`expected a bare engine, found ${name}`);
	}
	globals.__RESULT = JSON.stringify(await runScenarios(memoryHost()));
})().catch((error: unknown) => {
	globals.__RESULT = `ERROR: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`;
});
