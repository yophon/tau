# 子代理

子代理是主会话派出去干一件事的另一个 Agent。它有自己的上下文，做完只把最终结果交回主会话，中间读过的文件和跑过的命令不占主会话的上下文。适合用它做范围明确的调查、并行处理几件互不相关的事，或者让几个子代理各自在独立的 worktree 里改代码。

子代理由模型通过 `subagent` 工具派出，你不需要配置就能用。这一页讲模型能怎样派子代理、你怎样定义自己的子代理、怎样查看和停止它们。

## 最小例子

直接对 tau 说：

```text
用 scout 子代理看一下 packages/auth 里登录流程是怎么走的，只要结论。
```

模型会调用 `subagent` 工具，参数类似：

```json
{ "agent": "scout", "task": "Trace the login flow in packages/auth and summarize it." }
```

子代理跑完后，它的回答作为工具结果回到主会话，末尾带着编号，比如 `[agent id: sub-1]`。输入 `/agents` 查看有哪些子代理可用。

## 四种派法

| 派法 | `subagent` 的参数 | 说明 |
|---|---|---|
| 单个 | `{agent?, task, name?, isolation?, effort?}` | 不写 `agent` 时用 `worker` |
| 并行 | `{tasks: [{agent?, task, name?, isolation?, effort?}, ...]}` | 最多 8 个任务，同时运行 4 个 |
| 链式 | `{chain: [{agent?, task, name?, isolation?, effort?}, ...]}` | 按顺序运行，任务文字里的 `{previous}` 换成上一步的输出 |
| 后台 | 以上任一种加 `background: true` | 工具立刻返回，结果之后作为一条后续消息送回主会话 |

每一步的可选参数：

