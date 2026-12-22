# Troubleshooting

This page is organized by symptom. Each entry first says how to confirm the cause, then how to fix it. The quoted English text is exactly what tau prints, so you can use it to search this page.

Before you change anything, these three commands send no request to the model, so you can use them first to see where things stand:

```bash
tau --version          # which version is running
tau --list-models      # the models tau can use from ~/.tau/models.json
tau serve status       # whether the resident server is running, and its version
```

In the terminal interface (TUI), `/diagnostics` lists the loaded extensions, skills, and prompt templates along with their warnings, and `/session` shows the current session's file and id.

## No model at startup

| Printed text | Cause | Fix |
|---|---|---|
| `No model configured. Describe your models once in ...` | There is no `~/.tau/models.json`, and no endpoint and model name were given | Set `TAU_BASE_URL` and `TAU_MODEL`, or create `models.json`. See [Installation and first run](install.md#configuring-a-model) |
| `No model in ... has a usable API key, and no --base-url/--model was given.` | `models.json` exists, but no model in it can be used to start: no model's `apiKey` resolves to a value; or the file is invalid and every entry was skipped (see the `Warning:` lines above); or `--api-key` or `--provider` was given on the command line without both an endpoint and a model name | When `apiKey` is written as `$NAME`, make sure `NAME` is exported in the current shell; when written as `!command`, make sure the command prints the key within 15 seconds. If there are `Warning:` lines, fix the file as they say first |
| `--provider anthropic requires an API key (...)` | The `anthropic`, `openai-responses`, and `google` protocols require a key | Use `-k`, the vendor's environment variable, or set both `TAU_API_KEY` and `TAU_PROVIDER`. If a line `Not sending ...` appears above it, the key in your environment was not configured with the URL; set what that line says |
| `Warning: ...models.json: invalid JSON (...)` | The file is not valid JSON | Fix it at the position given in parentheses. JSON allows no comments and no trailing commas |
| `Warning: ...: "baseUrl" is required for openai-completions; skipped` | This model has no endpoint and was skipped | Add `baseUrl` to the provider or the model |
| `Warning: ...: api "..." is not supported (...); skipped` | `api` names an unsupported protocol | Change it to one of `openai-completions`, `anthropic-messages`, `openai-responses`, `google-generative-ai` |
| `Model "..." exists on several providers; use provider/id.` | The id given with `-m` exists under several providers | Use the full name, for example `-m deepseek/deepseek-chat` |

## Environment variables or configuration changes have no effect

Check in this order:

1. **`models.json` takes precedence over environment variables.** As long as `~/.tau/models.json` has a usable model, `TAU_BASE_URL`, `TAU_API_KEY`, and `TAU_MODEL` have no effect. To pick a model, use `-m`; see [Installation and first run](install.md#which-model-is-used-at-startup). To use another endpoint temporarily, give `--base-url`, `--api-key`, or `--provider` on the command line.
2. **`TAU_BASE_URL` and `TAU_API_KEY` apply to one protocol only.** They belong to the protocol named by `TAU_PROVIDER`, which is `openai` when `TAU_PROVIDER` is not set. If you start with `--provider anthropic` and set only `TAU_API_KEY`, that key is not used. Also, a key is only sent to the URL configured in the same place (see [Installation and first run](install.md#one-endpoint-from-environment-variables-or-options)); when a key in your environment is not used for that reason, startup prints a line `Not sending ...`.
3. **Invalid variable values are ignored, with a line `Ignoring ...`.** For example, `Ignoring TAU_PROVIDER="claude" (expected one of: ...)` or `Ignoring TAU_STALL_TIMEOUT_MS="120s" (expected a whole number >= 0)`. Watch the output at startup.
4. **The resident server (daemon) is still using the configuration from when it started.** By default the terminal interface connects to the resident server in the background, and the session runs in the server process, not in the process of the terminal in front of you. The server reads `models.json`, keys, and environment variables when it starts, along with `defaultModel`, `defaultProvider`, `defaultThinkingLevel`, `httpProxy`, `httpIdleTimeoutMs`, `worktree`, and `daemon.remote.listen` from global settings. Changing environment variables in your terminal afterwards has no effect on it, and commands the model runs also see the environment variables from when the server started. After changing any of these, run `tau serve restart`. Other settings do not need a server restart: they are read when a session opens, and most are also reread on `/reload`; for when each key takes effect, see [Settings](settings.md#when-changes-take-effect). To check whether this is the cause, try again with `--no-daemon`.
5. **Project configuration is not trusted.** See "Project configuration, skills, or MCP servers are not loaded" below.

## The settings file has no effect, or changes are not saved

tau does not use what is wrong in `settings.json`, and says so when a session opens and on `/reload`, one line each, starting with `settings:`:

- **If the whole file is not valid JSON**, it is treated as empty. JSON allows no comments and no trailing commas. The line says `<file>: not valid JSON (...); none of its settings are in force`.
- **If a key has the wrong type or value**, only that key is ignored, and the line says what it should be. Misspelled key names are not reported; check them against the key tables in [Settings](settings.md).
- **Some keys work only in global settings** `~/.tau/settings.json` and have no effect in project settings, such as `defaultModel`, `httpProxy`, `worktree`, and `daemon`.
- **Project settings** `.tau/settings.json` are read only in trusted projects. Their `permissions.deny` and `permissions.ask` rules are the exception: they apply in untrusted projects too.

When the file is invalid, operations that rewrite settings (`/settings`, `/statusline off`, `tau serve remote on`, and so on) write nothing and report which file is wrong and why (`<file> is not valid JSON (...); fix it first. Nothing was written.`); the file stays as it is. Fix the file first. After editing `settings.json` by hand, you can check that it parses:

```bash
node -e "JSON.parse(require(\"fs\").readFileSync(process.argv[1], \"utf8\"))" ~/.tau/settings.json
```

## Cannot reach the model

When a request fails, tau first decides whether the failure is temporary. Connection failures, timeouts, `429`, `500`, `502`, `503`, `504`, `overloaded`, and the like are temporary failures. By default they are retried automatically 3 times, with delays growing exponentially from 2 seconds; the interface shows `Retrying in 2s (1/3): ...`, and an error is reported only after the retries run out. Other failures (such as `HTTP 400`, `401`, `403`, `404`) are not retried and are reported right away.

| Error | Cause | Fix |
|---|---|---|
| `Network request failed: ...` | Could not connect to the service: wrong address, DNS lookup failed, a proxy is needed, or the service is not running | Check the endpoint; for a local service, first make sure it is running; for proxies, see the next item |
| `HTTP 404: ...` | The address connected, but the path is wrong | With the `openai` protocol tau requests `<endpoint>/chat/completions`, so the endpoint usually needs `/v1`, for example `https://api.deepseek.com/v1`. The model name may also be wrong |
| `Waiting for response headers timed out: no data for 120000ms`, or `Response stream timed out: no data for 120000ms` | The service sent no data within 120 seconds | If the model is simply slow, raise this limit (in milliseconds) with `TAU_STALL_TIMEOUT_MS`, or set it to `0` to turn the check off |
| `Stream ended without finish_reason` | The service's streamed reply ended without a finish reason | For such services, set `TAU_SUPPORTS_FINISH_REASON=0` |

**Proxies.** All of tau's network requests (models, `web_fetch`, MCP, OAuth sign-in) honor `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY`. You can also write `"httpProxy": "http://127.0.0.1:7890"` in `~/.tau/settings.json`, which serves as the default when those two environment variables are not set. When a local service (such as `http://localhost:11434`) is caught by the proxy, add it to `NO_PROXY`.

**Tuning retries.** `TAU_MAX_RETRIES` sets the number of retries (`0` turns them off), and `TAU_RETRY_BASE_DELAY_MS` sets the wait before the first retry.

## 401 or 403

The error looks like `HTTP 401: ...`, with the service's original response after the colon (at most the first 2000 characters). The key is invalid or expired, or it was sent to another vendor's address. These errors are not among those retried automatically.

1. Confirm which key tau actually uses. With `models.json`, it is the value resolved from that provider's `apiKey` field; otherwise it is `-k`, or the key variable configured in the same place as the URL (`TAU_API_KEY` with `TAU_BASE_URL`, `OPENAI_API_KEY` with `OPENAI_BASE_URL`; the rules are in [Installation and first run](install.md#one-endpoint-from-environment-variables-or-options)).
2. Confirm that the key and the endpoint belong to the same vendor. When a key in your environment was not configured with the URL, tau does not send it and prints a line `Not sending ...` at startup. For example, with `TAU_BASE_URL` and `OPENAI_API_KEY` set but no `TAU_API_KEY`, requests carry no key, and the service most likely answers 401.
3. A 403 can also mean the key has no access to that model, or the service restricts access by region or IP. Go by the service's original response.

## 429 or a busy service

Errors such as `HTTP 429`, `HTTP 503`, `overloaded`, and `rate limit` are temporary, and tau retries them automatically; when the service's response headers say how long to wait, tau waits that long. There are a few exceptions:

- When the service's text indicates a quota or balance problem (such as `insufficient_quota`, `quota exceeded`, or `billing`), tau does not retry, because waiting does not help. You need to top up or switch keys.
- When the wait the service asks for exceeds the limit (60 seconds by default, `retry.maxAgentDelayMs` in settings), tau stops waiting, treats this request as failed, and you can try again later. If there were retries before this, the final message says `Server requested ...s retry delay (max: ...s)`; if the very first failure exceeds the limit, you see the service's original error.

If you often hit rate limits, you can configure a fallback model. After the retries run out, tau switches to it and continues when both of these hold: no output from the model has been received in this turn yet, and the failure is a rate limit, overload, network, key, or quota failure (you can narrow this with `fallback.on` in settings).

```bash
tau --fallback-model deepseek/deepseek-chat
```

The fallback model must be a model in `models.json`. You can also fix it in [Settings](settings.md) with `fallbackModels`.

## Errors partway through a reply

| Error | Cause | Fix |
|---|---|---|
| `Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.` | The conversation exceeded the model's context window and still did not fit after one automatic compaction | Compact by hand with `/compact`, start a new session with `/new`, or switch to a model with a larger context. Make sure `contextWindow` in `models.json` (or `-w`) matches the model's actual window: without this value, tau cannot compact ahead of reaching the limit |
| The service reports an error after you send an image | The model does not accept images | In `models.json`, set the model's `input` to `["text"]`; for an endpoint configured through environment variables, set `TAU_INPUT=text`. Images are then sent as placeholder text, and tau shows `The current model does not take images: they are sent as a placeholder.` |
| During `/compact` or automatic compaction, the service rejects the output limit parameter | Some models require `max_completion_tokens` instead of `max_tokens` | Set `TAU_MAX_TOKENS_FIELD=max_completion_tokens` |
| Older models on the Anthropic protocol reject reasoning parameters | By default tau sends adaptive thinking parameters | Set `TAU_ANTHROPIC_THINKING=budget` |
| Replies on the Anthropic protocol are always cut off | This protocol requires an output limit in every request. When none is configured, tau uses 32000 tokens for Claude 3.7 and Claude 4 and later models, and 8192 for other models | Raise it with `TAU_MAX_TOKENS`, or set `maxTokens` for the model in `models.json` |

## The model does not call tools

The symptom is that the model only describes in text what it "will" do, or writes a tool call as a piece of JSON text, but no tool actually runs.

1. **Make sure the tools are on.** Run `/tools` in the terminal interface to see which tools are enabled. `--no-tools` and `--tools <list>` at startup, and `defaultTools` in settings, all reduce the tools. In the `read-only` permission mode, only the read-only built-in tools (`read`, `grep`, `find`, `ls`) exist, with no tools for writing files or running commands. After starting in `read-only`, switching to another mode with `/mode` only changes the approval rules; it does not add these tools back to the current session. When you need them, restart with a different `--permission-mode`.
2. **The model or service does not support native tool calling.** Some local models and relay services do not. Have tau use a format agreed through the prompt instead: in `models.json`, set `"toolCalling": "prompt"` for this model; for an endpoint configured through environment variables, set `TAU_TOOL_SHIM=1`. The tool list and call format then go into the system prompt, and the model makes calls with a specific code block in its reply.
3. **The model is not capable enough.** Compare with a model that is better at tool calling.

## Tool calls are denied

First tell two cases apart. If the model does not have a tool at all (it does not appear in `/tools`), that is the previous section, and changing permission rules does not help. This section is about the case where the tool exists but a particular call was not executed: a denied call hands the reason to the model as the tool result, with text starting `Denied by policy:`.

| Text | Meaning | Fix |
|---|---|---|
| `Denied by policy: approval required (...), but no approval handler is available.` | This call needs your approval, but nobody can be asked right now: standard input is not a terminal (pipes, CI) | Choose a mode that does not ask with `--permission-mode`, or allow specific commands in advance with `--allowed-tools`, for example `--allowed-tools "Bash(npm test *)"` |
| `Denied by policy: approval declined (...)` | You chose deny at the approval | — |
| `Denied by policy: approval cancelled (...)` | The turn was interrupted while the approval was still waiting | — |
| `Denied by policy: approval required (...), and ci mode never asks` | The `ci` mode never asks and denies everything that needs asking | Switch modes, or add an allow rule for this kind of call |
| `Denied by policy: medium-risk tool call in read-only mode` | The mode is `read-only`, and this call is not read-only | Switch modes with `/mode`. If you started in `read-only`, the tools for writing files and running commands do not exist; see the previous section |
| `Denied by policy: <rule> (deny rule in <file>)` | A deny rule matched | Run `/permissions` to view or delete the rule |

For what the modes mean, how to write rules, and which paths are protected, see [Permissions](permissions.md). [Hooks](hooks.md) can also deny calls, in which case the reason is the hook's own text. To find out why a call was allowed or denied, look at the records with `tau audit`; see [Audit log](audit.md).

## An MCP server does not connect

In a session, a server that cannot connect shows a line `MCP server "x" unavailable: <reason>`, and `/mcp` lists each server's status. When the cause is on the server side (the service was not running, you just finished signing in, the network came back), fix it and run `/mcp reconnect x` to reconnect. If you changed `mcp.json`, run `/reload` so tau rereads the configuration: `/mcp reconnect` still uses the old configuration already loaded. Neither case requires restarting tau.

You can also check the configuration and connections from a terminal. This command connects to each server in turn and reports its tool count or error:

```bash
tau mcp list --check
```

`--check` does not use tokens from OAuth sign-in, so servers configured with `"auth": "oauth"` show as failed here. For those servers, go by their status in `/mcp` within a session.

| Symptom | Cause | Fix |
|---|---|---|
| `No MCP servers. Add them to ...` | No servers were read | Make sure the file is `~/.tau/mcp.json` and its top level is `{ "mcpServers": { ... } }` |
| `server "x" needs "command" or "url"` | This server has neither `command` nor `url` and was skipped | Add one of them |
| `server "x" skipped: ${cred:x} has no value` | A credential the configuration refers to is not in the credential store | Run `tau credentials set x` |
| `.../.tau/mcp.json: ignored, the directory is not trusted` | A project's `.tau/mcp.json` is read only in trusted projects | Run `/trust` in the terminal interface, then `/reload` |
| `credentials can only be used in ~/.tau/mcp.json`, or `auth is only allowed in ~/.tau/mcp.json` | Servers in a project file cannot refer to credentials or configure sign-in | Move the server to `~/.tau/mcp.json` |
| A local (stdio) server reports `spawn ... ENOENT` | The program to start cannot be found | Put only the program name or full path in `command`, and the arguments in `args`; the program must be on `PATH` |
| `... unavailable: MCP OAuth authorization requires user interaction` | You have not signed in yet, or the sign-in has expired | Run `tau mcp login x` |
| `MCP servers are still connecting; their tools become available once connected.` | The servers are still connecting, and their tools are not available yet | Wait a moment, or check progress with `/mcp` |
| Every MCP tool call needs approval | Tools from MCP servers ask by default | In `~/.tau/mcp.json`, mark read-only tools as `low` with `toolRisk`, or write an allow rule; see [Permissions](permissions.md) |

While investigating other problems, you can add `--no-mcp` to load no MCP servers for the time being. For the full configuration reference, see [Connectors](connectors.md).

## Project configuration, skills, or MCP servers are not loaded

Extensions, settings, hooks, MCP servers, skills, and prompt templates in a project's `.tau/` directory are loaded only after you confirm that you trust the directory. The exception is the `permissions.deny` and `permissions.ask` rules in project settings: they apply in untrusted projects too, and may be exactly why a call was denied or asked about. Check them with `/permissions`.

- If startup prints `Ignored ...: directory not trusted.` or `Skipped N project extension(s): directory not trusted.`, the directory is not trusted. When standard input is not a terminal, nobody answers the trust question, and the directory is treated as untrusted.
- Run `/trust` in the terminal interface to choose trust, then run `/reload`.
- Trust is recorded in `~/.tau/trust.json` by the working directory at startup. Starting tau in a subdirectory is a separate record, and the project root's `.tau/` is not read from there.
- When the content of these resources changes, tau asks again.
- Answering "do not trust" at startup applies to this run only. It is not recorded, and the next start asks again. The same goes for an editor (`--mode acp`) or another client that cannot show the trust question: the directory is treated as untrusted this time, and asked about next time. To keep a directory untrusted, record it with `/trust`.
- When `~/.tau/trust.json` is not valid JSON, tau does not rewrite it and prints a line `... could not be read (...)` at startup: trust decisions hold only until tau exits, and the resident server does not know them. Fix or delete the file to record them.

`AGENTS.md` and `CLAUDE.md` are not subject to trust. When they have no effect, check whether `-nc` was given, and whether the files are in the current working directory or one of its parents. See [Skills and instruction files](skills.md) for details.

## A session cannot be resumed

| Symptom | Cause | Fix |
|---|---|---|
| `tau -c` started a new session | Sessions are filed by the working directory at startup, and the current directory has no sessions | Run it again from the directory where you originally started tau. Sessions run inside `--worktree` belong to the worktree's directory |
| `Error: no session matches "..."` | What `--session` was given is neither an existing file nor the id or name of a session in the current directory | Give the full path of the session file. Session files are under `~/.tau/sessions/`, in subdirectories named after the working directory |
| `Error: several sessions match "..."; use a longer id or the file path.` | The id prefix or name given matches several sessions | Use a longer id, or give the file path |
| `Error: --resume cannot be combined with ...` | `-r` cannot be used together with `-c`, `--session`, or `--no-session` | Keep only one |
| `Error: --resume picks a session in the TUI. ...` | `-r` needs the terminal interface to show its list, but this is `-p`, `--repl`, or some `--mode` | Use `--session <id>` or `-c` instead |
| `No active session (--no-session).` | After starting with `--no-session`, commands that need a session file, such as `/name` and `/fork`, are unavailable | Drop `--no-session` |
| `Invalid session file ...` | The session file is corrupted or was broken by hand editing; the error names the file and the position of the problem | A session file is a text file with one JSON object per line. If it cannot be repaired, start without `-c` to begin a new session; other sessions are not affected |
| An earlier session is missing from the list | You used `--session-dir` or `sessionDir` in settings, so sessions were saved elsewhere | Start with the same `--session-dir` |
| `Lost the connection to the resident server; the session is saved: ...` | The resident server stopped or restarted, and the terminal interface could not reconnect | The session is saved; run `tau -c` to continue |

## The interface displays incorrectly

| Symptom | Fix |
|---|---|
| Leftover characters or borders on screen | Press Ctrl+L to redraw |
| In the full-screen interface, the terminal's own scrollback and selection do not work | The full-screen interface handles scrolling and the mouse itself: scroll with the wheel or PgUp/PgDn, drag to select and copy, and search with Ctrl+F. To use the terminal's native scrollback, add `--inline`, set `TAU_TUI_MODE=inline`, or switch the `Screen` item in `/settings` |
| Shift+Enter sends instead of inserting a newline | The terminal does not distinguish Shift+Enter from Enter. Use Ctrl+J instead, or type `\` at the end of the line and press Enter |
| Modifier combinations (such as Shift+Enter or Ctrl+arrow keys) misbehave | At startup tau asks the terminal to turn on enhanced key reporting: win32-input-mode in Windows Terminal, and the kitty keyboard protocol in other terminals. When the terminal's support is incomplete, set `TAU_KEYBOARD=legacy` so tau does not send this request |
| Ctrl+B does nothing inside tmux | Ctrl+B is tmux's prefix key; press it twice to pass it to tau |
| The terminal interface does not work properly in your terminal | Add `--repl` to use the line-based interface instead |
| `--tui requires a TTY stdin/stdout` | Standard input or output is redirected. Drop `--tui`, or use `-p` instead |
| You do not want completion notifications or terminal title changes | Write `"tui": { "notify": "off", "title": false }` in settings; see [Settings](settings.md) |

## Resident server

The terminal interface and `--mode acp` connect to the resident server in the background by default, and start it automatically when it is not running. The message at the top of the interface at startup tells you the current situation:

| Message | Meaning |
|---|---|
| `Started the resident server in the background (...)` | This run started the resident server |
| `Resident server v... ≠ tau v... · tau serve restart` | The resident server was started by another version of tau. Run `tau serve restart` |
| `Running without the resident server: ... is set when the server starts.` | An argument given this time (such as `--base-url`, `--tools`, or `--add-dir`) is configuration that can only be set when the server starts, so this session runs in the current process |
| `Running as administrator: the resident server is not used (...)` | On Windows, terminals running as administrator do not use the resident server |
| `Could not start the resident server (...)` | Starting it failed, and the session runs in the current process. The reason is in parentheses; the resident server's own log is at `~/.tau/daemon/serve.log` |
| `tau serve did not start`, followed by a few log lines | The server exited as soon as it started, or did not respond within 15 seconds. A common cause is no usable model, in which case the log contains `No model in ... has a usable API key` |
| `Lost the connection to the resident server; reconnecting…` | The resident server stopped or restarted. The terminal interface reconnects automatically for 60 seconds; after that it exits, the session is saved, and you continue with `tau -c` |
| `The session is still running in the resident server` on exit | This is normal. The turn keeps running in the server; reattach with `tau -c` or `/resume` |

For which configuration is fixed when the server starts and needs `tau serve restart` after a change, see item 4 of "Environment variables or configuration changes have no effect" above.

If you do not want to use the resident server, add `--no-daemon` every time. `"daemon": { "autoStart": false }` in settings only stops tau from starting it automatically: when the server is already running, the terminal interface still connects to it. `tau serve stop` stops it.

When connecting from a remote device such as a phone:

| Symptom | Fix |
|---|---|
| `The resident server is not running (tau serve start)`, or `Remote access is off (tau serve remote on)` | `tau serve pair`, `devices`, and `revoke` need the server running with remote access on |
| `Remote access did not start (see serve.log)` | The remote port failed to listen, for example because the port is in use. Use another port: `tau serve remote on --listen ws://HOST:PORT` |
| The page shows `tau's web client is not built here` | When running from source, first run `npm run build:web` in the repository |
| `Wrong pairing code`, or `No pairing code is waiting (tau serve pair)` | The pairing code was mistyped, has expired (10 minutes), was already used, or hit 5 wrong attempts. Run `tau serve pair` again |

See [Resident server](daemon.md) for more.

## Windows

- **The `bash` tool uses Git Bash.** tau looks for Git for Windows' `bash.exe` in common install locations and on `PATH`. When it is not found, commands go to `cmd.exe`, where commands written in bash syntax usually fail. Install Git for Windows; if it is installed in an unusual location, point the `TAU_GIT_BASH` environment variable at `bash.exe`, or set `shellPath` in settings. The `bash.exe` in the `WindowsApps` directory that launches WSL is never used.
- **`Custom shell path not found: ...`**: `shellPath` in settings points to a file that does not exist.
- **PowerShell.** When PowerShell is installed, the model also has a `powershell` tool.
- **Which configuration directory is used.** tau's configuration lives under `~/.tau/`. `~` is the `HOME` environment variable when it has a value, and otherwise the system user directory (`%USERPROFILE%`). If you set `HOME` to another directory in some shell, tau started from that shell reads and writes a different set of configuration and sessions.
- **Terminals running as administrator** do not use the resident server; see the previous section.
- **Shift+Enter for a newline** works in Windows Terminal; where it does not work in other terminals, use Ctrl+J.

## Troubleshooting for each feature

Each of these pages ends with a "Troubleshooting" section listing errors specific to that feature:

- [Settings](settings.md#troubleshooting), [Permissions](permissions.md#troubleshooting), [Hooks](hooks.md#troubleshooting)
- [Connectors](connectors.md#troubleshooting), [Language servers](lsp.md#troubleshooting)
- [Skills and instruction files](skills.md#troubleshooting), [Memory](memory.md#troubleshooting)
- [Subagents](subagents.md#troubleshooting), [Worktrees](worktrees.md#troubleshooting)
- [Custom status line](statusline.md#troubleshooting), [Audit log](audit.md#troubleshooting)
- [Driving tau from a program](automation.md#troubleshooting), [Resident server](daemon.md#troubleshooting)

## Related

- [Installation and first run](install.md)
- [Settings](settings.md)
- [Permissions](permissions.md)
- [Connectors](connectors.md)
- [Audit log](audit.md): which tools tau ran and how each approval was decided
