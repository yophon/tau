# Settings (settings.json)

`settings.json` holds the tau CLI's long-term configuration: which model to use at startup, the proxy, which tools are on by default, auto-compaction and retry parameters, how the terminal UI (TUI) displays things, and so on. Command-line options and environment variables only affect a single run. To make a setting apply every time, put it here.

```json
{
	"httpProxy": "http://127.0.0.1:7890",
	"defaultTools": ["+tool_search"],
	"shellCommandPrefix": "shopt -s expand_aliases\nsource ~/.bash_aliases",
	"retry": { "maxRetries": 5 },
	"externalEditor": "code --wait"
}
```

Save the content above as `~/.tau/settings.json` and new sessions pick it up. Keys such as `httpProxy` are read only once, when the process starts: if tau's resident server is already running in the background, you also need to run `tau serve restart`. For when each key is read, see "When changes take effect" below.

## Two files

| File | Scope | When it is read |
|---|---|---|
| `~/.tau/settings.json` (global settings) | All your projects on this machine | Always |
| `<project>/.tau/settings.json` (project settings) | This project; usually committed with the repository | Only after the project is trusted. The exceptions are `permissions.deny` and `permissions.ask`, which always apply |

A "trusted project" is a directory for which you answered yes when tau asked `Trust this directory and load its project resources?`. Project settings can configure things that run code, such as hooks and extensions, so tau does not use them until you confirm. When the file's contents change, tau asks again. `/trust` changes this decision at any time.

In an untrusted project, only one part of the project settings still takes effect: the `deny` and `ask` rules under `permissions`. These rules can only make tau deny a call or ask one more time; they never loosen a restriction, so they apply without waiting for trust. `allow`, `additionalDirectories` and `defaultMode` under the same `permissions`, like every other key, wait until the project is trusted. If tool calls are denied or always need approval in a repository you have never trusted, check its `.tau/settings.json` for such rules first.

When both files exist, project settings override global settings as follows:

- Keys whose values are objects (such as `retry` and `compaction`) are merged subkey by subkey. If the project only sets `retry.maxRetries`, `retry.baseDelayMs` from the global settings still applies.
- The three lists `extensions`, `skills` and `prompts` are concatenated, global entries first.
- `defaultTools`: if the project's list contains only `+name` and `-name` entries, it is appended to the global list; if it contains a name without a sign, it replaces the global list entirely.
- For all other keys, the project's value replaces the global one.

Besides these two files, permission rules are also read from `<project>/.tau/settings.local.json`; see [Permissions](permissions.md).

### Keys that only work in global settings

The following keys have no effect in project settings. They are either needed before tau asks about project trust, or should be decided only by you:

`httpProxy`, `httpIdleTimeoutMs`, `defaultProvider`, `defaultModel`, `defaultThinkingLevel`, `webSearch`, `shell.envAllow`, `audit.details`, `tui.*`, `worktree.*`, `daemon.*`, `loopDetection`.

## When changes take effect

Different keys are read at different times. First work out which process your session runs in:

- When you run `tau` in a terminal to open the TUI, or start it with `--mode acp`, the session runs in the resident server (daemon) by default. The resident server is a tau process that stays in the background. It starts automatically the first time it is needed and keeps running after you quit the TUI. `tau serve status` shows whether it is running.
- With `-p`, `--repl`, `--mode json`, `--mode rpc`, or any run with `--no-daemon`, the session runs in the tau process you started.

The "Takes effect" column in the tables below uses these values:

| Value | When it is read | How to apply a change |
|---|---|---|
| Reload | When a session opens, and when you run `/reload` | Run `/reload` in the TUI, or open a new session |
| Session open | Once when a session opens (new or restored from disk); `/reload` does not reread it | Open a new session. No need to restart the resident server |
| Process start | Once when the tau process running the session starts | If the session is in the resident server, run `tau serve restart`; otherwise quit and run `tau` again |
| UI start | When you run `tau` in a terminal; read by the process in that terminal | Quit and run `tau` again. No need to restart the resident server |

