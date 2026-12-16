# 钩子

钩子是你写在 `settings.json` 里的命令（或一个接收 POST 请求的网址）。tau 运行到固定的时机时执行它：工具调用之前和之后、你发出提示时、一轮结束时等。钩子可以用来自动检查模型的改动、拦住不允许的操作、免去某类调用的审批、给模型补充信息。

下面的配置在模型每次成功修改文件之后运行类型检查，有错误就把错误交给模型：

```json
{
	"hooks": {
		"PostToolUse": [
			{
				"matcher": "edit|write|apply_patch",
				"hooks": [
					{ "type": "command", "command": "npx tsc --noEmit --pretty false >&2 || exit 2", "timeout": 120 }
				]
			}
		]
	}
}
```

`matcher` 列出了 tau 修改文件的三个工具，漏掉哪一个，那个工具的修改就不触发检查。`PostToolUse` 只在工具调用成功之后触发；失败的调用触发的是另一个事件 `PostToolUseFailure`。模型用 `bash` 改的文件（比如 `sed -i`）不经过这三个工具，要覆盖它们，把钩子挂在 `Stop` 上（见下文“例子”）。

钩子的事件名、配置格式、标准输入和输出的字段都与 Claude Code 一致，现有的钩子配置和脚本可以直接用。需要改的通常只有工具名：tau 的工具名是 `bash`、`read`、`edit`、`write` 等小写形式，但 `matcher` 不区分大小写，所以 `Bash`、`Edit|Write` 也能匹配。

## 配置写在哪

- `~/.tau/settings.json`（全局设置）里的钩子总是加载。
- `<项目>/.tau/settings.json`（项目设置）里的钩子只在项目受信任之后加载。这份文件变了，tau 会重新询问是否信任。
- 两处写了完全相同的钩子时只运行一次。“完全相同”指事件、`matcher` 和钩子的每个字段（`command`、`args`、`timeout`、`onFailure` 等）都一样；只要有一个字段不同，就当作两个钩子各运行一次。
- 修改配置后，在 TUI 里执行 `/reload` 或新开一个会话生效；已经开着的会话在 `/reload` 之前继续用旧配置。`/hooks` 列出当前加载的钩子和配置里的问题。

## 配置的结构

`hooks` 下的键是事件名。每个事件下是一个数组，数组的每一项是一组钩子：一个可选的 `matcher` 和一个 `hooks` 列表。配置一共三层，每层能写的字段不同：

```text
"hooks": {
  "<EventName>": [               level 1: the event
    {
      "matcher": "…",            level 2: a group; only "matcher" and "hooks" go here
      "hooks": [
        { "type": "command", "command": "…", "timeout": 60 }
                                 level 3: one hook; its fields are listed below
      ]
    }
  ]
}
```

第一层的事件名取值见下文的事件表；第三层的字段见“钩子的字段”。`timeout`、`async`、`onFailure` 属于第三层，写在第二层（和 `matcher` 并列）不起作用。

下文“钩子收到什么”里的 `tool_name`、`tool_input` 等是 tau 在运行时交给钩子的数据，“钩子怎么回应”里的 `decision`、`hookSpecificOutput` 等是钩子交回给 tau 的数据。这两类字段都不写在 `settings.json` 里。

### `matcher`

`matcher` 用来筛选这组钩子对哪些情况运行。每个事件拿什么去匹配见下文事件表的最后一列。`UserPromptSubmit`、`Stop`、`PostToolBatch` 不支持 `matcher`，写了也会全部运行。

| 写法 | 含义 |
|---|---|
| 省略、`""`、`"*"` | 全部匹配 |
| 只含字母、数字、`_`、`-`、`\|`、`,`、空格 | 按名字精确匹配，用 `\|` 或 `,` 列出多个。`edit\|write` 不会匹配 `memory_write` |
| 含有其他字符 | 当作正则表达式，如 `mcp__github__.*`、`.*opus.*` |

匹配不区分大小写。Windows 上的 `powershell` 工具和 `bash` 一样在 `tool_input.command` 里带命令，检查命令的钩子可以写 `"matcher": "bash|powershell"`。

### 钩子的字段

