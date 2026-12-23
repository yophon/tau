# 权限

模型每次调用工具之前，tau 先判断这次调用是直接执行、先问你、还是拒绝。判断依据有两样：当前的权限档位，和你写在设置文件里的权限规则。这一页讲怎么选档位、怎么写规则、审批时各个选项的含义。

最常见的配置是在 `~/.tau/settings.json` 里放行常用命令、拦住不想让模型碰的文件：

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

规则的格式与 Claude Code 的 `permissions` 相同，现有的规则可以直接复制过来。

规则用来减少审批次数、防止误操作，不是安全边界。`sh -c '…'`、`/usr/bin/curl`、`git -C . push` 这类写法可以绕过 `bash` 的拒绝规则。不要靠它防范恶意的模型输出，需要隔离时请在容器或虚拟机里运行。

## 权限档位

档位决定“没有规则命中时怎么办”。tau 先给每次调用定一个风险等级：

| 风险 | 哪些调用 |
|---|---|
| 低 | `read`、`grep`、`find`、`ls`；其他声明了不改动任何东西、或只改动会话自身状态的工具 |
| 中 | `write`、`edit`、`apply_patch`，以及其他声明了会改文件的工具；`bash`、`powershell`；什么都没有声明的工具 |
| 高 | 写入保护路径（见下文）；命中危险命令模式的命令（见下文） |

等级来自工具自己的声明，不看工具叫什么名字：扩展提供的工具和内置工具按同样的办法处理，一个什么都没声明、却取名叫 `read` 的扩展工具照样要问。MCP 服务器提供的工具按[连接器配置](connectors.md)里的 `toolRisk` 处理。

然后按档位决定：

| 档位 | 低风险 | 中风险 | 高风险 | 说明 |
|---|---|---|---|---|
| `read-only` | 执行 | 拒绝 | 拒绝 | 只读。以这个档位启动时，写文件和运行命令的工具根本不提供给模型，见下文“以 `read-only` 启动” |
| `supervised` | 执行 | 问 | 问 | 默认档位 |
| `accept-edits` | 执行 | 问 | 问 | 在 `supervised` 的基础上，工作目录内的文件编辑（`write`、`edit`、`apply_patch`，以及声明了会改哪些文件的扩展工具）直接执行；目录之外的编辑仍然问 |
| `ci` | 执行 | 拒绝 | 拒绝 | 放行的范围和 `accept-edits` 相同，其余需要问的一律拒绝，从不弹出审批。用于无人值守的运行 |
| `autonomous` | 执行 | 执行 | 问 | 只有高风险调用才问 |
| `bypass` | 执行 | 执行 | 执行 | 不按风险审批。`deny` 和 `ask` 规则仍然生效 |

选择档位的方式，优先级从高到低：

1. 运行中切换：`/mode [档位]`，或按 Shift+Tab 在 `supervised` → `accept-edits` → `autonomous` → `read-only` 之间循环。`ci` 和 `bypass` 不在循环里，只能用 `/mode` 选；切到 `bypass` 时会要求确认。切换从下一次工具调用起生效。档位属于会话：切换只改当前这个会话，其他会话不受影响，会话由常驻服务运行时也是这样。
2. 命令行 `--permission-mode <档位>`。
3. 环境变量 `TAU_PERMISSION_MODE`。
4. 设置文件的 `permissions.defaultMode`。可以写 tau 的档位名，也可以写 Claude Code 的名字：`default`（`supervised`）、`acceptEdits`、`plan`（`read-only`）、`dontAsk`（`ci`）、`bypassPermissions`（`bypass`）。项目里的两份文件不能把它设成 `autonomous` 或 `bypass`。几份文件都写了时，`settings.local.json` 优先，其次是项目设置，最后是全局设置。
5. 都没有时是 `supervised`。

没有人可以问的运行方式（标准输入不是终端的 `-p`，比如在脚本或 CI 里；`--mode json`）里，需要问的调用按拒绝处理。这类场景要么用规则放行需要的调用，要么选 `ci` 或更宽松的档位，要么配一个 `PermissionRequest` 钩子代替人回答（见[钩子](hooks.md)）。在终端里直接运行的 `-p` 不属于这一类：标准输入是终端时，它照常在终端里询问。

### 以 `read-only` 启动

档位影响两件不同的事，排查时要分开看：

