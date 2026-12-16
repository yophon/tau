# Installation and first run

This page gets the `tau` command running: you prepare the environment, start tau from source, configure a model and have a first conversation. It also covers the most common operations in the UI.

```bash
git clone https://github.com/yophon/tau.git
cd tau
npm ci --ignore-scripts

export TAU_BASE_URL=https://api.deepseek.com/v1
export TAU_API_KEY=sk-...
export TAU_MODEL=deepseek-chat
npm run tau
```

The example above uses an OpenAI-compatible endpoint. To use another service, change these three variables. For other protocols, see "Configuring a model" below.

The commands on this page are written for bash (macOS, Linux, and Git Bash on Windows). In PowerShell, you set environment variables like this:

```powershell
$env:TAU_BASE_URL = "https://api.deepseek.com/v1"
$env:TAU_API_KEY = "sk-..."
$env:TAU_MODEL = "deepseek-chat"
```

## Requirements

- Node.js 22.19 or later. tau runs the TypeScript source directly and needs no build step.
- git. You need it to clone the repository, and features such as `--worktree` and `/diff` depend on it.
- On Windows, install Git for Windows. The `bash` tool uses its Git Bash on Windows and falls back to `cmd.exe` when it cannot find it.

## Running from source

`@yophon/tau-cli` on npm is an older release and lags behind the repository. This documentation describes the current version in the repository, so run it from source:

```bash
git clone https://github.com/yophon/tau.git
cd tau
npm ci --ignore-scripts
npm run tau -- --version
```

`npm run tau` passes everything after `--` to `tau` unchanged. For example, `npm run tau -- --help` prints all options.

`npm run tau` always uses the repository root as its working directory. To have tau work in another project, go to that project's directory and run the entry file with Node directly. The example below assumes the repository is cloned at `~/code/tau`; replace it with your actual path:

```bash
cd ~/code/my-project
node --disable-warning=ExperimentalWarning ~/code/tau/packages/cli/src/main.ts
```

You can give this command an alias. Put it in your shell's startup file (such as `~/.bashrc`) and it is available in every new terminal. The rest of this documentation writes it as `tau`:

```bash
alias tau='node --disable-warning=ExperimentalWarning ~/code/tau/packages/cli/src/main.ts'
```

In PowerShell, use a function instead of an alias and put it in the file that `$PROFILE` points to:

```powershell
function tau { node --disable-warning=ExperimentalWarning C:\code\tau\packages\cli\src\main.ts @args }
```

Aliases and functions only work inside a shell. When another program (an editor, or a child process in a script) needs to start tau, write out the full `node` command above.

## Configuring a model

tau ships with no models and no keys, so you need to tell it which service to use. There are two ways: point it at one endpoint with environment variables (or command-line options), or describe several models at once in `~/.tau/models.json`.

### One endpoint from environment variables or options

| Option | Environment variable | Meaning |
|---|---|---|
| `-b`, `--base-url <url>` | `TAU_BASE_URL` | Service URL |
| `-k`, `--api-key <key>` | `TAU_API_KEY` | API key |
| `-m`, `--model <model>` | `TAU_MODEL` | Model name |
| `--provider <name>` | `TAU_PROVIDER` | Protocol, see the table below; defaults to `openai` |

`--provider` selects the protocol used to talk to the service, not the vendor. Services that are compatible with the OpenAI API, such as DeepSeek and Ollama, all use the default `openai`, so you do not need `--provider` for them.

tau supports four protocols:

| `--provider` | Protocol | Required | Vendor-specific environment variables |
|---|---|---|---|
| `openai` (default) | OpenAI Chat Completions and compatible services | Service URL and model name. The key can be omitted (local services usually do not need one) | `OPENAI_BASE_URL`, `OPENAI_API_KEY` |
| `anthropic` | Anthropic Messages API | Key and model name. The service URL defaults to the official one | `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` |
| `openai-responses` | OpenAI Responses API | Key and model name. The service URL defaults to the official one | `OPENAI_BASE_URL`, `OPENAI_API_KEY` |
| `google` | Gemini API | Key and model name. The service URL defaults to the official one | `GEMINI_API_KEY` |

The service URL is taken in this order: command-line options, then `TAU_BASE_URL`, and finally the vendor-specific variables. A key is only sent to the URL configured in the same place:

- A URL from `--base-url` uses `--api-key`. Without `--api-key`, it uses `TAU_API_KEY` if `TAU_BASE_URL` is not set or is the same URL as `--base-url`.
- `TAU_BASE_URL` uses `--api-key` or `TAU_API_KEY`.
- `OPENAI_BASE_URL` and `ANTHROPIC_BASE_URL` use `--api-key` or the same vendor's key variable.
- With no URL given (the official URL), tau uses `--api-key`, the same vendor's key variable, or `TAU_API_KEY` when `TAU_PROVIDER` names this protocol.

When a key in your environment is not used because it was not configured with the URL, tau prints a line `Not sending ... to the ... endpoint` at startup that says which variable to set or to use `--api-key`. For example, with `TAU_BASE_URL` and `OPENAI_API_KEY` set but no `TAU_API_KEY`, requests carry no key.

`TAU_BASE_URL` and `TAU_API_KEY` only apply to the protocol that `TAU_PROVIDER` names (`openai` when `TAU_PROVIDER` is not set). This keeps one vendor's key from being sent to another vendor's URL. For example, if `TAU_API_KEY` is set in your environment and you start tau with `--provider anthropic`, `TAU_API_KEY` is not used. Either also set `TAU_PROVIDER=anthropic`, or use `ANTHROPIC_API_KEY` instead.

```bash
# Anthropic
export ANTHROPIC_API_KEY=sk-ant-...
tau --provider anthropic -m <model-id>

# Gemini
export GEMINI_API_KEY=...
tau --provider google -m <model-id>
```

### Several models in `models.json`

Put the services and models you use often in `~/.tau/models.json`. You can then switch between them with `-m` and with `/model` in the UI, and the URL, key and protocol switch along with the model.

```json
{
  "providers": {
    "deepseek": {
      "baseUrl": "https://api.deepseek.com/v1",
      "api": "openai-completions",
      "apiKey": "$DEEPSEEK_API_KEY",
      "models": [{ "id": "deepseek-chat", "contextWindow": 128000 }]
    },
    "anthropic": {
      "api": "anthropic-messages",
      "apiKey": "$ANTHROPIC_API_KEY",
      "models": [{ "id": "<model-id>", "contextWindow": 200000, "input": ["text", "image"], "reasoning": true }]
    }
  }
}
```

Each key under `providers` is a name you choose for that service. A model's full name is `service/model-id`, for example `deepseek/deepseek-chat`. When a model id is unique across all services, you can write the id alone. The service name is not the same thing as `--provider` from the previous section: `--provider` only accepts the four protocol names, while you choose the service name freely, and the `api` field decides which protocol the service uses.

The file format is the same as pi's `models.json`, so you can copy an existing file over. tau reads only the fields listed below and ignores the rest. Models whose `api` is not supported are skipped with a warning.

Service-level fields:

| Field | Meaning |
|---|---|
| `api` | Protocol: `openai-completions` (default), `anthropic-messages`, `openai-responses`, `google-generative-ai` |
| `baseUrl` | Service URL. Required for `openai-completions`; the other protocols use the official URL when it is omitted |
| `apiKey` | Where the key comes from; see the forms below. Omit this field for local services that need no key |
| `headers` | Request headers sent with every request. Values use the same forms as `apiKey` |
| `models` | The list of models, at least one |

Model-level fields:

| Field | Meaning |
|---|---|
| `id` | Model name. Required |
| `name` | Display name |
| `contextWindow` | Size of the context window (in tokens). tau compacts the conversation automatically as it nears the limit only when it knows the window size. Without `models.json`, set it with `-w` or `TAU_CONTEXT_WINDOW` |
| `maxTokens` | The model's output limit. With the `anthropic-messages`, `openai-responses` and `google-generative-ai` protocols, it is sent to the service as the output limit for every reply. With `openai-completions`, ordinary chat requests carry no output limit, and this value is only used for the summary request during compaction |
| `input` | What the model accepts as input: `["text"]` or `["text", "image"]`. When omitted, the model is treated as text-only |
| `reasoning` | Whether the model supports reasoning. Defaults to `false` |
| `cost` | Prices in US dollars per million tokens: `input`, `output`, `cacheRead`, `cacheWrite`. When `input` and `output` are set, the UI shows costs |
| `toolCalling` | `"prompt"` means the model does not support native tool calling, and tau has it call tools through a format agreed in the prompt instead. Defaults to `"native"` |
| `api`, `baseUrl` | Override the service-level fields of the same name |
| `headers` | Merged with the service-level `headers`. When both define the same header, the model-level one wins; the other service-level headers are kept |

Values of `apiKey` and `headers` can be written in four forms:

| Form | Value |
|---|---|
| `$NAME` or `${NAME}` | The environment variable `NAME` |
| `!command` | Runs the command and takes its standard output. Runs once per process |
| `${cred:name}` | The entry named `name` in tau's credential store; see [Connectors](connectors.md) |
| Anything else | The literal value |

tau only reads `~/.tau/models.json`. A file with the same name in the project directory is never read: only your own configuration decides which URL your keys are sent to.

Run `tau --list-models` to list the models currently available. A model is "available" when its `apiKey` resolves to a non-empty value, or when it has no `apiKey` field. Leaving out `apiKey` only makes sense for `openai-completions` services that need no key (such as a model server on your machine). The other three protocols require a key: such a model is still listed, but starting with it fails with `--provider ... requires an API key`.

### Which model is used at startup

1. If the command line includes any of `--base-url`, `--api-key` or `--provider`: tau uses the endpoint those options describe (missing parts come from environment variables) and does not pick a model from `models.json`. The file is still read, so its warnings are still printed and any `!command` in `apiKey` still runs.
2. Otherwise, if `models.json` has an available model, tau picks from the file:
   - `-m` is given and the model is in the file: tau uses it.
   - `-m` is given and the model is not in the file: if it is written as `service/model-id` and the file has that service, tau requests that id from that service; otherwise it requests the id from the service of the default model. This lets you use a model the service supports but that you have not written into the file, though it has no context window or prices from the file.
   - `-m` is not given: tau uses `defaultModel` from [Settings](settings.md) (optionally with `defaultProvider`). If that is not set or not found in the file, it uses the first available model in the file.

   In this case `TAU_BASE_URL` and `TAU_API_KEY` have no effect. `TAU_MODEL` depends on the situation: under `--mode acp`, and when the terminal UI is connected to the resident server (the terminal UI's default, see below), it acts like `-m`. When the session runs in the current process (`-p`, `--repl`, `--mode json`, `--mode rpc`, or the terminal UI with `--no-daemon`), it has no effect.
3. Otherwise, tau uses the endpoint described by the environment variables.

## Your first conversation

Run `tau` in your project directory. In a terminal it opens the terminal UI (TUI): the conversation is at the top and the input box is at the bottom.

1. If the project directory has extensions, settings, skills or other resources under `.tau/`, tau first asks whether you trust this directory. If you answer no, those resources are not loaded and everything else works as usual. The one exception is the `deny` and `ask` permission rules in the project settings: they can only tighten permissions, so they always apply. See [Skills and instruction files](skills.md#project-trust).
2. Type a message and press Enter to send it.
3. When the model wants to run a command or change a file, tau asks for your approval first. The default permission mode is `supervised`: reading files runs directly, while writing files and running commands asks first. You can allow just this call, allow calls of the same kind in this project from now on, or deny it. For modes and rules, see [Permissions](permissions.md).
4. Conversations are saved automatically in per-working-directory subdirectories of `~/.tau/sessions/`, so you can pick them up later.

By default, the terminal UI starts a resident server (daemon) in the background to run the session, so a turn in progress can finish after you close the terminal window. Add `--no-daemon` to run the session only in the current process. See [The resident server](daemon.md).

## Basic UI operations

| Key or input | Action |
|---|---|
| Enter | Send. Anything you send while the model is working is inserted into the current turn |
| Shift+Enter or Ctrl+J | New line. Typing `\` at the end of a line and pressing Enter also starts a new line |
| Tab | Complete commands, `@` files and paths. While the model is working: queue the input to be sent after this turn ends |
| Esc | Interrupt the model's current work. When idle, clear the input box |
| Ctrl+C | Interrupt; when idle, clear the input box; press twice with an empty input box to quit |
| Ctrl+D | Quit when the input box is empty. Typing `exit`, `quit` or `/quit` also quits |
| ↑ / ↓ | Move between lines in the input box; past the first or last line, browse what you sent before |
| Shift+Tab | Cycle the permission mode |
| Ctrl+O | Expand or collapse tool call details |
| Ctrl+T | Show or hide the model's reasoning |
| `?` (with an empty input box) | Show all shortcuts |
| `!command` | Run a shell command directly; its output goes into the conversation. The output of `!!command` does not |

You can change the keys: `/keybindings` opens `~/.tau/keybindings.json` in your editor.

Input that starts with `/` is a command. Type `/` to list all commands. The most common ones are:

| Command | Action |
|---|---|
| `/help` | List all commands and shortcuts |
| `/model [model]` | Show or switch the model |
| `/thinking [level]` | Show or set the reasoning effort |
| `/mode [mode]` | Show or switch the permission mode |
| `/new` (or `/clear`) | Start a new session with an empty context |
| `/resume [session]` | Switch to a saved session |
| `/compact [instructions]` | Compact earlier conversation into a summary to free up context |
| `/context` | Show what is taking up the context window |
| `/usage` | Show token usage and cost for each turn |
| `/diff` | Show uncommitted changes |
| `/rewind` | Go back to just before an earlier message, restoring the code, the conversation or both |
| `/init` | Have the model write an `AGENTS.md` for this project |
| `/settings` | Change the model, reasoning effort, permission mode and display options |
| `/reload` | Reload extensions, prompt templates and instruction files |
| `/diagnostics` | Show loaded extensions and resources and their diagnostics |

By default the terminal UI fills the whole screen and handles scrolling itself. Add `--inline` to print into the terminal's main screen instead, so the history stays in the terminal's own scrollback; you can also set the environment variable `TAU_TUI_MODE=inline` or choose it in `/settings`. Add `--repl` for a simple line-based interface.

## One-shot prompts

`-p` runs one prompt and exits, which is useful in scripts:

```bash
tau -p "Summarize what this repository does"
tau -p "Review this file" @src/main.ts
tau --mode json -p "List the TODO comments under src/"
```

- `@file` arguments put the contents of text files into the first message; images are attached.
- The exit code is 1 when the request fails, is interrupted, or the reply is truncated.
- When standard input is a terminal, `-p` still asks you about tool calls that need approval. When standard input is not a terminal (a pipe, CI), nobody can answer, so those calls are denied. Allow them in advance with `--permission-mode` or `--allowed-tools`; see [Permissions](permissions.md).
- When you need structured output or want a program to drive tau, see [Driving tau from programs](automation.md).

## Continuing a previous session

| Option | Action |
|---|---|
| `-c`, `--continue` | Continue the most recent session in the current directory. Starts a new session when the current directory has none |
| `-r`, `--resume` | Open the session list so you can pick one. Terminal UI only |
| `--session <session>` | Resume a specific session. It can be the path of a session file, or the id or name of a session in the current directory |
| `--no-session` | Do not save this new conversation. Do not combine it with `-c` or `--session`: in the terminal UI that still resumes the original session and keeps writing to it, while `-p` and `--repl` ignore `-c` and `--session` and start a new conversation that is not saved |
| `--session-dir <dir>` | Save sessions in the given directory instead of under `~/.tau/sessions/` |

In the UI, use `/resume` to switch sessions, `/name <name>` to name the current session, and `/session` to see the current session's file and id.

Sessions are filed by the working directory tau started in. `-c` and `--session <id>` only look among the current directory's sessions, so run them in the directory where you originally started tau. When you resume a session and the model it last used is in `models.json`, tau switches back to that model unless you pass a different one with `-m`. When the resident server runs the session, `-m` has no effect in two cases, and you need to switch with `/model` once inside: when you resume with `--session <file path>`, and when the session is already open in the server (for example, another terminal is attached to it). In the second case you attach to it directly and keep its current model and permission mode.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Startup prints `No model configured.` and the usage text | There is no `models.json`, and no service URL and model name were given. Set them up as described in "Configuring a model" |
| `No model in ~/.tau/models.json has a usable API key, and no --base-url/--model was given.` | `models.json` exists, but no model in it can be used to start. Possible causes: no model's `apiKey` resolves to a value (check the environment variables it refers to); the file is not valid JSON, or every entry was skipped (see the `Warning:` lines above this message); the command line gave `--api-key` or `--provider` without both a service URL and a model name |
| `--provider anthropic requires an API key (...)` | This protocol needs a key. Note that `TAU_API_KEY` only applies to the protocol named by `TAU_PROVIDER` |
| `Warning: ...models.json: ...` | Some entries in `models.json` were skipped. The warning gives their location and the reason |
| `--tui requires a TTY stdin/stdout` | Standard input or output is redirected. Remove `--tui`, or use `-p` instead |

For more cases, see [Troubleshooting](troubleshooting.md).

## Related

- [Settings](settings.md): default model, UI and behavior options in `~/.tau/settings.json`
- [Permissions](permissions.md): permission modes, rules and approvals
- [Skills and instruction files](skills.md): tell the model your project's conventions with `AGENTS.md`
- [Driving tau from programs](automation.md): drive tau from other programs with JSON, RPC or ACP
- [Troubleshooting](troubleshooting.md)