| 字段 | 含义 | 默认值 |
|---|---|---|
| `type` | `"command"`（运行命令）或 `"http"`（发 POST 请求，见下文）。其他类型不支持，会被忽略并在 `/hooks` 里提示 | `"command"` |
| `command` | 要运行的命令。经过 shell 执行 | 必填 |
| `args` | 写了这个数组就不经过 shell：`command` 是可执行文件，`args` 的每一项原样作为一个参数，空格、引号、`$` 都不需要转义。这种形式下没有 shell 展开变量，tau 只替换 `${TAU_PROJECT_DIR}` 和 `${CLAUDE_PROJECT_DIR}` | 无 |
| `shell` | `"bash"` 或 `"powershell"`。写了 `args` 时不起作用 | `"bash"`；Windows 上找不到 Git Bash 时用 PowerShell |
| `timeout` | 超时秒数。0 表示不限 | 600 |
| `async` | 为 `true` 时在后台运行，见下文“后台钩子”。只对 `"command"` 类型有效，HTTP 钩子忽略这个字段 | `false` |
| `onFailure` | `"continue"` 或 `"block"`，钩子自身出错时怎么办，见下文“钩子自身出错” | `"continue"` |
| `statusMessage` | 可以写，目前不显示 | 无 |

Windows 上使用 `args` 形式时，`command` 必须是真正的可执行文件（`.exe`）。`node_modules/.bin` 里的 `.cmd` 脚本请用 shell 形式，或写成 `"command": "node", "args": ["脚本路径"]`。

## 钩子收到什么

命令从标准输入读到一个 JSON 对象（HTTP 钩子从请求体里读到）。下面是 `PreToolUse` 事件的输入：

```json
{
	"session_id": "…",
	"transcript_path": "/home/me/.tau/sessions/…/….jsonl",
	"cwd": "/work/project",
	"hook_event_name": "PreToolUse",
	"permission_mode": "supervised",
	"tool_name": "bash",
	"tool_input": { "command": "git push --force" },
	"tool_use_id": "call_…"
}
```

前五个字段是公共的（会话没有存盘时没有 `transcript_path`），后三个是 `PreToolUse` 自己的。各事件的时机和自己的字段：

| 事件 | 时机 | 事件自己的字段 | `matcher` 匹配 |
|---|---|---|---|
| `PreToolUse` | 工具执行之前 | `tool_name`、`tool_input`、`tool_use_id` | 工具名 |
| `PermissionRequest` | 要弹出审批之前 | `tool_name`、`tool_input`、`tool_use_id` | 工具名 |
| `PostToolUse` | 工具成功之后 | 同上，另有 `tool_response: { content, is_error }` | 工具名 |
| `PostToolUseFailure` | 工具失败之后 | `tool_name`、`tool_input`、`tool_use_id`、`error`、`is_interrupt`、`duration_ms` | 工具名 |
| `PostToolBatch` | 一批工具调用都有了结果之后、下一次请求模型之前 | `tool_calls`：每项有 `tool_name`、`tool_input`、`tool_use_id`、`tool_response` | 不支持 |
| `UserPromptSubmit` | 你发出提示时 | `prompt` | 不支持 |
| `UserPromptExpansion` | 你输入的斜杠命令展开成提示时（技能、提示词模板、MCP 提示） | `expansion_type`（`slash_command`）、`command_name`、`command_args`、`command_source`（`skill`、`prompt`、`mcp`、`extension`）、`prompt` | 命令名 |
| `Stop` | 模型做完、这一轮要结束时 | `stop_hook_active`、`background_tasks`、`session_crons` | 不支持 |
| `StopFailure` | 一轮因为模型接口出错而结束 | `error`（`rate_limit`、`overloaded`、`authentication_failed`、`billing_error`、`invalid_request`、`model_not_found`、`server_error`、`max_output_tokens`、`unknown`）、`error_details`、`last_assistant_message` | `error` 的值 |
| `SubagentStart` | 子代理开始 | `agent_id`、`agent_type` | 子代理类型 |
| `SubagentStop` | 子代理要结束时 | `stop_hook_active`、`agent_id`、`agent_type`、`last_assistant_message`、`background_tasks`、`session_crons` | 子代理类型 |
| `SessionStart` | 会话开始 | `source`：`startup`、`resume`（恢复会话或 `/reload`）、`clear`（开了新会话）、`compact`（压缩之后） | `source` |
| `SessionEnd` | 会话结束 | `reason`：`clear`（开新会话）、`resume`（切到别的会话）、`prompt_input_exit`（在 TUI 或行式界面里退出）、`other` | `reason` |
| `PreCompact` | 压缩之前 | `trigger`（`manual` 或 `auto`）、`custom_instructions`（`/compact` 后面写的话，没有时为 `null`） | `trigger` |
| `PostCompact` | 压缩之后 | `trigger`、`compact_summary` | `trigger` |
| `PreModelSwitch` | `/model` 切换模型之前 | `from_model`、`to_model`、`requested_model`、`source`（总是 `command`）、`context_tokens` | 目标模型名 |
| `PostModelSwitch` | 模型切换之后 | 同上 | 目标模型名 |
| `DirectoryAdded` | `/add-dir` 加了新目录之后（在后台运行） | `directory`、`source`（`slash_command`） | `source` |
| `InstructionsLoaded` | 加载 `AGENTS.md`、`CLAUDE.md` 这类指令文件时 | `file_path`、`memory_type`（`User` 或 `Project`）、`load_reason`（`session_start`） | `load_reason` |
| `Elicitation` | MCP 服务器在调用过程中向你要信息时 | `mcp_server_name`、`message`、`mode`；表单另有 `requested_schema`，网页另有 `url`、`elicitation_id` | MCP 服务器名 |
| `ElicitationResult` | 你回答 MCP 服务器之后、答案交回之前 | `mcp_server_name`、`action`、`mode`、`content`、`elicitation_id` | MCP 服务器名 |
| `Notification` | tau 在等你操作时：审批（`permission_prompt`）、提问或 MCP 要信息（`elicitation_dialog`）、一轮跑完（`idle_prompt`） | `message`、`notification_type` | `notification_type` |

