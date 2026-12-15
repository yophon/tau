// The approval prompt: how this host asks the user before a tool call that needs permission runs.
import type { ApprovalHandler } from "@yophon/tau-permissions";
import type { Terminal } from "./terminal.ts";

// #region ask
/**
 * The approval step calls this for each tool call its policy wants confirmed, one call at a time.
 * Resolve true to let the call run. Resolve false and the tool does not run: the model receives an
 * error result that says the call was declined.
 */
export function createAsk(terminal: Terminal): ApprovalHandler {
	return async (request, signal) => {
		// The request names the tool, its arguments and the risk the policy assessed.
		const call = `${request.toolName}(${JSON.stringify(request.args)})`;
		// `signal` fires when the run is cancelled while the question is open. The call is then already
		// settled as cancelled and the answer is ignored, so take the question back: a prompt left open
		// would swallow the next line the user types.
		const answer = await terminal.readLine(`[approval] Allow ${call}? ${request.risk} risk (y/n) `, signal);
		if (signal?.aborted) {
			terminal.line("[approval] question withdrawn");
			return false;
		}
		return answer?.trim().toLowerCase() === "y";
	};
}
// #endregion
