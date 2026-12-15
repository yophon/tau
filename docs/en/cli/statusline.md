# Custom status line

The bottom of the terminal interface (TUI) has a built-in line of status information. You can add your own status line above it: configure a command in `settings.json`, tau passes it the session information as JSON, and each line the command prints is shown there. Common uses are showing the model, context usage, git branch, and cost.

```json
{
	"statusLine": {
		"type": "command",
		"command": "bash ~/.tau/statusline.sh",
		"padding": 0,
		"refreshInterval": 5
	}
}
```

The configuration format and the field names on standard input match Claude Code's `statusLine`, so existing status line scripts usually work as they are.

If you do not want to write a script yourself, type `/statusline show the model, context percentage and git branch` in the TUI. tau has the model write `~/.tau/statusline.sh` and update the global settings; changing the settings file needs your approval. `/statusline` without arguments writes one that shows "model, context percentage, git branch". `/statusline off` removes `statusLine` from the global settings.

## Settings

| Key | Meaning | Default |
|---|---|---|
| `type` | Must be `"command"`; can be omitted | `"command"` |
| `command` | The command to run; required | None |
| `padding` | Extra spaces added before each line | 0 |
| `refreshInterval` | In addition to the triggers described below, run again every this many seconds; minimum 1 | No timed runs |

- A setting in `~/.tau/settings.json` (global settings) always applies. A setting in the project's `.tau/settings.json` applies only after the project is trusted, and then takes precedence over the global one.
- After the settings file changes, the next trigger reads the new configuration; no restart is needed.
- If `statusLine` is not an object, `type` is not `"command"`, or `command` is empty, the whole entry is ignored without any warning.
- The command runs in the tau process in your current terminal, even when the session itself runs in the resident server (daemon). So its environment variables are this terminal's full environment, plus the terminal size in `COLUMNS` and `LINES`.
- The command runs in bash, which is Git Bash on Windows. The `shellPath` setting has no effect on the status line command.
- Windows has one exception: when the command contains a drive path such as `C:\…` or `C:/…`, a `.bat` or `.cmd` file, or a `%name%` variable, or starts with a built-in Windows command such as `cmd`, `powershell`, or `dir`, the whole command runs in `cmd.exe` instead. The same happens when Git Bash cannot be found on the machine. To have the command run reliably in Git Bash, write paths as `~/…` or `/c/Users/…`.
- The command's working directory is the directory where tau started (the worktree's directory when started with `--worktree`), and it does not change when the session changes directory. When you need the session's current directory, read the `cwd` field from the input.

## When it runs

It runs once whenever the status may have changed: on startup and when switching sessions, after each assistant reply, when compaction finishes, when the permission mode changes, when the model or thinking level changes, after `/add-dir`, and when `refreshInterval` comes due.

- Multiple triggers within 300 milliseconds are merged into one.
- When a new run starts, the previous run is killed if it has not finished.
- The command has no fixed timeout. A slow command makes the status line lag, so cache the results of slow operations.

## Output

- Each line of standard output is shown as one line. ANSI colors and OSC 8 links are supported. Anything wider than the terminal is cut off.
- Output is shown only when the exit code is 0 and there is at least one non-empty line. When the command fails or prints nothing, the custom lines are not shown, and the built-in status is unaffected.

## Standard input

The command reads one JSON object from standard input:

```json
{
	"session_id": "019a…",
	"session_name": "parser",
	"transcript_path": "/home/me/.tau/sessions/…/x.jsonl",
	"cwd": "/work/proj/.tau/worktrees/fix-login",
	"model": { "id": "deepseek/deepseek-flash", "display_name": "deepseek/deepseek-flash" },
	"workspace": {
		"current_dir": "/work/proj/.tau/worktrees/fix-login",
		"project_dir": "/work/proj",
		"added_dirs": [],
		"git_worktree": "fix-login"
	},
	"version": "0.2.0",
	"cost": { "total_cost_usd": 0.0123, "total_duration_ms": 45000 },
	"context_window": {
		"total_input_tokens": 15234,
		"total_output_tokens": 4521,
		"context_window_size": 1000000,
		"used_percentage": 1.5,
		"remaining_percentage": 98.5,
		"current_usage": {
			"input_tokens": 8500,
			"output_tokens": 1200,
			"cache_creation_input_tokens": 0,
			"cache_read_input_tokens": 2000
		}
	},
	"exceeds_200k_tokens": false,
	"thinking": { "enabled": true },
	"effort": { "level": "high" },
	"worktree": {
		"name": "fix-login",
		"path": "/work/proj/.tau/worktrees/fix-login",
		"branch": "worktree-fix-login",
		"original_cwd": "/work/proj",
		"original_branch": "main"
	},
	"permission_mode": "supervised",
	"provider": "deepseek"
}
```

The example above is a session opened with `tau --worktree fix-login`. Some fields whose meaning is not obvious from the name:

