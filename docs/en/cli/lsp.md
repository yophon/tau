# Language servers (LSP)

Once language servers are configured, every time the model changes a file with the `edit` or `write` tool, it receives the new errors and warnings the language server reports for that file, without running a build. The model also gets a read-only `lsp` tool for jumping to definitions, finding references and looking up types. This page explains how to configure language servers, when they start, and how to troubleshoot them.

You install language servers yourself; tau only starts them and talks to them.

## Minimal example

Take TypeScript as an example. First install the language server:

```bash
npm install -g typescript-language-server typescript@6
```

Then write this in `~/.tau/lsp.json`:

```json
{
  "typescript": {
    "command": "typescript-language-server",
    "args": ["--stdio"],
    "extensionToLanguage": {
      ".ts": "typescript",
      ".tsx": "typescriptreact",
      ".js": "javascript",
      ".jsx": "javascriptreact"
    }
  }
}
```

Start tau and have the model change a `.ts` file. When the turn's tool calls finish, the terminal UI (TUI) shows a line `Found N new diagnostic issues in M files`, and the model receives the details of those issues at the same time. Type `/lsp` to see the server's status.

For tau to start a language server for a kind of file, three conditions must all hold. They are separate, and each one that is missing shows up differently:

| Condition | How to confirm | When it does not hold |
|---|---|---|
| The language server program is installed on this machine | The `npm install -g` above reported no error | `/lsp` shows this server as `executable not found` |
| The program's directory is on `PATH`, so typing the program name runs it | `which typescript-language-server` (`where` in the Windows cmd) prints a path | Same as above. If it is installed but cannot be found, the install directory is most likely not on `PATH` |
| A server in `lsp.json` declares this file extension | This server's line in `/lsp` lists `.ts` | No notice at all: changing this kind of file produces no diagnostics |

