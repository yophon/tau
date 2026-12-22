# Connecting external services: MCP servers and credentials

tau uses external services, such as GitHub, Linear, Notion or tools you write yourself, through MCP (Model Context Protocol) servers. This page explains how to configure MCP servers, store keys in the credential store, sign in with OAuth, and how tau reduces the chances of the model seeing your keys. Language server (LSP) configuration is in [lsp.md](lsp.md).

## Minimal example

1. Store the key in the credential store. Input is not echoed:

   ```bash
   tau credentials set github --note "GitHub PAT"
   ```

   What you enter here is a GitHub personal access token (PAT): a string you generate in your GitHub settings specifically for programs to use. It is not your login password, and it is not the API key for your model service (that goes in `models.json`; see [install.md](install.md)). Other servers each have their own tokens; request one as their documentation describes. Some servers use no token and sign in through a browser instead; see [OAuth sign-in](#oauth-sign-in).

2. Add the server to `~/.tau/mcp.json`, writing only a reference to the key:

   ```json
   {
     "mcpServers": {
       "github": {
         "url": "https://api.githubcopilot.com/mcp/",
         "headers": { "Authorization": "Bearer ${cred:github}" }
       }
     }
   }
   ```

3. Check that the configuration can connect. This command makes no model request:

   ```bash
   tau mcp list --check
   ```

4. Start tau. Servers connect in the background, and once a server is connected its tools are given to the model under names like `mcp__github__<tool name>`. In the terminal UI (TUI), type `/mcp` to see the status of each server.

## Configuration file

MCP servers go in the `mcpServers` object in `~/.tau/mcp.json`, keyed by server name. A trusted project can also have its own `.tau/mcp.json`; see [mcp.json in a project](#mcpjson-in-a-project).

```json
{
  "mcpServers": {
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer ${cred:github}" },
      "exposure": "deferred",
      "toolRisk": { "get_*": "low", "list_*": "low", "search_*": "low" }
    },
    "notes": {
      "command": "npx",
      "args": ["-y", "some-notes-mcp", "--dir", "${NOTES_DIR:-D:/notes}"],
      "env": { "NOTES_TOKEN": "${cred:notes}" }
    },
    "linear": { "url": "https://mcp.linear.app/mcp", "auth": "oauth" }
  }
}
```

Each server has either a `url` or a `command`. A server with neither is skipped with the reason `server "<name>" needs "command" or "url"`. For where to see skipped servers, see [Where to see configuration problems](#where-to-see-configuration-problems).

| Field | Applies to | Description |
|---|---|---|
| `url` | Remote servers | The Streamable HTTP address |
| `headers` | Remote servers | Extra request headers |
| `auth` | Remote servers | `"oauth"` means you sign in with `tau mcp login`; see [OAuth sign-in](#oauth-sign-in) |
| `oauth` | Remote servers | A pre-registered OAuth client: `clientId`, `clientSecret`, `scopes`, `callbackPort`. Most servers do not need it; for when you do, see [OAuth sign-in](#oauth-sign-in) |
| `command` | Local servers | The program to start, by name or path. Write only the program itself |
| `args` | Local servers | Arguments, one per array item |
| `env` | Local servers | Environment variables for this process |
| `cwd` | Local servers | The process's working directory |
| `exposure` | Both | How tools are given to the model: `direct` (default), `deferred`, `codemode`, `hidden`; see the next section |
| `toolExposure` | Both | Overrides `exposure` by tool name; keys can contain `*` |
| `toolRisk` | Both | Declares risk by tool name: `low`, `medium`, `high`; keys can contain `*` |
| `enabled` | Both | `false` turns this server off |
| `description` | Both | A one-line description. When omitted, the server's own description is used |
| `timeoutMs` | Both | Timeout for connecting to the server and listing its tools in a session; defaults to 10000 milliseconds. Tool calls themselves have no timeout. `tau mcp list --check` does not read this value and always waits 10 seconds |

`command` can only be a program name. `"command": "npx -y foo"` is treated as a program named `npx -y foo` and fails to start. On Windows, `.cmd` shims installed by npm (`npx`, `uvx` and so on) can be written by name directly.

### Variables in values

The values of `command`, `args`, `env`, `cwd`, `url`, `headers`, `oauth.clientId` and `oauth.clientSecret` can contain:

| Form | Meaning |
|---|---|
| `${VAR}` | The environment variable `VAR` |
| `${VAR:-default}` | The environment variable `VAR`, or the default value when it is unset or empty |
| `${cred:name}` | An entry in the credential store |

When a reference has no value, the server does not start, with a reason like `server "notes" skipped: ${cred:notes} has no value`. tau never replaces an unresolved reference with an empty string and connects anyway.

`${VAR}` reads the environment variables of the process that runs the session. The default TUI hands the session to the resident server (daemon), so it reads the environment from when the server started; variables you set in the current terminal are only picked up after `tau serve restart`. `tau mcp list` reads the current terminal's environment, so the two can give different results. For the resident server, see [daemon.md](daemon.md).

### Where to see configuration problems

Use `tau mcp list` to see skipped servers and the reasons: lines with problems start with `!`.

When the session runs in the current process (`-p`, `--repl`, `--no-daemon` and so on), the same content is also printed at startup, with each line starting with `mcp:`. When the session runs in the resident server, the client that opened it shows these lines as notices, and again after `/reload`.

`mcp.json` and credentials are read once when the session loads. After you change the configuration or add a credential, type `/reload` in the TUI or open a new session for the new configuration to take effect.

## How tools are given to the model

Each tool is registered as `mcp__<server name>__<tool name>`, with any character other than letters, digits and underscores replaced by `_`. In two cases the actual name differs from what this rule produces:

- The result is longer than 64 characters (the length limit model services put on tool names). The name is shortened to at most 64 characters and ends in `_` plus 8 hexadecimal characters.
- After the replacement, two tools have the same name, such as `a-b` and `a_b` on the same server. All the clashing tools get a suffix of the same kind.

If a name does not match when you write permission rules or `--tools`, use `/tools` in the TUI to see the names actually registered.

Two servers whose names differ only by `-` and `_` conflict, and the second one shows as offline.

`exposure` decides how the model reaches these tools:

| Value | Behavior |
|---|---|
| `direct` | Tools appear directly in the model's tool list. Servers with many tools take up a lot of context |
| `deferred` | Tools are not in the list; the model loads them on demand with `tool_search` |
| `codemode` | Tools are called from `codemode` scripts |
| `hidden` | Tools are registered but the model cannot reach them |

`toolRisk` decides whether a tool needs approval. Tools marked `low` need no approval in the `supervised` permission mode; tools without a declaration are treated as `medium` and ask you. Annotations the server puts on its own tools, such as read-only hints, do not affect the decision; only the `toolRisk` you write counts. For permission modes, see [permissions.md](permissions.md).

Whether the model can use a given tool depends on three separate things:

1. **Is the server connected?** In `/mcp`, the server shows `●`, followed by `connected` and the number of tools.
2. **Are the tools registered?** A server's tools are registered in the session only after it connects. The tool count in `/mcp` is how many are registered.
3. **Is the tool in the model's tool list?** Only `direct` tools are in the list directly. `deferred` and `codemode` tools are registered, but the model has to go through `tool_search` or `codemode` to use them; `hidden` tools are out of reach.

So when `/mcp` shows a server as connected with 12 tools but the model says it has no such tool, check the server's `exposure` first.

Servers connect in parallel when the session starts and do not block input. The first message waits up to 10 seconds for the servers that have `direct` tools to connect; after that the conversation starts anyway, and with a UI tau shows `MCP servers are still connecting; their tools become available once connected.`.

If any server with `direct` tools is still connecting when the session starts, the model gets an extra `wait_for_mcp_servers` tool, which stays for the whole session (it remains in the list after all servers connect, and reports each server's status when called). The model can use it to wait for particular servers to connect, by default for up to 60 seconds, with a maximum of 300 seconds. Servers that only have `deferred` or `codemode` tools do not bring this tool: when the model calls `tool_search` or `codemode`, tau itself waits for them to connect.

## Checking status and reconnecting

| Command | Effect |
|---|---|
| `tau mcp list` | Lists each server, the file it comes from and the credentials it uses. Lines with configuration problems start with `!`, and the exit code is then 1 |
| `tau mcp list --check` | Also connects to each server once and reports `ok`, the protocol version and the tool count, or `failed: <reason>`. See the notes below |
| `/mcp` | Shows each server in the session: connected (`●`), connecting (`◐`), not connected (`○`), offline (`✗` with the reason; for a local server that ended by itself, the exit code and the last lines of its error output) |
| `/mcp reconnect <server>` | Reconnects one server. Without a name, reconnects every server that is not connected. It reconnects with the configuration read when the session loaded and does not reread `mcp.json` |
| `tau --no-mcp` | Loads no MCP servers for this run |

`tau mcp list --check` differs from connections in a session in three ways:

- It always waits at most 10 seconds per server and does not read `timeoutMs`. A server that starts slowly and only connects in a session because you raised `timeoutMs` is reported as failed here.
- It connects to servers with `"auth": "oauth"` using the login saved by `tau mcp login`; without one they fail.
- Connection failures do not affect the exit code. The exit code reflects only configuration problems (1 when there are `!` lines); even if no server connects, the exit code can still be 0. When you use it as a check in a script, look for `failed:` in the output yourself.

MCP servers load in every way of running: the TUI, `-p`, `--mode json`, `--mode rpc`, `--mode acp` and the resident server (daemon). Servers that an editor brings over ACP are merged with those in the configuration files; when names clash, the editor's wins.

## The credential store

The credential store is `~/.tau/credentials.json` (permissions 0600), and only `tau credentials` writes to it.

```bash
tau credentials set github --note "GitHub PAT"   # typed without echo
echo "$TOKEN" | tau credentials set github       # or piped on stdin
tau credentials list                             # names, notes and which config files refer to them; never values
tau credentials remove github
tau credentials audit                            # plaintext secrets and unresolved references
```

Credential names can only contain lowercase letters, digits, `-` and `_`, up to 64 characters.

The places of use that `tau credentials list` reports only cover `models.json`, `mcp.json`, `settings.json` and `gateway/config.json` under `~/.tau`. `lsp.json` is not covered, so a credential shown as `not referenced` may still be used by `lsp.json`. Check before you delete it.

Where you can write `${cred:name}`:

| File | Where | Restrictions |
|---|---|---|
| `~/.tau/mcp.json` | The fields listed in the previous section | Can be embedded inside a string, such as `"Bearer ${cred:github}"` |
| `~/.tau/lsp.json` | `command`, `args`, `env`, `workspaceFolder`, `initializationOptions`, `settings` | Same as above |
| `~/.tau/models.json` | Values of `apiKey` and `headers` | The whole value must be exactly `${cred:name}`; it cannot be embedded in other text |

`tau credentials audit` checks `models.json`, `mcp.json`, `settings.json` and `gateway/config.json` under `~/.tau` (those that exist) and reports two kinds of problems, with exit code 1 when it finds any:

- `PLAINTEXT_FOUND`: a key is written directly in the configuration. Store the value in the credential store and replace it in the configuration with `${cred:name}`.
- `REF_UNRESOLVED`: a reference to a name that is not in the credential store.

There are two things it cannot catch:

- Files that are not valid JSON are skipped silently. The output `No plaintext secrets or unresolved references found.` does not mean every file was checked.
- Plaintext is detected by field name only: the field name contains `KEY`, `SECRET`, `TOKEN`, `PASSWORD`, `PASSWD`, `AUTH` or `CREDENTIAL`, or is `Authorization` in `headers`, and the value is at least 8 characters long. Keys written in `args` or in fields with other names are not found.

## OAuth sign-in

When a server has `"auth": "oauth"`, sign in once first:

```bash
tau mcp login linear
tau mcp logout linear
```

`tau mcp login` prints an authorization link and tries to open it in a browser. When you finish signing in, the browser is redirected back to a local callback address (`http://127.0.0.1:<port>/callback`), and sign-in is complete.

- When the machine running tau has no browser (such as a remote server), open the link on your own computer and sign in, then paste the address the browser finally lands on back into the terminal. It does not matter that the address does not open on your computer.
- Tokens are stored in `~/.tau/mcp-auth.json` (permissions 0600). tau sends the token when connecting, and refreshes it automatically when it is about to expire or the server returns 401.
- When the token cannot be refreshed, or the server asks for broader scopes (403 `insufficient_scope`), the server shows as offline with the reason `MCP OAuth authorization requires user interaction`. Run `tau mcp login <server>` again. tau never opens a browser on its own while connecting. When you sign in again, the newly requested scopes are added to the existing ones.
- For most servers, `"auth": "oauth"` is enough: during sign-in tau registers itself with the server automatically (dynamic client registration), so no `oauth` field is needed. You only need it in two cases: `tau mcp login` reports `Sign-in failed: Authorization server does not support dynamic client registration`, or the service's documentation asks you to create an OAuth application in its console first. In that case, put the client ID and secret you get from creating the application in `clientId` and `clientSecret`; set `callbackPort` to the port of the callback address you registered in the application (`http://127.0.0.1:<port>/callback`); and set `scopes` to the scopes you request, as the service's documentation describes:

  ```json
  {
    "mcpServers": {
      "linear": {
        "url": "https://mcp.linear.app/mcp",
        "auth": "oauth",
        "oauth": {
          "clientId": "my-client-id",
          "clientSecret": "${cred:linear-secret}",
          "scopes": ["read"],
          "callbackPort": 8765
        }
      }
    }
  }
  ```

`auth` can only be written in `~/.tau/mcp.json`.

## mcp.json in a project

`.tau/mcp.json` in the project root loads only in trusted projects. When the directory is not trusted, this file is ignored, and `tau mcp list` shows a line `ignored, the directory is not trusted`. For project trust, see [skills.md](skills.md).

A project file comes from the repository and may have been written by someone else, so it is restricted to keep a cloned repository from sending your keys to a server of its choosing:

- It cannot use `${cred:…}`.
- It cannot reference environment variables whose names contain `KEY`, `SECRET`, `TOKEN`, `PASSWORD`, `PASSWD`, `AUTH` or `CREDENTIAL`.
- Servers that break either rule are skipped and the reason is reported.
- `toolRisk` is ignored. Servers that set `auth` are skipped.
- For a server with the same name in `~/.tau/mcp.json`, the project file can only change `enabled`, `exposure` and `toolExposure`. If it sets any other field, the entry has no effect.

## Other server capabilities

Besides tools, tau supports these MCP server capabilities:

- **Resources.** When a server provides resources, the model gets three extra read-only tools: `list_mcp_resources`, `list_mcp_resource_templates` and `read_mcp_resource`. They are low-risk tools and need no approval by default. When a server's `exposure` is `hidden`, its resources cannot be read.
- **Referencing resources in the input box.** Type `@` in the TUI input box and resources appear in the completion menu along with files; a selected resource becomes `@server:address`. When you send the message, tau reads the resource and attaches it to the message. In ways of running without completion you can type it by hand, but it has to be in the message text, preceded by the start of a line or whitespace, for example `tau -p "Summarize @docs:file:///guide.md"`. An `@…` passed as a separate command-line argument (`tau @docs:file:///guide.md -p "Summarize"`) is treated as a local file path, and no resource is read.
  If reading fails, the message is still sent, just without the resource: with a UI there is a one-line warning `Could not read @server:address: <reason>`; without one there is no notice. When the server name does not match, the server provides no resources, or its `exposure` is `hidden`, the `@…` stays in the message as typed, again with no notice.
- **Prompts as commands.** Prompts provided by the server become slash commands `/mcp__<server>__<prompt name>`, with `(MCP)` and the arguments shown after the description. The words after the command are split on whitespace and fill the arguments in order; any extra words go into the last argument. When a required argument is missing, no request is sent and only the usage is shown.
- **Servers asking you for information** (elicitation). When a server needs more information from you during a tool call, tau shows a dialog that says which server is asking. For a form request, fill in each item and choose `Submit` to submit, `Decline` to refuse, or press Esc to cancel. For a link request, tau shows the full URL and domain, and opens it only after you choose `Open in browser`; there is a warning when the domain uses punycode (`xn--`). When nobody can be asked, the answer is always cancel: standard input is not a terminal (a pipe, CI), or tau runs with `--mode json`. `-p` run in a terminal still asks. The `Elicitation` hook can answer before the dialog appears, and works without a UI too; `ElicitationResult` can change or block your answer; see [hooks.md](hooks.md).
- **Images and binary content.** Images returned by a tool go straight to the model. Other binary resources are saved as temporary files, and the result gives the path.
- **Working directory.** tau tells servers the current working directory as a root (roots), which file system servers use to decide which directories they may access.
- **Progress and cancellation.** When a server reports progress, it is shown on the tool's line. When you abort a tool call, tau asks the server to stop that call: for local servers and remote servers using older protocols it sends a cancellation notification; for remote servers using the 2026-07-28 protocol it closes that request's connection directly without a separate notification.
- **Long output.** When the text of a tool result exceeds 20 KB, the middle is cut out, the full content is saved as a temporary file, and the result gives the path, so the model can read it in pieces with `read`.

### Protocol versions

tau supports both MCP 2026-07-28 and the earlier handshake-based versions (2025-11-25 and before), with no configuration. When connecting to each server, it first asks whether the server supports 2026-07-28, and falls back to the old handshake if not. `/mcp` and `tau mcp list --check` show the version each server actually uses.

For a normal older server, this question costs only one extra round trip. A local server that does not answer the question at all makes tau wait for the full timeout before falling back to the old handshake: `timeoutMs` in a session (10 seconds by default), and a fixed 10 seconds in `tau mcp list --check`. Set the environment variable `TAU_MCP_PROTOCOL_NEGOTIATION=legacy` to skip the question and use the old handshake for all servers.

## Keeping keys away from the model

tau does three things to reduce the chances of keys leaking to the model. They reduce accidents and are not a security boundary: the model can still get around them by encoding, building paths in pieces and so on.

1. **Commands the model runs do not get key-like environment variables.** The environment of the `bash` and `powershell` tools and of local MCP servers has variables removed whose names contain `KEY`, `SECRET`, `TOKEN`, `PASSWORD`, `PASSWD`, `AUTH` or `CREDENTIAL`, as well as variables whose value equals any known key. `SSH_AUTH_SOCK`, `SSH_AGENT_PID`, `XAUTHORITY` and `GPG_AGENT_INFO` are kept. To keep other variables, write this in `~/.tau/settings.json`:

   ```json
   { "shell": { "envAllow": ["GH_TOKEN"] } }
   ```

   Commands you run yourself with `!` in the TUI are not affected. Put the keys a local MCP server needs in its `env`.

2. **The model's tools cannot read tau's credential files.** `read`, `write`, `edit`, `grep`, `find`, `ls`, and `bash` and `powershell` commands are blocked when they touch `credentials.json`, `models.json`, `mcp.json` or `mcp-auth.json` under `~/.tau`, and the model receives a reason starting with `Blocked:`. File tools are judged by path. Commands are judged by text: a command is blocked whenever it contains `credentials.json`, `mcp-auth.json`, `.tau/models.json` or `.tau/mcp.json`, even if it refers to a file with the same name in another directory. In that case let the model use the file tools such as `read` and `edit`, which look at the full path, or run the command yourself with `!` in the TUI.

3. **Keys in output are masked.** tau records a set of key values, and when they appear in tool output, it replaces them with `[hidden:<name>]` before handing the output to the model and writing it to the session file. Only recorded values are masked.

   | Recorded | Not recorded |
   |---|---|
   | Every entry in the credential store | Keys written in plain text in `apiKey` or `headers` in `models.json`, or in `headers`, `url` or `args` in `mcp.json` |
   | Values of environment variables whose names contain `KEY`, `SECRET`, `TOKEN` and so on, including model keys such as `TAU_API_KEY` and `OPENAI_API_KEY` | Model keys passed on the command line with `-k` (`--api-key`) |
   | Resolved values of `apiKey` and `headers` in `models.json` written as `$NAME`, `${cred:name}` or `!command` | Values shorter than 8 characters (values that short would collide with ordinary text) |
   | Values of key-like variables in `env` in `mcp.json` and `lsp.json` | |

   So to have a key masked, put it in the credential store or an environment variable and write only a reference in the configuration. Do not write it in plain text, and do not pass it with `-k`.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `server "x" skipped: ${cred:x} has no value` appears in `tau mcp list` (or at startup, on a line starting with `mcp:`) | The credential is not in the credential store. Run `tau credentials set x`, then `/reload` or open a new session |
| `MCP server "x" unavailable: <reason>` | The server cannot be reached. The session continues without its tools. If the cause is on the server's side (not started, network down), fix it and reconnect with `/mcp reconnect x`; no restart is needed. If the cause is in `mcp.json`, you need `/reload` or a new session after fixing it: `/mcp reconnect` still uses the configuration from before the change |
| You set an environment variable in the terminal, but the server in the session still reports `${VAR} has no value` | The default TUI session runs in the resident server, which uses the environment from when it started. Run `tau serve restart` |
| A local server reports `spawn … ENOENT` | The program cannot be found. Check that `command` holds only the program name, that the arguments are in `args`, and that the program is on `PATH` |
| The reason is `MCP OAuth authorization requires user interaction` | You are not signed in, or the token is no longer valid. Run `tau mcp login x` |
| `tau mcp list --check` reports failure for an OAuth server | There is no login yet, or it has expired. Run `tau mcp login <server>` |
| A project's server does not appear | The directory is not trusted, or the project file uses `${cred:…}`, key-like environment variables or `auth`. Run `tau mcp list` and look at the lines starting with `!` |
| A command fails because an environment variable is missing, and the result includes `tau removes … from the environment` | The variable was removed as a key. Add its name to `shell.envAllow` |
| The model does not use a server's tools | Use `/mcp` to see whether it is connected and how many tools it has. With `exposure` set to `deferred`, tools load only through `tool_search`; with `hidden`, they are out of reach |
| An MCP tool name in a permission rule or `--tools` has no effect | When a name is longer than 64 characters or clashes with another tool, the registered name has a suffix. Use `/tools` to see the actual name |
| `tau mcp list --check` shows `failed` for everything, but the exit code is 0 | The exit code reflects only configuration problems. For connection results, look for `ok` or `failed:` on each line |
| A tool needs approval every time | MCP tools without a declared risk are treated as `medium`. Mark read-only tools as `low` in `toolRisk`, or write permission rules |

## Related

- [lsp.md](lsp.md): language server configuration
- [daemon.md](daemon.md): the resident server, and which process a session runs in
- [permissions.md](permissions.md): permission modes and rules, and approval of MCP tools
- [settings.md](settings.md): settings such as `shell.envAllow`
- [troubleshooting.md](troubleshooting.md): more troubleshooting
