# 自定义状态栏

终端界面（TUI）底部有一行内置的状态信息。你可以在它上面加自己的状态栏：在 `settings.json` 里配一条命令，tau 把会话信息以 JSON 交给它，命令输出的每一行就显示在那里。常见用途是显示模型、上下文用量、git 分支、费用。

```json
{
	"statusLine": {
		"type": "command",
		"command": "bash ~/.tau/statusline.sh",
		"padding": 0,
		"refreshInterval": 5
	}
}
```

配置格式和标准输入的字段名与 Claude Code 的 `statusLine` 一致，现有的状态栏脚本一般可以直接用。

不想自己写脚本时，在 TUI 里输入 `/statusline show the model, context percentage and git branch`。tau 会让模型写出 `~/.tau/statusline.sh` 并改好全局设置；修改设置文件需要你批准。不带参数的 `/statusline` 按“模型、上下文百分比、git 分支”来写。`/statusline off` 把 `statusLine` 从全局设置里删掉。

## 配置项

| 键 | 含义 | 默认值 |
|---|---|---|
| `type` | 只能是 `"command"`，可以省略 | `"command"` |
| `command` | 要运行的命令，必填 | 无 |
| `padding` | 每行前面多加的空格数 | 0 |
| `refreshInterval` | 除了下文的触发时机之外，每隔这么多秒再运行一次，最小 1 | 不定时运行 |

- 写在 `~/.tau/settings.json`（全局设置）里的总是生效。写在项目的 `.tau/settings.json` 里的要等项目受信任之后才生效，生效后优先于全局设置里的。
- 设置文件改动后，下一次触发时读到新配置，不需要重启。
- `statusLine` 不是对象、`type` 不是 `"command"`、`command` 为空时，整项被忽略，没有提示。
- 命令在你当前终端里的 tau 进程中运行，即使会话本身运行在常驻服务（daemon）里也是这样。所以它的环境变量就是这个终端的完整环境，另加终端尺寸 `COLUMNS` 和 `LINES`。
- 命令由 bash 执行，Windows 上是 Git Bash。`shellPath` 设置对状态栏命令不起作用。
- Windows 上有一个例外：命令里出现 `C:\…`、`C:/…` 这样的盘符路径、`.bat` 或 `.cmd` 文件、`%名字%` 形式的变量，或者以 `cmd`、`powershell`、`dir` 这类 Windows 自带命令开头时，整条命令改由 `cmd.exe` 执行；机器上找不到 Git Bash 时也是这样。想让命令稳定地在 Git Bash 里运行，路径请写成 `~/…` 或 `/c/Users/…`。
- 命令的工作目录是启动 tau 时的目录（用 `--worktree` 启动时是那个 worktree 的目录），会话中途换了目录也不变。需要会话当前的目录时，从输入的 `cwd` 字段取。

## 什么时候运行

状态信息可能变化时运行一次：启动和切换会话、每条助手回复之后、压缩结束、切换权限档位、切换模型或思考等级、`/add-dir` 之后，以及 `refreshInterval` 到点时。

- 300 毫秒内的多次触发合并成一次。
- 新的一次运行开始时，还没结束的上一次被终止。
- 命令没有固定的超时。运行慢的命令会让状态栏更新滞后，请把耗时操作的结果缓存起来。

## 输出

- 标准输出的每一行显示为一行。可以使用 ANSI 颜色和 OSC 8 链接。超出终端宽度的部分被截掉。
- 只有退出码为 0 并且至少有一行非空输出时才显示。命令失败或没有输出时，自定义的几行不显示，内置状态信息不受影响。

## 标准输入

命令从标准输入读到一个 JSON 对象：

