# Subagents

A subagent is another agent that the main session sends off to do one job. It has its own context and hands only its final result back to the main session; the files it read and the commands it ran along the way do not take up the main session's context. Use subagents for well-scoped investigations, for running several unrelated jobs in parallel, or for letting several subagents change code, each in its own worktree.

The model sends subagents through the `subagent` tool, and you can use them without any setup. This page covers how the model can send subagents, how you define your own, and how you view and stop them.

## Minimal example

Tell tau:

```text
Use the scout subagent to look at how the login flow in packages/auth works. Just give me the conclusion.
```

The model calls the `subagent` tool with arguments like these:

```json
{ "agent": "scout", "task": "Trace the login flow in packages/auth and summarize it." }
```

When the subagent finishes, its answer comes back to the main session as the tool result, ending with an ID such as `[agent id: sub-1]`. Type `/agents` to see which subagents are available.

## Four ways to send subagents

| Mode | `subagent` arguments | Notes |
|---|---|---|
| Single | `{agent?, task, name?, isolation?, effort?}` | Uses `worker` when `agent` is omitted |
| Parallel | `{tasks: [{agent?, task, name?, isolation?, effort?}, ...]}` | Up to 8 tasks, 4 running at a time |
| Chain | `{chain: [{agent?, task, name?, isolation?, effort?}, ...]}` | Runs in order; `{previous}` in the task text is replaced with the previous step's output |
| Background | Any of the above plus `background: true` | The tool returns immediately; the result arrives later in the main session as a follow-up message |

Optional arguments for each step:

| Argument | Purpose |
|---|---|
| `name` | A name for this subagent, so you can message it by name later. It must start with a letter or digit, may contain only letters, digits, `.`, `-`, and `_`, and is at most 64 characters |
| `isolation` | `"worktree"` runs it in its own git worktree; see [Running in its own worktree](#running-in-its-own-worktree) |
| `effort` | Thinking level for this run: `low`, `medium`, `high`, `xhigh`, or `max`. Takes precedence over the subagent definition; when neither sets it, the main session's level applies |

When several kinds of arguments are given, `tasks` wins, then `chain`, and the single `task` comes last.

### Which tools a subagent can use

First, two terms. The **registered** tools in the main session are every tool that exists in this session, including built-in tools, extension tools, and MCP tools. The **enabled** tools are the subset currently given to the model, which is what is switched on under `/tools` in the TUI. Some tools are registered but not enabled by default, such as `apply_patch`.

A subagent's tools are decided in one of two ways:

| Subagent definition | Tools it gets |
|---|---|
| No `tools` field (for example, the built-in `worker`) | The tools **enabled** in the main session at the moment it is sent, minus the three groups below |
| Has a `tools` field | The names in the list, taken by name from the main session's **registered** tools. You get exactly what the list names, including tools the main session has not enabled and tools from groups 2 and 3 below. Names not registered in the main session are skipped silently, with no error |

The three groups left out when there is no `tools` field:

1. `subagent` and `send_message`. A subagent cannot send its own subagents. These two are never given, in either case; listing them in `tools` has no effect.
2. `ask_user`. A subagent does not ask you questions; it puts open questions in the result it hands back to the main session.
3. Tools that belong to the session: scheduled tasks (`cron_create`, `cron_list`, `cron_delete`, `schedule_wakeup`), `monitor`, `push_notification`, `enter_worktree`, and `exit_worktree`.

So when you write your own definition, leave tools from groups 2 and 3 out of the `tools` list unless you really want this subagent to use them. In both cases, the tools listed in the definition's `disallowedTools` are then removed.

A subagent's tool calls go through permission checks as well. Its permission mode is the stricter of the main session's mode at that moment and the `mode` in the subagent definition. It is fixed when the subagent starts, so switching modes in the main session later does not affect a subagent that is already running. Approval prompts state which subagent made the request. See [permissions.md](permissions.md) for permission modes.

## Built-in subagents

| Name | Purpose | Tools |
|---|---|---|
| `worker` | General purpose, with the same capabilities as the main session | The tools enabled in the main session (except the three groups listed in the previous section) |
| `scout` | Quickly investigates code and returns condensed findings for other subagents to use | `read`, `grep`, `find`, `ls`, `bash` |
| `planner` | Writes an implementation plan from findings and requirements; does not change files | `read`, `grep`, `find`, `ls` |
| `reviewer` | Code review | `read`, `grep`, `find`, `ls`, `bash` |

When the main session starts in the `read-only` permission mode it has no `bash` tool, so `scout` and `reviewer` do not have it either.

## Defining your own subagents

A subagent is a Markdown file. The part between the two `---` lines at the top (the frontmatter) holds its properties, and the body that follows holds its instructions. When the subagent runs, its system prompt is the main session's system prompt (including project instructions such as `AGENTS.md`) followed by this body, so the body only needs what is specific to this subagent.

```md
---
name: test-writer
description: Writes unit tests for a given module
tools: read, grep, find, ls, write, edit, bash
effort: high
maxTurns: 40
---

You write unit tests. Read the module first, follow the test style already used in the repository, and run the tests before you finish.
```

The file name ends in `.md`, and the file sits directly in one of the directories below (subdirectories are not read). Later entries override earlier ones by name, and within one row the later directory overrides the earlier one:

| Order | Directory | Notes |
|---|---|---|
| 1 | Built-in | The four in the previous section |
| 2 | `~/.pi/agent/agents/`, `~/.tau/agents/` | Your own; apply to every project |
| 3 | `.pi/agents/`, `.tau/agents/` | The project's; loaded only in trusted projects |

The frontmatter accepts only one `key: value` per line. Lists can be written as `a, b` or `[a, b]`; multi-line YAML is not supported. Fields:

| Field | Required | Purpose |
|---|---|---|
| `name` | Yes | The name the model uses to pick the subagent |
| `description` | Yes | A one-sentence description; the model uses it to decide which subagent to use |
| `tools` | | Tools it can use, comma-separated or written as `[a, b]`. For the difference between setting and omitting it, see [Which tools a subagent can use](#which-tools-a-subagent-can-use) |
| `disallowedTools` | | Applied after `tools`: these are removed |
| `model` | | A different model ID. It can only be another model from the main session's current model service; see the note below. When omitted, the main session's model is used |
| `mode` | | Permission mode: one of `read-only`, `supervised`, `ci`, `accept-edits`, `autonomous`, `bypass`. It can only make the subagent stricter than the main session, never looser |
| `effort` | | Thinking level, `low` to `max`. The `effort` given at call time takes precedence |
| `maxTurns` | | Maximum turns per run; when reached, the run stops with an error. A positive integer |
| `autoCompactWindow` | | A token count between 100000 and 1000000. The subagent compacts its context automatically against this window; it only takes effect when it is smaller than the main session's window |
| `isolation` | | `worktree` makes it always run in its own worktree |
| `background` | | `true` makes it always run in the background |

Files without `name` or `description` are ignored. When `effort`, `autoCompactWindow`, or `maxTurns` has an invalid value, that field does not take effect, the rest work as usual, and `/agents` marks the reason with `!`. When `mode`, `isolation`, or `background` has an unrecognized value, it also does not take effect, but with no warning at all. After writing a definition, check in `/agents` that its row shows `mode: …` or `background`.

**`model` changes only the model ID, not the model service.** The subagent uses the same endpoint and the same key as the main session, and the value of `model` is sent as the model ID unchanged. A model ID is the name the service gives a model (for example, `gpt-4o-mini`). The `provider/id` form in `models.json` is how tau tells apart "which model on which service"; the two are not the same thing. So:

- If the main session is on some service, setting `model` to the ID of another model that service provides works.
- Writing `provider/id`, or a model ID that only another service has, does not switch to that service. The whole string is sent as the model ID to the main session's current service, which usually replies with a "model not found" error, and the subagent fails.

To run a subagent on another model service, for now you have to switch the main session to that service first (`/model`) and then send the subagent.

`/agents` lists the subagents you can use, along with where each comes from and which tools and settings it has. In the TUI, select one to view its system prompt.

## IDs and names

Every subagent has an ID `sub-N`: one for each foreground, background, parallel, and chain step. The ID appears in the result: at the end for single and background runs (`[agent id: sub-3]`), and in each section heading for parallel and chain runs. The model uses the ID or the name to continue talking to it.

A name can be reused by a new subagent. When the model sends a message by name and that name last pointed to the older subagent, the tool first warns which subagent the name now points to. The model then sends again to reach the new one, or uses the ID to reach the old one.

## Continuing a conversation: `send_message`

The model uses `send_message {to, message, summary?}` to message a subagent, where `to` is the ID or name. What happens depends on that subagent's state:

| Subagent state | Result |
|---|---|
| Finished (completed, failed, or stopped by the model with `task_stop`) | Continues in the background with all its earlier messages plus this one. The tool returns immediately, and the result comes back as a follow-up message. For which settings match the first run, see the note after this table |
| Running in the background | The message enters its conversation before its next request to the model |
| Stopped by you in `/tasks` | Refused: `… was cancelled by the user; it cannot be resumed.` |
| Not found | An error listing the subagents you can message |

When a finished subagent continues, its tool list and the instructions from its definition are the same as in the first run. Model, permission mode, and thinking level depend on whether they were set explicitly:

| Setting | Set explicitly the first time | Not set the first time |
|---|---|---|
| Model | `model` in the definition: still used | The main session's **current** model |
| Permission mode | `mode` in the definition: the stricter of it and the main session's current mode | The main session's **current** mode |
| Thinking level | `effort` in the definition or the call: still used | The main session's **current** thinking level |

So if the main session changed settings in the meantime with `/model`, `/mode`, or `/thinking`, a subagent that did not set these explicitly follows the change when it continues. To give a subagent fixed settings every time, set them in its definition.

`summary` is a one-line preview for you. A message sent to a subagent can only direct its task; it does not count as your approval and cannot change its permissions.

## Viewing and stopping

`/tasks` lists background subagents, background commands, and scheduled tasks. In the TUI, select a running subagent and choose `View` to see its recent tool calls and the end of its reply (the last 18 lines), or `Stop` to stop it. A finished one shows its answer. You can also type `/tasks <id>` to view one and `/tasks stop <id>` to stop it.

The two ways of stopping differ:

| Who stops it | How | Can `send_message` continue it afterwards |
|---|---|---|
| The model | `task_stop` with `sub-N` or the name | Yes |
| You | `Stop` in `/tasks`, or `/tasks stop <id>` | No |

A foreground subagent stops together with the turn that sent it: press Esc to abort the current turn.

## Saving and resuming

When a subagent ends, its messages are saved to `<session file path without .jsonl>/subagents/<id>.jsonl`, and its name, task, tools, and state go to a `.meta.json` file with the same name. After you resume a session with `--continue`, `--session`, or `/resume`, the model can still continue these subagents with `send_message`. New subagent IDs continue from the highest existing ID.

Three things differ after resuming:

- **Find it by ID.** A resumed session does not know the old names at first, so `to` in `send_message` has to be `sub-N`. Once the subagent has been contacted by ID, its name works again. When a name is not found, the list of "subagents you can message" in the error also leaves out those not yet contacted by ID. You can find IDs in earlier tool results (`[agent id: sub-3]`) or in the file names under the `subagents/` directory.
- **Only finished subagents are saved.** Saving happens when a subagent ends. When you exit tau normally, subagents still running in the background are stopped and saved with a stopped state, and you can continue them after resuming. When the process is killed (the terminal is closed directly, or it is killed by a signal), subagents still running are not saved; if it was their first run, they cannot be found after resuming.
- **Ones you stopped still cannot continue.** For a subagent you stopped in `/tasks`, `send_message` still refuses after resuming.

## Running in its own worktree

A subagent with `isolation: "worktree"` works in a temporary git worktree, so several subagents changing code in parallel do not affect one another.

- The worktree is at `<repo>/.tau/worktrees/agent-<id>`, on branch `worktree-agent-<id>`. When the name is taken, a number suffix is added, such as `agent-sub-1-2`. The rules for the starting point, `.worktreeinclude`, and `worktree.symlinkDirectories` are the same as for `tau --worktree`; see [worktrees.md](worktrees.md).
- Its file tools, `bash`, and `powershell` all run in this worktree. It cannot run background commands and has no `monitor`.
- If it ends with no changes and no new commits, the worktree and branch are both deleted, and the result ends with `[worktree removed: no changes]`.
- If it ends with changes or new commits, the worktree is kept, the result ends with `[worktree kept: <path> on branch <branch>]`, and the main session decides how to merge. When you continue this subagent with `send_message`, it returns to this worktree; if the worktree has been deleted, a new one is created.
- The current directory must be inside a git repository; otherwise this subagent fails to start.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `Unknown agent "x". Available: …` | No subagent has this name. Use `/agents` to see the available names; your own definitions need `name` and `description` |
| Definitions in the project's `.tau/agents/` do not appear in `/agents` | Project-level definitions load only in trusted projects. tau asks whether to trust a project only when it has resources such as settings, extensions, or skills; a project with only `.tau/agents/` is never asked, and its definitions are not loaded. Add a `.tau/settings.json` to the project (its content can be `{}`), restart, and choose to trust it. See [skills.md](skills.md) for project trust |
| `Too many parallel tasks (N). Max is 8.` | More than 8 parallel tasks. Send them in two batches, or use a chain instead |
| A subagent in `/agents` is marked with `!` | The frontmatter has an invalid value and that field did not take effect. Fix it as the message says |
| A subagent reports `--worktree needs a git repository` | It used `isolation: "worktree"`, but the current directory is not in a git repository |
| `… was cancelled by the user; it cannot be resumed.` | You stopped this subagent in `/tasks`. Have the model send a new one |
| A subagent with `model` fails as soon as it starts, with an error such as model not found | `model` can only name a model ID on the main session's current model service; `provider/id` or another service's model does not switch services. See [Defining your own subagents](#defining-your-own-subagents) |
| A tool listed in the definition's `tools` is missing from the subagent | The name is not registered in the main session and was skipped: the name is misspelled, or the main session started in `read-only` and so has no tools that write files or run commands, or the matching MCP server is not connected |
| After resuming, `send_message` reports `No subagent "name"` | After resuming, contact the subagent once by ID (`sub-N`) before its name works. See [Saving and resuming](#saving-and-resuming) |
| A subagent reports `Prompt exceeded N turns without completing` | It reached `maxTurns` from its definition. Raise it, or split the task into smaller ones |

## Related

- [worktrees.md](worktrees.md): worktree location, starting point, and cleanup rules
- [permissions.md](permissions.md): permission modes and approvals
- [hooks.md](hooks.md): hooks that fire when a subagent starts and ends
- [skills.md](skills.md): project trust
