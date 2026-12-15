# Resident server and the `tau/1` protocol

The resident server (daemon) is a `tau` process running in the background that holds the sessions. The terminal interface (TUI), editors, and phones all connect to it as clients, so the same session can be open in several places at once, and a running turn keeps going after you close the terminal. The first part of this page covers using the resident server and remote devices; the second part is a reference for the `tau/1` protocol between clients and the server, for anyone who wants to write their own client.

```bash
tau serve status     # is a resident server running?
tau serve start      # start it in the background
tau                  # the TUI connects to it
tau serve stop       # stop it; running turns get a grace period
```

## How the resident server works

By default you do not need to start it by hand. When you open the TUI or start with `--mode acp`, `tau` first looks for a running resident server; if there is none, it starts one in the background and shows:

```text
Started the resident server in the background (`tau serve stop` stops it; settings daemon.autoStart: false turns this off).
```

Once connected to the resident server:

- **Exiting the TUI does not end the session.** If you exit while a turn is still running, it continues in the server, and `tau` shows `The session is still running in the resident server`. Reattach later with `tau -c` or `/resume`.
- **Several clients can attach to the same session.** Whatever one of them sends, and the replies and tool calls it receives, all other clients see live. Approvals and dialogs go to every client, and whoever answers first wins.
- **The `/resume` list also includes sessions in the server's memory**, including those from other directories, marked with their state and client count, such as `running · 2 clients`. The states are `running` (running a turn), `waiting for an answer` (an approval or dialog is waiting for someone to answer), and `idle`.
- **One server handles many directories.** Each session works in the directory of the client that opened it and reads that directory's project settings.
- **Idle sessions are unloaded from memory.** When a session has no attached clients, is not running, and has no queued messages or pending requests, it is unloaded after 60 seconds. Its saved file stays on disk, so you can open it again.

Only the TUI and `--mode acp` use the resident server. `-p`, `--repl`, `--mode json`, and `--mode rpc` always run sessions in their own process.

## Management commands

Each of the four commands below writes one line of JSON to standard output; on failure it writes `{"status":"error","error":"…"}` and exits with code 1.

| Command | Purpose | Output |
|---|---|---|
| `tau serve start [options]` | Starts the server in the background and returns once it responds (waiting at most 15 seconds). If it is already running, it returns right away and the options given this time have no effect | `status` (`started` or `running`), `address`, `version`, `pid` |
| `tau serve stop` | Makes the server exit | `status` (`stopped` or `notRunning`); `pid` when a server was stopped, and `forced: true` when it was killed |
| `tau serve restart [options]` | Stops, then starts. Use it after upgrading `tau` or changing configuration the server reads at startup | Same as `start`, plus `stopped: true \| false` (whether a server was stopped first) |
| `tau serve status` | Reports the server's state | `status` (`running`, `notRunning`, or `incompatible`) and `address`; the rest is described below |

```bash
tau serve status
```

```json
{"status":"running","address":"/home/me/.tau/daemon/serve.sock","version":"0.2.0","pid":12345,"startedAt":"…","cwd":"/home/me","sessions":{"loaded":2,"running":1},"clients":3}
```

`sessions.loaded` is the number of sessions in memory, `sessions.running` is how many of them are running, and `clients` is the total number of clients across sessions. With remote access on, there is also `remote: { listen, devices }`, where `devices` is the number of paired devices. When no server is running, the output is only `{"status":"notRunning","address":"…"}`. A `status` of `incompatible` means a server at that address cannot speak the current protocol version (usually a different version of `tau`), and `error` holds the reason.

**Grace period on stop.** After `tau serve stop`, the server starts no new work, queued turns are discarded, and running turns may finish within a grace period; those still unfinished when it expires are aborted. The grace period defaults to 60 seconds and is set by `daemon.shutdownGraceSeconds` in global settings (an integer from 0 to 300). The value is read when `tau serve stop` or `restart` runs, so you do not need to restart the server after changing it. If the server process still has not exited after all sessions have stopped, `tau serve stop` waits another 10 seconds and then kills it, with `forced: true` in the output.

**Options after `start` and `restart`** are passed to the server and become the defaults for all its sessions, for example `tau serve start -m deepseek/flash`. `restart` uses only the options given this time and does not reuse those from the previous start. When the server is already running, `start` does not change its options; use `restart` to change them.

The files the server uses are all under `~/.tau/daemon/`:

| File | Content |
|---|---|
| `daemon.json` | The running server's `pid`, `version`, `address`, `startedAt`, and `cwd`, plus `remote` (the listen address) when remote access is on. Deleted when the server exits |
| `serve.log` | The server's output. Cleared and rewritten on each start |
| `serve.sock` | The local socket on Linux and macOS. The directory's permissions are 0700; when the path is too long, `/tmp/tau-<uid>/serve.sock` is used instead |
| `devices.json` | Paired remote devices (permissions 0600) |

Windows uses no socket file but a named pipe, `\\.\pipe\tau-<hash of the home directory>`. Only one resident server runs per home directory.

## When the resident server is not used

In the following cases, the TUI and `--mode acp` run the session in their own process. They behave as if there were no resident server, and the session ends when you exit. In some cases `tau` prints a line with the reason at startup (the TUI shows it in the interface, `--mode acp` writes it to standard error); in others it prints nothing:

| Case | Reason printed |
|---|---|
| `--no-daemon` on the command line | None |
| `daemon.autoStart` in global settings is `false`, and no server is currently running | None |
| An option fixed when the server starts is on the command line (see below) | Printed only when a server happens to be running: `Running without the resident server: --extension is set when the server starts.` (with the option actually used in place of `--extension`) |
| Running in an administrator terminal on Windows | `Running as administrator: the resident server is not used (start tau in a terminal without it).` |
| The running server cannot speak the current protocol version | ``Running without the resident server: <reason>. `tau serve restart` runs this version.`` |
| Starting the server automatically failed | `Could not start the resident server (<reason>).` |

**`daemon.autoStart: false` only prevents automatic startup.** When a server is already running (for example, because you ran `tau serve start` by hand), the TUI and `--mode acp` still connect to it. To make sure a particular run does not use the resident server, pass `--no-daemon`.

**Options fixed when the server starts** are the ones below. They configure things settled when the server starts and cannot be changed for a single session, so passing any of them makes this run use its own process:

`--base-url`, `--api-key`, `--provider`, `--models`, `--system-prompt`, `--append-system-prompt`, `--context-window`, `--pricing`, `--allowed-tools`, `--disallowed-tools`, `--add-dir`, `--tool-execution`, `--worktree`, `--session-dir`, `--fallback-model`, `--no-context-files`, `--extension`, `--no-extensions`, `--no-mcp`, `--skill`, `--no-skills`, `--prompt-template`, `--no-prompt-templates`, `--tools`, `--no-tools`, and any `--option` that `tau` itself does not recognize (options declared by extensions fall into this group).

To make these options apply to sessions in the resident server, give them to the server: `tau serve restart <options>`.

`-m`, `--permission-mode`, `-c`, `--session`, and `--no-session` are not in the list above, so runs with them still use the resident server. For how each of them affects the session, see "What this run brings to the session" in the next section.

## Configuration comes from when the server starts

Sessions run in the server process, so the configuration they use is what the server process read, not what is in your current terminal. When a setting is read decides what you have to do for a change to take effect.

### When settings are read