```json
{
	"session_id": "019a…",
	"session_name": "parser",
	"transcript_path": "/home/me/.tau/sessions/…/x.jsonl",
	"cwd": "/work/proj/.tau/worktrees/fix-login",
	"model": { "id": "deepseek/deepseek-flash", "display_name": "deepseek/deepseek-flash" },
	"workspace": {
		"current_dir": "/work/proj/.tau/worktrees/fix-login",
		"project_dir": "/work/proj",
		"added_dirs": [],
		"git_worktree": "fix-login"
	},
	"version": "0.2.0",
	"cost": { "total_cost_usd": 0.0123, "total_duration_ms": 45000 },
	"context_window": {
		"total_input_tokens": 15234,
		"total_output_tokens": 4521,
		"context_window_size": 1000000,
		"used_percentage": 1.5,
		"remaining_percentage": 98.5,
		"current_usage": {
			"input_tokens": 8500,
			"output_tokens": 1200,
			"cache_creation_input_tokens": 0,
			"cache_read_input_tokens": 2000
		}
	},
	"exceeds_200k_tokens": false,
	"thinking": { "enabled": true },
	"effort": { "level": "high" },
	"worktree": {
		"name": "fix-login",
		"path": "/work/proj/.tau/worktrees/fix-login",
		"branch": "worktree-fix-login",
		"original_cwd": "/work/proj",
		"original_branch": "main"
	},
	"permission_mode": "supervised",
	"provider": "deepseek"
}
```

上面的例子是一个用 `tau --worktree fix-login` 打开的会话。几个不容易从名字看出含义的字段：

| 字段 | 含义 |
|---|---|
| `model.id`、`model.display_name` | 两者相同，都是 tau 界面上显示的模型名。模型来自 `models.json` 时是 `供应商/模型 id` |
| `cwd`、`workspace.current_dir` | 会话当前的工作目录，两者相同 |
| `workspace.project_dir` | 启动 tau 时的目录；输入里带 `worktree` 字段时是主仓库的目录 |
| `workspace.added_dirs` | 用 `--add-dir`、`/add-dir` 或设置加进来的其他工作目录 |
| `cost.total_cost_usd` | 这个会话累计的费用，美元 |
| `cost.total_duration_ms` | 这次打开 TUI 以来经过的毫秒数 |
| `context_window.total_input_tokens`、`total_output_tokens` | 这个会话累计的输入（含缓存读写）和输出 token 数 |
| `context_window.used_percentage`、`remaining_percentage` | 当前上下文占模型上下文窗口的百分比和剩余的百分比，保留一位小数 |
| `context_window.current_usage` | 最近一条助手回复的 token 用量 |
| `exceeds_200k_tokens` | 当前上下文是否超过 20 万 token |
| `thinking.enabled`、`effort.level` | 思考是否开着、当前的思考等级。等级为 `none` 时 `enabled` 是 `false` |

### 缺失、`null` 和 0

脚本取数值之前要分清三种情况，它们的含义不同：

- **字段不出现**：tau 没有这项信息。用 `jq` 取到的是 `null`。
- **字段是 `null`**：字段总是存在，但这个值现在算不出来。
- **数字 0**：确实是 0。比如会话刚开始时 `total_input_tokens` 是 0。

| 字段 | 情况 |
|---|---|
| `session_id`、`session_name`、`transcript_path` | 没有对应信息时不出现（比如会话没有名字、没有存盘） |
| `cost.total_cost_usd` | 累计费用大于 0 时是数字，否则是 `null`，从不为 0。`null` 有两种原因，脚本分辨不出：模型没有配置单价；或者配置了单价但还没有产生费用（会话刚开始，或单价本身是 0） |
| `context_window.context_window_size`、`used_percentage`、`remaining_percentage` | 不知道模型的上下文窗口大小时为 `null`。知道窗口大小时，刚开始的会话 `used_percentage` 是 0 |
| `context_window.current_usage` | 还没有助手回复时为 `null` |
| `thinking`、`effort` | 不知道思考等级时两个都不出现 |
| `workspace.git_worktree`、`worktree` | 会话不在 tau 管理的 worktree 里时不出现，见下文 |
| `worktree.original_branch` | 主仓库当时不在任何分支上时不出现 |
| `version`、`provider` | 不知道时不出现 |