So when the session runs in the resident server, only "Process start" keys keep the values from when the server started. "Reload" and "Session open" keys are reread every time a session opens, and project settings are read for the directory the session belongs to. A session that is already open in the resident server rereads no settings when you reconnect to it.

## All keys

### Models and network

| Key | Purpose | Default | Project | Takes effect |
|---|---|---|---|---|
| `defaultProvider`, `defaultModel` | The model to use at startup: a provider name and model id from `~/.tau/models.json`. Pressing Ctrl+S in the `/model` list writes these two keys | The first available model in `models.json` | No | Process start |
| `defaultThinkingLevel` | Thinking level at startup: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. `none` means no thinking and can also be written `off` | Decided by the model endpoint | No | Process start |
| `fallbackModels` | When a request fails before the answer starts and retries are used up, switch to these models in order. Write each as `provider/model`; it must be a model in `models.json`. On a switch, the UI shows a `Model fallback: …` line. `--fallback-model` on the command line takes precedence | None | Yes | Reload |
| `fallback.enabled`, `fallback.on` | Whether switching to a fallback model is allowed, and which failure reasons trigger it: `rate_limit`, `overloaded`, `network`, `auth`, `billing` | `true`, all five | Yes | Reload |
| `retry.enabled`, `retry.maxRetries`, `retry.baseDelayMs`, `retry.maxAgentDelayMs` | Automatic retry after a failed request: on/off, maximum attempts, the first wait in milliseconds (growing exponentially after that), and the cap on a single wait. The environment variables `TAU_MAX_RETRIES` and `TAU_RETRY_BASE_DELAY_MS` take precedence | `true`, 3, 2000, 60000 | Yes | Reload |
| `continueOnMaxTokens` | When a reply (without tool calls) is cut off by the output limit, automatically request again to continue writing, up to 3 times in a row | `true` | Yes | Reload |
| `httpProxy` | Default value for `HTTP_PROXY` and `HTTPS_PROXY`. Values already set in the environment take precedence | None | No | Process start |
| `httpIdleTimeoutMs` | The limit, in milliseconds, for waiting for response headers and for the next chunk of the response body. 0 means no limit | 300000 | No | Process start |
| `webSearch` | The search service used by the `web_search` tool: `provider` (`brave`, `tavily`, `exa`, `searxng`), `apiKey`, `baseUrl`. `searxng` requires `baseUrl`; the other three require `apiKey` | The first of the environment variables `BRAVE_API_KEY`, `TAVILY_API_KEY`, `EXA_API_KEY` that has a value | No | Reload |

### Tools and commands

| Key | Purpose | Default | Project | Takes effect |
|---|---|---|---|---|
| `defaultTools` | Which tools are on in new sessions, written like `--tools`: names without a sign mean only these built-in tools are on, `+name` adds one, and `-name` removes one. For how it combines with `--tools` and restored sessions, see "How the tool list is worked out" below | All built-in tools on; `tool_search` and `codemode` off by default | Yes | Reload |
| `shellPath` | Path to the bash used by the `bash` tool. A leading `~` means your home directory. If the file does not exist, startup fails with `Custom shell path not found: <path>` | Found automatically (Git Bash on Windows) | Yes | Reload |
| `shellCommandPrefix` | A script placed (on its own line) before every bash command and `!` command, for example to load aliases. Not added to PowerShell commands or hooks | None | Yes | Reload |
| `shell.envAllow` | tau does not pass environment variables whose names contain `KEY`, `SECRET`, `TOKEN`, `PASSWORD`, `PASSWD`, `AUTH` or `CREDENTIAL` to commands the model runs. List the names you still want to keep here | None | No | Session open |
| `images.autoResize` | Scale images down to fit within 2000×2000 when reading them | `true` | Yes | Reload |
| `images.blockImages` | Send no images to the model; replace them with the text `Image reading is disabled.` | `false` | Yes | Reload |
| `codemode.mode`, `codemode.inlineBudget` | How other tools are listed to the model once the `codemode` tool is on: `mode` is `on` or `only`, and `inlineBudget` is the token budget for tool declarations. At most 2 scripts run at once; extra ones queue for up to 60 seconds. The environment variable `TAU_CODEMODE_MAX_WORKERS` changes the limit | `on`, 3000 | Yes | Reload |
| `loopDetection` | When the model issues the same tool call (same name and arguments) 5 times in a row, or a sequence of 2 to 5 calls repeats 5 times in a row, tau stops it and ends the turn. On the 3rd identical call in a row, the model gets one warning first; repeated sequences get no warning and end on the 5th repetition. Identical calls in the same reply count once. `/loop-detection on` and `off` change only the current session | `false` | No | Reload |
| `checkpoints` | Before the model changes a file with `write`, `edit` or `apply_patch`, back the file up. Backups are grouped by prompt, and `/rewind` can put files back to how they were before a given prompt. Backups live in `~/.tau/checkpoints/<session>`; those unchanged for 30 days are deleted at startup. Changes made by `bash` are not backed up | `true` | Yes | Reload |
| `permissions` | Permission rules and the default mode; see [Permissions](permissions.md) | None | Yes (with limits) | Next tool call |
| `hooks` | Hooks; see [Hooks](hooks.md) | None | Yes | Reload |