`PreModelSwitch`、`PostModelSwitch` 不带 Claude Code 的缓存和费用估算字段（如 `prompt_cache_warm`、`estimated_cache_write_usd`）。

### 运行环境

- 环境变量是 tau 进程自己的完整环境，另加 `TAU_PROJECT_DIR` 和 `CLAUDE_PROJECT_DIR`。两者都是会话开始时的工作目录；后一个是为了让现有脚本不用改。
- 工作目录是会话当前的工作目录。
- shell 形式的命令用和 `bash` 工具相同的 bash 执行（Windows 上是 Git Bash；`shellPath` 设置对钩子同样有效）。
- 会话运行在常驻服务（daemon）里时，钩子在服务进程里运行，环境变量是服务启动时的环境，不是你当前终端的环境。

## 钩子怎么回应

| 退出码 | 含义 |
|---|---|
| 0 | 放行。标准输出是一个 JSON 对象时按下文的字段解析，否则当作普通文字 |
| 2 | 拦下。标准错误的内容作为理由。各事件的效果见下表 |
| 其他值，以及超时、命令无法启动 | 钩子自身出错。默认只显示一行警告，什么也不拦 |

| 事件 | 退出码 2 的效果 | 退出码 0 时标准输出的用途 |
|---|---|---|
| `PreToolUse` | 不执行这次调用，理由交给模型 | JSON：批准、要求审批、拒绝、改写参数（见下） |
| `PermissionRequest` | 拒绝这次调用，不再问你 | JSON 的 `hookSpecificOutput.decision.behavior` 为 `allow` 或 `deny` 时直接决定，不再问你 |
| `PostToolUse` | 理由附在工具结果后面交给模型 | JSON 的 `additionalContext` 附在工具结果后面 |
| `PostToolUseFailure` | 无效果（工具已经失败） | JSON 的 `additionalContext` 附在错误后面 |
| `PostToolBatch` | 停止这一轮，不再请求模型；理由留在对话里 | JSON 的 `additionalContext` 在下一次请求前注入一次；`decision: "block"` 或 `continue: false` 同样停止这一轮 |
| `UserPromptSubmit` | 这条提示不发送，理由显示给你 | 普通文字或 `additionalContext` 作为补充信息交给模型，你的原文不变 |
| `UserPromptExpansion` | 命令不展开、不发送，理由显示给你 | JSON 的 `additionalContext` 随展开后的提示交给模型 |
| `Stop` | 这一轮不结束：理由作为一条消息交给模型，模型接着做 | 不使用 |
| `SubagentStart` | 无效果 | JSON 的 `additionalContext` 放进子代理的上下文 |
| `SubagentStop` | 子代理不结束，理由作为它的下一条指令 | JSON 的 `additionalContext` 同样让它接着做 |
| `SessionStart` | 无效果 | 普通文字或 `additionalContext` 附在下一条提示之前 |
| `PreCompact` | 这次不压缩，理由显示给你 | 不使用 |
| `PreModelSwitch` | 不切换模型，理由显示给你 | JSON 的 `permissionDecision`：`deny` 不切换，`ask` 弹出确认（没有界面时当作拒绝） |
| `PostModelSwitch` | 无效果 | 普通文字或 `additionalContext` 随下一次请求交给模型 |
| `DirectoryAdded` | 无效果 | JSON 的 `systemMessage` 作为补充信息交给模型，不显示给你 |
| `Elicitation` | 拒绝，不弹对话框 | JSON 的 `action`（`accept` 带 `content`、`decline`、`cancel`）直接回给服务器，不弹对话框；没有输出时照常弹对话框 |
| `ElicitationResult` | 把你的回答改成拒绝 | JSON 的 `action` 和 `content` 替换你的回答 |
| `SessionEnd`、`PostCompact`、`StopFailure`、`InstructionsLoaded`、`Notification` | 无效果 | 不使用 |

