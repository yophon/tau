# 设置（settings.json）

`settings.json` 保存 tau CLI 的长期配置：启动时用哪个模型、代理、默认开哪些工具、自动压缩和重试的参数、终端界面（TUI）的显示方式等。命令行参数和环境变量只管一次运行，想让一项配置每次都生效就写在这里。

```json
{
	"httpProxy": "http://127.0.0.1:7890",
	"defaultTools": ["+tool_search"],
	"shellCommandPrefix": "shopt -s expand_aliases\nsource ~/.bash_aliases",
	"retry": { "maxRetries": 5 },
	"externalEditor": "code --wait"
}
```

把上面的内容存成 `~/.tau/settings.json`，新开的会话就会用上。其中 `httpProxy` 这类键只在进程启动时读一次：如果 tau 的常驻服务已经在后台运行，还要执行一次 `tau serve restart`。每个键什么时候读见下文“改了之后什么时候生效”。

## 两份文件

| 文件 | 作用范围 | 什么时候读 |
|---|---|---|
| `~/.tau/settings.json`（全局设置） | 你在这台机器上的所有项目 | 总是读 |
| `<项目>/.tau/settings.json`（项目设置） | 这个项目，通常随仓库提交 | 项目受信任之后才读。只有 `permissions.deny` 和 `permissions.ask` 例外，它们总是生效 |

“受信任的项目”指你在 tau 询问 `Trust this directory and load its project resources?` 时选了同意的目录。项目设置里可以配置钩子、扩展这类会执行代码的东西，所以 tau 在你确认之前不采用它；文件内容变了会重新询问。`/trust` 可以随时修改这个决定。

不受信任的项目里，项目设置只有一处仍然起作用：`permissions` 下的 `deny` 和 `ask` 规则。这两类规则只会让 tau 拒绝或多问一次，不会放宽任何限制，所以不等信任就生效。同一个 `permissions` 下的 `allow`、`additionalDirectories`、`defaultMode` 和其他所有键一样，要等项目受信任。在一个没有信任过的仓库里发现工具调用被拒绝或总是要审批时，先看它的 `.tau/settings.json` 里有没有这样的规则。

两份文件都存在时，项目设置覆盖全局设置，规则如下：

- 值是对象的键（如 `retry`、`compaction`）逐个子键合并。项目只写 `retry.maxRetries` 时，全局设置里的 `retry.baseDelayMs` 仍然有效。
- `extensions`、`skills`、`prompts` 三个列表相加，全局的在前。
- `defaultTools`：项目的列表只含 `+名字`、`-名字` 时接在全局列表后面；含有不带符号的名字时整个替换全局列表。
- 其他键由项目的值替换。

权限规则除了这两份文件之外还读 `<项目>/.tau/settings.local.json`，见[权限](permissions.md)。

### 只认全局设置的键

下面这些键写在项目设置里不生效，打开会话时会提示。它们要么在询问项目信任之前就要用到，要么只应该由你自己决定：

`httpProxy`、`httpIdleTimeoutMs`、`defaultProvider`、`defaultModel`、`defaultThinkingLevel`、`webSearch`、`shell.envAllow`、`audit.details`、`tui.*`、`worktree.*`、`daemon.*`。

## 改了之后什么时候生效

不同的键在不同的时刻读取。先弄清你的会话运行在哪个进程里：

- 在终端里运行 `tau` 打开 TUI，或以 `--mode acp` 启动时，会话默认运行在常驻服务（daemon）里。常驻服务是一个留在后台的 tau 进程，第一次需要时自动启动，你退出 TUI 之后它仍在运行。`tau serve status` 显示它是否在运行。
- `-p`、`--repl`、`--mode json`、`--mode rpc`，以及带 `--no-daemon` 的运行，会话就在你启动的这个 tau 进程里。

下文各表“生效”一列的写法：

| 写法 | 什么时候读 | 改完之后怎样让它生效 |
|---|---|---|
| 重读 | 打开会话时，以及执行 `/reload` 时 | 在 TUI 里执行 `/reload`，或新开一个会话 |
| 开会话 | 打开会话（新建，或从存档恢复）时读一次，`/reload` 不重读 | 新开一个会话。不需要重启常驻服务 |
| 进程启动 | 运行会话的那个 tau 进程启动时读一次 | 会话在常驻服务里时执行 `tau serve restart`；否则退出后重新运行 `tau` |
| 界面启动 | 你在终端里运行 `tau` 时，由这个终端里的进程读 | 退出后重新运行 `tau`。不需要重启常驻服务 |