| When it is read | Includes | How a change takes effect |
|---|---|---|
| Once, when the server starts | Options after `tau serve start` and `restart`; the model table `~/.tau/models.json`; the server process's environment variables (endpoints, keys, `TAU_PERMISSION_MODE`, `TAU_MAX_RETRIES`, proxies, `PATH`, and so on); `defaultProvider`, `defaultModel`, `defaultThinkingLevel`, `httpProxy`, `httpIdleTimeoutMs`, `worktree.*`, and `daemon.remote.listen` in global settings | `tau serve restart` |
| When the server opens a session (new, or loaded from disk) | All other settings keys, including the project settings of the session's directory: `shell.envAllow`, `audit.details`, `sessionDir`, `permissions.defaultMode`, `webSearch`, `defaultTools`, `compaction.*`, `retry.*`, `fallbackModels`, `hooks`, and so on; `~/.tau/mcp.json`, `~/.tau/lsp.json`, extensions, skills, prompt templates; project context files such as `AGENTS.md` and `CLAUDE.md` | New sessions use the new values directly. For a session already open: the first four keys take effect once it is unloaded and opened again; for the rest, run `/reload` in the TUI |
| On every tool call | Permission rules (`permissions.allow`, `ask`, `deny`, and additional directories) | Immediately |
| When the terminal process where you run `tau` starts | Interface-only settings such as `daemon.autoStart`, `tui.*`, the status line, and `~/.tau/keybindings.json` | Exit and run `tau` again |

