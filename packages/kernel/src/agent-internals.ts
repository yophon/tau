// What the modules split out of agent.ts read from an Agent (P51; P50 split them out with one
// adapter each). Agent builds one object of getters and forwarding methods over its private state,
// so nothing here is part of Agent's public surface; each module takes a Pick of it. P113: moving the
// leaf is the session log's (AgentLog.moveLeaf), so what is left is what the tool set reads.
import type { ExtensionRegistry } from "./extensions.ts";
import type { SessionEntry } from "./session.ts";
import type { Tool } from "./tools.ts";

/** Agent state and methods the split-out modules use, read live. */
export interface AgentInternals {
	/** The branch's entries: the transcript a restore reads (none from a log without activePath, P113). */
	readonly activePath: readonly SessionEntry[];
	/** Tools the agent was created with; extension tools override them by name (pi). */
	readonly baseTools: Tool[];
	readonly extensions: ExtensionRegistry | undefined;
}
