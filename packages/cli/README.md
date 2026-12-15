# @yophon/tau-cli

tau's coding agent for the terminal. The command is `tau`: you run it in a project directory with your own model service and key, and the model works on the project by reading and editing files and running commands.

English · [简体中文](README.zh-CN.md)

## When to use it

Use it when you want a coding agent and do not want to write a host program. It has a terminal interface, a one-shot mode for scripts, JSON and RPC modes for programs, an Agent Client Protocol mode for editors, and a resident server that lets a terminal, an editor and a phone share one session. Before it writes a file or runs a command it asks you, unless you choose another permission mode.

The CLI is also the largest example of a tau host: it assembles the kernel, the four model protocols, the coding tools, session files, approvals and the extension packages (MCP, skills, subagents, memory, web tools, language servers, checkpoints and more). To put an agent inside your own program instead, start from [`@yophon/tau-kernel`](../kernel/README.md).

tau ships no model and no key. Point it at a service with environment variables or command-line options, or describe several models in `~/.tau/models.json`.

## Runs on

Node.js 22.19 or later. The repository's tests run on Ubuntu and Windows. It needs git for `--worktree` and `/diff`; on Windows, install Git for Windows, because the `bash` tool uses its Git Bash and falls back to `cmd.exe` without it.

Runtime dependencies: 22 of the other tau packages, and `ink`, `react`, `ws`, `undici`, `highlight.js`, `string-width` and `qrcode-generator`.

## Install

npm has `@yophon/tau-cli@0.2.0`, which was built from older code than this repository holds; this page describes the repository. Until a newer version is published, run it from a clone of the repository. Nothing has to be built: Node runs the TypeScript sources.

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts
npm run tau -- --version
```

`npm run tau` always works in the repository's own directory. To work in another project, run the entry file from that project's directory. Give the command a name, with the path of your clone:

```bash
alias tau='node --disable-warning=ExperimentalWarning ~/code/tau/packages/cli/src/main.ts'
```

Once a current version is on npm:

```bash
npm install @yophon/tau-cli --global
```

## Usage

Name an OpenAI-compatible endpoint, then start `tau` in your project. The other protocols (Anthropic Messages, OpenAI Responses, Gemini) are chosen with `--provider`.

```bash
export TAU_BASE_URL=https://api.example.com/v1
export TAU_API_KEY=sk-...
export TAU_MODEL=your-model

tau                                # the terminal interface
tau -p "Summarize README.md"       # one prompt: print the answer and exit
tau -c                             # continue this directory's most recent session
tau --mode json -p "Review this repository" > events.jsonl
```

`tau --help` lists every option.

## Exports

The package is a command, not a library. Its main forms:

| Command | What it does |
| --- | --- |
| `tau` | Starts the terminal interface in the current directory. `--repl` starts a line-based prompt instead |
| `tau -p "<prompt>"` | Runs one prompt, prints the answer and exits. `@file` arguments attach files and images |
| `tau -c`, `tau -r`, `tau --session <session>` | Continues the most recent session of this directory, picks one from a list, or opens one by file, id or name |
| `tau --mode json`, `--mode rpc`, `--mode acp` | For programs: a JSONL event stream for one prompt, a long-running session driven by JSONL commands, or the Agent Client Protocol for editors |
| `tau serve start`, `stop`, `restart`, `status` | Manages the resident server that holds sessions for the terminal interface and editors |
| `tau serve remote on`, `tau serve pair` | Opens the server to phones and other devices through the web client, and pairs a device |
| `--permission-mode <mode>` | `read-only`, `supervised` (the default), `ci`, `accept-edits`, `autonomous` or `bypass` |
| `-m <model>`, `--provider <name>`, `-b <url>`, `-k <key>` | The model, the protocol, the endpoint and the key for this run |
| `import type { CliExtension } from "@yophon/tau-cli"` | Types only: `CliExtension`, `CliExtensionAPI` and `CliInlineExtension`, for extensions that use the CLI's interface |

## Documentation

- [Install and first run](../../docs/en/cli/install.md): configuring models, the first conversation, the keys of the interface
- [Permissions](../../docs/en/cli/permissions.md) and [settings](../../docs/en/cli/settings.md)
- [Connecting external services](../../docs/en/cli/connectors.md): MCP servers and credentials
- [Driving tau from a program](../../docs/en/cli/automation.md) and [the resident server](../../docs/en/cli/daemon.md)
- [Troubleshooting](../../docs/en/cli/troubleshooting.md)