For which group each settings key belongs to, see the "Takes effect" column in the tables of [Settings](settings.md#when-changes-take-effect).

Some things that are easy to get wrong:

- **Keys follow the server.** A key written as `$NAME` in `models.json` comes from the server process's environment variables, and one written as `!command` runs in the server process; the result is reused for as long as the server runs. `export`ing a new key in your current terminal has no effect on a server that is already running.
- **Commands get the server's environment variables.** Tools and `!` commands run in the server, using the environment variables from when the server started, not those of your current terminal. The resident server's working directory is the home directory, but each session's commands run in the session's own directory.
- **"Opening a session" means the server loading it into memory.** Attaching to a session already in the server's memory (it is still running, or its 60-second unload time has not passed) rereads nothing. When you use `/new` or `/resume` in the TUI to move from one session to another in the same directory, and you are the only client of the old session and it is idle, the new session takes over the old session's loaded extensions and settings and also rereads nothing; use `/reload` in that case.

### What this run brings to the session

When you run `tau` in a terminal (or an editor runs `tau --mode acp`), the items below are sent from this process to the server. Other command-line options and environment variables (such as `TAU_BASE_URL` and `TAU_API_KEY` in this terminal) are not carried over.

| Carried over | From | Effect |
|---|---|---|
| Working directory | The directory where you run `tau` | New sessions work in this directory; `-c` and `--session <id or name>` look for sessions among this directory's saved sessions |
| Model | `-m`; without `-m`, this terminal's `TAU_MODEL` environment variable | Used as the model of the session opened this time. When opening a saved session, it takes precedence over the model the session last used |
| Permission mode | `--permission-mode`; without it, this terminal's `TAU_PERMISSION_MODE` environment variable | Used as the mode of the session opened this time |
| No saving | `--no-session` | New sessions are not saved |

The model and permission mode are applied only when **the server creates a new session for this request, or loads a session from disk**. They are not applied in these two cases, and the session stays as it is:

- **Attaching to a session already in the server's memory.** For example, the most recent session that `tau -c` finds is open in another terminal, or you just exited and it has not been unloaded yet. To change its model or mode, use `/model` or `/mode` after attaching.
- **`--session <file path>`.** When a session file is opened by path, `-m`, `TAU_MODEL`, `--permission-mode`, and `TAU_PERMISSION_MODE` are not carried over, and the model and mode follow the "not carried over" rules below. Opening the same session with `--session <id or name>` does carry them over.

The TUI carries these two only when opening its first session; sessions opened later in the TUI with `/new` or `/resume` do not carry them. `--mode acp` carries them for every session it opens. `--no-session` only matters for new sessions: used with `-c` or `--session`, it still opens that saved session, and the conversation is written to its file as usual.

When no model is carried over, the session's model is decided like this:

1. If a saved session is being opened and the model it last used is still in the server's model table: use that model. This step is skipped when the server itself was started with `-m`.
2. Otherwise, use the model this client last switched to on this connection (with `/model` in the TUI).
3. Otherwise, use the server's default model: `-m` at server start, or `defaultProvider` and `defaultModel` in global settings.

When a carried-over model is not in the server's model table, it is used as a model id on the server's default provider. Switching models in a session affects only that session; it does not change the server's default model or sessions opened by other clients.

When no permission mode is carried over, the session's mode is decided like this:

1. If settings have `permissions.defaultMode` (global settings, or trusted project settings of the session's directory): use it. This step is skipped when the server itself was started with `--permission-mode` or the `TAU_PERMISSION_MODE` environment variable.
2. Otherwise, use the server's current default mode. It starts as `--permission-mode` or `TAU_PERMISSION_MODE` from server start, or `supervised` when neither was given.

The server's current default mode can change: when you switch modes (with `/mode` or Shift+Tab in the TUI) in a session opened without a carried-over mode, or when such a session used the mode from settings in step 1, that mode also becomes the server's default mode. From then on, sessions whose mode is decided by step 2 all start with it, no matter which client or directory opened them. For example, if you run `/mode bypass` in one session, new sessions opened later in other directories also start in `bypass`. To avoid this, set `permissions.defaultMode` in global settings, or pass `--permission-mode` on every run: in a session opened with a carried-over mode, switching modes affects only that session. `/mode` without arguments shows the session's current mode.

**Versions may differ.** When the TUI and server versions do not match, they still connect, and `Resident server v… ≠ tau v… · tau serve restart` is shown.

## Remote devices: phones and the web client

The resident server can open an extra WebSocket port so that devices such as phones can use the same sessions through a browser. The web client can list the sessions the server holds and the recent sessions of each directory, open new sessions, watch live output, answer approvals and dialogs, send messages, abort runs, switch models and permission modes, rename sessions, and compact context. It does not show UI components drawn by extensions. This feature is covered by automated tests; for how far it has been verified on real phones, see the [device acceptance checklist](../internals/device-acceptance.md).

1. When running from source, build the web client first: `npm run build:web`. Without it, the page only shows `tau's web client is not built here`.
2. Turn on remote access:

   ```bash
   tau serve remote on                              # listens on ws://0.0.0.0:7700
   tau serve remote on --listen ws://127.0.0.1:7700 # or pick the address
   ```

   This command writes the address to `daemon.remote.listen` in global settings and restarts the running server. If no server is running, it only writes the setting and does not start the server; the setting takes effect the next time it starts. The restart passes no options: if the server was originally started with `tau serve start <options>`, run `tau serve restart <options>` again afterwards. `--listen` must come right after `on`; the address must have the form `ws://HOST:PORT`, and the port defaults to 7700 when omitted. The command prints one line of JSON: `status` (`on` or `off`), `listen`, `restarted` (whether the server was restarted), and a `note` reminding you that the connection is not encrypted.
3. Pair a device:

   ```bash
   tau serve pair --name phone
   ```

   The terminal shows a 6-digit pairing code, the URL at which this computer can be reached (such as `http://192.168.1.5:7700/#pair=483920`), and a QR code. When the listen address is `0.0.0.0`, one URL is listed for the IPv4 address of each network interface on this computer, and the QR code corresponds to the first. A pairing code can be used once, is valid for 10 minutes, and becomes void after 5 wrong attempts; running `tau serve pair` again invalidates the previous code. `--name` is the device's name in the list; when omitted, the name entered on the pairing page is used, or `device` when there is neither. Duplicate names get `-2`, `-3`, and so on appended. With `--json`, only `{ code, expiresAt, urls }` is printed.
4. Scan the QR code with your phone or open the URL. After pairing succeeds, the browser stores a device token, and from then on you can open the URL directly.

Managing paired devices:

```bash
tau serve devices          # list devices: name, pairedAt, lastSeenAt, connected
tau serve revoke phone     # forget a device; its open connections are closed
tau serve remote off       # turn remote access off (restarts a running server)
```

`tau serve devices` prints `{ devices, listen }`, and `tau serve revoke <name>` prints `{ revoked }` (`false` when no device has that name). `pair`, `devices`, and `revoke` all require the server to be running with remote access on.

### Security

- **Every remote connection needs a device token**, even one coming from the local loopback address. The server stores only the SHA-256 of each token.
- **The `Origin` of browser requests must be this server itself**, so pages from other websites cannot connect. Requests without an `Origin` header (not sent by a browser, such as your own client) are not subject to this rule but still need a device token.
- **Remote devices cannot manage the server**: they cannot pair or revoke devices, stop the server, or make the server start MCP server programs. These are open only to clients on this machine.
- **No TLS.** On the local network the traffic is plain `http` and `ws`, and anyone on the same network can see it. Outside the local network, or when you need encryption, go through a tunnel (for example, Tailscale's `tailscale serve --bg 7700`); in that case you can bind the listen address to `127.0.0.1`.
- The server pings every connection every 30 seconds, and connections that do not respond (for example, a phone that has left) are closed.

Paths on the remote port:

| Path | Content |
|---|---|
| `GET /` and other paths | Static files of the web client; paths not found return the home page |
| `GET /readyz` | Returns `ok`, for health checks |
| `POST /pair` | Request body `{ code, name? }` (JSON); returns `{ name, token }`. When the pairing code is wrong, expired, or already used, returns 403 and `{ error }`. A name given with `tau serve pair --name` takes precedence |
| WebSocket `/rpc` | The `tau/1` protocol, one message per frame. Returns 403 when `Origin` does not match |

## Running in the foreground

`tau serve` without `start` runs in the foreground, which suits your own client running it as a child process, or debugging:

```bash
tau serve                                    # stdio: one JSON-RPC message per line on stdin/stdout
tau serve -m deepseek/flash --permission-mode supervised
tau serve --listen unix://                   # the local socket (a named pipe on Windows), in the foreground
tau serve --listen unix:///tmp/my-tau.sock   # a socket of your choice
tau serve --listen unix:// --remote ws://127.0.0.1:7700   # with remote access
```

`--listen` defaults to `stdio`, in which case there is only one client (the process that started it), and the server exits when standard input closes. `--listen` accepts only `stdio`, `unix://`, and `unix://path`; any other value causes an error and exit. `tau serve` can be followed by ordinary `tau` options, which become the defaults for all sessions in this server. Logs go to standard error, and standard output carries only protocol messages.

When listening on `unix://`, pressing Ctrl+C once starts a stop with a grace period (the grace period is `daemon.shutdownGraceSeconds` as read at server start), and pressing it again exits immediately. `unix://` without a path is the resident server's default address: the TUI connects to it, and `tau serve status` and `tau serve stop` work on it. A server with a path you chose does not write `daemon.json`, and only clients that know the path can connect. On Windows the "path" is the name of a named pipe, such as `unix://\\.\pipe\my-tau`.

Remote access works only when listening on `unix://`: with `--remote`, its address is used; without it, `daemon.remote.listen` from global settings (if set). A server running on `stdio` opens no remote port and does not accept server management methods such as `server/shutdown` and `server/pair`.

## `tau/1` protocol reference

The protocol's type definitions live in the `@yophon/tau-protocol` package ([`packages/protocol/src/types.ts`](../../../packages/protocol/src/types.ts)), which is authoritative. The protocol only adds fields; it never changes the meaning of existing ones. Below, "the server" means the side that holds the sessions: the resident server, or the instance that the TUI, `--mode rpc`, or `--mode acp` starts in its own process.

### Transport and handshake

Messages are JSON-RPC 2.0. Both client and server can send requests and notifications.

| Transport | How to use it | Notes |
|---|---|---|
| Standard input/output | `tau serve` (`--listen stdio`) | One message per line (UTF-8, ending in `\n`); there is only one client, the process that started it |
| Local socket | `tau serve --listen unix://[PATH]`, or the resident server | One message per line; each connection is a client. For the default address, see "Management commands" above; you can also read it from `address` in `daemon.json` |
| WebSocket | `/rpc` on the resident server once remote access is on | One message per frame; `initialize` must carry a device token |
| In-process | `createMemoryTransportPair()` | Objects are passed directly, without JSON |

The client must send `initialize` first; any request before it is refused with `-32600` (`Call initialize first`):

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"my-client"},"protocolVersion":"tau/1","capabilities":{"nativeEvents":true}}}
{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"name":"tau","version":"0.2.0"},"protocolVersion":"tau/1"}}
```

The parameters of `initialize`:

| Field | Meaning |
|---|---|
| `clientInfo` | `{ name, version? }` |
| `protocolVersion` | Must be `"tau/1"`; otherwise refused with `-32600` (`Unsupported protocol version …; this server speaks tau/1`) |
| `capabilities.nativeEvents` | Asks for the kernel's raw data (see "Raw data"). Full clients use it to keep a mirror of the conversation |
| `capabilities.stateEvents` | Asks only for session state (`thread/state/changed`, and `state` in join results), without the rest of the raw data. Suits lightweight clients that show a top bar |
| `capabilities.sessionEvents` | Asks for JSON mode event records (`thread/sessionEvent`), the same ones `tau --mode json` prints |
| `capabilities.width` | The client's column count; extension components are drawn to it. Call `client/resize` when it changes. Defaults to 80 columns when not given |
| `auth` | `{ token }`: the device token from pairing. Required on WebSocket connections; when missing or wrong, refused with `-32600` (`This device is not paired (tau serve pair)`) and disconnected |

Other conventions:

- Lines or frames that are not JSON, and messages that are not JSON objects (numbers, strings, `null`, arrays), are dropped without a response.
- Responses are matched by `id` and may not arrive in request order.
- Requests initiated by the server have an `id` starting with `s` (such as `"s1"`).
- A client can answer a server request it does not recognize with `-32601`; the server then waits for other clients to answer.

### Error codes

Besides the standard JSON-RPC error codes (`-32700`, `-32600`, `-32601`, `-32602`, `-32603`):

| Code | Meaning |
|---|---|
| `-32000` | The connection closed and the request got no response |
| `-32001` | Refused by an extension. `data.by` is `"switch"` (switching sessions) or `"fork"` (forking) |
| `-32002` | The session is busy: it is doing something else |

Common error messages:

| Code | Message | When |
|---|---|---|
| `-32600` | `Call initialize first` | Another request was sent after connecting but before `initialize` |
| `-32600` | `The server is shutting down` | The server is stopping, and methods that start new work (opening sessions, `turn/start`, the various tasks, `command/run`, `shortcut/run`) are refused |
| `-32600` | `No turn is running` | `turn/steer` or `turn/followUp` was called while no turn was running |
| `-32600` | `No session file (--no-session)` | `thread/fork` or `thread/setName` was called on a session that is not saved |
| `-32600` | `Session <id> is open; it cannot be deleted` | The target of `thread/delete` is in the server's memory |
| `-32600` | `Only this machine's clients …`, `Remote access is off (tau serve remote on)`, `This server is not stopped this way` | See "Server management" |
| `-32601` | `Method not found: <method>` | The method name does not exist |
| `-32602` | `Session <id> is not loaded; call thread/resume first` | A method that needs the session loaded was called on a session not in the server's memory |
| `-32602` | `No session <id> in <directory>` | The session is not among this directory's saved sessions |
| `-32602` | `Unknown permission mode <value>`, `Unknown reasoning level <value>` | The mode or reasoning level is outside the allowed values |
| `-32602` | `input is text or a list of text and image blocks` | `input` has the wrong shape |
| `-32603` | `Compaction failed: …`, `Reload failed: …`, `Command failed: …` | An error while a task was running |

