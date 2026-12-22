# 审计日志

tau 把每一次运行和每一个工具调用记进本机的审计日志：从哪个入口触发、调用了什么工具、这次调用由谁放行或拒绝、用了多少 token 和费用。想知道“昨天它到底执行了哪些命令”“哪些调用是规则自动放行的”“模型调用了哪些连接外部服务的工具”时，用 `tau audit` 查询。

```bash
tau audit                                     # runs of the last day, grouped by run
tau audit --since 7d --decision rule_allow    # calls a permission rule allowed in the last week
tau audit --external                          # calls to MCP and web tools
tau audit --tool bash --status error          # bash calls in runs that ended in an error
tau audit --json                              # raw records, one JSON object per line
```

`tau audit` 只读本地文件，不需要模型和密钥。这里的“一次运行”指你发出一条提示之后，模型连续工作直到停下来的这一段。

## 输出

默认输出按运行分组，最新的在前。每次运行一行，下面缩进列出它的工具调用，最后一行是会话文件的位置：

```text
2026-12-15 10:32  repl  user  deepseek-flash  2 tool(s)  12.3k tok  $0.0042  ok 45s
    ✓ read (low)  mode  src/parser.ts
    ✓ bash (medium)  user_once  npm test
    session /home/me/.tau/sessions/work-proj/019a….jsonl #a1b2c3
```

- 第一行依次是：开始时间、入口、触发者、模型、工具调用数、token 总数、费用、结果和耗时。还没结束的运行显示 `running`。
- 入口一栏是 `repl` 而不是 `tui`，原因见下文“入口记的是哪个进程”。
- 工具行依次是：成功（`✓`）或失败（`✗`）、工具名、风险、决定来源、是否属于对外工具（`external`）、参数摘要。被拒绝、没有执行的调用也有一行，标记是 `✗`。
- 最后的 `session` 行只在会话有存档文件时出现，`#` 后面是这次运行结束时所在的条目 id。用 `--no-session` 运行的会话没有这一行。
- 没有符合条件的记录时输出 `Nothing recorded for that range.`。

## 选项

| 选项 | 含义 |
|---|---|
| `--since <时间>` | 起始时间：`7d`、`24h` 这样的相对时间（只有天 `d` 和小时 `h`），或一个日期。默认 `1d` |
| `--until <时间>` | 结束时间，写法同上 |
| `--host <入口>` | 只看某个入口：`tui`、`repl`、`print`、`json`、`rpc`、`acp`。用之前先看下文“入口记的是哪个进程” |
| `--trigger <类型>` | 只看某类触发者：`user`、`rpc`、`acp` |
| `--tool <工具名>` | 只看调用了这个工具的运行，并且只列出这个工具的调用。工具名要写全，如 `bash`、`mcp__github__create_issue` |
| `--decision <来源>` | 只看某种决定来源的调用，取值见下文 |
| `--status <结果>` | 只看结果为 `ok`、`error` 或 `aborted` 的运行。还没结束的运行不在其中 |
| `--external` | 只看调用过对外工具的运行，并且只列出这些调用 |
| `--limit <n>` | 最多显示多少次运行，默认 50 |
| `--json` | 输出原始记录，每行一个 JSON 对象 |
| `--kind <run\|tool>` | 和 `--json` 一起用，只输出运行记录或工具调用记录 |

- 选项和值之间用空格隔开。`--since=7d` 这种写法不被识别，tau 也不报错，只是按默认值处理。
- 日期只写到天（`2026-10-18`）时按 UTC 的零点算，例如在 UTC+8 的时区是当天上午 8 点。要从本地时间的零点算起，写成 `2026-10-18T00:00`。
- `--tool`、`--decision`、`--external` 可以组合，组合时一个调用要同时满足才会列出。
- 写错的取值不报错，结果是查不到记录。

`tau audit --help` 里还列着 `--schedule`、`--channel` 两个选项，`--kind message`，以及 `gateway`、`chat`、`schedule` 等取值。它们只匹配旧版本 tau 写下的记录，当前版本不会产生这类记录。

## 记了什么