| 参数 | 作用 |
|---|---|
| `name` | 给这个子代理起名，之后可以按名字给它发消息。以字母或数字开头，只能用字母、数字、`.`、`-`、`_`，最多 64 个字符 |
| `isolation` | 写 `"worktree"` 让它在自己的 git worktree 里运行，见[在自己的 worktree 里运行](#在自己的-worktree-里运行) |
| `effort` | 这次运行的思考级别：`low`、`medium`、`high`、`xhigh`、`max`。优先于子代理定义里的；都没写时与主会话相同 |

同时给了几种参数时，`tasks` 优先，其次 `chain`，最后才是单个的 `task`。

### 子代理能用哪些工具

先分清两个词。主会话里**已注册**的工具是这次会话里存在的全部工具，包括内置工具、扩展的工具和 MCP 工具。其中**已启用**的是当前交给模型的那一部分，也就是 TUI 的 `/tools` 里开着的。有些工具注册了但默认不启用，比如 `apply_patch`。

子代理的工具分两种情况决定：

| 子代理的定义 | 它能用的工具 |
|---|---|
| 没有写 `tools`（比如内置的 `worker`） | 主会话在派出它那一刻**已启用**的工具，去掉下面三类 |
| 写了 `tools` | 清单里的名字，从主会话**已注册**的工具里按名字取。清单里写了什么就给什么，包括主会话没有启用的工具和下面第 2、3 类工具。主会话里没有注册的名字被悄悄跳过，不报错 |

没有写 `tools` 时不带的三类工具：

1. `subagent` 和 `send_message`。子代理不能再派子代理。这两个无论哪种情况都不给，写进 `tools` 也没用。
2. `ask_user`。子代理不向你提问，有疑问时写进结果交回主会话。
3. 属于会话的工具：定时任务（`cron_create`、`cron_list`、`cron_delete`、`schedule_wakeup`）、`monitor`、`push_notification`、`enter_worktree`、`exit_worktree`。

所以自己写定义时，`tools` 清单里不要列第 2、3 类工具，除非你确实想让这个子代理用到它们。两种情况下，定义里 `disallowedTools` 列出的工具都会再去掉。

子代理的工具调用同样要过权限检查。它的权限档位取主会话当时的档位和子代理定义里 `mode` 两者中更严的那个，在子代理启动时确定，之后主会话换档不影响正在运行的子代理。审批提示里会写明是哪个子代理发起的。权限档位见 [permissions.md](permissions.md)。

## 内置的子代理

| 名字 | 用途 | 工具 |
|---|---|---|
| `worker` | 通用，能力与主会话相同 | 主会话已启用的工具（上一节列出的三类除外） |
| `scout` | 快速调查代码，返回给别的子代理用的压缩结论 | `read`、`grep`、`find`、`ls`、`bash` |
| `planner` | 根据调查结果和需求写实现计划，不改文件 | `read`、`grep`、`find`、`ls` |
| `reviewer` | 代码评审 | `read`、`grep`、`find`、`ls`、`bash` |

主会话以 `read-only` 权限档位启动时没有 `bash` 工具，`scout` 和 `reviewer` 也就没有它。

## 定义自己的子代理

一个子代理就是一个 Markdown 文件：开头两行 `---` 之间的部分（frontmatter）写它的属性，后面的正文是给它的指示。子代理运行时的系统提示词是主会话的系统提示词（包括 `AGENTS.md` 等项目指令）后面接上这段正文，所以正文里只需要写这个子代理特有的要求。

```md
---
name: test-writer
description: Writes unit tests for a given module
tools: read, grep, find, ls, write, edit, bash
effort: high
maxTurns: 40
---

You write unit tests. Read the module first, follow the test style already used in the repository, and run the tests before you finish.
```

文件名以 `.md` 结尾，直接放在下面这些目录里（子目录里的不读）。后面的按名字覆盖前面的，同一行里也是后一个目录覆盖前一个：

| 顺序 | 目录 | 说明 |
|---|---|---|
| 1 | 内置 | 上一节的四个 |
| 2 | `~/.pi/agent/agents/`、`~/.tau/agents/` | 你自己的，对所有项目生效 |
| 3 | `.pi/agents/`、`.tau/agents/` | 项目的，只在受信任的项目里加载 |

frontmatter 只认一行一个的 `键: 值`，清单可以写成 `a, b` 或 `[a, b]`，不支持多行的 YAML 写法。字段：

| 字段 | 必填 | 作用 |
|---|---|---|
| `name` | 是 | 名字，模型用它指定子代理 |
| `description` | 是 | 一句话说明，模型靠它决定用哪个 |
| `tools` | | 能用的工具，逗号分隔或写成 `[a, b]`。写了和不写的区别见[子代理能用哪些工具](#子代理能用哪些工具) |
| `disallowedTools` | | 先按 `tools` 选，再去掉这些 |
| `model` | | 换一个模型 ID。只能换成主会话当前这个模型服务上的另一个模型，见下面的说明。不写时用主会话的模型 |
| `mode` | | 权限档位：`read-only`、`supervised`、`ci`、`accept-edits`、`autonomous`、`bypass` 之一。只能让子代理比主会话更严，不能更宽 |
| `effort` | | 思考级别，`low` 到 `max`。调用时的 `effort` 优先 |
| `maxTurns` | | 一次运行最多几轮，到了就停并报错。正整数 |
| `autoCompactWindow` | | 100000 到 1000000 之间的 token 数。子代理按这个窗口自动压缩上下文；比主会话的窗口小时才生效 |
| `isolation` | | 写 `worktree` 让它总在自己的 worktree 里运行 |
| `background` | | 写 `true` 让它总在后台运行 |

缺少 `name` 或 `description` 的文件被忽略。`effort`、`autoCompactWindow`、`maxTurns` 写了不合法的值时，这个字段不生效，其余照常，`/agents` 里会用 `!` 标出原因。`mode`、`isolation`、`background` 写了不认识的值时同样不生效，但没有任何提示，写完用 `/agents` 核对一下那一行有没有出现 `mode: …`、`background`。

**`model` 只换模型 ID，不换模型服务。** 子代理和主会话用同一个接口地址、同一把密钥，`model` 的值原样作为模型 ID 发过去。模型 ID 是服务方给模型起的名字（比如 `gpt-4o-mini`）；`models.json` 里的 `provider/id` 则是 tau 用来区分“哪个服务上的哪个模型”的写法，两者不是一回事。所以：

- 主会话在某个服务上，`model` 写这个服务提供的另一个模型的 ID，可以用。
- 写 `provider/id`，或者写另一个服务才有的模型 ID，不会切换到那个服务。整个字符串被当作模型 ID 发给主会话当前的服务，服务通常回一个“没有这个模型”的错误，子代理失败。

需要让子代理跑在另一个模型服务上时，目前只能先把主会话切到那个服务（`/model`）再派子代理。

`/agents` 列出当前能用的子代理，以及每个来自哪里、带哪些工具和设置。在 TUI 里选中一个可以看它的系统提示词。

## 编号与名字

每个子代理都有一个编号 `sub-N`，前台、后台、并行和链式的每一步各一个。编号写在结果里：单个和后台运行的在末尾（`[agent id: sub-3]`），并行和链式的在每一段的标题里。模型凭编号或名字继续和它对话。

同一个名字可以被新的子代理再次使用。模型按名字发消息时，如果这个名字上次指向的是旧的那个，工具会先提醒名字现在指向谁；模型再发一次才发给新的，或者改用编号发给旧的。

## 继续对话：`send_message`

模型用 `send_message {to, message, summary?}` 给一个子代理发消息，`to` 写编号或名字。结果取决于那个子代理的状态：

| 子代理的状态 | 结果 |
|---|---|
| 已结束（完成、失败，或被模型用 `task_stop` 停掉） | 带着它之前的全部消息加上这条消息，在后台继续运行。工具立刻返回，结果作为后续消息送回。哪些设置和第一次相同，见表后的说明 |
| 正在后台运行 | 消息在它下一次请求模型之前进入它的对话 |
| 被你在 `/tasks` 里停掉 | 拒绝：`… was cancelled by the user; it cannot be resumed.` |
| 找不到 | 报错，并列出可以发消息的子代理 |

继续一个已结束的子代理时，它的工具清单和定义里的那段指示与第一次相同。模型、权限档位、思考级别则分两种情况：

| 设置 | 第一次明确指定过 | 第一次没有指定 |
|---|---|---|
| 模型 | 定义里写了 `model`：仍用它 | 用主会话**现在**的模型 |
| 权限档位 | 定义里写了 `mode`：取它和主会话现在的档位中更严的 | 用主会话**现在**的档位 |
| 思考级别 | 定义或调用里写了 `effort`：仍用它 | 用主会话**现在**的思考级别 |

所以主会话在这期间用 `/model`、`/mode` 或 `/thinking` 换过设置的话，没有明确指定这几项的子代理继续时会跟着变。想让一个子代理每次都用固定的设置，就在它的定义里写明。

`summary` 是给你看的一行预览。发给子代理的消息只能指挥它的任务，不算你的批准，也改不了它的权限。

## 查看与停止

`/tasks` 列出后台子代理、后台命令和定时任务。在 TUI 里选中一个运行中的子代理，可以选 `View` 看它最近的工具调用和回复末尾（最近 18 行），或者选 `Stop` 停掉它。已结束的显示它的回答。也可以直接输入 `/tasks <编号>` 查看、`/tasks stop <编号>` 停止。

两种停法的区别：

| 谁停的 | 怎么停 | 之后能否用 `send_message` 继续 |
|---|---|---|
| 模型 | `task_stop`，参数写 `sub-N` 或名字 | 能 |
| 你 | `/tasks` 里选 `Stop`，或 `/tasks stop <编号>` | 不能 |

前台运行的子代理随派出它的那一轮一起停：按 Esc 中止当前这一轮即可。

## 存盘与恢复

每个子代理结束时，它的消息存到 `<会话文件去掉 .jsonl 的路径>/subagents/<编号>.jsonl`，名字、任务、工具、状态存到同名的 `.meta.json`。用 `--continue`、`--session` 或 `/resume` 恢复会话后，模型仍然可以用 `send_message` 继续这些子代理。新子代理的编号从已有的最大编号往后排。

恢复会话后有三点和恢复前不同：

- **要用编号找它。** 恢复后的会话一开始不认识以前起的名字，`send_message` 的 `to` 要写 `sub-N`。用编号联系过一次之后，这个子代理的名字才重新可用。按名字找不到时，报错里列出的“可以发消息的子代理”也不包括还没用编号联系过的那些。编号可以在以前的工具结果里找到（`[agent id: sub-3]`），也可以看 `subagents/` 目录下的文件名。
- **只有结束了的子代理才有存盘。** 存盘发生在子代理结束的时候。正常退出 tau 时，还在后台运行的子代理会被停下并存盘，状态是已停止，恢复后可以继续。进程被强行结束（终端被直接关掉、被信号杀掉）时还在运行的子代理没有存盘；它是第一次运行的话，恢复后找不到它。
- **你停掉的仍然不能继续。** 被你在 `/tasks` 里停掉的子代理，恢复会话后 `send_message` 同样拒绝。

## 在自己的 worktree 里运行

带 `isolation: "worktree"` 的子代理在一个临时的 git worktree 里工作。几个子代理并行改代码时互不影响。

- worktree 在 `<仓库>/.tau/worktrees/agent-<编号>`，分支是 `worktree-agent-<编号>`。名字已被占用时加数字后缀，如 `agent-sub-1-2`。起点、`.worktreeinclude`、`worktree.symlinkDirectories` 的规则与 `tau --worktree` 相同，见 [worktrees.md](worktrees.md)。
- 它的文件工具、`bash` 和 `powershell` 都在这个 worktree 里运行。它不能运行后台命令，也没有 `monitor`。
- 结束时没有改动也没有新提交：worktree 和分支一起删掉，结果末尾写 `[worktree removed: no changes]`。
- 结束时有改动或新提交：worktree 保留，结果末尾写 `[worktree kept: <路径> on branch <分支>]`，由主会话决定怎样合并。用 `send_message` 继续这个子代理时，它回到这个 worktree；worktree 已经被删掉的话新建一个。
- 当前目录必须在 git 仓库里，否则这个子代理启动失败。

## 排错

| 现象 | 原因和处理 |
|---|---|
| `Unknown agent "x". Available: …` | 没有这个名字的子代理。用 `/agents` 看可用的名字；自己的定义要有 `name` 和 `description` |
| 项目里 `.tau/agents/` 的定义没有出现在 `/agents` 里 | 项目级定义只在受信任的项目里加载。tau 只在项目有设置、扩展、技能这类资源时才询问是否信任；只有 `.tau/agents/` 的项目不会被询问，它的定义也不会加载。给项目加一个 `.tau/settings.json`（内容可以是 `{}`），重新启动后选择信任。项目信任见 [skills.md](skills.md) |
| `Too many parallel tasks (N). Max is 8.` | 并行任务超过 8 个。分两次派，或改成链式 |
| `/agents` 里某个子代理带 `!` | frontmatter 里有不合法的值，那个字段没有生效。按提示改 |
| 子代理报 `--worktree needs a git repository` | 用了 `isolation: "worktree"`，但当前目录不在 git 仓库里 |
| `… was cancelled by the user; it cannot be resumed.` | 这个子代理是你在 `/tasks` 里停掉的。让模型派一个新的 |
| 带 `model` 的子代理一启动就失败，报模型不存在之类的错误 | `model` 只能写主会话当前这个模型服务上的模型 ID，写 `provider/id` 或别的服务的模型不会切换服务。见[定义自己的子代理](#定义自己的子代理) |
| 定义里 `tools` 列了某个工具，子代理却没有它 | 这个名字在主会话里没有注册，被跳过了：名字写错，或者主会话以 `read-only` 启动所以没有写文件和运行命令的工具，或者对应的 MCP 服务器没连上 |
| 恢复会话后 `send_message` 报 `No subagent "名字"` | 恢复后要先用编号（`sub-N`）联系一次，名字才可用。见[存盘与恢复](#存盘与恢复) |
| 子代理报 `Prompt exceeded N turns without completing` | 达到了定义里的 `maxTurns`。调大它，或者把任务拆小 |

## 相关

- [worktrees.md](worktrees.md)：worktree 的位置、起点和清理规则
- [permissions.md](permissions.md)：权限档位与审批
- [hooks.md](hooks.md)：子代理开始和结束时触发的钩子
- [skills.md](skills.md)：项目信任