### Sessions

In the protocol a session is called a thread. It is a `tau` session with the same `id`, saved under `~/.tau/sessions` by default. A client receives a session's notifications and requests only after "subscribing" to it; `thread/start`, `thread/resume`, `thread/import`, and `thread/fork` all subscribe.

One server can handle many directories, and methods name the directory with `cwd` (relative paths resolve against the directory the server started in). Without `cwd`: `thread/start`, `thread/resume`, and `thread/import` use the directory of the session that `previousThreadId` refers to, or the server's start directory when there is none; `thread/list`, `thread/read`, `thread/delete`, and `thread/setName` use the server's start directory directly. The resident server starts in the home directory, so clients connecting to the resident server should always give `cwd`.

| Method | Parameters → result |
|---|---|
| `thread/start` | `{ cwd?, model?, permissionMode?, ephemeral?, previousThreadId?, parentSession?, mcpServers? }` → join result. Opens a new session and subscribes to it. An `ephemeral` session is not saved; when `ephemeral` is not given but `previousThreadId` is, it follows whether that session is saved. `parentSession` records which session (file or id) the new session came from |
| `thread/resume` | `{ threadId, afterSeq?, cwd?, model?, permissionMode?, previousThreadId?, mcpServers? }` → join result. When the session is not in memory, it opens it from `cwd`'s saved sessions; when it is already in memory (including while running), it attaches directly. `model`, `permissionMode`, and `mcpServers` take effect only when this call opens it from disk, and do not change a session already in memory |
| `thread/import` | `{ path, copy, cwd?, previousThreadId? }` → join result. Opens a session file from elsewhere: when `copy` is true it is first copied into `cwd`'s session directory; otherwise it is opened in place. It has no `model`, `permissionMode`, or `mcpServers` parameters |
| `thread/fork` | `{ threadId, entryId?, position? }` → join result. Copies the session and switches to the copy. With `entryId`, it copies up to just before that entry (`position` defaults to `"before"`), or including it with `position: "at"`; without it, it copies the whole session. The source session must be in memory and saved |
| `thread/unsubscribe` | `{ threadId }` → `{ status }`: `unsubscribed`, `notSubscribed`, or `notLoaded` |
| `thread/list` | `{ cwd?, allDirectories?, limit? }` → `{ threads }`. A directory's saved sessions, plus sessions newly opened in that directory and not yet written to disk. When `allDirectories` is true, it lists saved sessions across directories, newest first, at most `limit` (default 50); sessions saved outside `~/.tau/sessions` are not included. Servers started inside the TUI or `--mode rpc` process do not support `allDirectories` (`-32600`) |
| `thread/loaded/list` | `{}` → `{ threads }`. All sessions in the server's memory, regardless of directory, with `clients`, `waiting`, and `preview` |
| `thread/read` | `{ threadId, cwd? }` → `{ thread, items }`. Reads the conversation without subscribing |
| `thread/delete` | `{ threadId, cwd? }`. Deletes a saved session's file; sessions in memory cannot be deleted |
| `thread/setName` | `{ threadId, name, cwd? }`. Works for sessions in memory or saved |

The `thread` object (`ThreadInfo`):

| Field | Meaning |
|---|---|
| `id`, `name?`, `cwd` | The session's id, name, and directory |
| `model` | `provider/id` or a model id. When the session is not in memory (`loaded: false`), this is the server's default model, not the one it last used |
| `status` | `"idle"` or `"running"` |
| `loaded?` | Whether the server currently holds it in memory |
| `createdAt?`, `updatedAt?` | Start time and last change time (ISO format) |
| `preview?` | The first user message, at most 500 characters |
| `messageCount?`, `filePath?`, `parentSession?` | Message count, session file, and the session it was forked from |
| `clients?`, `waiting?` | Number of subscribed clients, and number of approvals and dialogs waiting for an answer (`thread/loaded/list`) |

**The join result** (`JoinResult`) is `{ thread, events, seq?, items?, messages?, state? }`, and its content depends on the kind of client:

| Client | What it gets |
|---|---|
| Declared `nativeEvents` | `messages` (the conversation before the current turn, as kernel messages), `state`, and `events` (notifications of the current turn; empty when not running) |
| Others, with `afterSeq` still in the server's log | `events` holds the notifications after `afterSeq` |
| Others | `items` (the conversation before the current turn) and `events` (notifications of the current turn) |

`seq` is the session's latest sequence number when the result was produced. Clients that declared `nativeEvents` get the same result with or without `afterSeq`. The other two kinds of clients also get `state` in the result when they declared `stateEvents`. After joining, server requests still waiting for an answer are sent again to this client.

**The project trust question when opening a session.** When the directory has untrusted project-level resources, the server sends a `ui/request` (`kind: "confirm"`, with `threadId` an empty string) to the requesting client while the session is opening. If the client cannot answer (it does not handle the request, or answers cancel), the answer is treated as "do not trust" and recorded, and project-level extensions, settings, skills, and MCP servers are not loaded.

**MCP servers brought by the client.** `mcpServers` is `[{ name, command?, args?, env?, url?, headers? }]`. They start in the session's workspace and stop when the session is unloaded; when one has the same name as an entry in `~/.tau/mcp.json`, the client's wins. Entries with an empty `name`, or with neither `command` nor `url`, are ignored. Only clients on this machine are accepted: a remote device that sends it is refused with `-32600`. When the server was started with `--no-mcp`, none of them start.

**Switching sessions.** `previousThreadId` means the caller is leaving that session. Its extensions first receive `session_before_switch`; if they refuse, the request fails with `-32001` (`data.by: "switch"`). If the caller is the only subscriber of the old session, the old session is idle, and the target is in the same directory, the old session's workspace and extensions move over to serve the new session, so no second set of extensions and MCP servers is started. Otherwise the caller unsubscribes from the old session and the new session is opened separately. When several clients open the same saved session at once, it is opened only once.

When an extension asks to quit, the session ends and subscribers receive `thread/closed`.

### Turns

| Method | Parameters → result | Notes |
|---|---|---|
| `turn/start` | `{ threadId, input }` → `{ turnId, queued }` | Sends a message. Queued (`queued: true`) when the session is running or busy with another task |
| `turn/steer` | `{ threadId, input }` → `{ disposition? }` | Inserted into the running turn |
| `turn/followUp` | `{ threadId, input }` → `{ disposition }` | Queued after the running turn |
| `turn/interrupt` | `{ threadId }` | Stops the current turn or the task in progress. Pending approvals count as denied, and dialogs as cancelled |