- **模型有哪些工具。** 以 `read-only` 启动的会话里，`write`、`edit`、`apply_patch`、`bash`、`powershell`、`monitor`、`task_stop`、`enter_worktree`、`exit_worktree` 根本不存在。模型看不到它们，`/tools` 里也没有。
- **一次调用是否放行。** 工具存在时，每次调用再按档位和规则判断，被拒绝的调用会给模型一条以 `Denied by policy:` 开头的结果。

`/mode` 和 Shift+Tab 只改第二件事。所以以 `read-only` 启动之后再切到 `supervised`，模型仍然没有写文件和运行命令的工具，这时去改权限规则没有用。需要这些工具时，退出后用别的档位重新启动。反过来，以别的档位启动再切到 `read-only`，工具都还在，只是中、高风险的调用会被拒绝。

工具还可能因为另外两个原因不在列表里：被 `--tools`、`defaultTools` 关掉了（见[设置](settings.md)），或者有一条不带限定的 `deny` 规则（如 `"deny": ["Bash"]`）把整个工具拿掉了。

## 规则写在哪

| 位置 | 用途 | `deny`、`ask` | `allow`、`additionalDirectories`、`defaultMode` |
|---|---|---|---|
| `~/.tau/settings.json` | 你自己的规则，对所有项目有效 | 生效 | 生效 |
| `<项目>/.tau/settings.json` | 随仓库提交，团队共用 | 总是生效，项目不受信任时也一样 | 项目受信任后生效 |
| `<项目>/.tau/settings.local.json` | 只在你这台机器上。审批时选“总是允许”的规则存在这里 | 总是生效 | 生效。这个文件被 git 跟踪，或者 `.tau` 是符号链接时，按项目文件对待 |
| `--allowed-tools`、`--disallowed-tools`、`--add-dir` | 只对这一次运行有效 | 生效 | 生效 |

各处的规则合并后一起判断，任何一处的 `deny` 都不会被别处的 `allow` 盖过。修改文件后，下一次工具调用就按新规则判断，不需要重启。

`permissions` 下的键：

| 键 | 内容 |
|---|---|
| `allow` | 命中后直接执行的规则列表 |
| `ask` | 命中后必须经过审批的规则列表。`allow` 规则和 `PreToolUse` 钩子的批准都不能让它跳过审批 |
| `deny` | 命中后拒绝的规则列表 |
| `additionalDirectories` | 也算作工作目录的其他目录。`accept-edits` 档位下，在这些目录里编辑文件同样不问 |
| `defaultMode` | 启动时的档位 |

## 规则怎么写

一条规则是 `工具` 或 `工具(限定)`。工具名不区分大小写，可以用 tau 的名字（`bash`、`powershell`、`read`、`edit`、`write`、`grep`、`find`、`ls`、`web_fetch`、`web_search`、`subagent`、`mcp__<服务器>__<工具>`），也可以用 Claude Code 的名字（`Bash`、`PowerShell`、`Read`、`Edit`、`Write`、`Grep`、`Glob`、`LS`、`WebFetch`、`WebSearch`、`Agent`、`Task`、`TodoWrite`）。

| 写法 | 含义 |
|---|---|
| `Bash`、`Bash(*)` | 整个工具。写在 `deny` 里时，这个工具不再出现在模型的工具列表里 |
| `Bash(npm run test *)` | 按命令匹配。`*` 匹配任意文字（包括空格），可以出现在任意位置；只有末尾一个 ` *` 时，也匹配不带参数的命令。`Bash(ls:*)` 等于 `Bash(ls *)` |
| `Edit(路径)`、`Read(路径)` | 按路径匹配，写法见下一小节 |
| `WebFetch(domain:example.com)` | 只匹配这个主机。`domain:*.example.com` 匹配所有子域名，不含 `example.com` 本身 |
| `WebSearch` | 只有整个工具这一种写法 |
| `mcp__github`、`mcp__github__*`、`mcp__github__get_*` | 整个 MCP 服务器（前两种等价）、名字匹配的工具。`allow` 里的 `*` 只能出现在 `mcp__<服务器>__` 之后 |
| `*`、`mcp__*` | 所有工具、所有 MCP 工具。只能用在 `deny`、`ask` 里 |
| `工具(参数:值)` | 按顶层参数匹配，如 `Bash(run_in_background:true)`。只能用在 `deny`、`ask` 里，并且不能指定工具的主参数（`command`、`path`、`file_path`、`url`） |

