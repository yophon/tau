/**
 * The approval step as an extension (P75, D75; until then the kernel's tool preflight: P15,
 * P26b, P35, P37a, P53c). createToolPermissions hooks `before_tool_execution` — after every
 * tool_call handler has rewritten and voted and the arguments validated — and decides as the
 * kernel did, line for line: the policy's deny, the hooks' votes (an "allow" skips risk-based
 * asks but not an ask rule; an "ask" forces one), a policy that refuses to ask (ci), then the
 * host's `ask`, else ctx.ui.confirm, else a denial; an abort while waiting denies. Every
 * denial text is the kernel's, so the model reads the same tool results. A `context_with_system`
 * handler takes whole-tool-denied tools off each request's declarations.
 *
 * P117: `ask` also gets the call's abort signal, so a host can take back a prompt nobody will
 * answer; a call cancelled while it waits reads "approval cancelled", apart from the user's "no"
 * ("approval declined"). Where nobody can be asked the denial says what the host can change.
 *
 * P98 (docs/archive/2026-12-15/microkernel.md §5): guards only restrict and the host names the one source that may
 * loosen (`allowVotesFrom`, createPermissionVoter). Run by an ancestor for a descendant's call
 * (`event.inherited`), the step denies what its policy denies and hands what it would ask to the
 * descendant's own step; inheritedApprovalGate denies it when the descendant has none.
 */

// P77b: ctx.ui is typed by the host-ext declaration merge (types only).
import type {} from "@yophon/tau-host-ext/ui";
import type {
	AgentMessage,
	BeforeToolExecutionEvent,
	Extension,
	ExtensionContext,
	TauAbortSignal,
	ToolCallEvent,
} from "@yophon/tau-kernel";
import type { ApprovalRequest, ToolPolicy } from "./types.ts";

/** P98: who voted "allow" on a call — a host's voter, or `ANYONE` for the open votePermission. */
const ANYONE: object = Object.freeze({});
const askVotes = new WeakSet<ToolCallEvent>();
const allowVotes = new WeakMap<ToolCallEvent, Set<object>>();

function recordVote(call: ToolCallEvent, decision: "allow" | "ask", voter: object): void {
	if (decision === "ask") {
		askVotes.add(call);
		return;
	}
	const voters = allowVotes.get(call) ?? new Set<object>();
	voters.add(voter);
	allowVotes.set(call, voters);
}

/**
 * A tool_call handler's say on the approval step (P35, Claude Code's PreToolUse
 * permissionDecision; was the kernel's ToolCallEventResult.permission): "allow" runs the call
 * without asking where the policy would ask, "ask" asks where it would allow. The policy's own
 * denials (read-only mode, deny rules) still deny. Across handlers "ask" wins over "allow".
 * P98: anyone may vote "ask". Only the voter's own vote, explicitly trusted by the host,
 * can relax an approval. Open "allow" votes remain visible to permissionVote for diagnostics.
 */
export function votePermission(call: ToolCallEvent, decision: "allow" | "ask"): void {
	recordVote(call, decision, ANYONE);
}

/** The vote the tool_call handlers left on `call`, if any ("ask" wins). */
export function permissionVote(call: ToolCallEvent): "allow" | "ask" | undefined {
	if (askVotes.has(call)) return "ask";
	return (allowVotes.get(call)?.size ?? 0) > 0 ? "allow" : undefined;
}

/**
 * P98: the one source a host trusts to loosen its approval step (createPermissionVoter). The host
 * hands it to the code that may vote "allow" (the CLI's PreToolUse hooks) and to createToolPermissions
 * as `allowVotesFrom`; an extension that only has votePermission can still ask, never allow.
 */
export interface PermissionVoter {
	vote(call: ToolCallEvent, decision: "allow" | "ask"): void;
}

/** A fresh voter: its "allow" votes count only where an approval step names it in `allowVotesFrom` (P98). */
export function createPermissionVoter(): PermissionVoter {
	const voter: PermissionVoter = {
		vote: (call, decision) => recordVote(call, decision, voter),
	};
	return Object.freeze(voter);
}

/** The vote an approval step reads: "ask" from anyone, "allow" only from the trusted voter when it names one. */
function trustedVote(call: ToolCallEvent, from: PermissionVoter | undefined): "allow" | "ask" | undefined {
	if (askVotes.has(call)) return "ask";
	const voters = allowVotes.get(call);
	if (!voters) return undefined;
	return from && voters.has(from) ? "allow" : undefined;
}

/**
 * P98: approvals an ancestor's policy asked for on a descendant's call (an inherited
 * before_tool_execution). The descendant's own approval step takes them up and asks; without
 * one, inheritedApprovalGate denies the call. Keyed by the call's tool_call event.
 */
const deferredAsks = new WeakMap<ToolCallEvent, string[]>();

