# 在 worktree 里工作

`tau --worktree` 新建一个 git worktree（同一个仓库的另一份检出，有自己的目录和分支），并让会话在里面运行。这样可以在同一个仓库里同时开几个 tau，各改各的文件，互不干扰；主仓库的工作区也保持不动。

这一页讲怎样用 `--worktree` 启动、新 worktree 从哪个提交开始、怎样带上依赖和本地配置、退出时怎样清理，以及模型怎样在对话中途进出 worktree。

## 最小例子

```bash
tau --worktree fix-login              # create (or reopen) the worktree "fix-login"
tau --worktree                        # generated name, e.g. bright-running-fox
tau --worktree fix-login --continue   # continue the last session in that worktree
tau --worktree fix-login -p "run the tests"
```

启动时 tau 打印一行 `Worktree fix-login on branch worktree-fix-login: <路径>`，之后的文件操作和命令都在这个目录里进行。

## 位置和名字

- worktree 建在 `<仓库>/.tau/worktrees/<名字>`，分支是 `worktree-<名字>`。在某个 worktree 里再运行 `tau --worktree`，新的仍然建在主仓库下面。
- 名字以字母或数字开头，只能包含字母、数字、`.`、`_`、`-`，不能含 `..`。
- 紧跟在 `--worktree` 后面、符合上述规则的那个词被当作名字。所以要同时给一条消息时，把名字写上，或者把消息放在别的选项后面。
- 名字对应的 worktree 已经存在时，重新打开它，不新建。
- 不给名字时自动生成一个。目录或分支 `worktree-<名字>` 还存在的名字视为已占用，不会被再次生成。
- tau 在仓库的 `info/exclude` 里加一行 `/.tau/worktrees/`，所以主仓库的 `git status` 里看不到这些 worktree。这个文件只在本机生效，不会改动仓库里被跟踪的文件。

`--worktree` 可以和终端界面（TUI）、`--repl`、`-p`、`--mode json` 一起用。和 `--mode rpc`、`--mode acp`、`tau serve` 一起用时报错 `--worktree works with the TUI, the REPL, -p and --mode json.`。

## 从哪个提交开始

先解释三个 git 的词，下面都要用到：

- `HEAD` 是你本地当前检出的那个提交，也就是主仓库工作区现在所在的位置，包括你提交了但还没有推送的内容。
- `origin/HEAD` 是本地记着的“远端 `origin` 的默认分支是哪一个”，通常指向 `origin/main`。`git clone` 得到的仓库自动带着这条记录；用 `git remote add origin …` 手动加远端的仓库没有，可以运行 `git remote set-head origin --auto` 补上。
- `origin/main` 这类远端分支在本地的位置只在 fetch 时更新。所以“远端默认分支的最新提交”实际指的是最近一次 fetch 取回来的那个提交。

新建一个 worktree 时，起点由全局设置 `~/.tau/settings.json` 里的 `worktree.baseRef` 决定：

| 值 | 新 worktree 的起点 |
|---|---|
| `"fresh"`（默认） | 远端默认分支（`origin/HEAD`）的最新提交。本地还没有推送的提交不在里面 |
| `"head"` | 本地的 `HEAD`，包括没有推送的提交 |

有一种情况不看 `baseRef`：你给的名字对应的分支 `worktree-<名字>` 已经存在，而目录不在了。最常见的原因是以前用 `git worktree remove` 删了这个 worktree，这条命令不删分支。这时新的 worktree 直接检出这个已有的分支，从它上次停下的提交继续，分支上原来的提交都在。想从最新的默认分支重新开始，先删掉旧分支（`git branch -D worktree-<名字>`），或者换一个名字。

用 `"fresh"` 时：

- 仓库超过 24 小时没有 fetch 过的话，tau 先 fetch 一次默认分支，最多等 5 秒。fetch 失败就用本地已有的远端分支。
- 仓库没有远端，或者没有 `origin/HEAD` 时，用本地的 `HEAD`。
- 重新打开一个已有的 worktree 时，如果它没有改动、仍在自己的分支上，并且它的 `HEAD` 是最新默认分支的祖先（移过去不会丢任何提交），tau 把它移到最新的默认分支。否则它停在原来的位置。

```json
{ "worktree": { "baseRef": "head" } }
```

