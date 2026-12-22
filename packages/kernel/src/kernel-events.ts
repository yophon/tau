// The kernel's own events and the small checks the registry makes around their handlers (P122: split
// out of extensions.ts when the structure gate's ceiling was reached).
import { TauError } from "./errors.ts";
import type { EventOf, ResultOf, SubscribedHandler } from "./extension-events.ts";
import type { AgentMessage } from "./messages.ts";

/** The kernel's own events (P71): the registry dispatches these; any other name is a host's or a package's. */
export const KERNEL_EVENTS = [
	"agent_start",
	"agent_end",
	"agent_before_settle",
	"agent_settled",
	"turn_start",
	"turn_end",
	"input",
	"context",
	"context_with_system",
	"prepare_request",
	"before_agent_start",
	"message_start",
	"message_update",
	"message_end",
	"tool_call",
	"before_tool_execution",
	"tool_execution_start",
	"tool_execution_update",
	"tool_execution_end",
	"tool_result",
	"model_select",
	"session_start",
	"session_shutdown",
	"session_info_changed",
] as const;
type KernelEventName = (typeof KERNEL_EVENTS)[number];
const KERNEL_EVENT_SET: ReadonlySet<string> = new Set(KERNEL_EVENTS);

/** Whether `name` is one of the kernel's own events (P71). */
export function isKernelEvent(name: string): boolean {
	return KERNEL_EVENT_SET.has(name);
}

/** The kernel events' handler lists; other names (hosts', packages') are added by name. */
export type HandlerLists = { [K in KernelEventName]: SubscribedHandler<EventOf<K>, ResultOf<K>>[] } & Record<
	string,
	unknown[] | undefined
>;

/** Same list, element by element (pi sameMessages): detects in-place edits of a context list. */
export function sameMessages(left: readonly AgentMessage[], right: readonly AgentMessage[]): boolean {
	return left.length === right.length && left.every((message, index) => message === right[index]);
}

/**
 * P98: what a tool_call or before_tool_execution handler returned, checked: nothing, or an object
 * whose `block` is a boolean, `reason` a string and `terminate` a boolean when present. Anything
 * else throws, and the tool batch fails that call instead of running it on a verdict it cannot read.
 */
export function checkedVerdict(
	event: "tool_call" | "before_tool_execution",
	result: unknown,
): { block?: boolean; reason?: string; terminate?: boolean } | undefined {
	if (result === undefined || result === null) return undefined;
	const verdict = result as { block?: unknown; reason?: unknown; terminate?: unknown };
	const valid =
		typeof result === "object" &&
		!Array.isArray(result) &&
		(verdict.block === undefined || typeof verdict.block === "boolean") &&
		(verdict.reason === undefined || typeof verdict.reason === "string") &&
		(verdict.terminate === undefined || typeof verdict.terminate === "boolean");
	if (!valid) throw new TauError("invalid_extension", `A ${event} handler returned an invalid result`);
	return verdict as { block?: boolean; reason?: string; terminate?: boolean };
}
