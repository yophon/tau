# Driving tau from a program: JSON, RPC, ACP

This page covers how to drive `tau` from a script, your own program, or an editor instead of the terminal interface (TUI). All three ways communicate over standard input and output, and they use the same sessions, extensions, permission rules, and model configuration as interactive use.

```bash
# One prompt in, a stream of JSON events out, then exit
tau --mode json -p "Review this repository" | jq -c 'select(.type == "tool_execution_end")'
```

## Choosing one

| Mode | Good for | Input | When the process ends |
|---|---|---|---|
| `--mode json` | Scripts and CI: ask one question and get the full event stream | A prompt from `-p` or standard input | When this run ends |
| `--mode rpc` | Driving one session over time from your own program: multi-turn conversations, steering mid-turn, switching models | One JSON command per line on standard input | When standard input closes |
| `--mode acp` | Editors that support the [Agent Client Protocol](https://agentclientprotocol.com) | JSON-RPC messages from the editor | When the editor closes the connection |

If you only want the final text and not the event stream, use `tau -p "..."`; see [Installation and first run](install.md). For a JSON value you can parse directly, add [`--output-schema`](#--output-schema-just-one-json-value). To let several clients attach to the same session at once (terminal, editor, phone), use the resident server and the `tau/1` protocol; see [Resident server](daemon.md).

## Conventions shared by all three

- **Standard output carries only protocol records.** Warnings, logs, and all other output go to standard error.
- **One record per line.** Each record is one JSON value ending in a line feed (LF); a carriage return (CR) at the end of the line is stripped. Split only on LF when reading: strings may contain U+2028 and U+2029, and Node's `readline` breaks lines at those two characters, so do not use it.
- **No prompts when nobody can answer.** In these modes `tau` never shows prompts in the terminal. In `--mode json`, tool calls that need approval are denied outright; `--mode rpc` and `--mode acp` hand approvals and dialogs to the program driving them.
- **The same goes for project trust.** When a directory has project-level extensions, settings, skills, or MCP server configuration, `tau` first has to confirm whether the directory is trusted. `--mode json` cannot ask, so for a project not trusted before, these project-level resources are not loaded (the `permissions.deny` and `permissions.ask` rules in project settings still apply regardless of trust). `--mode rpc` and `--mode acp` send the question to the client.
- **Other programs must start `tau` with the full command.** The `tau` in these docs is a shell alias defined on the [installation page](install.md#running-from-source), and it only works in a shell. In editor configuration and child processes, write `node --disable-warning=ExperimentalWarning <repo path>/packages/cli/src/main.ts` followed by the same arguments.

## `--output-schema`: just one JSON value

```bash
tau -p "Which version does package.json name, and how many dependencies are there?" --output-schema answer.schema.json
```

`answer.schema.json` is a JSON Schema file. The model uses its tools as usual and hands in a value that matches the schema at the end. When the value does not match, `tau` has the model answer again, at most twice. For the supported keywords, see [Structured output](../embed/structured-output.md#supported-schemas).

- **Standard output carries that value alone**, ready for `jq` or `JSON.parse`. Everything else goes to standard error.
- **Without a valid value, standard output is empty.** The reason and the model's last answer go to standard error, and the exit code is 1, or 130 when cancelled with Ctrl+C.
- **It works with `-p` only**, not with `--mode` or `serve`. `-c`, `--session` and `@file` work as usual.
- **Tool calls that need approval are denied**, as with `--mode json`.
- **With a bad schema file the model is not asked**; `tau` reports the error and exits.

## `--mode json`: one prompt, a stream of events

```bash
tau --mode json -p "Summarize README.md" > events.jsonl
echo "Summarize README.md" | tau --mode json --no-session
tau --mode json -p "What is in this picture?" @screenshot.png
```

The prompt comes from `-p`. Without `-p`, when standard input is a pipe or a file, its whole content is read (with surrounding whitespace trimmed). When run directly in a terminal, standard input is not read. `@file` arguments work: the content of a text file is placed before the prompt and merged into it, and images become attachments; you can also give only `@file` with no prompt. Any other words on the command line are not treated as the prompt; they cause an error and exit. Options such as `-c`, `--session`, `--no-session`, `--permission-mode`, `--allowed-tools`, and `--worktree` mean the same as in interactive use.

### Output

The first line is the session header, followed by one event per line:

```json
{"type":"session","version":3,"id":"…","timestamp":"…","cwd":"/path/to/project"}
```

`version` is the version of the session file format. The session header is present even with `--no-session`, in which case its `id` is generated for this run only.

| Event `type` | Fields | Meaning |
|---|---|---|
| `agent_start` | | A run starts |
| `turn_start` | | A request is sent to the model |
| `message_start` | `message` | A message starts (user message, assistant reply, tool result) |
| `message_update` | `usage`, `assistantMessageEvent` | An increment of the assistant reply; see the next table |
| `message_end` | `message` | A message ends; `message` is the full content |
| `tool_execution_start` | `toolCallId`, `toolName`, `args` | A tool starts executing |
| `tool_execution_update` | `toolCallId`, `toolName`, `args`, `partialResult` | A new piece of output from a running tool, in `partialResult.content[0].text` |
| `tool_execution_end` | `toolCallId`, `toolName`, `result`, `isError`, `durationMs` (may be absent) | A tool finishes executing |
| `turn_end` | `message`, `toolResults` | A request and its tool calls finish |
| `agent_end` | `messages`, `willRetry` (always `false`) | A run ends; `messages` is the whole conversation |
| `agent_settled` | `aborted` | The run has fully stopped, with no queued follow-up messages |
| `compaction_end` | `reason`; `result` on success; `aborted` on failure, possibly with `errorMessage` | Context compaction finishes |
| `auto_retry_start` | `attempt`, `maxAttempts`, `delayMs`, `errorMessage` | A request failed and is about to be retried |
| `auto_retry_end` | `success`, `attempt`, `finalError` (on failure) | Retrying finishes; `attempt` 0 means the service asked for too long a wait and nothing was retried |
| `session_info_changed` | `name` (may be absent) | The session was renamed |

For tool calls made by other tools (for example, tools called inside a script tool), the three `tool_execution_*` events also carry `parentToolCallId`.

The `type` of `message_update.assistantMessageEvent`:

| `type` | Fields |
|---|---|
| `text_start`, `text_delta`, `text_end` | `contentIndex`; `text_delta` carries `delta`, `text_end` carries the full `content` |
| `thinking_start`, `thinking_delta`, `thinking_end` | Same as above; the content is the model's reasoning text |
| `toolcall_start` | `contentIndex`, `id`, `toolName` |
| `toolcall_delta` | `contentIndex`, `delta` (the JSON text of the complete arguments, all at once) |
| `toolcall_end` | `contentIndex`, `toolCall` |

When a failed request is retried, the failed attempt's `message_end` and `turn_end` come first, followed by `auto_retry_start`. To judge the outcome of the whole run, look at the exit code, not at an error reply partway through.

### Exit codes

| Exit code | Meaning |
|---|---|
| 0 | Completed normally |
| 1 | An error, or the reply was cut off at the length limit |
| 130 | Aborted (received SIGINT) |

### Compatibility with pi's JSON mode

Event names and shapes match pi's [JSON mode](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/json.md), so most consumers written for pi work as they are. The differences:

- Tool calls arrive whole, so each tool call is always three records: `toolcall_start`, one `toolcall_delta` with the complete arguments, and `toolcall_end`.
- The user message's `message_start` and `message_end` come before `agent_start`.
- There are no `queue_update`, `entry_appended`, or `thinking_level_changed` events.

## `--mode rpc`: long-running, driven by commands

```bash
tau --mode rpc --no-session
```

After it starts, write commands to standard input one per line and read records from standard output one per line. When standard input closes, commands in progress finish and the process exits.

```json
{"id":"1","type":"prompt","message":"List the files in this directory"}
{"id":"1","type":"response","command":"prompt","success":true,"data":{"disposition":"started"}}
```

Each command is a JSON object whose `type` is the command name. It can carry an `id`, which the response echoes back; `id` must be a string, and an `id` of any other type, such as a number, does not appear in the response. Every command gets exactly one response. On success it has `success: true` and the result in `data` (commands with no result have no `data`); on failure it has `success: false` and the reason in `error`. Commands are handled concurrently, so responses may not arrive in the order of the commands; match them by `id`.

`-c`, `--session`, and `--no-session` decide which session opens at startup, with the same meaning as in interactive use. `--resume`, `--worktree`, `@file` arguments, and a prompt on the command line are not available in this mode and cause an error and exit; `-p` is ignored. Prompts can only be sent with the `prompt` command.

### Writing the read loop

Three kinds of records are interleaved on standard output; tell them apart by `type`. Do not write it as "send a command, then wait only for the response with the same `id`":

| Record | How to recognize it | What to do |
|---|---|---|
| Command response | `type` is `"response"` | Match it to its command by `id` |
| UI request | `type` is `"extension_ui_request"` | When `method` is not `notify`, you must reply with an `extension_ui_response`; see [UI requests and approvals](#ui-requests-and-approvals) |
| Session event | Any other `type` (`agent_start`, `message_update`, and so on) | The same as JSON mode events, without the session header |

Three common mistakes:

- **The response to `prompt` only means the turn has started.** The model's reply comes in later session events; the `agent_settled` event marks that the turn has fully ended.
- **UI requests arrive mid-turn.** When a tool needs approval, the session stops and waits for an `extension_ui_response`; without an answer, neither the later events nor `agent_settled` arrive.
- **A UI request may come first at startup.** When the working directory has project-level resources and no trust record yet, the first record is the project trust question. Until it is answered, the session is not open yet, and any commands sent in the meantime wait in a queue with no response.

### Three kinds of identifiers

Commands use three kinds of identifiers. They serve different purposes and are not interchangeable:

| Identifier | Where it comes from | Where it is used |
|---|---|---|
| Session ID | `sessionId` from `get_state` | Identifies a session; `--session <id>` on the command line |
| Session file path | `sessionFile` from `get_state` (absent with `--no-session`; a new session's file is created on disk with its first entry, such as a name or the first message) | `sessionPath` of `switch_session`; `--session <path>` on the command line |
| Entry ID | The `id` of each entry returned by `get_entries` or `get_tree` | `entryId` of `fork`. An entry is one record in the session file, such as a message |

### Commands

| Category | Command (arguments) | `data` |
|---|---|---|
| Conversation | `prompt` (`message`, optional `images`, `streamingBehavior`) | `{ disposition }`: `started`, `queued`, or `handled` |
| | `steer` (`message`, optional `images`): inserted into the running turn | `{ disposition }`: `queued` or `handled` |
| | `follow_up` (`message`, optional `images`): queued after this turn | `{ disposition }`: `queued` or `handled` |
| | `abort`: stops the current turn, or a compaction or `bash` command in progress | |
| | `clear_queue`: takes back queued messages | `{ steering, followUp }`, each an array of strings |
| Session | `new_session` | `{ cancelled }` |
| | `switch_session` (`sessionPath`: the session file path; relative paths resolve against the working directory) | `{ cancelled }` |
| | `fork` (`entryId`): copies up to just before this entry and switches to the copy | `{ cancelled }`; also `text` when the entry is a user message |
| | `clone`: copies everything up to the current position and switches to the copy | `{ cancelled }` |
| | `set_session_name` (`name`) | |
| | `get_entries` | `{ entries }`: all entries in the session file |
| | `get_tree` | `{ leafId, nodes }`, each node with `id`, `parentId`, `type`; `leafId` is the current position |
| | `export_html` (optional `outputPath`) | `{ path }`: the absolute path of the written file |
| State | `get_state` | See the next table |
| | `get_messages` | `{ messages }` |
| | `get_session_stats` | `sessionId`, `sessionFile` (when saved), `userMessages`, `assistantMessages`, `toolResults`, `totalMessages`, `tokens` (`input`, `output`, `cacheRead`, `cacheWrite`, `total`), `cost` |
| | `get_last_assistant_text` | `{ text }`; `null` when there is no reply |
| | `get_commands` | `{ commands }`: extension commands, skills, and prompt templates, each with `name`, `description`, `source` (`"skill"` or `"extension"`) |
| Model | `set_model` (`modelId`, optional `provider`) | `{ model: { id, display } }`; `display` is `provider/id` or the model id |
| | `get_available_models` | `{ models }`, each with `provider`, `id`, and possibly `name`, `contextWindow`, `maxTokens`, `reasoning` |
| | `set_thinking_level` (`level`) | |
| | `get_available_thinking_levels` | `{ levels }`: `default` plus all reasoning levels |
| Permissions | `set_permission_mode` (`mode`) | |
| | `get_permission_mode` | `{ mode }` |
| Other | `compact` (optional `customInstructions`) | `{ summary, tokensBefore }`; `{ compacted: false }` when no compaction is needed |
| | `bash` (`command`): runs a command and records its output in the context | `{ output, exitCode, cancelled }` |
| | `abort_bash`: same as `abort` | |
| | `list_background_tasks` | `{ tasks }`, each with `id`, `command`, `outputPath`, `status` (`running`, `completed`, `failed`, `killed`), `startedAt`, and possibly `description`, `pid`, `exitCode`, `endedAt` |
| | `stop_background_task` (`taskId`) | `{ task }` |

The `data` of `get_state`:

| Field | Meaning |
|---|---|
| `model` | `{ provider, id }`. `provider` is an empty string when the model does not come from `~/.tau/models.json` |
| `thinkingLevel` | The reasoning level; `"default"` when using the model's default |
| `permissionMode` | The permission mode |
| `isStreaming` | Whether a turn is running |
| `isCompacting` | Whether the context is being compacted |
| `sessionId` | The session ID |
| `sessionFile` | The session file path. Absent with `--no-session` |
| `sessionName` | The session's name. Absent when it has no name |
| `messageCount` | Number of messages in the conversation, not counting the system prompt |
| `pendingMessageCount` | Only 0 or 1: 1 means a steering or follow-up message is queued, not the number queued. Use `clear_queue` to get the actual content |
| `autoCompactionEnabled` | Whether `tau` knows the current model's context window size. Without it, no automatic compaction happens; it does not reflect `compaction.enabled` in settings |

Notes:

- **Sending `prompt` while running** requires `streamingBehavior: "steer"` or `"followUp"` to say whether the message goes into this turn or after it; otherwise the response is the error `The agent is running: pass streamingBehavior "steer" or "followUp".`. The exception is when `message` is a slash command: the command runs and responds first, whether or not a turn is running; see [Slash commands in `prompt`](#slash-commands-in-prompt).
- **`steer` and `follow_up`** are available only while a turn is running; otherwise the response is the error `No turn is running`.
- **`disposition`** is `started` when a new turn started, `queued` when the message was queued into the running turn, and `handled` when a command or extension took the message and it was not sent to the model.
- **`images`** is an array shaped like `[{ "data": "<base64>", "mimeType": "image/png" }]`.
- **Reasoning level** can be `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`; `default` and `off` mean the model's default. Any other value fails with `Unknown thinking level: <value>`.
- **Permission mode** can be `read-only`, `supervised`, `ci`, `accept-edits`, `autonomous`, or `bypass`; see [Permissions](permissions.md) for their meaning. Any other value fails with `Unknown permission mode: <value>`.
- **The `provider` of `set_model`** is a provider name in `~/.tau/models.json`; switching across providers also switches the connection protocol. When `modelId` is not in the model table, it is used as a model id on the current provider. When the same id exists under several providers and no `provider` is given, it fails and asks for `provider/id`. When an extension refuses the switch, the response is the error `Model switch cancelled`, possibly followed by a reason.
- **The `text` of `fork`** is the text of the user message that was forked, so the client can put it back in the input box. It is absent when the entry is not a user message, and an empty string when the message has images (its content is not plain text).
- **`fork`, `clone`, and `set_session_name`** need the session to have a saved file; with `--no-session` they fail with `No session file (--no-session)`.
- **For `new_session`, `switch_session`, `fork`, and `clone`**, `cancelled: true` means an extension refused the switch.
- **`export_html`** without `outputPath` writes to the working directory: the file name is `tau-session-<first 8 characters of the session ID>.html` when the session has a saved file, and `tau-session-export.html` with `--no-session`. A relative `outputPath` resolves against the working directory.
- **`compact`** responds with the error `Compaction cancelled` when an extension cancels it, and `Compaction aborted` when `abort` stops it.
- **The `output` of `bash`** is standard output followed by standard error. When an extension refuses to run it, `cancelled: true`, `exitCode: -1`, and `output` is the reason for refusing.
- **Wrong argument types** produce an error response, for example a missing `message`: `"message" must be a string`.

### Slash commands in `prompt`

A `message` starting with `/` is handled as a command first. This step ignores whether a turn is running, so slash commands sent while running need no `streamingBehavior`:

- Commands registered by extensions (including `/skill:<name>` and prompt templates) run immediately. If the command sends a prompt, it starts a turn (queued after the running turn if there is one), and the response is `disposition: "started"`; otherwise the response is `handled`, and the command's text output comes through a `notify` UI request. When a hook blocks it, the response is also `handled`, and the `notify` text is `/<command> blocked` plus the reason.
- `/compact`, `/model`, `/thinking`, `/mode`, `/name`, and `/new` are run by `tau`. The response is `disposition: "handled"`, and the result text comes through a `notify` UI request, such as `Permission mode: read-only.`.
- Commands that only make sense in a terminal (`/help`, `/hotkeys`, `/clear`, `/copy`, `/tools`, `/settings`, `/reasoning`, `/quit`, `/exit`) are not run. The response is `handled`, with an explanation through `notify`: `/help is a terminal command; it does nothing here.`.
- Anything else that is not recognized is sent to the model as an ordinary prompt. Text like `/path/to/file` is not a command: command names may contain only letters, digits, underscores, colons, and hyphens.

### UI requests and approvals

Extension dialogs, the project trust question, and tool approvals are all sent to the client as `extension_ui_request` records, and the client replies with an `extension_ui_response` carrying the same `id`:

```json
{"type":"extension_ui_request","id":"ui-3","method":"confirm","title":"Trust this directory and load its project resources?","message":"…"}
{"type":"extension_ui_response","id":"ui-3","confirmed":true}
```

| `method` | Fields in the request | Fields in the response |
|---|---|---|
| `confirm` | `title`, `message` (optional) | `confirmed: true \| false` |
| `select` | `title`, `options` | `value`: the selected option |
| `multiselect` | `title`, `options` | `values`: the selected options; an empty array counts as no answer |
| `input` | `title`, `placeholder` (optional) | `value` |
| `editor` | `title`, `prefill` (optional) | `value` |
| `notify` | `message`, `notifyType` (`info`, `warning`, `error`) | No response needed |

Any request can be cancelled with `{"type":"extension_ui_response","id":"…","cancelled":true}`; cancelling a `confirm` is the same as answering no. Extension forms are split into one request per field. After standard input closes, all unanswered requests are treated as cancelled. A response whose `id` matches no pending request is ignored.

**Always answer these requests.** The session does not continue while it waits for an answer, and the project trust question at startup arrives this way too (`method` is `confirm`, with a title like the example above). `notify` carries informational text: slash command output, extension notifications, and explanations of retries and errors.

**A tool approval** is a `select` with extra fields. Here is the request sent when the model wants to run `npm test` in the `supervised` mode:

```json
{"type":"extension_ui_request","id":"ui-7","method":"select","title":"bash wants to run: npm test (medium risk). \"Always allow\" = Always allow in this project: Bash(npm test *)","options":["Allow once","Always allow","Deny"],"approval":{"toolCallId":"…","toolName":"bash","args":{"command":"npm test"},"risk":"medium"}}
{"type":"extension_ui_response","id":"ui-7","value":"Allow once"}
```

Answer with `value` set to `"Allow once"`, `"Always allow"`, or `"Deny"`; any other answer (including cancelling) counts as deny.

- The `title` has the shape `<tool> wants to run: <argument summary> (<risk> risk)`. The argument summary is the first string argument, cut off past 120 characters. When the call comes from a subagent, `wants to run` is followed by an extra `(subagent <name>)`.
- When the `"Always allow"` option is present, the `title` ends with an extra `. "Always allow" = <description>` that says what choosing it saves: for command calls, a permission rule written to the project's local settings (`Bash(npm test *)` in the example); for file edits, `Allow all edits this session` (edits are allowed for this session).
- When "always allow" does not fit this call (for example, a write to a protected path, or a call forced to ask by an `ask` rule), `options` has no `"Always allow"`, and the `title` lacks that sentence.
- `approval.risk` is `low`, `medium`, or `high`. Ordinary commands and file edits are `medium`; calls that match a dangerous command pattern (such as `rm -rf`) or write to a protected path are `high`. `approval` may also contain `reason` (why it asks) and `subagent` (the subagent making the call).

A client that only understands `select` can treat it as an ordinary selection box. See [Permissions](permissions.md) for what rules and modes mean.

### Compatibility with pi's RPC protocol

Command and response shapes match pi's [RPC protocol](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md). The differences:

- Commands only `tau` has: `set_permission_mode`, `get_permission_mode`, `list_background_tasks`, `stop_background_task`.
- UI requests only `tau` has: `multiselect`, and tool approvals (the `approval` field on `select`).
- `tau` does not send pi's four UI requests `setStatus`, `setWidget`, `setTitle`, and `set_editor_text`.
- Unsupported pi commands: `cycle_model`, `cycle_thinking_level`, `set_steering_mode`, `set_follow_up_mode`, `set_auto_compaction`, `set_auto_retry`, `abort_retry`, `get_fork_messages`. They respond with `success: false` and `error` set to `unsupported command: <command name>`.
- `abort_bash` and `abort` do the same thing: stop whatever the session is doing, whether a conversation turn or a `bash` command.
- `pendingMessageCount` and `autoCompactionEnabled` in `get_state` do not quite mean what their names say; see the `get_state` table above.

## `--mode acp`: connecting an editor

Editors that support the Agent Client Protocol can use `tau` as an agent. `tau` implements protocol version 1 and exchanges JSON-RPC 2.0 messages over standard input and output. For Zed, for example, add this to its settings:

```json
{
  "agent_servers": {
    "tau": {
      "type": "custom",
      "command": "node",
      "args": ["--disable-warning=ExperimentalWarning", "/home/me/code/tau/packages/cli/src/main.ts", "--mode", "acp"]
    }
  }
}
```

Replace `/home/me/code/tau` with where you cloned the repository. The editor starts the program directly, without a shell, so you cannot use the shell alias `tau` here; only when `tau` is already an executable on `PATH` can you write `"command": "tau", "args": ["--mode", "acp"]`. Model keys come from `~/.tau/models.json` or environment variables; `tau` offers the editor no sign-in methods (`authMethods` is empty).

### Where sessions run

The same as the TUI: if a [resident server](daemon.md) is running, it connects to it; if not, it starts one in the background first. This way the editor, terminal, and phone see the same sessions, and you can continue a terminal session in your editor.

In the following cases the session runs in the `tau --mode acp` process itself, is not shared with other clients, and ends when the editor closes the connection:

| Case | Explanation on standard error (the editor's agent log) |
|---|---|
| `--no-daemon` is given | None |
| The `daemon.autoStart` setting is `false`, and no server is currently running | None |
| An option fixed when the resident server starts is given (`--base-url`, `--extension`, `--no-mcp`, and so on; for the full list see [Resident server](daemon.md#when-the-resident-server-is-not-used)) | Only when a server happens to be running: `Running without the resident server: --extension is set when the server starts.` |
| Running in an administrator terminal on Windows | Yes: `Running as administrator: the resident server is not used (start tau in a terminal without it).` |
| The running server cannot speak the current protocol version | Yes: `Running without the resident server: <reason>.`, followed by a hint to run `tau serve restart` |
| The background server failed to start | Yes: `Could not start the resident server (<reason>).` |

`daemon.autoStart: false` only prevents automatic startup: when a server is already running, `tau --mode acp` still connects to it. To make sure the resident server is not used, pass `--no-daemon`.

When connected to the resident server, the session uses the server's configuration and environment variables, not those from when the editor started `tau`. Only two things are carried over from the `tau --mode acp` side, and they take effect when the server opens a new session for it or loads a session from disk:

- Model: `-m` on the command line, or the `TAU_MODEL` environment variable when it is absent. It overrides the model the loaded session last used.
- Permission mode: `--permission-mode` on the command line, or the `TAU_PERMISSION_MODE` environment variable when it is absent.

Attaching to a session already in the server's memory (for example, one open in a terminal) does not change these two. For the other rules, see [Configuration comes from when the server starts](daemon.md#configuration-comes-from-when-the-server-starts).

### Supported methods

| Method | Behavior |
|---|---|
| `initialize` | Responds with protocol version `1` and the capability declaration below; records three capabilities the editor declares: `elicitation.form`, `session.notices`, and `session.compaction` |
| `session/new` | Opens a new session in the `cwd` the editor gives (the directory `tau` started in when not given). Extensions, project trust, the session save directory, and project context are all determined by this directory. The response has `sessionId`, `modes`, and `configOptions` |
| `session/list` | Lists sessions for `cwd`, with those already loaded in memory (for example, one open in a terminal) first; without `cwd`, lists the 50 most recent sessions across directories. Each has `sessionId`, `cwd`, and possibly `title` and `updatedAt`. `title` is the session name, or the first line of the first message (at most 80 characters) when there is no name |
| `session/load` | Attaches to a session, first replaying the existing conversation as updates, then pushing live |
| `session/resume` | Attaches to a session without replaying |
| `session/close` | The editor leaves this session. The session itself remains, and other clients keep using it. If the editor still has an unfinished `session/prompt`, it is first handled as `session/cancel` |
| `session/prompt` | Sends a message and responds only when the turn ends. If the session is running a turn sent by another client, it is queued after it |
| `session/cancel` | Aborts the current turn, no matter who sent it; anything the editor itself queued is cancelled too. Sending `$/cancel_request` for a `session/prompt` request has the same effect |
| `session/set_config_option` | Changes a session config option (`configId`, `value`); see below. The response contains the updated `configOptions` |
| `session/set_mode` | Changes the permission mode (`modeId`), for older clients that only support session modes |

The capability declaration in the `initialize` response:

```json
{
  "protocolVersion": 1,
  "agentCapabilities": {
    "loadSession": true,
    "promptCapabilities": { "image": true, "audio": false, "embeddedContext": true },
    "mcpCapabilities": { "http": true, "sse": false },
    "sessionCapabilities": { "list": {}, "resume": {}, "close": {} }
  },
  "authMethods": [],
  "agentInfo": { "name": "tau", "title": "tau", "version": "0.2.0" }
}
```

Prompts can contain text, images, embedded resources (`resource`; only their text is used), and resource links (`resource_link`; converted to `@path` file references). The `stopReason` in the `session/prompt` response:

| `stopReason` | When |
|---|---|
| `end_turn` | Ended normally. Also the value after a slash command is handled |
| `cancelled` | Cancelled or aborted |
| `max_tokens` | The reply was cut off at the length limit |
| `max_turn_requests` | The turn stopped after a tool call without getting the model's final reply (for example, it reached the `maxTurnsPerPrompt` limit in settings) |

When a model request fails, the response is a JSON-RPC error (code `-32603`, with the cause as the message). Other common errors: `-32602` with `Unknown session <id>` (the session was never opened with `session/new`, `session/load`, or `session/resume`), `Unknown mode: <value>`, or `Unknown config option: <id>`; unknown methods respond with `-32601` (`Method not found: <method>`); lines that are not JSON objects respond with `-32700`.

There are three **session config options**:

| `id` | Content |
|---|---|
| `mode` | The permission mode, with the same six values as `--permission-mode` |
| `model` | The available models. Responds with `-32603` when an extension refuses the switch |
| `thought_level` | The reasoning level; `default` means the model's default |

### What the editor receives

| Update | Source |
|---|---|
| `agent_message_chunk`, `agent_thought_chunk` | The model's reply and reasoning text |
| `tool_call`, `tool_call_update` | Tool calls and their output. A call first appears as `pending`, becomes `in_progress` when there is output, and ends as `completed` or `failed`. Successful results of `edit` and `write` are given as diffs; other tools give text output (only the last 4000 characters while running, at most 8000 characters at the end) |
| `plan` | The to-do list the model writes with `todo_write` |
| `user_message_chunk` | Messages sent in this session by other clients (terminal, phone); also used when `session/load` replays history |
| `available_commands_update` | The available slash commands. Sent once after the session opens, and again after extensions reload |
| `config_option_update`, `current_mode_update` | The model, mode, or reasoning level changed (including changes made elsewhere) |
| `session_info_update` | The session was renamed (`title`) |
| `notice` | Extension messages and explanations of retries and errors (`severity` is `info`, `warning`, or `error`, with the text in `title`). Sent only when the editor declares the `session.notices` capability; otherwise written to standard error |
| `compaction_update` | Context compaction progress: `compactionId` and `status` (`in_progress`, `completed`, `failed`, `cancelled`), with `summary` on completion and possibly `error` on failure. Sent only when the editor declares the `session.compaction` capability |

A tool call's `kind` is mapped from the tool name:

| Tool | `kind` |
|---|---|
| `read`, `ls` | `read` |
| `grep`, `find`, `tool_search` | `search` |
| `edit`, `write` | `edit` |
| `bash`, `powershell` | `execute` |
| `web_fetch`, `web_search` | `fetch` |
| `todo_write`, `subagent` | `think` |
| Others | `other` |

Among slash commands, `/compact`, `/model`, `/thinking`, `/mode`, and `/name` are handled by `tau` directly: the result is sent back as `agent_message_chunk` text, and `session/prompt` responds with `end_turn`. Extension commands, skills, prompt templates, and MCP prompts run as usual; anything not recognized is sent to the model as an ordinary prompt.

### Approvals and dialogs

- **Tool approvals** are sent to the editor through `session/request_permission`, with the options allow once (`optionId` `allow_once`), always allow (`allow_always`, present only when it fits this call; the option's name says exactly what it saves), and deny (`reject_once`). Any other answer from the editor, or cancelling, counts as deny. The same request also goes to any terminal or phone attached to this session, and whoever answers first wins; if another client answers first, the editor's request is withdrawn with `$/cancel_request`. "Always allow" works the same as in the terminal; see [Permissions](permissions.md).
- **Dialogs** (extension confirm, select, multi-select, input, and forms; the project trust question; forms that MCP servers ask you to fill in): when the editor declares the `elicitation.form` capability, they become `elicitation/create` forms (`mode` is `form`). When it does not, confirm and single-select borrow `session/request_permission`, and the rest are treated as cancelled.
- **The project trust question** is asked while the session is opening, when only `elicitation/create` is available. If the editor does not declare `elicitation.form`, the question is treated as "do not trust", and project-level extensions, settings, skills, and MCP servers are not loaded. This answer is not recorded, and the next start asks again. In that case, first open the directory with the TUI in a terminal and answer the trust question (or record it with the `/trust` command).
- **When an MCP server requires sign-in**, the editor gets a choice of "open in browser or decline", and the web page opens on the machine where the session runs.

### Files, terminals, and MCP servers

- **File reads and writes do not go through the editor.** Tools read and write the disk of the machine where the session runs directly, so `tau` does not see unsaved changes in the editor, and after `tau` writes a file, the editor reports that the file changed outside it. Changes are still pushed to the editor as diffs.
- **Commands do not run in the editor's terminal.** They run on the machine where the session runs, and their output is reported as tool results.
- **MCP servers configured in the editor** (standard input/output and HTTP transports) start with the session and stop when the session is unloaded from memory; attaching to a session that is already running does not start them again. With `--no-mcp`, none of them start.

### What is not supported

- `tau` does not call the editor's `fs/*` and `terminal/*` methods; see the previous section for why.
- Methods not in the table above, such as `session/delete`, respond with `-32601`.
- `additionalDirectories` in requests such as `session/new` is ignored.
- SSE MCP servers are ignored without an error.
- Audio content in prompts is ignored.
- `authenticate` responds but does nothing.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Lines that are not JSON appear in standard output | `tau` itself writes only protocol records to standard output. Check whether standard error was merged in (`2>&1`) |
| Records are cut off in the middle of a string | The reader broke the line at U+2028 or U+2029. Split only on LF |
| `--mode json needs a prompt: -p <prompt>, or the prompt on stdin.` | No prompt was given. When run directly in a terminal, standard input is not read; use `-p` |
| `Unexpected argument: … (--mode json takes the prompt with -p or on stdin)` | The prompt was written as words on the command line. Use `-p "..."` or standard input instead |
| In JSON mode the tool result is `Denied by policy: approval required (…), but no approval handler is available.` | The call needed approval and nobody could be asked. Choose a mode that does not ask with `--permission-mode`, or allow specific calls with `--allowed-tools`; see [Permissions](permissions.md) |
| In RPC mode the session does not respond, and no command gets a response | Most likely an `extension_ui_request` is unanswered (including the project trust question at startup; until it is answered, later commands wait in a queue). Reply with an `extension_ui_response` |
| RPC responds `unsupported command: …` | The command name is misspelled, or it is a pi command `tau` does not support. `unsupported command: (missing type)` means the command has no `type` field |
| RPC responds `Failed to parse command: …` or `A command must be a JSON object` | The line is not a valid JSON object. Both responses have `command` set to `"parse"` and no `id` |
| An RPC response has no `id` | The command's `id` is not a string. Make it a string, for example `"id": "7"` |
| RPC responds `The agent is running: pass streamingBehavior "steer" or "followUp".` | Another `prompt` was sent while a turn was still running. Add `streamingBehavior`, or wait for the `agent_settled` event before sending |
| RPC responds `No turn is running` | `steer` or `follow_up` was sent while no turn was running. Use `prompt` instead |
| `@file arguments are not supported in --mode rpc.` | RPC mode does not accept `@file` arguments. Send images through the `images` of the `prompt` command, and put text file contents into `message` yourself |
| `Unexpected argument: … (--mode rpc takes the prompt with -p or on stdin)` | There are extra words on the command line in RPC mode. In this mode prompts can only be sent with the `prompt` command after startup; the `-p` and standard input mentioned in the error do not apply to it |
| `--worktree works with the TUI, the REPL, -p and --mode json.` | `--mode rpc` and `--mode acp` cannot be used with `--worktree` |
| `Error: --resume picks a session in the TUI. …` | The session picker exists only in the TUI. Use `--session <id, name, or path>` instead, or `-c` to continue the most recent session |
| The editor reports that the `tau` command is not found | The editor configuration uses the shell alias. Use `node` plus the full path to the entry file; see [`--mode acp`](#--mode-acp-connecting-an-editor) |
| The editor does not show sessions from the terminal | `tau --mode acp` did not connect to the resident server. Check the editor's agent log for a line giving the reason, such as `Running without the resident server: --extension is set when the server starts.`. With `--no-daemon`, or with `daemon.autoStart: false` set and no server running, the log has no explanation; see [Where sessions run](#where-sessions-run) |
| A new session in the editor does not use the server's default model | `TAU_MODEL` is set in the environment the editor starts `tau` in, or the arguments include `-m`, and it is sent to the resident server as this session's model. Remove it |
| The editor log shows `Lost the connection to the resident server; reconnecting…` | The resident server stopped or restarted. `tau` keeps reconnecting for 60 seconds and reattaches the original session; a pending `session/prompt` ends with an error, so send it again |

## Related

- [Resident server and the `tau/1` protocol](daemon.md): sharing sessions among several clients, and writing your own client
- [Permissions](permissions.md): modes, rules, and how to allow tools when unattended
- [Installation and first run](install.md): `-p`, model configuration, continuing the last session
- [Settings](settings.md): options such as `daemon.autoStart`
- [Protocol support](../reference/protocols.md): how far MCP, ACP, and other protocols are supported
