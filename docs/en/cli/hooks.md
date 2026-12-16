# Hooks

A hook is a command (or a URL that accepts POST requests) that you write in `settings.json`. tau runs it at fixed points: before and after tool calls, when you send a prompt, when a turn ends, and so on. Hooks can check the model's changes automatically, block actions you do not allow, skip approval for certain calls, and give the model extra information.

The configuration below runs a type check after every successful file change by the model, and hands any errors to the model:

```json
{
	"hooks": {
		"PostToolUse": [
			{
				"matcher": "edit|write|apply_patch",
				"hooks": [
					{ "type": "command", "command": "npx tsc --noEmit --pretty false >&2 || exit 2", "timeout": 120 }
				]
			}
		]
	}
}
```

`matcher` lists the three tools tau uses to change files. Leave one out and changes made with that tool do not trigger the check. `PostToolUse` only fires after a tool call succeeds; a failed call fires a different event, `PostToolUseFailure`. Files the model changes with `bash` (such as `sed -i`) do not go through these three tools. To cover them, attach the hook to `Stop` (see "Examples" below).

Hook event names, the configuration format, and the fields on standard input and output all match Claude Code, so existing hook configurations and scripts work as they are. Usually only tool names need changing: tau's tool names are lowercase, such as `bash`, `read`, `edit` and `write`, but `matcher` is case-insensitive, so `Bash` and `Edit|Write` match too.

## Where the configuration lives

- Hooks in `~/.tau/settings.json` (global settings) always load.
- Hooks in `<project>/.tau/settings.json` (project settings) load only after the project is trusted. When this file changes, tau asks again whether you trust it.
- When the two places define exactly the same hook, it runs only once. "Exactly the same" means the event, `matcher` and every field of the hook (`command`, `args`, `timeout`, `onFailure` and so on) are identical; if any field differs, they count as two hooks and each runs once.
- After you change the configuration, run `/reload` in the TUI or open a new session for it to take effect. Sessions that are already open keep the old configuration until `/reload`. `/hooks` lists the hooks currently loaded and any problems in the configuration.

## Configuration structure

The keys under `hooks` are event names. Each event holds an array, and each item in the array is a group of hooks: an optional `matcher` and a `hooks` list. The configuration has three levels, and each level takes different fields:

```text
"hooks": {
  "<EventName>": [               level 1: the event
    {
      "matcher": "…",            level 2: a group; only "matcher" and "hooks" go here
      "hooks": [
        { "type": "command", "command": "…", "timeout": 60 }
                                 level 3: one hook; its fields are listed below
      ]
    }
  ]
}
```

For the event names at level 1, see the event table below; for the fields at level 3, see "Hook fields". `timeout`, `async` and `onFailure` belong to level 3. Written at level 2 (next to `matcher`), they have no effect.

Fields such as `tool_name` and `tool_input` in "What a hook receives" below are data tau hands to the hook at run time, and fields such as `decision` and `hookSpecificOutput` in "How a hook responds" are data the hook hands back to tau. Neither kind goes in `settings.json`.

### `matcher`

`matcher` selects which cases this group of hooks runs for. What each event matches against is in the last column of the event table below. `UserPromptSubmit`, `Stop` and `PostToolBatch` do not support `matcher`; if you write one, the hooks still run every time.

| Form | Meaning |
|---|---|
| Omitted, `""`, `"*"` | Matches everything |
| Only letters, digits, `_`, `-`, `\|`, `,` and spaces | Exact name match; list several with `\|` or `,`. `edit\|write` does not match `memory_write` |
| Contains any other character | Treated as a regular expression, such as `mcp__github__.*` or `.*opus.*` |

Matching is case-insensitive. On Windows, the `powershell` tool carries its command in `tool_input.command` just like `bash`, so a hook that checks commands can use `"matcher": "bash|powershell"`.

### Hook fields

