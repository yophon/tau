import { McpHttpError } from "./http.ts";
import { McpAbortError, McpConnectionClosedError, McpError, McpTimeoutError } from "./jsonrpc.ts";

export function messageOf(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Network failures and overloaded or restarting servers, worth another connect
 * attempt (pi isTransientError). Errors the Platform's fetch throws count as
 * network failures; protocol, session, timeout and abort errors do not.
 */
export function isTransientError(error: unknown): boolean {
	if (error instanceof McpHttpError) {
		return error.status === 408 || error.status === 429 || (error.status >= 500 && error.status !== 501);
	}
	return !(
		error instanceof McpError ||
		error instanceof McpTimeoutError ||
		error instanceof McpAbortError ||
		error instanceof McpConnectionClosedError
	);
}