#### How the tool list is worked out

The `defaultTools` and `--tools` lists accept two kinds of entries, which work differently:

- Names without a sign (or `*`) only select built-in tools, meaning these ten that read and write files and run commands: `read`, `grep`, `find`, `ls`, `write`, `edit`, `apply_patch`, `bash`, `powershell` (only on machines with PowerShell installed), `task_stop`. As soon as the list contains one name without a sign, every built-in tool it does not name is turned off. Other tools (`web_fetch`, `subagent`, MCP server tools and so on, provided by extensions) are not affected; those that were on stay on.
- `+name` turns a tool on and `-name` turns it off. Both work for built-in tools and for tools from extensions. `tool_search` and `codemode`, which are off by default, can only be turned on with `+name`.

| Entry | Result |
|---|---|
| `["-bash"]` | Turns off `bash`; everything else is unchanged |
| `["+tool_search"]` | Adds `tool_search`; everything else is unchanged |
| `["read", "grep"]` | Only `read` and `grep` remain of the built-in tools; extension tools such as `web_fetch` stay on |
| `["read", "grep", "-web_fetch"]` | Same as above, and turns off `web_fetch` |

The sources are combined in this order:

1. `defaultTools` from global settings, merged with the one from project settings (see "Two files" above for the rules).
2. `--tools` on the command line: if it contains only `+name` and `-name` entries, it is appended to the list from step 1; if it contains a name without a sign, `defaultTools` from settings is dropped entirely and only the command line counts. `--no-tools` turns off all tools.
3. When you restore a session (`-c`, `--session`, `/resume`), the session file records which tools it had on last time, and that record takes precedence over `defaultTools`. `+name` and `-name` entries in `--tools` on the command line are still applied on top of that record; a `--tools` that contains names without a sign, and `--no-tools`, decide the tool list directly and ignore the record.

When you start in the `read-only` permission mode, `write`, `edit`, `apply_patch`, `bash`, `powershell` and `task_stop` do not exist at all, and listing them does not turn them on; see [Permissions](permissions.md). In the TUI, run `/tools` to see which tools are actually on.

### Sessions and context