所以会话运行在常驻服务里时，只有“进程启动”的键以服务启动时的值为准。“重读”和“开会话”的键在每次打开会话时都重新读，项目设置也是按会话所在的目录读的。已经在常驻服务里开着的会话，重新连接上去时不会重读任何设置。

## 键一览

### 模型与网络

| 键 | 作用 | 默认值 | 项目可设 | 生效 |
|---|---|---|---|---|
| `defaultProvider`、`defaultModel` | 启动时用的模型，取 `~/.tau/models.json` 里的供应商名和模型 id。在 `/model` 的列表里按 Ctrl+S 会写这两个键 | `models.json` 里第一个可用的模型 | 否 | 进程启动 |
| `defaultThinkingLevel` | 启动时的思考等级：`none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`。`none` 表示不思考，也可以写成 `off` | 由模型端点决定 | 否 | 进程启动 |
| `fallbackModels` | 请求在开始回答之前失败、并且重试次数用完后，按顺序改用这些模型。每项写成 `供应商/模型`，必须是 `models.json` 里的模型。切换时界面显示一行 `Model fallback: …`。命令行的 `--fallback-model` 优先 | 无 | 是 | 重读 |
| `fallback.enabled`、`fallback.on` | 是否允许切换到备用模型；哪些失败原因会触发切换：`rate_limit`、`overloaded`、`network`、`auth`、`billing` | `true`、全部五种 | 是 | 重读 |
| `retry.enabled`、`retry.maxRetries`、`retry.baseDelayMs`、`retry.maxAgentDelayMs` | 请求失败后的自动重试：开关、最多几次、第一次等待的毫秒数（之后按指数增长）、单次等待的上限。环境变量 `TAU_MAX_RETRIES`、`TAU_RETRY_BASE_DELAY_MS` 优先 | `true`、3、2000、60000 | 是 | 重读 |
| `continueOnMaxTokens` | 回复（不含工具调用）被输出上限截断时，自动再请求一次接着写，连续最多 3 次 | `true` | 是 | 重读 |
| `httpProxy` | `HTTP_PROXY`、`HTTPS_PROXY` 的默认值。环境变量里已经设置的优先 | 无 | 否 | 进程启动 |
| `httpIdleTimeoutMs` | 等待响应头、等待下一段响应体的上限，毫秒。0 表示不限 | 300000 | 否 | 进程启动 |
| `webSearch` | `web_search` 工具用的搜索服务：`provider`（`brave`、`tavily`、`exa`、`searxng`）、`apiKey`、`baseUrl`。`searxng` 必须写 `baseUrl`，其余三种必须有 `apiKey` | 环境变量 `BRAVE_API_KEY`、`TAVILY_API_KEY`、`EXA_API_KEY` 里第一个有值的 | 否 | 重读 |

### 工具与命令

