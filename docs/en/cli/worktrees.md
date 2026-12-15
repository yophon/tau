# Working in a worktree

`tau --worktree` creates a git worktree (another checkout of the same repository, with its own directory and branch) and runs the session inside it. This lets you open several tau instances in one repository at the same time, each changing its own files without interfering with the others, while the main repository's working tree stays untouched.

This page covers how to start with `--worktree`, which commit a new worktree starts from, how to bring along dependencies and local configuration, how cleanup works on exit, and how the model enters and leaves a worktree mid-conversation.

## Minimal example

```bash
tau --worktree fix-login              # create (or reopen) the worktree "fix-login"
tau --worktree                        # generated name, e.g. bright-running-fox
tau --worktree fix-login --continue   # continue the last session in that worktree
tau --worktree fix-login -p "run the tests"
```

On startup tau prints a line `Worktree fix-login on branch worktree-fix-login: <path>`, and from then on file operations and commands run in that directory.

## Location and name

- The worktree is created at `<repo>/.tau/worktrees/<name>`, on branch `worktree-<name>`. Running `tau --worktree` again from inside a worktree still creates the new one under the main repository.
- A name starts with a letter or digit, may contain only letters, digits, `.`, `_`, and `-`, and must not contain `..`.
- The word right after `--worktree` that fits these rules is taken as the name. So when you also pass a message, write the name explicitly or put the message after another option.
- If a worktree with that name already exists, it is reopened instead of created.
- Without a name, one is generated. A name whose directory or `worktree-<name>` branch still exists counts as taken and is not generated again.
- tau adds a line `/.tau/worktrees/` to the repository's `info/exclude`, so these worktrees do not show up in the main repository's `git status`. That file only applies on your machine and does not change any tracked file in the repository.

`--worktree` works with the terminal interface (TUI), `--repl`, `-p`, and `--mode json`. Combined with `--mode rpc`, `--mode acp`, or `tau serve`, it fails with `--worktree works with the TUI, the REPL, -p and --mode json.`.

## Which commit it starts from

First, three git terms used below:

- `HEAD` is the commit you have checked out locally, that is, where the main repository's working tree is now, including commits you made but have not pushed.
- `origin/HEAD` is the local record of "which branch is the default branch of the remote `origin`", usually pointing to `origin/main`. Repositories from `git clone` have this record automatically. Repositories whose remote was added by hand with `git remote add origin …` do not; run `git remote set-head origin --auto` to add it.
- The local position of a remote branch such as `origin/main` is updated only on fetch. So "the latest commit of the remote default branch" really means the commit brought back by the most recent fetch.

When a worktree is created, its starting point is set by `worktree.baseRef` in the global settings file `~/.tau/settings.json`:

| Value | Starting point of a new worktree |
|---|---|
| `"fresh"` (default) | The latest commit of the remote default branch (`origin/HEAD`). Local commits you have not pushed are not included |
| `"head"` | Your local `HEAD`, including unpushed commits |

One case ignores `baseRef`: the branch `worktree-<name>` for the name you gave already exists, but the directory is gone. The most common cause is that the worktree was deleted earlier with `git worktree remove`, which does not delete the branch. The new worktree then checks out that existing branch and continues from the commit where it stopped, with all its earlier commits. To start over from the latest default branch, delete the old branch first (`git branch -D worktree-<name>`) or use a different name.

With `"fresh"`:

- If the repository has not been fetched for more than 24 hours, tau fetches the default branch first, waiting at most 5 seconds. If the fetch fails, it uses the remote branch already present locally.
- If the repository has no remote, or no `origin/HEAD`, it uses the local `HEAD`.
- When an existing worktree is reopened, if it has no changes, is still on its own branch, and its `HEAD` is an ancestor of the latest default branch (so moving loses no commits), tau moves it to the latest default branch. Otherwise it stays where it was.

```json
{ "worktree": { "baseRef": "head" } }
```

## Bringing ignored files along

A new worktree contains only the files git tracks. There are two ways to bring ignored files such as `.env` and `node_modules` along.

**Copy files: `.worktreeinclude`.** Put a `.worktreeinclude` file in the main repository root, written like a `.gitignore`. Files in the main repository that git ignores and that match one of its lines are copied over when a worktree is created:

```text
.env
.env.local
config/secrets.json
```

**Link directories: `worktree.symlinkDirectories`.** List in the global settings the directories to link from the main repository, so you do not have to install dependencies in every worktree:

```json
{ "worktree": { "symlinkDirectories": ["node_modules"] } }
```

On Windows this uses directory junctions, which need no administrator rights. When a worktree is deleted, tau deletes the links first and never touches the directories in the main repository. When a link cannot be created (for example, for lack of permission), the entry is skipped and you have to install the dependencies in the worktree yourself.

The two settings under `worktree` are read only from the global settings; setting them in project settings has no effect.

## What is different in a worktree

