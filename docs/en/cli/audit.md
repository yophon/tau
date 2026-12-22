# Audit log

tau records every run and every tool call in a local audit log: which entry point triggered it, which tools it called, who allowed or denied each call, and how many tokens and how much money it used. Use `tau audit` to answer questions such as "which commands did it actually run yesterday", "which calls did a rule allow automatically", or "which tools that reach external services did the model call".

```bash
tau audit                                     # runs of the last day, grouped by run
tau audit --since 7d --decision rule_allow    # calls a permission rule allowed in the last week
tau audit --external                          # calls to MCP and web tools
tau audit --tool bash --status error          # bash calls in runs that ended in an error
tau audit --json                              # raw records, one JSON object per line
```

`tau audit` only reads local files; it needs no model and no key. A "run" here is the stretch from when you send a prompt until the model stops working.

## Output

By default the output is grouped by run, newest first. Each run is one line, with its tool calls indented below it, and the last line gives the location of the session file:

```text
2026-12-15 10:32  repl  user  deepseek-flash  2 tool(s)  12.3k tok  $0.0042  ok 45s
    ✓ read (low)  mode  src/parser.ts
    ✓ bash (medium)  user_once  npm test
    session /home/me/.tau/sessions/work-proj/019a….jsonl #a1b2c3
```

- The first line shows, in order: start time, entry point, trigger, model, number of tool calls, total tokens, cost, result, and duration. A run that has not finished shows `running`.
- The entry point column shows `repl` rather than `tui`; see "Which process the entry point refers to" below for why.
- Each tool line shows, in order: success (`✓`) or failure (`✗`), tool name, risk, decision source, whether it is an external tool (`external`), and an argument summary. Calls that were denied and never ran also get a line, marked `✗`.
- The final `session` line appears only when the session has a saved file; after `#` is the ID of the entry the run ended on. Sessions run with `--no-session` have no such line.
- When no records match, the output is `Nothing recorded for that range.`.

## Options

| Option | Meaning |
|---|---|
| `--since <time>` | Start time: a relative time such as `7d` or `24h` (only days `d` and hours `h`), or a date. Defaults to `1d` |
| `--until <time>` | End time, in the same formats |
| `--host <entry point>` | Only one entry point: `tui`, `repl`, `print`, `json`, `rpc`, `acp`. Read "Which process the entry point refers to" below before using it |
| `--trigger <type>` | Only one kind of trigger: `user`, `rpc`, `acp` |
| `--tool <tool name>` | Only runs that called this tool, listing only this tool's calls. Use the full tool name, such as `bash` or `mcp__github__create_issue` |
| `--decision <source>` | Only calls with this decision source; see the values below |
| `--status <result>` | Only runs whose result is `ok`, `error`, or `aborted`. Runs that have not finished are excluded |
| `--external` | Only runs that called external tools, listing only those calls |
| `--limit <n>` | Maximum number of runs to show; defaults to 50 |
| `--json` | Prints raw records, one JSON object per line |
| `--kind <run\|tool>` | Used with `--json` to print only run records or only tool call records |

- Separate an option from its value with a space. A form like `--since=7d` is not recognized; tau does not report an error but uses the default instead.
- A date with only a day (`2026-10-18`) means 00:00 UTC, which is 8 a.m. that day in a UTC+8 time zone. To start from local midnight, write `2026-10-18T00:00`.
- `--tool`, `--decision`, and `--external` can be combined; a call is listed only when it matches all of them.
- A misspelled value does not cause an error; it simply finds no records.

`tau audit --help` also lists two options, `--schedule` and `--channel`, plus `--kind message` and values such as `gateway`, `chat`, and `schedule`. These only match records written by older versions of tau; the current version does not produce such records.

## What is recorded

The log lives under `~/.tau/audit/`, one file per day named `YYYY-MM-DD.jsonl` (by local date). Files are created with 0600 permissions (readable and writable only by you; does not apply on Windows). Logs are kept for 30 days; older files are deleted the next time tau writes to the log.

| Record | Content |
|---|---|
| Run start and run end (`kind: "run"`, `phase` is `start` or `end`) | Entry point `host`; trigger `trigger`; working directory `workspace`; session file and the entry ID it ended on, `session` (absent when the session has no saved file). The end record also has: model `model`; input, output, and cache read/write token counts `usage`; cost `cost`; result `status` (`ok`, `error`, `aborted`); duration `durationMs`; number of tool calls `toolCalls` |
| Tool call (`kind: "tool"`) | Tool name `name`; risk `risk`; argument summary `summary`; decision source and matched rule `decision`; whether it is an external tool `external`; duration `durationMs`; success `ok`. `risk` is present only for the built-in file and command tools and for calls that went through rules or approval; `summary` is absent when `audit.details` is `none` |

Every record also has `at` (a millisecond timestamp), `runId` (shared by all records of the same run), `host`, and `pid`. With `--json`, a run's start record, tool call records, and end record each take one line, and `runId` ties them together.

### Which process the entry point refers to

The `host` (entry point) in a record describes how **the tau process running this session** was started, not which interface you connected with. The two differ when you use the resident server (daemon):

| How you use tau | Recorded `host` | Recorded trigger |
|---|---|---|
| Running `tau` to open the terminal interface (default), with the session in the resident server | `repl` | `user` |
| `tau --mode acp` (editor integration, default), with the session in the resident server | `repl` | `user` |
| `tau --no-daemon` opening the terminal interface, with the session in this process | `tui` | `user` |
| `tau --mode acp --no-daemon` | `acp` | `acp` |
| Line-based interface `tau --repl` | `repl` | `user` |
| One-shot prompt `tau -p` | `print` | `user` |
| `tau --mode json`, `tau --mode rpc`; see [Programmatic control](automation.md) | `json`, `rpc` | `user`, `rpc` |