/**
 * P98: the last before_tool_execution handler of a child whose parent has an approval step
 * (@yophon/tau-ext-subagents adds it after the host's child extensions): a call an ancestor's policy
 * wanted approved, that no approval step of the child's own took up, is denied — never run unasked.
 */
export function inheritedApprovalGate(): Extension {
	return (api) => {
		api.on("before_tool_execution", (event) => {
			if (event.inherited) return undefined;
			const pending = deferredAsks.get(event.call);
			if (!pending) return undefined;
			deferredAsks.delete(event.call);
			return {
				block: true,
				reason: `Denied by policy: approval required (${pending[0]}), but no approval handler is available`,
			};
		});
	};
}

/**
 * The host's approval UI. `signal` is the call's abort signal (P117): once it fires the call is
 * already settled as cancelled and the answer is ignored, so the host closes its prompt.
 */
export type ApprovalHandler = (request: ApprovalRequest, signal?: TauAbortSignal) => Promise<boolean>;

/**
 * Ends the denial where a call needs approval and nobody can be asked (P117). The model reads it
 * and so does the developer whose embedding has no approval UI yet: it names the three ways out.
 */
const NO_HANDLER_ADVICE =
	"Only the host can change this: give the approval step an ask handler, declare what the tool changes (effects), or use a more permissive mode.";

export interface ToolPermissionsOptions {
	/** The policy; a function is read on every call (a host that swaps policies, e.g. per session). */
	policy: ToolPolicy | ((ctx: ExtensionContext) => ToolPolicy);
	/**
	 * Asks the user (the host's approval UI). Absent: ctx.ui.confirm with the wording the
	 * kernel used; with neither, a call that needs approval is denied — never silently allowed.
	 * P117: the second argument is the call's abort signal, to close a prompt left open.
	 */
	ask?: ApprovalHandler;
	/** Put on every request this agent makes (a subagent's label; a child that outlives the parent's run). */
	marks?: { subagent?: string; detached?: boolean };
	/**
	 * P98: the only source whose "allow" votes skip this step's risk-based asks (createPermissionVoter).
	 * Absent: no vote can bypass a risk-based approval.
	 */
	allowVotesFrom?: PermissionVoter;
}

/** The approval step: before_tool_execution decides and asks; context_with_system drops whole-tool-denied declarations. */
export function createToolPermissions(options: ToolPermissionsOptions): Extension {
	const policyNow = (ctx: ExtensionContext): ToolPolicy =>
		typeof options.policy === "function" ? options.policy(ctx) : options.policy;
	const marks = {
		...(options.marks?.subagent !== undefined ? { subagent: options.marks.subagent } : {}),
		...(options.marks?.detached ? { detached: true } : {}),
	};
	return (api) => {
		api.on("before_tool_execution", async (event, ctx) => {
			const reason = await decide(policyNow(ctx), event, ctx, options.ask, marks, options.allowVotesFrom);
			return reason === undefined ? undefined : { block: true, reason };
		});
		// context_with_system: plain context handlers never see the system messages that declare tools.
		api.on("context_with_system", (event, ctx) => {
			const policy = policyNow(ctx);
			if (!policy.deniesTool) return undefined;
			const messages = withoutDeniedDeclarations(event.messages, (name) => policy.deniesTool?.(name) === true);
			return messages === event.messages ? undefined : { messages };
		});
	};
}