## 带上被忽略的文件

新的 worktree 只有 git 跟踪的文件。`.env`、`node_modules` 这类被忽略的文件有两种办法带过去。

**复制文件：`.worktreeinclude`**。在主仓库根目录放一个 `.worktreeinclude`，写法和 `.gitignore` 相同。主仓库里被 git 忽略、同时匹配其中某一行的文件，在新建 worktree 时复制过去：

```text
.env
.env.local
config/secrets.json
```

**链接目录：`worktree.symlinkDirectories`**。在全局设置里列出要从主仓库链接过去的目录，省得每个 worktree 都安装一遍依赖：

```json
{ "worktree": { "symlinkDirectories": ["node_modules"] } }
```

Windows 上用目录联接（junction），不需要管理员权限。删除 worktree 时 tau 先删链接，不会动主仓库里的目录。建不了链接时（比如没有权限）这一项被跳过，需要在 worktree 里自己安装依赖。

`worktree` 下的两个设置只从全局设置读取，项目设置里写了不生效。

## 在 worktree 里有什么不同

| 方面 | 行为 |
|---|---|
| 会话记录 | 按工作目录保存，所以每个 worktree 有自己的会话。`tau --worktree <名字> --continue` 接着上次在这个 worktree 里的会话 |
| 项目记忆 | 与主仓库共用一份，所有 worktree 看到的相同，见 [memory.md](memory.md) |
| 权限规则 | 审批时选“总是允许”存下的规则写进主仓库的 `.tau/settings.local.json`，删掉 worktree 不会丢 |
| `AGENTS.md` | worktree 里有自己的一份时，不再加载主仓库的同名文件，同一份内容不会加载两遍 |
| 项目信任 | 主仓库已被信任、而这个 worktree 还没有自己的信任记录时，worktree 也记为受信任。其他情况见表后的说明 |
| 状态栏 | 自定义状态栏收到的 JSON 里有 `worktree` 字段，见 [statusline.md](statusline.md)。用 `--worktree` 启动时总是有；对话中途进入 worktree 的情况见[对话中途进出](#对话中途进出) |

项目信任是按目录记录的，主仓库和每个 worktree 各有各的记录。tau 只在进入一个**还没有记录**的 worktree 时，把主仓库的“受信任”带过去。所以下面几种情况里，worktree 的信任和主仓库不一样：

- 这个 worktree 以前被你选过“不信任”。它保持不受信任，tau 不会再问，也不会因为主仓库受信任而改过来。要改的话在这个 worktree 里用 TUI 的 `/trust`。
- 这个 worktree 已经记为受信任，但它里面的项目设置、扩展、技能等内容后来变了（比如被移到了最新的默认分支，或者模型改了 `.tau/settings.json`）。tau 提示 `Project resources changed since they were last trusted — confirming again.` 并重新询问。这和主仓库里内容变化后重新询问是同一条规则。
- 主仓库本身还没有被信任。worktree 和普通目录一样单独询问。

项目信任的规则见 [skills.md](skills.md)。

## 退出时

用 `--worktree` 启动，在 TUI 里正常退出，或者在终端里运行的 `--repl` 里正常退出时，tau 按 worktree 的状态处理：

| worktree 的状态 | 处理 |
|---|---|
| 没有改动，没有新提交，名字是自动生成的 | 连同分支一起删掉，不询问 |
| 没有改动，没有新提交，名字是你给的 | 询问是否删除，默认保留 |
| 有改动或新提交 | 询问保留（`k`）还是删除（`r`），默认保留。删除会丢掉这些改动和提交 |
| git 出错，查不清状态 | 询问，并说明哪一项没查清，默认保留 |

保留时 tau 打印恢复命令：`Kept <路径>. Resume with: tau --worktree <名字> --continue`。

这里的“改动”指 `git status` 里的变化，`symlinkDirectories` 建的链接不算。“新提交”指只有这个 worktree 持有的提交：从它的 `HEAD` 或 `worktree-<名字>` 分支能到达，而其他分支、远端分支和标签都到不了的提交。所以分离 `HEAD` 上的提交、复用的旧分支上的提交也算。

以下情况不清理，worktree 留在磁盘上：

- 用 `-p` 或 `--mode json` 运行。
- 用 `--repl` 运行，但标准输入不是终端（比如把几行输入通过管道交给它）。这时没有人能回答上面的询问。
- 进程被信号结束，或者终端被直接关掉。

有一个例外：自动起名的 worktree 刚建好，tau 就因为参数错误等原因在会话开始前退出，而且里面没有任何改动，这时它会被删掉。

之后要手动删除：

```bash
git worktree remove .tau/worktrees/fix-login
git branch -D worktree-fix-login
```

## 对话中途进出

模型也可以在对话中途建一个 worktree、把会话搬进去，做完再搬回来。直接对它说“开个 worktree 改这个”即可。它用的是 `enter_worktree` 和 `exit_worktree` 两个工具。

**`enter_worktree`**

| 参数 | 行为 |
|---|---|
| 不带参数，或 `{name}` | 按前面的规则新建 worktree 并进入。名字已存在时重新打开它 |
| `{path}` | 进入本仓库已有的 worktree（`git worktree list` 里列出的） |

`name` 和 `path` 不能同时给。

用 `path` 进入 `.tau/worktrees/` 以外的 worktree 时，tau 要你确认一次（`Enter the worktree at <路径>?`）。权限规则和“总是允许”都免不了这次确认，只有 `bypass` 权限档位不问。在终端里运行的 `-p` 同样会问你。没有人可问时拒绝，报 `Entering <路径> needs the user's approval, and no one can be asked here.`：标准输入不是终端（管道、CI），或者用 `--mode json` 运行，都属于这种情况。

会话已经在某个 worktree 里时（包括用 `--worktree` 启动的），只能用 `path` 切换到另一个，而且目标必须在本仓库的 `.tau/worktrees/` 下面。

**搬进去之后**

- 马上跟过去的：工作目录、文件工具、`bash` 和 `powershell`、后台命令、权限检查用的工作目录（`/add-dir` 加的目录保留）、钩子、语言服务器。
- 在 TUI 里，这一轮结束时 tau 重新加载项目设置、`AGENTS.md`、项目扩展和技能，效果与 `/reload` 相同。
- 在 REPL、`-p` 和 `--mode json` 里，设置和扩展仍然是启动目录的那一套。

**`exit_worktree`**

`exit_worktree {action, discard_changes?}` 把会话搬回进入之前的目录。用 `--worktree` 启动的会话也可以用它回到主仓库。

| `action` | 行为 |
|---|---|
| `"keep"` | 保留 worktree 和分支 |
| `"remove"` | 把 worktree 和分支一起删掉 |

worktree 里有改动或新提交时，`remove` 必须同时带 `discard_changes: true`，否则工具报错并写明有几个改动的文件、几个新提交。带了以后 tau 仍然要你审批这次调用，只有 `bypass` 档位不问。在终端里运行的 `-p` 同样会问你。没有人可问时（标准输入不是终端，或者用 `--mode json` 运行），以及 `ci` 权限档位下，这次调用被拒绝，worktree 原样保留。

**恢复会话**

会话文件留在最初的目录，里面记着会话当前所在的 worktree。用 `--continue`、`--session` 或 `/resume` 恢复时，会话回到那个 worktree，并提示 `Back in worktree <名字>`。worktree 已经被删掉时，会话留在启动目录并说明原因。

**退出 tau 时**

没有用 `--worktree` 启动、只是对话中途进入 worktree 的会话，不要依赖退出时的询问来清理：这个 worktree 可能原样留在磁盘上。不想保留它时，退出前让模型调用 `exit_worktree` 并选择删除，或者事后按上一节的命令手动删除。

**哪里没有这两个工具**

- 会话以 `read-only` 权限档位打开时。之后用 `/mode` 换到别的档位也不会把它们加回来，要用别的档位重新启动。
- `--mode rpc` 里。
- `--mode acp` 的会话在自己的进程里运行时（比如带了 `--no-daemon`）。`--mode acp` 默认把会话交给常驻服务（daemon）运行，那时有这两个工具。
- 子代理里。子代理使用自己的临时 worktree，见 [subagents.md](subagents.md)。

**会话在常驻服务里运行时**

不带 `--worktree` 启动的 TUI 默认把会话交给常驻服务运行。这两个工具在那里照常可用，但有两点要知道：

- 服务进程里的所有会话共用同一份“当前在哪个 worktree”的记录。只有一个会话用 worktree 时没有影响。一个会话已经进了 worktree、另一个会话又调用这两个工具时，后一个会话操作的是前一个会话的 worktree：`enter_worktree` 报 `The session is already in worktree …`；`exit_worktree` 把后一个会话搬到前一个会话进入之前的目录，带 `remove` 时删掉的也是前一个会话的 worktree。要在几个会话里同时用 worktree，用 `tau --worktree` 分别启动：带 `--worktree` 的运行不经过常驻服务，每个会话在自己的进程里。
- 自定义状态栏收不到 `worktree` 字段。状态栏脚本在 TUI 的进程里运行，它不知道服务进程里的会话进了 worktree。

常驻服务见 [daemon.md](daemon.md)。

## 排错

| 现象 | 原因和处理 |
|---|---|
| `Error creating worktree: --worktree needs a git repository` | 当前目录不在 git 仓库里。先 `git init` 并提交一次 |
| `Error creating worktree: Failed to resolve base branch "HEAD": the repository has no commits yet` | 仓库还没有任何提交。先提交一次 |
| `--worktree works with the TUI, the REPL, -p and --mode json.` | `--worktree` 不能和 `--mode rpc`、`--mode acp`、`tau serve` 一起用 |
| 消息的第一个词被当成了 worktree 名字 | `--worktree` 后面第一个像名字的词就是名字。明确写出名字，如 `tau --worktree fix-login "消息"` |
| 新 worktree 里没有本地刚提交的内容 | 默认起点是远端默认分支。把 `worktree.baseRef` 设成 `"head"` |
| 新 worktree 里是很久以前的代码，或者带着以前的提交 | 分支 `worktree-<名字>` 以前就存在，新 worktree 直接检出了它，没有按 `baseRef` 取起点。删掉旧分支（`git branch -D worktree-<名字>`）或换一个名字 |
| `Error creating worktree: …` 里有 `is a missing but already registered worktree` | 这个 worktree 的目录被直接删掉了，git 里还留着它的登记。在主仓库里运行 `git worktree prune`，再重试 |
| 设了 `"fresh"`，起点却是本地的 `HEAD` | 仓库没有 `origin/HEAD` 这条记录（远端是手动 `git remote add` 的）。运行 `git remote set-head origin --auto` |
| 主仓库已经信任了，进 worktree 还是被问，或者项目设置没有加载 | 这个 worktree 有自己的信任记录：以前选过不信任，或者它里面的项目资源变了。见[在 worktree 里有什么不同](#在-worktree-里有什么不同) |
| `Entering … needs the user's approval, and no one can be asked here.` | 模型要进入 `.tau/worktrees/` 以外的 worktree，而这次运行没有人可问（标准输入不是终端，或 `--mode json`）。在终端里运行，或者用 `bypass` 档位 |
| `The session is already in worktree …`，但这个会话并没有进过 worktree | 常驻服务里另一个会话进了 worktree，服务里的会话共用这份记录。见[对话中途进出](#对话中途进出)的最后一段 |
| 新 worktree 里没有 `.env` 或 `node_modules` | 它们被 git 忽略。用 `.worktreeinclude` 复制文件，用 `worktree.symlinkDirectories` 链接目录 |
| `worktree.baseRef` 写在项目设置里不起作用 | 这两个设置只从 `~/.tau/settings.json` 读取 |
| `Could not remove worktree …: <原因>` | git 删除失败，worktree 保留。按冒号后面 git 给出的原因处理，再手动 `git worktree remove` |
| 模型报 `Not removed: it has N changed files and M new commits` | `exit_worktree` 不会默默丢掉工作。确认不要这些改动后，让模型带 `discard_changes: true` 再调用，或者选 `keep` |

## 相关

- [subagents.md](subagents.md)：让子代理在各自的 worktree 里并行改代码
- [settings.md](settings.md)：`worktree.baseRef`、`worktree.symlinkDirectories`
- [memory.md](memory.md)：worktree 共用的项目记忆
- [permissions.md](permissions.md)：权限档位与“总是允许”
- [daemon.md](daemon.md)：常驻服务，会话在哪个进程里运行
