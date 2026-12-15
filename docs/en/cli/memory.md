# Memory

tau's long-term memory is a few Markdown files in your home directory, not in the project repository. The model decides on its own what is worth writing down, and that content goes into the system prompt when the next session starts. You can view, edit, or clear it at any time. This page covers where memory is stored, when it takes effect, how you manage it, and how to find what was said in earlier sessions.

## Minimal example

In the input box of the terminal interface (TUI), type a line starting with `#` to save it to the current project's memory:

```text
#This project tests with node:test, not jest
```

Start with `#!` to save it to the memory about you, which applies to every project:

```text
#!Answer in Chinese; write code comments in English
```

The content must follow `#` directly, with no space in between, and it must be a single line. Input with a space such as `# Heading`, input starting with `##`, and multi-line input are all sent to the model as ordinary messages.

Type `/memory` to see what is saved now. Newly saved content appears in the prompt starting with the next session.

You can also do nothing: when something worth remembering long term comes up in the conversation (your preferences, your corrections, project conventions and decisions), the model calls `memory_write` on its own to save it.

## Where memory is stored

Memory has three layers:

| Layer | File | Scope |
|---|---|---|
| About you | `~/.tau/memory/USER.md` | All projects |
| This project | `~/.tau/projects/<project>/MEMORY.md` | Sessions started in this directory |
| Project topics | `~/.tau/projects/<project>/memory/<topic>.md` | Same as above, read on demand |

- Your preferences, how you like to be addressed, and your habits go in "about you". Project conventions and past decisions go in "this project". Long details (deployment steps, background on a module) go in topic files.
- `<project>` is derived from the path of the directory where you start tau, not from the repository: starting in the repository root and in one of its subdirectories uses two different project memories. The exception is git worktrees: when you start in a worktree, the main repository root's memory is used, so all worktrees of the same repository share project memory.
- A topic name starts with a lowercase letter or digit, may contain only lowercase letters, digits, and `-`, and is at most 40 characters, such as `deploy` or `code-style`.
- These are all ordinary Markdown files that you can open and edit in an editor.

## When it takes effect

Before the first message of each session is sent, tau reads the three layers once and puts their content into the system prompt. After that, the memory in the prompt does not change for the rest of the session. Content written mid-session is already saved to disk, and the model knows what it wrote from the tool result, but it only enters the prompt in the next session. This keeps the system prompt unchanged within a session, so the model service's prompt cache stays valid.

Memory is read again when a new session starts and after `/new`, `/resume`, and `/reload`.

The content that enters the prompt has limits:

- `USER.md` and `MEMORY.md` each contribute **the first 200 lines or the first 25 KB**, whichever comes first (blank lines do not count). Anything beyond that is not loaded.
- Topic files do not enter the prompt. The prompt lists only the topic names, and the model reads a topic with `memory_read` when it needs it.

This difference decides where a piece of content belongs. Content in `MEMORY.md` is visible to the model in full from the start of the next session. Content in a topic file adds only a topic name (such as `deploy`) to the next session's prompt; the model reads the body only after it decides it needs it and calls `memory_read`. So put conventions that every session uses in `MEMORY.md`, put long details that are needed only occasionally in topic files, and give each topic a name that tells what is inside.

Writing itself has no size limit. When a file reaches 90% of the limit, the tool result reminds the model to tidy up: one entry per line, details moved into topic files, outdated entries merged or deleted. Past the limit, writes still succeed, and the reminder becomes "the excess will not load next time; tidy up now".

## Tools the model uses

| Tool | Purpose |
|---|---|
| `memory_write` | Appends an entry. Arguments: `target` (`user` or `project`), `content`, and optional `topic`. An entry that duplicates an existing one (ignoring case and whitespace) is not written again |
| `memory_edit` | Replaces a piece of text that appears exactly once in the file. Arguments: `target`, `old`, `new`, and optional `topic`; an empty `new` deletes that entry |
| `memory_read` | Reads the file's current content, regardless of the "read once at session start" rule. Arguments: `target` and optional `topic`; reading project memory without `topic` also returns the list of topics |
| `session_search` | Searches earlier sessions by keyword; see the next section |
| `session_read` | Reads the messages around a location found by `session_search`: 3 before and after by default, at most 20 each |

`topic` works only with `target: "project"`, where it reads or writes one of the project's topic files. Memory about you has no topics: passing `topic` with `target` set to `user` fails with `topics belong to project memory`.

All these tools are low risk and need no approval in any permission mode by default, including `read-only`. If you write `ask` or `deny` permission rules that match them, they are asked about or denied according to the rules; see [permissions.md](permissions.md). Each call shows a line in the TUI as usual.

## Finding earlier sessions

The model uses `session_search` to find things you told it before. When you mention "the approach we discussed last time" and it is not in memory, the model searches first and then answers.

