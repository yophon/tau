# Approvals

Approval decides whether a tool call from the model runs directly, asks the user first, or is denied. This page explains how the host installs approval, how to implement the function that asks the user, how a call is judged under each permission mode, and what the model sees when a call is denied.

First, the defaults:

- **An `Agent` constructed on its own has no approval.** The kernel has no notion of permissions: it only checks that the tool exists and the arguments are valid, and every call that passes runs without asking.
- **The [standard assembly](standard-assembly.md) includes approval by default**, in the `supervised` permission mode: low-risk calls run directly, and everything else asks first.
- Approval is an extension in the `@yophon/tau-permissions` package, and you can also install it on an `Agent` yourself.

The least effort is to use the standard assembly and give it `ask`, the function that asks the user. The notes assistant example (`examples/embed/assistant.ts`) does exactly this:

```ts
const assembly = createAssembly({ permissions: { ask: createAsk(terminal) } });
await assembly.load([]);
const agent = assembly.createAgent({ platform, model, transport, tools });
```

Run `node examples/embed/main.ts` to see it in action. In this demo, a script provides both the model and the user's key presses, so you do not type anything: when the model wants to delete a note, a question appears first. The scripted user answers `n` the first time, so the tool does not run and the model reads the reason for the denial; the second time the user answers `y` and the tool runs.

```text
== 3. Approval: the user says no ==
> Delete the dentist note.
[tool] delete_note({"id":"n2"})
[approval] Allow delete_note({"id":"n2"})? high risk (y/n) n
[tool error] Denied by policy: approval declined (high-risk tool call in supervised mode)
I left the note alone. The tool call came back with: "Denied by policy: approval declined (high-risk tool call in supervised mode)"

== 4. Approval: the user says yes ==
> On second thought, do delete it.
[tool] delete_note({"id":"n2"})
[approval] Allow delete_note({"id":"n2"})? high risk (y/n) y
[tool result] Deleted n2.
Done, the dentist note is gone.
```

In the example, `delete_note` declares `risk: "high"`, so it asks; `list_notes` declares `risk: "low"`, so it runs directly.

## `ask`: the function that asks the user

Calls that need confirmation go to the `ask` function the host provides. Its type is `ApprovalHandler`:

<!-- excerpt: packages/permissions/src/extension.ts -->
```ts
export type ApprovalHandler = (request: ApprovalRequest, signal?: TauAbortSignal) => Promise<boolean>;
```

The two types come from two packages: `ApprovalHandler` (and `ApprovalRequest`, described below) from `@yophon/tau-permissions`, and `TauAbortSignal` from `@yophon/tau-kernel`. Both are types only, so `import type` is enough.

The notes assistant asks with a line of text in the terminal:

<!-- snippet: examples/embed/approval.ts#ask -->
```ts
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
```

**Return value.** Return `true` to allow the call, and the tool runs as usual. When you return `false`, the tool does not run; the model receives an error result saying the call was declined, the run continues, and the model can try another approach or explain to the user. If `ask` throws, the call is treated as declined.

**One question at a time.** When the model sends several calls that need confirmation in one reply, the kernel checks them one by one, so `ask` is never called twice at the same time and you do not need your own queue.

**Fields of `request`:**

| Field | Meaning |
|---|---|
| `toolCallId` | The id of this call, the same as `toolCall.id` in the `tool_start` and `tool_result` events |
| `toolName` | The tool name |
| `args` | The call's arguments, already validated and already rewritten by extensions. It is read-only |
| `risk` | The risk the policy assessed: `"low"`, `"medium"` or `"high"` |
| `reason` | Optional. The specific reason confirmation is needed, such as which rule matched or which protected path was touched. It is absent when the question is asked only because of the risk level |
| `rule` | Optional. The rule that forced the question: `{ kind, text, source? }` |
| `protectedPath` | Optional. The protected path a write operation touched. In this case you should not offer an "always allow" option |
| `parentToolCallId` | Optional. When this call was started by another tool (not directly by the model), the id of the call that started it |
| `subagent` | Optional. When the call comes from a subagent, the name of the definition that subagent uses (for example `worker`), not the instance name it was given when dispatched |
| `detached` | Optional. The call comes from a subagent that is still running after the main run has ended |

