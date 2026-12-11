// Automatic retries and model fallback for tau (P76, D76: outside the kernel). createRetry() is an
// extension that, after a failed request, waits and runs the turn again (pi's backoff and budget,
// the server's Retry-After), and once retries are spent moves a run nothing has answered to the
// next model; it defines auto_retry_start and auto_retry_end. What a failure was comes from
// @yophon/tau-providers (classifyFailure). Pure ES: runs wherever the kernel runs.
export {
	type AutoRetryEndEvent,
	type AutoRetryStartEvent,
	createRetry,
	type Retry,
	type RetryEvent,
	type RetryOptions,
} from "./control.ts";
export {
	createFallbackChain,
	type FallbackChain,
	type FallbackOptions,
	type FallbackRoute,
	type FallbackSwitch,
} from "./routes.ts";