`Bash` 规则同时管 `monitor` 工具运行的命令。

### 路径

`Edit(…)` 管 `edit`、`write` 和 `apply_patch`。`Read(…)` 管 `read`、`grep`、`find`、`ls` 和 `lsp`；写在 `deny` 里的 `Read(…)` 同时拦住对这些路径的写入。

`apply_patch` 一次可以改多个文件，规则按补丁里的每个文件判断：

- `deny`、`ask`：有一个文件命中，整个补丁就被拒绝或需要审批。
- `allow`：补丁里每个文件都要被某条 `allow` 规则覆盖，整个补丁才被放行。比如 `"allow": ["Edit(src/**)"]` 时，同时改 `src/a.ts` 和 `package.json` 的补丁不会被这条规则放行，按档位处理。这和 `Bash` 规则要求每个子命令都被允许是同一个思路。保护路径（见下文）照旧：补丁里有一个文件是保护路径，整次调用就按高风险处理。

路径用 gitignore 的写法：

| 写法 | 指哪里 |
|---|---|
| `//绝对路径` | 从文件系统的根开始。Windows 上写 `//c/Users/…` 或直接写 `C:/Users/…` |
| `~/路径` | 家目录下 |
| `/路径` | 相对规则所在的设置文件：项目的两份文件相对项目根目录，全局设置相对 `~/.tau/` |
| `路径`、`./路径` | 相对当前工作目录 |

- `*` 不跨目录，`**` 跨目录。
- 不含 `/` 的名字（如 `.env`）在任何深度都匹配。
- 含 `/` 且不以 `./` 开头的相对路径（如 `src/**`）：写在 `allow` 里只指工作目录下的 `src`，写在 `deny`、`ask` 里匹配任何深度的 `src`。`./src/**` 总是只指工作目录下的。
- 匹配到目录的规则同时覆盖目录里的所有文件。
- `deny`、`ask` 里可以用 `!` 排除同一个文件里其他规则命中的路径：`"Read(*.pem)", "Read(!test.pem)"`。
- Windows 上不区分大小写；`D:\x`、`/d/x`、`/mnt/d/x`、`/cygdrive/d/x` 视为同一个路径。
- `Write(路径)`、`Glob(路径)` 不生效，会列在诊断里。请改写成 `Edit(…)`、`Read(…)`。

判断一个文件匹配哪条规则时，tau 先把工具参数里的路径换成绝对路径（相对路径按当前工作目录解析），再和规则比较。模型写 `src/a.ts` 还是 `/work/proj/src/a.ts`，结果相同。下面是工作目录为 `/work/proj` 时的几个例子：

| 规则 | `/work/proj/src/a.ts` | `/work/proj/packages/x/src/a.ts` | `/work/other/src/a.ts` |
|---|---|---|---|
| `allow` 里的 `Edit(src/**)` | 匹配 | 不匹配 | 不匹配 |
| `deny` 里的 `Edit(src/**)` | 匹配 | 匹配（任何深度的 `src`） | 不匹配（不在工作目录下） |
| `Edit(./src/**)` | 匹配 | 不匹配 | 不匹配 |
| 项目设置里的 `Edit(/src/**)` | 匹配 | 不匹配 | 不匹配 |
| 全局设置里的 `Edit(/src/**)` | 不匹配 | 不匹配 | 不匹配（它指 `~/.tau/src`） |

`deny` 里的 `Edit(.env)` 同时匹配 `/work/proj/.env` 和 `/work/proj/config/.env`。拿不准时把规则加上，让模型做一次对应的操作，再用 `tau audit --decision rule_deny`（或 `rule_allow`）看实际命中的是哪条规则，见[审计](audit.md)。

### bash 命令

- 复合命令（用 `&&`、`||`、`;`、`|`、`&`、换行连接）拆成几段分别判断。`allow` 要求每一段都被放行；`deny`、`ask` 只要有一段命中就生效。`$(…)`、反引号和 `( … )` 里的命令也各算一段。
- 解析不了的命令（比如引号不配对）不会被 `allow` 放行。
- here-document（`<<EOF … EOF`）的正文当作数据，不当作命令；没加引号的正文里的 `$(…)` 仍然检查。
- 匹配之前先去掉开头的 `变量=值`，以及 `timeout`、`time`、`nice`、`nohup`、`stdbuf`、`command`、`builtin`、`noglob`、不带选项的 `xargs` 这些包装命令。
- `Edit`、`Read` 的 `deny`、`ask` 规则也作用于 bash：`>`、`>>` 和 `tee` 的目标按 `Edit` 检查（`/dev/null` 这类除外），`<` 和 `cat`、`head`、`tail`、`less`、`more`、`sed` 读的文件按 `Read` 检查。即使这条命令被 `allow` 放行，这项检查仍然进行。

