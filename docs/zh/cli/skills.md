# 技能与指令文件

这一页讲三种用 Markdown 文件引导模型的方式，以及它们从哪些目录加载：

- **指令文件**（`AGENTS.md`、`CLAUDE.md`）：每次对话都生效的项目约定，例如怎么构建、怎么跑测试、代码风格。
- **技能**（`SKILL.md`）：针对某类任务的说明。平时只有它的名字和一句描述在上下文里，正文在任务匹配时模型才去读。
- **提示词模板**：你自己常用的提示，存成文件后用 `/名字` 发送。

最常见的用法是在项目根目录放一份 `AGENTS.md`：

```md
# Project notes

- Build: `npm run build`. Test a single file: `node --test path/to/file.test.ts`.
- Use tabs for indentation. Do not add new dependencies without asking.
- Never edit files under `generated/`.
```

在终端界面（TUI）里运行 `/init`，可以让模型读一遍代码库后替你写出这份文件。

## 指令文件

### 读哪些文件

tau 在每个目录里按下面的顺序找，取第一个存在的文件，同一个目录只取一个：

1. `AGENTS.override.md`
2. `AGENTS.md`（也接受 `AGENTS.MD`）
3. `CLAUDE.md`（也接受 `CLAUDE.MD`）

所以已经有 `CLAUDE.md` 的项目可以直接用；同一目录里两者都有时只读 `AGENTS.md`。`AGENTS.override.md` 用来临时盖过同目录的 `AGENTS.md`，通常不提交到仓库。

### 读哪些目录

1. `~/.tau/`：你个人的、对所有项目都生效的指令。
2. 从文件系统根目录到当前工作目录的每一级目录，由外到内。

找到的文件全部生效，不是只取最近的一个。它们按上面的顺序依次附在系统提示词之后，每份文件带着自己的路径。位置靠后的文件更具体：项目根目录的在前，子目录的在后。

指令文件在会话开始时读取。修改后运行 `/reload`，或者重新启动 tau。

如果 tau 运行在一个嵌套在主检出目录里的 git worktree 中（例如 `--worktree` 创建的），而 worktree 自己带有指令文件，那么主检出目录根部的那一份会被跳过，以免同一份内容生效两次。

不想加载指令文件时加 `-nc`（`--no-context-files`）。

### 替换或追加系统提示词

指令文件是附加在 tau 自带的系统提示词之后的。要改动系统提示词本身，用下面两个文件：

| 文件 | 作用 | 对应的命令行参数 |
|---|---|---|
| `SYSTEM.md` | 整个替换 tau 自带的系统提示词，包括其中逐个介绍工具的 `Tool summaries` 一段 | `-s`, `--system-prompt <文字或文件>` |
| `APPEND_SYSTEM.md` | 追加在系统提示词之后 | `--append-system-prompt <文字或文件>`，可重复 |

两个文件都先找项目的 `.tau/` 目录（项目受信任时），没有再找 `~/.tau/`。项目里的文件和个人的文件不会合并，找到项目的就不再读个人的。给了命令行参数时不读对应的文件。

## 技能

技能是一个带说明的 Markdown 文件。tau 在系统提示词里只列出每个技能的名字、描述和文件位置；模型判断当前任务与某个技能的描述相符时，用 `read` 工具读取完整内容再照着做。因此技能可以写得很详细，而不会让每次对话都变长。

### 一个技能的样子

```
.tau/skills/
  release-notes/
    SKILL.md
    template.md
```

`SKILL.md`：

```md
---
name: release-notes
description: Write release notes from the git history. Use when the user asks for a changelog or release notes.
---

1. Find the last release tag with `git describe --tags --abbrev=0`, then list the commits since it with `git log --oneline <that tag>..HEAD`.
2. Group the commits by type and fill in `template.md` from this directory.
```

文件开头两行 `---` 之间的部分叫 frontmatter，是写给 tau 的元数据；第二行 `---` 之后才是给模型看的技能正文。frontmatter 的字段：

| 字段 | 必填 | 含义 |
|---|---|---|
| `name` | 否 | 技能的名字。省略时，扫描目录找到的 `SKILL.md` 用它所在目录的名字，单文件技能用文件名（去掉 `.md`）。只能包含小写字母、数字和连字符，最长 64 个字符，不能以连字符开头或结尾，不能有连续的连字符 |
| `description` | 是 | 告诉模型这个技能做什么、什么时候用，最长 1024 个字符。模型靠它决定要不要读这个技能，所以要写清楚触发条件 |
| `disable-model-invocation` | 否 | `true` 表示不把这个技能列给模型，只能由你手动调用 |

frontmatter 每行一个 `键: 值`，值必须写在同一行。YAML 的多行写法（例如 `description: >` 加缩进的续行）不被支持。

技能正文里提到的相对路径，以 `SKILL.md` 所在的目录为准。

### 放在哪里

tau 按下面的顺序扫描这些目录：