| Field | Meaning | Default |
|---|---|---|
| `type` | `"command"` (run a command) or `"http"` (send a POST request; see below). Other types are not supported; they are ignored and reported in `/hooks` | `"command"` |
| `command` | The command to run. It is run through a shell | Required |
| `args` | When this array is present, no shell is used: `command` is the executable, and each item of `args` is passed unchanged as one argument, so spaces, quotes and `$` need no escaping. Without a shell to expand variables, tau substitutes only `${TAU_PROJECT_DIR}` and `${CLAUDE_PROJECT_DIR}` | None |
| `shell` | `"bash"` or `"powershell"`. No effect when `args` is present | `"bash"`; on Windows, PowerShell when Git Bash cannot be found |
| `timeout` | Timeout in seconds. 0 means no limit | 600 |
| `async` | When `true`, runs in the background; see "Background hooks" below. Only for the `"command"` type; HTTP hooks ignore this field | `false` |
| `onFailure` | `"continue"` or `"block"`: what to do when the hook itself fails; see "When a hook itself fails" below | `"continue"` |
| `statusMessage` | Accepted, but not shown at present | None |

On Windows, when you use the `args` form, `command` must be a real executable (`.exe`). For `.cmd` scripts in `node_modules/.bin`, use the shell form, or write `"command": "node", "args": ["script path"]`.

## What a hook receives

A command reads a JSON object from standard input (an HTTP hook reads it from the request body). Here is the input for the `PreToolUse` event:

```json
{
	"session_id": "…",
	"transcript_path": "/home/me/.tau/sessions/…/….jsonl",
	"cwd": "/work/project",
	"hook_event_name": "PreToolUse",
	"permission_mode": "supervised",
	"tool_name": "bash",
	"tool_input": { "command": "git push --force" },
	"tool_use_id": "call_…"
}
```

The first five fields are common to all events (`transcript_path` is absent when the session is not saved to disk), and the last three belong to `PreToolUse`. When each event fires and its own fields:

| Event | When | Event-specific fields | `matcher` matches |
|---|---|---|---|
| `PreToolUse` | Before a tool runs | `tool_name`, `tool_input`, `tool_use_id` | Tool name |
| `PermissionRequest` | Before an approval prompt appears | `tool_name`, `tool_input`, `tool_use_id` | Tool name |
| `PostToolUse` | After a tool succeeds | Same as above, plus `tool_response: { content, is_error }` | Tool name |
| `PostToolUseFailure` | After a tool fails | `tool_name`, `tool_input`, `tool_use_id`, `error`, `is_interrupt`, `duration_ms` | Tool name |
| `PostToolBatch` | After every tool call in a batch has a result, before the next model request | `tool_calls`: each item has `tool_name`, `tool_input`, `tool_use_id`, `tool_response` | Not supported |
| `UserPromptSubmit` | When you send a prompt | `prompt` | Not supported |
| `UserPromptExpansion` | When a slash command you type expands into a prompt (skills, prompt templates, MCP prompts) | `expansion_type` (`slash_command`), `command_name`, `command_args`, `command_source` (`skill`, `prompt`, `mcp`, `extension`), `prompt` | Command name |
| `Stop` | When the model is done and the turn is about to end | `stop_hook_active`, `background_tasks`, `session_crons` | Not supported |
| `StopFailure` | When a turn ends because of a model API error | `error` (`rate_limit`, `overloaded`, `authentication_failed`, `billing_error`, `invalid_request`, `model_not_found`, `server_error`, `max_output_tokens`, `unknown`), `error_details`, `last_assistant_message` | The value of `error` |
| `SubagentStart` | When a subagent starts | `agent_id`, `agent_type` | Subagent type |
| `SubagentStop` | When a subagent is about to end | `stop_hook_active`, `agent_id`, `agent_type`, `last_assistant_message`, `background_tasks`, `session_crons` | Subagent type |
| `SessionStart` | When a session starts | `source`: `startup`, `resume` (a session was restored, or `/reload`), `clear` (a new session was opened), `compact` (after compaction) | `source` |
| `SessionEnd` | When a session ends | `reason`: `clear` (a new session was opened), `resume` (switched to another session), `prompt_input_exit` (quit from the TUI or the line-based interface), `other` | `reason` |
| `PreCompact` | Before compaction | `trigger` (`manual` or `auto`), `custom_instructions` (the text written after `/compact`, or `null` when there is none) | `trigger` |
| `PostCompact` | After compaction | `trigger`, `compact_summary` | `trigger` |
| `PreModelSwitch` | Before `/model` switches the model | `from_model`, `to_model`, `requested_model`, `source` (always `command`), `context_tokens` | Target model name |
| `PostModelSwitch` | After the model switches | Same as above | Target model name |
| `DirectoryAdded` | After `/add-dir` adds a new directory (runs in the background) | `directory`, `source` (`slash_command`) | `source` |
| `InstructionsLoaded` | When an instruction file such as `AGENTS.md` or `CLAUDE.md` is loaded | `file_path`, `memory_type` (`User` or `Project`), `load_reason` (`session_start`) | `load_reason` |
| `Elicitation` | When an MCP server asks you for information during a call | `mcp_server_name`, `message`, `mode`; forms also have `requested_schema`, and web pages also have `url` and `elicitation_id` | MCP server name |
| `ElicitationResult` | After you answer an MCP server, before the answer is sent back | `mcp_server_name`, `action`, `mode`, `content`, `elicitation_id` | MCP server name |
| `Notification` | When tau is waiting for you: approval (`permission_prompt`), a question or an MCP information request (`elicitation_dialog`), a finished turn (`idle_prompt`) | `message`, `notification_type` | `notification_type` |