| 键 | 作用 | 默认值 | 项目可设 | 生效 |
|---|---|---|---|---|
| `defaultTools` | 新会话开哪些工具，写法和 `--tools` 相同：不带符号的名字表示内置工具只开这几个，`+名字` 加一个，`-名字` 去掉一个。它和 `--tools`、恢复的会话怎样合并见下文“工具列表怎么算出来” | 内置工具全开；`tool_search`、`codemode` 默认不开 | 是 | 重读 |
| `shellPath` | `bash` 工具使用的 bash 路径，开头的 `~` 表示家目录。文件不存在时启动报错 `Custom shell path not found: <路径>` | 自动查找（Windows 上找 Git Bash） | 是 | 重读 |
| `shellCommandPrefix` | 放在每条 bash 命令和 `!` 命令前面的一段脚本（单独一行），例如加载别名。PowerShell 命令和钩子不加 | 无 | 是 | 重读 |
| `shell.envAllow` | tau 不把名字含 `KEY`、`SECRET`、`TOKEN`、`PASSWORD`、`PASSWD`、`AUTH`、`CREDENTIAL` 的环境变量传给模型运行的命令。这里列出仍要保留的变量名 | 无 | 否 | 开会话 |
| `images.autoResize` | 读图片时缩小到 2000×2000 以内 | `true` | 是 | 重读 |
| `images.blockImages` | 不向模型发送任何图片，替换成文字 `Image reading is disabled.` | `false` | 是 | 重读 |
| `codemode.mode`、`codemode.inlineBudget` | `codemode` 工具启用后怎样向模型列出其他工具：`mode` 取 `on` 或 `only`，`inlineBudget` 是工具声明占用的 token 预算。脚本同时最多运行 2 个，多出的排队最多等 60 秒；环境变量 `TAU_CODEMODE_MAX_WORKERS` 修改上限 | `on`、3000 | 是 | 重读 |
| `loopDetection` | 模型连续 5 次发出相同的工具调用（名字和参数都相同），或者一段 2 到 5 个调用的序列连续重复 5 遍时，拦下并结束这一轮。同一个调用连续出现第 3 次时先提醒模型一次；重复的序列没有提醒，到第 5 遍直接结束。同一条回复里的几个相同调用只算一次。`/loop-detection on`、`off` 只改当前会话 | `false` | 是 | 重读 |
| `checkpoints` | 模型用 `write`、`edit`、`apply_patch`（或声明了会改哪些文件的扩展工具）修改一个文件之前，先把这个文件备份下来。备份按提问分组，`/rewind` 可以把文件退回到某次提问之前的样子。备份在 `~/.tau/checkpoints/<会话>`，30 天没有变动的在启动时删除。`bash` 造成的改动不备份 | `true` | 是 | 重读 |
| `permissions` | 权限规则和默认档位，见[权限](permissions.md) | 无 | 是（有限制） | 下一次工具调用 |
| `hooks` | 钩子，见[钩子](hooks.md) | 无 | 是 | 重读 |

#### 工具列表怎么算出来

`defaultTools` 和 `--tools` 的列表里有两种写法，作用不同：

- 不带符号的名字（或 `*`）只用来挑内置工具，也就是读写文件和运行命令的这十个：`read`、`grep`、`find`、`ls`、`write`、`edit`、`apply_patch`、`bash`、`powershell`（只在装有 PowerShell 的机器上有）、`task_stop`。列表里只要出现一个不带符号的名字，没有点到的内置工具就全部关掉。其他工具（`web_fetch`、`subagent`、MCP 服务器的工具等，由扩展提供）不受影响，原来开着的仍然开着。
- `+名字` 打开一个工具，`-名字` 关掉一个工具，对内置工具和扩展提供的工具都有效。默认不开的 `tool_search`、`codemode` 只能用 `+名字` 打开。

| 写法 | 结果 |
|---|---|
| `["-bash"]` | 关掉 `bash`，其余不变 |
| `["+tool_search"]` | 多开一个 `tool_search`，其余不变 |
| `["read", "grep"]` | 内置工具只剩 `read`、`grep`；`web_fetch` 等扩展工具仍然开着 |
| `["read", "grep", "-web_fetch"]` | 同上，并关掉 `web_fetch` |

几个来源按下面的顺序合并：

1. 全局设置的 `defaultTools`，再合并项目设置的（规则见上文“两份文件”）。
2. 命令行的 `--tools`：只含 `+名字`、`-名字` 时接在第 1 步的列表后面；含有不带符号的名字时，设置里的 `defaultTools` 整个不用，只按命令行的来。`--no-tools` 关掉全部工具。
3. 恢复会话（`-c`、`--session`、`/resume`）时，会话存档里记着它上次开了哪些工具，这份记录优先于 `defaultTools`。命令行 `--tools` 里的 `+名字`、`-名字` 仍然叠加在这份记录上；含有不带符号名字的 `--tools` 和 `--no-tools` 则直接决定工具列表，不看存档。

以 `read-only` 权限档位启动时，`write`、`edit`、`apply_patch`、`bash`、`powershell`、`task_stop` 根本不存在，写进列表也开不出来，见[权限](permissions.md)。在 TUI 里用 `/tools` 查看当前实际开着哪些工具。

### 会话与上下文

