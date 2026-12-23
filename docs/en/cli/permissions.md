# Permissions

Before every tool call from the model, tau decides whether the call runs directly, asks you first, or is denied. It decides based on two things: the current permission mode, and the permission rules you write in your settings files. This page explains how to choose a mode, how to write rules, and what each option means during approval.

The most common setup is to allow commands you use often and block files you do not want the model to touch, in `~/.tau/settings.json`:

```json
{
	"permissions": {
		"allow": ["Bash(npm run test *)", "Bash(git status)", "Bash(git diff *)", "WebFetch(domain:*.github.com)"],
		"ask": ["Bash(git push --force *)", "Bash(npm publish *)"],
		"deny": ["Edit(.env*)", "Edit(node_modules/**)"],
		"defaultMode": "accept-edits"
	}
}
```

The rule format is the same as Claude Code's `permissions`, so you can copy existing rules over.

Rules reduce the number of approvals and prevent mistakes. They are not a security boundary. Forms such as `sh -c '…'`, `/usr/bin/curl` and `git -C . push` can get around `bash` deny rules. Do not rely on them to guard against malicious model output; when you need isolation, run tau in a container or a virtual machine.

## Permission modes

The mode decides what happens when no rule matches. tau first gives every call a risk level:

| Risk | Which calls |
|---|---|
| Low | `read`, `grep`, `find`, `ls`; other tools that declare they change nothing, or only the session's own state |
| Medium | `write`, `edit`, `apply_patch` and other tools that declare they change files; `bash`, `powershell`; tools that declare nothing |
| High | Writes to protected paths (see below); commands that match a dangerous command pattern (see below) |

The level comes from what the tool declares, never from its name: extension tools are handled the same way as built-in ones, and an extension tool that declares nothing but calls itself `read` is still asked about. Tools from MCP servers go by `toolRisk` in the [connector configuration](connectors.md).

Then the mode decides:

| Mode | Low risk | Medium risk | High risk | Notes |
|---|---|---|---|---|
| `read-only` | Run | Deny | Deny | Read only. When you start in this mode, the tools that write files and run commands are not offered to the model at all; see "Starting in `read-only`" below |
| `supervised` | Run | Ask | Ask | The default mode |
| `accept-edits` | Run | Ask | Ask | Like `supervised`, but file edits inside the working directory (`write`, `edit`, `apply_patch`, and extension tools that declare which files they change) run directly; edits outside it still ask |
| `ci` | Run | Deny | Deny | Allows the same calls as `accept-edits` and denies everything else that would ask, so no approval ever pops up. For unattended runs |
| `autonomous` | Run | Run | Ask | Only high-risk calls ask |
| `bypass` | Run | Run | Run | No risk-based approval. `deny` and `ask` rules still apply |

Ways to choose a mode, from highest to lowest precedence:

1. Switching while running: `/mode [mode]`, or press Shift+Tab to cycle through `supervised` → `accept-edits` → `autonomous` → `read-only`. `ci` and `bypass` are not in the cycle and can only be chosen with `/mode`; switching to `bypass` asks for confirmation. A switch takes effect from the next tool call. The mode belongs to the session: a switch changes only the current session, and other sessions are not affected, also when the resident server runs the session.
2. The command-line option `--permission-mode <mode>`.
3. The environment variable `TAU_PERMISSION_MODE`.
4. `permissions.defaultMode` in a settings file. You can use a tau mode name or a Claude Code name: `default` (`supervised`), `acceptEdits`, `plan` (`read-only`), `dontAsk` (`ci`), `bypassPermissions` (`bypass`). The two project files cannot set it to `autonomous` or `bypass`. When several files set it, `settings.local.json` wins, then project settings, then global settings.
5. If none of these is set, the mode is `supervised`.

In runs where nobody can be asked (`-p` with standard input not a terminal, such as in a script or CI; `--mode json`), calls that would ask are denied. In these situations, either allow the calls you need with rules, choose `ci` or a looser mode, or configure a `PermissionRequest` hook to answer in place of a person (see [Hooks](hooks.md)). `-p` run directly in a terminal is not in this group: when standard input is a terminal, it asks in the terminal as usual.