`PreModelSwitch` and `PostModelSwitch` do not carry Claude Code's cache and cost estimate fields (such as `prompt_cache_warm` and `estimated_cache_write_usd`).

### Runtime environment

- The environment variables are the tau process's own full environment, plus `TAU_PROJECT_DIR` and `CLAUDE_PROJECT_DIR`. Both are the working directory when the session started; the second exists so that existing scripts work unchanged.
- The working directory is the session's current working directory.
- Shell-form commands run with the same bash as the `bash` tool (Git Bash on Windows; the `shellPath` setting applies to hooks too).
- When the session runs in the resident server (daemon), hooks run in the server process, and their environment variables are the environment from when the server started, not your current terminal's.

## How a hook responds

| Exit code | Meaning |
|---|---|
| 0 | Allow. If standard output is a JSON object, it is parsed by the fields described below; otherwise it is treated as plain text |
| 2 | Block. The content of standard error is the reason. For the effect on each event, see the table below |
| Any other value, a timeout, or a command that cannot start | The hook itself failed. By default, only a one-line warning is shown and nothing is blocked |

| Event | Effect of exit code 2 | Use of standard output with exit code 0 |
|---|---|---|
| `PreToolUse` | The call does not run, and the reason goes to the model | JSON: approve, require approval, deny, rewrite arguments (see below) |
| `PermissionRequest` | Deny the call without asking you | When JSON `hookSpecificOutput.decision.behavior` is `allow` or `deny`, it decides directly without asking you |
| `PostToolUse` | The reason is appended to the tool result for the model | JSON `additionalContext` is appended to the tool result |
| `PostToolUseFailure` | No effect (the tool already failed) | JSON `additionalContext` is appended to the error |
| `PostToolBatch` | Stop this turn without requesting the model again; the reason stays in the conversation | JSON `additionalContext` is injected once before the next request; `decision: "block"` or `continue: false` also stops the turn |
| `UserPromptSubmit` | The prompt is not sent, and the reason is shown to you | Plain text or `additionalContext` is given to the model as extra information; your original text is unchanged |
| `UserPromptExpansion` | The command is not expanded or sent, and the reason is shown to you | JSON `additionalContext` is given to the model along with the expanded prompt |
| `Stop` | The turn does not end: the reason goes to the model as a message, and the model keeps working | Not used |
| `SubagentStart` | No effect | JSON `additionalContext` goes into the subagent's context |
| `SubagentStop` | The subagent does not end; the reason becomes its next instruction | JSON `additionalContext` also makes it keep working |
| `SessionStart` | No effect | Plain text or `additionalContext` is placed before the next prompt |
| `PreCompact` | No compaction this time; the reason is shown to you | Not used |
| `PreModelSwitch` | The model does not switch; the reason is shown to you | JSON `permissionDecision`: `deny` does not switch, `ask` shows a confirmation (treated as deny when there is no UI) |
| `PostModelSwitch` | No effect | Plain text or `additionalContext` is given to the model with the next request |
| `DirectoryAdded` | No effect | JSON `systemMessage` is given to the model as extra information and is not shown to you |
| `Elicitation` | Decline, without showing a dialog | JSON `action` (`accept` with `content`, `decline`, `cancel`) goes straight back to the server without showing a dialog; with no output, the dialog shows as usual |
| `ElicitationResult` | Change your answer to a decline | JSON `action` and `content` replace your answer |
| `SessionEnd`, `PostCompact`, `StopFailure`, `InstructionsLoaded`, `Notification` | No effect | Not used |

