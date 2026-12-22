# Skills and instruction files

This page covers three ways to guide the model with Markdown files, and which directories they load from:

- **Instruction files** (`AGENTS.md`, `CLAUDE.md`): project conventions that apply to every conversation, such as how to build, how to run tests and the code style.
- **Skills** (`SKILL.md`): instructions for a particular kind of task. Normally only a skill's name and a one-line description are in the context; the model reads the body only when a task matches.
- **Prompt templates**: prompts you use often, saved as files and sent with `/name`.

The most common use is an `AGENTS.md` in the project root:

```md
# Project notes

- Build: `npm run build`. Test a single file: `node --test path/to/file.test.ts`.
- Use tabs for indentation. Do not add new dependencies without asking.
- Never edit files under `generated/`.
```

Run `/init` in the terminal UI (TUI) to have the model read through the codebase and write this file for you.

## Instruction files

### Which files are read

In each directory, tau looks for the following in order and takes the first one that exists, one file per directory:

1. `AGENTS.override.md`
2. `AGENTS.md` (`AGENTS.MD` is also accepted)
3. `CLAUDE.md` (`CLAUDE.MD` is also accepted)

So projects that already have a `CLAUDE.md` work as they are; when a directory has both, only `AGENTS.md` is read. `AGENTS.override.md` temporarily takes precedence over the `AGENTS.md` in the same directory and is usually not committed to the repository.

### Which directories are read

1. `~/.tau/`: your personal instructions, which apply to all projects.
2. Every directory from the file system root down to the current working directory, from the outside in.

Every file found applies, not just the nearest one. They are appended after the system prompt in the order above, each with its own path. Files later in the order are more specific: the project root's comes first and subdirectories' come after.

Instruction files are read when a session starts. After changing one, run `/reload` or restart tau.

If tau runs in a git worktree nested inside the main checkout (such as one created by `--worktree`) and the worktree has its own instruction files, the one at the root of the main checkout is skipped so the same content does not apply twice.

To load no instruction files, add `-nc` (`--no-context-files`).

### Replacing or appending to the system prompt

Instruction files are appended after tau's built-in system prompt. To change the system prompt itself, use these two files:

| File | Effect | Matching command-line option |
|---|---|---|
| `SYSTEM.md` | Replaces tau's built-in system prompt entirely, including its `Tool summaries` section, which introduces each tool | `-s`, `--system-prompt <text or file>` |
| `APPEND_SYSTEM.md` | Appended after the system prompt | `--append-system-prompt <text or file>`, can be repeated |

For both files, tau looks first in the project's `.tau/` directory (when the project is trusted) and then in `~/.tau/`. Project and personal files are not merged: once the project's file is found, the personal one is not read. When the command-line option is given, the matching file is not read.

## Skills

A skill is a Markdown file of instructions. In the system prompt, tau lists only each skill's name, description and file location. When the model judges that the current task matches a skill's description, it reads the full content with the `read` tool and follows it. So a skill can be as detailed as you like without making every conversation longer.

### What a skill looks like

```
.tau/skills/
  release-notes/
    SKILL.md
    template.md
```

`SKILL.md`:

```md
---
name: release-notes
description: Write release notes from the git history. Use when the user asks for a changelog or release notes.
---

1. Find the last release tag with `git describe --tags --abbrev=0`, then list the commits since it with `git log --oneline <that tag>..HEAD`.
2. Group the commits by type and fill in `template.md` from this directory.
```

The part between the two `---` lines at the top of the file is called frontmatter, metadata meant for tau; the skill body for the model starts after the second `---`. Frontmatter fields:

| Field | Required | Meaning |
|---|---|---|
| `name` | No | The skill's name. When omitted, a `SKILL.md` found by scanning a directory uses the name of its directory, and a single-file skill uses its file name (without `.md`). It can contain only lowercase letters, digits and hyphens, up to 64 characters, cannot start or end with a hyphen, and cannot contain consecutive hyphens |
| `description` | Yes | Tells the model what this skill does and when to use it, up to 1024 characters. The model relies on it to decide whether to read the skill, so state clearly when it applies |
| `disable-model-invocation` | No | `true` means the skill is not listed for the model and can only be invoked by you |

Frontmatter has one `key: value` per line, and the value must be on the same line. YAML multi-line forms (such as `description: >` followed by indented continuation lines) are not supported.

Relative paths mentioned in a skill's body are relative to the directory containing `SKILL.md`.

### Where skills live

tau scans these directories in order:

| Order | Directory | Notes |
|---|---|---|
| 1 | `~/.tau/skills/` | Your personal skills |
| 2 | `~/.agents/skills/` | Your personal skills, shared with other tools that support Agent Skills |
| 3 | `<project>/.tau/skills/` | The project's skills; read only when the project is trusted |
| 4 | `<project>/.pi/skills/` | Same as above; compatible with pi's directory convention |
| 5 | `.agents/skills/` | In the current working directory and each of its parent directories up to the root of the git repository, nearest first. Read only when the project is trusted |
| 6 | Paths listed in `skills` in [Settings](settings.md) | Relative paths are relative to the directory of the settings file |
| 7 | Paths given with `--skill <path>` | Can be repeated. A skill directory or an `.md` file. For a directory skill, pass the directory rather than the `SKILL.md` inside it: when you pass the file directly, the default name comes from the file name, and `SKILL` does not meet the naming rules, so unless the frontmatter sets `name`, you get `Invalid skill metadata for SKILL` |

"Project" here means the working directory tau was started in.

Within a directory:

- A subdirectory containing `SKILL.md` is a skill, and tau does not look any deeper into that subdirectory.
- Subdirectories without `SKILL.md` are scanned further down. Directories starting with `.` and `node_modules` are skipped.
- Each `.md` file placed directly at the top level of a skills directory is also a skill, named after the file.

When two skills have the same name, the one scanned first wins, and the later one is skipped with a warning. Extensions can also provide skill directories; these come after the paths in settings.

`-ns` (`--no-skills`) makes tau load only the paths given with `--skill`, and none of items 1 to 6 in the table above.

### Using skills

- **The model uses them automatically**: you do not need to do anything. When a task matches a description, the model reads the skill file itself.
- **Invoking one by hand**: type `/skill:<name>`, optionally followed by a specific request, for example `/skill:release-notes since v1.2.0`. tau sends the skill's full content to the model together with your request.
- **Seeing the loaded skills**: `/skills` lists each skill's name, description and file location. Skills marked `(manual only)` have `disable-model-invocation` set.

Setting `"enableSkillCommands": false` in settings keeps `/skill:<name>` out of the command list; typing it by hand still works.

## Prompt templates

A prompt template is an `.md` file whose file name is the command name. Put `review.md` in `~/.tau/prompts/`, and typing `/review` then sends the file's content as your message.

```md
---
description: Review a file for bugs
---

Review $1 for bugs and risky edge cases. Focus on: ${2:-correctness}.
```

When you type `/review src/main.ts concurrency`, `$1` is replaced with `src/main.ts` and `${2:-correctness}` with `concurrency`.

The file name (without `.md`) must follow the same rules as skill names. The frontmatter can be left out entirely. Its only effective field is `description`, which is shown in the command list; when omitted, the first line of the body is used, truncated with `...` beyond 60 characters. You can write an `argument-hint` field, but the command list does not show it.

Arguments are separated by spaces; wrap an argument that contains spaces in single or double quotes. The body can use these placeholders:

| Placeholder | Replaced with |
|---|---|
| `$1`, `$2` … | The 1st, 2nd … argument; empty when missing |
| `$@` or `$ARGUMENTS` | All arguments, joined with spaces |
| `${1:-default}` | The 1st argument, or the default when it is missing or empty. `${@:-default}` and `${ARGUMENTS:-default}` work the same way |
| `${@:N}` | All arguments from the Nth onward |
| `${@:N:L}` | L arguments starting from the Nth |

Templates are loaded from these places. Only `.md` files at the top level of each directory are read; subdirectories are not:

| Order | Location |
|---|---|
| 1 | `~/.tau/prompts/` |
| 2 | `<project>/.tau/prompts/`, read only when the project is trusted |
| 3 | `<project>/.pi/prompts/`, same as above |
| 4 | Paths listed in `prompts` in settings |
| 5 | Paths given with `--prompt-template <path>`; can be repeated |

When names clash, the one loaded first wins. When a template has the same name as a built-in terminal UI command (such as `help`, `model` or `compact`), the built-in command wins and the template never runs, so avoid those names.

`-np` (`--no-prompt-templates`) makes tau load only the paths given with `--prompt-template`.

## Project trust

Skills and prompts in a project directory end up in the system prompt or in your messages, and extensions and MCP servers run code directly. To avoid running a cloned repository's contents just by entering it, tau loads these resources only from directories you have confirmed.

