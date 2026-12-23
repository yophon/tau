# Changelog

All notable changes to the tau packages (`@yophon/tau-*`, lockstep-versioned).

## [Unreleased]

### Changed (P128: a tool says once what it does)
- **Breaking:** `Tool.effects` replaces `Tool.risk` and `Tool.executionMode`. `effects: { changes, paths, command, risk, exclusive }` says what a call changes (`"nothing"`, `"agent"`, `"files"`, `"anything"`), which files, which shell command it runs, and whether it must run alone. `risk: "low"` becomes `effects: { changes: "nothing" }` or `effects: { risk: "low" }`; `executionMode: "sequential"` becomes `effects: { exclusive: true }`.
- **Breaking:** `ToolPolicyCall.effects` replaces `declaredRisk`; the new `declaredRisk(effects)` gives the level. `ApprovalRequest`, `ToolInfo` and the `tool_call` and `tool_result` events carry `effects`. The loop contract has `isExclusive(name)` instead of `executionMode(name)`. `changedFiles(effects, args)` in `@yophon/tau-tools` replaces `trackedPaths()` of `@yophon/tau-ext-checkpoint`.
- The default policy goes by the declaration, never by the tool's name. An extension tool called `read` that declares nothing is asked about; it used to run. An extension's own editing tool gets the protected-path check, runs unasked inside the working directory in `accept-edits` and `ci`, and is covered by checkpoints and language server diagnostics.
- `context_inspect`, `context_recall`, `context_prune`, `context_compact` and `read_tool_result` no longer ask for approval: they touch only what the model sees.
- The audit log has a `risk` for every tool that declares its effects.

### Fixed (P127: found by simulating faults)
- A session file whose last write failed half way (a full disk) could not be opened again after the next message.
- A refusal (4xx, 5xx) whose body never ends no longer hangs the run; the stall timeout covers it.
- A request that got no response headers in time is closed; it stayed open next to its retry.
- A connection cut in the middle of an event is reported as a stream without its ending, which is retried, instead of a parse error, which is not.
- Anthropic: an empty 200 response is an error, not an empty reply. Replies name the model that was asked for, not the configured one.
- OpenAI Chat Completions: a connection that breaks or stalls after `finish_reason` no longer discards the reply.
- `agent.resume()` with only queued messages to answer sends them in its first request.
- `httpFailure(response, text?)` takes the body when the caller has read it.

### Changed (P126: the command line)
Sessions in the resident server behave as in their own process:
- `tau serve remote on|off` and `restart` without options keep the options the server was started with. A server started with `--api-key` asks for `restart -k`: keys are not written to files.
- Only `-m` picks the model of a session that is opened; the terminal's `TAU_MODEL` no longer replaces the one it was left on. `-m` and `--permission-mode` also apply to `--session <file>`, forks and imports, and a session that was already open says which of them it did not take.
- The audit records the client that opened the session (`tui`, `acp`, else the new `serve`). Editors no longer get the scheduled-task, worktree and notification tools through the server.
- What loading reports (`mcp:`, `lsp:`, `hooks:`, `permissions:` …) reaches the TUI and editors as notices.
- Closing a session in an editor stops only its own prompts. The status line's `provider` is the session's.
- Protocol: `turn/interrupt` takes `turnId`; `thread/import` and `thread/fork` take `model` and `permissionMode`; `TauClient.resumeThread()` and `readThread()` take `cwd`. `seq` starts from the time, so an `afterSeq` from before a reload gets the conversation instead of a gap.

What is written wrong says so:
- Each settings value that is not used is named when a session opens and at `/reload`, as is a file that is not JSON or a key a project cannot set. So are `async` on HTTP hooks, `statusMessage`, wrong `mode`, `isolation` and `background` values in agent files, and a template or command hidden by one of tau's own.
- `-c` with nothing to continue says so. `--no-session` with `-c` or `--session`, `-p` with `--mode rpc|acp`, and unknown `tau audit` arguments are errors; `--since=7d` works.
- `--help` prints help on every subcommand; `tau serve pair --help` used to pair a device.

Also:
- A `PermissionRequest` hook that returns a top-level `decision: "block"` denies the call; it counted as no answer.
- A subagent's `model: provider/id` runs on that provider. Subagents of a resumed session are found by name.
- A project's `loopDetection` works. `.tau/agents` and `.pi/agents` are asked about as part of project trust and `.pi/settings.json` is not, so some projects are asked about again.
- Skill and agent files take `>` and `|` values; `argument-hint` is shown; `--skill dir/SKILL.md` needs no `name`.
- `tau mcp list --check` uses saved OAuth logins. RPC commands may have number ids.
- `!` commands run where the session works now, and `apply_patch` edits reach the language servers.
- Leaving a worktree without changes no longer asks. `defaultMode` read-only leaves out `monitor` and the worktree tools. `PermissionRequest` hooks added before a `/reload` work without an approval UI.

- The TUI redraws less while the model writes: about half the frames in inline mode, and a long code block costs about a third of what it did. Keys show sooner, most of all in full screen.

### Fixed (P126)
- The audit keeps a subagent's calls apart from its parent's: the same call id mixed them up, and the parent's end recorded a background subagent's waiting call as denied.

### Changed (P125: protocols, extension and host packages)
- OpenAI Chat Completions and Responses: a failed tool result starts with `Error: ` (unless its text already begins with "error"); these protocols have no failure flag, so the model could not tell.
- A first failure whose `Retry-After` is over `maxAgentDelayMs` fires `auto_retry_end` with `attempt` 0 and the reason; it ended without one.
- `ctx.ui.confirm(title, message?, dialog?)` takes `UiDialogOptions` like `select`. Approvals asked through it pass the call's signal, and a `PermissionRequest` hook process is stopped when the call is cancelled.
- A stdio MCP server that ends by itself is reported with the start failure, or its exit code and the last lines of stderr, instead of `MCP connection closed`. `McpTransport` has an optional `closeReason()`.
- `createHttpMcpExtension` takes `protocolNegotiation` (default `"legacy"`).
- A stopped or timed-out command no longer waits for a process the kill missed that still holds its output: one second at most.
- `assembly.load()`: an extension skipped as optional no longer adds one `ignored after constraint` warning per tail extension.
- `ext-subagents` and `BrowserMemoryFileSystem` use no host globals. The kernel exports `encodeUtf8` (`@yophon/tau-ext-lsp` no longer does). `ResourcesExtensionOptions.skillCommands` also takes a boolean.

### Fixed (P124: kernel error paths)
Runs:
- A cancel signal from the host that throws while the kernel stops listening to it no longer makes `prompt()` throw or skips `agent_settled`; the error goes to the error sink as `abort`. One that throws while the kernel starts listening fails that call and no longer leaves the agent busy for good.
- What a listener on a cancel signal throws reaches the error sink (`abort`).
- Messages an extension sends before the loop runs always reach the first request; with an async `message_end` handler they could land between a tool call and its result. `triggerTurn` sent then no longer starts a second run.
- `clearQueue(take)` keeps both queues when `take` throws. An extension's user message that arrives too late, a host's `submitPrompt` or `resumeTurn` that throws after a run, and a `turn_end` `continue` dropped after three cut-off replies are reported. `steer()` and `followUp()` reject with `not_running` once the run has left its loop.
- When leaving an iteration early makes the run fail, `agent_settled` carries that error.

Tools:
- A tool result that is not JSON (a cycle, a bigint) becomes an error result of that call instead of failing the run.
- `ctx.executeTool()` returns an error outcome, and no longer rejects or passes on a broken shape, when the inner tool returns no `content` or its arguments are not JSON. An `onUpdate` that throws no longer breaks the inner tool when there is no registry. Records of nested calls no longer leak into a later run.
- A tool's `ctx.signal` is the signal of its call, so `toolScheduling.timeoutMs` aborts it too. The usage a timed-out tool reports counts.

Sessions:
- `restoreSession()` returns the latest session name given on any branch, as the agent does.
- `ctx.sessionManager` shows the branch as of the last write while the next one is being written; `getBranch()` was empty then. A first load that failed and later succeeded no longer fails the next prompt. Every background write that fails is reported (`session_write`).
- An interrupted tool batch gets its missing results also after a compaction. Usage totals keep `reasoning`. A cleared session name stays cleared.

Extensions:
- Resources kept back because a task outlived `unload()`'s deadline are released when the registry closes, and `close()` waits for an unload in progress. Tasks of a tool that was replaced while running still belong to its extension. Events a failed optional child emitted during setup are not delivered. A failed `handover()` keeps the host actions attached meanwhile, and `stale_extension` says when a handover is under way or failed.
- `unload()`: an event being dispatched skips the handlers of the extension that went; a cancel callback whose promise rejects is reported (`extension_unload`); its tool, when it starts after the unload, gets `stale_extension` from `ctx.tasks.register()`.

Tracing:
- `input` and `before_agent_start` handlers belong to the prompt's span. Calls that never ran have a span, nested ones too. A subagent's calls no longer appear under the parent's agent.

### Changed (P124)
- The host event `tool_result` always has `result.isError`.
- `RegistryTracer` has `promptStart()`, and `settled()` takes the error. `SessionCoordinatorOptions` takes `onWriteError`.
- The lightweight loop is smaller: 23,227 bytes, 36,056 with tools (23,770 and 37,161 before).

### Added (P123: structured output)
- New package `@yophon/tau-ext-output`: `createStructuredOutput().request(agent, input, { schema })` returns a value that matches a JSON Schema. The model hands it in through a `final_output` tool that exists only during the request; a wrong answer or one given as text is corrected at most `retries` times (default 2), then `StructuredOutputError` says what was wrong. `check` adds rules the schema cannot say.
- `outputTool()` does the same for `runLoop()`; `compileSchema()` is the JSON Schema checker by itself.
- `tau -p "…" --output-schema <file>` prints only the JSON value.