### PowerShell 命令

Windows 上装有 PowerShell 时，tau 另有一个 `powershell` 工具。

- 写法与 `Bash` 相同：`PowerShell`、`PowerShell(*)` 是整个工具；`PowerShell(Get-ChildItem *)` 里的 `*` 可以在任意位置。不区分大小写。
- 匹配前把常见别名换成 cmdlet 名。`PowerShell(Get-ChildItem *)` 同时管 `gci`、`ls`、`dir`；`PowerShell(Remove-Item *)` 同时管 `rm`、`del`、`ri`、`rd`、`rmdir`、`erase`。
- 复合命令按 `|`、`;`、`&&`、`||` 和换行拆开，判断方式同 bash。
- tau 只对 PowerShell 命令做分词，不解析语法。含有 `$(…)`、脚本块 `{ … }`、调用运算符 `&` 的命令不会被 `allow` 放行，照常询问；`deny` 仍然检查。
- `>`、`>>` 的目标按 `Edit` 检查。
- `Bash` 规则不管 PowerShell。因此，只要存在 `Bash` 的 `deny` 规则而没有任何一条 `PowerShell` 规则，这次会话就不提供 `powershell` 工具，以免模型在 PowerShell 里做 `Bash` 规则禁止的事。想保留它，就给 PowerShell 也写一条规则，例如 `"deny": ["Bash(git push *)", "PowerShell(git push *)"]`。

## 一次调用怎么判

1. 钩子或扩展拦下的调用直接拒绝。
2. 看规则：先 `deny`，再 `ask`，最后 `allow`。第一个命中的规则决定结果。
3. 没有规则命中时，按档位和风险（上文的表）。
4. 第 2、3 步的结果是“问”时，进入审批，见下文“‘问’之后发生什么”。

规则命中后在各档位下的结果：

| | `read-only` | `supervised` | `ci` | `accept-edits` | `autonomous` | `bypass` |
|---|---|---|---|---|---|---|
| 命中 `deny` | 拒绝 | 拒绝 | 拒绝 | 拒绝 | 拒绝 | 拒绝 |
| 命中 `ask` | 问 | 问 | 拒绝 | 问 | 问 | 问 |
| 命中 `allow` | 不起作用，仍按只读处理 | 执行 | 执行 | 执行 | 执行 | 执行 |

几点需要知道：

- `allow` 也会放行 tau 归为危险的命令。写了 `Bash(git push *)` 之后，`git push --force` 也不再询问。只想放行普通的 push，就另加 `"ask": ["Bash(git push --force *)"]`。
- `allow` 规则不能放行对保护路径的写入。这类调用不看 `allow` 规则，按高风险走档位：`supervised`、`accept-edits`、`autonomous` 下问，`read-only` 和 `ci` 下拒绝，`bypass` 下直接执行。
- `PreToolUse` 钩子返回 `permissionDecision: "allow"` 可以免去按风险的询问，包括危险命令和保护路径的询问；在 `ci` 档位下，本来要问因而被拒绝的调用，钩子批准后也直接执行。它越不过 `deny` 规则、`ask` 规则和 `read-only` 档位的拒绝。见[钩子](hooks.md)。
- 子代理的档位不会比启动它的会话更宽松。

### “问”之后发生什么

本页各张表里的“问”不等于一定会有审批面板弹到你面前。结果是“问”的调用按下面的顺序处理，前一步有了结论就不再往下：

1. 当前档位是 `ci`：拒绝。
2. 配置了匹配这个工具的 `PermissionRequest` 钩子：钩子可以直接批准或拒绝，你不会看到面板。钩子没有表态时继续往下。
3. 有人可以问（TUI、行式界面、标准输入是终端的 `-p`、接着客户端的 `--mode rpc` 和 `--mode acp`）：询问你，等你选择。
4. 没有人可以问：拒绝，结果里写 `no approval handler is available`。

所以 `ask` 规则保证的是“这次调用不会被 `allow` 规则或 `PreToolUse` 钩子直接放行”，不保证一定由你本人点头。不希望任何脚本代你回答时，不要配置 `PermissionRequest` 钩子；项目设置里的钩子只在项目受信任之后才加载。