- The search covers sessions of all projects under `~/.tau/sessions/`, plus the directory set by `sessionDir` in settings. A directory given with `--session-dir` on the command line is not covered. Neither is the current session.
- Query words are separated by spaces. A message matches only when all of them appear in it, case-insensitively.
- Only what you and the model said is searched, not tool output.
- The search scans session files directly, with no index and no model request, starting from the most recently modified session and moving back. Once more than about 200 MB has been read, or more than 3 seconds have passed, it stops before reading the next file and notes in the result that the search ended early. These two numbers are checked before each file is read and are not hard limits: one very large session file can push the actual time and amount read past them. When the search ends early, use the `since` argument to narrow it.
- It returns 10 results by default, at most 30. Each has a date (shown in the local time zone), the session file, the entry number, and about 150 characters of text on each side of the match.

`since` has three forms, which do not mean quite the same thing:

| Form | Meaning |
|---|---|
| `7d`, `24h` | Seven 24-hour periods, or 24 hours, back from now. Not aligned to calendar days |
| `2026-10-01` | A date alone means 00:00 UTC. In Beijing time (UTC+8) that is 8 a.m. on October 1, so messages between midnight and 8 a.m. that day are not covered |
| `2026-10-01T00:00` | A time without a time zone uses the local time zone. Use this form to search from local midnight |

## Managing it yourself

| Action | Effect |
|---|---|
| `/memory` | Shows the paths, sizes (lines and bytes), and full text of `USER.md` and `MEMORY.md`, then lists the topic names. Topic file contents are not shown; to see one, use `/memory edit <topic>` or open the file |
| `/memory edit` | Edits project memory in an editor |
| `/memory edit user` | Edits the memory about you in an editor |
| `/memory edit <topic>` | Edits a topic file in an editor |
| `/memory clear` | Clears project memory |
| `/memory clear user` | Clears the memory about you |
| `/memory clear <topic>` | Clears a topic file. The file remains, only empty, and the topic name is still listed; to remove the topic, delete the file |
| `/remember <fact>`, or type `#fact` in the TUI | Saves to project memory |
| `/remember !<fact>`, or type `#!fact` in the TUI | Saves to the memory about you |

`/memory clear` cannot be undone. When there is an interface (the TUI, or `--repl` running in a terminal), it first asks `Forget everything in this memory?` and clears only after you confirm. When there is nobody to ask, it clears without asking. That is the case when standard input is not a terminal, for example when you pipe `/memory clear` into `tau --repl`. Be careful using this command in scripts.

The editor for `/memory edit` is chosen in this order: `externalEditor` in settings (see [settings.md](settings.md)), the `VISUAL` environment variable, the `EDITOR` environment variable; when none is set, Notepad on Windows and nano on other systems. In run modes with no editor (such as `--repl`), it replies `No editor here; edit <file> directly.`; edit the file at that path directly.

## Notes

- **Memory is background, not instructions.** The prompt states that these are notes saved earlier and should be treated as context. But writing needs no approval by default, so malicious content in a web page or file could in theory lead the model to save something it should not. Check with `/memory` from time to time.
- **Do not have it remember passwords or keys.** Memory files are plain text. Put keys in the credential store; see [connectors.md](connectors.md).
- **Content beyond the limit is not loaded.** As a file grows, later entries no longer make it into the prompt. Tidy it with `/memory edit` yourself, or have the model do it.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| The model seems unaware of something you just saved | Memory is read once at session start. It enters the prompt after you start a new session (`/new`) |
| You saved a lot, and later entries have no effect | `USER.md` or `MEMORY.md` exceeds 200 lines or 25 KB. `/memory` shows the line count and size of both files; trim them with `/memory edit` |
| The model does not use content in a topic file | Topic files do not enter the prompt; the model sees only the topic name and reads the body only when it calls `memory_read` itself. Move content needed every time into `MEMORY.md`, or tell the model to "read the deploy topic" |
| Starting tau in a subdirectory, you do not see project memory saved in the repository root | Project memory is keyed by the start directory. Start from the directory where you saved it |
| `memory_edit` reports `"…" is not in <file>` or `appears N times` | The text to replace must appear exactly once in the file. Have the model `memory_read` first, then give more of the original text |
| `topic must be lowercase letters, digits and dashes (at most 40)` | The topic name breaks the rules. Use a name such as `deploy` or `code-style` |
| `session_search` results include `search stopped early: too many sessions` (the leading S is sometimes uppercase) | There are too many sessions, and the scan reached about 200 MB or 3 seconds before finishing. Older sessions were not searched. Have the model add `since` to narrow the range |
| `since: "…" is not like 7d, 24h or 2026-10-01` | `since` has the wrong format. Use `7d`, `24h`, or a date such as `2026-10-01` |
| `topics belong to project memory` | `topic` was passed with `target: "user"`. Topics belong only to project memory; drop `topic` or change `target` to `project` |
| Searching by date misses messages from early that morning | A `since` with only a date means 00:00 UTC. Use a form with a time such as `2026-10-01T00:00`, which uses the local time zone |
| `# Heading` was not saved but sent to the model | There is a space after `#`. To save to memory, the content must follow `#` directly |
| Project memory in a worktree is the same as in the main repository | This is expected: worktrees of the same repository share project memory |

## Related

- [skills.md](skills.md): instruction files such as `AGENTS.md`. Fixed rules for the model belong there; memory holds facts gathered during conversations
- [worktrees.md](worktrees.md): how worktrees relate to project memory
- [connectors.md](connectors.md): the credential store
- [settings.md](settings.md): `sessionDir`