/** The denial text for a call, or undefined when it may run. */
async function decide(
	policy: ToolPolicy,
	event: BeforeToolExecutionEvent,
	ctx: ExtensionContext,
	ask: ApprovalHandler | undefined,
	marks: { subagent?: string; detached?: boolean },
	allowVotesFrom: PermissionVoter | undefined,
): Promise<string | undefined> {
	const cwd = ctx.capabilities?.fs?.cwd;
	const args = event.input as Record<string, unknown>;
	const decision = policy.assess({
		toolName: event.toolName,
		args,
		...(event.tool.effects ? { effects: event.tool.effects } : {}),
		toolCallId: event.toolCallId,
		...(cwd !== undefined ? { cwd } : {}),
	});
	const ownRiskText = decision.reason ?? decision.riskText ?? `${decision.risk}-risk tool call`;
	if (decision.action === "deny") return `Denied by policy: ${ownRiskText}`;
	// A hook's "allow" skips risk-based approvals but not an ask rule (Claude Code, P37a).
	const vote = trustedVote(event.call, allowVotesFrom);
	const askRule = decision.rule?.kind === "ask";
	const ownAsk = askRule || (vote === undefined ? decision.action === "ask" : vote === "ask");
	// P98: an ancestor's policy on a descendant's call only restricts. Its denials stand; an approval it
	// wants is left to the descendant's own step (with its marks), which no "allow" vote can skip.
	if (event.inherited) {
		if (!ownAsk) return undefined;
		const refusal = policy.deniesAsks?.();
		if (refusal !== undefined) return `Denied by policy: approval required (${ownRiskText}), and ${refusal}`;
		deferredAsks.set(event.call, [...(deferredAsks.get(event.call) ?? []), ownRiskText]);
		return undefined;
	}
	const inherited = deferredAsks.get(event.call);
	deferredAsks.delete(event.call);
	const asks = ownAsk || inherited !== undefined;
	if (!asks) return undefined;
	const riskText = ownAsk ? ownRiskText : (inherited?.[0] ?? ownRiskText);
	// P53c (yo-agent's ci, Claude Code's dontAsk): a policy may refuse to ask; what would ask is denied.
	const refusal = policy.deniesAsks?.();
	if (refusal !== undefined) return `Denied by policy: approval required (${riskText}), and ${refusal}`;
	const handler = ask ?? uiApprovalHandler(ctx);
	if (!handler) {
		return `Denied by policy: approval required (${riskText}), but no approval handler is available. ${NO_HANDLER_ADVICE}`;
	}
	const request: ApprovalRequest = {
		toolCallId: event.toolCallId,
		toolName: event.toolName,
		args,
		...(event.tool.effects ? { effects: event.tool.effects } : {}),
		risk: decision.risk,
		reason: ownAsk ? decision.reason : (decision.reason ?? riskText),
		...(decision.rule ? { rule: decision.rule } : {}),
		...(decision.protectedPath ? { protectedPath: decision.protectedPath } : {}),
		...(event.parentToolCallId !== undefined ? { parentToolCallId: event.parentToolCallId } : {}),
		...marks,
	};
	let answer: ApprovalAnswer;
	try {
		answer = await awaitApproval(handler, request, event.signal);
	} catch (cause) {
		return `Denied by policy: approval failed (${cause instanceof Error ? cause.message : String(cause)})`;
	}
	if (answer === "approved") return undefined;
	// P117: nobody said no to a cancelled call — it was aborted before an answer came.
	return answer === "cancelled"
		? `Denied by policy: approval cancelled (${riskText})`
		: `Denied by policy: approval declined (${riskText})`;
}

/** The approval prompt over ctx.ui; no UI means no handler (an ask is denied). An abort closes the question. */
function uiApprovalHandler(ctx: ExtensionContext): ApprovalHandler | undefined {
	const ui = ctx.ui;
	if (!ui) return undefined;
	return (request, signal) => {
		const summary = JSON.stringify(request.args) ?? "{}";
		const detail = summary.length > 400 ? `${summary.slice(0, 400)}…` : summary;
		return ui.confirm(
			`Allow ${request.toolName}? (${request.risk} risk${request.parentToolCallId === undefined ? "" : ", called by another tool"})`,
			request.reason ? `${request.reason}\n${detail}` : detail,
			signal ? { signal } : undefined,
		);
	};
}

/** How an approval ended: the user's yes or no, or the call's abort before either (P117). */
type ApprovalAnswer = "approved" | "declined" | "cancelled";

/**
 * Wait for an approval decision. An abort — before asking, while the handler runs or while it
 * waits — cancels: the handler has the signal to close its prompt, and whatever it answers
 * afterwards is ignored.
 */
function awaitApproval(
	handler: ApprovalHandler,
	request: ApprovalRequest,
	signal: TauAbortSignal | undefined,
): Promise<ApprovalAnswer> {
	const answered = (approved: boolean): ApprovalAnswer => (approved ? "approved" : "declined");
	if (signal?.aborted) return Promise.resolve("cancelled");
	const decision = handler(request, signal);
	if (!signal) return decision.then(answered);
	return new Promise<ApprovalAnswer>((resolve, reject) => {
		let settled = false;
		const onAbort = (): void => {
			if (settled) return;
			settled = true;
			resolve("cancelled");
		};
		// Subscribed either way: a handler that failed because of the abort has its rejection taken here.
		decision.then(
			(value) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", onAbort);
				resolve(answered(value));
			},
			(cause) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", onAbort);
				reject(cause);
			},
		);
		// Aborted inside the handler's own call: no event will follow.
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
	});
}

/** Each system message's tool declarations without the denied tools (as the kernel hides `hidden` tools). */
function withoutDeniedDeclarations(messages: AgentMessage[], denied: (name: string) => boolean): AgentMessage[] {
	let changed = false;
	const next = messages.map((message) => {
		if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved)) return message;
		const { toolsAdded, toolsRemoved, ...rest } = message;
		const added = toolsAdded?.filter((tool) => !denied(tool.name)) ?? [];
		const removed = toolsRemoved?.filter((tool) => !denied(tool.name)) ?? [];
		if (added.length === (toolsAdded?.length ?? 0) && removed.length === (toolsRemoved?.length ?? 0)) return message;
		changed = true;
		return {
			...rest,
			...(added.length > 0 ? { toolsAdded: added } : {}),
			...(removed.length > 0 ? { toolsRemoved: removed } : {}),
		};
	});
	return changed ? next : messages;
}