`PreModelSwitch` 钩子没有自己的 `timeout` 时，默认超时是 30 秒，超时按不切换处理。

### 标准输出的 JSON

钩子以退出码 0 结束、并且标准输出是一个 JSON 对象时，tau 读取其中的字段。下面把所有字段列在一个对象里，只是为了展示它们各自的位置；一个钩子只写它那个事件用得到的字段。

```json
{
	"decision": "block",
	"reason": "…",
	"systemMessage": "…",
	"hookSpecificOutput": {
		"hookEventName": "PreToolUse",
		"permissionDecision": "allow",
		"permissionDecisionReason": "…",
		"updatedInput": { "command": "…" },
		"additionalContext": "…",
		"decision": { "behavior": "allow" },
		"action": "accept",
		"content": { "name": "…" }
	}
}
```

| 字段 | 哪些事件用 | 含义 |
|---|---|---|
| 顶层的 `decision: "block"`、`reason` | 上表里退出码 2 有效果的事件，`PermissionRequest` 除外 | 等同退出码 2，理由取 `reason`。`PermissionRequest` 不读这个字段，写了等于没有表态 |
| 顶层的 `systemMessage` | 所有事件 | 显示给你的一行提示（`DirectoryAdded` 例外，见上表） |
| `hookSpecificOutput.permissionDecision` | `PreToolUse`、`PreModelSwitch` | `PreToolUse`：`allow` 免去按风险的审批；`ask` 要求这次调用经过审批；`deny` 拒绝。详见下文“一次工具调用经过的步骤” |
| `hookSpecificOutput.permissionDecisionReason` | `PreToolUse`、`PreModelSwitch` | `deny` 时作为拒绝的理由交给模型。`PreModelSwitch` 的 `ask` 时是确认框里的说明。`PreToolUse` 的 `ask` 不使用这段文字，审批面板里不会显示它 |
| `hookSpecificOutput.updatedInput` | `PreToolUse` | 整个替换工具的参数。权限规则按替换后的参数判断 |
| `hookSpecificOutput.additionalContext` | 上表里写了 `additionalContext` 的事件 | 补充给模型的信息 |
| `hookSpecificOutput.decision.behavior` | `PermissionRequest` | `allow` 或 `deny`，代替你回答这次审批 |
| `hookSpecificOutput.action`、`content` | `Elicitation`、`ElicitationResult` | `accept`、`decline`、`cancel`，以及表单的值 |

三个名字相近的字段不要混用：