日志在 `~/.tau/audit/` 下，每天一个文件 `YYYY-MM-DD.jsonl`（按本地日期）。文件以 0600 权限创建（只有你自己可读写；Windows 上不适用）。保留 30 天，更早的文件在 tau 下一次写日志时删除。

| 记录 | 内容 |
|---|---|
| 运行开始、运行结束（`kind: "run"`，`phase` 为 `start` 或 `end`） | 入口 `host`；触发者 `trigger`；工作目录 `workspace`；会话文件和结束时所在的条目 id `session`（会话没有存档文件时没有这个字段）。结束记录另有：模型 `model`；输入、输出、缓存读写的 token 数 `usage`；费用 `cost`；结果 `status`（`ok`、`error`、`aborted`）；耗时 `durationMs`；工具调用数 `toolCalls` |
| 工具调用（`kind: "tool"`） | 工具名 `name`；风险 `risk`；参数摘要 `summary`；决定来源和命中的规则 `decision`；是否属于对外工具 `external`；耗时 `durationMs`；是否成功 `ok`。`risk` 只在内置的文件和命令工具、经过规则或审批的调用上有；`summary` 在 `audit.details` 为 `none` 时没有 |

每条记录还有 `at`（毫秒时间戳）、`runId`（同一次运行的记录共用一个）、`host` 和 `pid`。用 `--json` 输出时，一次运行的开始记录、工具调用记录、结束记录各占一行，靠 `runId` 对应起来。

### 入口记的是哪个进程

记录里的 `host`（入口）说的是**运行这个会话的 tau 进程**是以什么方式启动的，不是你用什么界面连上去的。两者在使用常驻服务（daemon）时不一样：

| 你怎样使用 tau | 记下的 `host` | 记下的触发者 |
|---|---|---|
| 运行 `tau` 打开终端界面（默认），会话在常驻服务里 | `repl` | `user` |
| `tau --mode acp`（编辑器接入，默认），会话在常驻服务里 | `repl` | `user` |
| `tau --no-daemon` 打开终端界面，会话在这个进程里 | `tui` | `user` |
| `tau --mode acp --no-daemon` | `acp` | `acp` |
| 行式界面 `tau --repl` | `repl` | `user` |
| 一次性提问 `tau -p` | `print` | `user` |
| `tau --mode json`、`tau --mode rpc`，见[程序化驱动](automation.md) | `json`、`rpc` | `user`、`rpc` |

也就是说，终端界面默认把会话交给常驻服务运行，这些运行全部记成 `repl`，和行式界面的记录分不开；`--host tui`、`--host acp`、`--trigger acp` 只能查到没有经过常驻服务的那部分。想看终端界面和编辑器里的全部活动，不要加 `--host`，改用 `--since`、`--tool` 这类条件缩小范围，或者用 `--json` 输出后按 `workspace`（工作目录）筛选。

### 决定来源

工具调用记录的 `decision.source` 说明这次调用为什么执行了或没有执行：

| 来源 | 含义 |
|---|---|
| `mode` | 当前权限档位直接放行，没有询问 |
| `rule_allow`、`rule_deny` | 权限规则放行或拒绝。`decision.rule` 是命中的规则和它所在的文件 |
| `user_once` | 审批时你选了允许。`Allow once` 和第二项（`Always allow in this project: …`、`Allow all edits this session`）都记成这个值 |
| `user_reject` | 审批时你选了拒绝 |
| `cancelled` | 等待审批时这次调用被取消（整轮被中断、子代理被停止、脚本超时），没有人作出决定 |
| `hook_allow` | 钩子批准（`PreToolUse` 的 `permissionDecision: "allow"`，或 `PermissionRequest` 的 `allow`） |
| `hook` | 钩子或扩展拦下，包括读取凭据文件被拦下的情况 |
| `policy_deny` | 档位或内置保护直接拒绝，例如 `read-only` 档位下的写操作、`ci` 档位下需要询问的调用；还有 tau 自己没有执行的调用，例如工具不存在、参数不合法 |
| `no_approver` | 需要审批，但这次运行没有人可以问（例如标准输入不是终端的 `-p`、`--mode json`） |