## 保护路径与危险命令

**保护路径。** 用 `write`、`edit`、`apply_patch` 或声明了会改哪些文件的扩展工具写下面这些路径，属于高风险，`allow` 规则对它不起作用（各档位下的结果见上文“一次调用怎么判”）：

- 路径里任何一级是 `.git`、`.ssh`，或以 `.env` 开头的名字（`.env`、`.env.local`、`config/.env.prod`）
- `.tau/settings.json`、`.tau/settings.local.json`（权限规则在这里，模型不能悄悄放宽自己的权限）
- `.tau/trust.json`、`.tau/permissions.json`

**危险命令。** `bash`、`powershell` 的命令匹配下面任一模式时属于高风险：

- 带 `-r`、`-f` 一类选项的 `rm`；`sudo`；对 `/` 递归的 `chmod`、`chown`
- 把 `curl`、`wget` 下载的内容用管道交给 shell
- `git push --force`、`git push -f`
- 写入裸设备（`> /dev/sda`、`dd of=/dev/…`）；`mkfs`；fork 炸弹
- Windows：`rd /s`、`rmdir /s`；`del` 带 `/s`、`/q`、`/f`；`format <盘符>:`；`diskpart`；`reg delete`；带 `-Recurse`、`-Force` 的 `Remove-Item`

这两张清单靠文字匹配，目的是减少误操作，不能穷尽所有危险写法。

## 审批时的选项

需要询问时，TUI 弹出审批面板，选项依次是：

| 选项 | 效果 |
|---|---|
| `Allow once` | 只放行这一次 |
| `Always allow in this project: …` 或 `Allow all edits this session` | 放行这一次，并让以后同类的调用不再问。两种文字的影响范围不同，见下文。不是每次都有这一项 |
| `Deny` | 拒绝，模型收到拒绝的结果后自行决定下一步 |
| `Deny and tell the agent what to do instead` | 拒绝，并让你输入一段话告诉模型改做什么 |

行式界面（`--repl`）里对应的提问是 `Allow? [y]es once / [a] … / [N]o`，直接回车表示拒绝。

第二项有两种，选之前先看清是哪一种：

| 文字 | 出现在 | 做了什么 | 影响到哪里 |
|---|---|---|---|
| `Always allow in this project: <规则>` | 命令、网络请求和其他工具的审批 | 把冒号后面的规则存进项目的 `.tau/settings.local.json` 的 `allow` | 只放行匹配这条规则的调用。长期有效，这个项目以后的会话都不再问，直到你用 `/permissions` 或手工删掉规则 |
| `Allow all edits this session` | `edit`、`write`、`apply_patch` 和其他声明了会改文件的工具的审批 | 把当前会话切到 `accept-edits` 档位，不保存任何东西 | 这个会话里之后所有在工作目录内的文件编辑都不再问，不限于刚才那个文件。会话结束就失效；想提前收回，用 `/mode supervised` |

`Always allow in this project` 保存的规则按工具这样取：

- `bash`：`Always allow in this project: Bash(npm test *)`。规则取命令开头的两个词（`npm`、`pnpm`、`yarn`、`bun` 的 `run <脚本>` 取三个词）加 ` *`；第二个词是路径、选项或带引号的字符串时，保存整条命令。复合命令里每个需要审批的段各存一条规则。
- `powershell`：取法相同，存成 `PowerShell(…)`，别名已经换成 cmdlet 名（`gci src` 存成 `PowerShell(Get-ChildItem src *)`）。
- `web_fetch`：`WebFetch(domain:<主机>)`。`web_search`：`WebSearch`。其他工具（包括 MCP 工具）：工具名。
- 以上规则都写进项目的 `.tau/settings.local.json`，只对这个项目、只在你的机器上有效。第一次创建这个文件时，如果 git 还没有忽略它，tau 在仓库的 `info/exclude`（通常是 `.git/info/exclude`）里加一行 `**/.tau/settings.local.json`，所以它不会被提交。

下列情况没有第二项，只能放行这一次或拒绝：