| 顺序 | 目录 | 说明 |
|---|---|---|
| 1 | `~/.tau/skills/` | 你个人的技能 |
| 2 | `~/.agents/skills/` | 你个人的技能，与其他支持 Agent Skills 的工具共用 |
| 3 | `<项目>/.tau/skills/` | 项目的技能，项目受信任时才读 |
| 4 | `<项目>/.pi/skills/` | 同上，兼容 pi 的目录约定 |
| 5 | `.agents/skills/` | 当前工作目录和它的每一级上级目录里的，直到 git 仓库的根目录为止，由近到远。项目受信任时才读 |
| 6 | [设置](settings.md)里 `skills` 列出的路径 | 相对路径以设置文件所在的目录为准 |
| 7 | `--skill <path>` 给出的路径 | 可重复。一个技能目录，或一个 `.md` 文件。目录形式的技能请传目录而不是里面的 `SKILL.md`：直接传文件时默认名取自文件名，`SKILL` 不符合命名规则，除非 frontmatter 里写了 `name`，否则会报 `Invalid skill metadata for SKILL` |

这里的“项目”指启动 tau 时的工作目录。

在一个目录里：

- 含有 `SKILL.md` 的子目录是一个技能，tau 不再往这个子目录的更深处找。
- 不含 `SKILL.md` 的子目录会继续向下扫描。以 `.` 开头的目录和 `node_modules` 被跳过。
- 直接放在技能目录顶层的 `.md` 文件，每个也是一个技能，名字取文件名。

两个技能同名时，先扫描到的那个生效，后一个被跳过并给出警告。扩展也可以提供技能目录，它们排在设置里的路径之后。

`-ns`（`--no-skills`）让 tau 只加载 `--skill` 给出的路径，上表第 1 到 6 项都不读。

### 使用技能

- **模型自动使用**：不需要做什么。任务与描述相符时，模型自己去读技能文件。
- **手动调用**：输入 `/skill:<名字>`，后面可以跟一句具体的要求，例如 `/skill:release-notes since v1.2.0`。tau 把技能的完整内容和你的要求一起发给模型。
- **查看已加载的技能**：`/skills` 列出每个技能的名字、描述和文件位置。标着 `(manual only)` 的是设置了 `disable-model-invocation` 的技能。

在设置里写 `"enableSkillCommands": false` 可以让 `/skill:<名字>` 不出现在命令列表里；手动输入仍然有效。

## 提示词模板

提示词模板是一个 `.md` 文件，文件名就是命令名。把 `review.md` 放进 `~/.tau/prompts/`，之后输入 `/review` 就会把文件内容作为你的消息发出去。

```md
---
description: Review a file for bugs
---

Review $1 for bugs and risky edge cases. Focus on: ${2:-correctness}.
```

输入 `/review src/main.ts concurrency` 时，`$1` 被替换成 `src/main.ts`，`${2:-correctness}` 被替换成 `concurrency`。

文件名（去掉 `.md`）要符合和技能名相同的规则。frontmatter 可以整个省略。它只有 `description` 一个起作用的字段：显示在命令列表里，省略时取正文的第一行，超过 60 个字符时截断并加上 `...`。`argument-hint` 字段可以写，但命令列表不显示它。

参数按空格分开，带空格的参数用单引号或双引号括起来。正文里可以用这些占位符：

| 占位符 | 替换成 |
|---|---|
| `$1`、`$2` … | 第 1、第 2 … 个参数，没有时为空 |
| `$@` 或 `$ARGUMENTS` | 全部参数，用空格连接 |
| `${1:-默认值}` | 第 1 个参数，没有或为空时用默认值。`${@:-默认值}`、`${ARGUMENTS:-默认值}` 同理 |
| `${@:N}` | 从第 N 个参数开始的全部参数 |
| `${@:N:L}` | 从第 N 个参数开始的 L 个参数 |

模板从这些地方加载，只读目录顶层的 `.md` 文件，不进子目录：

| 顺序 | 位置 |
|---|---|
| 1 | `~/.tau/prompts/` |
| 2 | `<项目>/.tau/prompts/`，项目受信任时才读 |
| 3 | `<项目>/.pi/prompts/`，同上 |
| 4 | 设置里 `prompts` 列出的路径 |
| 5 | `--prompt-template <path>` 给出的路径，可重复 |

同名时先加载的生效。模板名与终端界面的内置命令（例如 `help`、`model`、`compact`）相同时，内置命令优先，模板不会被执行，所以要避开这些名字。

`-np`（`--no-prompt-templates`）让 tau 只加载 `--prompt-template` 给出的路径。

## 项目信任

项目目录里的技能和提示词会进入系统提示词或你的消息，扩展和 MCP 服务器更是会直接运行代码。为了避免“进入一个克隆下来的仓库就执行了它的内容”，tau 只从你确认过的目录加载这些资源。