| 键 | 作用 | 默认值 | 项目可设 | 生效 |
|---|---|---|---|---|
| `compaction.enabled`、`compaction.reserveTokens`、`compaction.keepRecentTokens` | 自动压缩：开关、为回复预留的 token 数、压缩后原样保留的最近内容的 token 数 | `true`、16384、20000 | 是 | 重读 |
| `compaction.model` | 生成压缩摘要和分支摘要时改用另一个模型，写成 `供应商/模型`（`models.json` 里的）。写错时启动提示一句，仍用当前模型 | 当前模型 | 是 | 重读 |
| `branchSummary.reserveTokens` | `/tree` 切换分支生成摘要时预留的 token 数 | 同 `compaction.reserveTokens` | 是 | 重读 |
| `branchSummary.skipPrompt` | `/tree` 切换分支时不询问是否生成摘要，直接不生成 | `false` | 是 | 重读 |
| `steeringMode`、`followUpMode` | 模型工作时你排队发出的消息，每次送一条（`"one-at-a-time"`）还是一起送（`"all"`） | `"one-at-a-time"` | 是 | 重读 |
| `maxTurnsPerPrompt` | 一次提问最多让模型跑几轮，正整数 | 不限 | 是 | 重读 |
| `sessionDir` | 会话文件存放的目录，相对路径相对工作目录。命令行的 `--session-dir` 优先。`session_search` 工具也搜索这个目录 | `~/.tau/sessions/<项目>` | 是 | 开会话 |
| `session.autoTitle` | 第一轮结束后让模型给会话起标题。环境变量 `TAU_AUTO_TITLE` 设为 `0` 或 `1` 时优先 | `true` | 是 | 重读 |
| `session.dirtyRepoGuard` | 仓库有未提交的改动时，切换会话前先询问 | `false` | 是 | 界面启动（在 `/settings` 里改的立即生效） |
| `askUser.wait` | `ask_user` 工具提问后等你回答再继续。为 `false` 时模型先继续做，你的回答稍后送达 | `false` | 是 | 重读 |
| `treeFilterMode` | `/tree` 打开时的过滤方式：`default`、`no-tools`、`user-only`、`labeled-only`、`all` | `default` | 是 | 重读 |

### 扩展、技能与提示词模板

| 键 | 作用 | 默认值 | 项目可设 | 生效 |
|---|---|---|---|---|
| `extensions` | 额外加载的扩展文件或目录，排在 `~/.tau/extensions` 之后。全局设置里的相对路径相对 `~/.tau`，项目设置里的相对项目的 `.tau`。找不到的路径提示一句后跳过 | 无 | 是 | 重读 |
| `skills`、`prompts` | 额外的技能、提示词模板路径（目录或单个 `.md` 文件），相对路径的规则同 `extensions`。例如 `"skills": ["~/.claude/skills"]`。详见[技能与指令文件](skills.md) | 无 | 是 | 重读 |
| `enableSkillCommands` | 为 `false` 时 `/skill:名字` 不出现在斜杠菜单和 `/help` 里，手动输入仍然可用 | `true` | 是 | 重读 |

### 终端界面

| 键 | 作用 | 默认值 | 项目可设 | 生效 |
|---|---|---|---|---|
| `tui.mode` | TUI 用全屏（`fullscreen`）还是在终端主屏幕里（`inline`）。`--inline`、`--fullscreen` 和环境变量 `TAU_TUI_MODE` 优先 | `fullscreen` | 否 | 界面启动 |
| `tui.notify` | 窗口在后台时发桌面通知。`off` 同时关掉 `push_notification` 工具的通知 | `auto` | 否 | 界面启动 |
| `tui.title` | 在终端标题里显示运行状态和进度 | `true` | 否 | 界面启动 |
| `tui.showReasoning` | 完整显示模型的推理内容，不折叠成一行 | `false` | 否 | 界面启动 |
| `tui.doubleEscapeAction` | 输入框为空时连按两次 Esc 做什么：`tree`、`fork`、`none` | `tree` | 否 | 界面启动 |
| `externalEditor` | Ctrl+G、`/memory edit`、`/keybindings` 打开的编辑器命令 | `$VISUAL`，其次 `$EDITOR`；都没有时 Windows 上是 `notepad`，其他系统是 `nano` | 是 | 重读 |
| `statusLine` | 自定义状态栏，见[状态栏](statusline.md) | 无 | 是 | 文件改动后下一次刷新 |

### worktree、常驻服务与审计