At startup, if the working directory contains any of the following and there is no trust record for the directory yet, tau asks `Trust this directory and load its project resources?`:

| Resource | Contents |
|---|---|
| `.tau/extensions/` | The project's extensions. Does not count when the directory has no extension files |
| `.tau/settings.json`, `.pi/settings.json` | Project settings (including the hooks in them). tau only reads `.tau/settings.json`, but an existing `.pi/settings.json` also triggers the question |
| `.tau/settings.local.json` | Only when the repository provides it: it is tracked by git, or `.tau` itself is a symbolic link. One you wrote locally yourself does not count |
| `.tau/mcp.json` | The project's MCP servers |
| `.tau/lsp.json` | The project's language servers |
| `.tau/skills/`, `.pi/skills/`, `.agents/skills/` | The project's skills. `.agents/skills/` in parent directories also counts |
| `.tau/prompts/`, `.pi/prompts/` | The project's prompt templates |
| `.tau/SYSTEM.md`, `.tau/APPEND_SYSTEM.md` | The project's system prompt |

If you answer no, or nobody can answer (for example, standard input is not a terminal), these resources are not loaded, and tau prints what it ignored, for example `Ignored .tau/mcp.json, .tau/skills: directory not trusted.`. Everything else works as usual. This no holds until tau exits; it is not written to the trust records, and the next start asks again.

There is one exception: `permissions.deny` and `permissions.ask` rules in the project settings file still apply in an untrusted project. They can only make tau deny or ask more, never loosen permissions; `permissions.allow` and additional directories wait until the project is trusted. So when you see unexpected denials or questions in an untrusted project, check the rules in the project file with `/permissions` first.

Things to know:

- **Instruction files are not subject to trust.** `AGENTS.md` and `CLAUDE.md` are read in untrusted projects too. To skip them, use `-nc`.
- **Decisions are recorded per directory** in `~/.tau/trust.json`, keyed by the working directory tau was started in. Starting in a subdirectory of the project is a separate record. The startup question records only "trust"; "do not trust" chosen with `/trust` is recorded too.
- **Changed content asks again.** The trust record stores a digest of these resources' contents at the time. If any of them changes later, tau prints `Project resources changed since they were last trusted — confirming again.` and asks again. Directories recorded as not trusted with `/trust` are not asked again. The digest follows symbolic links: a link in these directories counts by the content of the file it points to, including one that points outside the directory.
- **The digest covers only these resources.** When an extension imports a module outside the extensions directory by a relative path (such as `import "../../lib/util.ts"`), changes to those files are not detected and do not ask again. Keep the code a project extension uses inside the extensions directory, or link it in with a symbolic link.
- **Changing the decision**: run `/trust` in the terminal UI to choose again, then run `/reload` for it to take effect immediately.

## Troubleshooting

| Symptom | What to check |
|---|---|
| A skill does not appear in `/skills` | Run `/diagnostics` and look at the `resources` item, which lists the directories actually scanned and any warnings. For skills in a project, also confirm that the project is trusted |
| Warning `invalid_metadata: Invalid skill metadata for <name>` | `description` is missing or longer than 1024 characters, or the name breaks the rules. If the directory name contains uppercase letters or underscores, set a valid `name` in the frontmatter |
| A skill's description shows as `>` or `\|` | A YAML multi-line form was used. Put `description` on one line |
| Warning `invalid_frontmatter: Frontmatter opened with --- is never closed` | The opening `---` has no matching closing line |
| Warning `collision: Skill <name> is already loaded from ...` | Two skills share a name, and the later one was skipped. Rename or delete one of them |
| Warning `missing_path: skill path does not exist` | `skills` in settings or `--skill` points to a path that does not exist |
| The model does not use a skill | The description does not say clearly when to use it. Rewrite `description`, or invoke it by hand with `/skill:<name>` |
| Changing `AGENTS.md` has no effect | Run `/reload`. Confirm that you did not start with `-nc`, and that the file is in the current working directory or one of its parents |
| Startup shows `Ignored ...: directory not trusted.` | This directory is recorded as untrusted, or nobody answered the trust question. Run `/trust`, then `/reload` |

## Related

- [Settings](settings.md): keys such as `skills`, `prompts` and `enableSkillCommands`
- [Hooks](hooks.md): run your own commands before and after tool calls
- [Connectors](connectors.md): a project's `.tau/mcp.json` is also subject to project trust
- [Memory](memory.md): have tau remember facts across sessions, complementing instruction files
- [Troubleshooting](troubleshooting.md)