In other words, the terminal interface hands its sessions to the resident server by default, and all those runs are recorded as `repl`, indistinguishable from records of the line-based interface. `--host tui`, `--host acp`, and `--trigger acp` only find the part that did not go through the resident server. To see all activity from the terminal interface and your editor, leave out `--host` and narrow the range with conditions such as `--since` and `--tool`, or print with `--json` and filter by `workspace` (the working directory).

### Decision sources

The `decision.source` of a tool call record says why the call ran or did not run:

| Source | Meaning |
|---|---|
| `mode` | The current permission mode allowed it directly, without asking |
| `rule_allow`, `rule_deny` | A permission rule allowed or denied it. `decision.rule` is the matched rule and the file it is in |
| `user_once` | You chose allow at the approval. `Allow once` and the second option (`Always allow in this project: …`, `Allow all edits this session`) are both recorded as this value |
| `user_reject` | You chose deny at the approval |
| `cancelled` | The call was cancelled while waiting for approval (the whole turn was interrupted, a subagent was stopped, a script timed out), and nobody decided |
| `hook_allow` | A hook approved it (`permissionDecision: "allow"` from `PreToolUse`, or `allow` from `PermissionRequest`) |
| `hook` | A hook or extension blocked it, including blocked reads of credential files |
| `policy_deny` | The mode or a built-in protection denied it directly, for example a write in the `read-only` mode, or a call that needs asking in the `ci` mode; also calls tau itself did not run, for example for an unknown tool or invalid arguments |
| `no_approver` | Approval was needed, but nobody could be asked in this run (for example `-p` when standard input is not a terminal, or `--mode json`) |

See [Permissions](permissions.md) for what rules, modes, and approvals mean.

### What is not recorded

- The audit log records only metadata. The full conversation and tool output are in the session file. When the session has a saved file, the run record carries its path. A session run with `--no-session` has no saved file, so its run records have no `session` field and the conversation cannot be looked up afterwards.
- Tool arguments are recorded as a one-line summary by default, at most 160 characters, with known secret values replaced. For `bash` and `powershell` the summary is the command, for `web_fetch` the URL, and for `web_search` the query. Other tools use the first non-empty argument in the order `path`, `file_path`, `pattern`, `url`, `query`, `command`, `content`; when none of these exists, the summary is the JSON of the whole argument object.
- To record no arguments at all, write this in `~/.tau/settings.json`:

```json
{ "audit": { "details": "none" } }
```

This key is read only from global settings. tau reads it each time a session opens, so after you change it, newly opened sessions record with the new value without restarting the resident server. Sessions already open keep recording with the old value, and `/reload` does not change that.

### Cost

Cost is computed from the model's `cost` (US dollars per million tokens) in `~/.tau/models.json`, or from `--pricing` on the command line. When a run used tokens but the computed cost is 0, tau treats the price as unknown: `cost` in the record is `null`, the output shows `cost ?`, and only the token counts are available. The most common cause is a model with no prices configured; models whose price is set to 0 (such as local models) also show `cost ?`.

### External tools

`external` is assigned by tool name: tools provided by MCP servers (names starting with `mcp__`), `web_fetch`, and `web_search` carry this mark, and no other tool does. It answers "which tools that reach external services did the model call". Keep three things in mind when reading it:

- The mark ignores the call's result. Calls denied by a rule or by you at an approval also carry `external`, but they sent no request. Calls whose decision source is `rule_deny`, `policy_deny`, `user_reject`, `hook`, `no_approver`, or `cancelled` never ran.
- The mark ignores where the request went. An MCP server running on your machine, or a `web_fetch` to `localhost`, also carries `external`.
- No mark does not mean no network access. `curl` or `git push` inside `bash` does not carry `external`; to check such commands, use `tau audit --tool bash` and look at the argument summaries.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Output is `Nothing recorded for that range.` | By default only the last day is shown; widen it with `--since 7d`. Records older than 30 days have been deleted. If you used `--host tui` or `--host acp`, remove it and try again: sessions that go through the resident server are recorded as `repl` |
| Error `since: "…" is not like 7d, 24h or 2026-10-01` | Times accept only relative forms in days (`d`) or hours (`h`), or dates. A malformed `--until` reports the same message, also starting with `since:` |
| A line `audit: …` appears on standard error | Writing the log failed (the directory is not writable, for example). The run is not affected and the warning appears only once per session, but later records will be missing. When the session runs in the resident server, the server process prints this line, so it does not appear in your terminal |
| The cost shows `cost ?` | The model has no prices configured, or its price is 0 |
| Searching by date, the start is off by a few hours | A date with only a day means 00:00 UTC. For local time, write `--since 2026-10-18T00:00` |
| You cannot find calls where you chose `Always allow in this project` at the approval | That call is recorded as `user_once`. Later calls allowed by the rule it saved are recorded as `rule_allow`. Edits after you choose `Allow all edits this session` are recorded as `mode` |

## Related

- [Permissions](permissions.md): modes, rules, and approvals
- [Hooks](hooks.md): how hooks approve and block calls
- [Settings](settings.md): `audit.details`
- [Programmatic control](automation.md): the `json`, `rpc`, and `acp` entry points
- [Troubleshooting](troubleshooting.md)