`input` is a string, or `[{ "type": "text", "text" }, { "type": "image", "data": "<base64>", "mimeType" }]`; any other shape is refused with `-32602`. A `disposition` of `"queued"` means it was queued, and `"handled"` means an extension took it. When no turn is running, `turn/steer` and `turn/followUp` fail with `-32600` (`No turn is running`).

Sessions are shared: any subscribed client can send messages and abort. When `turn/start` starts a turn immediately, its `turn/started` notification arrives before the `turn/start` response.

### Tasks

Apart from turns, a session does one thing at a time: compaction, moving within the session tree, `!` commands, reloading, and handover. These are collectively called tasks. Starting a task while the session is busy fails with `-32002` (`Busy: a turn is running`, `Busy: a compaction is running`, and so on); a `turn/start` sent meanwhile is queued after the task. `turn/interrupt` can also stop a task in progress. Tasks emit the notifications `thread/task/started { kind, activity }` and `thread/task/ended { kind, error? }` when they start and end, where `kind` is one of `compaction`, `navigate`, `bash`, `reload`, `handoff`.

In the tables of the three sections "Tasks", "Session settings and reads", and "Extension UI", every method takes `threadId` (except `client/resize`), and the tables list only the other parameters.

| Method | Parameters → result |
|---|---|
| `thread/compact` | `{ instructions? }` → `{ compacted, summary?, tokensBefore?, cancelled? }`. `cancelled` is `"extension"` (cancelled by an extension) or `"interrupted"` (aborted) |
| `thread/navigate` | `{ entryId, summarize?, customInstructions? }` → `{ cancelled, interrupted?, editorText? }`. Moves to an entry in the session tree; `summarize` defaults to true and writes a summary of the branch being left. When the target is one of your own messages, that message is in `editorText`. When the branch summary fails, the server asks through `ui/request` whether to move without a summary. When aborted by `turn/interrupt`, both `cancelled` and `interrupted` are true |
| `thread/bash` | `{ command, record }` → `{ output, exitCode, cancelled, reason?, recorded, stdout?, stderr? }`. Runs a `!` command; when `record` is true, the result goes into the context. `output` is the merged text for display, and `stdout` and `stderr` are the separate originals. When an extension refuses or the command is empty, `cancelled: true` and `exitCode: -1` with a `reason`; when aborted, `cancelled: true` with no `reason`. The output is also sent to raw-data clients as the events of a `bash` tool call |
| `thread/reload` | Reloads extensions, settings, and context files. On failure the request ends with `-32603` (`Reload failed: …`), the old ones stay in use, and `thread/task/ended` carries `error`. After a session moves into or out of a worktree, the server does this automatically at the end of that turn |
| `thread/handoff` | `{ goal }` → `{ prompt?, cancelled? }`. Generates a prompt that carries over the key points (an empty string when the model wrote nothing). The client then opens a new session with `thread/start { previousThreadId, parentSession }` |
| `thread/aside` | `{ question, exchanges?, asideId? }` → `{ text, toolCalls, stopReason }`. An aside question: it does not take the task slot, can be asked while running, and does not enter the conversation. `exchanges` are earlier aside questions and answers (`[{ question, answer }]`), which the client keeps and sends itself; the server takes the most recent 20. Asides do not run tools; `toolCalls` is the number of times the model asked to call a tool in its answer. The answer text is streamed to the asking client as `thread/aside/delta { threadId, asideId?, delta }` (this notification has no `seq`) |

### Session settings and reads