| Area | Behavior |
|---|---|
| Session records | Saved per working directory, so each worktree has its own sessions. `tau --worktree <name> --continue` continues the last session in that worktree |
| Project memory | Shared with the main repository; every worktree sees the same memory. See [memory.md](memory.md) |
| Permission rules | Rules saved by choosing "always allow" at an approval go into the main repository's `.tau/settings.local.json`, so they survive deleting the worktree |
| `AGENTS.md` | When the worktree has its own copy, the main repository's file of the same name is not loaded, so the same content is not loaded twice |
| Project trust | When the main repository is trusted and this worktree has no trust record of its own yet, the worktree is recorded as trusted too. For other cases, see the note after this table |
| Status line | The JSON a custom status line receives has a `worktree` field; see [statusline.md](statusline.md). It is always present when you start with `--worktree`; for worktrees entered mid-conversation, see [Entering and leaving mid-conversation](#entering-and-leaving-mid-conversation) |

Project trust is recorded per directory: the main repository and each worktree have their own records. tau carries the main repository's "trusted" over only when it enters a worktree that has **no record yet**. So in the following cases, the worktree's trust differs from the main repository's:

- You chose "do not trust" for this worktree before. It stays untrusted; tau does not ask again and does not change it because the main repository is trusted. To change it, use `/trust` in the TUI inside this worktree.
- This worktree is already recorded as trusted, but its project settings, extensions, skills, or similar content changed later (for example, it was moved to the latest default branch, or the model edited `.tau/settings.json`). tau shows `Project resources changed since they were last trusted — confirming again.` and asks again. This is the same rule that asks again when content in the main repository changes.
- The main repository itself is not trusted yet. The worktree is asked about separately, like any ordinary directory.

See [skills.md](skills.md) for the rules on project trust.

## On exit

When you started with `--worktree` and exit normally from the TUI, or from `--repl` running in a terminal, tau handles the worktree according to its state:

| Worktree state | Handling |
|---|---|
| No changes, no new commits, generated name | Deleted together with its branch, without asking |
| No changes, no new commits, name you gave | Asks whether to delete; keeps by default |
| Changes or new commits | Asks whether to keep (`k`) or remove (`r`); keeps by default. Removing loses those changes and commits |
| git error, state unclear | Asks, says which check was unclear, and keeps by default |

When kept, tau prints the command to resume: `Kept <path>. Resume with: tau --worktree <name> --continue`.

"Changes" here means changes in `git status`; links created by `symlinkDirectories` do not count. "New commits" means commits held only by this worktree: reachable from its `HEAD` or the `worktree-<name>` branch, but not from any other branch, remote branch, or tag. So commits on a detached `HEAD` and commits on a reused old branch count too.

In these cases there is no cleanup, and the worktree stays on disk:

- Running with `-p` or `--mode json`.
- Running with `--repl` when standard input is not a terminal (for example, when lines are piped into it). Nobody can answer the questions above.
- The process is ended by a signal, or the terminal is closed directly.

There is one exception: if a worktree with a generated name has just been created and tau exits before the session starts (for example, because of an invalid argument), and the worktree has no changes, it is deleted.

To delete one by hand later:

```bash
git worktree remove .tau/worktrees/fix-login
git branch -D worktree-fix-login
```

## Entering and leaving mid-conversation

The model can also create a worktree mid-conversation, move the session into it, and move back when done. Tell it something like "open a worktree and make this change". It uses two tools, `enter_worktree` and `exit_worktree`.

**`enter_worktree`**

| Arguments | Behavior |
|---|---|
| None, or `{name}` | Creates a worktree by the rules above and enters it. If the name exists, reopens it |
| `{path}` | Enters an existing worktree of this repository (one listed by `git worktree list`) |

`name` and `path` cannot both be given.

When `path` enters a worktree outside `.tau/worktrees/`, tau asks you to confirm once (`Enter the worktree at <path>?`). Neither permission rules nor "always allow" skip this confirmation; only the `bypass` permission mode does not ask. `-p` running in a terminal asks you too. When nobody can be asked, it is refused with `Entering <path> needs the user's approval, and no one can be asked here.`. That happens when standard input is not a terminal (pipes, CI) or when running with `--mode json`.

When the session is already in a worktree (including one started with `--worktree`), it can switch to another only with `path`, and the target must be under this repository's `.tau/worktrees/`.

**After moving in**

- These follow immediately: the working directory, file tools, `bash` and `powershell`, background commands, the working directory used by permission checks (directories added with `/add-dir` are kept), hooks, and language servers.
- In the TUI, at the end of this turn tau reloads project settings, `AGENTS.md`, project extensions, and skills, with the same effect as `/reload`.
- In the REPL, `-p`, and `--mode json`, settings and extensions remain those of the start directory.

**`exit_worktree`**

`exit_worktree {action, discard_changes?}` moves the session back to the directory it was in before entering. A session started with `--worktree` can also use it to go back to the main repository.

| `action` | Behavior |
|---|---|
| `"keep"` | Keeps the worktree and branch |
| `"remove"` | Deletes the worktree together with its branch |

When the worktree has changes or new commits, `remove` must come with `discard_changes: true`; otherwise the tool fails and states how many files are changed and how many commits are new. Even with it, tau still asks you to approve the call; only the `bypass` mode does not ask. `-p` running in a terminal asks you too. When nobody can be asked (standard input is not a terminal, or running with `--mode json`), and in the `ci` permission mode, the call is refused and the worktree stays as it is.

**Resuming a session**

The session file stays in the original directory and records which worktree the session is in now. When you resume with `--continue`, `--session`, or `/resume`, the session returns to that worktree and shows `Back in worktree <name>`. If the worktree has been deleted, the session stays in the start directory and explains why.

**When you exit tau**

For a session that did not start with `--worktree` and only entered a worktree mid-conversation, do not rely on the exit questions for cleanup: the worktree may stay on disk as it is. If you do not want to keep it, have the model call `exit_worktree` with remove before you exit, or delete it by hand afterwards with the commands in the previous section.

**Where these two tools are unavailable**

- When the session opens in the `read-only` permission mode. Switching to another mode later with `/mode` does not add them back; restart with another mode.
- In `--mode rpc`.
- When a `--mode acp` session runs in its own process (for example, with `--no-daemon`). By default `--mode acp` hands the session to the resident server (daemon), and there the two tools are available.
- In subagents. Subagents use their own temporary worktrees; see [subagents.md](subagents.md).

**When the session runs in the resident server**

A TUI started without `--worktree` hands its session to the resident server by default. Both tools work there as usual, but there are two things to know:

- All sessions in the server process share one record of "which worktree we are in now". With only one session using worktrees, this has no effect. When one session has entered a worktree and another session calls these tools, the second session acts on the first session's worktree: `enter_worktree` reports `The session is already in worktree …`, and `exit_worktree` moves the second session to the directory the first session was in before entering; with `remove`, it is also the first session's worktree that is deleted. To use worktrees in several sessions at once, start each with `tau --worktree`: runs with `--worktree` do not go through the resident server, and each session runs in its own process.
- A custom status line does not receive the `worktree` field. The status line script runs in the TUI process, which does not know that a session in the server process entered a worktree.

See [daemon.md](daemon.md) for the resident server.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `Error creating worktree: --worktree needs a git repository` | The current directory is not in a git repository. Run `git init` and make a first commit |
| `Error creating worktree: Failed to resolve base branch "HEAD": the repository has no commits yet` | The repository has no commits yet. Make a first commit |
| `--worktree works with the TUI, the REPL, -p and --mode json.` | `--worktree` cannot be used with `--mode rpc`, `--mode acp`, or `tau serve` |
| The first word of the message was taken as the worktree name | The first name-like word after `--worktree` is the name. Write the name explicitly, as in `tau --worktree fix-login "message"` |
| The new worktree lacks commits you just made locally | The default starting point is the remote default branch. Set `worktree.baseRef` to `"head"` |
| The new worktree has old code, or carries old commits | The branch `worktree-<name>` existed before, and the new worktree checked it out directly instead of taking the starting point from `baseRef`. Delete the old branch (`git branch -D worktree-<name>`) or use a different name |
| `Error creating worktree: …` contains `is a missing but already registered worktree` | The worktree's directory was deleted directly, but git still has it registered. Run `git worktree prune` in the main repository and try again |
| `"fresh"` is set, but the starting point is the local `HEAD` | The repository has no `origin/HEAD` record (the remote was added by hand with `git remote add`). Run `git remote set-head origin --auto` |
| The main repository is trusted, but entering the worktree still asks, or project settings are not loaded | This worktree has its own trust record: you chose not to trust it before, or its project resources changed. See [What is different in a worktree](#what-is-different-in-a-worktree) |
| `Entering … needs the user's approval, and no one can be asked here.` | The model wants to enter a worktree outside `.tau/worktrees/`, and nobody can be asked in this run (standard input is not a terminal, or `--mode json`). Run in a terminal, or use the `bypass` mode |
| `The session is already in worktree …`, but this session never entered a worktree | Another session in the resident server entered a worktree, and sessions in the server share this record. See the last part of [Entering and leaving mid-conversation](#entering-and-leaving-mid-conversation) |
| The new worktree has no `.env` or `node_modules` | git ignores them. Copy files with `.worktreeinclude`, and link directories with `worktree.symlinkDirectories` |
| `worktree.baseRef` in project settings has no effect | These two settings are read only from `~/.tau/settings.json` |
| `Could not remove worktree …: <reason>` | git failed to delete it, so the worktree is kept. Fix the cause git gives after the colon, then run `git worktree remove` by hand |
| The model reports `Not removed: it has N changed files and M new commits` | `exit_worktree` never discards work silently. Once you are sure you do not want the changes, have the model call it again with `discard_changes: true`, or choose `keep` |

## Related

- [subagents.md](subagents.md): letting subagents change code in parallel, each in its own worktree
- [settings.md](settings.md): `worktree.baseRef`, `worktree.symlinkDirectories`
- [memory.md](memory.md): project memory shared across worktrees
- [permissions.md](permissions.md): permission modes and "always allow"
- [daemon.md](daemon.md): the resident server, and which process a session runs in