### Changed (P122: interface cleanup)
How a prompt ends:
- An iteration of `prompt()`/`resume()` that does not throw ends with exactly one `agent_settled`, also when an `input` handler took the input over.
- Leaving the iteration early (`break`) is `abort()`: the half reply stays as `aborted`, and extensions get `turn_end`, `agent_end` and `agent_settled`. The same for `runLoop()`.
- When a transport throws before it returns a stream, or `max_turns` is reached, extensions get `agent_end` and `agent_settled` with the new `error` field before `prompt()` throws.
- The kernel leaves failed and aborted replies out of requests, for every transport; the filters in `@yophon/tau-providers` are gone. A failed turn may run again when its request differs from the last one.
- A `turn_end` handler's `continue` that the host's `finishTurn` overrides is reported to the error sink.
- An `input` handler that throws for queued input (`steer()`, `followUp()`, an extension's `sendUserMessage()`) loses that input alone; it is reported and the run goes on.

Queues and resuming:
- `steer()` and `followUp()` reject with the new code `not_running` while nothing runs.
- `clearSteeringQueue()` and `clearFollowUpQueue()` return what they removed.
- `resume()` rejects with `invalid_state` (`Nothing to resume …`) on an empty or answered conversation.
- `UserMessage.origin` (`prompt`, `steer`, `followUp`, `extension`), written by the kernel and kept in the log.

Sessions:
- `JsonlSessionRepo` writes the file at a session's first entry, so a name given before the first message survives.
- The session name comes from the newest `session_info` entry, not from the store's metadata. System messages at the start of `initialMessages` are ignored.
- `@yophon/tau-kernel/loop`: `toolResultMessage(call, content, { isError? })`; `inspectHistory()` also returns `ended`.

Mistakes are reported where they are made:
- `InMemorySessionStore` checks its arguments; `hostContext` name clashes throw in the `Agent` constructor; `registry.close()` and `unload()` check their deadline before anything closes; an async `handover` callback is named as the mistake; `runLoop({ tools })` takes only what `fixedTools()` returned; `load()` recognizes an object whose `.extension` was meant; a second top-level extension of the same name fails to load.
- `createCodingTools` refuses `background` or `powershell` without `shell`. `createAssembly()`: `createAgent({ extensions })` refuses a registry without the assembly's standard extensions, a second agent on one registry is told to use `handover()`, and load failures are `TauError("invalid_extension")`.
- `runLoop()` with a broken `history` throws `invalid_options`; a reply that uses one call id twice throws `invalid_response` (both were `invalid_state`). `ShellErrorCode` no longer has `shell_unavailable`, which nothing threw.

Extensions and tools:
- `api.plugin(child, { optional: true })` resolves to `undefined` when the child fails to load.
- Messages an extension sends while the agent is idle pass `message_start` and `message_end`.
- The host events `tool_start` and `tool_result` carry `input`, the arguments the call runs with after extensions changed them. `tool_start` now comes after those changes and the argument check, still before approval.
- The reason a `tool_call` handler gives is the result text as it is, without the prefix `Tool call blocked: `; `reason` is optional for `before_tool_execution` too.
- `ctx.writer` and `ctx.tasks` are always there in event handlers (`ExtensionHandlerContext`). `risk` is part of the kernel's `Tool` type.
- Two extensions with a command of the same name: the first keeps the name, later ones are `name:1`, `name:2`, with one warning.
- `tool_search` and `codemode` are active once registered (the CLI still has them off by default). `ext-resources`: `noSkills` and `noPrompts` also take booleans. `compact(agent, { onEvent })` also reports `compaction` and `compaction_failed`.
- `scriptedTransport`: what a reply function throws leaves `prompt()` as it is, so a failed assertion fails the test; `{ error }` takes an `Error`; `{ text, stopReason: "length" }`.

Assembly, permissions and providers:
- `createAssembly({ permissions })` takes an object or `false`, not a function; `policy` in it is a `ToolPolicy` or a function read at each decision. A policy with only `assess` works, also for subagents.
- `resolvePolicyAction("ci", "medium" | "high")` returns `"deny"`, which is what happens.
- Retrying and switching to a fallback model use one table of failures: 500, 502, 503, 504, 520, 524 and 529 switch as `overloaded` (502 and 504 were `network`); `ECONNRESET` and `ECONNREFUSED` are retried.
- CLI: the system prompt lists the tools that have a `promptSnippet` under `Tool summaries:`; `bash` has one.

### Changed (documentation)
- Both READMEs and the site's home page are rewritten. One picture of what tau offers (`docs/images/tau.svg`) and one of its architecture (`docs/images/architecture.svg`) replace the kernel and tool-order diagrams, the section on tool order and the feature cards; a table says what happens when the approval, retry, compaction or session package is not installed. Bundle sizes in the documentation are measured again.

### Fixed (P121: keys, trust and settings writes)
- CLI: a key from the environment only goes to the URL configured in the same place. `--base-url` takes `--api-key` (or `TAU_API_KEY` when `TAU_BASE_URL` is unset or the same URL), `TAU_BASE_URL` takes `TAU_API_KEY`, `OPENAI_BASE_URL`/`ANTHROPIC_BASE_URL` their vendor's key; before, `OPENAI_API_KEY` was sent to `TAU_BASE_URL` or `--base-url` when no other key was set. A key held back is named at startup (`Not sending … to the … endpoint`).
- The project trust digest follows symbolic links (files and directories, cycles counted once, dangling links by path), as the extension loader does: a linked file that changes asks again. Trust records of projects with links ask once more.
- Permission rules: an `allow` rule for a path tool needs every target covered (`apply_patch` with an allowed and a not-allowed file is no longer allowed by the rule); deny and ask still fire on any.
- The startup trust question records only "trust" (Claude Code); a "no", or a client that cannot answer, holds until the process ends and the next start asks again. `/trust` and a `project_trust` answer with `remember` still record either.
- `settings.json` that is not a JSON object is no longer rewritten with only the new keys: `/settings`, `/model`'s save as default, `/statusline off` and `tau serve remote` report the file and the reason and leave it as it is. An unreadable `trust.json` is not rewritten either; decisions hold in memory with one warning.

### Fixed (P121: sessions of the resident server)
- A permission mode belongs to its session. `/mode` in one session of `tau serve` no longer becomes the starting mode of sessions opened after it, and a project's `permissions.defaultMode` no longer reaches other directories. The TUI passes its current mode when `/new` or `/resume` opens a session.
- A worktree belongs to its session. With two sessions in worktrees, `exit_worktree` with `remove` in one removed the other's worktree with its uncommitted files; the server's own working directory followed whichever session moved last. `tau serve` and `--mode acp` no longer change the process's working directory.
- In a worktree, a relative path to tau's credential files (`~/.tau/models.json` and the like) was resolved from the session's first directory, so `read` could return the key; the guard now resolves from the directory the session is in. This also affected the TUI.
- A stdio MCP server without `cwd` starts in the session's directory, not the server's.
- TUI: `/model`'s save as default switches the model even when the settings file cannot be written (the error shows); `/trust` whose decision could not be written to `trust.json` says so instead of "Trusted".

### Added (P121: delivering background results)
- `ctx.writer.trySendMessage(message, options?)`: as `sendMessage`, but never throws `stale_extension`; returns a `Delivery` (`queued` with a `recorded` promise that resolves once the message is in the session log and rejects when it never will, or `switching`/`stale`). A failed write of such a message goes to `recorded` and the error sink, not to the host's next `prompt()`/`flush()`. `ctx.writer` is the same object for every ctx of one agent.
- `sessionManager.ready()`: the session's id once it is loaded, never empty (also for an agent without `session`). `getSessionId()` is unchanged: empty until then.
- `registry.unload(name, { drainDeadline? })` cancels and awaits the background tasks the extension's handlers and tools registered before its cleanups run.
- `agent.clearQueue(take?)` takes out only what `take` accepts. A `trySendMessage` message the host takes out and does not write back with `appendMessage()` before the next operation rejects with `cancelled`.

### Changed (P121)
- `sendMessage`/`trySendMessage` with `triggerTurn: true` and no host `resumeTurn` report `TauError("no_host")` to the error sink (the message is still written).
- CLI: the REPL after a run and the server's `thread/clearQueue` take out only the user's queued messages; an extension's queued message is written into the session for the next run (it was dropped).

### Added (P120: the documentation site)
- https://yophon.github.io/tau/ : the documentation in English (root) and Chinese (`/zh/`), with local search, built from `docs/` at each push to `main` (`.github/workflows/pages.yml`). Links to source files point to GitHub at the commit the site was built from; the footer names that commit.
- An API reference generated from the types and comments of every entry point of the 25 library packages (`site/api.mjs`, TypeDoc).
- A playground page that runs the kernel in the browser with the scripted model: five scenarios, each run side by side with `runLoop` and the default `Agent`, no network and no key. `npm run smoke:site-playground` checks it in a headless browser, in CI.
- `npm run site:build`, `npm run site:dev`; `scripts/site-serve.mjs` serves a build the way GitHub Pages does.

### Changed (P120)
- CLI help texts point to the site instead of `docs/` paths in the repository.

### Added (P119: documentation by reader, in English and Chinese)
- `docs/en/` and `docs/zh/` hold the same 60 pages: guide, embedding, extensions, platforms, CLI, reference, internals. Every statement about the code went through a fact check against the source; the code in the pages is taken from runnable examples and checked by script.
- `examples/embed/`, `examples/extension/` and `examples/loop/`: 25 runnable entries with expected output (`npm run smoke:examples`) and four test files (part of `npm test`). They use a scripted model; a real endpoint is only used with `--live`.
- Every package has a `README.md` and a `README.zh-CN.md`, and a `description` written for someone who has not seen the repository.
- `npm run check` also checks that marked code blocks in the docs match their source files, that reader-facing pages carry no internal phase numbers, and that the two language trees have the same pages with the same structure.

### Changed (P119)
- `createAssembly().createAgent()` uses the registry of the assembly's last `load()` when `extensions` is not given. With neither, and a standard extension enabled, it throws `TauError("invalid_options")`. Before, forgetting `extensions` gave an agent without approvals or retries, and no error.
- A tool that returns `{ output }` gets an error result whose text no longer names an internal phase; the same for the `tau gateway` notice.
- `docs/migration.md` moved to `docs/archive/2026-12-15/`.

### Changed (P118: tidy, no behaviour change)
- Test files are named after what they test (`tracing.test.ts`, `session-log.test.ts`), not after the phase that added them: 143 files and two fixture directories were renamed. `npm test` runs `packages/*/test/*.test.ts`.
- `npm run check` also checks the relative links of every tracked Markdown file (`check:docs`), and finds the TypeScript projects by itself (`scripts/check-types.mjs`).
- Design drafts and review notes of the kernel rework moved to `docs/archive/2026-12-15/`.

### Added (P117: what a usability test of the docs turned up)
- `@yophon/tau-kernel/testing` exports `scriptedTransport(replies, { chunkSize? })` and `assistantMessage(reply)`: a `ChatTransport` that answers the n-th request with the n-th reply (a text, tool calls, `{ error }`, or a function of the request), for tests and examples that need no key. `requests` keeps what it was asked and `remaining` the replies not used. A request past the end of the script throws `TauError("invalid_state")` from the call itself. No other kernel entry imports it.
- `ExtensionRegistry.load(extensions, { strict: true })`: when any extension fails to load, the ones that did are released and the call rejects with `TauError("invalid_extension")` naming every failure (`cause`: the first). An optional child (`api.plugin(child, { optional: true })`) that fails does not count. `Assembly.load(extensions, { strict: true })` makes plain extensions required. The default is unchanged: failures go to `loadErrors` and the rest load.
- `@yophon/tau-permissions` exports `ApprovalHandler`: `(request, signal?) => Promise<boolean>`. `ask` receives the tool call's abort signal, so a host can take back a prompt that is still open.

### Changed (P117, breaking)
- A notification handler that throws never changes the run, with or without an error sink: the error goes to the sink (`registry.setErrorSink`), or to `registry.unhandledErrors` when there is none. Before, without a sink, a handler of `agent_start`, `turn_start`, `message_start`, `message_update`, `turn_end`, `agent_before_settle`, `agent_end`, `agent_settled`, `session_start` or `session_shutdown` threw out of the caller. A throwing `turn_end` or `agent_before_settle` handler counts as having returned nothing; the others' results still apply. The same holds for `notify` and `guarded` on events a host or an extension defines, and for `model_select` after the switch (before: `setModel()` rejected although the model had changed). Events whose handlers must return something to go on (`input`, `before_agent_start`, `context`, `context_with_system`, `prepare_request`, `message_end`, `model_select` before the switch) still throw. A host or test that stopped `prompt()` by throwing from a notification handler no longer can.
- `RegistryTracer.agentStartFailed` is removed: nothing calls it any more.
- `createAssembly()` installs the approval step by default, with `createDefaultPolicy({ mode: "supervised" })`: a call that needs approval is denied when there is neither an `ask` nor a `ctx.ui`. `permissions: false` turns it off. `AssemblyPermissions.policy` is optional (the same default), and a `permissions` function that returns `undefined` now means the default, not none.
- A call whose approval was still pending when it was cancelled reads `Denied by policy: approval cancelled (…)`, not `approval declined`. When nobody can be asked the result now says what to do: `…, but no approval handler is available. Only the host can change this: give the approval step an ask handler, declare the tool risk: "low", or use a more permissive mode.`
- `@yophon/tau-ext-mcp`: `createMcpExtension` probes for MCP 2026-07-28 first unless told otherwise (`protocolNegotiation` defaults to `"auto"`, as in the CLI; `"legacy"` only shakes hands). `McpClient` and `createMcpServers` in `@yophon/tau-ext-mcp-http` keep `"legacy"`.
- `stale_extension` says which of four things happened: the registry was released, the extension's setup failed, it was unloaded, or the registry was handed over to another agent (that one points to `ctx.writer`). The code is unchanged.
- The quickstart reads the outcome of a prompt after its event stream has ended, from the last `assistant_message` it emitted. Throwing on the first `assistant_message` with `stopReason: "error"` ended the run before the retry extension could send the request again.

### Fixed (P117)
- CLI: an approval prompt whose tool call was cancelled without interrupting the turn (`/tasks stop` on a background subagent, a codemode script timing out) is taken back from every client, and a late "always allow" no longer saves a rule. In the REPL the prompt no longer swallows the next line typed; it prints `Approval withdrawn: the call was cancelled.` The audit ledger records such a call as `cancelled` (before: `policy_deny`), as it now does for approvals still open when a turn is interrupted.
- MCP: closing a session while a stdio server was still being probed no longer starts that server a second time.

### Added (P114: `@yophon/tau-kernel/loop`)
- `@yophon/tau-kernel/loop` exports `runLoop(options)` and `inspectHistory(history)`: the standard turn loop for a host that keeps its own messages, with no `AgentCore`, session log or extension registry in the bundle. Pass `model`, `transport` and an optional `history`; omit `input` to resume a history whose last message is unanswered. A history with a tool call missing its result is refused, never repaired: read it back with `inspectHistory()` and settle the pending calls first. Events are the default Agent's `AgentEvent`s. Other options: `systemPrompt`, `thinkingLevel`, `signal`, `maxTurns`.
- `@yophon/tau-kernel/loop/tools` exports `fixedTools(tools, { timeoutMs?, sleep? })`: a fixed set of direct tools for one run, through the standard batch runner. `timeoutMs` needs `sleep`. There is no approval step, nested call or dynamic tool set; a host that needs those uses `Agent`. Without `tools`, a call the model makes anyway gets a paired error result.
- `LoopOptions.append(message, { final })` is called with each message before its event is published and before a tool it calls starts; a rejection stops the run there. `final` is true when the run requests the model no more once this message is stored: a reply that runs no tool call (a failed or cancelled reply included), or the last result of a batch whose every result asked to end. Store it with the message in one write. `final` describes the history, not how the run ended. Any other last message is not final and that history can be resumed: after the turn limit, a rejected write, or a cancelled batch whose results are abort errors. Idempotency keys and receipts for external side effects stay with the host.

### Changed (P113–P114 review, breaking for consumers that edit events or drop a run's generator)
- The message of an `assistant_message` event and the `toolCall` of a `tool_start` event are frozen, for the default `Agent` and for `runLoop`. Editing one in place throws a `TypeError`; before, an edit could make the agent run a tool call the log never recorded. `message_end` handlers still rewrite a reply: it is frozen after they ran.
- A tool result is committed as the kernel's own frozen JSON copy of what its `message_end` handlers left. The `content` and `details` of a `tool_result` event, and the `toolResults` that `turn_end` handlers get, are that copy: editing them in place throws a `TypeError`, a `details` value that is not JSON is normalized as `JSON.stringify` would, and the object the tool returned is no longer the one in the log. Before, with a log that keeps messages by reference, an edit to the event changed the history and the next request.
- `ChatTransport` contract: a transport yields plain data (no accessors, proxies or shared mutable references). The kernel freezes a reply in place and reuses it on that assumption.
- A consumer that drops the generator of `agent.prompt()` or `agent.resume()` (`break`, `return()`, `throw()`) cancels the run before the driver is closed, so a transport that waits for the abort signal no longer holds the consumer. `agent_settled.aborted` is true for such a run. A detached run (`startPrompt()`, `startResume()`) and a run that throws on its own are unchanged.
- `AgentLog.record`: calling `onRecorded` is optional. When `record` resolves without it, the kernel confirms the message once. A log that keeps calling it is confirmed once too.
- `LoopInputPort` has `restoreNextTurn` and `restoreAfterTurn`.

### Fixed (P113–P114 review)
- Messages queued for the next turn or held until a turn ends are committed one at a time. When a write fails, the ones not yet committed go back to the head of their queue in order; before, they were lost.
- `Agent.moveLeaf()` checks its signal again once its turn in the write queue comes: a move cancelled while it waited no longer happens.
- A session factory may call `onBranchLoaded` synchronously, before the agent holds the log.
- `runLoop` refuses a reply that uses one tool call id twice before storing it or running a tool, and refuses a `maxTurns` that is not a number.
- An abort listener that throws no longer stops the other listeners or escapes from `abort()`; a consumer that leaves a run during such a tool still gets the tool's result committed and the driver closed.

### Changed (P113, breaking for custom session logs, assembly plans and `SessionCoordinator` callers)
- `AgentLog` (`@yophon/tau-kernel/compose`) is an interface of its own, no longer 22 members picked from `SessionCoordinator`. Three members are required: `messages`, `record` and `flushWrites`. Eleven are optional: `background`, `appendEntry`, `sessionManager`, `entryIdOf`, `sessionUsage`, `appendCompaction`, `appendContextEdit`, `moveLeaf`, `activePath`, `assertTranscriptMatchesLog` and `recoverInterruptedBatch`. `createSessionLog` has every member, so the default `Agent` is unchanged.
- An entry that needs a member the log lacks throws or rejects `TauError("unsupported")` naming the member; no write is dropped silently. The exceptions: `Agent.entryIdOf()` and `api.getSessionName()` return `undefined`. `ctx.appendUsage`, `ctx.appendCompaction`, `ctx.appendContextEdit` and `ctx.sessionManager` are absent from the context. `verifyTranscript` defaults to false, and an explicit `true` is refused at construction. Without `recoverInterruptedBatch` the agent records the missing tool results itself from `messages`. Without `appendEntry` and `background`, `setModel()` and `setThinkingLevel()` still take effect and write no `model_change` or `thinking_level_change` entry.
- `@yophon/tau-assembly` no longer exports `DriverCapabilities`. `PlanEntry.driver`, `planExtensions`, `loadPlan` and `createAssembly().load` take `LoopCapabilities` from `@yophon/tau-kernel/compose`, the type a loop factory declares. Only declared members count: a host that declares no capabilities loads every entry.
- `SessionCoordinator`: `appendEntry` takes an entry draft instead of a callback over the recorder. New `background(write)` and `moveLeaf(plan, signal)`. Removed `hasEntry`, `metadata`, `appendInBackground`, `setLabel`, `appendUsage` and `appendAndRefresh`. `enqueueWrite`, `enqueueBackground` and `refresh` are private. `LoopSessionPort` is an interface of its own with the same members.

### Changed (P110, breaking for custom tool executions)
- `new AgentCore(options, { loop })` defaults to `createSessionLog` and `noToolExecution`. Tool-free compositions can drop the nested call runner. Custom executions with `runsTools: true` must return `createNestedCalls` from the compose entry. The standard batch execution supplies it automatically.

### Changed (P107–P109, breaking)
- A registry accepts one Agent. Use `await registry.handover(build)` while idle for a synchronous replacement, or load separate registries for concurrent sessions. In event and tool handlers, use the invocation's `ctx.writer` for session actions. Factory actions and old writers expire on handover. Track cancellable work with `ctx.tasks.register` and inspect `registry.close()` for incomplete cleanup.
- Drivers get a frozen hook object. Declare optional `LoopFactory.capabilities` and pass them to the assembly plan. Entries can specify `needs` and `driver`. Unsupported input and explicit tools on a tool-free Agent now fail early.
- Treat history and streamed partials as read-only. Without context handlers a request can share deeply frozen messages. Transports that edit message contents must copy them first.

### Changed (P92–P93, breaking)
- Each extension gets a scoped EventBus. Use `api.events.registryKey` as the stable per-registry key in WeakMaps. Custom EventBus implementations must expose the same key on all views of a registry.
- `KernelExtensionAPI.setSessionName()` (and `ExtensionHostActions.setSessionName`) now returns a plain `Promise<void>` and shares `Agent.setSessionName()` with hosts: the name is written and the projection refreshed, then `session_info_changed` runs outside the session writer, so a listener may await writes (another rename included). A failed write rejects and emits no notification; extension-initiated failures are also reported to the registry as `setSessionName` diagnostics, so an unawaited call never becomes an unhandled rejection. Failures are never deferred to `flush()`. Queued extension inputs are likewise processed outside the session writer. Hosts must stop calling `notifySessionInfoChanged()` after a rename; the CLI no longer does.
- `tool_execution_start`/`update`/`end` and `session_info_changed` handlers are isolated even without an error sink: a failure is reported and never changes the call's result (previously a failing update hook became the result). A failing nested caller's `onUpdate` is reported the same way.
- A throwing `tool_result` transformer no longer exposes the unprocessed output or the error text. A call that ran gets an error result saying it already ran and its output was withheld, keeping only usage and `terminate`; a call that never ran keeps its aborted result. Same in sequential, parallel and nested calls, with or without a sink.
- `ExtensionRegistry.reportError(event, cause)` accepts any cause. Diagnostics with no sink, or whose sink throws or rejects, go to the new `registry.unhandledErrors` (last 100).
- Concurrent `ExtensionRegistry.add()` calls load in call order. A failing setup undoes exactly its own registrations (tools, handlers, event ownership, host registrations and `api.events` subscriptions), never those of another extension. The api, event bus view and `defineEvent` channel a failed setup or invalidated registry handed out throw `stale_extension`; invalidation during an async `add()` rolls back the setup in progress and skips later ones. The host's `registry.events` stays usable. A setup must not await `add()` on its own registry (it would wait on itself).

### Added (P90–P91)
- The editable working context keeps a copy per point of the session tree. Switching back to a branch restores the copy saved at its nearest valid ancestor, including pending edits and their accepted fallback, and appends the messages logged after it. Checkpoints are delta-encoded, so normal appends store each item about once. A record whose earlier messages the host since edited or compacted is dropped, and the copy is rebuilt from the projection. P89 checkpoints still load. A branch point that was never saved resumes from the nearest saved ancestor.
- Within one long request, the window fallback may also summarize completed older tool loops after the latest user message. That message stays verbatim, and the newest tool loop and every tool call/result pair stay intact. A request too large by itself is left to the host, not truncated.
- Oversized text tool results are shown in the working copy as a head-and-tail preview. The full text stays in the session log, and the new `read_tool_result` tool pages through it on the current branch only. It skips results the host edited. `EditableContextOptions.results` (`EditableResultsOptions | false`) tunes or disables this. `budget: false` disables both the fallback and previews. The CLI and assembly are unchanged.

### Added (P89)
- `@yophon/tau-ext-compaction` adds `createEditableContext()`, an opt-in extension that sends a working copy of the conversation in place of the session projection. The model drops, shortens or reorders it with the host's file tools, or the host rewrites it through an injected store. The session log, system prompt and tool declarations are unchanged. Edits are validated and tool pairs repaired. A request the provider refuses restores the last accepted copy once. Window fallback summarizes only the working copy. It is off by default and not used together with `createCompaction()` or `createContextTools()`.

### Added (P86–P87)
- Opt-in in-process tracing. Attach `createTracer({ sink })` with `ExtensionRegistry.setTracer()` to receive one span per prompt, run, turn, model request, tool call and extension handler call. Spans carry IDs, timing, outcome and low-cardinality attributes, never prompts, arguments, results or error messages. Sink failures never affect the agent.
- `@yophon/tau-ext-compaction` adds `createContextTools()`, an opt-in extension that lets the model inspect, prune, compact and recall tool outputs on the current branch through append-only context edits. It refuses targets edited by the host or other extensions and only recalls outputs it manages or tools listed in `recallableTools`.

### Changed (P85a, P88)
- A subscriber that throws or returns a rejected promise is removed without an unhandled rejection. `AgentRun.done` waits for the promises listeners returned, then rejects with the run's error or the first listener failure.
- With `toolScheduling.maxPendingUpdates` set, each call's `tool_execution_update` hooks run one update at a time and coalesce the oldest queued progress. End events, result hooks and results are never dropped.
- `agent.ts` is split into internal run lifecycle, turn loop and session coordinator modules, and tool scheduling primitives move out of `tool-batch.ts`. The `Agent` API and existing exports are unchanged.

### Added (P83–P84)
- `Agent.startPrompt()` and `startResume()` return a live run. Hosts can unsubscribe, cancel that run, or await completion independently.
- Hosts can set per-batch concurrency and resource keys, cooperative tool timeouts and a limit on unread progress events through `toolScheduling`.

### Fixed (P83–P85)
- Closing a prompt or resume iterator during a tool batch now waits for running calls and records their results before releasing the agent.
- Continuing an interrupted session marks missing tool results on the current branch as unknown without rerunning tools. JSONL sessions reject duplicate IDs and broken active paths while tolerating a torn final line.

### Fixed (P82)
- Concurrent writes through one session recorder now follow call order. A failed write leaves the next write attached to the last committed entry.
- If a branch summary or label fails to save, the agent reports the error and reloads the branch that was saved. A failed refresh can be retried without duplicating queued input or compaction entries.

### Fixed (P81)
- A queued follow-up now reaches the first request of a continuation run, including after a failed response. Interrupting a batch returns only the undelivered messages to their original queue.

### Added (P80: `@yophon/tau-assembly`)
- New pure-ES package `@yophon/tau-assembly`: `createAssembly({ compaction, retry, providerEvents, navigation,
  permissions, images, subagents })` — one registry's standard extensions with the wiring rules written once:
  `first()` (compaction, provider events, `/tree`), `last(tail)` (approval step, tool result images, the host's
  `tail`, retries last), `load()`, `transport(base, context, pricing)` (`wrap(withPricing(base))`; summary and
  fallback models' channels run the agent's provider events), `codingTools()` (images and read's `allow_large`
  budget), `createAgent({ …AgentOptions, pricing, policy, childExtensions })` (a preflight lock per agent shared with
  its children; subagents attached after the build; children skip the provider events and run their own
  compaction, permissions narrowed to their mode, images and retries without fallback), `createChildAgent`.
- CLI: `workspace.ts` and `extension-loading.ts` assemble every registry (including `/reload`'s) with it; options,
  output and behavior are unchanged. `createHostRetry` and `contextTransport` are gone (the assembly does both);
  `compaction-host.ts` gains `eventListeners`.

### Changed (P79: session switch/fork vetoes, thinking_level_select and MCP truncation leave the kernel) — breaking for the removed registry methods, types and helpers
- Kernel: `session_before_fork`, `session_before_switch` and `thinking_level_select` are no longer kernel events.
  Removed `ExtensionRegistry.runSessionBeforeFork()`/`runSessionBeforeSwitch()`/`runThinkingLevelSelectBefore()`/
  `notifyThinkingLevelSelected()`, their six types, `truncateMiddle` and `limitToolText`.
  Event names, fields and rules are unchanged.
- `@yophon/tau-sessions`: the tree navigation's extension also defines the two session events, run by
  `TreeNavigation.runSessionBeforeFork()`/`runSessionBeforeSwitch()`; new `treeNavigationOf(registry)`.
- `@yophon/tau-host-ext`: `thinking_level_select` is a UiHost event (`UiHost.runThinkingLevelSelectBefore()`/
  `notifyThinkingLevelSelected()`).
- `@yophon/tau-ext-mcp-http` exports `truncateMiddle`/`limitToolText`. CLI behavior is unchanged.

### Fixed (P78b: debts #40, #41, #43, #45)
- `@yophon/tau-host-ext`: when an extension subscribes to `ui_prompt_start`/`ui_prompt_end`, `ctx.ui` no longer loses
  `form`, `addAutocompleteProvider` or other host members (`bracketDialogs`); forms are bracketed as kind `input`,
  members are called with the host's ui as `this`, absent members stay absent.
- `@yophon/tau-ext-lsp`: a sync no longer reports "LSP server is not running" when the server exits while the edited
  file is being read; the crash is still recorded and the server restarts on next use.
- Tests: TUI test waits take their limit from one place (`TUI_WAIT_MS`) and restart it while the session makes
  progress. `smoke:quickjs:mcp` waits for its servers and esbuild to close and exits naturally.

### Fixed (P78a: how a turn ends)
- Kernel: a reply handed back with `response_end` and `stopReason` `error`/`aborted` ends its turn exactly like a
  thrown failure — `agent_before_settle` gets `"error"` (the CLI runs StopFailure, not Stop), `finishTurn`'s `end` no
  longer changes the outcome, a `turn_end` rerun no longer counts against `maxTurnsPerPrompt`, queued messages get a
  continuation run; an aborted reply ends the run as aborted with the queues untouched.
- Kernel: `agent_settled.aborted` is `true` when the run ended aborted even if the signal never fired.
- Kernel: a stream ending without `response_end` becomes an error reply (`turn_end.failure` =
  `TauError("stream_error")`) instead of making `prompt()` throw.
- Kernel: on abort, already-polled steering/follow-ups go back to their own queue (no longer moved to steering,
  committed by an abort in `turn_start`, or dropped by `max_turns`); the hidden continue-after-length request never
  reaches `clearQueue()`.
- Kernel: the transport iterator is closed (`return()`) as soon as `response_end` arrives — nothing more is pulled, a
  failing cleanup no longer replaces the final message — and when the host stops iterating or a `message_update`
  handler throws.

### Changed (P78: slash commands and /tree's navigation policy are outside the kernel) — breaking for `registerCommand`/`getCommands` on the kernel api, `ExtensionRegistry.commands`/`runCommandPrompt`, `sendUserMessage`'s `expandPromptTemplates`, `Agent.navigateTo` and the command/tree types' import path
- Kernel: no commands and no tree-navigation policy. Removed `KernelExtensionAPI.registerCommand`/`getCommands`,
  `ExtensionRegistry.commands`/`runCommandPrompt()`/`runSessionBeforeTree()`/`notifySessionTree()`,
  `SendUserMessageOptions.expandPromptTemplates`, the `command_prompt`, `session_before_tree` and `session_tree`
  kernel events, `RegisteredCommand`, `RegisteredCommandResult`, `CommandCompletion`, `CommandPromptEvent`,
  `CommandPromptEventResult`, `commandPromptContent`, `TreePreparation`, `SessionBeforeTreeEvent`,
  `SessionBeforeTreeResult`, `SessionTreeEvent`, `BranchSummarizer`, `CollectEntriesResult`,
  `collectEntriesForBranchSummary`, `Agent.navigateTo()` and P77b's `commandOutput` host action.
- Kernel: new `Agent.moveLeaf(plan, { signal })` with `LeafMove`, `LeafMoveResult`, `LeafMoveState` — moves the
  session's leaf inside the agent's operation lock (busy while a run holds it; abortable; extension messages sent
  meanwhile land on the new path), writing the branch_summary and the label the plan asks for.
  `ExtensionRegistryHandle` gains `hostAction` and `reportError`; the Agent attaches an `extensionContext` host action.
- `@yophon/tau-host-ext`: slash commands (`commands.ts`, also `@yophon/tau-host-ext/commands` for the types alone) —
  `registerCommand`/`getCommands`/`runCommandText` on the api (`UiHostApi extends CommandHostApi`), `UiHost.commands`,
  `UiHost.runCommand(name, args, ctx, { typed, images, afterHandler })` returning `unknown`/`output`/`prompt`/
  `blocked`/`done`, the host event `command_prompt` (same name and shape), `commandPromptContent`.
- `@yophon/tau-sessions`: `/tree`'s navigation — `createTreeNavigation()` (`extension` defines `session_before_tree`
  and `session_tree`, same names and shapes; `navigate(agent, entryId, options)` is the former `navigateTo`, with a
  `target` option, default `editTarget`), `BranchSummarizer`, `collectEntriesForBranchSummary`.
- Extension packages (ext-loop-detection, ext-lsp, ext-mcp-http, ext-memory, ext-resources, ext-subagents) register
  their commands with `registerCommand?.(…)`: in a host without host-ext's points they load and register none.
  ext-compaction's `Compaction.summarizer` type comes from tau-sessions.
- CLI: one dispatch (`UiHost.runCommand`) for the REPL, headless and the hub; `/loop` runs a command through
  `runCommandText`; `/tree` (REPL, `thread/navigate`) through tau-sessions. What users see is unchanged.
- Migration: `agent.navigateTo(id, options)` → `createTreeNavigation().navigate(agent, id, options)` (register its
  `extension` for the tree events); `api.registerCommand(…)` in a package that may run without host-ext →
  `registerCommand?.(…)`; `sendUserMessage(text, { expandPromptTemplates: true })` → `runCommandText(text)`, falling
  back to `sendUserMessage(text)` when it returns false.

### Changed (P77b: the user interface contract and project trust are outside the kernel) — breaking for `AgentOptions.ui`/`isProjectTrusted`, `Agent.setUi`, `HostExtensionPoints.decorateUi` and the dialog/form types' import path
- Kernel: no user interface and no project trust. Removed `UiCapability`, `UiDialogOptions`, `ui-form.ts`
  (`UiForm`, `UiFormField`, `UiFormOption`, `UiFormResult`, `UiFormValue`, `askFormStepByStep`, `formErrors`,
  `formFieldError`, `formFieldTitle`, `formValueText`, `hasFormValue`, `initialFormValues`, `parseFormText`),
  `AgentOptions.ui`, `AgentOptions.isProjectTrusted`, `Agent.setUi()`, `ExtensionContext.ui`/`isProjectTrusted`,
  `HostExtensionPoints.decorateUi` and `ExtensionRegistry.decorateUi()`.
- Kernel: added `AgentOptions.hostContext(ctx)` and `Agent.setHostContext()` — members a host adds to every
  extension context (event handlers, commands, tools), passed on as given; a member named like a kernel member
  is `TauError("invalid_options")`. Added the host action `commandOutput(text, command)`: the text a command
  named by `sendUserMessage("/cmd", { expandPromptTemplates: true })` returns (the kernel called
  `ui.notify(text, "info")`; it goes away with the command dispatch in P78).
- `@yophon/tau-host-ext`: `UiCapability`, `UiDialogOptions` and the forms moved here unchanged (also exported
  alone as `@yophon/tau-host-ext/ui`, which merges `ui?` and `isProjectTrusted?` into `ExtensionContext`, so
  `ctx.ui?.confirm(…)` reads as before). `hostUiContext(ui, uiHost?)` is the `hostContext` that hands extensions
  `ui`, with the prompts that wait for the user bracketed by `ui_prompt_start`/`ui_prompt_end` (was `decorateUi`).
- `@yophon/tau-ext-subagents`: `ParentAgentConfig.ui`/`isProjectTrusted` → `hostContext`, handed to a child as it
  is (a child's extensions get the parent's dialogs and trust). Project agent definitions load only on an
  explicit `ctx.isProjectTrusted?.() === true`, as before.
- `@yophon/tau-ext-loop-detection`, `-ext-memory`, `-ext-resources`, `-ext-subagents`, `@yophon/tau-permissions`:
  depend on `@yophon/tau-host-ext` for the `ctx.ui` types (type-only). `@yophon/tau-ext-mcp-http` imports the form
  types and `askFormStepByStep` from host-ext.
- Migration: `new Agent({ ui })` → `new Agent({ hostContext: hostUiContext(ui, uiHostOf(registry)) })`;
  `isProjectTrusted: f` → add `isProjectTrusted: f` to what `hostContext` returns; to show a sent command's text,
  `registry.attachHostActions({ commandOutput: (text) => … })`. The CLI does all of this; nothing it shows changes.

### Changed (P77a: provider events, prices and tool-result images are outside the kernel) — breaking for the four provider events' imports, `TransportRequest`'s protocol fields, `AgentOptions.pricing`/`imageProcessor` and `normalizeToolResultImages`' import path
- Kernel: no protocol callbacks, prices or image processing. Removed the `before_provider_headers`,
  `before_provider_request`, `after_provider_response` and `provider_stream_event` kernel events and their types
  (`BeforeProviderHeadersEvent`, `BeforeProviderRequestEvent`, `BeforeProviderRequestEventResult`,
  `AfterProviderResponseEvent`, `ProviderStreamEvent`), `TransportRequest`'s `headers`/`onPayload`/`onResponse`/
  `onStreamEvent`, `ChatTransport`'s `supportsHeaders`/`supportsProviderEvents`, `AgentOptions.pricing`,
  `ModelPricing`, `computeUsageCost`, `AgentOptions.imageProcessor` and `normalizeToolResultImages`. Usage is
  recorded as the transport reported it (`appendUsage`, `appendCompaction` and branch summaries no longer price it).
  The `tool_result` AgentEvent carries the result as logged, after `message_end` handlers (as `assistant_message`).
- `@yophon/tau-providers`: `createProviderEvents()` → `{ extension, wrap(transport, () => ctx) }` defines the four
  events under the same names and fields (P71's `defineEvent`; `api.on("before_provider_request", …)` is unchanged)
  and bridges them around an agent's transport; `unwrapProviderEvents` gives the transport under it (a child skips
  the parent's handlers). `ProviderRequest`/`ProviderTransport` carry the moved fields and flags. A header handler
  that throws, or handlers on a transport that does not support them, now fail that request (an error reply with the
  same text, marked not retryable) instead of throwing from `prompt()`. New `pricing.ts`: `ModelPricing`,
  `computeUsageCost` (unchanged) and `withPricing(transport, pricing)`, which fills `usage.cost` on each reply's
  `response_end` from the prices of the model that answered.
- `@yophon/tau-tools`: `normalizeToolResultImages` (moved, unchanged) and `createToolResultImages(images)`, an
  extension that shrinks tool results' images on `tool_result` (register it after the other `tool_result` handlers)
  and again on the tool result's `message_end`; each image is processed once.
- `@yophon/tau-ext-compaction`, `@yophon/tau-ext-retry`: an options function also gets the context of the agent it is
  read for (a host wraps a summary or fallback model's transport with that agent's provider events).
- `@yophon/tau-ext-subagents`: `ParentAgentConfig.pricing`/`imageProcessor` removed; new `childTransport` (the CLI
  passes `unwrapProviderEvents`).
- CLI: every agent's transport — the one it starts with, a `/model` switch's, a summary model's, a fallback model's —
  runs its registry's provider events and is priced (`--pricing`/`TAU_PRICING` for the startup model, models.json
  `cost` for the rest); `createToolResultImages` is among every registry's last extensions and every child's. A
  separate summary model's cost is now priced at its own rates (it was priced at the agent's model's). `--json`,
  REPL and server output is otherwise unchanged line for line.

### Changed (P76: retries and model fallback are outside the kernel) — breaking for `AgentOptions.retry`/`fallback`, the `auto_retry_*` AgentEvents and the retry/JSON helpers' import path
- Kernel: no retry, backoff or fallback concept. Removed `retry.ts` (`DEFAULT_RETRY_SETTINGS`,
  `DEFAULT_MAX_AGENT_RETRY_DELAY_MS`, `RetrySettings`, `RetryCallbacks`, `isRetryableAssistantError`,
  `isContextOverflowError`, `retryDelayMs`, `retryAssistantCall`), `turn-recovery.ts`, `json.ts` (`repairJson`,
  `parseJsonWithRepair`, `parseToolCallArguments`), `AgentOptions.retry`/`fallback`, `RunRoute`/`RunRouter`, and the
  `auto_retry_start`/`auto_retry_end` kernel events and AgentEvents. Without an extension nothing retries.
- Kernel additions: `TurnEndEvent.failure` (the error the transport threw, as it is; none for an error message handed
  back with `response_end`) and the `prepare_request` event (`PrepareRequestEvent`, `PrepareRequestEventResult`):
  before each request, handlers in order may route this one request to another transport and model — the agent's own
  transport, model and `nextRequest()` stay, no `model_change` is written. Tool calls in an error/aborted reply never
  run (they did when a transport handed back an error message with tool calls).
- `@yophon/tau-providers`: pi's retry and overflow tables, `RetrySettings`, `retryDelayMs`, `retryAssistantCall` and
  the JSON repair moved here unchanged; new `classifyFailure`, `annotateFailure`, `FailureInfo` (attached to the
  thrown `TauError` as `failureInfo`), `retryAfterMs` (pi's reading: `retry-after-ms`, then `retry-after` seconds or
  an HTTP date) and `httpFailure` — the four protocols' `HttpError`s carry the server's `Retry-After`. `createFallback`
  and the chain types moved to ext-retry.
- New `@yophon/tau-ext-retry`: `createRetry({ retry, fallback, onEvent })` — an extension (register it last) that on
  a failed turn waits (the server's `Retry-After`, else pi's backoff; a requested delay above `maxAgentDelayMs` is not
  waited for: `Server requested Ns retry delay (max: Ms)`), takes the failed reply out of the context and runs the turn
  again, then switches a run nothing has answered to the next route (`createFallbackChain`, through
  `prepare_request`). Defines `auto_retry_start`/`auto_retry_end` with the same names and fields.
- `@yophon/tau-ext-subagents`: children no longer inherit `retry`; the host gives them a retry extension through
  `childExtensions`.
- CLI: every extension load ends with the session event stream and a `createRetry` (settings and `TAU_MAX_RETRIES` /
  `TAU_RETRY_BASE_DELAY_MS` as before, `--fallback-model`/`fallbackModels` as its routes); children get one that only
  retries. `--json`, REPL, RPC and hub output is unchanged line for line.

### Changed (P75: permissions and approvals are outside the kernel) — breaking for `AgentOptions.policy`/`onApproval`, `registerTool(tool, { risk })`, the `tool_call` result's `permission` and the policy types' import path
- Kernel: no permission or approval concept. Removed `policy.ts` (`ToolPolicy`, `ALLOW_ALL_POLICY`, `PolicyDecision`,
  `PolicyAction`, `ToolPolicyCall`, `RiskLevel`, `ApprovalRequest` — now `@yophon/tau-permissions`'),
  `AgentOptions.policy`/`onApproval`, `Tool.risk`, `registerTool`'s second argument, `ToolCallEventResult.permission`
  and the whole-tool-deny filter on the active tools. Without handlers every call runs (as without a policy since P66).
- Kernel addition: the `before_tool_execution` event (`BeforeToolExecutionEvent`, `BeforeToolExecutionEventResult`):
  after the `tool_call` handlers, the abort check and argument validation, before `tool_execution_start`, inside the
  preflight lock; handlers get the final input, the registered tool and the `tool_call` event object, and may block
  (`{ block: true, reason }`: the reason is the call's error result as it is).
- `@yophon/tau-permissions`: `createToolPermissions({ policy, ask?, marks? })` is the approval step as an extension —
  the same order and denial texts as the kernel's; `votePermission(event, "allow" | "ask")` / `permissionVote(event)`
  replace the `permission` result; `risk` is added to the kernel's `Tool` by declaration merging; whole-tool-denied
  tools are taken off each request's declarations (they now show in `getActiveTools()` and a call is
  `Denied by policy: …` instead of `Unknown tool`). Without `ask`, approvals go to `ctx.ui.confirm`.
- `@yophon/tau-ext-subagents`: `ChildAgentRequest.policy` is `mode` (the definition's permission mode);
  `ParentAgentConfig.policy`/`onApproval` are gone and `childExtensions` takes the request — the host gives each
  child its permissions there.
- CLI: every extension load gets a `createToolPermissions` (deciding with the policy of the agent on it), children
  get one narrowed to their definition's mode and marked with their name; modes, rules, protected paths, "always
  allow", hooks' votes, the audit log and the hub's approvals are unchanged.

### Changed (P74: compaction is entirely outside the kernel) — breaking for `AgentOptions.compactor`, `agent.compact()`, `getContextUsage()` and the compaction events' types
- Kernel: no compaction, context usage or summary requests. Removed `compactor.ts`, `compaction-run.ts`,
  `completion.ts`; `AgentOptions.compactor`; `Agent.compact`/`getContextUsage`; `ctx.compact`/`getContextUsage`;
  the `compaction`, `compaction_failed` and `summarization_retry_*` AgentEvents; the
  `session_before_compact`/`session_compact`/`session_compact_failed` events and `CompactionReason` (now
  ext-compaction's, same names and fields); `estimateProjectedContextTokens` and `ContextUsage` (ext-compaction).
  `context-usage.ts` is `token-estimate.ts` (the pure estimators stay exported).
- Kernel additions: `agent.appendCompaction(result)` / `ctx.appendCompaction` (checks the kept entry is on the
  branch, checkpoints the system message, prices the usage), `agent.appendContextEdit(targetId, replacement)` /
  `ctx.appendContextEdit`, `navigateTo(id, { summarizer })` (type `BranchSummarizer`; the `onEvent` option is
  gone), `nextRequest({ model })`, and `CompactionResult` from the session types. An errored turn runs again when a
  `turn_end` handler took the failed reply out of the context and returned `continue` (not counted against the
  turn budget, before retries and fallbacks).
- `@yophon/tau-ext-compaction`: `createCompaction(options)` returns `{ extension, compact, request, usage, summarizer }`;
  the extension compacts at `turn_start` and recovers from a context overflow at `turn_end`; `onEvent` gets the old
  AgentEvents field for field. `createCompactor()` is the default policy (`Compactor` moved here). Depends on
  `@yophon/tau-providers`.
- `@yophon/tau-providers`: `completeText`, `completeOver`, `getSummarizationFailure`, `Complete`, `CompleteRequest`,
  `SummarizationRetry` (moved from the kernel).
- `@yophon/tau-tools`: read's `allow_large` budget comes from the `contextUsage` option (was `ctx.getContextUsage`).
- `@yophon/tau-ext-subagents`: `ParentAgentConfig.compactor` replaced by `childExtensions` (each child gets its own
  compaction); `parentAgentConfig` and `childAgents().attach` take it as a third argument.
- CLI: `compaction-host.ts` wires a compaction per extension load (first among the built-ins); `/compact`, auto and
  overflow compaction, `/tree` summaries, PreCompact/PostCompact hooks and the JSON/ACP/server output are unchanged.
  A manual `/compact` no longer holds the agent.

### Changed (P73: subagents and requests outside the conversation leave the kernel) — breaking for callers of `spawnAgent`, `sideRequest` and `Agent.completeText`
- Kernel: no subagents, side requests or text requests outside the conversation. Removed `side-request.ts`,
  `spawn-agent.ts`, `Agent.sideRequest`/`spawnAgent`/`completeText`, `ctx.sideRequest`/`spawnAgent` and the
  types `SideRequestOptions`, `SideRequestResult`, `SpawnAgentOptions`. Added neutral reads and a write:
  `agent.nextRequest(options?)` (the request the loop would send now — committed messages through the `context`
  hook with hidden declarations filtered, the model, thinking level, `before_provider_headers` headers, provider
  callbacks, the transport and labels; `{ context: false }` for the channel only), `agent.appendUsage(entry)` (a
  `usage` entry priced from the host pricing, after the queued writes; type `UsageEntryInput`), and the
  `agent.modelInfo` / `agent.transport` getters. The extension context has `nextRequest`, `appendUsage` and
  `modelInfo`. New type `NextRequest`.
- `@yophon/tau-ext-subagents`: children come from the host's `createAgent` (`createSubagentsExtension({ createAgent })`,
  `runSubagent(ctx, prompt, { createAgent, … })`); without one, subagents are unavailable. The kernel's former
  derivation moved here as it was (`spawn.ts`): `ParentAgentConfig`/`parentAgentConfig(agent, options)`,
  `ChildAgentRequest` (the former `SpawnAgentOptions`), `childAgentOptions`, `createChildAgent`, and `childAgents()`
  for hosts that load extensions before they build the agent (`attach(agent, options)` once built). A host shares a
  `PreflightLock` between parent and children by passing it to the parent.
- CLI: `/btw` (`aside.ts`) sends its request itself over `agent.nextRequest()` and logs it with `appendUsage`
  (still a `side_question` entry); session titles and `/handoff` use `completeOver(agent.transport)`; every load of
  the extensions gets a `childAgents()`, attached to the agent the workspace builds, which gets a new
  `PreflightLock` shared with its children.
- Kernel `packages/kernel/src` 10,004 → 9,712 lines, public exports 288 → 287, the Agent-only bundle 88.7 → 71.4 KB
  (the extension registry class is no longer bundled with `Agent`: only `spawn-agent.ts` used it as a value).

### Changed (P72: subagents and /btw leave the kernel) — breaking for callers of `ctx.runSubagent` and `Agent.askAside`
- Kernel: two mechanisms instead of the two features. `Agent.sideRequest` / `ctx.sideRequest` sends one request over
  the context the next request would send (committed messages, the `context` hook, hidden declarations filtered),
  plus what `extend` appends, through the same transport, headers and provider hooks; nothing joins the conversation;
  the usage is priced and logged (`usage` entry, kind `side_request` unless given). `Agent.spawnAgent` /
  `ctx.spawnAgent` creates a child Agent from the parent's configuration: inherited transport, compactor, pricing,
  platform, capabilities, preflight lock, retry settings and queue modes; the parent's system prompt (or a function
  of it); tools by name from everything the parent registered, with overrides by name; a window that may only narrow;
  a policy that may only be stricter (`forChild()` by default); approvals through the parent's handler marked with
  the child; the parent's extension rules on the child's tool calls.
- `@yophon/tau-ext-subagents`: `runSubagent(ctx, prompt, options, signal)` (was `ctx.runSubagent`, same options and
  result) builds a subagent on `ctx.spawnAgent`; `subagent_start` and `subagent_stop` are this package's events
  (`api.defineEvent`; `subagentEvents()`, `subagentLifecycle(api.events)`, `runSubagentStart`/`runSubagentStop`).
  `AgentSpawnOptions`, `AgentRunResult`, `SubagentHandle` and the event types moved here from the kernel. Pass
  `lifecycle` to fire the events; the package's own tools pass theirs, so the CLI's SubagentStart/Stop hooks fire as
  before.
- CLI: `/btw` is `askAside(agent, …)` in `packages/cli/src/aside.ts` (was `Agent.askAside`); the session still logs
  a `side_question` usage entry.
- Kernel `packages/kernel/src` 10,172 → 10,004 lines, public exports 292 → 288, the Agent-only bundle 91.0 → 88.7 KB.

### Changed (P71: the extension system split by layer) — breaking for extension authors' type imports
- New package `@yophon/tau-host-ext` (pure ES): the extension points of a host with a user interface, moved out of
  the kernel's `ExtensionRegistry` as they were — `registerShortcut`, the message, entry and tool renderers,
  `registerMarkdownTransformer`, widgets, header and footer items, diagnostics, flags (`registerFlag`/`getFlag`),
  input completion (`HostUi.addAutocompleteProvider`), and the host events `user_bash`, `ui_prompt_start`,
  `ui_prompt_end`, `project_trust`. `createUiHost().points` goes to `ExtensionRegistry.load(extensions, { host })`;
  every extension's api then has these members. No capability was removed.
- Kernel: `ExtensionRegistry.load(extensions, { host })` takes a host's extension points (`HostExtensionPoints`);
  `ExtensionAPI<H>`, `Extension<H>`, `InlineExtension<H>` take the host part as a type parameter (default: none).
  Events are generic: `ExtensionEventMap` (declaration merging), `api.defineEvent(name)` for extension packages,
  `registry.channel(name)` for owners; subscribing to a name nobody defines no longer fails the load
  (`registry.undefinedEvents()` lists it). `ctx.discoverResources` is gone: `resources_discover` belongs to
  `@yophon/tau-ext-resources` (`runResourcesDiscover(channel, cwd, reason, ctx)`).
- CLI: extensions written for the CLI are `CliExtension` (`ExtensionAPI<UiHostApi>`); their code is unchanged.

### Changed (P70: the model protocols out of the kernel) — breaking for embedders
- New package `@yophon/tau-providers` (pure ES, `"sideEffects": false`): the OpenAI-compatible client that was
  the kernel's built-in protocol, and the Anthropic Messages, OpenAI Responses and Gemini transports of the former
  `@yophon/tau-ext-provider-anthropic`, `-openai-responses` and `-google` packages (removed). A bundle keeps only
  the protocols it imports.
- `AgentOptions`: `config: OpenAICompatConfig` is gone. Pass `model: { id, provider?, api?, contextWindow?,
  maxOutputTokens? }` and a `transport`, which is now required:
  `new Agent({ model: { id }, transport: createOpenAICompatTransport({ baseUrl, apiKey, model: id }, platform), platform })`.
  A JS caller without a transport gets `TauError("invalid_options")`.
- Transports carry `provider` and `api` labels (each factory fills them; the OpenAI-compatible ones are still
  "openai-compat" / "openai-completions", so sessions read and write as before). Messages take
  `AgentOptions.model`'s labels when given, else the transport's, else "unknown"; `setModel` with a new transport
  and no labels follows the new transport.
- `createOpenAICompatTransport` takes `(config, platform)`, like the other three.
- The wire toolkit moved with it and stays public, now from `@yophon/tau-providers`: `resolveTranscript`,
  `applyHeaderChanges`, `responseHeaders`, `withStallTimeout`, `sanitizeSurrogates`, `normalizeToolCallId`,
  `shortHash`, `transformMessages`/`TransformTarget`, `streamChatCompletion`, the summary framing constants and
  `TOOL_RESULT_IMAGES_TEXT`. Each protocol's conversion functions are exported too; the three request-body builders
  are `buildAnthropicRequestBody`, `buildResponsesRequestBody` and `buildGoogleRequestBody`.
- Model fallback: `AgentOptions.fallback` is a per-run router factory `(primary: RunRoute) => RunRouter`; the chain
  (`createFallback`, `createFallbackChain`, `fallbackReasonOf`, `FALLBACK_REASONS`, …) is in
  `@yophon/tau-providers` with the same behavior. The prompt shim (`withPromptToolShim`) moved there from the CLI.
- The kernel keeps the channel: `ChatTransport`, `TransportRequest`, `ChatStreamEvent`, and adds `ModelInfo`,
  `RunRoute`, `RunRouter`, `throwIfAborted`. SSE parsing and retry/overflow classification stay in the kernel.
- CLI: unchanged for users (same endpoints, `/model`, `--fallback-model`, dialect variables, prompt shim).

### Changed (P69: session files out of the kernel) — breaking for embedders
- New package `@yophon/tau-sessions` (pure ES): `SessionRepo`, `CreateSessionOptions`, `ForkOptions`,
  `getEntriesToFork`, `InMemorySessionRepo`, `JsonlSessionRepo`, `SessionHeader` and `sessionDirSlug` moved
  from `@yophon/tau-kernel` under the same names and with the same behavior. Import them from
  `@yophon/tau-sessions`.
- The kernel keeps the entry format, `SessionStore`, `SessionMetadata`, `InMemorySessionStore`, `SessionRecorder`
  and `restoreSession`/`messagesFromPath`: an embedder with its own store (gopan) is unaffected.
- The session format is unchanged; files written by earlier versions open as before.
- `@yophon/tau-host-browser` depends on `@yophon/tau-sessions`. CLI: unchanged for users.

### Changed (P68: the coding tools out of the kernel) — breaking for embedders
- New package `@yophon/tau-tools` (pure ES): the coding tools — read, write, edit, apply_patch, grep, find, ls,
  bash, powershell, task_stop — with `createCodingTools`, the patch functions (`parsePatch`, `applyPatch`,
  `patchTargets`, …), `editDiff`, `mutationQueueKey`, `cleanReadPath`, `imageMimeType`, `parseGitignore`,
  `globToRegExp` and the rest moved from `@yophon/tau-kernel` under the same names. Import them from
  `@yophon/tau-tools`.
- New: one factory per tool — `createReadTool(fs, { images?, supportsImages? })`, `createWriteTool`,
  `createEditTool`, `createApplyPatchTool`, `createBashTool`, `createPowerShellTool`,
  `createTaskStopTool(background, { powershell? })` (grep/find/ls already had theirs). Tools built one by one and
  by `createCodingTools` share the per-file write queue.
- Removed from the kernel without a replacement there: `loadProjectContextFiles`, `renderProjectContext`,
  `CONTEXT_FILE_NAMES`, `ContextFile` (AGENTS.md loading) and `withPromptToolShim`, `parseToolCallBlocks`,
  `toolsAsPrompt` (the prompt shim) are now internal to the CLI.
- `@yophon/tau-permissions`, `@yophon/tau-ext-compaction`, `@yophon/tau-ext-checkpoint` and
  `@yophon/tau-ext-lsp` depend on `@yophon/tau-tools`. The kernel knows no tool by name.
- CLI: unchanged for users.

### Changed (P67: compaction as a compactor) — breaking for embedders
- New package `@yophon/tau-ext-compaction` (pure ES): pi's compaction and branch summaries as a compactor.
  `createCompactor({ settings, branchSummary, summaryModel })` goes in the new `AgentOptions.compactor`; the
  algorithm functions (`prepareCompaction`, `runCompaction`, `generateBranchSummary`, `serializeConversation`, …)
  moved there and take a `Complete` instead of a transport and retry settings.
- The kernel keeps the timing (before a turn, on request, after a context overflow), the events (same order), the
  request channel (`Complete`, `completeOver(transport)`), recording and projection, and token estimation
  (`estimateTokens`, `estimateContextTokens`, …). New types: `Compactor`, `CompactorRequest`,
  `BranchSummaryRequest`, `CompleteRequest`, `ContextUsage`.
- Without a compactor an agent never compacts: no threshold compaction, a context overflow ends the run like any
  other error, `compact()` rejects with `unsupported`, `ctx.compact` is absent, `navigateTo` moves without a
  branch summary. Hosts that passed `config.contextWindow` for auto-compaction must now also pass
  `compactor: createCompactor()`.
- Removed from `AgentOptions`: `compaction`, `branchSummary`, `summaryModel` (now `createCompactor`'s options);
  `SummaryModel` moved to the new package. `session_before_compact`'s `preparation` is `unknown` (the
  compactor's own; `CompactionPreparation` for `createCompactor`). A compaction result whose
  `firstKeptEntryId` is not on the current branch now fails the compaction.
- Nested calls keep a string `path` for any tool when their arguments are dropped (was: read/write/edit only).
- CLI: unchanged for users; the settings file's compaction keys and `compaction.model` feed the compactor.

### Changed (P66: permissions out of the kernel) — breaking for embedders
- New package `@yophon/tau-permissions` (pure ES): permission modes, the mode × risk matrix, permission rules,
  bash / PowerShell command parsing, protected paths, dangerous commands, ci and the stricter mode for subagents.
  `createDefaultPolicy({ mode, rules, … })` returns a `PermissionPolicy` that holds its mode (`mode()`,
  `setMode()`, `forChild()`, `deniesAsks()`, `onDecision`); `childPolicy(parent, mode)` narrows any policy.
- The kernel keeps `ToolPolicy` and the approval channel only. Without `AgentOptions.policy` every tool call is
  allowed (was: autonomous with the built-in checks). `ToolPolicy.assess(call)` no longer takes a mode; new
  optional `deniesAsks()` and `forChild()`, and `PolicyDecision.riskText`.
- Removed from `Agent`: the `permissionMode` option, `getPermissionMode()`, `setPermissionMode()` (use the
  permission policy). `AgentSpawnOptions.permissionMode` is now `policy?: (parent) => ToolPolicy`.
- `createCodingTools(…, { mode })` is now `{ readOnly }`.
- Moved from `@yophon/tau-kernel` to `@yophon/tau-permissions`: `createDefaultPolicy`, `DEFAULT_PROTECTED_PATHS`,
  `DefaultPolicyOptions`, `isInsideCwd`, `PermissionMode`, `resolvePolicyAction`, `stricterMode`, the permission
  rule functions and types, `parseShellCommand`, `parsePowerShellCommand`, `canonicalPowerShellCommand`.
- The CLI behaves as before (supervised by default, the same rules, prompts and denial texts).

### Docs (D65)
- tau is no longer bound to pi: no copying pi's interface shapes as a rule, no pinned pi tag, no member-by-member
  table; good ideas from pi (and others) are still taken. `docs/pi-parity.md` moved to
  `docs/archive/2026-12-09/`; `scripts/check-pi-parity.mjs` removed.

### Changed (P65: tool_search ranking)
- `tool_search` and codemode's `searchTools()` rank by fields (after pi 1.5.0, #11331): a query term in a tool's
  name outweighs any number of mentions in its description; a query that is exactly a tool's name (also as
  `thread read`, `Thread_Read` or the part after a `__`) ranks it first, and a query holding a tool's whole
  local name (`peekaboo app` for `mcp__peekaboo__app`) lifts it; tools matching more of the query's terms rank
  above tools matching fewer, which also helps Chinese queries share more two-character terms; long namespace
  instructions no longer lower the scores of the server's tools; ties keep document order on every engine.
- `ToolSearchDocument` has a `namespaceText` field, and `text` no longer repeats the name or the namespace.
  A host with its own `ToolRanker` reads the name from `name`.

### Security (P64)
- `cross-spawn` 7.1.2 in `@yophon/tau-ext-mcp` and `@yophon/tau-ext-lsp` (GHSA-ghv9-86vm-4v8m, critical;
  GHSA-m6qr-m48x-3xhh and GHSA-w3gc-668g-rf8f, high): command and argument injection on Windows when a
  server is started through cmd.exe (`.cmd`/`.bat` shims such as `npx`). Arguments now reach the shim
  verbatim, including `^`, which 7.0.6 dropped. On Windows a stdio MCP server whose `command` has its
  arguments written into it (`"npx -y foo"`) no longer starts, as on other systems: put them in `args`.
  An argument with a line break makes such a server fail to start instead of being cut at the break.
- `ws` 8.23.0 in `@yophon/tau-cli` (GHSA-37g9-w4hg-h9qr, high): a peer of the resident server's remote
  WebSocket could exhaust its memory with pings it never read the pongs of, before giving a device token.

### Fixed (P64)
- `tool_search` and codemode's `searchTools()` find tools for Chinese, Japanese, Thai and other queries:
  the tokenizer kept only `a-z0-9`. Words in any script count now, text is NFC-normalized, and runs of
  scripts written without spaces become overlapping two-character terms (`搜索记录` → 搜索, 索记, 记录),
  which needs no `Intl` and runs in bare QuickJS. ASCII text gives the same terms as before.

### Changed (P63: memory as an extension package)
- Long-term memory moved out of the CLI into `@yophon/tau-ext-memory` (pure ES): `memory_write` /
  `memory_edit` / `memory_read`, `/remember`, `/memory` and the frozen prompt section, over an async
  `MemoryStore` the host provides (`fileSystemMemoryStore(fs)` for the kernel's FileSystem). The terminal
  behaves exactly as before; `session_search` / `session_read` stay in the CLI as their own built-in extension.

### Removed (P62: the parked parts are archived)
- `tau gateway` and the packages `@yophon/tau-gateway`, `@yophon/tau-channel-weixin`,
  `@yophon/tau-channel-feishu` and `@yophon/tau-ext-feishu`, with the mini-program, React Native and
  Flutter demo apps, moved to `archive/2026-10-25/` (archive/README.md says how to get them back).
  `tau gateway` now says it was archived. `host-weapp` and `host-rn` stay; `smoke:weapp` bundles
  the kernel with host-weapp directly and `smoke:quickjs:mcp` uses a small MCP server in
  `test-fixtures/`. The secret guard still protects the files a gateway left under `~/.tau/gateway/`,
  and `tau audit` still reads the records it wrote.
- `session_search` no longer reads the gateway's sessions (`~/.tau/gateway/sessions`).
- The CLI's gateway-only switches (hooks as before P44, settings as before P40, chat approvals in the
  audit, a guest's memory) are gone; the terminal, editor and phone hosts behave as before.

### Changed (P62)
- `scripts/baseline.mjs` times startup, a `-p` turn, the resident server, long sessions and the test
  suite (docs/zh/internals/baseline.md); `scripts/wsl-copy.sh` keeps the WSL copy smoke-tui runs in from importing
  packages over `/mnt` (2.3 s → 0.3 s for `tau --version` there).
- Dependencies, each the newest release at least two weeks old: Ink 8 with React 19, string-width 8
  and wrap-ansi 10 (the TUI's text wrapping follows wrap-ansi 10: long words break between grapheme
  clusters, tabs expand to multiples of 8, styles reopen in full on each row), Preact 11 for the web
  client, esbuild 0.28.2 and Biome 2.5.15.

### Fixed (P62: found reviewing the resident server and adding tests)
- undici 8.12.2 (GHSA-xjj6-f33q-929c): a response with more than five content-encodings made tau's
  fetch (undici's, installed globally) fail and then end the process, so a page `web_fetch` read
  could stop tau or the resident server. Taken before its two weeks were up, as a security fix.
- Two ways anyone who could reach the remote port could stop the resident server, before pairing:
  a WebSocket upgrade it refused (wrong path or `Origin`) whose client then reset the connection, and
  a frame that is valid JSON but not an object (`5`, `null`). Both now leave the server running; a
  message that is not a JSON-RPC object is dropped, on every transport.
- `turn/start`, `turn/steer` and `turn/followUp` with an `input` that is not text or text and image
  blocks answer `-32602`; such a turn used to fail where no request could report it, which ended the
  server and left the session's turn open.
- A remote device can no longer stop the resident server (`server/shutdown` is for this machine's
  clients, as pairing and devices are).
- Two clients opening the same saved session at the same moment (one resuming it, one moving to it
  from another session) get the one session; it used to open twice, two threads writing one file.
- A client that leaves a session right after joining it no longer gets the approvals that were
  waiting there.
- `tau serve stop` with a server of another version that cannot answer the protocol sends it SIGTERM
  and waits the grace period before killing it, instead of killing it at once.
- `tau mcp login` and other links opened on Windows are no longer cut at the first `&` (OAuth sign-in
  addresses were).
- A form dialog request without its `form` no longer breaks `--mode rpc` and the TUI (they show an
  empty form, as ACP did).
- On Windows, paths that differ only in case or in an 8.3 short name count as the same directory
  where tau compares them (worktrees, git paths, ACP sessions).
- Subagents no longer get `ask_user` (P35 meant them not to, as in Claude Code: a subagent puts its
  questions in its result); one could ask you directly before.

### Fixed (P61: three debts of daily use)
- On the resident server, whether `read` may send an image follows the session's own model (its
  models.json `input`) after a model switch, not the model the server started with.
- Extension markdown transformers apply while text streams (pi), and finished text drawn at a new
  width is transformed at that width. Sessions without transformers send no extra requests.
- Lines piped into `tau --repl` at once run one after another and the REPL exits when they are done
  (they used to be lost before the REPL listened); lines that arrive while a turn runs still steer it.
  The exit code is 1 when the last line's turn fails (an error or a cut-off reply; Ctrl+C is not a failure).
- A stopping resident server waits (up to a second) for its connections to close, so the last
  notifications it wrote (the final `turn/completed`) reach the clients before the process exits.

### Changed (P60: editors on the resident session)
- `tau --mode acp` is a client of tau's session hub: it uses the resident server as the TUI does
  (starting it when settings `daemon.autoStart` allow; `--no-daemon` runs in-process), so an editor
  such as Zed, the terminals and the phone share sessions. `session/list` shows the sessions held now
  (the terminal's) first, `session/load` joins and replays, `session/resume` joins, `session/close`
  leaves. Prompts, replies, tool calls and setting changes from other clients reach the editor; an
  approval goes to every client and is withdrawn from the editor (`$/cancel_request`) when another
  answers first; `session/cancel` stops the current turn, whoever sent it.
- ACP: Session Config Options for permission mode, model and reasoning effort (the session modes still
  work); extension dialogs and forms as `elicitation/create` forms when the editor supports them;
  `notice` and `compaction_update` when it declares them; the editor's MCP servers start for the
  session in the hub.
- ACP no longer reads and writes files through the editor (`fs/*`): tools use the disk, as the Codex
  and Claude adapters do; edits still reach the editor as diffs.
- `tau/1`: `thread/start` and `thread/resume` take `mcpServers` (stdio or http) from the machine's own
  clients; a remote device bringing them is refused.

### Fixed
- A session that stops no longer leaves its automatic title request running (a hub in the process
  closing kept the connection open).

### Added (P59: tau on a phone)
- `@yophon/tau-web`: a web client the resident server serves — pair once from a QR code, then the
  sessions the server holds (the terminal's among them) and recent ones; the conversation as it
  streams, approval cards and extension dialogs, send / steer / stop, photos, model and permission
  mode, new sessions; reconnects and catches up by itself; installable to the home screen.
- `tau serve remote on [--listen ws://HOST:PORT] | off` (settings `daemon.remote.listen`, port 7700),
  `tau serve pair` (one-time code, addresses, QR code), `tau serve devices`, `tau serve revoke`.
  Every WebSocket connection needs a paired device's token; no TLS of its own (use a tunnel such as
  Tailscale beyond the home network).
- `tau/1`: `initialize.auth`, `capabilities.stateEvents`, `thread/list.allDirectories`, `server/pair`,
  `server/devices`, `server/revoke`; `createWebSocketTransport` in `@yophon/tau-protocol`.
- The TUI reconnects to the resident server after a drop (a restart) and rejoins its session.
- Dependencies: `ws` 8.22.0, `qrcode-generator` 2.0.4 (CLI); `preact` 10.29.8 (bundled into the web client).

### Added (P58: the resident server)
- `tau serve start|stop|restart|status`: a tau in the background on a local socket (`~/.tau/daemon/serve.sock`
  in a user-only directory; a named pipe on Windows), after Codex's `app-server daemon` — start returns
  once the server answers, stop lets running turns finish (settings `daemon.shutdownGraceSeconds`, 60 s),
  each prints one JSON object. `tau serve --listen unix://[PATH]` runs it in the foreground.
- The TUI connects to the resident server and, when none runs, starts one first (settings
  `daemon.autoStart`, on by default; `--no-daemon` runs in-process). Two terminals share one session;
  closing a terminal leaves the session running; `/resume` lists what the server holds in every
  directory, with how many terminals are on each. Options that configure what the server fixed at its
  start (`--extension`, `--no-mcp`, `--tools`, `--base-url`, permission rules, `--worktree`, …) run
  in-process, with a line saying why.
- `tau/1`: `cwd` on `thread/start`, `thread/resume`, `thread/list` and the others (one server for
  every directory), `ephemeral` sessions, `model`/`permissionMode` when `thread/resume` opens a
  session, `thread/loaded/list` with `clients` and `waiting`, `server/shutdown`, `projectTrusted` and
  `workingDirectories` in the session state. See docs/zh/cli/daemon.md.
- Kernel: `Agent.setSessionName` (pi's `AgentSession.setSessionName`).

### Fixed (P58)
- In `tau serve`, a model switch in one session no longer moves the process's endpoint (another
  session's `/reload` would have picked it up); each client's later sessions start from what it switched to.
- The automatic session title could fork the session log when the next prompt arrived as it was
  written, ending that run with "Model context diverged from the session log" (seen on CI in
  `--mode rpc`); session names are written in turn with the agent's writes.
- Joining a running session that has no session file from `/resume` works.

### Changed (P57: the TUI and `--mode rpc` over tau's protocol)
- The TUI is a client of a session hub in its own process (as Codex's TUI is of its app-server):
  it no longer holds the agent, the extensions or the session file, and everything it does goes
  through `tau/1`. Behavior is unchanged; two TUIs can now be on one session (P58 makes the hub
  resident).
- `--mode rpc` is an adapter over the protocol; its commands and records are unchanged (docs/zh/cli/automation.md).
- A reload the session does by itself after moving into or out of a worktree is reported in the TUI.

### Added (P57)
- `tau/1`: native data for full clients (kernel messages, events and the session state), pi's
  JSON-mode records for clients that ask, session control (model and reasoning with their hooks,
  permission mode, names, labels, tools, entries, queues, import, fork, delete, checkpoints, background
  tasks), jobs one at a time (compaction, moves in the tree, `!` commands, reload, handoff) with
  `thread/task/started|ended`, the extensions' side of the screen as data (renderers, widgets, status
  items, diagnostics, commands, shortcuts, completion, markdown transformers), forms, timeouts and
  sign-in pages in dialogs, moving between sessions with the extensions handed over, `thread/closed`.
  Light clients now get the prompt of a turn as a `userMessage` item. See docs/zh/cli/daemon.md.

### Added (P56: one session, many clients — the first step)
- `@yophon/tau-protocol`: tau's client protocol `tau/1` (after Codex's app-server protocol: threads,
  turns, items; approvals and dialogs as requests to the clients, `serverRequest/resolved`), a
  JSON-RPC 2.0 peer, an in-process transport pair, line framing, and a typed `TauClient`.
- CLI: `tau serve [--listen stdio]` — the session hub: several clients on one session, replay after a
  `seq`, approvals to every client with the first answer counting (waiting while nobody is
  connected), queued and steered turns, interrupt. See docs/zh/cli/daemon.md.

### Added (P55: apply_patch, loop detection, checkpoints)
- Kernel: `apply_patch`, Codex's patch format (ported from codex-rs/apply-patch, Apache-2.0; Codex's
  scenarios pass), provided by `createCodingTools` but not active by default (`--tools +apply_patch`).
  Permissions, Edit rules and accept-edits check every file the patch names. `parsePatch`,
  `applyPatch`, `patchTargets` and friends are exported.
- `@yophon/tau-ext-loop-detection`: Gemini CLI's check (the same call five times in a row, or a short
  cycle repeated five times) stops the run, after one reminder. CLI setting `loopDetection` (default
  false), `/loop-detection on|off|status`.
- `@yophon/tau-ext-checkpoint`: files kept before write, edit or apply_patch first change them in a
  prompt, behind a `CheckpointBackend` interface (file backups now). CLI setting `checkpoints`
  (default true), `~/.tau/checkpoints/<session>` cleaned after 30 days; the TUI's `/rewind` restores
  the code, the conversation, or both.
- CREDITS.md lists the third-party code tau ports.

### Added (P54: protocols, fallback, prompt shim)
- `@yophon/tau-ext-provider-openai-responses`: a pure-Platform OpenAI Responses transport
  (reasoning effort per thinking level, `store: false` with encrypted reasoning replayed on the
  same model, message ids kept for replay). models.json `api: "openai-responses"`,
  `--provider openai-responses`. Not yet tested against the real endpoint.
- `@yophon/tau-ext-provider-google`: a pure-Platform Gemini API transport (thought summaries,
  thought signatures replayed, thinking levels on Gemini 3 and budgets on 2.5). models.json
  `api: "google-generative-ai"`, `--provider google` with `GEMINI_API_KEY`. Not yet tested
  against the real endpoint.
- Model fallback: `AgentOptions.fallback` and the kernel's `createFallbackChain`; once retries
  are spent, a run nothing has answered yet moves to the next model. CLI `--fallback-model`
  (repeatable), settings `fallbackModels`, `fallback.on` (rate_limit, overloaded, network,
  auth, billing) and `fallback.enabled`.
- Prompt shim: `withPromptToolShim(transport)` for models without native tool calling; models.json
  `toolCalling: "prompt"`, `TAU_TOOL_SHIM=1` for an ad-hoc endpoint.
- Kernel: `TextContent.textSignature` and `ToolCall.thoughtSignature` (pi), dropped for another
  model; `shortHash` exported.

### Added (P53: from yo-agent)
- CLI: `-r`/`--resume` opens the session picker when the TUI starts (command-line prompts go to
  the session picked); other modes refuse it. `--session` takes a file path, or an id or name of
  this directory's sessions.
- `/tasks`: a running background subagent shows its latest activity (tool calls, the end of each
  reply); ext-subagents reports it on the `subagents:task` channel (`BackgroundTask.recent`).
- `/cwd`.
- Kernel `continueAfterLength`: a reply cut off by the output cap (no tool calls) is continued
  with a hidden `continue_after_length` custom message; the CLI turns it on (`continueOnMaxTokens`,
  default true, 3 in a row). The kernel default stays 0 (pi).
- Kernel `summaryModel`: compaction, turn prefixes and branch summaries on another transport and
  model; the CLI reads `compaction.model` (a models.json model).
- Permission mode `ci`: what accept-edits allows runs, what would ask is denied without asking
  (yo-agent's ci, Claude Code's `dontAsk`, accepted in `defaultMode`).

### Changed (P53)
- Kernel: the pending message queue moved to `pending-queue.ts` (`QueueMode` still exported).

### Fixed (P53)
- The tui-p38 `/resume` rename test raced: it waited for text the rename prompt already showed.

### Added (P49: Claude Code)
- ext-subagents: agent frontmatter `effort`, `autoCompactWindow`,
  `disallowedTools`, `maxTurns`, `background` (`AgentDefinition.warnings`
  lists ignored values, `AGENT_EFFORTS`, `AUTO_COMPACT_WINDOW_RANGE`); the
  subagent tool's `effort` parameter; resumed runs keep their effort.
- kernel: `AgentSpawnOptions.contextWindow` (a narrower window for a child);
  `read` takes `allow_large` (up to the room left in the context, 256 KB
  when the window is unknown); `getContextUsage()` carries `reserveTokens`.
- CLI hooks: exec form (`args`), `shell: "powershell"` (and PowerShell on
  Windows without Git Bash), `onFailure: "block"`, `type: "http"` hooks with
  `headers` and `allowedEnvVars`. host-node: `NodeShell.exec({ argv })`,
  `bashAvailable()`.
- CLI: the TUI and REPL report their state over OSC 7501 (with `tui.title`);
  `TAU_DISABLE_FILE_MENTIONS=1` sends `@file` arguments as paths.

### Changed (P49)
- CLI TUI: Ctrl+C keeps the cleared draft aside instead of adding it to the
  history; ↑ in the empty input brings it back first.

### Changed (P48: pi 1.3 / 1.4)
- Reference re-pinned to pi v1.4.0 (D51). The extension surface is the same
  91 members; the ported MCP and OAuth code did not change in pi.
- kernel: summary requests (compaction, split-turn prefix, branch summaries)
  use the model's output limit when the host knows it
  (`OpenAICompatConfig.maxOutputTokens`, `SetModelOptions.maxOutputTokens`);
  unknown keeps the `reserveTokens` shares. `runCompaction` takes it as a
  6th argument, `generateBranchSummary` as `maxTokens`. CLI: models.json
  `maxTokens`, else on Anthropic the turns' default.
- kernel: thinking of another model is dropped instead of replayed as text
  (also in ext-provider-anthropic).
- kernel: the retry table follows pi 1.4 (status codes only as codes, gateway
  and transport failures); HTTP 413 counts as a context overflow.
- ext-provider-anthropic: thinking level `none` sends
  `thinking: {type: "disabled"}` on Claude Opus 5 and Haiku 5.5
  (`acceptsDisabledThinking`); `anthropicThinkingForLevel` takes the model.
- ext-codemode: `@earendil-works/pi-codemode` 1.4.0. Node workers are capped
  across sessions (2, `TAU_CODEMODE_MAX_WORKERS`); scripts wait up to 60 s for
  one (`CodemodeSandboxFactory.reserve`, `CodemodeSlot`,
  `CODEMODE_WORKER_WAIT_MS`).

### Added (P48)
- kernel: `ToolCall.argumentsError` and `parseToolCallArguments`: arguments
  that are not a JSON object fail before hooks and approval, with the text
  the model sent. `applyToolModifiers`.
- kernel: `Agent.setDefaultTools(names, modifiers)`: a resumed session's tools
  win over the host's default selection, with `+name`/`-name` applied to
  them; extension tools the session never added or removed are active.
- ext-mcp: `signInMcpServer` takes the server's `challenge` or probes it
  (`probeOAuthChallenge`); a 403 `insufficient_scope` reaches the auth
  provider like a 401 and the scope it asks for is added at the next sign-in
  (`McpOAuthState.requiredScope`); `McpOAuthAuthorizationRequiredError.challenge`.
  The official 2026-07-28 conformance suite passes all 32 scored client
  scenarios.
- host-node: `locatePowerShell`, `shellPathExists`.
- `scripts/smoke-tui-wsl.sh`: smoke-tui in WSL's own filesystem.

### Fixed (P48)
- kernel: `\u` not followed by four hex digits (`\usepackage`) lost the field.
- kernel: whitespace-only tool output went out as is; some endpoints reject it.
- kernel: reasoning and content in one delta put the thinking after the text.
- kernel: `/compact` instructions did not reach a split turn's prefix summary.
- ext-provider-anthropic: images in an error tool result were rejected; they
  now follow the turn's tool results with a caption.
- CLI: resuming with `--tools +name` (or `defaultTools` in settings) dropped
  the tools the session had enabled.
- CLI TUI: a second picker or prompt replaced the first, whose promise never
  settled; dialogs now stack.
- ext-resources: prompt templates dropped empty quoted arguments.
- host-node: PowerShell outside PATH and Microsoft Store aliases were not found.
- CLI TUI: `read` line ranges given as numeric strings were not shown.
- CLI: `--mode rpc` hung, then exited, when the project trust question came up
  at startup: stdin was only read once the loop ran.

### Added (P47)
- ext-mcp-http, ext-mcp: MCP 2026-07-28 next to the initialize handshake.
  `protocolNegotiation: "auto"` (the official SDK's versionNegotiation; the
  default stays `"legacy"`) sends `server/discover` first and falls back to
  `initialize` on anything that is not modern evidence; on stdio a silent
  server is legacy and one that exits on the probe is started again
  (`McpProbeExitedError`); the era is remembered per server for the run.
  Modern requests carry the `_meta` envelope; over HTTP they add
  `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name` (Base64 sentinel) and the
  `Mcp-Param-*` headers of `x-mcp-header` parameters, have no session, are
  cancelled by closing their stream and are reissued once when the stream
  breaks. `input_required` results are answered through the elicitation and
  roots handlers and retried with `inputResponses` and the `requestState`
  (10 rounds at most). `McpClient.listen()` opens `subscriptions/listen`;
  servers keep one open for list changes and reopen it when it drops. Tools
  with invalid `x-mcp-header` marks are left out and reported; `-32020`
  re-lists the tools before one retry. `MCP_ERROR_CODES`, `MCP_META` and the
  header helpers are exported.
- ext-mcp OAuth: client credentials are keyed by the authorization server
  that issued them (SEP-2352); a different one drops the client and its
  tokens and registers again, and a 401 challenge or a sign-in discovers the
  authorization server again.
- CLI: sessions, ACP and `tau mcp list --check` ask MCP servers for
  2026-07-28 first (Claude Code); `TAU_MCP_PROTOCOL_NEGOTIATION=legacy`
  keeps the handshake. `/mcp` and `tau mcp list --check` show the protocol
  version. The gateway keeps the handshake.

### Fixed (P47)
- ext-mcp-http: an SSE reply's reader cancel could reject unhandled once the
  request was aborted, ending `tau -p` with an unhandled rejection.
- ext-mcp-http: the first prompt's wait for connecting MCP servers left its
  10 s timer running, so `tau -p` with MCP servers stayed up to 10 s after
  finishing.

### Added (P46)
- ext-subagents: every subagent (foreground, background, each parallel or
  chain step) gets an agent ID `sub-N`, written at the end of its result,
  and an optional `name`. The `send_message {to, message, summary?}` tool
  (Claude Code's SendMessage) resumes a finished subagent in the background
  with its whole history, steers one running in the background, and refuses
  one you stopped in `/tasks`. Subagents are saved next to the session
  (`<session>/subagents/<id>.jsonl` and `.meta.json`) and can be continued
  after `--resume`. `isolation: "worktree"` (a step, or agent frontmatter)
  runs a subagent in a git worktree of its own through the host's
  `isolate(agentId, kept?)`: removed when it changed nothing, kept and
  named in the result otherwise, reopened when the subagent is resumed.
  `SUBAGENT_STOP_CHANNEL` lets the host stop one by ID or name.
- CLI: `enter_worktree {name?, path?}` and `exit_worktree {action,
  discard_changes?}` (Claude Code's EnterWorktree / ExitWorktree) move the
  session into a new or listed git worktree and back mid-conversation: file
  tools, shells, background commands, permissions, hooks and language servers
  at once; settings, AGENTS.md and extensions when the TUI's turn ends. A
  resumed session goes back to its worktree. `task_stop` also stops a
  background subagent by ID or name. `push_notification {message, status}`
  (Claude Code's PushNotification) sends a desktop notification from the TUI
  or REPL, unless you are at the terminal (focused, or a key in the last
  60 s; `TAU_DISABLE_NOTIFICATION_PRESENCE_CHECK=1` skips the check) or
  `tui.notify` is off.
- ext-mcp-http, ext-mcp: `wait_for_mcp_servers {servers?, timeout_seconds?}`
  waits for servers still connecting in the background (default 60 s, at
  most 300 s); registered while a server with directly exposed tools is
  connecting.
- kernel: `AgentSpawnOptions.onSpawn(handle)` (`steer`, `messages`),
  `capabilities` and `toolOverrides`, for a child with its own file system
  and tools. host-node: `moveTo(cwd)` on `NodeFileSystem`, `NodeShell` and
  `NodeBackgroundShell`.

### Changed (P46)
- kernel: the tool batch reads the working directory from the current file
  system, so accept-edits follows a session that moved.

### Fixed (P46)
- CLI REPL: the input ending at a prompt (Ctrl+D, Ctrl+C when idle, a closed
  pipe) quits cleanly instead of exiting with code 13 and an unsettled
  top-level await warning.

### Added (P45)
- New package `@yophon/tau-ext-lsp`: language servers per Claude Code's code
  intelligence. Servers come from Claude Code's `.lsp.json` format (strict,
  all or nothing per file); edits and writes reach the file's server, and
  the errors and warnings it reports since the edit go to the model as one
  `lsp_diagnostics` message at the end of the turn (waiting up to 5 s for a
  fresh publish, as opencode does) or with the next prompt; the read-only
  `lsp` tool (Claude Code's definition: goToDefinition, findReferences,
  hover, documentSymbol, workspaceSymbol, goToImplementation,
  prepareCallHierarchy, incomingCalls, outgoingCalls) exists while a server
  is configured; `/lsp` lists servers and their state. The entry is pure ES;
  `./node` starts servers (`.cmd` shims on Windows, PATH lookup that skips
  the working directory, tree kill).
- CLI: `~/.tau/lsp.json` and a trusted project's `.tau/lsp.json`, expanded
  like `mcp.json`; the TUI shows "Found N new diagnostic issues in M files"
  (Ctrl+O or a click opens it) and offers an installed but unconfigured
  server from Claude Code's twelve official language plugins once per session
  (Claude Code's recommendation dialog).
- kernel: `UiCapability.select` takes pi's dialog options (`signal`,
  `timeout`); the TUI closes the picker.

### Changed (P45)
- kernel: custom messages appended at boundaries (`turn_end`,
  `agent_before_settle`) are announced as `user_message` events. `Read(...)`
  permission rules apply to the `lsp` tool, and `filePath` counts as a path
  argument.

### Added (P44)
- ext-mcp-http, ext-mcp: MCP prompts become `/mcp__<server>__<prompt>`
  commands (Claude Code), re-listed on `prompts/list_changed`; `@server:uri`
  mentions are completed next to files and read and attached when a message is
  sent; elicitation (MCP 2025-11-25) in form and URL mode through the host's
  `elicit` handler (`elicitWithUi` is the dialog flow), including
  `notifications/elicitation/complete` and URLElicitationRequiredError; tool
  calls report progress through `onUpdate` and send `notifications/cancelled`
  when aborted. McpClient: `capabilities`, `setRequestHandler`,
  `onProgress`, `listPrompts`, `getPrompt`.
- kernel: `UiCapability.form` and `askFormStepByStep` (forms with validation);
  `UiCapability.addAutocompleteProvider` (pi); events `command_prompt`,
  `subagent_start`, `subagent_stop`; command results may carry images
  (`commandPromptContent`); `RegisteredCommand.source`.
- CLI: session-scoped scheduled tasks per Claude Code — tools `cron_create`,
  `cron_list`, `cron_delete`, `/loop` on an interval or self-paced with
  `schedule_wakeup`, `loop.md`, kept in the session for `--resume`,
  `TAU_DISABLE_CRON=1`; the `monitor` tool streams a background command's
  stdout lines to the model; `/tasks` lists both. Hook events
  `PostToolUseFailure`, `PostToolBatch`, `UserPromptExpansion`,
  `SubagentStart`, `SubagentStop`, `StopFailure`, `PostCompact`,
  `PreModelSwitch`, `PostModelSwitch`, `DirectoryAdded`,
  `InstructionsLoaded`, `Elicitation`, `ElicitationResult`; the TUI form
  dialog. host-node: `NodeBackgroundShell.start` option `onStdout`.

### Changed (P44)
- CLI: hook matchers apply to every event that has them (Claude Code), not only
  the tool events; `PostToolUse` fires after successful calls only (failures go
  to `PostToolUseFailure`); `SessionEnd` reasons are `clear`, `resume`,
  `prompt_input_exit` and `other`, and `SessionStart` sources `startup`,
  `resume`, `clear` and `compact`. Bash permission rules also apply to
  `monitor`. The gateway keeps its previous hook behavior.
- kernel: an extension registering a command name again replaces its own
  command (pi) instead of adding a `:2` copy.

### Fixed (P44)
- CLI: `PermissionRequest` hooks with a matcher never ran.

### Added (P43)
- ext-mcp-http, ext-mcp: MCP resource tools `list_mcp_resources`,
  `list_mcp_resource_templates` and `read_mcp_resource` (pi 1.2; the names
  Codex and opencode use), registered once a server offers resources, read
  only (low risk). `/mcp` and `tau mcp list --check` mark servers with
  resources.
- ext-mcp-http: MCP protocol 2025-11-25, also accepting 2025-06-18,
  2025-03-26 and 2024-11-05 (pi); a server choosing another version is
  disconnected. SSE streams that drop before their response arrives are resumed
  with `Last-Event-ID`, after the server's `retry` delay (pi). Option
  `roots`, answered to `roots/list`; the CLI gives the working directory.
- kernel: `AgentOptions.imageProcessor`: images tools return are converted
  and shrunk before they are logged (pi `normalizeToolResultImages`, also
  exported); the CLI passes its image processor. `decodeBase64`;
  `SseParser` options `onId`/`onRetry`; `Agent.provider`;
  `sendUserMessage(content, { expandPromptTemplates })` (pi 0.84.2) runs the
  extension command, skill or prompt template the text names.
- CLI: commands the bash and PowerShell tools run get `TAU_SESSION_ID`,
  `TAU_SESSION_FILE`, `TAU_SESSION_PROVIDER`, `TAU_SESSION_MODEL` and
  `TAU_SESSION_REASONING_LEVEL` (pi's `PI_*`; `TAU_PROVIDER` and
  `TAU_MODEL` already configure tau), and tau sets `AI_AGENT=tau` and
  `TAU_CODING_AGENT=true` for its child processes. host-node:
  `NodeShell`/`NodeBackgroundShell` option `commandEnv`.

### Changed (P43)
- ext-mcp-http: MCP images reach the model as images instead of placeholder
  text (pi); binary resources are saved to temp files where the host can (the
  Node extension does) and named by path; embedded text resources and resource
  links read as pi writes them; `structuredContent` may be any JSON value.
  Servers without the `tools` capability are no longer asked for
  `tools/list`. `toolOutput` is replaced by `convertMcpResult` and
  `limitMcpContent`.

### Changed (P42)
- kernel: long sessions stay fast. A write that extends the current branch
  extends the projection, path and usage in place instead of rebuilding them;
  the per-request transcript check compares messages by identity instead of
  serializing the whole log (30,000 entries: a ten-tool turn 831 → 37 ms).
- kernel: `JsonlSessionRepo.list()` reads each file line by line for its list
  entry, ten files at a time (pi), instead of loading every session (30,000
  entries: 131 → 37 ms a file). The entries are the same.
- CLI: the full-screen view renders the conversation and builds the search
  corpus in short slices while idle, so scrolling to the top and the first
  Ctrl+F of a resumed 30,000-entry session take about 40 ms (2.1 s and 1.5 s
  before). Wrapping is faster (same rows as wrap-ansi), and `/tree` caches its
  rows and filters (a keystroke in its search: about 30 → 11 ms).

### Added (P41)
- CLI: skills and prompt templates are built in (pi): `~/.tau/skills`,
  `~/.agents/skills` and `~/.tau/prompts` work without an import file; a
  trusted project's `.tau/skills`, `.pi/skills` and every `.agents/skills`
  from the working directory up to the repository root (the Agent Skills
  locations), and its `.tau/prompts`, `.pi/prompts`. If you wrote a
  `~/.tau/extensions` file importing `@yophon/tau-ext-resources`, you can
  delete it (it now does nothing); paths you passed to
  `createResourcesExtension(...)` belong in settings `skills` / `prompts`.
- CLI: settings `enableSkillCommands` (pi): `false` keeps `/skill:name` out of
  the menu and `/help`; typing it still works. kernel:
  `RegisteredCommand.hidden`.
- CLI: pi's resource flags: `-e`/`--extension`, `-ne`/`--no-extensions`,
  `--no-mcp`, `--skill`, `-ns`/`--no-skills`, `--prompt-template`,
  `-np`/`--no-prompt-templates`, `--append-system-prompt` (repeatable),
  `--system-prompt` (`-s`/`--system` stay), both taking text or a file, and
  `-v`/`--version`.
- CLI: `SYSTEM.md` replaces the system prompt and `APPEND_SYSTEM.md` adds to
  it, from `~/.tau/` or a trusted project's `.tau/` (the project's wins); the
  flags override them (pi).

### Changed (P41)
- ext-resources: skills load as in pi 1.2: a directory with `SKILL.md` is one
  skill and the search stops there; dot directories and `node_modules` are
  skipped; a standalone `.md` file is a skill only at the top of a skills
  directory; when two skills share a name the first one found is kept and the
  later one reported (it used to replace the first); prompt templates likewise.
  Explicit paths may be a single `.md` file; missing ones are reported.
  Options `defaultSkillPaths`, `configuredSkillPaths`, `noSkills`,
  `skillCommands` (and the prompt counterparts) let a host choose; a second
  copy in one registry does nothing.
- CLI: a project's `.agents/skills` (also in parent directories, except your
  own `~/.agents/skills`) and its `.tau/SYSTEM.md` / `.tau/APPEND_SYSTEM.md`
  need project trust; a project already trusted that has them is asked again.

### Added (P40)
- CLI: `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` (either case) and
  settings.json `httpProxy` now apply to every request: model calls,
  `web_fetch`, `web_search`, MCP and OAuth (pi's undici dispatcher; Claude Code
  and Codex read the same variables). `httpIdleTimeoutMs` (default 5 minutes,
  0 = none) bounds the wait for headers and body chunks. New dependency
  `undici` 8.10.2 (pi's version). The gateway is unchanged.
- CLI/kernel: a `powershell` tool on Windows, on by default when PowerShell is
  installed (Claude Code; pi's tool): `pwsh.exe`, else `powershell.exe`, with
  pi's arguments and UTF-8 output; timeouts, `run_in_background`, Ctrl+B and
  `/tasks` as for bash. Turn it off with `--tools -powershell` or
  `"defaultTools": ["-powershell"]`. Permission rules `PowerShell(...)` follow
  Claude Code: bash's pattern shape, aliases resolved to cmdlets (`gci` →
  `Get-ChildItem`), case ignored, compound commands split at `|` `;` `&&`
  `||`; a command with `$(...)`, a script block or `&` is never allowed by a
  rule. A Bash deny rule turns the tool off unless some rule names PowerShell.
  kernel: `createCodingTools({ powershell })`, `parsePowerShellCommand`,
  `canonicalPowerShellCommand`, `powerShellPatternMatches`; host-node:
  `NodeShell` options `interpreter`, `shellPath`, `commandPrefix`,
  `findPowerShell`, `shellInvocation`, `NodeBackgroundShell.forPowerShell()`
  and `setShellOptions`.
- CLI: settings.json `shellPath` (the bash to use) and `shellCommandPrefix`
  (put before every bash and `!` command), as in pi.
- CLI: more of pi's settings keys: `defaultTools` (`--tools` changes it),
  `compaction.*`, `branchSummary.reserveTokens`, `branchSummary.skipPrompt`,
  `retry.*`, `steeringMode`, `followUpMode`, `treeFilterMode`,
  `externalEditor`, `sessionDir` (and `--session-dir`), `extensions`,
  `skills`, `prompts`, `images.autoResize`, `images.blockImages`. Every key
  is listed in docs/zh/cli/settings.md. kernel: `AgentOptions.branchSummary`;
  host-node: `NodeImageProcessor({ autoResize })`.
- kernel: pi's `before_provider_request` (may replace the request body),
  `after_provider_response` and `provider_stream_event` on every provider call
  (`TransportRequest.onPayload` / `onResponse` / `onStreamEvent`, declared by
  `supportsProviderEvents`; the OpenAI-compatible and Anthropic transports
  have them), `ui_prompt_start` / `ui_prompt_end` around an extension's
  prompts, and `registerMarkdownTransformer` (applied by the TUI).
- kernel: overflow recovery (pi): a request that fails because the context
  overflowed is left out, the session is compacted with reason `overflow` and
  the turn runs again, once until a request goes through; a second overflow
  ends with pi's message. Compaction events carry `willRetry`; the
  `compaction` event carries its reason.
- kernel: `session_before_tree`'s preparation carries `userWantsSummary`,
  `replaceInstructions` and `label`; handlers may change the last two, and
  `Agent.navigateTo` takes them. The label goes on the branch summary entry.

### Changed (P40)
- CLI: a trusted project's `.tau/settings.json` applies on top of the user's
  for every key except those read before the trust question (network, TUI,
  startup model, worktree) and the user's own (search key, `shell.envAllow`,
  `audit.details`), as in pi. `session.autoTitle`, `session.dirtyRepoGuard`,
  `askUser.wait` and `maxTurnsPerPrompt` follow the layers too.

### Fixed (P40)
- host-node: on Windows, background commands that run Git Bash builtins or
  MSYS programs (`echo`, `ls`, `grep`) exited 1 with no output: their output
  file was opened for appending only.
- CLI tests: the P39 session tree test no longer depends on today's date.

### Added (P39)
- CLI TUI: `/diff` shows the uncommitted changes (against HEAD, staged ones
  too) and every untracked file, in the transcript and never to the model
  (Codex's /diff).
- CLI TUI: `/btw <question>` asks a side question about the conversation, also
  while the agent works: no tools, not added to the conversation or the
  session log, answered in an overlay above the input (Space/Enter/Esc close,
  ↑↓ scroll, Shift+←→ or `[` `]` step between answers, `c` copies, `x` clears
  the earlier ones; `/btw` alone reopens it). The newest 20 earlier exchanges
  go along (Claude Code). kernel: `Agent.askAside` sends it with the same
  prefix as the next request; its usage is logged as a `usage` entry.
- CLI TUI: Ctrl+B moves the bash command the model is running in the
  foreground to the background; a command that reaches its timeout moves
  there too instead of being stopped (a `sleep` is still stopped). Either way
  it becomes a background task with an output file that starts with what it
  printed so far, and its end is reported as before (Claude Code). kernel:
  `BackgroundShell.run`/`moveToBackground` (optional), `ForegroundOutcome`,
  `backgroundMovedText`; host-node: `NodeBackgroundShell.run`,
  `moveToBackground`, `foregroundCount`, `moveOnTimeout`. The gateway keeps
  stopping commands at their timeout.
- CLI TUI: `~/.tau/keybindings.json` changes keys, in pi's format and action
  names (`{ "tui.editor.cursorLineStart": ["home", "ctrl+a"] }`; tau's own
  actions are `app.permissionMode.cycle`, `app.history.search`, `app.redraw`,
  `app.task.background`). A user entry replaces that action's defaults; a key
  given two actions and mistakes are reported; read at start and on
  `/reload`. `/keybindings` creates the file with every action and opens it
  in your editor; `/hotkeys`, the `?` panel and the hint line show the keys in
  force.
- kernel: `Agent.setLabel(entryId, label)`.

### Changed (P39)
- CLI TUI: `/tree` (and Esc twice) is pi's tree selector: every entry with its
  branches drawn, the current branch first and marked •, tool results as one
  line (`[read: path]`), five filters (Ctrl+D/T/U/L/A, Ctrl+O cycles),
  folding (Ctrl+←/→), typing to search, Shift+L to label an entry, Shift+T for
  label times, Ctrl+X to copy one. It opens at the current leaf. Extension
  entry renderers no longer apply inside it (pi shows `[type]: text`).
- CLI: memory writes have no size limit any more; the prompt loads the first
  200 lines or 25 KB of USER.md and MEMORY.md, and a write that nears or passes
  that reminds the model to tidy up (Claude Code's auto memory).
  `memory_read` and `/memory` show lines and size.

### Fixed (P38 review)
- kernel: the edit diff drops CRLF files' carriage returns (full screen showed
  their rows blank) and treats a final newline as diffLines does (no phantom
  `-3 ` or `+4 ` line).
- CLI TUI: text written before a streamed tool call shows once; reads in
  separate responses join one group again; a reasoning run split into
  paragraphs opens, shuts and is timed as one, and inline Ctrl+T rewrites the
  history with it. The caret mark is an OSC 8 link (zero-width characters
  took a cell each and pushed the input box's right border out); rows with a
  link whose URL has `+ , '` or CJK in it measure right (our own escape
  stripper), and a bare URL ends at CJK punctuation. Kitty key flags are pushed
  after entering the alternate screen (one flag stack per screen), so
  Shift+Enter works in full screen in kitty-protocol terminals; Ctrl+J under
  kitty keys is a newline. A paste Windows Terminal sends as key events
  survives being cut across reads. Word keys move by CJK word and over a paste
  marker whole (pi's segmenter); sending clears the undo stack. Prompts take
  the task slot before anything is awaited (a queued `/init` then `/follow`
  ran two turns at once); a follow-up queued after a waiting command runs
  after it; ↑ takes waiting commands back one at a time; extension commands
  run at once as in pi (`/tasks` mid-turn); `/follow` waits during a
  compaction; Tab in an open question answers it. Extensions' `ui.editor`
  hands the terminal over as Ctrl+G does. Full-screen Ctrl+L and coming back
  from an editor repaint even when the frame is unchanged; inline, clearing the
  screen (`/clear`, `/resume`, `/tree`) empties Ink's copy of the old history.
  `/tree` keeps a draft typed meanwhile after the message it puts back;
  restored sessions word provider errors as the live view does; `/resume `
  completions are fetched again after a send.

### Changed (P38d)
- CLI TUI: grapheme widths are measured once (Ctrl+F over 7,500 Chinese rows:
  2.5 s → 0.14 s; input layout of 2,000 CJK characters 5.6 → 0.3 ms). Full
  screen writes only the rows that changed (pi's alt-screen renderer; a spinner
  tick 5,168 → 67 bytes), repainting all after a resize, a hand-over or Ctrl+L.
  Text still streaming is highlighted once it finishes (a 1,000-line open code
  block 107 → 7 ms a frame); a running command's preview takes its tail from
  the end (100k lines 8 → 2 ms); the completion is computed once per input.
  Inline, Ink's copy of the history is emptied before a redraw and the live
  area stays shorter than the screen.

### Changed (P38c)
- kernel: `navigateTo` to a user or custom message moves the leaf to its
  parent and returns the message as `editorText` (pi navigateTree; before,
  tau moved to the message itself).
- CLI TUI: `/tree` (and Esc twice) opens at the newest message, asks pi's
  "Summarize branch?" (no summary first) and puts the message back in the input
  box to edit and send again. `/resume` marks the current session, tells same
  titles apart, renames with Ctrl+R and deletes with Ctrl+D (pi). `/clear` (also
  `/reset`) starts a new session as in Claude Code; Ctrl+L redraws. One Esc
  denies an approval; Ctrl+O shows its whole diff or command; an extension's
  question numbers its options. Slash commands typed while a turn works wait for
  it ("after this turn"), except the ones that only show something. `?` on an
  empty input lists the shortcuts. The REPL's `/tree` shows a message's text
  after going back before it.
- smoke-tui passes `CI` on to tau (the tmux server's environment lacked it, so
  an Ink-loads-too-early bug only showed on CI).

### Added (P38b)
- kernel: the edit tool's result carries pi's `details.diff` (numbered lines,
  context, `...`) and `firstChangedLine` (`editDiff`). Transports stream a
  call's arguments as `tool_call_delta` (OpenAI-compatible and Anthropic); the
  agent passes it on as an AgentEvent and to `message_update` (pi
  toolcall_delta).

### Changed (P38b)
- CLI TUI: an edit shows its diff without expanding (file line numbers, the
  changed words highlighted); a write shows its first ten lines, highlighted
  (highlight.js 10.7.3, pi's languages); a call shows while the model writes
  its arguments. Reasoning folds into "Thought for Ns" (click or Ctrl+T to
  read; `tui.showReasoning`). Consecutive read/grep/find/ls calls show as one
  line ("Read 3 files, searched for 2 patterns"). Wrapped markdown keeps its
  code bar, quote bar and list indent; code blocks are highlighted; table cells
  keep inline styles. Retries update the activity line instead of adding
  lines; errors show their message, not the JSON body. Expanded tool output is
  whole; an interrupted command keeps what it printed. Selecting copies the
  source text (no bars or bullets, soft wraps joined); `/copy [N]` can copy one
  code block. Links are OSC 8 hyperlinks where the terminal supports them and
  open on a click; right-click pastes in full screen on Windows. The activity
  line counts tokens and says when it waits for an approval; a turn ends with
  "Worked for 12s · ↑… ↓…". Toggles flash on the hint line. Fixed: full screen
  lost the boxes' right border; PgDn stopped one row short. A scrollbar shows
  while scrolled. The header no longer repeats the status line; the full-screen
  tip shows on the first three starts; exiting prints how to resume.

### Changed (P38a)
- CLI TUI: tau reads keys itself (pi's StdinBuffer splitting and parseKey);
  Ink only keeps the terminal in raw mode. Several keys in one read all count
  (tech debt #21). Windows Terminal: Home/End, Delete (forward), Ctrl+←/→,
  Ctrl+Backspace, Alt+Backspace, Alt+D work; win32-input-mode is turned on
  (Claude Code) so Shift+Enter is a newline; elsewhere kitty keyboard flags
  are requested (pi). `TAU_KEYBOARD=legacy` turns both off.
- CLI TUI: while working, Tab queues a follow-up (Codex; Windows Terminal
  takes Alt+Enter for full screen); idle, Tab completes a path. Ctrl+C on a
  draft clears it into history (Claude Code); Ctrl+D on an empty input exits.
  Enter on a highlighted command or argument runs it in one step.
- CLI TUI: undo (Ctrl+Z on Windows, Ctrl+- elsewhere) and a kill ring
  (Ctrl+Y, Alt+Y) after pi; Ctrl+Z suspends outside Windows. ↑ keeps the draft
  for the way back and moves inside a wrapped prompt first; a prompt in the
  input box puts the draft aside. Ctrl+R searches the prompt history; pickers
  filter as you type. Long one-line pastes fold; paste markers delete whole;
  Ctrl+G (also while working) gets the pasted text. `@` lists files again
  for each completion, offers directories and quotes paths with spaces. In
  full screen the terminal cursor sits at the caret (input methods).

### Added (P37)
- kernel: Claude Code permission rules (`parsePermissionRule`,
  `matchPermissionRules`, `parseShellCommand`, `canonicalPath`):
  bash patterns over compound and nested commands, gitignore-style paths
  (Windows spellings folded), `domain:`, MCP names, parameter rules.
  `createDefaultPolicy` takes `rules`, `workingDirectories` and `home`;
  `PolicyDecision.rule`/`protectedPath`; `ToolPolicy.deniesTool` takes a
  wholly denied tool off the wire; `ToolPolicyCall.toolCallId`.
- kernel: `SessionRepo.create({ parentSession })` (pi newSession);
  `loadProjectContextFiles` takes `skip`.
- CLI: `permissions.allow/ask/deny/additionalDirectories/defaultMode` in
  ~/.tau/settings.json, .tau/settings.json (allow after trust) and the new
  .tau/settings.local.json; `--allowed-tools`, `--disallowed-tools`,
  `--add-dir`, `/add-dir`, `/permissions`. "Always allow" saves a project
  rule (`Bash(npm test *)`, `WebFetch(domain:…)`, MCP names) or, for edits,
  switches the session to accept-edits. Audit sources `rule_allow`,
  `rule_deny`. See docs/zh/cli/permissions.md.
- CLI: `/handoff <goal>` (pi): a prompt carrying what matters into a new
  session, left in the input box; `/session` shows the parent.
- CLI TUI: Esc twice on an empty input opens `/tree`
  (`tui.doubleEscapeAction`: tree, fork, none); Esc on a draft keeps it in
  history; optional uncommitted-changes question before switching sessions
  (`session.dirtyRepoGuard`, pi's dirty-repo-guard).
- CLI TUI: custom status line (Claude Code `statusLine`), `/statusline`.
  See docs/zh/cli/statusline.md.
- CLI: `tau --worktree [name]` (Claude Code): worktree and branch under
  .tau/worktrees, `worktree.baseRef`, `.worktreeinclude`,
  `worktree.symlinkDirectories`, cleanup on exit. See docs/zh/cli/worktrees.md.

### Changed (P37)
- CLI: `~/.tau/permissions.json` is migrated to permission rules on first
  start (`bash` entries become `allow: ["Bash"]`) and renamed
  `permissions.json.migrated`; "always allow" no longer writes it.
- kernel: a hook's `permissionDecision: "allow"` no longer skips an ask
  rule (Claude Code).
- kernel: accept-edits no longer lets `..` in an absolute path leave the
  working directory; Git Bash, WSL and Cygwin spellings of the working
  directory count as inside it.
- CLI: `.tau/mcp.json` now goes through the project trust gate (it was
  silently ignored); trusted projects that have one are asked once more.
- CLI: `.tau/settings.json` and `.tau/settings.local.json` are protected
  paths (writes always ask).
- CLI TUI: the branch shows in linked worktrees and repository
  subdirectories; two Escs arriving in one chunk count as two.
- CLI: project memory is shared by all worktrees of a repository.

### Added (P36)
- kernel: `bash` takes `run_in_background` (and `description`) when the
  host provides a `BackgroundShell`: it returns at once with a task ID and
  an output file the model reads with `read`. New `task_stop` tool.
  `createCodingTools` takes `background` and `images` capabilities and a
  `supportsImages` option.
- kernel: `read` sends images through the host's `ImageProcessor` (pi's
  limits: 2000x2000, 4.5 MB of base64; BMP becomes PNG), says when the
  current model takes no images (pi's note), and forgives a leading `@` and
  quotes around the path.
- kernel: `api.events` — pi's event bus between extensions.
- host-node: `NodeBackgroundShell` (output straight to a file, whole
  process tree stopped, everything stopped when the process exits) and
  `NodeImageProcessor` (pi's photon pipeline in a worker;
  `@silvia-odwyer/photon-node` 0.3.4).
- CLI: when a background command ends on its own, the model gets a message
  with its exit code and the last lines of output. `/tasks` lists
  background commands and subagents, shows output and stops commands; a line
  above the input box counts running commands. Background commands end when
  tau exits. Gateway: a conversation with running commands is not unloaded
  while idle; owners have `/tasks` in chat (also while a run is going).
- CLI: `@file` arguments and messages on the command line (pi):
  `tau @shot.png "what is wrong here?"`, `tau -p "why?" @log.txt`. Text files
  go into the first message, images are attached to it.
- CLI TUI: Alt+V (or Ctrl+V where the terminal passes it on) pastes from the
  clipboard as pi does: copied files as their paths, an image saved to a
  temporary file as its path (the model reads it), else the text.
- RPC: `list_background_tasks`, `stop_background_task`.
- ext-subagents: background subagents are reported on the
  `subagents:task` event channel; `tasksCommand: false` leaves `/tasks` to
  the host.
- gateway: `Conversation.busy()`; the `tasks` conversation command.

### Changed (P36)
- kernel: on OpenAI-compatible endpoints, images in tool results go in a
  user message right after the results (pi) instead of becoming
  "[image omitted]".
- CLI: a model from models.json without `input` is treated as text-only on
  the wire, as in pi (its images become a placeholder); add
  `"input": ["text", "image"]` for models that take images. Before, only the
  gateway read `input`.
- CLI: words on the command line that are not options are messages to send
  (pi); before they were rejected as unexpected arguments.

### Added (P35)
- CLI: `ask_user` tool — the model asks one or more questions, each with
  options (single or multiple choice), and the user can always answer in
  their own words. By default the model does not wait: the tool returns at
  once, the question stays open, and the answer arrives later as a
  "[Answer qN]" message (steered into a running turn, or starting a new
  one). settings.json `askUser.wait: true` makes it wait. TUI: a picker
  (multi-select lists check with Space or a click); Esc puts a question
  aside, a line above the input box shows it, Ctrl+Q or a click reopens it.
  Gateway: a numbered chat message; reply with numbers or text. RPC: the new
  `multiselect` UI request. ACP: the editor's permission buttons. Not
  offered where nobody can answer (`-p`, json mode, gateway schedules).
- CLI: user hooks — shell commands in settings.json `hooks` in Claude
  Code's format (PreToolUse, PermissionRequest, PostToolUse,
  UserPromptSubmit, Stop, SessionStart, SessionEnd, PreCompact,
  Notification): event JSON on stdin, exit 2 blocks, stdout JSON can approve
  (`permissionDecision`), rewrite arguments (`updatedInput`) or add context;
  `async` hooks run in the background. The trusted project's
  `.tau/settings.json` counts too. `/hooks` lists them. See docs/zh/cli/hooks.md.
- kernel: `ToolCallEventResult.permission` (`"allow"` skips the approval
  where the policy would ask, `"ask"` asks where it would allow; the
  policy's own denials stand); `UiCapability.selectMany`;
  `RegisteredWidget.onClick`.
- gateway: `ChatQuestions` (a conversation's UI in chat),
  `ConversationHooks.ui`, `GatewayOptions.questions`.
- host-node: `NodeShell.exec` takes `input` for the command's stdin.

### Fixed (P35)
- host-node: commands routed to cmd.exe on Windows lost their quotes (Node
  escaped them as \" which cmd does not read): `node "C:/x.mjs"` failed.

### Added (P34)
- CLI TUI, full screen: Ctrl+F (or `/search`) searches the whole
  conversation (pi's matching: case-insensitive, across wrapped rows),
  Enter/↓ and ↑ step through matches; drag, double-click and triple-click
  select text, a word or a line and copy it on release (OSC 52 when no
  clipboard tool); a click on a tool's title row opens or shuts just that
  block; Ctrl+↑/Ctrl+↓ jump between the messages you sent; clicks choose in
  the completion menu, pickers and the approval panel.
- CLI TUI: the terminal title spins while a run works and Windows Terminal
  shows tab progress; with the window in the background a finished run or a
  waiting approval sends a desktop notification (Windows toast under
  Windows Terminal, OSC 99 for Kitty, OSC 777 elsewhere). `tui.notify`
  (`"auto"`/`"off"`) and `tui.title` in settings.json.
- CLI: sessions get a title from the model after their first turn (TUI and
  REPL; `session.autoTitle`, `TAU_AUTO_TITLE=0`); `/resume` lists
  sessions by title (else their first message), how long ago and how many
  messages, and `/resume <text>` matches titles.
- kernel: `SessionMetadata.firstMessage` and `messageCount` (pi's
  SessionInfo fields); `Agent.completeText()` for a one-off request with the
  current model that is not recorded in the session.

### Changed (P34)
- kernel: `maxTurnsPerPrompt` has no default cap (was 50: a long task ended
  with "Prompt exceeded 50 turns without completing"); pi, Claude Code and
  Codex do not cap a prompt either. The CLI applies `maxTurnsPerPrompt`
  from settings.json when set.
- kernel: a bash command stopped by its timeout returns what it printed
  (the end of it) and says to run it again with a larger `timeoutSeconds`;
  the tool description mentions `timeoutSeconds` for long builds and tests.
- ext-provider-anthropic: without a configured `maxTokens` the output cap
  is 32k for Claude 3.7 and Claude 4 or later (was 8192 for every model, so
  writing a large file in one tool call got cut off); other models keep 8192.
- CLI TUI: the completion menu and pickers list every item and scroll
  (PgUp/PgDn, Home/End, the wheel) instead of stopping at eight.
- CLI TUI: mouse and focus reports are taken from stdin before Ink parses
  keys (both views).

### Fixed (P34)
- CLI TUI: tool output with tabs (read's numbered lines) lost its last
  character on every line; tabs are expanded to spaces.

### Changed (P33)
- CLI: the TUI runs full screen by default: the alternate screen with
  auto-wrap off (narrowing the window clips, then redraws at the new width,
  so no ghost copies of the input box), its own scrollable transcript (mouse
  wheel, PgUp/PgDn, Ctrl+Home/Ctrl+End; follows the end, "N more lines below"
  when scrolled up; Shift+drag for the terminal's own selection), every frame
  one synchronized write, and the conversation written back to the main
  screen on exit (also on SIGTERM/SIGHUP). `--inline`/`--fullscreen`,
  `TAU_TUI_MODE`, `tui.mode` in `~/.tau/settings.json` and `/settings` →
  Screen choose; inline is the P25 view.
- CLI: blocks render as terminal rows (`render/lines.ts`) in both views, the
  same rows Ink drew, with a port of wrap-ansi for Ink's mode
  (`render/wrap.ts`, byte-identical, over 20× faster).

### Fixed (P33)
- CLI: full screen no longer flashes a blank screen now and then while the
  window is resized. Every frame paints the whole screen from the corner in
  one synchronized write (nothing is cleared first), a resize draws its
  frame at once instead of after Ink's render throttle, and the view takes
  its height from the same layout pass as the bottom area.
- CLI: Ink's cursor show/hide writes to stderr no longer show up as warning
  notices in the TUI.
- CLI: leaving the TUI no longer ends the process with exit code 13 (an
  unsettled top-level await since P25: Ink's `waitUntilExit()` was taken
  after `unmount()` and never settled), which also skipped turning
  bracketed paste off and restoring the console.

### Added (P32c)
- CLI: an audit ledger in `~/.tau/audit/YYYY-MM-DD.jsonl` (kept 30 days),
  written by every mode and the gateway: each run's start and end (host,
  trigger, model, tokens, cost from models.json prices, status, session
  file), each tool call (risk, masked argument summary, who decided:
  mode, user_once/user_session/user_reject, chat_owner with the owner,
  chat_reject, timeout, non_owner, policy_deny, hook, no_approver) and each
  gateway message. `tau audit` with filters and `--json`; `/runs` in chat;
  today's totals in `tau gateway status`, `/status` and `/schedules`.
  `audit.details: "none"` in settings drops the argument summaries.
- gateway: `ConversationInput.runId`/`trigger`, `ConversationHooks.decidedBy`,
  `GatewayOptions.onOutbound`/`audit`; `OutboundReply` text may carry
  `notice` (the gateway's own messages).

### Added (P32b)
- CLI: `tau credentials set|list|remove|audit` and `${cred:<name>}` references
  in `~/.tau/models.json`, `~/.tau/mcp.json` and the gateway's channel
  sections (`~/.tau/credentials.json`, 0600).
- CLI: connectors from `~/.tau/mcp.json` and a trusted project's
  `.tau/mcp.json` (pi's format) in every mode; the gateway loads them in the
  owner's conversations only, ACP merges them with the editor's servers.
  `toolRisk` (user file only) declares risk by tool name pattern. A project
  file cannot reference credentials or secret-looking variables. `tau mcp
  list [--check]`.
- OAuth for MCP servers (`"auth": "oauth"`): `tau mcp login|logout <server>`,
  tokens in `~/.tau/mcp-auth.json`, refreshed on expiry or a 401. The flow is
  ported from pi-mcp 1.2 into ext-mcp; ext-mcp-http's HTTP transport takes an
  `auth` token provider.
- Secrets stay away from the model (not a security boundary): the bash tool
  and stdio MCP servers get the environment without secret-looking variables
  (`shell.envAllow` in settings keeps some), a built-in guard blocks reads of
  tau's credential files, and known secrets are masked in tool results.

### Fixed
- TUI: changing the terminal width left copies of the input box (and other
  pieces of the last frame) on screen, because the terminal re-wraps what is
  shown and Ink erases by line count. The TUI now takes over Ink's resize
  handling (pi-tui's approach): on a width change it clears and writes the
  conversation again at the new width in one synchronized-output frame (DEC
  2026), so neither the leftover pieces nor a blank screen show; height
  changes still go to Ink. New smoke-tui scenario `resize`.

### Fixed (P32a)
- gateway: a non-owner's conversation carried the owner's project memory in
  its prompt. Each guest now has only their own memory file.

### Changed (P32a)
- CLI memory is layered: `~/.tau/memory/USER.md` (about you, every project),
  the project's `MEMORY.md` (now an index) plus topic files in
  `memory/<topic>.md`, and a gateway guest's own `USER.md`. Files have size
  limits (2000 / 4000 / 20 000 characters); a full file makes the model merge
  entries. The memory in the prompt is taken when a session starts and stays
  the same for that session. `memory_write` takes `target` (`user` or
  `project`) and an optional `topic`, and is low risk now (no approval). New
  tools `memory_edit`, `memory_read`, `session_search` and `session_read`
  (keyword search over your own earlier sessions), so exact tool lists grow by
  four. `/remember !fact` and `#!fact` save memory about you; `/memory` shows
  all layers, `/memory edit|clear [user|project|<topic>]`.

### Added (P31)
- gateway: schedules and goals. In the owner's chat the model gets
  `schedule_create`/`schedule_list`/`schedule_cancel` and
  `goal_create`/`goal_update`/`goal_list`: one-off reminders (`at` or `in`),
  recurring tasks (5-field cron, at least 5 minutes apart) and goals whose
  schedules end when the goal is done. The gateway confirms each new schedule
  with the stored time, fires due ones into their conversation as a message,
  sends a missed one-off late with a note and skips a missed recurring firing,
  drops a recurring task's bare `[静默]` reply, and sends no tool progress for
  a scheduled run. `/schedules`, `/goals`, `tau gateway schedules [cancel <id>]`,
  `tau gateway goals`; `config.json` `timeZone`; a schedules line in
  `tau gateway status`. Every gateway turn starts with the current time.
- CLI: `openWorkspace` takes host `extensions` (added after the built-ins,
  kept across `/reload`).

### ⚠ Breaking
- CLI (P28): when `~/.tau/models.json` has a usable model, it decides the
  endpoint, key and model; `TAU_BASE_URL`, `TAU_MODEL`, `TAU_API_KEY` and the
  `OPENAI_*`/`ANTHROPIC_*` variables only apply without one. `-b`/`-k`/
  `--provider` still run an ad-hoc endpoint. The CLI also declares `web_fetch`
  by default (a new built-in extension), so exact tool lists grow by one.
- ext-subagents (P26b): the tool is `subagent` (was `task`) with pi's
  parameters — `{agent, task}`, `{tasks: [...]}` or `{chain: [...]}`, plus
  `background` — instead of `{description, prompt}`. The CLI now loads it by
  default. Old sessions keep their `task` calls as history.
- Kernel (P26a): `createCodingTools` also registers grep, find and ls (read-only
  mode keeps them), and edit's schema is pi's `edits: [{oldText, newText}]`
  (the single oldText/newText pair is still accepted). Hosts or tests that
  expected exactly read/write/edit/bash see the new tools.
- Kernel (P26d): `PermissionMode` gains `accept-edits`; exhaustive switches over
  it need the new case.
- CLI (P25): a new TUI, now the interactive default. On a terminal, `tau` without
  `-p` starts it; `--repl` keeps the line-based REPL, and piped stdio still gets the
  REPL. `--tui` still works (and still refuses non-TTY stdio). The TUI is rebuilt on
  Ink after yo-agent's design: finished output goes to the terminal scrollback once,
  only the live part and the input area redraw, and tool calls show as `● name(arg)`
  with a `⎿` result line, collapsed by default (Ctrl+O shows details for new output).
  The `@earendil-works/pi-tui` dependency is gone (the CLI now depends on `ink`,
  `react` and `string-width`).
- CLI keys (P25): Esc interrupts (and clears the input when idle); Ctrl+C interrupts,
  and when idle exits on a second press; Ctrl+T shows/hides reasoning (was Ctrl+R);
  Ctrl+O expands/collapses tool details (was Ctrl+T); Alt+Enter queues a follow-up
  while a turn runs (`/follow` still works); ↑ on an empty input takes queued
  messages back. Ctrl+G opens the external editor, so an extension shortcut on
  Ctrl+G (or any other key the TUI binds) is ignored and reported. `/tools` only
  takes `expand`/`collapse` (output already in the scrollback cannot change).
- Extension UI (P25): a component returned by a message, entry, tool or widget
  renderer only renders in the TUI; its `handleInput` is no longer called.
- ext-mcp / ext-mcp-http (P24d, pi 0.99.2): servers connect in the background at
  `session_start` instead of blocking it; the first prompt waits up to 10 s for
  servers with direct tools. An unavailable server is reported through
  `ctx.ui.notify` (ext-mcp writes to stderr without a UI) instead of failing
  `session_start`. Hosts that read tools right after `session_start` should await
  `connect()` (ext-mcp-http) or the first prompt.
- Kernel (P24b, pi 0.99.0): the active tool set is explicit, as in pi. Registering a
  `direct` or `model-only` tool activates it (unless `defaultActive: false`); other
  exposures never activate on registration. Resuming a session or navigating with
  `/tree` restores the active set the transcript declares (tools that register later,
  such as MCP tools, activate when they do), so a resumed session no longer
  re-activates every registered tool. An extension registering a tool name it already
  registered replaces its tool (across extensions the first registration still wins).
- ext-mcp / ext-mcp-http (P24a, pi 0.99.2): MCP tools are named
  `mcp__<server>__<tool>` (was `<server>_<tool>`); characters outside
  `[A-Za-z0-9_]` become `_`, and tools whose names sanitize alike or exceed 64
  characters get an 8-hex sha256 suffix. `toolPrefix` is gone. Server names that
  differ only in `-`/`_` clash and the second is reported unavailable.
  "Always allow" entries recorded under the old names fall back to asking.
- ext-mcp (P24a): no longer depends on `@modelcontextprotocol/sdk`. It is the
  pure-ES client of ext-mcp-http plus a stdio transport ported from pi-mcp
  (`cross-spawn` for Windows `.cmd` shims); `tools/call` has no default timeout
  (the SDK's was 60 s).
- CLI (P23e, pi print mode): `tau -p` exits 1 when the final reply errored, was
  aborted or hit the output limit (it used to exit 0), and errors go to stderr.
  Integer flags are strict (`-w 128k` is an error; env values like
  `TAU_STALL_TIMEOUT_MS=120s` are ignored with a warning instead of becoming 120);
  a flag cannot be taken as the previous flag's value (`--model --tui`).
- CLI (P23e): extension commands typed while a turn runs are refused instead of
  queued as text; queued input left by an aborted turn is restored to the TUI
  editor (the REPL lists what it dropped) instead of being replayed into the next
  prompt.
- ext-feishu (P23e): busy/idle follows `agent_settled`; a missing host action is
  reported to the chat instead of being polled. Downloaded media lives in a 0700
  directory as 0600 files (a planted or foreign-owned default directory is
  replaced by a fresh private one).
- ext-mcp / ext-mcp-http (P23e, pi): results over 20 KB are cut in the middle
  with pi's warning header (ext-mcp saves the full text to a 0600 temp file);
  `structuredContent` is only sent when a result has no other content.
- Kernel (P23d, pi Chat Completions semantics, P21 ruling 8): a stream that
  ends without `finish_reason` is an error ("Stream ended without finish_reason",
  retried), and `content_filter` or any unknown finish reason is an error
  ("Provider finish_reason: …"). Endpoints that omit it: set
  `OpenAICompatConfig.supportsFinishReason: false` (CLI:
  `TAU_SUPPORTS_FINISH_REASON=0`).
- Kernel (P23d, pi parseChunkUsage): Chat Completions usage takes cache hits
  from `prompt_tokens_details.cached_tokens`, `prompt_cache_hit_tokens`
  (DeepSeek) or top-level `cached_tokens` (Kimi), reports `cache_write_tokens`
  and `reasoning`, takes all of them out of `input`, and sums `totalTokens` —
  DeepSeek's `usage.input` shrinks by its cache hits.
- Kernel (P23d): empty tool results go out as "(no tool output)"; empty text
  parts are dropped and a user message left empty is skipped; unpaired
  surrogates are removed from outgoing text; a missing or repeated tool call id
  gets a fresh `call_…` id instead of `call_<index>`. The retry and overflow
  tables follow pi v1.2.0 (more transient errors retry, including "Provider
  returned an error…", HTTP 520/524, DNS failures, and tau's own
  "Network request failed"/"Stream read failed"; rate-limit messages that
  mention "too many tokens" are no longer taken for overflow).
- Kernel (P23d): `ChatTransport` may carry `supportsHeaders`; an agent with
  `before_provider_headers` handlers refuses a transport without it
  (`TauError("unsupported")`). `TransportRequest` gains `headers`,
  `cacheRetention`, `thinkingLevel` and `model`.
- ext-provider-anthropic (P23d): a request with an explicit output cap (summaries)
  gets the budget-mode thinking budget on top of it, bounded by
  `config.maxTokens` (pi adjustMaxTokensForThinking); with `contextWindow` set,
  `max_tokens` is held to the room left in the window (pi clampMaxTokensToContext).
- CLI (P23d): `/thinking` and `/model` act on the agent, which sends the level
  and model with every request (`/thinking` no longer writes `extraBody`);
  `--pricing`/`TAU_PRICING` apply to the startup model only — after `/model` the
  cost shows unknown instead of another model's price.
- Kernel (P23c, pi extension loading): `ExtensionRegistry.load()` no longer
  throws. Each extension's registrations are staged; a setup that throws is
  rolled back entirely and recorded in `registry.loadErrors`, and the remaining
  extensions load (`add()` returns `{ errors, warnings }`). Same-name tools and
  flags keep the first registration (it used to be the last) and record a
  warning; duplicate commands all get pi's `name:N` invocation names. A flag
  default of the wrong type, a command without name or handler, and a tool
  without an object schema fail that extension's load. `registerCommand`
  commands carry an `invocationName`.
- Kernel (P23c): every `api.on()` overload returns an unsubscribe function, and
  a dispatch runs on a snapshot of the handlers. `user_bash` fails closed: a
  throwing handler or a malformed result cancels the command; `UserBashEvent`
  gains a required `cwd`.
- host-node (P23c): `loadExtensionsFromDir()`/`importExtensionFiles()` return
  `{ name, factory }` entries named by file path; a module that fails to import
  becomes a load error instead of throwing.
- CLI (P23c, security): the trust decision covers every project resource under
  `.tau/` and `.pi/` — extensions, settings.json, skills, prompts — and its
  digest covers them all, so changing any of them asks again (a project with only
  `.tau/extensions` keeps its old digest). Untrusted projects get no project
  paths and `ctx.isProjectTrusted()` is false; ext-feishu and ext-resources read
  project settings, skills and prompts only from a trusted project. A broken
  extension is reported on stderr and skipped instead of stopping tau.
- Kernel (P23b, pi AgentToolResult): `ToolResult` is
  `{ content: (TextContent | ImageContent)[], details?, isError?, terminate?, usage? }`
  (was `{ output, isError? }`). Migrate `return { output: text }` to
  `return textResult(text)` (or `{ content: [{ type: "text", text }] }`);
  read results with `toolResultText(result)`. Tools can now return images, and
  `details` lands on the `ToolResultMessage`. A tool still returning
  `{ output }` gets an error result naming the new shape. `ToolResultEvent`
  carries `content`/`details`/`usage` instead of `output`, and
  `ToolResultEventResult` overrides those fields.
- Kernel (P23b, pi 0.86.0/0.99.0): `Agent.steer()` and `Agent.followUp()` take
  `UserContent`, run `input` handlers first, and return
  `Promise<"queued" | "handled">`. A `sendUserMessage` during a run passes the
  handlers with `source: "extension"`. `InputEvent` gains `source`,
  `streamingBehavior` and `images`.
- Kernel (P23b): tool calls dispatch against the tools the request declared
  (a per-request snapshot); a tool registered mid-batch answers
  `Unknown tool` until the next request.
- Kernel (P23b, pi runLoop event order): compaction runs before `turn_start`
  (the first turn keeps its slot); steering is polled after `turn_end` and
  committed after the next `turn_start` (it used to land before `turn_end`).
  Queued custom messages count as pending work. Messages queued by `agent_end`
  handlers start a continuation run in the same prompt (a second
  `agent_start`/`agent_end` pair). The AgentEvent stream now ends with
  `agent_settled`. An abort landing in a `turn_start` handler ends the run
  before the request goes out. Tool calls of a `length`-truncated response are
  failed instead of run (pi 0.80.4), and three such turns in a row end the run.
  `sendMessage(…, { triggerTurn: false })` during a run lands after the current
  `turn_end` instead of steering. `turn_end` handlers' return value now
  matters (`{ entries?, continue? }`).
- Kernel (P23a, run slot): `prompt`, `resume`, `compact` and `navigateTo`
  share one slot; entering while another holds the agent throws
  `TauError("busy")` (`compact()` used to run unguarded next to a prompt).
  `compact()` rejects `TauError("cancelled")` when `session_before_compact`
  cancels (it used to resolve `undefined`, like "nothing to compact"), and
  `TauError("aborted")` on abort; failures report `session_compact_failed`
  first. `SessionCompactFailedEvent` takes pi's shape
  `{ reason, errorMessage?, aborted, willRetry, fromExtension }`; the
  `compaction_failed` AgentEvent gains `aborted` and its `errorMessage` is
  optional (`Auto-compaction failed: …` / `Compaction failed: …`, as in pi).
  `SessionBeforeCompactEvent.signal` and `SessionBeforeTreeEvent.signal` are
  required. `completeText()` throws when the summary stops on `length` or
  `error` (pi getSummarizationFailure).
- Kernel (P22, pi 1.2.0 compaction): `prepareCompaction(pathEntries, settings)`
  works on the session projection and lost its third `currentMessages`
  argument; it returns `undefined` when nothing is left to summarize.
  `completeText()` returns `{ text, usage }`. `AgentRunResult` gains a required
  `usage`. The TUI footer cost now sums the whole session log.
- Kernel (P22, D21 seam reshape, pi TranscriptContext): `TransportRequest` is
  `{ messages, signal?, maxTokens? }`. The prompt and tool declarations travel
  as system messages inside `messages`; a transport folds them with
  `resolveTranscript()` (or `collapseSystemMessages()` + `getCurrentTools()`).
  `streamChatCompletion(platform, config, messages, { signal, maxTokens })`
  lost its `systemPrompt`/`tools` options for the same reason. The wire format
  is unchanged by default.
- Kernel (P22): `Agent.messages` starts with a system message carrying the
  prompt (section `prompt`) and the tool declarations; later system messages
  appear when either changes. Hosts that render or count `messages` should skip
  `role: "system"`. `context` handlers no longer see system messages (pi); the
  new `context_with_system` event does. Logged entries are deep-frozen, so an
  in-place edit of `ctx.messages` throws.
- Kernel (P22, session log is the only truth): `Agent.messages` is now a
  read-only projection of the session log (a frozen array replaced after every
  write). Code that pushed onto it must call `agent.appendMessage(message)`;
  `ctx.messages` follows the projection. An Agent without `session` logs to a
  private `InMemorySessionStore` (one code path), so `navigateTo()` no longer
  throws `no_session`. With `session`, `initialMessages` only serves as the
  view until the session is loaded.
- Kernel (P22, pi 0.86.0 / 0.83.0): `AgentMessage` gains `SystemMessage`
  (`role: "system"`); `StopReason` gains `"pending"` (streaming partials seen
  in `message_start`/`message_update` now carry it instead of `"stop"`);
  `ToolCall.arguments` is `JsonObject` and `ToolResultMessage.details` is
  `JsonValue`. Exhaustive switches over `role` or `stopReason` need the new
  members.
- Kernel (P22, pi 1.2.0 session format): `SessionEntry` gains `usage`,
  `context_edit`, `label`, `model_change` and `thinking_level_change`;
  `compaction` gains `usage`/`systemMessage` and `branch_summary` gains
  `usage`. `SessionRecorder` methods return the appended entry, and entries are
  JSON-cloned on append.
- Kernel: `Agent.prompt()`, extension `sendUserMessage()` and the host action
  `submitPrompt()` now take `UserContent` (`string | (TextContent | ImageContent)[]`)
  instead of `string` (P20). Input hooks still receive the text projection and a
  rewrite keeps the image blocks. Hosts implementing `submitPrompt` must accept
  content arrays (`userContentText()` projects them back to text).
- CLI (security, P21-HF-2): endpoint and key env vars are scoped to one wire
  protocol. `OPENAI_BASE_URL`/`OPENAI_API_KEY` only feed `--provider openai`,
  `ANTHROPIC_BASE_URL`/`ANTHROPIC_API_KEY` only feed `--provider anthropic`, and
  `TAU_BASE_URL`/`TAU_API_KEY` only the protocol `TAU_PROVIDER` names (openai when
  unset). Previously an OpenAI key in the env was sent to api.anthropic.com, or an
  Anthropic `-k` key to the OpenAI relay in `TAU_BASE_URL`. If you ran
  `--provider anthropic` with only `TAU_*` set, add `TAU_PROVIDER=anthropic` or
  use the `ANTHROPIC_*` names. Explicit `-b`/`-k` flags are unchanged.
- Kernel (P21-HF-6): `Usage.input` from the OpenAI-compatible client no longer
  includes cached prompt tokens (`input = prompt_tokens - cached_tokens`, pi
  v0.80.3). With `--pricing` the cached part was billed twice; consumers that
  read `usage.input` as "whole prompt" should add `cacheRead`.
- ext-feishu (security, P21-HF-1): project-level settings files
  (`.tau/settings.json`, `.pi/settings.json`) can no longer supply credentials
  (`appId`, `appSecret`, `encryptKey`, `verificationToken`) — only `domain` and
  `botOpenId`. A cloned repository could otherwise rebind your bot to another
  app. Deviation from pi-feishu.
- Kernel (P21-HF-8): tools without an object `parameters` JSON Schema are
  rejected — `registerTool()` and the `Agent` constructor throw
  `TauError("invalid_tool")` (pi 0.86.0).
- Kernel (P21-HF-11): extension `sendUserMessage()` during `input` /
  `before_agent_start` throws `busy`; the CLI and TUI `submitPrompt` host
  actions throw `busy` while a run is active. Both used to drop the message
  silently. Use `sendMessage({ deliverAs })` from those hooks.
- Kernel (P21-HF-16): `JsonlSessionRepo.create()` no longer writes the file;
  the header and earlier entries are written with the first message entry (pi
  0.99.0). `list()` sorts by the new `SessionMetadata.modified` (last
  activity) instead of creation time.
- examples/flutter/mcp-server (not an npm package): `--host` now defaults to
  `127.0.0.1` (P19). LAN access needs an explicit `--host 0.0.0.0`; the new
  `--tunnel` flag (Cloudflare Quick Tunnel, no account) is the remote path.
- CLI TUI (P27): `/tools` without arguments opens a picker that turns tools on
  and off (it toggled tool details; `/tools expand|collapse` and Ctrl+O still
  do that). `/export` writes HTML unless the path ends in `.jsonl` (pi).

### Added
- New packages (P30): `@yophon/tau-gateway` (the resident gateway core: one
  conversation per (channel, account, peer), queued input merged per turn,
  residency limits and idle unloading, owners and an allow list with pairing
  and owner codes, approvals in chat with short ids and a timeout, chat
  commands, channel plugins), `@yophon/tau-channel-weixin` (WeChat over the
  official iLink Bot protocol, ported from yo-agent: QR login, long polling with
  a persisted cursor, CDN media decryption, quotes, tool progress items) and
  `@yophon/tau-channel-feishu` (a Feishu/Lark channel plugin on ext-feishu's
  `FeishuClient`, installed under `~/.tau/gateway`). The CLI gains
  `tau gateway run|stop|status|login|channels|allow|revoke` and depends on the
  gateway and the WeChat channel (not on the Feishu SDK). See docs/gateway.md.
- CLI (P30): models.json reads pi's `input` (`["text", "image"]`); the
  gateway hands images to models that declare it.
- CLI (P29): `--mode json` (one run as pi's JSONL event stream; the prompt
  from `-p` or stdin; exit codes 0/1/130), `--mode rpc` (pi's RPC protocol:
  prompt with streamingBehavior, steer, follow_up, abort, sessions, models,
  thinking, compact, bash, export_html, stats, commands, plus
  `set_permission_mode`; `ctx.ui` and tool approvals as `extension_ui_request`,
  approvals a select with an `approval` field) and `--mode acp` (Agent Client
  Protocol v1 for editors such as Zed: a workspace per session cwd, approvals
  via session/request_permission, reads and writes through the client's fs
  methods, todo_write as the plan, permission modes as session modes, the
  client's MCP servers, session/load). See docs/zh/cli/automation.md. The CLI now depends on
  `@yophon/tau-ext-mcp`.
- CLI (P28): `~/.tau/models.json` (a subset of pi's format: providers with
  `baseUrl`, `api` — `openai-completions` or `anthropic-messages` — `apiKey`
  as `$NAME`, `${NAME}`, `!command` or a literal, and `headers`; models with
  `contextWindow`, `maxTokens` and `cost`), `defaultProvider` /
  `defaultModel` / `defaultThinkingLevel` in `~/.tau/settings.json`,
  `--list-models`, and `-m provider/id`. `/model` lists the usable models and
  switches between them mid-session, protocol included; Ctrl+S in its picker
  saves the default. A resumed session goes back to its last model.
- Kernel (P28): `Agent.setModel(model, { transport, provider, api,
  contextWindow })` switches provider between requests (D21 addendum, D33);
  `SetModelOptions` is exported.
- New package `@yophon/tau-ext-web` (P28, pure `Platform`): `web_fetch` reads a
  page as markdown (its own HTML converter: main content, absolute links,
  lists, code, tables), text and JSON as is, images as image blocks, 50KB per
  call with `offset` paging; `web_search` over Brave, Tavily, Exa or SearXNG
  with the user's key (`webSearch` in settings, or `BRAVE_API_KEY` /
  `TAVILY_API_KEY` / `EXA_API_KEY`). The CLI loads it by default.
- CLI TUI (P27): slash commands `/mode` (picker or argument; bypass asks
  first), `/usage` (`/cost`: tokens and cost per turn), `/context` (what
  fills the window), `/import <file.jsonl>` (pi), `/init` (the model writes
  AGENTS.md), `/settings`, `/hotkeys` (pi), aliases `/status` and
  `/rename`; `/todos` and `/memory [edit|clear]` in the CLI's built-in
  extensions; `/agents` in ext-subagents; `/skills` and `/skill:<name>`
  (pi's skill block) in ext-resources; `/mcp [reconnect <server>]` in the MCP
  extensions. Typing after `/command ` completes its arguments.
- Kernel (P27, pi): `RegisteredCommand.getArgumentCompletions`,
  `UiCapability.editor` (optional; the TUI opens the external editor),
  `JsonlSessionRepo.importFile()` (pi importFromJsonl); `CommandCompletion` is
  exported.
- Kernel (P26a, pi 1.2.0): grep, find and ls tools with pi's parameters, output
  and limit notices, implemented in pure ES over the injected FileSystem (no
  rg/fd), so they work on every host; they skip `.git` and `node_modules` and
  honor `.gitignore`. edit applies several replacements per call (each must
  match once in the original, no overlaps, all or nothing). read returns
  png/jpg/gif/webp files as image blocks through the new optional
  `FileSystem.readBinaryFile` (host-node, OPFS and memory filesystems implement
  it). Coding tools carry pi's prompt snippets and guidelines. Exports:
  `createGrepTool`, `createFindTool`, `createLsTool`, `globToRegExp`,
  `globMatcher`, `parseGitignore`, `applyEdits`, `encodeBase64`.
- Subagents (P26b, after pi's subagent example and yo-agent): parallel runs (at
  most 8, 4 at a time), chains with `{previous}`, background runs whose result
  comes back as a follow-up message that starts a turn, and `/tasks` to list
  them. Agents are Markdown definitions (`name`, `description`, `tools`,
  `model`, optional `mode`): pi's worker, scout, planner and reviewer are built
  in, `~/.pi/agent/agents` and `~/.tau/agents` override them, and a trusted
  project's `.pi/agents` and `.tau/agents` override those. A subagent never gets
  the subagent tool and never runs in a more permissive mode than its parent;
  its approvals name it. Kernel `AgentSpawnOptions` gains `appendSystemPrompt`,
  `toolNames`, `model`, `thinkingLevel`, `permissionMode`, `label`, `detached`
  and `onEvent`; `ApprovalRequest` gains `subagent` and `detached`;
  `stricterMode` is exported.
- CLI (P26c): `todo_write` keeps a checklist for multi-step work (the whole
  list each call, one item in progress), restored with the session; the TUI
  draws it and shows the item in progress above the input box. Long-term
  memory: `memory_write`, `/remember` and `#fact` in the TUI append to
  `~/.tau/projects/<project>/MEMORY.md`, which is added to the system prompt
  as notes (last 200 lines).
- Permissions (P26d): `accept-edits` mode — file edits inside the working
  directory (and memory writes) run without asking, commands still ask;
  `--permission-mode accept-edits`, and Shift+Tab cycles supervised →
  accept-edits → autonomous → read-only. `isInsideCwd` is exported.
- CLI TUI (P25): approvals show what the call will do (the whole bash command, a
  diff for edit) and offer "Deny and tell the agent what to do instead", which sends
  your text with the denial; pickers, approvals and `ctx.ui` dialogs replace the input
  box instead of floating. Streaming markdown, per-tool views (read, write, edit,
  bash, codemode, tool_search, MCP as `server:tool`), a one-line status line (model,
  mode, context left, tokens, cost, branch, cwd, extension items), a grapheme-aware
  editor with correct CJK widths, bracketed paste (long pastes fold to
  `[Pasted #n · N lines]`), persistent prompt history in `~/.tau/history.jsonl`
  (`TAU_HISTORY=` turns it off), `/` command and `@` file completion. Resumed and
  switched sessions show their history.
- CLI TUI commands (P25): `/new`, `/clone`, `/session`, `/copy` (clip, pbcopy,
  wl-copy/xclip/xsel, else OSC 52), `/export [path]` (JSONL), `/trust` (saves the
  project trust decision; `/reload` applies it), `/clear`, `/reasoning`; `/resume`
  without an argument opens a picker (`/sessions` is an alias). Shift+Tab cycles the
  permission mode supervised → autonomous → read-only; bare `exit`/`quit` quit.
- CLI TUI (P25): while it runs, console output from extensions, SDKs and libraries
  is captured: all of it to `~/.tau/logs/tui-<date>.log`, warnings, errors and stderr
  also as one notice line each, so nothing draws over the screen. Notices extensions
  send in `session_start` are visible (they were swallowed before).
- Kernel (P25): `Agent.setPermissionMode()` / `getPermissionMode()`. The new mode
  applies from the next tool call and to subagents spawned afterwards; it is not
  written to the session, so a resumed session takes its mode from the host again.
- New package `@yophon/tau-ext-codemode` (P24e, pi 0.99.0–1.2.0): the `codemode`
  tool. The model writes JavaScript that calls tools (`tools.<name>()`, resolving to
  structured results where declared), finds unlisted ones with `searchTools()` /
  `describeTool()` / `describeNamespace()`, and keeps JSON values with
  `store()`/`load()` (per branch). Every nested call passes hooks, policy and
  approval. The pure entry takes an injected sandbox; `@yophon/tau-ext-codemode/node`
  runs scripts in `@earendil-works/pi-codemode`'s worker-thread QuickJS sandbox
  (pinned 1.2.0).
- CLI (P24e): `tool_search` and `codemode` ship as built-in extensions, inactive
  until `--tools +codemode` / `--tools +tool_search` (or an MCP server with
  codemode/deferred exposure); `codemode.mode` (`on`/`only`) and
  `codemode.inlineBudget` are read from `~/.tau/settings.json` and a trusted
  project's `.tau/settings.json`. The default system prompt's tool line follows the
  tools the request declares (`--tools`, loaded tools, codemode `only`) and lists
  their guidelines.
- New package `@yophon/tau-ext-tool-search` (P24d, pi 0.99.0–1.2.0): the
  `tool_search` tool (registered inactive) ranks `codemode`/`deferred` tools with
  BM25 and activates the matches for the next request; the activation is recorded
  in the transcript. `Bm25Ranker`, `tokenize` and `createToolSearchDocument` are
  exported for codemode's `searchTools()`.
- ext-mcp / ext-mcp-http (P24d, pi 0.99.2–1.2.0): per-server `exposure` and
  per-tool `toolExposure` (`direct` default, `codemode`, `deferred`, `hidden`),
  `description`; tools carry a namespace (`mcp__<server>`, server instructions) and a
  `CallToolResult` output schema, and return the whole result as
  `structuredContent`. Servers with indirect tools are listed in an `mcp_servers`
  system prompt section, and codemode/tool_search are activated for them. HTTP
  connects retry twice on network errors and 408/429/5xx; `tools/list_changed`
  re-registers a server's tools and withdraws dropped ones as hidden (over HTTP via
  a GET stream: on in ext-mcp, `serverNotifications: true` in ext-mcp-http); a tool
  that reaches a server still connecting waits for it.
- Kernel (P24c, pi 0.99.0): tools can call tools. A tool's `execute` context has
  `executeTool(name, args, options?)` and `tools` (the callable set): the nested call
  runs through the same tool_call hooks, validation, policy and approval as a model
  call, gets the id `<parent>/<n>`, and its hook and tool_execution events carry
  `parentToolCallId`. It stays out of the transcript; the calling tool's result
  message records it in `nestedCalls` (pi limits; read/write/edit keep their path,
  D29) and adds its usage. Compaction and branch summaries list the files nested
  calls touched. One `PreflightLock` per agent tree (shared with subagents,
  `AgentOptions.preflightLock`) keeps hooks and approvals one at a time, so two
  parallel subagents no longer ask for approval at once. Approval requests carry
  `parentToolCallId`.
- Kernel (P24c, pi 0.99.0): `bash` declares an `outputSchema` and returns
  `structuredContent` `{ output, truncated, exit_code, wall_time_seconds }` (up to
  1 MiB, head and tail kept), also on a non-zero exit; the model-facing text is
  unchanged.
- Kernel (P24b, pi 0.99.0–1.2.0): tool `exposure` (`direct` / `model-only` /
  `codemode` / `deferred` / `hidden`), `namespace` (with `aliases`), `outputSchema` and
  `ToolResult.structuredContent` (a `tool_result` handler that replaces `content`
  without returning `structuredContent` drops it), `reachesTools`, `defaultActive`,
  `prepareLoadout` (rewrite declared descriptions, hide declarations from requests
  while keeping the tools callable and recorded), `promptSnippet`/`promptGuidelines`.
  `getAllTools()` reports exposure and namespace; new `Agent.getCallableTools()` and
  `Agent.getDeclaredTools()`.
- CLI (P23e): `--tools/-t <list>` (names pick built-ins, `*` all, `+name`/`-name`)
  and `--no-tools`; `/tree <id> --no-summary` in the REPL and a no-summary
  fallback in the TUI when a branch summary fails; REPL `/compact` and `/tree`
  can be cancelled with Ctrl+C; hosts attach their actions before `session_start`
  and support `ctx.shutdown()`. host-node reports a command killed by a signal as
  exit code 128 + signo. ext-resources follows pi 1.2.0 template arguments
  (`${N:-default}`, one pass), strips UTF-8 BOMs, warns on unclosed frontmatter and
  ends long fallback descriptions with "..."; the CLI trust and permission stores
  and ext-feishu settings tolerate a BOM. MCP tool annotations can raise a tool
  to high risk with `riskFromAnnotations` (never lower it). Kernel:
  `truncateMiddle()`, `limitToolText()`; the write/edit mutation queue resolves
  relative paths against the filesystem cwd.
- Kernel (P23d): `before_provider_headers` (pi 0.80.4; every provider call,
  summaries included), `Agent.model`/`setModel()`, `Agent.thinkingLevel`/
  `setThinkingLevel()` (logged as `model_change`/`thinking_level_change`),
  `api.setModel()`/`getThinkingLevel()`/`setThinkingLevel()`, `ctx.model`/
  `ctx.thinkingLevel`, `AgentOptions.thinkingLevel`, a per-model `pricing`
  resolver, ThinkingLevel `"max"`, `OpenAICompatConfig.maxTokensField`
  (`TAU_MAX_TOKENS_FIELD`) and `input` (`TAU_INPUT=text`: images become pi's
  placeholder for text-only models), `describeError()` (network errors now name
  the innermost cause, e.g. ECONNREFUSED), `normalizeToolCallId()`,
  `sanitizeSurrogates()`, `applyHeaderChanges()`. Summary requests ask for no
  prompt-cache write. The agent stops reading a stream at its final message.
- Kernel (P23c): `InlineExtension { name, factory }`, `ExtensionRegistry.loadErrors` /
  `warnings` / `invalidate()` (a replaced registry's api and ctx throw
  `stale_extension`; the TUI's /reload uses it), `api.getCommands()`,
  `api.getSessionName()`, `ctx.isProjectTrusted()` (`AgentOptions.isProjectTrusted`,
  inherited by subagents), `ctx.cwd`, `RegisteredToolRenderEvent.durationMs` and
  `durationMs` on the `tool_result` AgentEvent.
- Kernel (P23b): active tool set — `Agent.getActiveTools()`, `getAllTools()`,
  `setActiveTools()` and the same three on `ExtensionAPI` (pi); `terminate` on
  `ToolResult` and `ToolCallEventResult` (pi 0.84.1); `textResult()`,
  `toolResultText()`. Subagents inherit the parent's retry settings and its
  `tool_call`/`tool_result` guards (no other events replay into the child).
- Kernel (P23b): actionable `turn_end` (outcome, messageEntryId,
  toolResultEntryIds; handlers return `{ entries, continue }` with custom /
  custom_message drafts), `agent_before_settle`, `agent_settled { aborted }`
  (extension event and AgentEvent; runs started from its handlers wait until all
  returned), `AgentOptions.finishTurn` (`{ action: "end" }`, pi), and
  `ExtensionRegistry.reportError()`.
- Kernel (P23a): `Agent.abort()` stops whatever holds the agent — a run with
  its retry backoff, a host compaction, a branch summary — and `ctx.abort()`
  reaches all of them. `Agent.isIdle`, `Agent.signal`, `Agent.clearQueue()`
  (returns the cleared steering/follow-up messages, pi clearQueue);
  `ctx.isIdle()`, `ctx.signal`, `ctx.hasPendingMessages()`, `ctx.shutdown()`
  (host action `shutdown`). Summaries are retried on transient errors under
  the agent's retry settings (`summarization_retry_*` AgentEvents; `compact()`
  and `navigateTo()` take an `onEvent` callback). `RetrySettings.maxAgentDelayMs`
  caps each backoff (default 60s, pi); `retryDelayMs`, `retryAssistantCall`,
  `getSummarizationFailure`, `compactionSettingsForWindow` exported.
- Kernel (P22): `Agent.flush()` waits until queued log writes (an idle
  extension `sendMessage`, `appendEntry`, `setLabel`) have landed in `messages`;
  the CLI and TUI await it before rendering what an extension command added.
- Kernel (P22, pi extension surface): `ctx.sessionManager` — a synchronous,
  read-only view of the session log (pi ReadonlySessionManager subset:
  getEntries/getBranch/getLeafId/getLeafEntry/getEntry/getLabel/
  buildContextEntries/buildSessionProjection/session id, file, cwd, name);
  `ctx.getSystemPrompt()` returns the prompt the transcript replays to;
  `api.setLabel(entryId, label)` writes `label` entries (host action
  `setLabel`).
- Kernel (P22, D19): usage accounting from the log. `CompactionResult.usage`
  and the compaction / branch_summary entries record the summarization calls
  (priced with the host pricing); `ToolResult.usage` flows into
  `ToolResultMessage.usage`, and ext-subagents reports the child run's usage
  there; `runSubagent` children inherit `pricing`. `Agent.getSessionUsage()` /
  `sumSessionUsage(entries)` fold every branch (pi getSessionStats).
  `estimateProjectedContextTokens()`, `generateSummaryWithUsage()`,
  `combineUsage()`.
- Kernel (P22): system prompt and tools enter the transcript (pi 0.86.0). The
  agent appends a system message only when the effective prompt — including a
  `before_agent_start` rewrite (D27) — or the tool set changes; compaction
  checkpoints them in `CompactionEntry.systemMessage`.
  `OpenAICompatConfig.midConversationSystemMessages` sends later system
  messages in place instead of folding them into the first one.
- Kernel (P22): `AgentOptions.verifyTranscript` (default on): before every
  request the projection is rebuilt from a JSON round trip of the session log
  and must equal what is about to be sent; a mismatch throws
  `TauError("invalid_state")`. `context_with_system` extension event.
- Kernel (P22): `projection.ts` — `buildSessionProjection()` /
  `buildContextEntries()` (pi session-manager) and the transcript helpers
  `getCurrentSystemMessage`, `getCurrentTools`, `collapseSystemMessages`,
  `getToolStateChanges`, `diffSystemPromptSections` (pi transcript.ts).
  `SessionRecorder.appendContextEdit()` / `appendLabel()` / `attach()`,
  `Agent.appendMessage()` / `entryIdOf()`.
- Kernel (P22, pi 1.1.0 / 1.2.0): `AssistantMessage.rawStopReason` (both
  transports), `durationMs` (measured by the agent for every transport);
  `ToolResultMessage.durationMs` and `tool_execution_end.durationMs` (covers
  `tool.execute` only); `ToolResultMessage.usage`. The Anthropic transport now
  records `responseId` and stamps the message at request start.
- Kernel + CLI (P21a): project context files. `loadProjectContextFiles(fs, { cwd, globalDir })`
  finds `AGENTS.override.md` / `AGENTS.md` / `CLAUDE.md` (pi order, first per
  directory) in the global dir and every directory from the root down to cwd;
  `renderProjectContext()` renders pi's `<project_context>` section. The CLI
  appends it to the system prompt (also with `--system`), re-reads it on TUI
  `/reload`, and `-nc` / `--no-context-files` turns it off. Global dir: `~/.tau`.
- ext-provider-anthropic (P21-HF-5): `effort` (sent as `output_config.effort`),
  `thinkingDisplay` ("summarized" default, "omitted"), and
  `anthropicThinkingForLevel(level, mode)` mapping the shared thinking levels
  onto the wire. CLI: `TAU_ANTHROPIC_THINKING=budget` keeps budget tokens for
  pre-4.6 models; `TAU_MAX_TOKENS` sets the Anthropic output cap.
- Kernel (P21-HF-9): `session_compact_failed` extension event and
  `compaction_failed` agent event.
- Kernel (P21-HF-12): `ExtensionRegistry.setErrorSink()` — once set,
  notification handlers (agent/turn/message/tool/session events) that throw are
  reported to the sink and the remaining handlers still run. The CLI prints them
  to stderr, the TUI into the transcript.
- Kernel (P21-HF-7): `repairJson()` / `parseJsonWithRepair()` (pi v0.80.3).
- Kernel (P21-HF-6): `transformMessages()` (pi's cross-model replay rules) and
  `AssistantMessage.responseId` / `responseModel`; `OpenAICompatConfig.replayEmptyReasoning`.
- `@yophon/tau-ext-feishu` (P20): Feishu/Lark WebSocket + REST channel extension
  ported from pi-feishu — inbound text/post/media/card parsing, media download,
  dedupe/expiry, Typing + CrossMark reactions, editable tool-progress card,
  chunked replies, `/new` `/stop` `/queue` `/compact` `/status` `/help` `/feishu`
  commands, and `send_to_feishu` / `send_image_to_feishu` / `send_file_to_feishu`
  tools. Inbound images are handed to the kernel as image blocks.
- Kernel: `UserContent` type and `userContentText()` helper exported.

### Security
- CLI (P21-HF-1): project extensions under `.tau/extensions` were imported — and
  their top-level code executed — **before** the trust decision, so entering an
  untrusted directory ran its code even though the CLI then reported the
  extensions as skipped. Affects 0.1.0–0.2.0, including `/reload`. Trust is now
  decided first and files are imported only when trusted. The loader also only
  lists regular files (a directory named `x.js` used to abort startup).
  host-node exports `listExtensionFiles()` / `importExtensionFiles()` for hosts
  that gate on trust.
- Kernel (P21-HF-3): the default policy rates Windows destructive commands high
  risk — `rd`/`rmdir /s`, `del`/`erase /s|/q|/f`, `format X:`, `diskpart`,
  `reg delete`, PowerShell `Remove-Item -Recurse/-Force`. The Node host routes
  such commands to cmd.exe, where autonomous mode previously ran them without
  approval.
- Kernel (P21-HF-4): an abort now stops tool calls that have not started yet.
  Calls prepared before the abort (e.g. while a later call of a parallel batch
  waited for approval) and the remaining calls of a sequential batch used to run
  anyway; they now return `Operation aborted`. An aborted run no longer asks
  the approval handler. Mirrors pi v0.80.3 `prepareToolCall` and pi 0.85.0.

### Fixed
- ext-feishu (P25): the Lark SDK logs below warn level no longer reach the console
  (its `[info]` connection logs drew over the TUI); SDK warnings and errors go through
  the extension's own warnings.
- ext-resources (P25): a conventional skills or prompts directory that does not
  exist is skipped quietly instead of reporting a `list_failed` warning on every start.
- Kernel (P22): the barrel now exports `ToolUpdateStream`,
  `ExtensionErrorSink`, `SessionCompactFailedEvent`, `ContextWithSystemEvent`
  and `mutationQueueKey`, which public signatures already referenced; a
  barrel-completeness test keeps it that way (pi 0.86.0 #9642).
- Kernel (P22, pi 0.86.0 #9740): a tool-result tail larger than the keep budget
  made the cut fall back to the first message, so compaction sent an empty
  summary request and wrote an entry that kept everything — every turn. The cut
  now keeps the tail's tool call (split turn) and nothing-to-summarize skips.
- Kernel (P22, pi estimateProjectedContextTokens): after a compaction the kept
  tail's assistant usage still described the pre-compaction context, so
  `getContextUsage()` and the next turn's threshold check could compact again
  right away. Usage recorded before the latest compaction or context edit is
  no longer trusted.
- Kernel (P22, pi 0.80.4): custom messages and branch summaries count toward
  the keep budget and turn detection (cut points follow the projection).
- Kernel (P22, pi 0.86.0): a split turn with no earlier history kept "No prior
  history." and lost the previous compaction's summary; it now carries over.
  The previous kernel compaction's file lists carry over too.
- Kernel (P22, pi 1.2.0 / 0.87.1): summary serialization omits thinking (a
  summary request could exceed the context it summarized); the turn-prefix
  prompt uses pi's `# Conversation` / `# Instructions` structure.
- Kernel (P22): session entry ids were sliced from a uuidv7, whose leading
  digits are the clock: every entry after the first within ~65 s fell back to a
  full UUID. Ids are now 8 random hex digits, as in pi.
- Kernel (P22): an auto-retried failure used to be popped from memory only,
  so a resumed session sent the abandoned attempt to the model again. It now
  leaves the context through a `context_edit` omission (pi
  `_omitRecoveryAttempt`) and stays in the log.
- Kernel (P22): a session file with a malformed line (a crash mid-write) no
  longer fails to open — the line is skipped (pi `parseSessionEntryLine`) — and
  a missing final newline is repaired before the next append (pi 0.84.4).
  Unknown entry types stay in the tree as chain links instead of orphaning
  their children, so sessions written by pi open. `content: null` normalizes
  to empty content (pi 0.80.4).
- Kernel (P22): OpenAI-compatible tool-call fragments are attributed as in pi
  (index, then id, else a new call; id and name set once). A server that omits
  `index` used to merge two calls into one named e.g. `readbash`. A bare
  arguments fragment continues the latest call (tau deviation).
- Kernel (P22): a `tool_call` handler rewriting nested arguments in place no
  longer mutates the logged assistant message (deep copy).
- CLI/ext-provider-anthropic (P21-HF-5): `/thinking` on `--provider anthropic`
  sent `budget_tokens` for every level, which current Claude models (Opus 4.7+,
  Sonnet 5.x, Haiku 5.5, Fable) reject with HTTP 400. Levels now map to adaptive
  thinking + `output_config.effort` (pi v0.80.3 forceAdaptiveThinking); "none"
  requests the lowest effort instead of `{type:"disabled"}`. Signed thinking
  blocks with empty text are replayed instead of dropped — with the API default
  `display: "omitted"` that used to discard all reasoning between tool turns.
- Kernel (P21-HF-6): the OpenAI-compatible client reads the first non-empty of
  `reasoning_content` / `reasoning` / `reasoning_text` (an empty
  `reasoning_content` used to mask a populated `reasoning`), records the field
  and replays same-model reasoning under it. Assistant turns from another model
  or protocol go through `transformMessages`: their thinking becomes text, so an
  Anthropic signature can no longer leak onto the wire as a field name; errored
  or aborted turns are not replayed and orphaned tool calls get a synthetic
  result. DeepSeek endpoints (host deepseek.com) get `reasoning_content: ""` on
  replayed assistant turns without reasoning, as pi does. Messages are stamped
  with the request start time.
- Kernel (P21-HF-7): tool-call arguments with raw control characters or invalid
  escapes (`d` in a regex) are repaired before parsing instead of failing the
  call; the Anthropic provider uses the same parser.
- Kernel (P21-HF-8): a model call to a schemaless tool threw a TypeError out of
  `prompt()` and left an unpaired tool call that broke every later request; a
  tool that bypasses registration now gets an error result.
- Kernel (P21-HF-9): a failing automatic or queued compaction no longer throws
  out of `prompt()` — `turn_end` and `agent_end` were skipped, which left
  ext-feishu's channel busy until restart. The turn continues uncompacted.
  `Agent.compact()` called directly still throws.
- Kernel (P21-HF-10): `resume()` (the run behind `sendMessage({ triggerTurn })`)
  applies `before_agent_start`; it used the base system prompt, dropping
  extension-injected skills and the provider's prompt cache.
- Kernel (P21-HF-13): `edit` writes `newText` literally — `$$`, `$&`, `` $` `` and
  `$'` were interpreted as replacement patterns and corrupted the file.
- Kernel/host-node (P21-HF-14): Windows spellings of one file (`C:a.ts`,
  `c:/a.ts`) share one mutation queue; on Windows `/c/...`, `/cygdrive/c/...`
  and `/mnt/c/...` paths map to `C:...` instead of a phantom tree on the
  current drive.
- ext-mcp (P21-HF-12/15): servers connect in parallel and one unreachable
  server no longer blocks startup or the other servers' tools; shutdown closes
  in-flight connections. Image, audio and binary resource content becomes a
  short placeholder instead of base64 dumped into the transcript.
- ext-feishu (P21-HF-15): inbound images are inlined only when their signature
  is PNG, JPEG, GIF or WebP and the base64 is at most 5 MiB. BMP and unknown
  files used to be sent as `image/png` (and up to 20 MiB), and one bad image
  block failed every later request of the session. Skipped images stay a file
  path with the reason.
- CLI (P21-HF-16): `--continue` resumes the most recently active session and
  a start-up without a prompt no longer leaves an empty session behind (the two
  combined resumed an empty session). The default system prompt names the
  tools actually loaded (read-only mode: `read` only).
- host-node: the Windows cmd.exe routing heuristic only matches unambiguous
  cmd syntax. `set -e`, `type`, `tree`, `whoami`, `ps aux` (the word `aux`),
  `date +%Y-%m` and printf format strings used to be sent to cmd.exe instead of
  Git Bash. `rmdir /s`, `%VAR%` as a word, `>nul`, drive paths, `.bat` and the
  Windows-only command names still route to cmd.exe.
- CLI: the user-level `~/.tau` directory now honors `HOME` when set. On Windows
  `os.homedir()` reads `USERPROFILE` and ignored the override, so e2e runs loaded
  the real `~/.tau/extensions` (and hung on a Feishu WebSocket).
- CLI e2e: sandbox teardown retries `rm` on Windows `EBUSY` (a just-exited child
  still holding its cwd).
- Kernel: session file paths reuse the host directory's separator (Windows: a
  mixed `C:\...\dir/file` `parentSession` no longer disagrees with `path.join`).
- CLI e2e: the SIGINT test is skipped on Windows (`child.kill("SIGINT")` cannot
  deliver a signal there).
- Repo: `.gitattributes` pins LF line endings (Windows `core.autocrlf` produced
  phantom modifications across the tree).
- examples/flutter/mcp-server: `--tunnel` — spawns the system `cloudflared`
  for a public https Quick Tunnel URL (printed with the token for the phone
  app); auth hardening (constant-time token compare, per-IP exponential
  lockout after repeated failures).

## [0.2.0] - 2026-07-21

### ⚠ Breaking
- Kernel/CLI/TUI: multi-tool batches now execute **in parallel by default**
  (P18, pi's `ToolExecutionMode` default). Preflight (extension `tool_call`
  hooks, validation, policy/approval) stays sequential in assistant source
  order and tool results still land on the wire in source order, but
  `tool_execution_update`/`tool_execution_end` extension events and TUI tool
  cards now interleave in completion order. Event-order observers (extensions,
  renderers) that assumed strict per-tool sequencing are affected. Restore the
  old behavior with `AgentOptions.toolExecution: "sequential"`,
  `--tool-execution sequential`, or `TAU_TOOL_EXECUTION=sequential`; a tool
  marked `executionMode: "sequential"` downgrades its whole batch.
- Kernel: `runCompaction`, `generateSummary`, `completeText`, and
  `generateBranchSummary` now take a `ChatTransport` instead of
  `(platform, config)` (P16); `generateBranchSummary` reads the token budget
  from `options.contextWindow`. Callers going through `Agent` are unaffected.
- CLI/TUI now default to `--permission-mode supervised` (P15): medium/high-risk
  tool calls (any bash command, any file write) prompt for approval in a TTY
  and are **denied** in headless (piped `-p`) runs. Restore the old behavior
  with `--permission-mode autonomous` or `TAU_PERMISSION_MODE=autonomous`.
  The kernel library default stays `autonomous` — `new Agent(...)` consumers
  are unaffected unless they opt in.

### Added
- Kernel: `ChatTransport` injection seam (P16, D3's reserved extension point).
  `AgentOptions.transport` swaps the wire protocol per agent; the default
  `createOpenAICompatTransport(platform, config)` wraps the existing client
  with zero behavior change. The agent loop, compaction, and branch summaries
  all speak through the seam; subagents inherit it. New exports:
  `ChatTransport`, `TransportRequest`, `createOpenAICompatTransport`,
  `withStallTimeout`, the summary wire-framing constants, and an optional
  `OpenAICompatConfig.api` label. `ThinkingContent` gains pi's optional
  `thinkingSignature`/`redacted` fields; `streamChatCompletion` accepts
  `maxTokens`.
- `@yophon/tau-ext-provider-anthropic` (new package): pure-Platform Anthropic
  Messages transport — hand-written protocol (no SDK), kernel SseParser,
  bare-engine safe. Native thinking streaming (signature round-trip,
  redacted blocks), tool_result **images as base64 blocks** (no more
  `[image omitted]` on this path), `cache_control` auto placement (system +
  last tool + last user message, pi's layout), usage cacheRead/cacheWrite
  truth (combines with `--pricing` for real costs), pi's stop_reason mapping
  and message transforms (dropped error/aborted turns, synthetic results for
  orphaned tool calls, cross-model degradation).
- CLI: `--provider anthropic` / `TAU_PROVIDER` (flag validates hard, env
  warns and degrades). With it, `--base-url` becomes optional
  (api.anthropic.com), an API key is required, `/model` switches propagate to
  the transport, and `/thinking` levels map onto Anthropic budget tokens
  (pi's defaults: minimal 1024 / low 2048 / medium 8192 / high+xhigh 16384).
- Purity gate now covers pure-Platform extension packages (ext-mcp-http,
  ext-provider-anthropic): same source scan as the kernel plus a neutral
  esbuild bundle with only the kernel external.
- Kernel: first-class permission system (P15, D20 — no pi counterpart).
  `PermissionMode` (read-only/supervised/autonomous/bypass) × static risk
  rules (protected paths, dangerous bash patterns) → allow/ask/deny before
  every tool execution; `ask` resolves via `AgentOptions.onApproval` ??
  `ui.confirm` and degrades to deny when neither exists. Denials are normal
  error tool results — the loop continues. Subagents inherit the permission
  stance. New exports: `PermissionMode`, `RiskLevel`, `PolicyDecision`,
  `ToolPolicy`, `ApprovalRequest`, `createDefaultPolicy`,
  `resolvePolicyAction`, `DEFAULT_PROTECTED_PATHS`, `validateToolArgs`.
- Kernel: tool arguments are validated against the tool's JSON Schema
  (subset) before execution; malformed calls return an error result the
  model can self-correct. Extension tools may self-declare risk via
  `registerTool(tool, { risk })` (built-in names cannot be downgraded).
  `createCodingTools(caps, { mode: "read-only" })` registers only `read`.
- CLI/TUI: `--permission-mode` / `TAU_PERMISSION_MODE`; approval prompts
  (REPL `[y]es/[a]lways/[N]o`, TUI "Allow once / Always allow / Deny"
  selector); "always allow" persists per (tool, rule fingerprint) to
  `~/.tau/permissions.json`; the TUI footer shows the active mode.
- host-node: `digestDirectory` — trust records in `~/.tau/trust.json` now pin
  a sha256 content digest of the project extensions directory; changed
  content re-triggers the trust question (legacy boolean entries are
  upgraded in place without re-asking).
- Kernel: optional `AgentOptions.pricing` (`ModelPricing`, USD per million
  tokens) fills `usage.cost` on assistant messages; without it cost stays
  zero ("unknown"). tau still ships no pricing data — hosts supply prices.
  Cache token prices are optional and uncounted when omitted. New exports:
  `ModelPricing`, `computeUsageCost`.
- CLI/TUI: `--pricing "in=0.5,out=2[,cacheRead=...][,cacheWrite=...]"` flag
  and `TAU_PRICING` env; the TUI footer shows real accumulated cost when set.

### Changed
- Kernel: token estimation is now CJK-aware (P14). CJK-range characters count
  ~1 token each instead of pi's chars/4, which undercounted Chinese/Japanese/
  Korean text 3-4x and delayed auto-compaction. Mixed/CJK-heavy sessions will
  see compaction trigger earlier (a correction, not a regression); pure-ASCII
  behavior is mathematically unchanged. New export: `estimateStringTokens`.
- Kernel: the compaction summary prompts append an identifier-preservation
  rule (UUIDs, hashes, URLs, paths must be preserved verbatim) so summaries
  can no longer strand the agent by paraphrasing opaque identifiers.

## [0.1.1] - 2026-07-17

### Added
- `@yophon/tau-ext-mcp-http` — zero-dependency Streamable HTTP MCP client
  built entirely on the kernel's `Platform` seam, so it runs on bare engines
  (QuickJS/JavaScriptCore via flutter_js) where the official SDK cannot.
  Idempotent `connect()` with silent offline degradation and 404 re-handshake;
  protocol pinned to `2025-06-18` with negotiated fallback.
- Kernel: optional `PlatformResponse.headers` (`PlatformResponseHeaders.get`)
  so header-dependent consumers (MCP-Session-Id, content-type) work; the
  default platform passes native headers through, adapters may omit them.
- `examples/flutter/` — phone-side agent (kernel in flutter_js) plus a
  zero-tau computer-side MCP server; bare-engine MCP round-trip e2e
  (`smoke:quickjs:mcp`) in CI.

## [0.1.0] - 2026-07-16

Initial release.

- `@yophon/tau-kernel` — runtime-agnostic agent kernel: OpenAI-compatible
  streaming, tools, extensions (25+ pi-mirrored hooks), pi v3 sessions,
  compaction, branching, retry/stall-watchdog, pure-ES UTF-8 decoder.
- `@yophon/tau-host-node` / `host-browser` / `host-weapp` / `host-rn` —
  capability providers and Platform adapters for Node, browsers (OPFS),
  WeChat mini-programs, and React Native (Expo).
- `@yophon/tau-cli` — terminal frontend (`tau`): readline REPL, pi-tui TUI,
  one-shot `-p` mode; ships npm-shrinkwrap.json.
- `@yophon/tau-ext-subagents` / `ext-mcp` / `ext-resources` — subagent `task`
  tool, MCP client bridge, pi-compatible skills & prompt templates.