### Starting in `read-only`

The mode affects two different things. Keep them apart when you troubleshoot:

- **Which tools the model has.** In a session started in `read-only`, `write`, `edit`, `apply_patch`, `bash`, `powershell`, `monitor`, `task_stop`, `enter_worktree` and `exit_worktree` do not exist. The model cannot see them, and they are not in `/tools`.
- **Whether a call is allowed.** When a tool exists, each call is then judged by mode and rules, and a denied call gives the model a result that starts with `Denied by policy:`.

`/mode` and Shift+Tab only change the second. So if you start in `read-only` and then switch to `supervised`, the model still has no tools for writing files or running commands, and changing permission rules does not help. When you need those tools, quit and start again in another mode. Conversely, if you start in another mode and then switch to `read-only`, all the tools are still there, but medium- and high-risk calls are denied.

A tool can also be missing from the list for two other reasons: it was turned off by `--tools` or `defaultTools` (see [Settings](settings.md)), or an unqualified `deny` rule (such as `"deny": ["Bash"]`) removed the whole tool.

## Where rules live

| Location | Purpose | `deny`, `ask` | `allow`, `additionalDirectories`, `defaultMode` |
|---|---|---|---|
| `~/.tau/settings.json` | Your own rules, for all projects | Apply | Apply |
| `<project>/.tau/settings.json` | Committed with the repository and shared by the team | Always apply, even when the project is not trusted | Apply once the project is trusted |
| `<project>/.tau/settings.local.json` | Only on your machine. Rules from choosing "always allow" during approval are stored here | Always apply | Apply. If git tracks this file, or `.tau` is a symbolic link, it is treated as a project file |
| `--allowed-tools`, `--disallowed-tools`, `--add-dir` | Only for this run | Apply | Apply |

Rules from all locations are merged and judged together, and an `allow` from one place never overrides a `deny` from another. After you change a file, the next tool call is judged by the new rules; no restart is needed.

Keys under `permissions`:

| Key | Contents |
|---|---|
| `allow` | Rules that let a matching call run directly |
| `ask` | Rules that make a matching call go through approval. Neither an `allow` rule nor approval from a `PreToolUse` hook can skip it |
| `deny` | Rules that deny a matching call |
| `additionalDirectories` | Other directories that also count as working directories. In the `accept-edits` mode, file edits in these directories also run without asking |
| `defaultMode` | The mode at startup |

## How to write rules

A rule is `Tool` or `Tool(specifier)`. Tool names are case-insensitive. You can use tau's names (`bash`, `powershell`, `read`, `edit`, `write`, `grep`, `find`, `ls`, `web_fetch`, `web_search`, `subagent`, `mcp__<server>__<tool>`) or Claude Code's names (`Bash`, `PowerShell`, `Read`, `Edit`, `Write`, `Grep`, `Glob`, `LS`, `WebFetch`, `WebSearch`, `Agent`, `Task`, `TodoWrite`).

| Form | Meaning |
|---|---|
| `Bash`, `Bash(*)` | The whole tool. In `deny`, the tool no longer appears in the model's tool list |
| `Bash(npm run test *)` | Matches by command. `*` matches any text (including spaces) and can appear anywhere; when the only `*` is a single trailing ` *`, it also matches the command with no arguments. `Bash(ls:*)` equals `Bash(ls *)` |
| `Edit(path)`, `Read(path)` | Matches by path; see the next subsection for the syntax |
| `WebFetch(domain:example.com)` | Matches only this host. `domain:*.example.com` matches all subdomains, but not `example.com` itself |
| `WebSearch` | Only the whole-tool form exists |
| `mcp__github`, `mcp__github__*`, `mcp__github__get_*` | A whole MCP server (the first two are equivalent), or the tools whose names match. In `allow`, `*` can only appear after `mcp__<server>__` |
| `*`, `mcp__*` | All tools, or all MCP tools. Only in `deny` and `ask` |
| `Tool(param:value)` | Matches by a top-level argument, such as `Bash(run_in_background:true)`. Only in `deny` and `ask`, and it cannot name the tool's main argument (`command`, `path`, `file_path`, `url`) |

