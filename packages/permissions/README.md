# @yophon/tau-permissions

The approval step for tau: an extension that decides, before each tool call, whether it runs, is refused, or has to be confirmed by the user.

English · [简体中文](README.zh-CN.md)

## When to use it

[`@yophon/tau-kernel`](../kernel/README.md) has no notion of permissions. An agent without this package runs every tool call the model makes. Install it as soon as the model can reach a tool that changes something: writing files, running commands, deleting a record in your application.

The package has three parts. `createToolPermissions()` is the extension that stops a call and asks. `createDefaultPolicy()` is the policy it usually asks: it rates each call as low, medium or high risk and combines that with a mode such as `supervised` or `read-only`. The permission rules (`allow`, `ask`, `deny` lists in the syntax of Claude Code's settings) refine the policy for particular tools, commands and paths.

[`@yophon/tau-assembly`](../assembly/README.md) installs the approval step by default, so you only use this package directly when you assemble the extensions yourself or need its types.

## Runs on

Pure ECMAScript: it runs wherever the kernel runs. Asking the user is the host's job: you pass an `ask` function, or the step falls back to `ctx.ui.confirm` when the host has a user interface. With neither, a call that needs approval is refused, never run silently.

Runtime dependencies: `@yophon/tau-kernel`, `@yophon/tau-tools`, `@yophon/tau-host-ext`.

## Install

This package is not on npm yet. Install it from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/permissions
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once the package is published:

```bash
npm install @yophon/tau-permissions
```

## Usage

An agent whose only tool deletes a note, with an approval step that declines. The model is scripted, so no API key is needed.

```ts
import { Agent, defaultPlatform, ExtensionRegistry, type Tool, textResult, toolResultText } from "@yophon/tau-kernel";
import { scriptedTransport } from "@yophon/tau-kernel/testing";
import { createDefaultPolicy, createToolPermissions } from "@yophon/tau-permissions";

// The tool does not declare what it does (`effects`), so it counts as medium; the default mode, supervised, asks before medium and high calls.
const parameters = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
const execute: Tool["execute"] = async (args) => textResult(`Deleted note ${args.id}`);
const tools: Tool[] = [{ name: "delete_note", description: "Delete a note.", parameters, execute }];
// `ask` is your approval UI: resolve true to let the call run. This one declines every call.
const permissions = createToolPermissions({ policy: createDefaultPolicy(), ask: async () => false });
const extensions = await ExtensionRegistry.load([permissions], { strict: true });
const transport = scriptedTransport([{ toolCalls: [{ name: "delete_note", arguments: { id: "7" } }] }, "Kept."]);
const agent = new Agent({ platform: defaultPlatform(), model: { id: "scripted" }, transport, tools, extensions });
for await (const event of agent.prompt("Delete note 7")) {
	if (event.type === "tool_result") console.log(toolResultText(event.result));
}
```

It prints `Denied by policy: approval declined (medium-risk tool call in supervised mode)`: the tool did not run, and the model received this text as the result of its call. `ask` receives the request (`toolName`, `args`, `risk`, `reason`) and, as a second argument, a signal that fires when the run is cancelled while the question is open.

## Exports

| Export | What it is |
| --- | --- |
| `createToolPermissions()` | The approval step as an extension. Options: `policy`, `ask`, `allowVotesFrom`, `marks`. Load it after your own extensions |
| `createDefaultPolicy()` | The default policy. Options include `mode`, `rules`, `protectedPaths`, `dangerousPatterns`. The returned policy has `mode()` and `setMode()` |
| `PermissionMode` | `"read-only"`, `"supervised"` (default), `"ci"`, `"accept-edits"`, `"autonomous"`, `"bypass"`, from strictest to most permissive |
| `ApprovalHandler`, `ApprovalRequest` | The type of `ask` and of the request it receives |
| `ToolPolicy`, `PolicyDecision`, `RiskLevel` | The interface of a policy, for writing your own: `assess(call)` returns the risk and `allow`, `ask` or `deny` |
| `ALLOW_ALL_POLICY` | A policy that allows every call |
| `parsePermissionRule()`, `matchPermissionRules()`, `mergePermissionRules()` | Permission rules: parsing one rule string, finding the rule that decides a call, merging rule lists from several sources |
| `parseShellCommand()`, `parsePowerShellCommand()` | Splitting a command line into its simple commands, as the rules do to judge `bash` and `powershell` calls |
| `createPermissionVoter()`, `votePermission()` | For other extensions that want a say: a vote to ask about a call, or, from the voter the host names, to allow it |
| `childPolicy()`, `stricterMode()` | The policy and mode a subagent runs under: never more permissive than its parent's |

## Documentation

- [Approvals: policy, modes, `ask`, and what happens when nobody can be asked](../../docs/en/embed/approvals.md)
- [Custom tools and declaring effects](../../docs/en/embed/tools.md#declaring-effects)
- [Permission rules in the CLI](../../docs/en/cli/permissions.md)
- [Built-in extensions and their load order](../../docs/en/extensions/built-in.md)