| Method | Parameters → result |
|---|---|
| `thread/state` | → session state (see the next table) |
| `thread/setModel` | `{ model }` → `{ model? \| cancelled? }`. `model` is a `provider/id` from `models.json` or a model id. An extension can refuse (the result is `cancelled: { reason? }`) or rewrite it (the result's `model` is the one actually switched to) |
| `thread/setThinking` | `{ level? }` → `{ level? \| cancelled? }`. Reasoning level: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; omitted means the model's default. When an extension refuses, the result is `cancelled: { reason? }` |
| `thread/setPermissionMode` | `{ mode }`. Permission mode: `read-only`, `supervised`, `ci`, `accept-edits`, `autonomous`, `bypass` |
| `thread/setActiveTools` | `{ names }`. The enabled tools; replaces the whole list |
| `thread/setLabel` | `{ entryId, label? }`. The label of an entry in the session tree; omitting `label` removes it |
| `thread/entries` | → `{ entries, leafId }`. All entries in the session tree and the current position. For an unsaved session, `{ entries: [], leafId: null }` |
| `thread/clearQueue` | → `{ steering, followUp }`. Takes back queued messages (as text) |
| `thread/escape` | Esc with an empty input box while the session is idle: notifies extensions (a self-paced `/loop` stops waiting on this) |
| `thread/backgroundCommand` | → `{ moved }`. Moves the command running in the foreground to the background |
| `thread/backgroundTasks` | → `{ tasks }`. The workspace's background commands |
| `thread/stopBackgroundTask` | `{ taskId }` → `{ task }` |
| `thread/checkpoints` | → `{ available, checkpoints }`. Code checkpoints, each with `id`, `label`, `timestamp`, and `files` (`[{ path }]`); `available` is `false` when checkpoints are turned off |
| `thread/restoreCheckpoint` | `{ checkpointId }` → `{ restored, deleted }`. Restores files changed since then; the two fields are the paths of restored and deleted files. Fails with `-32600` (`Checkpoints are off`) when checkpoints are turned off |

Session state (`ThreadState`):

| Field | Meaning |
|---|---|
| `id`, `name?`, `sessionFile?`, `parentSession?` | The session's identity and file |
| `cwd` | The directory the session is in now (entering a worktree changes it) |
| `model`, `modelChoices` | The current model and the available models |
| `thinkingLevel?`, `permissionMode` | Reasoning level and permission mode |
| `sessionUsage`, `contextUsage` | Cumulative usage and an estimate of context usage |
| `tools` | `{ all, active }`: all tools (`name`, `description`, `exposure`, `parameters`) and the names of enabled tools |
| `running`, `task?`, `queued` | Whether a turn is running, the task in progress (`{ kind, activity }`), and whether messages are queued |
| `lastSessionStart` | Why the session last started: `startup`, `resume`, or `reload` |
| `extensionsVersion` | Incremented on every reload: commands, renderers, and UI components all need to be read again |
| `extensions` | Counts of what extensions registered (tools, commands, shortcuts, the various renderers, components, status items, diagnostics, autocompletion, Markdown transforms) |
| `foregroundCommands` | Number of commands running in the foreground |
| `projectTrusted?` | Whether project-level resources and settings are trusted |
| `workingDirectories?` | Directories outside the working directory where the session can also work: `permissions.additionalDirectories` from settings, `--add-dir` on the command line when the server started, and those added with `/add-dir` in the session. The working directory itself is not included (it is in `cwd`); an empty array when there are no additional directories |

### Notifications

Messages the server sends to clients fall into three kinds by "can they be recovered after a disconnect". Keep them apart when writing a client, or you will lose content or show it twice after reconnecting:

| Kind | Which | Has `seq` | After a disconnect |
|---|---|---|---|
| Logged session notifications | Everything in the "Notification" table below, plus `thread/event`, `thread/messages/appended`, and `thread/messages/reset` from "Raw data" | Yes | Can be replayed: use `thread/resume { afterSeq }` to get those after `afterSeq` |
| Unlogged session notifications | `thread/state/changed`, `thread/sessionEvent` | Yes | Not replayed. State needs no replay: `state` in the join result is always current. `thread/sessionEvent` records during the disconnect are lost |
| Temporary notifications for one connection | `thread/aside/delta` (increments of an aside answer) | No | Not replayed. It goes only to the connection that called `thread/aside`; if that connection drops, the request and its response are lost together |

`seq` increases within a session, and every notification with a `seq` also has a `threadId`. A client remembers the last `seq` it received and catches up after a disconnect with `thread/resume { afterSeq }`. The server keeps the most recent 20000 logged notifications for each session in memory; when `afterSeq` is no longer in that range, the join result gives a snapshot of the whole conversation instead (see "join result" above). Unlogged notifications and notifications sent only to some clients also use up numbers, so the `seq` values one client sees may have gaps; do not take a gap as a lost message.

`seq` and the log exist only in memory. After a session is unloaded and loaded again, or after the server restarts, numbering starts again from 1, an old `afterSeq` no longer refers to the original notification, and no field in the protocol says the session was reloaded. So `afterSeq` is only for catching up after a brief disconnect (while the session is still in memory). After a disconnect longer than 60 seconds, or when you know the server restarted, do not send `afterSeq`; rebuild the conversation from the snapshot in the join result. If the join result's `seq` is smaller than the `afterSeq` you remembered, numbering has started over.

**Requests** from the server (approvals, dialogs) belong to none of these three kinds: requests still waiting for an answer are sent again to a client after it joins the session; see [Requests from the server to the client](#requests-from-the-server-to-the-client).

| Notification | Parameters |
|---|---|
| `thread/status/changed` | `{ status }` |
| `turn/started` | `{ turnId, input? }`. `input` is the message sent with `turn/start`; absent when the session continues on its own |
| `item/started` | `{ turnId?, item }` |
| `item/agentMessage/delta` | `{ itemId, delta }` |
| `item/reasoning/textDelta` | `{ itemId, delta }` |
| `item/tool/outputDelta` | `{ itemId, delta }`. Output from a running tool |
| `item/completed` | `{ turnId?, item }` |
| `turn/completed` | `{ turnId, stopReason, aborted, errorMessage? }`. `stopReason` is why the last reply ended: `stop` (ended normally), `length` (cut off at the length limit), `toolUse` (stopped after a tool call), `error`, `aborted` |
| `thread/notice` | `{ level, text, turnError? }`. Messages that are not part of the conversation: extension notifications, retries, errors. `level` is `info`, `warning`, or `error`; `turnError` true means this turn failed because of this error |
| `thread/task/started`, `thread/task/ended` | See "Tasks" |
| `thread/closed` | `{ reason: "shutdown" }`. An extension asked to quit, and the session ended |
| `serverRequest/resolved` | `{ requestId }`. A server request has an outcome (someone answered, it timed out, or it was cancelled); the client should close the matching dialog |

An item (`item`) is the unit of conversation for lightweight clients:

| `type` | Other fields |
|---|---|
| `userMessage` | `id`, `content` (same shape as `input`) |
| `agentMessage` | `id`, `text` |
| `reasoning` | `id`, `text` |
| `toolCall` | `id`, `toolCallId`, `toolName`, `args`, `status` (`running`, `completed`, `failed`), `result?` (the result's text) |
| `compaction` | `id`, `summary` |

### Raw data

Clients that declared `nativeEvents` also receive the kernel's own data and can use it to keep a conversation identical to the server's. This data has the shape of the kernel's messages and events, and the protocol package gives it only loose types.

| Notification | Parameters |
|---|---|
| `thread/event` | `{ event }`. A kernel agent event (`agent_end` without the message list). The output of `!` commands also appears as `tool_start`, `tool_update`, and `tool_result` of a `bash` call |
| `thread/messages/appended` | `{ start, messages }`. These messages were appended to the conversation from index `start` |
| `thread/messages/reset` | `{ messages }`. The conversation changed in a way other than appending (compaction, moving within the session tree, reloading) and is replaced as a whole |
| `thread/state/changed` | `{ state }`. Session state. Not logged; the latest is always given on join. Clients that declared `stateEvents` receive it too |

A client keeps its mirror from `messages` in the join result plus the `appended` and `reset` notifications.

`thread/sessionEvent { record }` is sent only to clients that declared `sessionEvents`, and `record` is one JSON mode event record (see [Driving tau from a program](automation.md#output)). It is not logged, it is not in the join result, and records from a disconnect are not replayed.

### Extension UI

Extension renderers, components, status items, and commands all run on the server, and their results are sent to clients as data. A render result (`Rendered`) is `{ kind: "text", text }`, `{ kind: "markdown", text }` (the client lays it out at its own width), or `{ kind: "lines", lines }` (lines a component has drawn at the given width). When no renderer handles it, the result is an empty object and the client uses its own default drawing; when a renderer throws, the result is `failed: { renderer, error }`. When `width` in these tables is not given, the column count reported by `initialize` or `client/resize` is used, or 80 if there is none.

| Method | Parameters → result |
|---|---|
| `render/tool` | `{ event, width }` → `{ rendered? \| failed? }`. `event` contains `phase` (`start`, `update`, `result`) and the tool call |
| `render/message` | `{ message, width }` → `{ rendered? \| failed? }` |
| `render/entry` | `{ entry, width }` → `{ rendered? \| failed? }`. `rendered` can also be one row in a picker: `{ kind: "label", label, description? }` |
| `markdown/transform` | `{ items }` → `{ texts }`. Lets extensions transform Markdown text before the client draws it. Each item has `text`, `messageType` (`user`, `assistant`, `assistant-thinking`), `isStreaming`, and `availableWidth`; `texts` correspond one-to-one with `items` |
| `surfaces/read` | `{ width, parts? }` → `{ status, widgets }`. `status` is the text of each status item in the header and footer; each item in `widgets` has `name`, `placement` (`above-editor` or `below-editor`), `clickable`, and either `rendered` or `error`. `parts` is `["status"]`, `["widgets"]`, or both; both by default |
| `widget/click` | `{ name }`. Clicks a component |
| `diagnostics/read` | → `{ lastSessionStart, counts, resources?, resourcesError?, items }`. `counts` is the same as `extensions` in session state; `resources` is the number of skill and prompt template paths; each item in `items` has `name` and either `result` or `error` |
| `command/list` | → `{ commands, shortcuts }`. Commands and shortcuts registered by extensions. Commands have `name` and `description`, and possibly `source` (`skill`, `prompt`, `mcp`), `hidden` (not listed in menus, but runs when typed), and `completes` (has argument completion); shortcuts have `name`, `key`, and `description`. The client's own built-in commands are not included |
| `command/run` | `{ name, args }` → `{ output? \| turn? \| blocked? \| unknown? }`. `output` is the text the command gave; when the command sends a prompt, the server starts it as a turn (`turn: { turnId, queued }`); when a hook blocks it, `blocked: { reason? }`; when there is no such command, `unknown: true`. None of the four fields means the command finished with no output |
| `command/complete` | `{ name, prefix }` → `{ items }`. Completion of command arguments, each item `{ value, label, description? }`; `items` is `null` when the command offers no completion |
| `shortcut/run` | `{ name }` → same as `command/run` |
| `completion/request` | `{ lines, line, col, force?, base? }` → `{ items, prefix }` or `null`. Input completion provided by extensions. `base` is the client's own completion result, used as the bottom layer of the completion chain |
| `completion/apply` | `{ lines, line, col, item, prefix }` → `{ lines, line, col }` or `null`. Applies one completion; `null` means the item is the client's own, and the client applies it |
| `client/resize` | `{ width }`. The client's column count changed (this method takes no `threadId`) |

Prompts from MCP servers are registered as commands only after the server finishes starting, so a client that cannot find a command should read `command/list` again. Components do not receive key presses, and the protocol has no method for forwarding them.

### Requests from the server to the client

The server sends approvals and dialogs as requests to **every** client subscribed to the session, and the same request has the same `requestId` on every client (each with its own JSON-RPC `id`). The first valid answer wins; then all subscribers receive `serverRequest/resolved`, and answers arriving later are ignored. When a client cannot answer (it responds with an error), the server keeps waiting for other clients. **With no client subscribed, the request keeps waiting**, and it is sent to the next client that joins.

When a request ends without an answer, the default applies: approvals count as denied, and dialogs as cancelled. It ends on `turn/interrupt`, when the session stops, when the dialog's own `timeoutMs` runs out, and when this tool call is cancelled.

The project trust question while opening a session is the exception: it goes only to the client that made the request, its `threadId` is an empty string, its `requestId` looks like `open1`, and there is no `serverRequest/resolved`.

| Method | Parameters → result |
|---|---|
| `item/tool/requestApproval` | `{ threadId, requestId, toolCallId, toolName, args, risk, reason?, always?, alwaysKind?, subagent?, rule?, protectedPath?, parentToolCallId?, detached? }` → `{ decision }`, where `decision` is `"once"`, `"always"`, or `"deny"` |
| `ui/request` | `{ threadId, requestId, kind, title, message?, options?, placeholder?, prefill?, form?, timeoutMs?, signIn? }` → `{ confirmed? \| value? \| values? \| form? \| cancelled? }` |

The fields of `item/tool/requestApproval`:

| Field | Meaning |
|---|---|
| `risk` | `"low"`, `"medium"`, or `"high"` |
| `reason?` | Why it asks |
| `always?` | What "always allow" means for this call (a description). When this field is absent, offer only "allow once" and "deny" |
| `alwaysKind?` | `"rules"`: saves permission rules; `"edits"`: allows file edits for this session |
| `subagent?` | The subagent making the call |
| `rule?` | The rule that forced asking: `{ kind, text, source? }` |
| `protectedPath?` | The protected path this write touches (such calls have no "always allow") |
| `parentToolCallId?` | This call was made by another tool |
| `detached?` | An approval from a background subagent, which may outlive the current turn |

The `kind` of `ui/request` and the matching answers:

| `kind` | Answer |
|---|---|
| `confirm` | `{ confirmed: true \| false }` |
| `select` | `{ value }`, taken from `options` |
| `selectMany` | `{ values }`, taken from `options` |
| `input`, `editor` | `{ value }` |
| `form` | `{ form }`. The `form` in the request is the form definition (title and fields), and the `form` in the answer is what was filled in |

Any of them can be answered with `{ cancelled: true }` to mean the dialog was closed. When `timeoutMs` runs out, the server ends the request itself and sends `serverRequest/resolved`. `signIn` true means this is a confirmation for an MCP server's sign-in page.

### Server management

| Method | Parameters → result | Restrictions |
|---|---|---|
| `server/shutdown` | `{ graceSeconds? }`. Without it, `daemon.shutdownGraceSeconds` as read at server start is used | Accepted only by a server running on a local socket (otherwise `This server is not stopped this way`), and only from clients on this machine (otherwise `Only this machine's clients stop the server`). Responds first, then exits |
| `server/pair` | `{ name? }` → `{ code, expiresAt, urls }` | Only clients on this machine (otherwise `Only this machine's clients manage devices`); remote access must be on (otherwise `Remote access is off (tau serve remote on)`) |
| `server/devices` | `{}` → `{ devices, listen? }`, each device with `name`, `pairedAt`, `lastSeenAt?`, `connected?` | Same as above |
| `server/revoke` | `{ name }` → `{ revoked }`. The revoked device's connections are closed immediately | Same as above |

"Clients on this machine" means clients connected through standard input/output, a local socket, or the in-process transport; anything connected through WebSocket counts as a remote device. The error code for all these restrictions is `-32600`.

## Writing a client with `@yophon/tau-protocol`

`@yophon/tau-protocol` has no dependencies and works in Node and in browsers. It provides a typed client `TauClient`, three transports, and all of the protocol's types (`ClientRequests`, `ServerNotifications`, `ServerRequests`, and so on, defined in [`types.ts`](../../../packages/protocol/src/types.ts)). The package is not yet published to npm; for how to install it and a complete runnable client, see [the package README](../../../packages/protocol/README.md).

When you drive `tau serve` as a child process, the calls look like this (replace `<tau>` with the path where you cloned the repository; `spawn` comes from `node:child_process`, and `createLineTransport` and `TauClient` from `@yophon/tau-protocol`):

```ts
const tau = ["--disable-warning=ExperimentalWarning", "<tau>/packages/cli/src/main.ts"];
const child = spawn(process.execPath, [...tau, "serve"], { stdio: ["pipe", "pipe", "inherit"] });
const transport = createLineTransport({ write: (line) => child.stdin.write(line) });
child.stdout.setEncoding("utf8").on("data", (chunk: string) => transport.feed(chunk));

const client = new TauClient(transport, { name: "my-client" });
await client.initialize();
const { thread } = await client.startThread();
await client.startTurn(thread.id, "hello");
```

Start the child process with `process.execPath` (the current Node) plus the entry file. The `tau` defined on the installation page is a shell alias, so `spawn("tau", …)` cannot find it; you can write it that way only when `tau` is an executable on `PATH`. The server uses the same model configuration as interactive use (environment variables or `~/.tau/models.json`), which must be set up first. Closing the child process's standard input makes the server exit.

| To do this | Use |
|---|---|
| Send any method | `client.call(method, params)`, with typed parameters and results |
| Shorthands for common methods | `initialize(capabilities?)`, `startThread(params?)`, `resumeThread(threadId, afterSeq?)`, `unsubscribe(threadId)`, `listThreads(cwd?)`, `readThread(threadId)`, `startTurn(threadId, input)`, `steer(threadId, input)`, `interrupt(threadId)`. Use `call` for other methods (including `thread/resume` with `cwd` or `model`) |
| Receive notifications | `client.on(method, handler)`; `client.on("*", (params, method) => …)` receives all of them. Returns a function that unsubscribes |
| Answer server requests | `client.handle("item/tool/requestApproval" \| "ui/request", handler)`. Each kind of request has one handler; calling it again replaces it |
| Be notified when the connection closes | `client.peer.onClose(handler)` |
| Close | `client.close()` |

The three transports:

- `createLineTransport({ write, close?, onError? })`: a byte stream with one message per line (standard input/output, sockets). Call `feed(chunk)` on the returned object when data arrives, and `end()` when the stream ends; without `end()`, the client does not know the connection closed, and pending requests never fail.
- `createWebSocketTransport(socket, { onError? })`: one message per frame; works with the browser's `WebSocket` and Node's `ws`. Send `initialize` only after the connection opens.
- `createMemoryTransportPair()`: a connected pair within one process, passing objects directly.

Key points:

- **Reading replies**: the response to `turn/start` only means the turn started or was queued. The reply text comes from `item/agentMessage/delta` notifications, and the `turn/completed` notification marks the end of the turn.
- **Always handle the two requests**: use `client.handle` to answer `item/tool/requestApproval` (tool approvals) and `ui/request` (dialogs); answer `ui/request` with at least `{ cancelled: true }`. If you do not handle them, the client automatically responds "method not found": approvals keep waiting for another client to answer, so the turn stalls there, and the project trust question while opening a session is treated as "do not trust" and recorded.
- **Connecting to the resident server**: connect to the local socket with `net.connect(address)` and hook it up to `createLineTransport`. You can read the address from `address` in `~/.tau/daemon/daemon.json`. When connecting to the resident server, pass `cwd` to `thread/start`, `thread/resume`, and `thread/list`; otherwise the server's start directory (the home directory) is used.
- **WebSocket needs a token**: `client.initialize()` has no parameter for the token, so use `client.call("initialize", { clientInfo, protocolVersion: "tau/1", capabilities, auth: { token } })` instead.
- **When a request fails**, `call` throws a `JsonRpcError` with `code` and `data`. When the connection drops, unfinished requests fail with `-32000`.

## Relationship to the JSON, RPC, and ACP modes

`--mode rpc` and `--mode acp` are both adapters on top of `tau/1`: they turn their own protocol's commands into the methods above, and the notifications into their own protocol's events. `--mode rpc` always starts its own server instance in its own process; `--mode acp`, like the TUI, connects to the resident server first, so the editor, terminal, and phone attach to the same sessions. For how to use both, see [Driving tau from a program](automation.md).

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Starting the TUI shows `Could not start the resident server (…)` | The background server failed to start, so this run uses its own process. Look at the last few lines of `~/.tau/daemon/serve.log` |
| `tau serve start` prints `tau serve did not start` and a few log lines | The server exited after starting, or did not respond within 15 seconds. The lines that follow are the end of `serve.log`; a common cause is no usable model configuration (for example, `No model in … has a usable API key …`). Fix it and try again |
| `tau serve start` prints `Another tau serve answers at …` | A server of another version is at that address. Run `tau serve stop` first, or go straight to `tau serve restart` |
| `tau serve is already running at …` | When starting `tau serve --listen unix://` in the foreground, a server is already at the same address |
| `Resident server v… ≠ tau v… · tau serve restart` is shown | You upgraded `tau`, but the server is still the old one. Run `tau serve restart` |
| `Running without the resident server: … is set when the server starts.` is shown | The command line has an option fixed when the server starts, so this run uses its own process. To make it apply to the server, use `tau serve restart <options>` |
| No message at all, but after exiting the TUI the session does not stay in the background and other clients cannot see it | This run did not use the resident server, in one of the cases that print no reason: `--no-daemon` was given; `daemon.autoStart: false` is set and no server was running; or an option fixed at server start was given and no server was running. See [When the resident server is not used](#when-the-resident-server-is-not-used) |
| `daemon.autoStart: false` is set, but `tau` still connected to the resident server | This setting only prevents automatic startup; a server that is already running is still connected to. Stop it (`tau serve stop`), or pass `--no-daemon` this time |
| `Running as administrator: the resident server is not used …` is shown | Administrator terminals on Windows do not share the resident server. Start from an ordinary terminal |
| Changes to `models.json`, keys, environment variables, or global settings such as `defaultModel` and `httpProxy` have no effect | These are read when the server starts. Run `tau serve restart` |
| After changing other settings, `mcp.json`, extensions, or `AGENTS.md`, sessions already open do not change | These are read when the server opens a session, so the server does not need a restart. Run `/reload` in the TUI, or open a new session; see [When settings are read](#when-settings-are-read) |
| After changing `TAU_BASE_URL` or `TAU_API_KEY` in the current terminal, requests still go to the old address | The session runs in the server and uses the environment variables from when the server started. Run `tau serve restart` in a terminal where the variables are set, or pass `--no-daemon` this time |
| The session `tau -c` reattached switched models, or a new session does not use the server's default model | This terminal's environment has `TAU_MODEL` set (or `-m` was given); it is sent to the server as the model of the session opened this time and takes precedence over the model the session last used. Remove the variable; see [What this run brings to the session](#what-this-run-brings-to-the-session) |
| `-m` or `--permission-mode` was given, but the opened session did not change | The session is already in the server's memory (open elsewhere, or just exited and not yet unloaded), or it was opened with `--session <file path>`. Use `/model` or `/mode` after attaching |
| A new session starts in `bypass` or another mode you did not set | You switched modes earlier in another session, and that became the server's default mode. Change it back with `/mode`; setting `permissions.defaultMode` in global settings fixes the starting mode of every new session; see [What this run brings to the session](#what-this-run-brings-to-the-session) |
| After `tau serve start <options>` the options have no effect, and `status` in the output is `running` | The server was already running, so `start` returned right away. Use `tau serve restart <options>` |
| `--listen … is not supported (stdio, unix:// or unix://PATH; WebSocket comes later)` | `tau serve --listen` accepts only `stdio` and `unix://`. The WebSocket port for remote devices is not opened with `--listen`: use `tau serve remote on`, or add `--remote ws://HOST:PORT` when running in the foreground |
| `Lost the connection to the resident server; reconnecting…` is shown | The server stopped or is restarting. The TUI keeps reconnecting for 60 seconds and reattaches the session; after that it exits and says the session was saved, so continue with `tau -c` |
| `tau serve pair` prints `The resident server is not running (tau serve start)` | Pairing and device management need the server to be running |
| `tau serve pair` prints `Remote access is off (tau serve remote on)` | Remote access is not on yet |
| `tau serve pair` prints `Remote access did not start (see serve.log)` | The remote port could not listen (for example, the port is in use). Look for the `remote access did not start` line in `serve.log`, then run `tau serve remote on --listen ws://HOST:PORT` again with another port |
| `Remote listen address … is not ws://HOST:PORT` | The `--listen` address has the wrong format. Only addresses starting with `ws://` are accepted; the port defaults to 7700 when omitted |
| Opening the URL on the phone shows only `tau's web client is not built here` | You are running from source without building the web client. Run `npm run build:web` |
| The phone page returns to the pairing screen | The device was revoked, or `devices.json` was deleted. Run `tau serve pair` again |
| Entering the pairing code on the web page shows `Wrong pairing code` or `No pairing code is waiting (tau serve pair)` | The code was mistyped, or it was already used, expired, or hit 5 wrong attempts. Run `tau serve pair` again |
| The phone cannot open the URL | The phone and computer are not on the same network, or a firewall blocks the port. `tau serve pair` lists all of this computer's addresses, so try each one; outside the local network, use a tunnel |
| Your own client receives `-32600 Call initialize first` | The first request after connecting must be `initialize` |
| Your own client receives `-32602 Session … is not loaded; call thread/resume first` | The session was unloaded from memory after 60 idle seconds. Call `thread/resume` first |
| Your own client receives `-32002 Busy: … is running` | The session is running a turn or another task. Send again after `turn/completed` or `thread/task/ended` |

## Related

- [Driving tau from a program: JSON, RPC, ACP](automation.md): three ways to drive tau without writing a protocol client
- [Settings](settings.md): `daemon.autoStart`, `daemon.shutdownGraceSeconds`, `daemon.remote.listen`
- [Permissions](permissions.md): modes, rules, and "always allow" in approval requests
- [Troubleshooting](troubleshooting.md): other common problems
- [Protocol support](../reference/protocols.md): the protocols `tau` supports