规则、档位和审批的含义见[权限](permissions.md)。

### 不记什么

- 审计日志只记元数据。完整的对话和工具输出在会话文件里。会话有存档文件时，运行记录带着它的路径；用 `--no-session` 运行的会话没有存档，它的运行记录里没有 `session` 字段，对话内容事后也查不到。
- 工具参数默认记一行摘要，最长 160 个字符，其中已知的密钥值被替换掉。`bash`、`powershell` 的摘要是命令，`web_fetch` 是网址，`web_search` 是查询词。其他工具按 `path`、`file_path`、`pattern`、`url`、`query`、`command`、`content` 的顺序取第一个有内容的参数；这些参数都没有时，摘要是整个参数对象的 JSON。
- 完全不想记参数时，在 `~/.tau/settings.json` 里写：

```json
{ "audit": { "details": "none" } }
```

这个键只认全局设置。tau 在每次打开会话时读它，所以改完之后新开的会话就按新值记录，不需要重启常驻服务；已经开着的会话继续按原来的值记，`/reload` 也不会改变它。

### 费用

费用按 `~/.tau/models.json` 里模型的 `cost`（每百万 token 的美元单价）或命令行的 `--pricing` 计算。一次运行用了 token 但算出的费用是 0 时，tau 认为单价未知：记录里的 `cost` 是 `null`，输出显示 `cost ?`，这时只能看 token 数。模型没有配置单价是最常见的原因；把单价配成 0 的模型（比如本机模型）也显示 `cost ?`。

### 对外工具

`external` 是按工具的名字标的：MCP 服务器提供的工具（名字以 `mcp__` 开头）、`web_fetch` 和 `web_search` 都带这个标记，其他工具都不带。它回答的是“模型调用了哪些连接外部服务的工具”，读的时候注意三点：

- 标记不看调用的结果。被规则拒绝、审批时被你拒绝的调用同样带 `external`，但它们没有发出任何请求。决定来源是 `rule_deny`、`policy_deny`、`user_reject`、`hook`、`no_approver`、`cancelled` 的调用都没有执行。
- 标记不看请求去了哪里。在本机运行的 MCP 服务器、访问 `localhost` 的 `web_fetch` 也带 `external`。
- 没有标记不代表没有联网。`bash` 里的 `curl`、`git push` 不带 `external`，要查这类命令用 `tau audit --tool bash` 看参数摘要。

## 排错

| 现象 | 原因和处理 |
|---|---|
| 输出 `Nothing recorded for that range.` | 默认只看最近一天，用 `--since 7d` 放宽范围。超过 30 天的记录已经删除。加了 `--host tui` 或 `--host acp` 时，去掉它再试：经过常驻服务的会话记成 `repl` |
| 报错 `since: "…" is not like 7d, 24h or 2026-10-01` | 时间只接受天（`d`）、小时（`h`）的相对写法和日期。`--until` 写错时报的也是这一句，开头同样是 `since:` |
| 标准错误里出现一行 `audit: …` | 写日志失败（目录不可写等）。这不影响运行，每个会话只提示一次，但之后的记录会缺失。会话运行在常驻服务里时，这一行由服务进程输出，不出现在你的终端上 |
| 费用显示 `cost ?` | 模型没有配置单价，或单价是 0 |
| 按日期查，起点和预想的差了几个小时 | 只写到天的日期按 UTC 零点算。要按本地时间，写成 `--since 2026-10-18T00:00` |
| 查不到审批时选了 `Always allow in this project` 的调用 | 那一次调用记为 `user_once`。由此保存下来的规则之后放行的调用记为 `rule_allow`。选了 `Allow all edits this session` 之后的编辑记为 `mode` |

## 相关

- [权限](permissions.md)：档位、规则和审批
- [钩子](hooks.md)：钩子怎样批准和拦下调用
- [设置](settings.md)：`audit.details`
- [程序化驱动](automation.md)：`json`、`rpc`、`acp` 三种入口
- [排错](troubleshooting.md)
