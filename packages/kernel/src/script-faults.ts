// Errors that say a test's model script is wrong, not that a request failed (P122): what a reply function
// of scriptedTransport (testing.ts) throws, an assertion for example. The loop records a failed request
// as a reply; these it lets through, so prompt() rejects and the test fails.
const faults = new WeakSet<object>();

export function markScriptFault(error: unknown): void {
	if (typeof error === "object" && error !== null) faults.add(error);
}

export function isScriptFault(error: unknown): boolean {
	return typeof error === "object" && error !== null && faults.has(error);
}