| 键 | 作用 | 默认值 | 项目可设 | 生效 |
|---|---|---|---|---|
| `worktree.baseRef`、`worktree.symlinkDirectories` | `tau --worktree`、`enter_worktree` 工具和隔离的子代理从哪个提交开分支（`fresh` 或 `head`）、把哪些目录用符号链接带进 worktree，见 [worktree](worktrees.md) | `fresh`、无 | 否 | 进程启动 |
| `daemon.autoStart` | 打开 TUI 或以 `--mode acp` 启动时，没有常驻服务就先在后台启动一个。为 `false` 时不自动启动，但已经在运行的服务仍然会被连接；想让这一次不用常驻服务，加 `--no-daemon` | `true` | 否 | 界面启动 |
| `daemon.remote.listen` | 常驻服务给手机等其他设备用的地址，形如 `ws://HOST:PORT`。`tau serve remote on [--listen …]` 写这个键，`tau serve remote off` 删除它。执行这两条命令时如果常驻服务正在运行，tau 会重启它让新值生效；服务没有运行时只改设置，不会把服务启动起来 | 不开启（`remote on` 不带 `--listen` 时写 `ws://0.0.0.0:7700`） | 否 | 常驻服务启动 |
| `daemon.shutdownGraceSeconds` | 停止常驻服务时，正在运行的轮次最多再跑多少秒，0 到 300 的整数 | 60 | 否 | 每次执行 `tau serve stop`、`restart` 时 |
| `audit.details` | 审计日志里记工具参数的摘要（`summary`）还是不记（`none`），见[审计](audit.md) | `summary` | 否 | 开会话 |

常驻服务本身的用法见[常驻服务](daemon.md)。

## tau 自己会写的键

下面这些操作会修改设置文件，文件里的其他键保留不动：

- `/model` 列表里按 Ctrl+S：写全局设置的 `defaultProvider`、`defaultModel`。
- `/settings`：写全局设置的 `tui.mode`、`tui.showReasoning`、`tui.doubleEscapeAction`、`session.dirtyRepoGuard`。
- `/statusline off`：删除全局设置的 `statusLine`。
- `tau serve remote on`、`off`：写或删除全局设置的 `daemon.remote`。
- `/permissions`：按你选的位置写全局设置、项目设置或 `settings.local.json` 的 `permissions`。
- `/add-dir` 选择记住目录、审批时选“总是允许”：写 `<项目>/.tau/settings.local.json` 的 `permissions`。

## 排错

**写了设置但没有生效。** 按下面的顺序检查：

1. 文件是不是合法 JSON。设置文件按严格 JSON 解析，不支持注释和结尾多余的逗号。解析失败时整份文件按空处理，打开会话和 `/reload` 时提示一行 `settings: <文件>: not valid JSON (…); none of its settings are in force`；在 TUI 里执行 `/permissions`，Problems 里也会列出。用 `node -e "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'))" ~/.tau/settings.json` 可以确认。
2. 值的类型和取值对不对。类型不对或取值不在允许范围内的键被单独忽略，同样各提示一行，例如 `settings: <文件>: retry.baseDelayMs must be a whole number of at least 1 (ignored)`。拼错的键名不会提示。
3. 这个键是不是只认全局设置（见上文列表）。写在项目设置里时提示 `<键> is read from ~/.tau/settings.json only (ignored here)`。
4. 项目设置所在的项目是否受信任。没有人可以问的运行方式（标准输入不是终端的 `-p`、`--mode json`）不会询问信任，之前没有同意过的项目按不受信任处理。不受信任时项目设置里只有 `permissions.deny` 和 `permissions.ask` 生效。
5. 这个键什么时候读（见上文“改了之后什么时候生效”）。“进程启动”的键在会话运行于常驻服务时要执行 `tau serve restart`；“开会话”的键要新开一个会话；“界面启动”的键要退出后重新运行 `tau`。

**改设置时提示 `not valid JSON`。** 文件不是合法 JSON 时，上一节的各项操作都不写入，文件保持原样：前四项报 `<文件> is not valid JSON (…); fix it first. Nothing was written.`（`/model`、`/settings` 显示成一条错误，`/statusline off`、`tau serve remote` 写在输出里），`/permissions` 和 `/add-dir` 提示 `<文件> is not valid JSON (…); fix it first`。先修好文件再操作。`<项目>/.tau/settings.local.json` 不合法时，审批面板不再出现 `Always allow in this project: …` 这一项，因为它要往这个文件里存规则。编辑文件时的 `Allow all edits this session` 不写任何文件，所以仍然会出现。手工编辑后先确认文件能解析。

## 相关

- [权限](permissions.md)：`permissions` 键的写法
- [钩子](hooks.md)：`hooks` 键的写法
- [状态栏](statusline.md)：`statusLine` 键的写法
- [安装与首次运行](install.md)：模型端点和 `models.json`
- [排错](troubleshooting.md)