| Key | Purpose | Default | Project | Takes effect |
|---|---|---|---|---|
| `compaction.enabled`, `compaction.reserveTokens`, `compaction.keepRecentTokens` | Automatic compaction: on/off, tokens reserved for the reply, and tokens of recent content kept verbatim after compaction | `true`, 16384, 20000 | Yes | Reload |
| `compaction.model` | Use a different model for compaction summaries and branch summaries, written as `provider/model` (from `models.json`). If it is wrong, startup prints a notice and keeps using the current model | The current model | Yes | Reload |
| `branchSummary.reserveTokens` | Tokens reserved when `/tree` generates a summary on switching branches | Same as `compaction.reserveTokens` | Yes | Reload |
| `branchSummary.skipPrompt` | When `/tree` switches branches, do not ask whether to generate a summary; just skip it | `false` | Yes | Reload |
| `steeringMode`, `followUpMode` | Whether the messages you queue while the model works are delivered one at a time (`"one-at-a-time"`) or all together (`"all"`) | `"one-at-a-time"` | Yes | Reload |
| `maxTurnsPerPrompt` | The maximum number of turns the model may run for one prompt; a positive integer | No limit | Yes | Reload |
| `sessionDir` | Directory for session files; relative paths are relative to the working directory. `--session-dir` on the command line takes precedence. The `session_search` tool also searches this directory | `~/.tau/sessions/<project>` | Yes | Session open |
| `session.autoTitle` | After the first turn, have the model give the session a title. The environment variable `TAU_AUTO_TITLE`, set to `0` or `1`, takes precedence | `true` | Yes | Reload |
| `session.dirtyRepoGuard` | Ask before switching sessions when the repository has uncommitted changes | `false` | Yes | UI start (changes made in `/settings` apply immediately) |
| `askUser.wait` | After the `ask_user` tool asks a question, wait for your answer before continuing. When `false`, the model carries on and your answer arrives later | `false` | Yes | Reload |
| `treeFilterMode` | The filter `/tree` opens with: `default`, `no-tools`, `user-only`, `labeled-only`, `all` | `default` | Yes | Reload |

### Extensions, skills and prompt templates

| Key | Purpose | Default | Project | Takes effect |
|---|---|---|---|---|
| `extensions` | Additional extension files or directories, loaded after `~/.tau/extensions`. Relative paths in global settings are relative to `~/.tau`; in project settings, relative to the project's `.tau`. Paths that cannot be found are skipped with a notice | None | Yes | Reload |
| `skills`, `prompts` | Additional skill and prompt template paths (directories or single `.md` files); relative paths follow the same rule as `extensions`. For example, `"skills": ["~/.claude/skills"]`. See [Skills and instruction files](skills.md) | None | Yes | Reload |
| `enableSkillCommands` | When `false`, `/skill:name` does not appear in the slash menu or `/help`; typing it by hand still works | `true` | Yes | Reload |

### Terminal UI

| Key | Purpose | Default | Project | Takes effect |
|---|---|---|---|---|
| `tui.mode` | Whether the TUI runs full screen (`fullscreen`) or in the terminal's main screen (`inline`). `--inline`, `--fullscreen` and the environment variable `TAU_TUI_MODE` take precedence | `fullscreen` | No | UI start |
| `tui.notify` | Send desktop notifications when the window is in the background. `off` also turns off notifications from the `push_notification` tool | `auto` | No | UI start |
| `tui.title` | Show run status and progress in the terminal title | `true` | No | UI start |
| `tui.showReasoning` | Show the model's reasoning in full instead of collapsing it to one line | `false` | No | UI start |
| `tui.doubleEscapeAction` | What pressing Esc twice with an empty input box does: `tree`, `fork`, `none` | `tree` | No | UI start |
| `externalEditor` | The editor command opened by Ctrl+G, `/memory edit` and `/keybindings` | `$VISUAL`, then `$EDITOR`; if neither is set, `notepad` on Windows and `nano` elsewhere | Yes | Reload |
| `statusLine` | A custom status line; see [Status line](statusline.md) | None | Yes | On the next refresh after the file changes |

### Worktrees, the resident server and auditing