`Bash` rules also govern the commands that the `monitor` tool runs.

### Paths

`Edit(…)` governs `edit`, `write` and `apply_patch`. `Read(…)` governs `read`, `grep`, `find`, `ls` and `lsp`; a `Read(…)` in `deny` also blocks writes to those paths.

`apply_patch` can change several files at once, and rules are checked against each file in the patch:

- `deny`, `ask`: if one file matches, the whole patch is denied or needs approval.
- `allow`: the whole patch is allowed only when every file in it is covered by some `allow` rule. For example, with `"allow": ["Edit(src/**)"]`, a patch that changes both `src/a.ts` and `package.json` is not allowed by this rule and goes by the mode. This is the same idea as `Bash` rules requiring every subcommand to be allowed. Protected paths (see below) work as before: if one file in the patch is a protected path, the whole call is treated as high risk.

Paths use gitignore syntax:

| Form | Refers to |
|---|---|
| `//absolute/path` | Starts at the file system root. On Windows, write `//c/Users/…` or simply `C:/Users/…` |
| `~/path` | Under your home directory |
| `/path` | Relative to the settings file the rule is in: the two project files are relative to the project root, and global settings are relative to `~/.tau/` |
| `path`, `./path` | Relative to the current working directory |

- `*` does not cross directories; `**` does.
- A name without `/` (such as `.env`) matches at any depth.
- A relative path that contains `/` and does not start with `./` (such as `src/**`): in `allow` it refers only to `src` under the working directory; in `deny` and `ask` it matches `src` at any depth. `./src/**` always refers only to the one under the working directory.
- A rule that matches a directory also covers every file in it.
- In `deny` and `ask`, `!` excludes paths matched by other rules in the same file: `"Read(*.pem)", "Read(!test.pem)"`.
- On Windows, matching is case-insensitive, and `D:\x`, `/d/x`, `/mnt/d/x` and `/cygdrive/d/x` are treated as the same path.
- `Write(path)` and `Glob(path)` have no effect and are listed in the diagnostics. Rewrite them as `Edit(…)` and `Read(…)`.

To decide which rule a file matches, tau first turns the path in the tool arguments into an absolute path (relative paths are resolved against the current working directory) and then compares it with the rules. The result is the same whether the model writes `src/a.ts` or `/work/proj/src/a.ts`. Here are some examples with the working directory `/work/proj`:

| Rule | `/work/proj/src/a.ts` | `/work/proj/packages/x/src/a.ts` | `/work/other/src/a.ts` |
|---|---|---|---|
| `Edit(src/**)` in `allow` | Matches | No match | No match |
| `Edit(src/**)` in `deny` | Matches | Matches (`src` at any depth) | No match (not under the working directory) |
| `Edit(./src/**)` | Matches | No match | No match |
| `Edit(/src/**)` in project settings | Matches | No match | No match |
| `Edit(/src/**)` in global settings | No match | No match | No match (it refers to `~/.tau/src`) |

`Edit(.env)` in `deny` matches both `/work/proj/.env` and `/work/proj/config/.env`. When in doubt, add the rule, have the model perform the matching action once, and then use `tau audit --decision rule_deny` (or `rule_allow`) to see which rule actually matched; see [Audit](audit.md).

### bash commands

- Compound commands (joined with `&&`, `||`, `;`, `|`, `&` or newlines) are split into segments that are judged separately. `allow` requires every segment to be allowed; `deny` and `ask` apply if any one segment matches. Commands inside `$(…)`, backticks and `( … )` each count as a segment too.
- A command that cannot be parsed (for example, with unbalanced quotes) is never allowed by `allow`.
- The body of a here-document (`<<EOF … EOF`) is treated as data, not as commands; `$(…)` in an unquoted body is still checked.
- Before matching, tau strips leading `VAR=value` assignments and these wrapper commands: `timeout`, `time`, `nice`, `nohup`, `stdbuf`, `command`, `builtin`, `noglob`, and `xargs` without options.
- `deny` and `ask` rules for `Edit` and `Read` also apply to bash: the targets of `>`, `>>` and `tee` are checked as `Edit` (except for paths such as `/dev/null`), and files read by `<`, `cat`, `head`, `tail`, `less`, `more` and `sed` are checked as `Read`. This check runs even when an `allow` rule allows the command.