| Field | Meaning |
|---|---|
| `model.id`, `model.display_name` | The two are the same: the model name shown in the tau interface. For models from `models.json`, it is `provider/model id` |
| `cwd`, `workspace.current_dir` | The session's current working directory; the two are the same |
| `workspace.project_dir` | The directory where tau started; when the input has a `worktree` field, the main repository's directory |
| `workspace.added_dirs` | Other working directories added with `--add-dir`, `/add-dir`, or settings |
| `cost.total_cost_usd` | The session's total cost so far, in US dollars |
| `cost.total_duration_ms` | Milliseconds elapsed since the TUI was opened this time |
| `context_window.total_input_tokens`, `total_output_tokens` | The session's total input tokens (including cache reads and writes) and output tokens so far |
| `context_window.used_percentage`, `remaining_percentage` | The current context as a percentage of the model's context window, and the percentage remaining, to one decimal place |
| `context_window.current_usage` | Token usage of the most recent assistant reply |
| `exceeds_200k_tokens` | Whether the current context exceeds 200,000 tokens |
| `thinking.enabled`, `effort.level` | Whether thinking is on, and the current thinking level. When the level is `none`, `enabled` is `false` |

### Missing, `null`, and 0

Before a script reads a number, it needs to tell apart three cases that mean different things:

- **The field is absent**: tau does not have this information. `jq` returns `null` for it.
- **The field is `null`**: the field is always present, but the value cannot be computed right now.
- **The number 0**: it really is 0. For example, `total_input_tokens` is 0 at the start of a session.

| Field | Case |
|---|---|
| `session_id`, `session_name`, `transcript_path` | Absent when the information does not exist (for example, the session has no name or has not been saved) |
| `cost.total_cost_usd` | A number when the total cost is above 0, otherwise `null`; never 0. A `null` has two possible causes that a script cannot tell apart: the model has no prices configured, or prices are configured but no cost has been incurred yet (the session just started, or the price itself is 0) |
| `context_window.context_window_size`, `used_percentage`, `remaining_percentage` | `null` when the model's context window size is unknown. When the size is known, `used_percentage` is 0 for a session that just started |
| `context_window.current_usage` | `null` before there is any assistant reply |
| `thinking`, `effort` | Both absent when the thinking level is unknown |
| `workspace.git_worktree`, `worktree` | Absent when the session is not in a worktree managed by tau; see below |
| `worktree.original_branch` | Absent when the main repository was not on any branch at the time |
| `version`, `provider` | Absent when unknown |

All other fields are always present. In `jq`, `.cost.total_cost_usd // empty` prints nothing when the value is `null` or the field is missing, which is useful for deciding whether to show that part. Do not write `// 0`, which would show "unknown" as 0.

`workspace.git_worktree` and `worktree` appear in two cases:

- The session was opened with `tau --worktree`.
- The session runs in the tau process you started (for example, with `--no-daemon`), and the model entered a worktree mid-conversation with the `enter_worktree` tool.

When the session runs in the resident server and the model enters a worktree with `enter_worktree`, these two fields do not appear; only `cwd` and `workspace.current_dir` change to the worktree's directory.

`permission_mode` and `provider` are fields tau adds; Claude Code's input does not have them. When the session runs in the resident server, `provider` is the provider of the model chosen from settings and `-m` when you started tau in this terminal, and it does not follow the model the session actually uses (for example, after resuming a session that uses another model, or switching providers with `/model`). To get the current model's provider, take the part of `model.id` before the `/`. For how to configure model prices and context window sizes, see [Installation and first run](install.md).

## Example

Save the script below as `~/.tau/statusline.sh`. It shows the model, context usage, and git branch:

```bash
#!/usr/bin/env bash
input=$(cat)
model=$(echo "$input" | jq -r '.model.display_name')
used=$(echo "$input" | jq -r '.context_window.used_percentage // empty')
branch=$(git branch --show-current 2>/dev/null)
printf '\033[36m%s\033[0m' "$model"
[ -n "$used" ] && printf ' · ctx %s%%' "$used"
[ -n "$branch" ] && printf ' · \033[33m%s\033[0m' "$branch"
echo
```

Without jq installed, you can read fields with node:

```bash
model=$(node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).model.display_name))' <<< "$input")
```

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| The status line does not appear | First run the command by hand in a terminal and feed it some JSON: `echo '{"model":{"display_name":"x"},"context_window":{}}' \| bash ~/.tau/statusline.sh; echo "exit=$?"`. Nothing is shown when the exit code is not 0 or there is no output |
| It is configured but never runs | `statusLine` must be an object, `type` must be omitted or `"command"`, and `command` must not be empty; otherwise the whole entry is ignored without a warning. A setting in project settings also requires the project to be trusted |
| On Windows the command reports that `jq` or a path is not found | The command runs in Git Bash, so make sure Git Bash can find the programs it uses. Write paths as `~/…` or `/c/Users/…`; with `C:/Users/…`, the whole command runs in `cmd.exe` instead, and `bash` in the command may not find Git Bash |
| The percentage is always empty | `used_percentage` is `null`: tau does not know this model's context window size. Set `contextWindow` for the model in `models.json`, and handle `null` in the script as well |
| The cost is always empty | `total_cost_usd` is `null`. If it is still `null` after a few turns, the model has no prices configured; a session that just started is also `null` until it incurs a cost |
| The status line updates a beat late | The command takes a long time. Each new trigger kills the previous run, so if it keeps getting interrupted it never updates. Make the command faster |
| Still shown after `/statusline off` | It only removes `statusLine` from the global settings. Remove one in project settings by hand |

## Related

- [Settings](settings.md): the two settings files and project trust
- [Hooks](hooks.md): running commands at fixed points
- [Worktrees](worktrees.md): the feature behind the `worktree` field
- [Troubleshooting](troubleshooting.md)
