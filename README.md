# tau

**English** | [简体中文](README.zh-CN.md)

Runtime-agnostic coding agent kernel. The kernel is pure ECMAScript plus one
injectable platform seam; every host capability (filesystem, shell, HTTP,
UI, …) is provided by plugins. BYOK only. The kernel speaks no wire protocol
itself: models plug in through the `ChatTransport` seam, and
`@yophon/tau-providers` ships the OpenAI-compatible, Anthropic Messages, OpenAI
Responses and Gemini transports, and what wraps them (provider events, prices).

Architecture and interface design are heavily inspired by
[pi](https://github.com/earendil-works/pi) (MIT), pushed one step further:
where pi's kernel is browser-safe, tau's kernel assumes nothing beyond the
language standard — every non-ECMAScript API is resolved through the `Platform`
interface, so hosts like WeChat mini-programs or React Native only need to
inject a small adapter instead of polyfilling globals.

## What works today

- **Agent loop** — streaming, tool calls, steering while it runs, follow-up
  queues, abort, retry with backoff (and the server's `Retry-After`; an extension,
  `@yophon/tau-ext-retry`). Provider failures become
  `stopReason: "error"/"aborted"` messages (pi semantics). Besides Chat Completions,
  tau speaks the Anthropic Messages, OpenAI Responses and Gemini APIs natively;
  `--fallback-model` switches models when a request keeps failing.
- **Coding tools** — read (images too), write, edit, bash (and `powershell` on
  Windows) with background commands, grep / find / ls in pure ES; Codex's
  `apply_patch` on request (`--tools +apply_patch`). Checkpoints before every
  prompt's file edits, restored with `/rewind`; optional loop detection. The CLI adds
  `todo_write`, long-term memory ([docs/memory.md](docs/memory.md)),
  `session_search`, `web_fetch` / `web_search`, `ask_user`, `/loop` and
  scheduled prompts, `monitor`, and `push_notification`.
- **Permissions** — six modes (read-only, supervised, ci, accept-edits,
  autonomous, bypass) and Claude Code's `permissions.allow/ask/deny` rules
  ([docs/permissions.md](docs/permissions.md)); user hooks in Claude Code's
  format ([docs/hooks.md](docs/hooks.md)).
- **Models and settings** — providers and models in `~/.tau/models.json` (pi's
  format), `/model` switches mid-session across protocols; settings in
  `~/.tau/settings.json` with pi's key names ([docs/settings.md](docs/settings.md)).
  `HTTP_PROXY` / `HTTPS_PROXY` reach every request.
- **Sessions** — pi v3 JSONL on disk: `--continue`, `-r` (pick one), `--session <id|name>`, `/tree`, `/fork`, automatic
  compaction with pi's algorithm, `/handoff`; `tau --worktree` and
  `enter_worktree` for a session in its own git worktree
  ([docs/worktrees.md](docs/worktrees.md)). A resident server keeps sessions
  running after a terminal closes, and several terminals share one session; a
  phone joins from its browser (see "Resident server" and "On a phone" below).
- **Subagents** — one, parallel, chain or background, from Markdown agent
  definitions; `send_message` continues one; worktree isolation
  ([docs/subagents.md](docs/subagents.md)).
- **Connectors** — MCP over stdio and HTTP (2026-07-28 with fallback to the
  2025 handshake, OAuth, prompts as commands, `@` resources, elicitation),
  language servers with diagnostics after edits and an `lsp` tool, credentials
  out of the model's reach ([docs/connectors.md](docs/connectors.md)).
- **Extensions** — pi-mirrored API (lifecycle events, tools, commands, flags,
  renderers, widgets, shortcuts); skills and prompt templates built in.
- **Hosts** — terminal (full-screen or inline TUI, REPL, one-shot `-p`, JSON,
  RPC, ACP), browser (OPFS) and a bare QuickJS engine, verified end-to-end in CI;
  `Platform` adapters for WeChat mini-programs and React Native (their demo apps
  and the Flutter phone demo are archived, see [archive/README.md](archive/README.md)).

Not yet run against the real services, only against mocks: `web_search` (no search key was at
hand), the OpenAI Responses and Gemini transports, Anthropic's own endpoint (the Anthropic
transport has only gone through a compatible gateway), and the React Native adapter on Android.
The OpenAI-compatible path is checked against DeepSeek at the end of every phase.