**`signal`: taking the question back.** If the user cancels the run while the question is still open, `signal` fires. At that point the call has already been treated as cancelled, and whatever `ask` returns afterwards is ignored. The host should close the question when `signal` fires; otherwise it stays on screen, and in a terminal it also swallows the next line the user types.

`signal` has the type `TauAbortSignal`: it has the same shape as the standard `AbortSignal` but is not guaranteed to be an instance of it, so you cannot pass it directly to APIs such as Node.js `readline.question(…, { signal })`. Listen to it yourself:

```ts
const ask: ApprovalHandler = (request, signal) =>
	new Promise((resolve) => {
		const dialog = openDialog(request, resolve);
		signal?.addEventListener("abort", () => dialog.close(), { once: true });
	});
```

Here `openDialog()` stands for a function in your own UI, not something tau provides: it shows the question and calls its second argument with `true` or `false` when the user clicks "Allow" or "Deny". After `signal` fires, you only need to close the question; it does not matter whether this Promise settles afterwards, because the call has already been treated as cancelled. For the notes assistant's terminal implementation, see `examples/embed/terminal.ts`.

## Installing approval yourself

Without the standard assembly, put the approval extension in a registry and give it to the `Agent`. A **registry** (`ExtensionRegistry`) holds everything a set of extensions registered. `Agent` and `ExtensionRegistry` come from `@yophon/tau-kernel`; `createToolPermissions` and `createDefaultPolicy` (used below) come from `@yophon/tau-permissions`.

The snippet below comes from `examples/embed/approvals-policy.ts`. In it, `policy` is a policy object (the simplest is `createDefaultPolicy()`, covered in the next section), `handler` is an `ask` function like the one in the previous section, `tools` is your array of tools, and `calls` are the calls the model makes in the example's script:

<!-- snippet: examples/embed/approvals-policy.ts#install -->
```ts
// The approval step is an extension. It decides in `before_tool_execution`, the last event before
// a call runs, so register it after extensions that rewrite or block calls.
const registry = await ExtensionRegistry.load([createToolPermissions({ policy, ask: handler })], { strict: true });
const agent = new Agent({
	model: { id: "scripted" },
	transport: scriptedTransport([{ toolCalls: calls }, "Done."]),
	tools,
	extensions: registry,
});
```

Options of `createToolPermissions(options)`:

| Option | Meaning |
|---|---|
| `policy` | Required. The policy, which decides whether each call is allowed, asked about or denied. It can also be a function `(ctx) => policy`, read on every call |
| `ask` | The function that asks the user. For what happens without it, see [When there is nobody to ask](#when-there-is-nobody-to-ask) |
| `allowVotesFrom` | Which source of extensions may relax "ask" to "allow"; see [Votes from extensions](#votes-from-extensions). Without it, no extension can relax a decision |
| `marks` | Marks (`subagent`, `detached`) added to every approval request this agent sends, for use by subagents |

Install it after extensions that rewrite or block tool calls. Approval decides at the last step before a call runs, so it sees the final arguments.

## How a call is judged

The default policy is created by `createDefaultPolicy()`. It judges a call in three steps:

1. **Determine the risk.**
2. **Check the rules**: if a rule matches, the rule decides.
3. **If no rule matches, decide by permission mode and risk.**

### Where risk comes from

| Call | Risk |
|---|---|
| `read`, `grep`, `find`, `ls`, `listDir` | Low |
| `write`, `edit`, `apply_patch` | Medium; high when the target is a protected path (`.git`, `.ssh`, `.env*` and others) |
| `bash`, `powershell` | Medium; high when the command matches a dangerous pattern (`rm -rf`, `sudo`, `git push --force` and others) |
| Other tools, including yours | The `risk` declared on the tool; medium if none is declared |

So how your tool is treated depends on the `risk` you write on it; see [Custom tools](tools.md#risk-markers) for how. The first three rows are recognized by tool name and correspond to the tools in `@yophon/tau-tools`. For the full list of protected paths and dangerous commands, see the [CLI permissions page](../cli/permissions.md#protected-paths-and-dangerous-commands).

### Permission modes and risk

A permission mode expresses how much the host trusts the agent. There are six, from strictest to most permissive. When no rule matches:

| Permission mode | Low risk | Medium risk | High risk | Notes |
|---|---|---|---|---|
| `read-only` | Allow | Deny | Deny | Read only |
| `supervised` | Allow | Ask | Ask | The default mode |
| `ci` | Allow | Deny | Deny | For unattended runs: anything that would ask is denied, and `ask` is never called. File edits inside the working directory are allowed directly, under the same conditions as `accept-edits` |
| `accept-edits` | Allow | Ask | Ask | Like `supervised`, but file edits inside the working directory (`write`, `edit`, `apply_patch`, `memory_write`) are allowed directly. Edits outside the directory still ask; edits to protected paths are high risk and still ask even inside the directory |
| `autonomous` | Allow | Allow | Ask | Only high-risk calls ask |
| `bypass` | Allow | Allow | Allow | No approval by risk. `deny` and `ask` rules still apply |

`resolvePolicyAction(mode, risk)`, exported by the permissions package, returns the base result of this table: allow, ask or deny. For `ci` it returns ask, and the policy then turns every ask into deny, so the table shows the final result.

The "working directory" in `accept-edits` and `ci` is `AgentOptions.capabilities.fs.cwd`. Without a file system capability, only relative paths that do not escape with `..` count as inside the directory.

The policy object keeps its own permission mode, which you can switch during a run; the change applies from the next tool call:

<!-- snippet: examples/embed/approvals-policy.ts#modes -->
```ts
// The default policy starts in "supervised". It keeps its mode, and setMode() applies from the next call.
const policy = createDefaultPolicy();
answers.push(true, false);
await run("supervised: the user allows the email and declines the deletion", policy, all, ask);

policy.setMode("read-only");
await run("read-only: nothing is asked", policy, all, ask);

policy.setMode("autonomous");
answers.push(true);
await run("autonomous: only the high-risk call asks", policy, all, ask);

// "ci" is for unattended runs: whatever would ask is denied instead.
policy.setMode("ci");
await run("ci: nothing is asked", policy, all, ask);
```

`run()` is a helper in the example: it installs approval with the given policy, has the model call `list_inbox` (low risk), `send_email` (no declared risk) and `delete_mailbox` (high risk) in turn, and prints every question and the result of every call:

```text
supervised: the user allows the email and declines the deletion
  ask: send_email({"to":"ada@example.com"}), medium risk
  ask: delete_mailbox({}), high risk
  list_inbox: list_inbox ran
  send_email: send_email ran
  delete_mailbox: Denied by policy: approval declined (high-risk tool call in supervised mode)

read-only: nothing is asked
  list_inbox: list_inbox ran
  send_email: Denied by policy: medium-risk tool call in read-only mode
  delete_mailbox: Denied by policy: high-risk tool call in read-only mode

autonomous: only the high-risk call asks
  ask: delete_mailbox({}), high risk
  list_inbox: list_inbox ran
  send_email: send_email ran
  delete_mailbox: delete_mailbox ran

ci: nothing is asked
  list_inbox: list_inbox ran
  send_email: Denied by policy: approval required (medium-risk tool call in ci mode), and ci mode never asks
  delete_mailbox: Denied by policy: approval required (high-risk tool call in ci mode), and ci mode never asks
```

Options of `createDefaultPolicy(options)`:

| Option | Meaning |
|---|---|
| `mode` | The starting permission mode, `"supervised"` by default |
| `rules` | A function that returns rules, called on every judgment; see the next section |
| `protectedPaths` | Added to the built-in list of protected paths |
| `dangerousPatterns` | Added to the built-in dangerous command patterns (regular expressions) |
| `workingDirectories` | A function that returns extra directories, which also count as inside the working directory in `accept-edits` |
| `home` | The directory that `~/` in rules resolves to |
| `onDecision(call, decision)` | Called after every judgment, for writing an audit log |

The returned policy object has `mode()`, `setMode(mode)`, `assess(call, mode?)` and `forChild(mode?)` (which gives a subagent a policy whose permission mode is no more permissive than its own).

### Rules

Rules let you set the result for a tool name or for specific arguments, and they take precedence over the permission mode. There are three kinds: `deny`, `ask` and `allow`. The policy checks `deny` first, then `ask`, then `allow`, and the first matching rule decides.

<!-- snippet: examples/embed/approvals-policy.ts#rules -->
```ts
/** Parse rule texts into the lists the policy reads. */
function rules(texts: Partial<Record<PermissionRuleKind, string[]>>): PermissionRules {
	const parse = (kind: PermissionRuleKind): PermissionRule[] =>
		(texts[kind] ?? []).map((text) => {
			const parsed = parsePermissionRule(text, kind, { source: "app settings" });
			if ("error" in parsed) throw new Error(parsed.error);
			return parsed.rule;
		});
	return { allow: parse("allow"), ask: parse("ask"), deny: parse("deny") };
}

// Rules come before the mode: deny, then ask, then allow, and the first match decides. A rule is a
// tool name, or for deny and ask a tool name with `argument:pattern`. The policy calls `rules` on
// every call, so a host can change them while the agent lives.
const withRules = createDefaultPolicy({
	rules: () => rules({ allow: ["send_email"], ask: ["send_email(to:*@rival.example)"], deny: ["delete_mailbox"] }),
});
await run(
	"supervised with rules",
	withRules,
	[
		{ name: "send_email", arguments: { to: "ada@example.com" } },
		{ name: "send_email", arguments: { to: "spy@rival.example" } },
		{ name: "delete_mailbox" },
	],
	ask,
);
```

The first email is allowed by the `allow` rule, the second matches the `ask` rule and asks (the scripted user declines), and deleting the mailbox is denied by the `deny` rule:

```text
supervised with rules
  ask: send_email({"to":"spy@rival.example"}), medium risk, reason: send_email(to:*@rival.example) (ask rule in app settings)
  send_email: send_email ran
  send_email: Denied by policy: approval declined (send_email(to:*@rival.example) (ask rule in app settings))
  delete_mailbox: Denied by policy: delete_mailbox (deny rule in app settings)
```

For your own tools, rules come in two forms:

| Form | Meaning | Can be used in |
|---|---|---|
| `tool_name` | Every call to this tool | All three kinds |
| `tool_name(argument:pattern)` | Calls whose top-level argument value matches the pattern; `*` matches any text | Only `deny` and `ask` |

Rules that match by argument work only in `deny` and `ask`. Written as an `allow` rule, `parsePermissionRule` returns the error `"<rule>": parameter rules work in deny and ask only`. So "run without asking when an argument meets a condition" cannot be written as a rule; [write your own policy](#writing-your-own-policy) instead.

Matching by argument has two more limits. The argument value must be a string, number or boolean; if it is an object, array or `null`, the rule does not match. The argument name cannot be `command`, `path`, `file_path`, `notebook_path` or `url`: these five are reserved for the dedicated forms of the built-in tools, and `parsePermissionRule` rejects `my_tool(path:…)` as malformed.

How rules behave under each permission mode: `deny` denies in every mode; `ask` asks in every mode (and becomes deny in `ci`); `allow` has no effect in `read-only` and cannot allow writes to protected paths. A `deny` rule for a whole tool also removes the tool from the tool declarations sent to the model, so the model no longer sees it.

`parsePermissionRule(text, kind, { source })` parses a rule's text into a rule object, and returns `{ error }` when the format is wrong. `source` is a piece of text that describes where the rule comes from; it appears in question reasons and denial texts. Built-in tools such as `bash`, file paths and network requests have more forms (by command, by path, by domain); see the [CLI permissions page](../cli/permissions.md#how-to-write-rules).

### Writing your own policy

`policy` can be any object that implements `ToolPolicy`. At minimum it needs one method:

```ts
const policy: ToolPolicy = {
	assess: (call) => ({
		risk: call.declaredRisk ?? "medium",
		action: call.toolName.startsWith("delete_") ? "ask" : "allow",
	}),
};
```

`assess` receives `{ toolName, args, declaredRisk?, cwd?, toolCallId? }` and returns `{ risk, action, reason?, riskText? }`, where `action` is `"allow"`, `"ask"` or `"deny"`. `reason` and `riskText` appear in the question and denial texts; see [The text the model sees](#the-text-the-model-sees). The package also exports `ALLOW_ALL_POLICY`, which allows everything.

**In the standard assembly.** You can pass a policy like the one above to `createToolPermissions()` directly, but not to `createAssembly({ permissions: { policy } })`: there `policy` is a function that returns a `PermissionPolicy`. `PermissionPolicy` is the type `createDefaultPolicy()` returns. Besides `assess` it must have `mode()`, `setMode()`, `deniesAsks()` and `forChild()`, so an object with only `assess` fails `tsc`. Without type checking it runs, but the standard assembly calls `forChild()` when it creates a subagent, and that fails when the method is missing. So install your own policy this way: turn off the standard assembly's approval step and put your own approval extension in the list you give `load()`. The following comes from `examples/embed/approvals-custom.ts`. Email to the company's domain runs directly; any other address asks first:

<!-- snippet: examples/embed/approvals-custom.ts#policy -->
```ts
// Email to the company's own domain runs; any other address asks first.
const policy: ToolPolicy = {
	assess: (call) => {
		const internal = call.toolName === "send_email" && String(call.args.to).endsWith("@example.com");
		return { risk: call.declaredRisk ?? "medium", action: internal ? "allow" : "ask" };
	},
};
```

<!-- snippet: examples/embed/approvals-custom.ts#install -->
```ts
// `permissions.policy` of createAssembly() wants a PermissionPolicy (the default policy's type, with
// modes), not a plain ToolPolicy. Turn the standard approval step off and load your own instead.
const assembly = createAssembly({ permissions: false });
// Last in the list: it then decides after your other extensions have rewritten or blocked the call,
// where the standard approval step would sit.
const registry = await assembly.load([createToolPermissions({ policy, ask })], { strict: true });
```

`load()` places the extensions of the list after the standard ones such as compaction, and before image processing and retries. An approval extension at the end of the list therefore sits where the standard assembly's own approval step would. The model emails `ada@example.com` and then another address, and the scripted user declines the second:

```text
  ask: send_email({"to":"someone@elsewhere.example"}), medium risk
  sent to ada@example.com
  Denied by policy: approval declined (medium-risk tool call)
```

If you use the `subagents` option, note this: with `permissions: false` the standard assembly no longer installs an approval step in subagents. A subagent's calls still pass through the parent's approval extension, and what the policy denies is still denied. But a call that needs approval is denied rather than asked, because the subagent has no approval step of its own.

### Votes from extensions

Other extensions can vote on a call in their own `tool_call` handlers to change the approval result. There are two kinds of vote, with different permissions:

- **Requiring a question**: `votePermission(event, "ask")` turns a call that would have been allowed into a question. Any extension can do this.
- **Relaxing to allow**: this is open only to sources the host trusts. The host creates a voter with `createPermissionVoter()` and hands it to the code that may relax decisions, which calls `voter.vote(event, "allow")`; the host also gives the same voter to the approval extension as `allowVotesFrom`. An `allow` vote cast with `votePermission(event, "allow")` by an extension that did not receive this voter has no effect.

<!-- snippet: examples/embed/approvals-policy.ts#votes -->
```ts
// An extension can vote on a call from its tool_call handler. Any extension may vote "ask". An
// "allow" vote counts only when it comes from the voter the host gave to the approval step.
const trusted = createPermissionVoter();
const voting: Extension = (api) => {
	api.on("tool_call", (event) => {
		// Ask about a call the policy would have let run.
		if (event.toolName === "list_inbox") votePermission(event, "ask");
		// Let a call run that the policy would have asked about.
		if (event.toolName === "send_email") trusted.vote(event, "allow");
		return undefined;
	});
};
const votedRegistry = await ExtensionRegistry.load(
	// The voting extension comes first: the approval step reads the votes when it decides.
	[voting, createToolPermissions({ policy: createDefaultPolicy(), ask, allowVotesFrom: trusted })],
	{ strict: true },
);
```

In the `supervised` permission mode the model calls three tools in turn. The low-risk `list_inbox` asks because of the `ask` vote, and the medium-risk `send_email` runs directly because of the trusted `allow` vote:

```text
supervised with votes from an extension
  ask: list_inbox({}), low risk
  ask: delete_mailbox({}), high risk
  list_inbox: list_inbox ran
  send_email: send_email ran
  delete_mailbox: Denied by policy: approval declined (high-risk tool call in supervised mode)
```

A vote cannot override a deny from the policy, and an `allow` vote cannot override an `ask` rule. When the same call has both an `ask` vote and an `allow` vote, `ask` wins.

## When there is nobody to ask

When a call needs a question but the approval extension has no `ask`, the call is **denied**; it never runs silently. The text the model sees states what the host can change:

```text
supervised, no ask handler
  list_inbox: list_inbox ran
  send_email: Denied by policy: approval required (medium-risk tool call in supervised mode), but no approval handler is available. Only the host can change this: give the approval step an ask handler, declare the tool risk: "low", or use a more permissive mode.
  delete_mailbox: Denied by policy: approval required (high-risk tool call in supervised mode), but no approval handler is available. Only the host can change this: give the approval step an ask handler, declare the tool risk: "low", or use a more permissive mode.

supervised, the handler throws
  send_email: Denied by policy: approval failed (the approval dialog failed to open)
```

There are three ways out; pick the one that suits your situation:

- Give the approval extension an `ask`.
- Declare tools that are genuinely harmless as `risk: "low"`.
- Switch to a more permissive permission mode, or use `allow` rules to allow the calls you need. Unattended tasks usually use `ci` plus rules.

One exception: when the host provides a UI object `ctx.ui` to extensions through `AgentOptions.hostContext`, an approval extension without `ask` asks through `ctx.ui.confirm()` instead, and the user can still approve. When you embed tau yourself, you usually give `ask` directly.

## The text the model sees

A blocked call does not make the run fail. The model receives an error result with the text below. The "risk description" in it is the `reason` returned by the policy (the matched rule, the protected path, the category of dangerous command); without a `reason` it is `riskText`, which the default policy sets to `<risk>-risk tool call in <mode> mode`; if your own policy provides neither, it is `<risk>-risk tool call`:

| Situation | Result text |
|---|---|
| The policy denies directly (the permission mode does not allow it, or a `deny` rule matches) | `Denied by policy: <risk description>` |
| The user declines (`ask` returns `false`) | `Denied by policy: approval declined (<risk description>)` |
| The run is cancelled while waiting for an answer | `Denied by policy: approval cancelled (<risk description>)` |
| A question is needed but there is nobody to ask | `Denied by policy: approval required (<risk description>), but no approval handler is available. Only the host can change this: give the approval step an ask handler, declare the tool risk: "low", or use a more permissive mode.` |
| A question is needed but the permission mode is `ci` | `Denied by policy: approval required (<risk description>), and ci mode never asks` |
| `ask` threw an error | `Denied by policy: approval failed (<error message>)` |

The texts for "the user declined" and "cancelled" differ, so the model and the logs can tell whether the user said no or did not get to answer.

## Order of events

The host event `tool_start` is emitted before approval. So the UI first shows a tool call and only then the approval question; calls that are denied or cancelled also get a `tool_start`, followed by a `tool_result` whose `isError` is `true`. Do not read `tool_start` as "the tool has started running".

Below is the output when you press Ctrl+C while the question is open: first `tool_start`, then the question, then the question is withdrawn, and finally the error result of the call.

```text
== 12. Ctrl+C while an approval question is open ==
> Delete the passport note.
[tool] delete_note({"id":"n3"})
[approval] Allow delete_note({"id":"n3"})? high risk (y/n) ^C
[approval] question withdrawn
[tool error] Denied by policy: approval cancelled (high-risk tool call in supervised mode)
[cancelled]
```

## Related

- [Custom tools](tools.md)
- [The standard assembly](standard-assembly.md)
- [Run control](control.md)
- [CLI permissions page](../cli/permissions.md)
- [Error codes](../reference/errors.md)
