# tau

[![CI](https://github.com/yophon/tau/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/yophon/tau/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.19-417e38)](https://nodejs.org/)
[![License](https://img.shields.io/badge/license-MIT-4263a3)](LICENSE)

**English** · [简体中文](README.zh-CN.md)　|　[Quick start](#quick-start) · [Embed the kernel](#embedding-the-kernel) · [Kernel guide (中文)](docs/kernel.md) · [Changelog](CHANGELOG.md)

**tau is a terminal coding agent and an embeddable TypeScript kernel.** Bring your own model to inspect a repository, edit files and run tests. Use the same execution loop in a browser, an editor or an application with its own tools.

| Task | Starting point |
| --- | --- |
| Work on a repository | Inspect changes with `/diff`, restore a checkpoint with `/rewind` or try an idea in a [separate worktree](docs/worktrees.md) |
| Resume a conversation | Continue with `-c`, switch branches with `/tree` or join from [another terminal or a phone](#resident-server) |
| Add capabilities | Connect [MCP and language servers](docs/connectors.md), write an [extension](examples/extensions/guard.ts) or delegate to [subagents](docs/subagents.md) |
| Build a client | Use [JSON, RPC or ACP](docs/rpc.md) or the [tau session protocol](docs/protocol.md) |

## Quick start

Use **Node.js 22.19 or later**, npm and Git. Run the CLI directly from source. The help command works without a model key.

```bash
git clone https://github.com/yophon/tau.git
cd tau
npm ci --ignore-scripts
npm run tau -- --help
```

Choose a model that supports Chat Completions. This example uses OpenAI. For a compatible service, substitute its base URL and model ID. Set `TAU_API_KEY` in your environment or secret manager, then try a read-only task.

```bash
export TAU_BASE_URL=https://api.openai.com/v1
export TAU_MODEL=gpt-4.1-mini
npm run tau -- --permission-mode read-only -p "Read package.json and tell me how to run the tests"
```

<details>
<summary>Run in Windows PowerShell</summary>

```powershell
$env:TAU_BASE_URL = "https://api.openai.com/v1"
$env:TAU_MODEL = "gpt-4.1-mini"
npm run tau -- --permission-mode read-only -p "Read package.json and tell me how to run the tests"
```

</details>

Run `npm run tau` to open the interactive terminal. Type `/help` for commands or press `?` for shortcuts. The default `supervised` mode normally asks before file writes and shell commands. Headless runs deny actions that require confirmation. See [permission modes and rules](docs/permissions.md).

If a one-shot command prints the answer but stays open, retry with `--no-session --no-mcp --no-extensions` before `-p`. This skips session persistence, MCP servers and user or project extensions for that run only. Re-enable them one at a time to isolate the cause.

Below, `tau` stands for the CLI. From the checkout, use `npm run tau -- -c` for `tau -c`. For pipes and editor integrations that require clean stdout, invoke `node packages/cli/src/main.ts` directly.

### Models

<details>
<summary>Save a model, choose a protocol or configure fallback</summary>

Save frequently used models in `~/.tau/models.json`. The `$TAU_API_KEY` reference keeps the actual key outside the file.

```json
{
  "providers": {
    "work": {
      "baseUrl": "https://api.openai.com/v1",
      "api": "openai-completions",
      "apiKey": "$TAU_API_KEY",
      "models": [{ "id": "gpt-4.1-mini" }]
    }
  }
}
```

Check the configuration with `tau --list-models`, start with `tau -m work/gpt-4.1-mini` or switch with `/model` during a session. Restart a running server with `tau serve restart` to reload its configuration.

| Protocol | `--provider` | `api` in `models.json` |
| --- | --- | --- |
| OpenAI-compatible Chat Completions | `openai` | `openai-completions` |
| OpenAI Responses | `openai-responses` | `openai-responses` |
| Anthropic Messages | `anthropic` | `anthropic-messages` |
| Gemini | `google` | `google-generative-ai` |

Set `contextWindow` for automatic compaction and a context meter. Repeat `--fallback-model provider/id` to try another model when retries run out before the first answer. See [settings](docs/settings.md) and [credentials](docs/connectors.md).

</details>

## Embedding the kernel

`@yophon/tau-kernel` uses ECMAScript and an injectable `Platform` with zero runtime dependencies. Save this example as `ask.ts` at the repository root and run `node ask.ts` with the environment from the quick start. It streams an answer without giving the model file or shell tools.

```ts
import { Agent, defaultPlatform } from "@yophon/tau-kernel";
import { createOpenAICompatTransport } from "@yophon/tau-providers";

const { TAU_BASE_URL: baseUrl, TAU_API_KEY: apiKey, TAU_MODEL: model } = process.env;
if (!baseUrl || !model) throw new Error("Set TAU_BASE_URL and TAU_MODEL");

const platform = defaultPlatform();
const transport = createOpenAICompatTransport({ baseUrl, apiKey, model }, platform);
const agent = new Agent({ platform, model: { id: model }, transport });

for await (const event of agent.prompt("What does git diff --stat show?")) {
  if (event.type === "text_delta") process.stdout.write(event.delta);
  if (event.type === "assistant_message" && event.message.stopReason === "error") {
    throw new Error(event.message.errorMessage ?? "Model request failed");
  }
}
```

Use [`createAssembly()`](packages/assembly/src/index.ts) to reuse the CLI's compaction, retries, provider events and parent/child agent setup. The [assembly tests](packages/assembly/test/assembly.test.ts) show minimal and full configurations. The [browser example](examples/browser/src/app.ts) adds tools backed by browser storage.

> [!IMPORTANT]
> The kernel and default assembly leave approvals to the host. Configure [`tau-permissions`](packages/permissions/src/) and an approval flow before exposing file writes or shell commands.

The [kernel guide (中文)](docs/kernel.md) follows a two-file read through the loop, session branches and cancellation. The [architecture reference (中文)](docs/architecture.md) maps packages to source files.

## Resident server

Run `tau serve start` to share a session across terminals. The server keeps working after a terminal closes. Use `tau -c` to continue, `/resume` to choose a session, `tau serve status` to inspect the server and `tau serve stop` to shut it down. The TUI starts the server on demand by default. Use `--no-daemon` to run in the current process.

<details>
<summary>Connect from a phone</summary>

Remote access is off by default. On a trusted network, run `tau serve remote on` followed by `tau serve pair`. Scan the QR code or enter the address and one-time code in a browser. List devices with `tau serve devices` and remove access with `tau serve revoke <name>`.

Local network connections use plain HTTP by default. For encryption, bind to localhost with `tau serve remote on --listen ws://127.0.0.1:7700` and connect over an HTTPS tunnel. See the [session protocol](docs/protocol.md).

</details>

## Scripts and editors

| Command | Purpose |
| --- | --- |
| `tau --mode json -p "review the diff"` | Stream JSONL events |
| `tau --mode rpc` | Read JSONL commands from stdin |
| `tau --mode acp` | Connect an ACP editor such as Zed |
| `tau serve` | Manage sessions across clients using the tau protocol |

## Documentation

Most guides are in Simplified Chinese.

| Topic | References |
| --- | --- |
| Everyday use | [Settings](docs/settings.md) · [Permissions](docs/permissions.md) · [Status line](docs/statusline.md) · [Memory](docs/memory.md) · [Audit](docs/audit.md) |
| Integration | [Hooks](docs/hooks.md) · [Connectors](docs/connectors.md) · [Subagents](docs/subagents.md) · [Worktrees](docs/worktrees.md) |
| Development | [Kernel guide](docs/kernel.md) · [Architecture](docs/architecture.md) · [Contributing](docs/development.md) · [Device checks](docs/device-acceptance.md) |
| Project history | [Roadmap](docs/roadmap.md) · [Specs](docs/specs/) · [Decisions](docs/decisions.md) · [Retrospectives](docs/retrospectives/) · [Archive](archive/README.md) |

Use `npm run check` for formatting, types and package boundaries, and `npm test` for the full suite. Run `npm run smoke:quickjs` to exercise the kernel in a bare JS engine or `npm run demo:browser` for the browser example.

## License

[MIT](LICENSE). The architecture and extension API draw on [pi](https://github.com/earendil-works/pi) (MIT).