| 想做什么 | 事件 | 输出 |
|---|---|---|
| 拦下一次工具调用 | `PreToolUse` | `{ "decision": "block", "reason": "…" }`，或 `{ "hookSpecificOutput": { "permissionDecision": "deny", "permissionDecisionReason": "…" } }`，或退出码 2 |
| 让一次工具调用免去审批 | `PreToolUse` | `{ "hookSpecificOutput": { "hookEventName": "PreToolUse", "permissionDecision": "allow" } }` |
| 代替你回答审批 | `PermissionRequest` | `{ "hookSpecificOutput": { "decision": { "behavior": "allow" } } }`。注意这里的 `decision` 在 `hookSpecificOutput` 里面，是一个对象 |

把 `PreToolUse` 的写法用在 `PermissionRequest` 上（或者反过来）不会报错，tau 只是读不到它要的字段，当作钩子没有表态。

### 一次工具调用经过的步骤

钩子和[权限](permissions.md)的规则、档位都能影响一次工具调用是否执行。它们按固定的顺序起作用，前一步已经拒绝的调用不会进入后一步：

1. **`PreToolUse` 钩子。** 有钩子拦下（退出码 2、`decision: "block"` 或 `permissionDecision: "deny"`），调用不执行，到此结束。没有拦下时，钩子可以用 `updatedInput` 改写参数，并留下一个表态：`allow`、`ask`，或者不表态。
2. **权限规则和档位。** tau 按规则和档位得出执行、问、拒绝三种结果之一。结果是拒绝（命中 `deny` 规则，或档位直接拒绝，例如 `read-only` 下的写操作）时调用不执行，钩子的 `allow` 改变不了这一点。
3. **要不要审批。** 命中 `ask` 规则的调用一定要审批，钩子的 `allow` 无效。其余情况下钩子的表态优先：`allow` 表示不审批，即使档位按风险本来要问（危险命令、写保护路径也一样）；`ask` 表示要审批，即使档位本来直接执行。钩子没有表态时，用第 2 步的结果。
4. **审批。** `ci` 档位下直接拒绝。否则先运行 `PermissionRequest` 钩子，它返回 `allow` 或 `deny` 就按它的办，你不会被问到；它没有表态时才询问你。没有人可以问（标准输入不是终端的 `-p`、`--mode json`）时拒绝。
5. **执行。** 成功之后触发 `PostToolUse`，失败之后触发 `PostToolUseFailure`。

由此可以看出两类钩子的分工：`PreToolUse` 在权限判断之前运行，能拦下、改写、免去或要求审批；`PermissionRequest` 只在确实需要审批时运行，用来代替人回答。`PreToolUse` 的 `ask` 和 `ask` 规则都只保证调用进入第 4 步，并不保证最后由你本人决定。

反过来，`PreToolUse` 的 `allow` 让调用跳过第 3、4 步，所以它盖过按风险的询问、写保护路径的询问，也盖过 `ci` 档位的拒绝：`ci` 下本来要问、因而被拒绝的调用，钩子批准后直接执行。拦得住它的只有 `deny` 规则、`ask` 规则，以及直接拒绝的档位（`read-only`）。这和 Claude Code 的做法一致。钩子是你自己写进设置的，项目设置里的钩子要先信任这个项目才加载；在 `ci` 档位下运行时，留意钩子会批准哪些调用。

### 多个钩子和权限的关系

- 同一事件匹配到的多个钩子并行运行。任意一个拦下就拦下，理由按配置顺序拼接。
- 几个 `PreToolUse` 钩子给出不同的 `permissionDecision` 时，按“拒绝优先于要求审批，要求审批优先于批准”合并。几个 `PermissionRequest` 钩子意见不同时，拒绝优先。
- `Stop` 钩子拦下一次之后，同一次提问里它再被调用时，输入的 `stop_hook_active` 为 `true`。tau 不限制拦下的次数，脚本要自己根据这个字段决定何时放行，否则模型停不下来；这时按 Esc 中断。`SubagentStop` 同理。
- 几个 `Elicitation` 钩子同时回答时，拒绝优先于接受和取消。`ElicitationResult` 里回 `cancel` 会保留你填的值，要去掉请用 `decline`。
- 子代理的工具调用同样经过 `PreToolUse`、`PostToolUse`。
- `UserPromptSubmit` 只对你输入的提示触发，扩展发出的消息不触发。
- `Notification` 只在有人可以操作的运行方式里触发；其中 `idle_prompt` 只在 TUI 和行式界面里触发。
- 钩子批准或拦下的调用，在审计日志里的决定来源分别是 `hook_allow` 和 `hook`，见[审计](audit.md)。