| Key | Purpose | Default | Project | Takes effect |
|---|---|---|---|---|
| `worktree.baseRef`, `worktree.symlinkDirectories` | Which commit `tau --worktree`, the `enter_worktree` tool and isolated subagents branch from (`fresh` or `head`), and which directories are brought into the worktree as symbolic links; see [Worktrees](worktrees.md) | `fresh`, none | No | Process start |
| `daemon.autoStart` | When you open the TUI or start with `--mode acp` and no resident server is running, start one in the background first. When `false`, tau does not start one automatically, but still connects to a server that is already running; to skip the resident server for one run, add `--no-daemon` | `true` | No | UI start |
| `daemon.remote.listen` | The address the resident server offers to phones and other devices, in the form `ws://HOST:PORT`. `tau serve remote on [--listen …]` writes this key and `tau serve remote off` deletes it. If the resident server is running when you run either command, tau restarts it so the new value takes effect; if it is not running, only the setting changes and the server is not started | Off (`remote on` without `--listen` writes `ws://0.0.0.0:7700`) | No | Resident server start |
| `daemon.shutdownGraceSeconds` | When the resident server stops, how many more seconds turns in progress may run; an integer from 0 to 300 | 60 | No | Each time you run `tau serve stop` or `restart` |
| `audit.details` | Whether the audit log records a summary of tool arguments (`summary`) or nothing (`none`); see [Audit](audit.md) | `summary` | No | Session open |

For how to use the resident server itself, see [The resident server](daemon.md).

## Keys that tau writes itself

The following actions change the settings files. Other keys in the file are left as they are:

- Pressing Ctrl+S in the `/model` list: writes `defaultProvider` and `defaultModel` in global settings.
- `/settings`: writes `tui.mode`, `tui.showReasoning`, `tui.doubleEscapeAction` and `session.dirtyRepoGuard` in global settings.
- `/statusline off`: deletes `statusLine` from global settings.
- `tau serve remote on` and `off`: write or delete `daemon.remote` in global settings.
- `/permissions`: writes `permissions` in global settings, project settings or `settings.local.json`, depending on the location you choose.
- Choosing to remember a directory in `/add-dir`, or choosing "always allow" during approval: writes `permissions` in `<project>/.tau/settings.local.json`.

## Troubleshooting

**A setting I wrote has no effect.** Check in this order:

1. Is the file valid JSON? Settings files are parsed as strict JSON, with no comments or trailing commas. If parsing fails, the whole file is treated as empty. tau prints only one line, a permission-rule diagnostic on standard error when a session opens, `permissions: <file>: not valid JSON (…); none of its rules are in force`, and gives no notice per key. When the session runs in the resident server, that line is printed by the server process and does not appear in your terminal; run `/permissions` in the TUI and the same message is listed under Problems. You can check with `node -e "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'))" ~/.tau/settings.json`.
2. Are the value's type and range correct? A key with the wrong type or an out-of-range value is ignored on its own, also without a notice. For example, `daemon.shutdownGraceSeconds` set to 500 or `retry.baseDelayMs` set to 0 has no effect.
3. Is the key one that only works in global settings (see the list above)?
4. Is the project the project settings belong to trusted? Ways of running where nobody can be asked (`-p` with standard input not a terminal, `--mode json`) do not ask about trust, and projects you have not agreed to before are treated as untrusted. In an untrusted project, only `permissions.deny` and `permissions.ask` in the project settings take effect.
5. When is the key read (see "When changes take effect" above)? For "Process start" keys, run `tau serve restart` when the session runs in the resident server; for "Session open" keys, open a new session; for "UI start" keys, quit and run `tau` again.

**Changing a setting reports `not valid JSON`.** When the file is not valid JSON, none of the actions in the previous section write to it, and the file stays as it is: the first four report `<file> is not valid JSON (…); fix it first. Nothing was written.` (as an error in `/model` and `/settings`, and in the output of `/statusline off` and `tau serve remote`), and `/permissions` and `/add-dir` report `<file> is not valid JSON (…); fix it first`. Fix the file first. When `<project>/.tau/settings.local.json` is invalid, the approval panel no longer offers `Always allow in this project: …`, because that option stores its rule in this file. `Allow all edits this session` for file edits writes no file, so it still appears. After editing a file by hand, make sure it parses first.

## Related

- [Permissions](permissions.md): how to write the `permissions` key
- [Hooks](hooks.md): how to write the `hooks` key
- [Status line](statusline.md): how to write the `statusLine` key
- [Installation and first run](install.md): model endpoints and `models.json`
- [Troubleshooting](troubleshooting.md)