When a `PreModelSwitch` hook has no `timeout` of its own, the default timeout is 30 seconds, and a timeout is treated as not switching.

### JSON on standard output

When a hook exits with code 0 and its standard output is a JSON object, tau reads the fields in it. The object below lists every field together only to show where each one goes; a hook writes only the fields its event uses.

```json
{
	"decision": "block",
	"reason": "…",
	"systemMessage": "…",
	"hookSpecificOutput": {
		"hookEventName": "PreToolUse",
		"permissionDecision": "allow",
		"permissionDecisionReason": "…",
		"updatedInput": { "command": "…" },
		"additionalContext": "…",
		"decision": { "behavior": "allow" },
		"action": "accept",
		"content": { "name": "…" }
	}
}
```

| Field | Used by | Meaning |
|---|---|---|
| Top-level `decision: "block"`, `reason` | The events for which exit code 2 has an effect in the table above, except `PermissionRequest` | Same as exit code 2, with `reason` as the reason. `PermissionRequest` does not read this field; writing it counts as taking no position |
| Top-level `systemMessage` | All events | A one-line notice shown to you (except for `DirectoryAdded`; see the table above) |
| `hookSpecificOutput.permissionDecision` | `PreToolUse`, `PreModelSwitch` | `PreToolUse`: `allow` skips risk-based approval; `ask` requires this call to go through approval; `deny` denies it. See "The steps of a tool call" below |
| `hookSpecificOutput.permissionDecisionReason` | `PreToolUse`, `PreModelSwitch` | With `deny`, it is given to the model as the reason for the denial. With `ask` in `PreModelSwitch`, it is the text in the confirmation dialog. `PreToolUse` with `ask` does not use this text, and the approval panel does not show it |
| `hookSpecificOutput.updatedInput` | `PreToolUse` | Replaces the tool's arguments entirely. Permission rules judge the replaced arguments |
| `hookSpecificOutput.additionalContext` | The events that mention `additionalContext` in the table above | Extra information for the model |
| `hookSpecificOutput.decision.behavior` | `PermissionRequest` | `allow` or `deny`, answering this approval in your place |
| `hookSpecificOutput.action`, `content` | `Elicitation`, `ElicitationResult` | `accept`, `decline`, `cancel`, and the form values |

Do not mix up three fields with similar names:

| Goal | Event | Output |
|---|---|---|
| Block a tool call | `PreToolUse` | `{ "decision": "block", "reason": "…" }`, or `{ "hookSpecificOutput": { "permissionDecision": "deny", "permissionDecisionReason": "…" } }`, or exit code 2 |
| Let a tool call skip approval | `PreToolUse` | `{ "hookSpecificOutput": { "hookEventName": "PreToolUse", "permissionDecision": "allow" } }` |
| Answer an approval in your place | `PermissionRequest` | `{ "hookSpecificOutput": { "decision": { "behavior": "allow" } } }`. Note that this `decision` is inside `hookSpecificOutput` and is an object |

Using the `PreToolUse` form with `PermissionRequest` (or the other way round) causes no error. tau simply cannot find the field it needs and treats the hook as taking no position.

### The steps of a tool call

Hooks and the rules and modes of [Permissions](permissions.md) can all affect whether a tool call runs. They act in a fixed order, and a call denied at one step never reaches the next:

1. **`PreToolUse` hooks.** If a hook blocks (exit code 2, `decision: "block"` or `permissionDecision: "deny"`), the call does not run and processing stops here. If not blocked, a hook can rewrite the arguments with `updatedInput` and leave a position: `allow`, `ask`, or none.
2. **Permission rules and mode.** tau reaches one of three results from the rules and mode: run, ask or deny. If the result is deny (a `deny` rule matched, or the mode denies directly, such as a write under `read-only`), the call does not run, and a hook's `allow` cannot change that.
3. **Whether approval is needed.** A call that matches an `ask` rule always needs approval, and a hook's `allow` has no effect. Otherwise the hook's position wins: `allow` means no approval, even if the mode would ask based on risk (including dangerous commands and writes to protected paths); `ask` means approval is needed, even if the mode would run the call directly. When the hook takes no position, the result of step 2 is used.
4. **Approval.** Under the `ci` mode, the call is denied. Otherwise `PermissionRequest` hooks run first; if one returns `allow` or `deny`, tau follows it and you are not asked. You are asked only when they take no position. When nobody can be asked (`-p` with standard input not a terminal, `--mode json`), the call is denied.
5. **Execution.** `PostToolUse` fires after success, and `PostToolUseFailure` after failure.

This shows how the two kinds of hooks divide the work: `PreToolUse` runs before the permission decision and can block, rewrite, skip approval or require it; `PermissionRequest` runs only when approval is actually needed, and answers in place of a person. Both a `PreToolUse` `ask` and an `ask` rule only guarantee that the call reaches step 4; neither guarantees that you personally make the final decision.

Conversely, a `PreToolUse` `allow` lets the call skip steps 3 and 4. It therefore overrides risk-based asks and the ask for writes to protected paths, and it also overrides the `ci` mode's denial: a call that would be asked about, and therefore denied, under `ci` runs directly once a hook approves it. Only `deny` rules, `ask` rules and a mode that denies directly (`read-only`) can stop it. This matches Claude Code. Hooks are what you write into your settings, and hooks in project settings load only after you trust the project; when running under `ci`, keep in mind which calls your hooks approve.

### Multiple hooks and permissions

- Hooks matched for the same event run in parallel. If any one blocks, the call is blocked, and the reasons are joined in configuration order.
- When several `PreToolUse` hooks give different `permissionDecision` values, they are merged as "deny beats requiring approval, and requiring approval beats approval". When several `PermissionRequest` hooks disagree, deny wins.
- After a `Stop` hook blocks once, the next time it is called for the same prompt, `stop_hook_active` in its input is `true`. tau does not limit how many times it can block, so the script has to use this field to decide when to let the turn end; otherwise the model never stops. In that case, press Esc to interrupt. The same applies to `SubagentStop`.
- When several `Elicitation` hooks answer at once, decline beats accept and cancel. Returning `cancel` from `ElicitationResult` keeps the values you filled in; to discard them, use `decline`.
- A subagent's tool calls also go through `PreToolUse` and `PostToolUse`.
- `UserPromptSubmit` fires only for prompts you type, not for messages sent by extensions.
- `Notification` fires only in ways of running where someone can act; `idle_prompt` fires only in the TUI and the line-based interface.
- Calls that a hook approves or blocks are recorded in the audit log with the decision sources `hook_allow` and `hook` respectively; see [Audit](audit.md).