### 后台钩子

`"async": true` 的命令钩子在后台运行，tau 不等它结束。它不能拦截、不能改写参数，输出被丢弃，只在出错时显示警告。后台钩子没有超时（写了 `timeout` 也不生效），个数也不限。

`async` 只对命令钩子有效。HTTP 钩子即使写了 `"async": true`，tau 仍然等它返回，它的响应仍然可以拦截。想让一个网络请求不阻塞 tau，就用命令钩子在后台调用 `curl`。

## 钩子自身出错

下列情况算钩子自身出错：

- 命令无法启动（脚本或程序不存在）
- 退出码既不是 0 也不是 2（即使它输出了表示批准的 JSON）
- 超时
- 退出码是 0，输出以 `{` 开头但不是合法 JSON（纯文字输出不算）
- HTTP 钩子连接不上、状态码不是 2xx，或 2xx 的响应体既不为空也不是 JSON 对象

默认（`"onFailure": "continue"`）只显示警告，原来的动作照常进行。这意味着路径写错的检查脚本会放行一切。对用来把关的钩子，请写 `"onFailure": "block"`：出错时按该事件退出码 2 的效果处理，例如 `PreToolUse` 拦下调用，`UserPromptSubmit` 拦下提示，`PermissionRequest` 拒绝调用。拦下时交给模型的说明形如：

```text
PreToolUse:bash hook error: [node /project/.tau/hooks/check.js]: failed; blocking because onFailure is "block"
Error: Cannot find module '/project/.tau/hooks/check.js'
```

超时时 `failed` 换成 `timed out`。`onFailure` 对 `Stop`、`SubagentStop` 和后台钩子不起作用。

Windows 上找不到 Git Bash 时，shell 形式的钩子在 PowerShell 里运行，为 bash 写的脚本多半无法运行。所以这种情况下，没有写 `shell`、`args`、`onFailure` 的 `PreToolUse` 和 `PermissionRequest` 钩子出错时也会拦下，说明里写明原因。

## HTTP 钩子

```json
{
	"hooks": {
		"PreToolUse": [
			{
				"matcher": "bash",
				"hooks": [
					{
						"type": "http",
						"url": "http://localhost:8080/hooks/pre-tool-use",
						"headers": { "Authorization": "Bearer $MY_TOKEN" },
						"allowedEnvVars": ["MY_TOKEN"],
						"timeout": 30,
						"onFailure": "block"
					}
				]
			}
		]
	}
}
```

- tau 把钩子的 JSON 输入作为请求体 POST 给 `url`，`Content-Type` 是 `application/json`。请求遵守 tau 的代理设置。
- `headers` 的值里可以写 `$名字` 或 `${名字}`。只有 `allowedEnvVars` 列出的环境变量会被替换成值，其余替换成空字符串。
- 2xx 加空响应体等于什么都不做；2xx 加 JSON 对象按命令钩子退出码 0 时的 JSON 输出处理；其他情况算钩子自身出错。

## 例子

下面的片段都放在 `"hooks": { … }` 里面。

**禁止强制推送**

把脚本存成 `~/.tau/hooks/no-force-push.mjs`：

```js
let raw = "";
process.stdin.on("data", (chunk) => (raw += chunk));
process.stdin.on("end", () => {
	const { tool_input } = JSON.parse(raw);
	if (/git\s+push\b.*(--force|-f\b)/.test(tool_input.command ?? "")) {
		process.stderr.write("Force pushes are not allowed; push normally or ask the user.");
		process.exit(2);
	}
});
```

```json
"PreToolUse": [
	{
		"matcher": "bash",
		"hooks": [{ "type": "command", "command": "node ~/.tau/hooks/no-force-push.mjs", "onFailure": "block" }]
	}
]
```

**只读命令免审批**

把脚本存成 `~/.tau/hooks/allow-readonly.mjs`：