The kernel's only host dependency is the four-method `Platform` seam, so the
agent loop runs anywhere with a JS engine and an HTTP path to an
OpenAI-compatible endpoint. Whether that loop is also a *useful* coding agent
depends on the capabilities the host gives it — no shell means no `bash` tool,
unless a remote one is wired in over MCP (what the archived Flutter demo did). See
[docs/architecture.md](docs/architecture.md#示例宿主与可移植性) for the reach and
its boundaries.

## Packages

| Package | Role | May touch the runtime? |
|---------|------|------------------------|
| `@yophon/tau-kernel` | Agent loop, the model channel (`ChatTransport`; no protocol of its own), the session entry format and in-memory store, branching, the tool interface and pipeline (hooks: `tool_call`, `before_tool_execution`), compaction entries (`appendCompaction`; compacting is ext-compaction's), a failed turn's error for extensions and per-request routing (`turn_end`'s `failure`, `prepare_request`; retrying is ext-retry's), extension system, capability interfaces | **No** — enforced by `npm run check:purity` |
| `@yophon/tau-tools` | The coding tools (read, write, edit, apply_patch, grep, find, ls, bash, powershell, task_stop) over the capability interfaces: `createCodingTools()` or one factory per tool; `createToolResultImages()`, the extension that shrinks the images tool results carry | **No** — pure ES |
| `@yophon/tau-sessions` | Session repositories over the `FileSystem` capability: pi v3 JSONL session files (`JsonlSessionRepo`) and an in-memory repo — listing, creating, opening, forking; `/tree`'s navigation (P78: `createTreeNavigation`, the branch summary and the tree events, over the kernel's `Agent.moveLeaf`) | **No** — pure ES |
| `@yophon/tau-host-ext` | Extension points of a host with a user interface (P71): shortcuts, message/entry/tool renderers, markdown transformers, widgets, header and footer items, diagnostics, flags, input completion, slash commands (P78: the command table, `runCommand` and `runCommandText`), and the host events `user_bash`, `ui_prompt_*`, `project_trust`, `command_prompt` — `createUiHost().points` goes to `ExtensionRegistry.load`; the dialog contract (`UiCapability`, forms, P77b) with `hostUiContext` for `AgentOptions.hostContext` (`/ui`, `/commands`: the types alone) | **No** — pure ES |
| `@yophon/tau-host-node` | Filesystem, bash and PowerShell, background commands, image resizing for Node.js | Yes |
| `@yophon/tau-host-browser` | OPFS and in-memory filesystems, browser session repo | Yes |
| `@yophon/tau-host-weapp` | WeChat mini-program `Platform` adapter (`wx.request` chunked streaming) | Yes |
| `@yophon/tau-host-rn` | React Native (Expo) `Platform` adapter over `expo/fetch` | Yes |
| `@yophon/tau-protocol` | tau's client protocol (tau/1): types, a JSON-RPC peer, transports and a typed client | **No** — pure ES |
| `@yophon/tau-cli` | Terminal frontend: TUI, REPL, one-shot, JSON / RPC / ACP modes | Yes |
| `@yophon/tau-permissions` | Permission modes, the default tool policy, Claude Code style rules, bash / PowerShell command parsing, the approval step as an extension (`createToolPermissions`) | No — pure ES |
| `@yophon/tau-ext-subagents` | The `subagent` tool and `send_message` over Markdown agent definitions | No direct runtime API |
| `@yophon/tau-ext-mcp` | MCP for Node: the ext-mcp-http core plus stdio servers and OAuth sign-in | Yes — child processes |
| `@yophon/tau-ext-mcp-http` | Pure-ES MCP client and extension core (Streamable HTTP), zero dependencies | **No** — pure `Platform` |
| `@yophon/tau-providers` | The model protocols as `ChatTransport`s — OpenAI-compatible Chat Completions, Anthropic Messages (native thinking, prompt caching), OpenAI Responses (encrypted reasoning replayed statelessly), Gemini (thinking levels, thought signatures) — plus the shared wire toolkit, the failure classification (pi's tables, `Retry-After`, attached to the thrown error), the prompt shim, and what wraps an agent's transport: the provider events (`createProviderEvents`: `before_provider_headers`/`before_provider_request`/`after_provider_response`/`provider_stream_event`) and prices (`withPricing`) | **No** — pure `Platform` |
| `@yophon/tau-ext-web` | `web_fetch` (HTML to markdown) and BYOK `web_search` (Brave, Tavily, Exa, SearXNG) | **No** — pure `Platform` |
| `@yophon/tau-ext-memory` | Long-term memory (`memory_write` / `memory_edit` / `memory_read`, `/remember`, `/memory`) over a host-provided async store | **No** — pure `Platform` |
| `@yophon/tau-ext-compaction` | Context compaction and branch summaries, entirely outside the kernel: `createCompaction()` (an extension plus `compact`/`usage`/`summarizer`), pi's algorithm | **No** — pure ES |
| `@yophon/tau-ext-retry` | Automatic retries and model fallback, entirely outside the kernel: `createRetry({ retry, fallback })` — an extension (register it last) that waits (backoff or the server's `Retry-After`) and runs a failed turn again, then moves a run nothing has answered to the next model; defines `auto_retry_start`/`auto_retry_end` | **No** — pure ES |
| `@yophon/tau-assembly` | The standard combination for one extension registry, wired in the right order (P80): `createAssembly()` gives compaction first, provider events and `/tree`, then — after the host's extensions — the approval step, tool result images, the host's event stream and retries last; `createAgent()` wraps the transport (provider events around prices), gives each agent a preflight lock, and attaches subagents whose children skip the provider events and run their own compaction, narrowed permissions, images and retries. The CLI assembles with it; every piece can be turned off | **No** — pure ES |
| `@yophon/tau-ext-tool-search` | `tool_search`: BM25 over deferred tools, loading the matches | No — pure ES |
| `@yophon/tau-ext-loop-detection` | Stops a run that keeps repeating the same tool call (Gemini CLI's check) | No — pure ES |
| `@yophon/tau-ext-checkpoint` | Files kept before each prompt changes them; the TUI's `/rewind` restores them | No — pure ES over `FileSystem` |
| `@yophon/tau-ext-lsp` | Language servers (Claude Code's `.lsp.json`): diagnostics after edits and the `lsp` tool | Yes — child processes (Node entry) |
| `@yophon/tau-ext-codemode` | `codemode`: the model writes JavaScript that calls tools, in pi's QuickJS sandbox | Yes — worker threads (Node entry) |
| `@yophon/tau-ext-resources` | pi-compatible skills and prompt templates | No direct runtime API |

The resident gateway for chat apps (`tau gateway`, with its WeChat and Feishu channels) and the
Feishu bridge extension were archived in P62, with the mini-program, React Native and Flutter demo
apps: [archive/README.md](archive/README.md) says what they were and how to get them back.

## Design rules

1. **Kernel purity is mechanical, not aspirational.** `npm run check:purity`
   bundles the kernel with esbuild `platform: "neutral"` and scans for banned
   globals (`process`, `Buffer`, `fetch`, timers, `TextDecoder`, `crypto`,
   dynamic import). Only `platform.ts` — the seam itself — may reference
   WinterTC globals.
2. **Capabilities are optional.** `createCodingTools({ fs, shell })` (from `@yophon/tau-tools`) registers
   only the tools whose capabilities exist; the agent still runs without them.
3. **The kernel defines structural types, not lib types.** `PlatformFetch`,
   `PlatformResponse`, `TauAbortSignal` are minimal structural subsets; adapters
   bridge signals both ways (`docs/development.md`, hard rule 8).
4. **Zero build, zero kernel dependencies.** Everything runs from source on
   Node ≥ 22.19 (native type stripping); the kernel even ships its own UTF-8
   decoder for hosts without `TextDecoder`.
5. **Erasable TypeScript only** (`erasableSyntaxOnly`): no enums, namespaces,
   or parameter properties.

## Quick start

```bash
npm install --ignore-scripts
npm run check   # lint + types + kernel purity
npm test        # node --test: kernel unit tests + host tests + CLI e2e

# Describe your models once in ~/.tau/models.json (see "Models" below), then:
npm run tau                       # the TUI on a terminal (/help lists commands, ? the keys)
npm run tau -- --list-models      # what is configured and usable

# Or point it at any OpenAI-compatible endpoint ad hoc (BYOK)
export TAU_BASE_URL=https://api.deepseek.com/v1
export TAU_API_KEY=sk-...
export TAU_MODEL=deepseek-flash
npm run tau -- --repl             # line-based REPL instead
npm run tau -- -p "list the files here and summarize"

# Or speak a vendor API natively (base URL optional)
npm run tau -- --provider anthropic -k sk-ant-... -m claude-sonnet-5-5 -p "hi"
npm run tau -- --provider openai-responses -k sk-... -m gpt-5.5 -p "hi"
npm run tau -- --provider google -k ... -m gemini-3-pro-preview -p "hi"
```

The TUI runs full screen with its own scrollable, searchable transcript
(`--inline`, `TAU_TUI_MODE=inline` or `/settings` → Screen keep the history in
the terminal's scrollback). Keys follow pi and can be changed in
`~/.tau/keybindings.json`; `/btw` asks a side question while the agent works,
Ctrl+B moves a running command to the background, `/diff` shows uncommitted
changes. `TAU_KEYBOARD=legacy` turns extended key reporting off for unusual
terminals. The TUI is a client of tau's own protocol: it talks to the resident
server, or to a session hub in its own process, as any other client would (see
"Resident server" below and docs/protocol.md).

The CLI and TUI default to `--permission-mode supervised`: bash commands and
file writes ask for approval in a terminal and are denied in headless runs.
`autonomous` (or `TAU_PERMISSION_MODE=autonomous`) runs without asking,
`read-only` strips mutating tools, `ci` never asks (edits in the project run, the
rest is denied — for unattended runs), `bypass` turns the gate off. The modes
and rules live in `@yophon/tau-permissions`; the kernel has no permission
concept and allows every call unless an extension blocks it — register
`createToolPermissions({ policy: createDefaultPolicy(), ask })` from that package.

### Models

`~/.tau/models.json` uses a subset of pi's format. Keys are never stored by
tau: `apiKey` reads `$NAME` / `${NAME}` from the environment, runs `!command`
(a password manager, say), takes `${cred:name}` from `tau credentials`, or a
literal.

```json
{
  "providers": {
    "deepseek": {
      "baseUrl": "https://api.deepseek.com/v1",
      "api": "openai-completions",
      "apiKey": "$DEEPSEEK_API_KEY",
      "models": [{ "id": "deepseek-flash", "input": ["text", "image"], "contextWindow": 1000000 }]
    },
    "anthropic": {
      "api": "anthropic-messages",
      "apiKey": "$ANTHROPIC_API_KEY",
      "models": [{ "id": "claude-sonnet-5-5", "contextWindow": 200000, "maxTokens": 32000 }]
    },
    "openai": {
      "api": "openai-responses",
      "apiKey": "$OPENAI_API_KEY",
      "models": [{ "id": "gpt-5.5", "reasoning": true, "input": ["text", "image"] }]
    },
    "google": {
      "api": "google-generative-ai",
      "apiKey": "$GEMINI_API_KEY",
      "models": [{ "id": "gemini-3-pro-preview", "reasoning": true, "input": ["text", "image"] }]
    },
    "local": {
      "baseUrl": "http://localhost:11434/v1",
      "apiKey": "none",
      "models": [{ "id": "small-model", "toolCalling": "prompt" }]
    }
  }
}
```

`contextWindow` turns on auto-compaction and the context meter, `cost` (USD per
million tokens) prices the session, `input` says whether the model takes
images, `reasoning` turns on reasoning controls (Responses, Gemini), and
`toolCalling: "prompt"` describes the tools in the prompt for a model without
native tool calling (`TAU_TOOL_SHIM=1` for an ad-hoc endpoint). `--fallback-model
provider/id` (repeatable, or `fallbackModels` in settings) switches models when a
request fails before answering and retries are spent. Ctrl+S in `/model` saves the default; `-m provider/id` picks one at
startup; `-b` / `-k` / `--provider` run an ad-hoc endpoint. For `web_search`,
set `webSearch` in settings or export `BRAVE_API_KEY`, `TAVILY_API_KEY` or
`EXA_API_KEY`.

### Portability demos

```bash
npm run smoke:quickjs             # full agent loop on a bare QuickJS engine (no WinterTC globals)
npm run smoke:quickjs:mcp         # bare-engine kernel calling a real MCP server over a bridged fetch
npm run smoke:browser             # bundle the browser host demo
npm run smoke:weapp               # bundle the kernel with the mini-program adapter (no Node leakage)
npm run demo:browser              # serve the browser demo locally (CORS proxy included)
```

- `examples/browser/` — static page, OPFS filesystem, BYOK in the browser

## Scripts and editors

```bash
tau --mode json -p "review the diff" | jq -c 'select(.type=="tool_execution_end")'   # a JSONL event stream
tau --mode rpc                      # JSONL commands on stdin (pi's RPC protocol), events on stdout
tau --mode acp                      # Agent Client Protocol: use tau inside an editor such as Zed
tau serve                           # tau's own protocol: several clients on the same session (docs/protocol.md)
```

In Zed: `{ "agent_servers": { "tau": { "command": "tau", "args": ["--mode", "acp"] } } }`.
The editor is a client of the same session hub as the TUI: with the resident
server running (it is started when needed), the editor's history lists the
sessions open in your terminals, and one session shows the same conversation,
approvals and settings everywhere — an approval answered in the terminal
disappears from the editor. Tools read and write the disk; edits reach the editor
as diffs. Model, permission mode and reasoning effort are the session's config
options. See [docs/rpc.md](docs/rpc.md).

## Resident server

```bash
tau serve start      # a tau in the background, on a local socket (a named pipe on Windows)
tau                  # any terminal, any directory: the TUI connects to it
tau -c               # in another terminal: the same session, live in both
tau serve status     # running, version, sessions, clients (one JSON object)
tau serve stop       # running turns may finish first (settings daemon.shutdownGraceSeconds, 60 s)
```

The TUI is a client of tau's protocol ([docs/protocol.md](docs/protocol.md)). When a
resident server runs, it connects to it; when none runs, it starts one first
(settings `daemon.autoStart`, on by default; it says so once, and how to stop it),
as Codex's TUI does with its daemon. Two terminals on one session see each
other's prompts, replies and tool output; an approval answered in one closes in
the other. Leaving with `/quit` or closing the terminal does not stop the session:
a running turn finishes, and `tau -c` or `/resume` (which lists what the server
holds, in every directory, with how many terminals are on each) picks it up again.

The server's configuration is fixed when it starts: its models, keys and
environment variables (tools and `!` commands run with them), so after changing
`~/.tau/models.json` run `tau serve restart`. Each terminal's `-m` and
`--permission-mode` go with the session it opens. Options that configure what
the server fixed — `--extension`, `--no-mcp`, `--tools`, `--system-prompt`,
`--base-url`, permission rules, `--worktree` and the like — run the session in
the TUI's own process instead, as does `--no-daemon`; the TUI says why in one
line. `-p`, the REPL and `--mode json|rpc|acp` always run in their own process.

## On a phone

```bash
tau serve remote on            # the resident server also serves the web client (port 7700)
tau serve pair                 # a one-time code, the addresses and a QR code to scan
tau serve devices              # paired devices; tau serve revoke <name> forgets one
```

Scan the QR code (or open the address and type the code) and the phone is paired; after that the
page opens straight away. It lists the sessions the resident server holds — the one running in
your terminal among them — and recent ones from every directory. Inside a session you see the
conversation as it streams, answer approvals and extension dialogs, send, steer or stop, attach a
photo, switch model or permission mode, and start new sessions. When the network drops or the
phone sleeps it reconnects and catches up by itself. Add it to the home screen to use it like an
app.

Every connection needs a paired device's token (`tau serve pair`); remote access is off until you
turn it on. On your home network the connection is plain HTTP — not encrypted. Beyond it, or to
encrypt it, use a tunnel such as Tailscale: `tailscale serve --bg 7700` gives the phone an HTTPS
address on your tailnet (bind tau to `127.0.0.1` with `tau serve remote on --listen
ws://127.0.0.1:7700` so only the tunnel reaches it).

## Embedding the kernel

```ts
import { Agent } from "@yophon/tau-kernel";
import { createCodingTools } from "@yophon/tau-tools";

const agent = new Agent({
	config: { baseUrl, apiKey, model },
	// platform defaults to WinterTC globals (Node/browser/edge);
	// on exotic hosts inject an adapter instead:
	//   @yophon/tau-host-weapp → createWeappPlatform(wx)
	//   @yophon/tau-host-rn    → createRnPlatform({ fetch: expoFetch })
	tools: createCodingTools({ fs: myFileSystem, shell: myShell }),
});

for await (const event of agent.prompt("fix the failing test")) {
	if (event.type === "text_delta") render(event.delta);
}
```

## Extensions

The extension API **deliberately mirrors pi's** — same event names, event
shapes, and result conventions — restricted to what is meaningful in a
runtime-agnostic kernel, so porting a pi extension is mechanical. An extension
is a plain setup function, a static value the host passes in: hosts that forbid
dynamic code import extensions statically; Node hosts may use
`loadExtensionsFromDir()`.

```ts
import type { CommandHostApi } from "@yophon/tau-host-ext/commands";
import type { Extension } from "@yophon/tau-kernel";

const guard: Extension = (api) => {
	api.registerTool(myTool);
	// Commands are the host's (@yophon/tau-host-ext, P78): a host without them registers none.
	(api as typeof api & Partial<CommandHostApi>).registerCommand?.("guard", { description: "…", handler: () => "…" });
	api.on("tool_call", async (event, ctx) => {
		if (!isDangerous(event.input)) return;                     // no opinion
		if (!ctx.ui) return { block: true, reason: "no UI" };       // headless degradation
		return (await ctx.ui.confirm("Allow?")) ? undefined : { block: true, reason: "rejected" };
	});
};
export default guard;
```

The events and their order are in [docs/architecture.md](docs/architecture.md). The CLI
loads global extensions from `~/.tau/extensions/` (always trusted) and project
extensions from `.tau/extensions/` behind a **trust gate** (asked once, remembered
in `~/.tau/trust.json`, asked again when the content changes); headless runs skip
untrusted project extensions. See [examples/extensions/guard.ts](examples/extensions/guard.ts).

## Documentation

Living docs under [docs/](docs/) — start here when picking up development:

- [docs/development.md](docs/development.md) — process source of truth: commands, hard rules, spec-first phase workflow, Definition of Done
- [docs/architecture.md](docs/architecture.md) — current architecture by package and module, code maps, glossary
- [docs/roadmap.md](docs/roadmap.md) — completed phases, current work, backlog, tech-debt register
- [docs/specs/](docs/specs/) — per-phase specifications (written and confirmed before coding each phase)
- [docs/decisions.md](docs/decisions.md) — design decision records (D1–D73)
- [docs/settings.md](docs/settings.md) — every settings.json key, its default, and whether a project may set it
- [docs/rpc.md](docs/rpc.md) — the JSON, RPC and ACP modes
- [docs/protocol.md](docs/protocol.md) — `tau serve`, the resident server, remote devices and tau's client protocol (several clients on one session)
- [docs/memory.md](docs/memory.md) — long-term memory and session search
- [docs/connectors.md](docs/connectors.md) — MCP connectors, language servers, credentials, OAuth, keeping secrets from the model
- [docs/audit.md](docs/audit.md) — the audit ledger: what tau did, who approved it, what it cost (`tau audit`)
- [docs/hooks.md](docs/hooks.md) — user hooks: shell commands at fixed points of a run (Claude Code's format)
- [docs/permissions.md](docs/permissions.md) — permission rules, "always allow", working directories (Claude Code's format)
- [docs/statusline.md](docs/statusline.md) — a custom status line (Claude Code's `statusLine`)
- [docs/worktrees.md](docs/worktrees.md) — `tau --worktree` and `enter_worktree` / `exit_worktree`: a session in its own git worktree
- [docs/subagents.md](docs/subagents.md) — subagents: modes, agent definitions, `send_message`, worktree isolation
- [docs/device-acceptance.md](docs/device-acceptance.md) — what only a real terminal, phone or editor can check, grouped by feature
- [docs/retrospectives/](docs/retrospectives/) — project retrospectives (2026-10-23: state, problems, candidate next phases)

## License

MIT