At the end, `/lsp` also lists language servers that are installed but not yet configured (`Installed but not configured: …`). Add one to `lsp.json` using the start command from the table in [Recommendations](#recommendations).

## Configuration file

Language servers go in `~/.tau/lsp.json`. The top-level keys are server names, and the values are their configurations. The file format matches `.lsp.json` in Claude Code plugins, so existing configurations work as they are.

A trusted project can also have `.tau/lsp.json`. A server in the project file with the same name as one in the global file replaces the global one entirely. For project trust, see [skills.md](skills.md).

Both files are read once when the session loads. After you change the configuration, type `/reload` in the TUI or open a new session for the new configuration to take effect.

| Field | Required | Default | Description |
|---|---|---|---|
| `command` | Yes | | The program to start. A name is looked up on `PATH`; you can also write an absolute path, or a relative path containing `/` (relative to the server's working directory). The name cannot contain spaces; put arguments in `args` |
| `extensionToLanguage` | Yes | | Maps file extensions (with the dot) to language identifiers; at least one entry |
| `args` | | | Array of arguments |
| `env` | | | Environment variables for the server process |
| `workspaceFolder` | | The session's working directory | The server's working directory and root |
| `initializationOptions` | | | Sent to the server with the `initialize` request |
| `settings` | | | Sent to the server with `workspace/didChangeConfiguration` |
| `startupTimeout` | | 30000 | Timeout for the `initialize` handshake, in milliseconds |
| `requestTimeout` | | 60000 | Timeout for each request, in milliseconds |
| `shutdownTimeout` | | 5000 | Wait between requesting shutdown and killing the process, in milliseconds |
| `restartOnCrash` | | `true` | Whether to restart after a crash the next time it is needed |
| `maxRestarts` | | 3 | Maximum number of restarts |
| `diagnostics` | | `true` | `false` stops receiving diagnostics; the `lsp` tool still works |
| `transport` | | | Accepts only `"stdio"` and `"socket"`, for compatibility; communication always uses standard input and output |

A few rules:

- **Validation covers the whole file.** If any server has an unknown field or a value of the wrong type, the whole file is not loaded. The reason appears in `/lsp`, in the form `Invalid LSP server config for "<file>": server "<name>" unknown field "<field>"`. When the session runs in the current process (`-p`, `--repl`, `--no-daemon` and so on), this line is also printed at startup, starting with `lsp:`. When the session runs in the resident server (daemon), the client that opened it shows the line as a notice.
- **Each extension belongs to one server.** When two servers declare the same extension, the first one wins, and `/lsp` lists the conflict. Extension matching is case-insensitive.
- **Values can contain variables.** Strings in `command`, `args`, `env`, `workspaceFolder`, `initializationOptions` and `settings` can contain `${VAR}`, `${VAR:-default}` and `${cred:name}`, with the same meaning as in `mcp.json`; see [connectors.md](connectors.md). Project files cannot use `${cred:…}` or reference key-like environment variables; servers that do are skipped, and `/lsp` shows a line `server "<name>" skipped: <reason>`.
- **Environment variables.** Key-like variables are removed from the server process's environment (by the same rules as for local MCP servers), and `TAU_PROJECT_DIR` and `CLAUDE_PROJECT_DIR` are added, both set to the session's working directory. `${VAR}` and `PATH` come from the process that runs the session: the default TUI session runs in the resident server and uses the environment from when the server started, so after you change environment variables or `PATH` in the terminal, run `tau serve restart`. For the resident server, see [daemon.md](daemon.md).
- **The working directory is not searched for programs.** A `command` written as a bare name is only looked up on `PATH`, so a script with the same name in the project is never run as the language server. On Windows, `.cmd` shims installed by npm can be started directly.

## What the model gets

### Diagnostics

- After the model changes a file that has a matching language server with `edit` or `write`, tau syncs the file's new content to the server.
- When the turn's tool calls finish, tau waits for new diagnostics for those files: 150 milliseconds after the last diagnostic arrives, and at most 5 seconds in total. It then hands the new issues to the model as a message. The TUI shows a line `Found N new diagnostic issues in M files`; press Ctrl+O to expand the full text.
- Diagnostics that arrive later are delivered when the next turn's tool calls finish, or, if this reply has no more tool calls, with your next message.
- The same issue is not reported again until the file is changed next time. All four levels, errors, warnings, information and hints, are sent to the model.
- Only changes made with the `edit`, `write` and `apply_patch` tools, and with extension tools that declare which files they change, are synced to the server. Files changed with `bash` or git are not synced until tau next changes them with one of these tools, or queries them with the `lsp` tool.

### The `lsp` tool

As long as at least one language server is configured, the model has the `lsp` tool. It is read-only and low risk, and by default needs no approval in any permission mode; if you write an `ask` or `deny` permission rule that matches it, the rule applies. Each call takes four arguments, `operation`, `filePath`, `line` and `character`, with line and column numbers starting at 1; `workspaceSymbol` also takes `query`. Supported operations:

| Operation | Effect |
|---|---|
| `goToDefinition` | Find a symbol's definition |
| `findReferences` | Find all references to a symbol |
| `hover` | Show a symbol's documentation and type |
| `documentSymbol` | List the symbols in a file |
| `workspaceSymbol` | Search the whole workspace for symbols by name |
| `goToImplementation` | Find implementations of an interface or abstract method |
| `prepareCallHierarchy` | Get the call hierarchy item for the function at a position |
| `incomingCalls` | Find the places that call this function |
| `outgoingCalls` | Find the functions this function calls |

When a server has just started and is still indexing the project, query results can be incomplete; for example, finding references returns only the declaration itself. Wait a moment and query again.

## Server lifecycle

- **Started on demand.** A server starts only the first time a matching file is changed or written, or the first time the `lsp` tool is used on it.
- **Program not found.** The status becomes `executable not found`, with the error `Executable not found in PATH: "<program>"`. Once you install the program, tau tries again the next time the server is needed, without restarting tau.
- **Crashes.** After a server crashes, it is restarted the next time it is needed, and the files it had open are reopened. When the number of restarts exceeds `maxRestarts`, or `restartOnCrash` is `false`, the server stops and its status is `stopped`.
- **Session end.** tau first asks the server to shut down normally. If it has not exited after `shutdownTimeout`, tau kills it along with its child processes.

`/lsp` lists each server's status, start command, the extensions it handles and the file it comes from. For servers that crashed or stopped, it also shows the most recent error and the last few lines of output. Configuration file errors, extension conflicts, and servers that are installed but not configured are listed here too.

| Status in `/lsp` | Meaning |
|---|---|
| `not started` | Not needed yet |
| `starting` | Starting |
| `running` | Running |
| `crashed (restarts on next use)` | Crashed; restarts the next time it is needed |
| `stopped` | No more restarts |
| `executable not found` | The program cannot be found on `PATH` |
| `shut down` | Shut down along with the session |

## Recommendations

When tau finds that a language server is already installed, it can ask you whether to enable it, which saves writing the configuration by hand. This question appears in only one situation: a TUI session running in the TUI's own process. By default the TUI hands the session to the resident server, and **then it does not ask**. Common situations where the session runs in the TUI's own process:

- You started with `--no-daemon`.
- You passed an option that keeps this run off the resident server, such as `--worktree`, `--tools` or `--no-mcp`.
- `daemon.autoStart` is `false` in settings, and no resident server was running at the time.

For the full list, see [daemon.md](daemon.md#when-the-resident-server-is-not-used).

`-p`, `--repl` and other ways of running never ask. If you do not want to change how you start tau just for this question, look at the `Installed but not configured` line in `/lsp` and write the configuration by hand from the table below. The effect is the same.

When the conditions above hold and the model changes a file with `edit` or `write`, tau asks once whether to enable a server if the table below has a server for that kind of file, its program is already on `PATH`, and you have not configured a server for that extension yet:

| Option | Result |
|---|---|
| `Yes, enable` | Writes the server into `~/.tau/lsp.json` and takes effect immediately |
| `No, not now` or Esc | Not enabled this time; tau asks again the next time you start the TUI |
| `Never for this server` | Never recommend this server again |
| `Disable all LSP recommendations` | Never recommend any server again |

tau asks at most once per TUI start; new sessions opened with `/new` do not ask again, and after `/reload` it can ask once more. If you make no choice for 30 seconds, the dialog closes on its own and counts as one dismissal; after 5 dismissals in total, tau stops recommending. This state is kept in `~/.tau/lsp-recommendations.json`; delete the file to bring recommendations back.

Choosing `Yes, enable` writes into `lsp.json` the start command from the table below and all the extensions the server handles by default (for example, the TypeScript entry also includes `.mts`, `.cts`, `.mjs` and `.cjs`).

Servers that can be recommended, and how to install them:

| Language | Server name | Start command | Install |
|---|---|---|---|
| C/C++ | `clangd` | `clangd --background-index` | Your system's package manager, or clangd.llvm.org |
| C# | `csharp-ls` | `csharp-ls` | `dotnet tool install --global csharp-ls` |
| Go | `gopls` | `gopls` | `go install golang.org/x/tools/gopls@latest` |
| Java | `jdtls` | `jdtls` | JDK 17 or later plus Eclipse JDT Language Server, with the `jdtls` launcher script on `PATH` |
| Kotlin | `kotlin-lsp` | `kotlin-lsp --stdio` | JetBrains kotlin-lsp |
| Lua | `lua` | `lua-language-server` | Your system's package manager |
| PHP | `intelephense` | `intelephense --stdio` | `npm install -g intelephense` |
| Python | `pyright` | `pyright-langserver --stdio` | `npm install -g pyright` |
| Ruby | `ruby-lsp` | `ruby-lsp` | `gem install ruby-lsp` |
| Rust | `rust-analyzer` | `rust-analyzer` | `rustup component add rust-analyzer` |
| Swift | `sourcekit-lsp` | `sourcekit-lsp` | Installed with the Swift toolchain |
| TypeScript/JavaScript | `typescript` | `typescript-language-server --stdio` | `npm install -g typescript-language-server typescript@6` |

Install TypeScript 6.x: `typescript` 7.x is the native compiler and does not include the tsserver that `typescript-language-server` needs.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `lsp: Invalid LSP server config for …` appears at startup | The configuration file has an unknown field or a value of the wrong type, so the whole file was not loaded. Fix the spot the message points to |
| `/lsp` shows `executable not found` | The program is not on `PATH`. Install it, or write `command` as an absolute path. If it runs in your terminal but `/lsp` still cannot find it: the default TUI session runs in the resident server and uses the `PATH` from when the server started, so run `tau serve restart` |
| A language server is installed, but tau never asks whether to enable it | tau only asks when the session runs in the TUI's own process, not when it connects to the resident server (the default); see [Recommendations](#recommendations). Look at the `Installed but not configured` line in `/lsp` and write the configuration by hand |
| Changing `lsp.json` makes no difference | The configuration is read when the session loads. Type `/reload` or open a new session |
| `"command" must not contain spaces; put arguments in "args"` | Move the arguments from `command` to `args` |
| `/lsp` shows `LSP server "x" is not used for .ts files` | The extension already belongs to another server. Remove one of the declarations |
| A file was changed but the model got no diagnostics | Use `/lsp` to confirm the server is `running` and not marked `diagnostics off`; confirm the file was changed with `edit`, `write` or `apply_patch` (changes from `bash` are not synced); diagnostics that take more than 5 seconds are delivered when the next turn's tool calls finish or with the next message |
| Finding references returns incomplete results | The server is still indexing. Wait a moment and query again |
| A server stops starting after crashing repeatedly | It reached `maxRestarts`. Use `/lsp` to look at the last lines of output for the cause; after fixing it, start a new session |
| A project's `.tau/lsp.json` has no effect | The directory is not trusted (`/lsp` says so), or the file uses `${cred:…}` or key-like environment variables |

## Related

- [connectors.md](connectors.md): MCP servers, the credential store, and variables in values
- [daemon.md](daemon.md): the resident server, and when sessions do not go through it
- [skills.md](skills.md): project trust
- [settings.md](settings.md): `shell.envAllow`
- [troubleshooting.md](troubleshooting.md): more troubleshooting