### PowerShell commands

When PowerShell is installed on Windows, tau has an additional `powershell` tool.

- The syntax is the same as for `Bash`: `PowerShell` and `PowerShell(*)` are the whole tool, and the `*` in `PowerShell(Get-ChildItem *)` can appear anywhere. Matching is case-insensitive.
- Before matching, common aliases are replaced with cmdlet names. `PowerShell(Get-ChildItem *)` also governs `gci`, `ls` and `dir`; `PowerShell(Remove-Item *)` also governs `rm`, `del`, `ri`, `rd`, `rmdir` and `erase`.
- Compound commands are split on `|`, `;`, `&&`, `||` and newlines, and judged the same way as in bash.
- tau only tokenizes PowerShell commands; it does not parse their syntax. Commands containing `$(…)`, script blocks `{ … }` or the call operator `&` are never allowed by `allow` and ask as usual; `deny` still checks them.
- The targets of `>` and `>>` are checked as `Edit`.
- `Bash` rules do not govern PowerShell. So whenever there is a `Bash` `deny` rule but no `PowerShell` rule at all, the session does not offer the `powershell` tool, so that the model cannot do in PowerShell what the `Bash` rules forbid. To keep it, write a rule for PowerShell too, for example `"deny": ["Bash(git push *)", "PowerShell(git push *)"]`.

## How a call is judged