```js
let raw = "";
process.stdin.on("data", (chunk) => (raw += chunk));
process.stdin.on("end", () => {
	const command = JSON.parse(raw).tool_input.command ?? "";
	// One read-only command with plain arguments: no options, quotes, pipes, redirections or substitutions.
	if (/^(git (status|diff|log)|ls|cat)( [\w.\/][\w.\/-]*)*$/.test(command)) {
		console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }));
	}
});
```

```json
"PreToolUse": [
	{
		"matcher": "bash",
		"hooks": [{ "type": "command", "command": "node ~/.tau/hooks/allow-readonly.mjs" }]
	}
]
```

钩子的批准对整次调用生效，并且会免去危险命令的询问，所以脚本必须确认整条命令都是只读的。上面的正则从头匹配到尾，只接受不带选项的普通参数：`git status`、`git diff src/a.ts`、`cat README.md` 被批准，`git status && rm -rf build`、`cat a > b`、`git log --output=x` 不被批准，照常走审批。只检查命令开头（比如 `/^git status/`）的写法会把后面拼接的任何命令一起批准。

这类需求用[权限规则](permissions.md)的 `allow` 通常更简单，规则会把复合命令拆开逐段检查；规则表达不了的条件才需要钩子。

**一轮结束后在后台格式化**

```json
"Stop": [{ "hooks": [{ "type": "command", "command": "npx biome format --write .", "async": true }] }]
```

**发提示时附上 git 状态**

```json
"UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "git status --short | head -20" }] }]
```

开头的类型检查例子在每次成功的 `edit`、`write`、`apply_patch` 之后都运行，项目大时会慢。也可以把它挂在 `Stop` 上，一轮结束时运行一次，有错误就让模型接着修；这样还能覆盖模型用 `bash` 做的修改。挂在 `Stop` 上时要让脚本在输入的 `stop_hook_active` 为 `true` 时放行，否则错误一直修不好，模型就一直停不下来。

## 安全

钩子是任意命令，用你的完整环境变量执行，还能批准工具调用。所以项目里的钩子只在你信任过这个目录之后才加载；项目的 `.tau/settings.json` 一变，tau 会重新询问。对克隆来的陌生仓库，先看过它的 `.tau/` 目录再选择信任。

## 排错

| 现象 | 原因和处理 |
|---|---|
| 钩子没有运行 | 执行 `/hooks` 看它是否在列表里。不在列表里：配置在项目设置而项目不受信任；改完没有 `/reload`；事件名或 `type` 写错（`/hooks` 末尾以 `!` 开头的行会说明，如 `hook event "…" is not supported (ignored)`）。在列表里：`matcher` 没有匹配上，注意名字列表是精确匹配 |
| 显示 `hook <事件> (<命令>) failed: exit 1 — …` | 钩子以 0、2 之外的退出码结束，tau 把它当作钩子自身出错，默认只警告、不拦截。想拦截有两种办法：让脚本以 `exit 2` 结束；或者给这个钩子写 `"onFailure": "block"`，这样任何出错（包括其他退出码、超时、启动失败）都按拦截处理。`Stop`、`SubagentStop` 不看 `onFailure`，只能用 `exit 2`；后台钩子不能拦截 |
| 显示 `hook <事件> (<命令>) failed: its output is not valid JSON` | 退出码 0 且输出以 `{` 开头但解析失败。检查脚本是否混入了其他输出 |
| 检查脚本路径写错后所有调用都被放行 | 默认的 `onFailure` 是 `continue`。给把关的钩子写 `"onFailure": "block"` |
| 模型一直停不下来 | `Stop` 钩子每次都返回 2。让脚本在 `stop_hook_active` 为 `true` 时放行 |
| 钩子里读不到当前终端的环境变量 | 会话运行在常驻服务里，环境是服务启动时的。`tau serve restart` 后重试，或用 `--no-daemon` 启动 |
| Windows 上 `args` 形式的钩子启动失败 | `command` 不是 `.exe`。改用 shell 形式，或 `"command": "node"` 加脚本路径 |

## 相关

- [设置](settings.md)：两份设置文件和项目信任
- [权限](permissions.md)：规则、档位和审批
- [审计](audit.md)：钩子的决定如何记录
- [连接外部工具](connectors.md)：MCP 服务器和 `Elicitation`
- [排错](troubleshooting.md)
