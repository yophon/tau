# tau CLI

The tau CLI is the terminal coding agent that ships with tau. The command is `tau`. You run it in a project directory with your own model service and API key. The model completes tasks through tools that read and write files, run commands and so on, and by default tau asks for your approval before it writes a file or runs a command. It has a terminal UI (TUI). You can also run it once and exit, drive it from a script or an editor, or run it as a resident server so that a terminal, an editor and a phone can attach to the same session.

```bash
git clone https://github.com/yophon/tau.git
cd tau
npm ci --ignore-scripts
npm run tau -- --help
```

If this is your first time, start with [Installation and first run](install.md).

## What do you want to do

### Getting started

| I want to… | See |
|---|---|
| Get tau running, configure a model and have a first conversation | [Installation and first run](install.md) |
| Set long-term configuration such as the default model, proxy and display options | [Settings](settings.md) |
| Fix startup failures, model connection problems, denied tools and similar issues | [Troubleshooting](troubleshooting.md) |

### Controlling what the model can do

| I want to… | See |
|---|---|
| Decide which actions run directly, which ask me first and which are forbidden | [Permissions](permissions.md) |
| Run my own checks or formatters before and after tool calls | [Hooks](hooks.md) |
| Review afterwards what tau ran and who made each approval decision | [Audit log](audit.md) |

### Teaching the model about my project

| I want to… | See |
|---|---|
| Write project conventions in `AGENTS.md`, or write skills and prompt templates | [Skills and instruction files](skills.md) |
| Have tau remember facts and preferences across sessions | [Memory](memory.md) |
| Let the model see type errors and warnings right after it edits code | [Language servers (LSP)](lsp.md) |

### Connecting external services

| I want to… | See |
|---|---|
| Let the model use external services such as GitHub or Linear (through MCP servers), and keep the keys for those services in a credential store instead of in plain text in a config file | [Connecting external services: MCP servers and credentials](connectors.md) |

### Doing several things at once

| I want to… | See |
|---|---|
| Hand part of the work to a subagent with its own context | [Subagents](subagents.md) |
| Let several sessions change code in the same repository without getting in each other's way | [Working in a worktree](worktrees.md) |

### Customization and integration

| I want to… | See |
|---|---|
| Show my own status line at the bottom of the screen | [Custom status line](statusline.md) |
| Drive tau from a script, CI or an editor | [Driving tau from programs: JSON, RPC, ACP](automation.md) |
| Keep a task running after I close the terminal, or attach to the same session from a phone or another terminal | [The resident server and the `tau/1` protocol](daemon.md) |

## Related

- [Quick start](../guide/quickstart.md): embed the tau kernel directly in your own program, without the CLI
- [Approvals](../embed/approvals.md): implement approvals in your own host
- [Your first extension](../extensions/first-extension.md): write extensions for the CLI or your own host
- [Built-in extension packages](../extensions/built-in.md)