1. A call blocked by a hook or an extension is denied immediately.
2. Rules are checked: first `deny`, then `ask`, then `allow`. The first matching rule decides the result.
3. If no rule matches, the mode and risk decide (the table above).
4. When step 2 or 3 results in "ask", the call goes to approval; see [What happens after "ask"](#what-happens-after-ask) below.

Results in each mode when a rule matches:

| | `read-only` | `supervised` | `ci` | `accept-edits` | `autonomous` | `bypass` |
|---|---|---|---|---|---|---|
| Matches `deny` | Deny | Deny | Deny | Deny | Deny | Deny |
| Matches `ask` | Ask | Ask | Deny | Ask | Ask | Ask |
| Matches `allow` | No effect; still read only | Run | Run | Run | Run | Run |

Things to know:

- `allow` also allows commands that tau classifies as dangerous. Once you write `Bash(git push *)`, `git push --force` no longer asks either. To allow only ordinary pushes, also add `"ask": ["Bash(git push --force *)"]`.
- `allow` rules cannot allow writes to protected paths. These calls ignore `allow` rules and go through the mode as high risk: they ask under `supervised`, `accept-edits` and `autonomous`, are denied under `read-only` and `ci`, and run directly under `bypass`.
- A `PreToolUse` hook that returns `permissionDecision: "allow"` can skip risk-based asking, including the asking for dangerous commands and protected paths; under the `ci` mode, a call that would be asked about and therefore denied also runs directly once a hook approves it. It cannot get past `deny` rules, `ask` rules or denials in the `read-only` mode. See [Hooks](hooks.md).
- A subagent's mode is never looser than that of the session that started it.

### What happens after "ask"

"Ask" in the tables on this page does not always mean an approval panel pops up in front of you. A call whose result is "ask" is handled in the following order, stopping at the first step that reaches a decision:

1. The current mode is `ci`: deny.
2. A `PermissionRequest` hook that matches this tool is configured: the hook can approve or deny directly, and you do not see a panel. If the hook takes no position, continue.
3. Someone can be asked (the TUI, the line-based interface, `-p` with standard input a terminal, `--mode rpc` and `--mode acp` with a client attached): you are asked, and tau waits for your choice.
4. Nobody can be asked: deny, with `no approval handler is available` in the result.

So an `ask` rule guarantees that the call is not let through directly by an `allow` rule or a `PreToolUse` hook; it does not guarantee that you personally approve it. If you do not want any script to answer for you, do not configure a `PermissionRequest` hook. Hooks in project settings only load after the project is trusted.

## Protected paths and dangerous commands

**Protected paths.** Writing to the following paths with `write`, `edit`, `apply_patch` or an extension tool that declares which files it changes is high risk, and `allow` rules have no effect on it (for the result in each mode, see "How a call is judged" above):

- Any path with a component that is `.git` or `.ssh`, or whose name starts with `.env` (`.env`, `.env.local`, `config/.env.prod`)
- `.tau/settings.json` and `.tau/settings.local.json` (permission rules live here, so the model cannot quietly loosen its own permissions)
- `.tau/trust.json` and `.tau/permissions.json`

**Dangerous commands.** A `bash` or `powershell` command is high risk when it matches any of these patterns:

- `rm` with options such as `-r` or `-f`; `sudo`; recursive `chmod` or `chown` on `/`
- Piping content downloaded with `curl` or `wget` into a shell
- `git push --force`, `git push -f`
- Writing to a raw device (`> /dev/sda`, `dd of=/dev/…`); `mkfs`; fork bombs
- Windows: `rd /s`, `rmdir /s`; `del` with `/s`, `/q` or `/f`; `format <drive>:`; `diskpart`; `reg delete`; `Remove-Item` with `-Recurse` or `-Force`

Both lists work by text matching. They are meant to reduce mistakes and cannot cover every dangerous form.

## Approval options

When tau needs to ask, the TUI shows an approval panel with these options, in order:

| Option | Effect |
|---|---|
| `Allow once` | Allow this call only |
| `Always allow in this project: …` or `Allow all edits this session` | Allow this call, and stop asking for calls of the same kind from now on. The two wordings have different scopes; see below. This option is not always offered |
| `Deny` | Deny; the model receives the denial and decides its next step |
| `Deny and tell the agent what to do instead` | Deny, and type a message telling the model what to do instead |

In the line-based interface (`--repl`), the matching prompt is `Allow? [y]es once / [a] … / [N]o`. Pressing Enter on its own means deny.

The second option comes in two forms. Check which one it is before you choose:

| Text | Appears in | What it does | What it affects |
|---|---|---|---|
| `Always allow in this project: <rule>` | Approvals for commands, network requests and other tools | Saves the rule after the colon in `allow` in the project's `.tau/settings.local.json` | Allows only calls that match this rule. Lasts indefinitely: later sessions in this project no longer ask, until you remove the rule with `/permissions` or by hand |
| `Allow all edits this session` | Approvals for `edit`, `write`, `apply_patch` and other tools that declare they change files | Switches the current session to the `accept-edits` mode and saves nothing | No later file edit inside the working directory asks in this session, not just edits to that one file. It ends with the session; to take it back earlier, use `/mode supervised` |

The rule that `Always allow in this project` saves depends on the tool:

- `bash`: `Always allow in this project: Bash(npm test *)`. The rule takes the first two words of the command (three words for `run <script>` with `npm`, `pnpm`, `yarn` or `bun`) plus ` *`. When the second word is a path, an option or a quoted string, the whole command is saved. In a compound command, each segment that needs approval gets its own rule.
- `powershell`: the same approach, saved as `PowerShell(…)` with aliases already replaced by cmdlet names (`gci src` is saved as `PowerShell(Get-ChildItem src *)`).
- `web_fetch`: `WebFetch(domain:<host>)`. `web_search`: `WebSearch`. Other tools (including MCP tools): the tool name.
- All of these rules are written to the project's `.tau/settings.local.json`, so they apply only to this project and only on your machine. When tau first creates this file and git does not ignore it yet, tau adds the line `**/.tau/settings.local.json` to the repository's `info/exclude` (usually `.git/info/exclude`), so it is not committed.

In the following cases the second option is missing, and you can only allow once or deny:

- Approvals for writes to protected paths.
- Approvals caused by an `ask` rule (a saved `allow` cannot get past `ask`).
- `Allow all edits this session`: the current mode is not `supervised`, or the edit comes from a subagent (a subagent's mode is fixed when it starts, and switching the session's mode does not reach it).
- `Always allow in this project`: `.tau/settings.local.json` is not valid JSON (tau does not overwrite a file it cannot read), or tau cannot derive a rule (for example, a command with unbalanced quotes, or a URL without a host name). A broken `.tau/settings.local.json` does not affect `Allow all edits this session`, which writes no file.

## Commands and options

| Command or option | Effect |
|---|---|
| `/permissions` | Lists rules under Allow, Ask, Deny and Working directories, with where each rule comes from. You can add rules (choosing to save them to the local project file, the shared project file or global settings) and delete rules. Rules that have no effect are listed under Problems. Without a UI, prints a text list |
| `/mode [mode]` | Show or switch the mode |
| `/add-dir <directory>` | Add an existing directory as a working directory, either for the current session only or saved in `.tau/settings.local.json` |
| `--add-dir <directory>` | Same as above, for this run only. Can be repeated |
| `--allowed-tools <rules>` | `allow` rules for this run. Separate several with commas or repeat the option. `--allowedTools` is also accepted |
| `--disallowed-tools <rules>` | `deny` rules for this run. A bare tool name (such as `Bash`) removes the whole tool. `--disallowedTools` is also accepted |
| `--permission-mode <mode>` | The mode for this run |

```bash
tau -p "run the tests and summarize the failures" --allowed-tools "Bash(npm test *)"
```

## Troubleshooting

**A rule I wrote has no effect.** Run `/permissions` and look under Problems. Common messages:

| Message | Cause and fix |
|---|---|
| `<file>: not valid JSON (…); none of its rules are in force` | The settings file is not valid JSON, so none of its rules apply. Fix the file |
| `<file>: allow rules and additionalDirectories wait until the project is trusted (/trust)` | `allow` in a project file waits until the project is trusted. Run `/trust` |
| `"Write(…)": path rules for Write are never consulted (Claude Code); use Edit(…)` | Use `Edit(…)` instead; likewise, use `Read(…)` instead of `Glob(…)` |
| `"…": allow rules accept a glob only after mcp__<server>__` | `allow` cannot contain wildcards such as `*` or `mcp__*` |
| `"…": parameter rules work in deny and ask only`, `"…": "!" works in deny and ask only` | Move this rule to `deny` or `ask` |
| `<file>: a project file cannot set defaultMode "…"` | Project files cannot choose `autonomous` or `bypass`. Put it in global settings or use the command-line option |

**A tool call was denied.** The tool result the model receives starts with `Denied by policy:`, followed by the reason:

| Text in the result | Meaning |
|---|---|
| `Bash(…) (deny rule in <file>)` | A `deny` rule matched; the parentheses name the file the rule is in |
| `medium-risk tool call in read-only mode` | The mode denied it directly |
| `approval required (…), and ci mode never asks` | A call that would ask, under the `ci` mode |
| `approval required (…), but no approval handler is available.` | Nobody can be asked in this run. Allow it with a rule, or change the mode |
| `approval declined (…)` | You chose to deny during approval |
| `approval cancelled (…)` | The turn was interrupted while waiting for approval |

Commands such as `tau audit --decision rule_deny` show afterwards who decided each call; see [Audit](audit.md).

**There is no `powershell` tool.** This happens when there is a `Bash` `deny` rule but no `PowerShell` rule; see "PowerShell commands" above.

**Startup prints `Moved your "always allow" approvals to ~/.tau/settings.json permissions.allow: …`.** tau found an old-format `~/.tau/permissions.json`, turned its allowed entries into rules and renamed the original file to `permissions.json.migrated`. An old entry that allowed `bash` becomes a bare `Bash` rule, which allows every command, including dangerous ones. Add `deny` or `ask` rules if you need them.

## Related

- [Settings](settings.md): the two settings files and project trust
- [Hooks](hooks.md): approve, block or rewrite tool calls with scripts
- [Audit](audit.md): see who decided each call
- [Approvals in your own program](../embed/approvals.md): the policy, the `ask` handler and modes when you embed the kernel
- [Troubleshooting](troubleshooting.md)
