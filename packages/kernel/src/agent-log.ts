// What the agent does over a session log that has only part of AgentLog (P113, agent-parts.ts): refuse
// the entry that needs a missing member, keep no note of a model change, and recover an interrupted
// batch from `messages`. The results an interrupted batch owes are shared with the standard log
// (P85; session-coordinator.ts walks its raw branch, so a context edit hiding a result never has it
// written twice). Nothing here imports that log: a composition with its own bundles none of it.
import type { AgentLog } from "./agent-parts.ts";
import { SessionError, TauError } from "./errors.ts";
import type { LoopCommitLog } from "./loop-commit.ts";
import { type AgentMessage, type ToolResultMessage, toolCallsOf } from "./messages.ts";
import type { UsageEntryInput } from "./session.ts";

/** What an entry gets when the agent's session log lacks the optional member behind it. */
export function unsupportedByLog(member: keyof AgentLog): TauError {
	return new TauError("unsupported", `This agent's session log has no ${member} (AgentLog)`);
}

/** The log with the optional members an entry needs, or TauError("unsupported") naming the one it lacks. */
export function logWith<K extends keyof AgentLog>(
	log: AgentLog,
	...members: K[]
): AgentLog & Required<Pick<AgentLog, K>> {
	for (const member of members) if (!log[member]) throw unsupportedByLog(member);
	return log as AgentLog & Required<Pick<AgentLog, K>>;
}

/**
 * record() with its confirmation guaranteed: `onRecorded` runs exactly once for a stored message. A log
 * calls it itself when what follows the write can still fail (the standard log refreshes its projection:
 * stored, though record() rejects, P82); for a log that resolved without calling it, the agent does.
 */
export function recordConfirmed(
	log: LoopCommitLog,
	message: AgentMessage,
	onRecorded?: () => void,
	ending?: boolean,
): Promise<string> {
	if (!onRecorded) return log.record(message, undefined, ending);
	let confirmed = false;
	const confirm = (): void => {
		if (confirmed) return;
		confirmed = true;
		onRecorded();
	};
	return log.record(message, confirm, ending).then((entryId) => {
		confirm();
		return entryId;
	});
}

/**
 * A model or thinking-level change as the log's own note, written without waiting. A log without
 * entries or background writes keeps none: the switch is the caller's request, and it took effect.
 */
export function noteChange(log: AgentLog, draft: Parameters<NonNullable<AgentLog["appendEntry"]>>[0]): void {
	if (log.appendEntry && log.background) log.background(log.appendEntry(draft));
}

/** Agent.setLabel: the target is looked up once every queued write landed; an empty label clears it. */
export async function labelEntry(log: AgentLog, entryId: string, label: string | undefined): Promise<void> {
	const target = logWith(log, "sessionManager", "appendEntry");
	await target.flushWrites();
	if (!target.sessionManager().getEntry(entryId)) throw new SessionError("not_found", `Entry ${entryId} not found`);
	await target.appendEntry({ type: "label", targetId: entryId, label: label?.trim() || undefined });
}

/** Agent.appendUsage: a `usage` entry (P73, D73), written as given after every queued write. */
export async function usageEntry(log: AgentLog, entry: UsageEntryInput): Promise<void> {
	const { kind, provider, model, usage, note } = entry;
	await logWith(log, "appendEntry").appendEntry({
		type: "usage",
		kind,
		provider,
		model,
		usage,
		...(note !== undefined ? { note } : {}),
	});
}

/**
 * Error results for the tool calls of the branch's last assistant turn that have none. `newestFirst`
 * walks the branch from its end: only the final batch can be interrupted, so the walk ends at that turn.
 */
export function missingToolResults(newestFirst: Iterable<AgentMessage>): ToolResultMessage[] {
	const seen = new Set<string>();
	const missing: ToolResultMessage[] = [];
	for (const message of newestFirst) {
		if (message.role === "toolResult") {
			seen.add(message.toolCallId);
			continue;
		}
		if (message.role === "system" || message.role === "custom") continue;
		if (message.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted") break;
		for (const call of toolCallsOf(message)) {
			if (seen.has(call.id)) continue;
			seen.add(call.id);
			missing.push({
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [
					{
						type: "text",
						text: "Execution status unknown after interruption. Check for side effects before retrying.",
					},
				],
				isError: true,
				timestamp: Date.now(),
			});
		}
		break;
	}
	return missing;
}

/** Recovery over a log without recoverInterruptedBatch: the results the last batch in `messages` lacks. */
export async function recoverFromMessages(log: AgentLog): Promise<void> {
	await log.flushWrites();
	for (const message of missingToolResults([...log.messages].reverse())) await log.record(message);
}