### Background hooks

A command hook with `"async": true` runs in the background, and tau does not wait for it to finish. It cannot block or rewrite arguments, its output is discarded, and only errors are shown as warnings. Background hooks have no timeout (`timeout` has no effect even if you set it) and no limit on how many run.

`async` only works for command hooks. Even with `"async": true`, tau waits for an HTTP hook to return, and its response can still block. To make a network request without blocking tau, use a command hook that runs `curl` in the background.

## When a hook itself fails

These cases count as the hook itself failing:

- The command cannot start (the script or program does not exist)
- The exit code is neither 0 nor 2 (even if the output is JSON that approves)
- A timeout
- The exit code is 0 and the output starts with `{` but is not valid JSON (plain text output does not count)
- An HTTP hook cannot connect, the status code is not 2xx, or a 2xx response body is neither empty nor a JSON object

By default (`"onFailure": "continue"`), only a warning is shown and the original action goes ahead. This means a check script with a wrong path lets everything through. For hooks that act as gatekeepers, write `"onFailure": "block"`: a failure is then handled like exit code 2 for that event, so `PreToolUse` blocks the call, `UserPromptSubmit` blocks the prompt, and `PermissionRequest` denies the call. When it blocks, the explanation given to the model looks like this:

```text
PreToolUse:bash hook error: [node /project/.tau/hooks/check.js]: failed; blocking because onFailure is "block"
Error: Cannot find module '/project/.tau/hooks/check.js'
```

On a timeout, `failed` becomes `timed out`. `onFailure` has no effect on `Stop`, `SubagentStop` or background hooks.

When Git Bash cannot be found on Windows, shell-form hooks run in PowerShell, and scripts written for bash will most likely fail. So in that situation, `PreToolUse` and `PermissionRequest` hooks that set none of `shell`, `args` or `onFailure` also block when they fail, and the explanation states the reason.

## HTTP hooks

```json
{
	"hooks": {
		"PreToolUse": [
			{
				"matcher": "bash",
				"hooks": [
					{
						"type": "http",
						"url": "http://localhost:8080/hooks/pre-tool-use",
						"headers": { "Authorization": "Bearer $MY_TOKEN" },
						"allowedEnvVars": ["MY_TOKEN"],
						"timeout": 30,
						"onFailure": "block"
					}
				]
			}
		]
	}
}
```

- tau POSTs the hook's JSON input to `url` as the request body, with `Content-Type` set to `application/json`. The request follows tau's proxy settings.
- Values in `headers` can contain `$NAME` or `${NAME}`. Only environment variables listed in `allowedEnvVars` are replaced with their values; the rest are replaced with an empty string.
- A 2xx with an empty body does nothing; a 2xx with a JSON object is handled like the JSON output of a command hook with exit code 0; anything else counts as the hook itself failing.

## Examples

All the snippets below go inside `"hooks": { … }`.

**Forbid force pushes**

Save the script as `~/.tau/hooks/no-force-push.mjs`:

```js
let raw = "";
process.stdin.on("data", (chunk) => (raw += chunk));
process.stdin.on("end", () => {
	const { tool_input } = JSON.parse(raw);
	if (/git\s+push\b.*(--force|-f\b)/.test(tool_input.command ?? "")) {
		process.stderr.write("Force pushes are not allowed; push normally or ask the user.");
		process.exit(2);
	}
});
```

```json
"PreToolUse": [
	{
		"matcher": "bash",
		"hooks": [{ "type": "command", "command": "node ~/.tau/hooks/no-force-push.mjs", "onFailure": "block" }]
	}
]
```

**Skip approval for read-only commands**

Save the script as `~/.tau/hooks/allow-readonly.mjs`:

```js
let raw = "";
process.stdin.on("data", (chunk) => (raw += chunk));
process.stdin.on("end", () => {
	const command = JSON.parse(raw).tool_input.command ?? "";
	// One read-only command with plain arguments: no options, quotes, pipes, redirections or substitutions.
	if (/^(git (status|diff|log)|ls|cat)( [\w.\/][\w.\/-]*)*$/.test(command)) {
		console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }));
	}
});
```

```json
"PreToolUse": [
	{
		"matcher": "bash",
		"hooks": [{ "type": "command", "command": "node ~/.tau/hooks/allow-readonly.mjs" }]
	}
]
```

A hook's approval applies to the whole call and also skips the asking for dangerous commands, so the script must make sure the entire command is read-only. The regular expression above matches from start to end and accepts only plain arguments without options: `git status`, `git diff src/a.ts` and `cat README.md` are approved, while `git status && rm -rf build`, `cat a > b` and `git log --output=x` are not and go through approval as usual. A pattern that checks only the start of the command (such as `/^git status/`) would also approve any command chained after it.

For needs like this, an `allow` rule in [Permissions](permissions.md) is usually simpler, because rules split compound commands and check each segment. Use a hook only for conditions that rules cannot express.

**Format in the background after a turn ends**

```json
"Stop": [{ "hooks": [{ "type": "command", "command": "npx biome format --write .", "async": true }] }]
```

**Attach git status when you send a prompt**

```json
"UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "git status --short | head -20" }] }]
```

The type-check example at the top runs after every successful `edit`, `write` and `apply_patch`, which is slow in large projects. You can attach it to `Stop` instead, so it runs once when a turn ends and lets the model keep fixing if there are errors; this also covers changes the model makes with `bash`. When it is attached to `Stop`, make the script let the turn end when `stop_hook_active` in its input is `true`; otherwise, if the errors never get fixed, the model never stops.

## Security

Hooks are arbitrary commands that run with your full environment and can approve tool calls. So hooks in a project load only after you have trusted the directory, and whenever the project's `.tau/settings.json` changes, tau asks again. For an unfamiliar repository you have cloned, look at its `.tau/` directory before you choose to trust it.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| A hook does not run | Run `/hooks` to see whether it is listed. If it is not: it is configured in project settings and the project is not trusted; you did not `/reload` after the change; or the event name or `type` is wrong (lines starting with `!` at the end of `/hooks` explain, such as `hook event "…" is not supported (ignored)`). If it is listed: `matcher` did not match; remember that a list of names is an exact match |
| `hook <event> (<command>) failed: exit 1 — …` is shown | The hook exited with a code other than 0 or 2, so tau treats it as the hook itself failing, and by default only warns without blocking. There are two ways to block: have the script end with `exit 2`, or give the hook `"onFailure": "block"`, so that any failure (including other exit codes, timeouts and failures to start) blocks. `Stop` and `SubagentStop` ignore `onFailure` and can only use `exit 2`; background hooks cannot block |
| `hook <event> (<command>) failed: its output is not valid JSON` is shown | The exit code was 0 and the output started with `{` but failed to parse. Check whether the script prints anything else |
| After a check script's path was mistyped, every call is allowed | The default `onFailure` is `continue`. Give gatekeeping hooks `"onFailure": "block"` |
| The model never stops | A `Stop` hook returns 2 every time. Make the script let the turn end when `stop_hook_active` is `true` |
| A hook cannot see the current terminal's environment variables | The session runs in the resident server, whose environment is from when it started. Run `tau serve restart` and try again, or start with `--no-daemon` |
| An `args`-form hook fails to start on Windows | `command` is not an `.exe`. Use the shell form, or `"command": "node"` plus the script path |

## Related

- [Settings](settings.md): the two settings files and project trust
- [Permissions](permissions.md): rules, modes and approvals
- [Audit](audit.md): how hook decisions are recorded
- [Connecting external tools](connectors.md): MCP servers and `Elicitation`
- [Troubleshooting](troubleshooting.md)
