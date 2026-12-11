/**
 * The approval step as an extension (P75, D75; until then the kernel's tool preflight: P15,
 * P26b, P35, P37a, P53c). createToolPermissions hooks `before_tool_execution` — after every
 * tool_call handler has rewritten and voted and the arguments validated — and decides as the
 * kernel did, line for line: the policy's deny, the hooks' votes (an "allow" skips risk-based
 * asks but not an ask rule; an "ask" forces one), a policy that refuses to ask (ci), then the
 * host's `ask`, else ctx.ui.confirm, else a denial; an abort while waiting denies. Every
 * denial text is the kernel's, so the model reads the same tool results. A `context_with_system`
 * handler takes whole-tool-denied tools off each request's declarations.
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

const votes = new WeakMap<ToolCallEvent, "allow" | "ask">();

/**
 * A tool_call handler's say on the approval step (P35, Claude Code's PreToolUse
 * permissionDecision; was the kernel's ToolCallEventResult.permission): "allow" runs the call
 * without asking where the policy would ask, "ask" asks where it would allow. The policy's own
 * denials (read-only mode, deny rules) still deny. Across handlers "ask" wins over "allow".
 */
export function votePermission(call: ToolCallEvent, decision: "allow" | "ask"): void {
	if (decision === "ask" || votes.get(call) === undefined) votes.set(call, decision);
}

/** The vote the tool_call handlers left on `call`, if any. */
export function permissionVote(call: ToolCallEvent): "allow" | "ask" | undefined {
	return votes.get(call);
}

export interface ToolPermissionsOptions {
	/** The policy; a function is read on every call (a host that swaps policies, e.g. per session). */
	policy: ToolPolicy | (() => ToolPolicy);
	/**
	 * Asks the user (the host's approval UI). Absent: ctx.ui.confirm with the wording the
	 * kernel used; with neither, a call that needs approval is denied — never silently allowed.
	 */
	ask?: (request: ApprovalRequest) => Promise<boolean>;
	/** Put on every request this agent makes (a subagent's label; a child that outlives the parent's run). */
	marks?: { subagent?: string; detached?: boolean };
}

/** The approval step: before_tool_execution decides and asks; context_with_system drops whole-tool-denied declarations. */
export function createToolPermissions(options: ToolPermissionsOptions): Extension {
	const policyNow = (): ToolPolicy => (typeof options.policy === "function" ? options.policy() : options.policy);
	const marks = {
		...(options.marks?.subagent !== undefined ? { subagent: options.marks.subagent } : {}),
		...(options.marks?.detached ? { detached: true } : {}),
	};
	return (api) => {
		api.on("before_tool_execution", async (event, ctx) => {
			const reason = await decide(policyNow(), event, ctx, options.ask, marks);
			return reason === undefined ? undefined : { block: true, reason };
		});
		// context_with_system: plain context handlers never see the system messages that declare tools.
		api.on("context_with_system", (event) => {
			const policy = policyNow();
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
	ask: ((request: ApprovalRequest) => Promise<boolean>) | undefined,
	marks: { subagent?: string; detached?: boolean },
): Promise<string | undefined> {
	const cwd = ctx.capabilities?.fs?.cwd;
	const args = event.input as Record<string, unknown>;
	const decision = policy.assess({
		toolName: event.toolName,
		args,
		declaredRisk: event.tool.risk,
		toolCallId: event.toolCallId,
		...(cwd !== undefined ? { cwd } : {}),
	});
	const riskText = decision.reason ?? decision.riskText ?? `${decision.risk}-risk tool call`;
	if (decision.action === "deny") return `Denied by policy: ${riskText}`;
	// A hook's "allow" skips risk-based approvals but not an ask rule (Claude Code, P37a).
	const vote = votes.get(event.call);
	const askRule = decision.rule?.kind === "ask";
	const asks = askRule || (vote === undefined ? decision.action === "ask" : vote === "ask");
	if (!asks) return undefined;
	// P53c (yo-agent's ci, Claude Code's dontAsk): a policy may refuse to ask; what would ask is denied.
	const refusal = policy.deniesAsks?.();
	if (refusal !== undefined) return `Denied by policy: approval required (${riskText}), and ${refusal}`;
	const handler = ask ?? uiApprovalHandler(ctx);
	if (!handler) return `Denied by policy: approval required (${riskText}), but no approval handler is available`;
	const request: ApprovalRequest = {
		toolCallId: event.toolCallId,
		toolName: event.toolName,
		args,
		risk: decision.risk,
		reason: decision.reason,
		...(decision.rule ? { rule: decision.rule } : {}),
		...(decision.protectedPath ? { protectedPath: decision.protectedPath } : {}),
		...(event.parentToolCallId !== undefined ? { parentToolCallId: event.parentToolCallId } : {}),
		...marks,
	};
	let approved: boolean;
	try {
		approved = await awaitApproval(handler, request, event.signal);
	} catch (cause) {
		return `Denied by policy: approval failed (${cause instanceof Error ? cause.message : String(cause)})`;
	}
	return approved ? undefined : `Denied by policy: approval declined (${riskText})`;
}

/** The approval prompt over ctx.ui; no UI means no handler (an ask is denied). */
function uiApprovalHandler(ctx: ExtensionContext): ((request: ApprovalRequest) => Promise<boolean>) | undefined {
	const ui = ctx.ui;
	if (!ui) return undefined;
	return (request) => {
		const summary = JSON.stringify(request.args) ?? "{}";
		const detail = summary.length > 400 ? `${summary.slice(0, 400)}…` : summary;
		return ui.confirm(
			`Allow ${request.toolName}? (${request.risk} risk${request.parentToolCallId === undefined ? "" : ", called by another tool"})`,
			request.reason ? `${request.reason}\n${detail}` : detail,
		);
	};
}

/** Wait for an approval decision; an abort while waiting counts as a rejection. */
function awaitApproval(
	handler: (request: ApprovalRequest) => Promise<boolean>,
	request: ApprovalRequest,
	signal: TauAbortSignal | undefined,
): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false);
	const decision = handler(request);
	if (!signal) return decision;
	return new Promise<boolean>((resolve, reject) => {
		let settled = false;
		const onAbort = (): void => {
			if (settled) return;
			settled = true;
			resolve(false);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		decision.then(
			(value) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(cause) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", onAbort);
				reject(cause);
			},
		);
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