启动时，如果工作目录里存在下面任何一项，而这个目录还没有信任记录，tau 会问 `Trust this directory and load its project resources?`：

| 资源 | 内容 |
|---|---|
| `.tau/extensions/` | 项目的扩展。目录里没有扩展文件时不算 |
| `.tau/settings.json`、`.pi/settings.json` | 项目设置（包括其中的钩子）。tau 只读取 `.tau/settings.json`，但 `.pi/settings.json` 存在时同样会触发询问 |
| `.tau/settings.local.json` | 仅当它由仓库提供时：被 git 跟踪，或者 `.tau` 本身是一个符号链接。你自己在本地写的不算 |
| `.tau/mcp.json` | 项目的 MCP 服务器 |
| `.tau/lsp.json` | 项目的语言服务器 |
| `.tau/skills/`、`.pi/skills/`、`.agents/skills/` | 项目的技能。`.agents/skills/` 在上级目录里也算 |
| `.tau/prompts/`、`.pi/prompts/` | 项目的提示词模板 |
| `.tau/SYSTEM.md`、`.tau/APPEND_SYSTEM.md` | 项目的系统提示词 |

回答“否”，或者没有人可以回答（例如标准输入不是终端）时，这些资源不加载，tau 会打印被忽略的项目，例如 `Ignored .tau/mcp.json, .tau/skills: directory not trusted.`。其余功能照常。这个“否”只管到 tau 退出为止，不写进信任记录，下次启动还会再问。

有一个例外：项目设置文件里的 `permissions.deny` 和 `permissions.ask` 规则在不受信任的项目里仍然生效。它们只会让 tau 拒绝或多问，不会放宽权限；`permissions.allow` 和附加目录则要等到信任之后才生效。所以在不受信任的项目里遇到意料之外的拒绝或询问时，先用 `/permissions` 看看项目文件里的规则。

需要知道的几点：

- **指令文件不受信任限制。** `AGENTS.md` 和 `CLAUDE.md` 在未受信任的项目里同样会被读取。不想读取时用 `-nc`。
- **决定按目录记录**，存在 `~/.tau/trust.json` 里，键是启动 tau 时的工作目录。在项目的子目录里启动是另一条记录。启动时的询问只记下“信任”；用 `/trust` 选的“不信任”也会记下。
- **内容变了会再问。** 信任记录里保存了当时这些资源的内容摘要。之后任何一项发生变化，tau 会提示 `Project resources changed since they were last trusted — confirming again.` 并重新询问。用 `/trust` 记下“不信任”的目录不会再问。摘要跟随符号链接：这些目录里的链接按它指向的文件的内容计算，指向目录外也一样。
- **摘要只覆盖这些资源本身。** 扩展用相对路径引入扩展目录以外的模块（如 `import "../../lib/util.ts"`）时，那些文件变了不会被发现，也不会再问。项目扩展要用的代码放在扩展目录里面，或者用符号链接接进来。
- **改变决定**：在终端界面里运行 `/trust` 重新选择，再运行 `/reload` 让它立即生效。

## 排错

| 现象 | 检查什么 |
|---|---|
| 技能没有出现在 `/skills` 里 | 运行 `/diagnostics` 看 `resources` 一项，里面列出了实际扫描的目录和警告。项目里的技能还要确认项目已受信任 |
| 警告 `invalid_metadata: Invalid skill metadata for <名字>` | 缺少 `description`、`description` 超过 1024 个字符，或者名字不符合规则。目录名含大写字母或下划线时，在 frontmatter 里写一个合规的 `name` |
| 技能的描述显示成 `>` 或 `\|` | 用了 YAML 的多行写法。把 `description` 改成一行 |
| 警告 `invalid_frontmatter: Frontmatter opened with --- is never closed` | 开头的 `---` 没有对应的结束行 |
| 警告 `collision: Skill <名字> is already loaded from ...` | 两个技能同名，后一个被跳过。改名或删掉其中一个 |
| 警告 `missing_path: skill path does not exist` | 设置里的 `skills` 或 `--skill` 指向了不存在的路径 |
| 模型没有使用某个技能 | 描述没有说清什么时候该用。改写 `description`，或者用 `/skill:<名字>` 手动调用 |
| 改了 `AGENTS.md` 没有效果 | 运行 `/reload`。确认启动时没有加 `-nc`，并且文件在当前工作目录或它的上级目录里 |
| 启动时显示 `Ignored ...: directory not trusted.` | 这个目录被记录为不信任，或者没有人回答信任问题。运行 `/trust` 后 `/reload` |

## 相关

- [设置](settings.md)：`skills`、`prompts`、`enableSkillCommands` 等键
- [钩子](hooks.md)：在工具调用前后运行你自己的命令
- [连接器](connectors.md)：项目的 `.tau/mcp.json` 同样受项目信任约束
- [记忆](memory.md)：让 tau 跨会话记住事实，与指令文件互补
- [排错](troubleshooting.md)