- 写入保护路径的审批。
- 由 `ask` 规则引起的审批（保存的 `allow` 越不过 `ask`）。
- `Allow all edits this session`：当前档位不是 `supervised`，或者这次编辑是子代理发起的（子代理的档位在它启动时就定了，切换会话的档位影响不到它）。
- `Always allow in this project`：`.tau/settings.local.json` 不是合法 JSON（tau 不会覆盖一份读不懂的文件），或者 tau 取不出规则（比如引号不配对的命令、没有主机名的网址）。`.tau/settings.local.json` 坏了不影响 `Allow all edits this session`，它不写文件。

## 命令与参数

| 命令或参数 | 作用 |
|---|---|
| `/permissions` | 按 Allow、Ask、Deny、Working directories 列出规则和每条规则来自哪里；可以添加规则（选择存到本机的项目文件、共享的项目文件或全局设置）和删除规则；不生效的规则列在 Problems 里。没有界面时输出文字列表 |
| `/mode [档位]` | 查看或切换档位 |
| `/add-dir <目录>` | 把一个已存在的目录加为工作目录，可以只对当前会话，或记进 `.tau/settings.local.json` |
| `--add-dir <目录>` | 同上，只对这一次运行有效，可重复 |
| `--allowed-tools <规则>` | 这一次运行的 `allow` 规则。多条用逗号分隔或重复这个参数。也接受 `--allowedTools` |
| `--disallowed-tools <规则>` | 这一次运行的 `deny` 规则。只写工具名（如 `Bash`）就是拿掉整个工具。也接受 `--disallowedTools` |
| `--permission-mode <档位>` | 这一次运行的档位 |

```bash
tau -p "run the tests and summarize the failures" --allowed-tools "Bash(npm test *)"
```

## 排错

**规则写了但不生效。** 运行 `/permissions` 看 Problems 一栏，常见的说明：

| 说明 | 原因和处理 |
|---|---|
| `<文件>: not valid JSON (…); none of its rules are in force` | 设置文件不是合法 JSON，整份文件的规则都不生效。修好文件 |
| `<文件>: allow rules and additionalDirectories wait until the project is trusted (/trust)` | 项目文件里的 `allow` 要等项目受信任。运行 `/trust` |
| `"Write(…)": path rules for Write are never consulted (Claude Code); use Edit(…)` | 改用 `Edit(…)`；`Glob(…)` 同理改用 `Read(…)` |
| `"…": allow rules accept a glob only after mcp__<server>__` | `allow` 里不能写 `*`、`mcp__*` 这样的通配 |
| `"…": parameter rules work in deny and ask only`、`"…": "!" works in deny and ask only` | 把这条规则移到 `deny` 或 `ask` |
| `<文件>: a project file cannot set defaultMode "…"` | 项目文件不能选 `autonomous`、`bypass`，请写进全局设置或用命令行参数 |

**工具调用被拒绝。** 模型收到的工具结果以 `Denied by policy:` 开头，后面是原因：

| 结果里的文字 | 含义 |
|---|---|
| `Bash(…) (deny rule in <文件>)` | 命中了 `deny` 规则，括号里是规则所在的文件 |
| `medium-risk tool call in read-only mode` | 档位直接拒绝 |
| `approval required (…), and ci mode never asks` | `ci` 档位下需要询问的调用 |
| `approval required (…), but no approval handler is available.` | 这次运行没有人可以问。用规则放行，或换档位 |
| `approval declined (…)` | 你在审批时选了拒绝 |
| `approval cancelled (…)` | 等待审批时这一轮被中断 |

用 `tau audit --decision rule_deny` 这类命令可以事后查每次调用是谁决定的，见[审计](audit.md)。

**没有 `powershell` 工具。** 存在 `Bash` 的 `deny` 规则而没有 `PowerShell` 规则时会这样，见上文“PowerShell 命令”。

**启动时提示 `Moved your "always allow" approvals to ~/.tau/settings.json permissions.allow: …`。** tau 发现了旧格式的 `~/.tau/permissions.json`，把其中放行的条目转成了规则，原文件改名为 `permissions.json.migrated`。旧文件里放行过 `bash` 的会变成整条 `Bash` 规则，它放行所有命令，包括危险命令；需要时自行加 `deny` 或 `ask` 规则。

## 相关

- [设置](settings.md)：两份设置文件和项目信任
- [钩子](hooks.md)：用脚本批准、拦截或改写工具调用
- [审计](audit.md)：查每次调用由谁决定
- [在自己的程序里做审批](../embed/approvals.md)：嵌入内核时的策略、`ask` 处理器和档位
- [排错](troubleshooting.md)