其余字段总是存在。在 `jq` 里，`.cost.total_cost_usd // empty` 在值为 `null` 或字段缺失时不输出任何内容，适合用来决定要不要显示这一段；不要写成 `// 0`，那样会把“不知道”显示成 0。

`workspace.git_worktree` 和 `worktree` 在两种情况下出现：

- 会话是用 `tau --worktree` 打开的。
- 会话运行在你启动的这个 tau 进程里（比如加了 `--no-daemon`），模型在对话中途用 `enter_worktree` 工具进入了一个 worktree。

会话运行在常驻服务里时，模型用 `enter_worktree` 进入 worktree 之后这两个字段不会出现，只有 `cwd` 和 `workspace.current_dir` 变成 worktree 的目录。

`permission_mode` 和 `provider` 是 tau 增加的字段，Claude Code 的输入里没有。会话运行在常驻服务里时，`provider` 是你启动这个终端里的 tau 时按设置和 `-m` 选出的那个模型的供应商，不随会话实际使用的模型变化（比如恢复了一个用别的模型的会话，或者用 `/model` 换了供应商）；要取当前模型的供应商，用 `model.id` 里 `/` 之前的部分。模型单价和上下文窗口大小的配置方法见[安装与首次运行](install.md)。

## 例子

把下面的脚本存成 `~/.tau/statusline.sh`，它显示模型、上下文用量和 git 分支：

```bash
#!/usr/bin/env bash
input=$(cat)
model=$(echo "$input" | jq -r '.model.display_name')
used=$(echo "$input" | jq -r '.context_window.used_percentage // empty')
branch=$(git branch --show-current 2>/dev/null)
printf '\033[36m%s\033[0m' "$model"
[ -n "$used" ] && printf ' · ctx %s%%' "$used"
[ -n "$branch" ] && printf ' · \033[33m%s\033[0m' "$branch"
echo
```

没有安装 jq 时可以用 node 取字段：

```bash
model=$(node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).model.display_name))' <<< "$input")
```

## 排错

| 现象 | 原因和处理 |
|---|---|
| 状态栏不出现 | 先在终端里手工运行命令并喂一段 JSON：`echo '{"model":{"display_name":"x"},"context_window":{}}' \| bash ~/.tau/statusline.sh; echo "exit=$?"`。退出码不是 0 或没有输出时不显示 |
| 配置写了但完全不运行 | `statusLine` 必须是对象，`type` 省略或为 `"command"`，`command` 非空，否则整项被忽略且没有提示。写在项目设置里的还要求项目受信任 |
| Windows 上命令报找不到 `jq` 或路径 | 命令在 Git Bash 里运行，要确认 Git Bash 里能找到用到的程序。路径用 `~/…` 或 `/c/Users/…` 的写法；写成 `C:/Users/…` 时整条命令会改由 `cmd.exe` 执行，这时命令里的 `bash` 找到的不一定是 Git Bash |
| 百分比一直是空的 | `used_percentage` 是 `null`：tau 不知道这个模型的上下文窗口大小。在 `models.json` 里给模型写 `contextWindow`，脚本里也要处理 `null` |
| 费用一直是空的 | `total_cost_usd` 是 `null`。发过几轮之后仍然是 `null`，说明模型没有配置单价；刚开始的会话在产生费用之前也是 `null` |
| 状态栏更新慢半拍 | 命令运行时间长。新的触发会终止上一次运行，一直被打断就一直不更新。缩短命令的运行时间 |
| `/statusline off` 之后仍然显示 | 它只删除全局设置里的 `statusLine`。项目设置里的要手工删除 |

## 相关

- [设置](settings.md)：两份设置文件和项目信任
- [钩子](hooks.md)：在固定时机运行命令
- [worktree](worktrees.md)：`worktree` 字段对应的功能
- [排错](troubleshooting.md)
