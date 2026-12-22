# 用程序驱动 tau：JSON、RPC、ACP

这一页讲怎样不经终端界面（TUI），让脚本、你自己的程序或者编辑器来驱动 `tau`。三种方式都通过标准输入输出通信，用的会话、扩展、权限规则和模型配置与交互使用时相同。

```bash
# One prompt in, a stream of JSON events out, then exit
tau --mode json -p "Review this repository" | jq -c 'select(.type == "tool_execution_end")'
```

## 选哪一种

| 方式 | 适合 | 输入 | 进程何时结束 |
|---|---|---|---|
| `--mode json` | 脚本、CI：提一个问题，拿到完整的事件流 | `-p` 或标准输入里的一段提示词 | 这次运行结束 |
| `--mode rpc` | 自己的程序里长期驱动一个会话：多轮对话、中途插话、换模型 | 标准输入上一行一条 JSON 命令 | 标准输入关闭 |
| `--mode acp` | 支持 [Agent Client Protocol](https://agentclientprotocol.com) 的编辑器 | 编辑器发来的 JSON-RPC 消息 | 编辑器关闭连接 |

只要最终的文字、不要事件流时，用 `tau -p "..."` 即可，见 [安装与首次运行](install.md)；要一个能直接解析的 JSON 值时，再加 [`--output-schema`](#--output-schema只要一个-json-值)。要让多个客户端同时接上同一个会话（终端、编辑器、手机），用常驻服务和 `tau/1` 协议，见 [常驻服务](daemon.md)。

## 三种方式的共同约定

- **标准输出只写协议记录。** 警告、日志和其他输出都写到标准错误。
- **一行一条记录。** 每条记录是一个 JSON 值，以换行符（LF）结尾；行尾的回车符（CR）会被去掉。读取时只按 LF 切分：字符串里可能出现 U+2028、U+2029，Node 的 `readline` 会在这两个字符处断行，不要用它。
- **没有人可问时不询问。** 这些方式下 `tau` 不会在终端里弹出提示。`--mode json` 里需要审批的工具调用直接被拒绝；`--mode rpc` 和 `--mode acp` 把审批和对话框交给驱动它的程序回答。
- **项目信任问题同理。** 目录里有项目级的扩展、设置、技能或 MCP 服务器配置时，`tau` 要先确认这个目录是否受信任。`--mode json` 无法询问，之前没有被信任的项目，这些项目级资源不加载（项目设置里的 `permissions.deny` 和 `permissions.ask` 规则不受信任与否影响，仍然生效）；`--mode rpc` 和 `--mode acp` 把这个问题发给客户端。
- **别的程序启动 `tau` 时要写完整命令。** 本文档里的 `tau` 是 [安装页](install.md#从源码运行) 定义的 shell 别名，只在 shell 里有效。编辑器配置和子进程里要写成 `node --disable-warning=ExperimentalWarning <仓库路径>/packages/cli/src/main.ts`，后面跟同样的参数。

## `--output-schema`：只要一个 JSON 值

```bash
tau -p "Which version does package.json name, and how many dependencies are there?" --output-schema answer.schema.json
```

`answer.schema.json` 是一个 JSON Schema 文件。模型照常使用工具，最后交出一个符合它的值；不合格时 `tau` 让模型重答，最多两次。支持的关键字见[结构化输出](../embed/structured-output.md#支持哪些格式)。

- **标准输出只有那个值**，可以直接交给 `jq` 或 `JSON.parse`。其他输出都在标准错误。
- **拿不到合格的值时标准输出为空**，原因和模型最后一次的答案写到标准错误，退出码是 1；用 Ctrl+C 取消时是 130。
- **只能和 `-p` 一起用**，不能加 `--mode` 或 `serve`。`-c`、`--session`、`@文件` 照常可用。
- **需要审批的工具调用直接被拒绝**，和 `--mode json` 相同。
- **格式文件有问题时不请求模型**，直接报错退出。

## `--mode json`：一次提问，输出事件流

```bash
tau --mode json -p "Summarize README.md" > events.jsonl
echo "Summarize README.md" | tau --mode json --no-session
tau --mode json -p "What is in this picture?" @screenshot.png
```

提示词来自 `-p`；没有 `-p` 并且标准输入是管道或文件时，读标准输入的全部内容（去掉首尾空白）。在终端里直接运行时不读标准输入。`@文件` 参数可以用：文本文件的内容排在提示词前面并入其中，图片作为附件；只给 `@文件` 不给提示词也可以。命令行上其余的词不会被当作提示词，会报错退出。`-c`、`--session`、`--no-session`、`--permission-mode`、`--allowed-tools`、`--worktree` 等选项与交互使用时含义相同。

### 输出

第一行是会话头，之后每行一个事件：

```json
{"type":"session","version":3,"id":"…","timestamp":"…","cwd":"/path/to/project"}
```

`version` 是会话文件格式的版本号。用了 `--no-session` 时也有会话头，其中的 `id` 是临时生成的。

| 事件 `type` | 字段 | 含义 |
|---|---|---|
| `agent_start` | | 一次运行开始 |
| `turn_start` | | 向模型发出一次请求 |
| `message_start` | `message` | 一条消息开始（用户消息、助手回复、工具结果） |
| `message_update` | `usage`、`assistantMessageEvent` | 助手回复的增量，见下表 |
| `message_end` | `message` | 一条消息结束，`message` 是完整内容 |
| `tool_execution_start` | `toolCallId`、`toolName`、`args` | 工具开始执行 |
| `tool_execution_update` | `toolCallId`、`toolName`、`args`、`partialResult` | 工具运行中新输出的一段文字，在 `partialResult.content[0].text` 里 |
| `tool_execution_end` | `toolCallId`、`toolName`、`result`、`isError`、`durationMs`（可能没有） | 工具执行结束 |
| `turn_end` | `message`、`toolResults` | 一次请求及其工具调用结束 |
| `agent_end` | `messages`、`willRetry`（恒为 `false`） | 一次运行结束，`messages` 是整个对话 |
| `agent_settled` | `aborted` | 运行完全停下，没有排队的后续消息 |
| `compaction_end` | `reason`；成功时 `result`；失败时 `aborted`，可能有 `errorMessage` | 上下文压缩结束 |
| `auto_retry_start` | `attempt`、`maxAttempts`、`delayMs`、`errorMessage` | 请求失败，即将重试 |
| `auto_retry_end` | `success`、`attempt`、`finalError`（失败时） | 重试结束；`attempt` 为 0 表示服务要求等待太久，没有重试 |
| `session_info_changed` | `name`（可能没有） | 会话改了名字 |

由其他工具发起的工具调用（例如脚本工具里调用的工具），三个 `tool_execution_*` 事件另带 `parentToolCallId`。

`message_update.assistantMessageEvent` 的 `type`：

| `type` | 字段 |
|---|---|
| `text_start`、`text_delta`、`text_end` | `contentIndex`；`text_delta` 带 `delta`，`text_end` 带完整的 `content` |
| `thinking_start`、`thinking_delta`、`thinking_end` | 同上，内容是模型的推理文字 |
| `toolcall_start` | `contentIndex`、`id`、`toolName` |
| `toolcall_delta` | `contentIndex`、`delta`（完整参数的 JSON 文本，一次给全） |
| `toolcall_end` | `contentIndex`、`toolCall` |

请求失败后重试时，失败那次尝试的 `message_end`、`turn_end` 先出现，随后才是 `auto_retry_start`。判断整次运行的结果请看退出码，不要看中途某一条出错的回复。

### 退出码

| 退出码 | 含义 |
|---|---|
| 0 | 正常完成 |
| 1 | 出错，或者回复因为长度上限被截断 |
| 130 | 被中止（收到 SIGINT） |

### 与 pi 的 JSON 模式的兼容性

事件的名字和形状与 pi 的 [JSON 模式](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/json.md)一致，为 pi 写的消费程序大多可以直接使用。不同之处：

- 工具调用是整条到达的，所以每个工具调用固定是 `toolcall_start`、一条带完整参数的 `toolcall_delta`、`toolcall_end` 三条记录。
- 用户消息的 `message_start`、`message_end` 排在 `agent_start` 之前。
- 没有 `queue_update`、`entry_appended`、`thinking_level_changed` 这三种事件。

## `--mode rpc`：长期运行，用命令驱动

```bash
tau --mode rpc --no-session
```

启动后向标准输入逐行写命令，从标准输出逐行读记录。关闭标准输入后，进行中的命令处理完，进程退出。

```json
{"id":"1","type":"prompt","message":"List the files in this directory"}
{"id":"1","type":"response","command":"prompt","success":true,"data":{"disposition":"started"}}
```

每条命令是一个 JSON 对象，`type` 是命令名。可以带 `id`，应答会原样带回；`id` 必须是字符串，数字等其他类型的 `id` 不会出现在应答里。每条命令恰好有一条应答。成功时 `success: true`，结果在 `data` 里（没有结果的命令不带 `data`）；失败时 `success: false`，原因在 `error` 里。命令并发处理，应答的顺序不一定与命令相同，请用 `id` 对应。

`-c`、`--session`、`--no-session` 决定启动时打开哪个会话，含义与交互使用时相同。`--resume`、`--worktree`、`@文件` 参数和命令行上的提示词在这个模式下不可用，带了会报错退出；`-p` 被忽略。提示词只能用 `prompt` 命令发。

### 读取循环怎么写

标准输出上有三类记录交织出现，用 `type` 区分。不要写成“发一条命令，然后只等同一个 `id` 的应答”：

| 记录 | 怎么认 | 该做什么 |
|---|---|---|
| 命令的应答 | `type` 是 `"response"` | 按 `id` 找到对应的命令 |
| 界面请求 | `type` 是 `"extension_ui_request"` | `method` 不是 `notify` 时必须回一条 `extension_ui_response`，见 [界面请求和审批](#界面请求和审批) |
| 会话事件 | 其余的 `type`（`agent_start`、`message_update` 等） | 与 JSON 模式的事件相同，没有会话头 |

三点容易出错：

- **`prompt` 的应答只表示这一轮开始了。** 模型的回复在之后的会话事件里；这一轮完全结束的标志是 `agent_settled` 事件。
- **一轮中途会来界面请求。** 工具需要审批时，会话停下来等 `extension_ui_response`；不回答，后面的事件和 `agent_settled` 都不会来。
- **启动时可能先来一条界面请求。** 工作目录里有项目级资源而且还没有信任记录时，第一条记录是项目信任问题。回答它之前会话还没打开，这期间发的命令都在排队，得不到应答。

### 三种标识

命令里会用到三种标识，用途不同，不能互换：

| 标识 | 从哪里得到 | 用在哪里 |
|---|---|---|
| 会话 ID | `get_state` 的 `sessionId` | 标识一个会话；命令行的 `--session <id>` |
| 会话文件路径 | `get_state` 的 `sessionFile`（用了 `--no-session` 时没有这个字段；新会话的文件在写入第一个条目时才建到磁盘上，条目包括起名和第一条消息） | `switch_session` 的 `sessionPath`；命令行的 `--session <路径>` |
| 条目 ID | `get_entries` 或 `get_tree` 返回的每个条目的 `id` | `fork` 的 `entryId`。条目是会话文件里的一条记录，例如一条消息 |

### 命令

| 类别 | 命令（参数） | `data` |
|---|---|---|
| 对话 | `prompt`（`message`，可选 `images`、`streamingBehavior`） | `{ disposition }`：`started`、`queued` 或 `handled` |
| | `steer`（`message`，可选 `images`）：插进正在运行的这一轮 | `{ disposition }`：`queued` 或 `handled` |
| | `follow_up`（`message`，可选 `images`）：排在这一轮之后 | `{ disposition }`：`queued` 或 `handled` |
| | `abort`：停下当前这一轮，或正在做的压缩、`bash` 命令 | |
| | `clear_queue`：取回排队的消息 | `{ steering, followUp }`，各是一个字符串数组 |
| 会话 | `new_session` | `{ cancelled }` |
| | `switch_session`（`sessionPath`：会话文件路径，相对路径按工作目录解析） | `{ cancelled }` |
| | `fork`（`entryId`）：复制到这个条目之前，转到副本 | `{ cancelled }`；条目是用户消息时另有 `text` |
| | `clone`：复制到当前位置为止的全部内容，转到副本 | `{ cancelled }` |
| | `set_session_name`（`name`） | |
| | `get_entries` | `{ entries }`：会话文件里的全部条目 |
| | `get_tree` | `{ leafId, nodes }`，每个节点有 `id`、`parentId`、`type`；`leafId` 是当前位置 |
| | `export_html`（可选 `outputPath`） | `{ path }`：写出的文件的绝对路径 |
| 状态 | `get_state` | 见下表 |
| | `get_messages` | `{ messages }` |
| | `get_session_stats` | `sessionId`、`sessionFile`（有存档时）、`userMessages`、`assistantMessages`、`toolResults`、`totalMessages`、`tokens`（`input`、`output`、`cacheRead`、`cacheWrite`、`total`）、`cost` |
| | `get_last_assistant_text` | `{ text }`，没有回复时为 `null` |
| | `get_commands` | `{ commands }`：扩展命令、技能和提示词模板，每项有 `name`、`description`、`source`（`"skill"` 或 `"extension"`） |
| 模型 | `set_model`（`modelId`，可选 `provider`） | `{ model: { id, display } }`，`display` 是 `provider/id` 或模型 id |
| | `get_available_models` | `{ models }`，每项有 `provider`、`id`，可能有 `name`、`contextWindow`、`maxTokens`、`reasoning` |
| | `set_thinking_level`（`level`） | |
| | `get_available_thinking_levels` | `{ levels }`：`default` 加上全部推理强度 |
| 权限 | `set_permission_mode`（`mode`） | |
| | `get_permission_mode` | `{ mode }` |
| 其他 | `compact`（可选 `customInstructions`） | `{ summary, tokensBefore }`，无需压缩时 `{ compacted: false }` |
| | `bash`（`command`）：运行一条命令并把输出记进上下文 | `{ output, exitCode, cancelled }` |
| | `abort_bash`：与 `abort` 相同 | |
| | `list_background_tasks` | `{ tasks }`，每项有 `id`、`command`、`outputPath`、`status`（`running`、`completed`、`failed`、`killed`）、`startedAt`，可能有 `description`、`pid`、`exitCode`、`endedAt` |
| | `stop_background_task`（`taskId`） | `{ task }` |

`get_state` 的 `data`：

| 字段 | 含义 |
|---|---|
| `model` | `{ provider, id }`。模型不来自 `~/.tau/models.json` 时 `provider` 是空字符串 |
| `thinkingLevel` | 推理强度；用模型默认值时是 `"default"` |
| `permissionMode` | 权限档位 |
| `isStreaming` | 是否有一轮在运行 |
| `isCompacting` | 是否正在压缩上下文 |
| `sessionId` | 会话 ID |
| `sessionFile` | 会话文件路径。用了 `--no-session` 时没有这个字段 |
| `sessionName` | 会话的名字。没有起名时没有这个字段 |
| `messageCount` | 对话里的消息条数，不含系统提示词 |
| `pendingMessageCount` | 只有 0 和 1 两个值：1 表示有插话或后续消息在排队，不是排队的条数。要知道具体内容用 `clear_queue` 取回 |
| `autoCompactionEnabled` | `tau` 是否知道当前模型的上下文窗口大小。不知道时不会自动压缩；它不反映设置里的 `compaction.enabled` |

几点说明：

- **运行中再发 `prompt`** 要带 `streamingBehavior: "steer"` 或 `"followUp"`，说明这句话是插进这一轮还是排在它后面，否则应答是错误 `The agent is running: pass streamingBehavior "steer" or "followUp".`。例外是 `message` 为斜杠命令的情况：命令先被执行并应答，不看是否有一轮在运行，见 [`prompt` 里的斜杠命令](#prompt-里的斜杠命令)。
- **`steer`、`follow_up`** 只在有一轮运行时可用，否则应答是错误 `No turn is running`。
- **`disposition`** 为 `started` 表示开始了新的一轮，`queued` 表示已排进正在运行的这一轮，`handled` 表示这句话被命令或扩展接走了，没有发给模型。
- **`images`** 是 `[{ "data": "<base64>", "mimeType": "image/png" }]` 形状的数组。
- **推理强度**可取 `none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`；`default` 和 `off` 表示用模型的默认值。其他值报错 `Unknown thinking level: <值>`。
- **权限档位**可取 `read-only`、`supervised`、`ci`、`accept-edits`、`autonomous`、`bypass`，含义见 [权限](permissions.md)。其他值报错 `Unknown permission mode: <值>`。
- **`set_model` 的 `provider`** 对应 `~/.tau/models.json` 里的服务商名；跨服务商切换时，连接协议一并切换。`modelId` 不在模型表里时，按当前服务商上的一个模型 id 使用；同一个 id 在几个服务商下都有而没给 `provider` 时报错，要求写成 `provider/id`。有扩展拒绝切换时应答是错误 `Model switch cancelled`，后面可能跟理由。
- **`fork` 的 `text`** 是被分叉的那条用户消息的文字，方便客户端把它放回输入框。条目不是用户消息时没有这个字段；消息带图片（内容不是纯文字）时是空字符串。
- **`fork`、`clone`、`set_session_name`** 需要会话有存档文件，`--no-session` 下报错 `No session file (--no-session)`。
- **`new_session`、`switch_session`、`fork`、`clone`** 的 `cancelled: true` 表示有扩展拒绝了这次切换。
- **`export_html`** 不给 `outputPath` 时写到工作目录下：会话有存档文件时文件名是 `tau-session-<会话 ID 前 8 位>.html`，用了 `--no-session` 时是 `tau-session-export.html`。`outputPath` 是相对路径时按工作目录解析。
- **`compact`** 被扩展取消时应答是错误 `Compaction cancelled`，被 `abort` 中止时是 `Compaction aborted`。
- **`bash`** 的 `output` 是标准输出后接标准错误。扩展拒绝执行时 `cancelled: true`、`exitCode: -1`，`output` 是拒绝的理由。
- **参数类型不对**时应答是错误，例如缺少 `message`：`"message" must be a string`。

### `prompt` 里的斜杠命令

`message` 以 `/` 开头时先按命令处理。这一步不看是否有一轮在运行，所以运行中发斜杠命令不需要 `streamingBehavior`：

- 扩展注册的命令（包括 `/skill:<名字>` 和提示词模板）立即执行。命令如果要发出提示词，会开始一轮对话（有一轮在运行时排在它后面），应答是 `disposition: "started"`；否则应答是 `handled`，命令输出的文字通过一条 `notify` 界面请求给出。被钩子拦下时也是 `handled`，`notify` 的文字是 `/<命令> blocked` 加原因。
- `/compact`、`/model`、`/thinking`、`/mode`、`/name`、`/new` 由 `tau` 执行，应答是 `disposition: "handled"`，结果文字通过一条 `notify` 界面请求给出，例如 `Permission mode: read-only.`。
- 只在终端里有意义的命令（`/help`、`/hotkeys`、`/clear`、`/copy`、`/tools`、`/settings`、`/reasoning`、`/quit`、`/exit`）不执行，应答是 `handled`，并通过 `notify` 说明：`/help is a terminal command; it does nothing here.`。
- 其余不认识的内容按普通提示词发给模型。形如 `/path/to/file` 的文字不算命令：命令名只能由字母、数字、下划线、冒号和连字符组成。

### 界面请求和审批

扩展的对话框、项目信任问题和工具审批都以 `extension_ui_request` 记录发给客户端，客户端用同一个 `id` 回一条 `extension_ui_response`：

```json
{"type":"extension_ui_request","id":"ui-3","method":"confirm","title":"Trust this directory and load its project resources?","message":"…"}
{"type":"extension_ui_response","id":"ui-3","confirmed":true}
```

| `method` | 请求里的字段 | 应答里的字段 |
|---|---|---|
| `confirm` | `title`、`message`（可选） | `confirmed: true \| false` |
| `select` | `title`、`options` | `value`：选中的那一项 |
| `multiselect` | `title`、`options` | `values`：选中的各项；空数组等于没有回答 |
| `input` | `title`、`placeholder`（可选） | `value` |
| `editor` | `title`、`prefill`（可选） | `value` |
| `notify` | `message`、`notifyType`（`info`、`warning`、`error`） | 不需要应答 |

任何请求都可以用 `{"type":"extension_ui_response","id":"…","cancelled":true}` 取消；取消一个 `confirm` 等于回答“否”。扩展的表单会拆成逐个字段的请求。标准输入关闭后，尚未回答的请求一律按取消处理。应答的 `id` 对不上任何等待中的请求时被忽略。

**一定要回答这些请求。** 会话在等回答时不会继续；启动阶段的项目信任问题也是这样发来的（`method` 是 `confirm`，标题如上例）。`notify` 用来传递提示文字：斜杠命令的输出、扩展的通知、重试和出错的说明。

**工具审批**是一个带额外字段的 `select`。下面是 `supervised` 档位下模型要运行 `npm test` 时发来的请求：

```json
{"type":"extension_ui_request","id":"ui-7","method":"select","title":"bash wants to run: npm test (medium risk). \"Always allow\" = Always allow in this project: Bash(npm test *)","options":["Allow once","Always allow","Deny"],"approval":{"toolCallId":"…","toolName":"bash","args":{"command":"npm test"},"risk":"medium"}}
{"type":"extension_ui_response","id":"ui-7","value":"Allow once"}
```

回答 `value` 为 `"Allow once"`、`"Always allow"` 或 `"Deny"`，其他任何回答（包括取消）都算拒绝。

- `title` 的形状是 `<工具> wants to run: <参数摘要> (<风险> risk)`。参数摘要取第一个字符串参数，超过 120 个字符时截断。调用来自子代理时，`wants to run` 后面多一段 `(subagent <名字>)`。
- 有 `"Always allow"` 这一项时，`title` 末尾多一句 `. "Always allow" = <说明>`，说明选它会保存什么：命令类调用是一条写进项目本地设置的权限规则（上例是 `Bash(npm test *)`），文件编辑是 `Allow all edits this session`（本会话内放行编辑）。
- 这次调用不适合“总是允许”时（例如写入受保护的路径，或者被一条 `ask` 规则强制询问），`options` 里没有 `"Always allow"`，`title` 也没有那一句。
- `approval.risk` 是 `low`、`medium` 或 `high`。普通命令和文件编辑是 `medium`；命中危险命令模式（如 `rm -rf`）或写入受保护路径的是 `high`。`approval` 里另外可能有 `reason`（为什么要问）和 `subagent`（发起调用的子代理）。

只认识 `select` 的客户端把它当普通选择框处理即可。规则和档位的含义见 [权限](permissions.md)。

### 与 pi 的 RPC 协议的兼容性

命令和应答的形状与 pi 的 [RPC 协议](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md)一致。差别如下：

- `tau` 多出的命令：`set_permission_mode`、`get_permission_mode`、`list_background_tasks`、`stop_background_task`。
- `tau` 多出的界面请求：`multiselect`，以及工具审批（`select` 上的 `approval` 字段）。
- `tau` 不发送 pi 的 `setStatus`、`setWidget`、`setTitle`、`set_editor_text` 这四种界面请求。
- 不支持的 pi 命令：`cycle_model`、`cycle_thinking_level`、`set_steering_mode`、`set_follow_up_mode`、`set_auto_compaction`、`set_auto_retry`、`abort_retry`、`get_fork_messages`。它们的应答是 `success: false`，`error` 为 `unsupported command: <命令名>`。
- `abort_bash` 与 `abort` 是同一个动作：停下会话当前在做的事，不论那是一轮对话还是一条 `bash` 命令。
- `get_state` 的 `pendingMessageCount` 和 `autoCompactionEnabled` 含义与名字不完全一致，见上文 `get_state` 的表。

## `--mode acp`：接进编辑器

支持 Agent Client Protocol 的编辑器可以把 `tau` 当作 Agent 使用。`tau` 实现协议版本 1，通过标准输入输出收发 JSON-RPC 2.0 消息。以 Zed 为例，在它的设置里加：

```json
{
  "agent_servers": {
    "tau": {
      "type": "custom",
      "command": "node",
      "args": ["--disable-warning=ExperimentalWarning", "/home/me/code/tau/packages/cli/src/main.ts", "--mode", "acp"]
    }
  }
}
```

把 `/home/me/code/tau` 换成你克隆仓库的位置。编辑器直接启动程序，不经过 shell，所以这里不能写 shell 里的 `tau` 别名；`tau` 已经是 `PATH` 上的可执行文件时，才可以写成 `"command": "tau", "args": ["--mode", "acp"]`。模型的密钥来自 `~/.tau/models.json` 或环境变量，`tau` 不向编辑器提供登录方式（`authMethods` 为空）。

### 会话在哪里运行

和 TUI 一样：有 [常驻服务](daemon.md) 在运行就连上它，没有时先在后台启动一个。这样编辑器、终端和手机看到的是同一批会话，可以在编辑器里接着终端里的会话做下去。

以下情况会话在 `tau --mode acp` 自己的进程里运行，不与其他客户端共享，编辑器关闭连接时会话随之结束：

| 情况 | 标准错误（编辑器的 Agent 日志）里有没有说明 |
|---|---|
| 带了 `--no-daemon` | 没有 |
| 设置 `daemon.autoStart` 为 `false`，并且当前没有服务在运行 | 没有 |
| 带了常驻服务启动时就已固定的选项（`--base-url`、`--extension`、`--no-mcp` 等，完整列表见 [常驻服务](daemon.md#哪些情况不使用常驻服务)） | 这时正好有服务在运行才有：`Running without the resident server: --extension is set when the server starts.` |
| 在 Windows 的管理员终端里运行 | 有：`Running as administrator: the resident server is not used (start tau in a terminal without it).` |
| 正在运行的服务无法用当前版本的协议通信 | 有：`Running without the resident server: <原因>.` 后面提示 `tau serve restart` |
| 后台服务没能启动 | 有：`Could not start the resident server (<原因>).` |

`daemon.autoStart: false` 只阻止自动启动：已经有服务在运行时，`tau --mode acp` 照样连上它。要确保不使用常驻服务，带 `--no-daemon`。

连上常驻服务时，会话用的是服务的配置和环境变量，不是编辑器启动 `tau` 时的。只有两样东西从 `tau --mode acp` 这一边带过去，在服务为它新开会话、或者从磁盘加载一个会话时生效：

- 模型：命令行的 `-m`，没有时取环境变量 `TAU_MODEL`。它会覆盖被加载的会话上次使用的模型。
- 权限档位：命令行的 `--permission-mode`，没有时取环境变量 `TAU_PERMISSION_MODE`。

接上一个已经在服务内存里的会话（例如终端里正开着的）时，这两项不改变它。其余规则见 [配置以服务启动时为准](daemon.md#配置以服务启动时为准)。

### 支持的方法

| 方法 | 行为 |
|---|---|
| `initialize` | 应答协议版本 `1` 和下面的能力声明；记下编辑器声明的 `elicitation.form`、`session.notices`、`session.compaction` 三项能力 |
| `session/new` | 在编辑器给的 `cwd` 开新会话（不给时用 `tau` 启动时的目录）。扩展、项目信任、会话存档目录和项目上下文都按这个目录确定。应答里有 `sessionId`、`modes` 和 `configOptions` |
| `session/list` | 列出 `cwd` 的会话，已经加载在内存里的（例如终端里正开着的）排在前面；不给 `cwd` 时列出各个目录最近的 50 个会话。每项有 `sessionId`、`cwd`，可能有 `title` 和 `updatedAt`。`title` 用会话名，没有名字时用第一句话的第一行（最多 80 个字符） |
| `session/load` | 接上一个会话，先把已有对话作为更新回放一遍，之后实时推送 |
| `session/resume` | 接上一个会话，不回放 |
| `session/close` | 编辑器离开这个会话。会话本身还在，其他客户端照常使用。编辑器还有没结束的 `session/prompt` 时，先按 `session/cancel` 处理 |
| `session/prompt` | 发一句话，等这一轮结束才应答。会话正在运行别的客户端发的一轮时，排在它后面 |
| `session/cancel` | 中止当前这一轮，不论是谁发的；编辑器自己排队的也一并取消。对一个 `session/prompt` 请求发 `$/cancel_request` 效果相同 |
| `session/set_config_option` | 改会话配置项（`configId`、`value`），见下。应答里是更新后的 `configOptions` |
| `session/set_mode` | 改权限档位（`modeId`），给只支持会话模式的旧客户端 |

`initialize` 应答里的能力声明：

```json
{
  "protocolVersion": 1,
  "agentCapabilities": {
    "loadSession": true,
    "promptCapabilities": { "image": true, "audio": false, "embeddedContext": true },
    "mcpCapabilities": { "http": true, "sse": false },
    "sessionCapabilities": { "list": {}, "resume": {}, "close": {} }
  },
  "authMethods": [],
  "agentInfo": { "name": "tau", "title": "tau", "version": "0.2.0" }
}
```

提示词里的文本、图片、内嵌资源（`resource`，只取其中的文字）和资源链接（`resource_link`，转成 `@路径` 形式的文件引用）都能接收。`session/prompt` 应答里的 `stopReason`：

| `stopReason` | 什么时候 |
|---|---|
| `end_turn` | 正常结束。斜杠命令处理完也是这个值 |
| `cancelled` | 被取消或中止 |
| `max_tokens` | 回复被长度上限截断 |
| `max_turn_requests` | 这一轮停在一次工具调用之后，没有等到模型的最终回复（例如达到了设置里 `maxTurnsPerPrompt` 的上限） |

模型请求出错时，应答是 JSON-RPC 错误（代码 `-32603`，消息是出错原因）。其他常见错误：`-32602` 的 `Unknown session <id>`（这个会话没有用 `session/new`、`session/load` 或 `session/resume` 打开过）、`Unknown mode: <值>`、`Unknown config option: <id>`；不认识的方法应答 `-32601`（`Method not found: <方法>`）；不是 JSON 对象的行应答 `-32700`。

**会话配置项**有三个：

| `id` | 内容 |
|---|---|
| `mode` | 权限档位，六个取值与 `--permission-mode` 相同 |
| `model` | 可选的模型。有扩展拒绝切换时应答 `-32603` |
| `thought_level` | 推理强度；`default` 表示模型的默认值 |

### 编辑器会收到什么

| 更新 | 来源 |
|---|---|
| `agent_message_chunk`、`agent_thought_chunk` | 模型的回复和推理文字 |
| `tool_call`、`tool_call_update` | 工具调用及其输出。调用先以 `pending` 状态出现，有输出时变成 `in_progress`，结束时是 `completed` 或 `failed`。`edit` 和 `write` 成功的结果以 diff 给出，其他工具给文字输出（运行中只带最后 4000 个字符，结束时最多 8000 个字符） |
| `plan` | 模型用 `todo_write` 写的待办列表 |
| `user_message_chunk` | 其他客户端（终端、手机）在这个会话里发的话；`session/load` 回放历史时也用它 |
| `available_commands_update` | 可用的斜杠命令。会话打开后发一次，扩展重新加载后再发 |
| `config_option_update`、`current_mode_update` | 模型、档位或推理强度变了（包括在别处改的） |
| `session_info_update` | 会话改了名字（`title`） |
| `notice` | 扩展的提示、重试和出错的说明（`severity` 是 `info`、`warning` 或 `error`，文字在 `title` 里）。编辑器声明了 `session.notices` 能力时才发，否则写到标准错误 |
| `compaction_update` | 上下文压缩的进度：`compactionId`、`status`（`in_progress`、`completed`、`failed`、`cancelled`），完成时带 `summary`，失败时可能带 `error`。编辑器声明了 `session.compaction` 能力时才发 |

工具调用的 `kind` 按工具名映射：

| 工具 | `kind` |
|---|---|
| `read`、`ls` | `read` |
| `grep`、`find`、`tool_search` | `search` |
| `edit`、`write` | `edit` |
| `bash`、`powershell` | `execute` |
| `web_fetch`、`web_search` | `fetch` |
| `todo_write`、`subagent` | `think` |
| 其他 | `other` |

斜杠命令里，`/compact`、`/model`、`/thinking`、`/mode`、`/name` 由 `tau` 直接处理，结果作为一段 `agent_message_chunk` 文字发回，`session/prompt` 以 `end_turn` 应答；扩展命令、技能、提示词模板和 MCP 提示词照常执行；不认识的按普通提示词发给模型。

### 审批和对话框

- **工具审批**通过 `session/request_permission` 发给编辑器，选项是允许一次（`optionId` 为 `allow_once`）、总是允许（`allow_always`，这次调用适用时才有，选项的名字说明它具体保存什么）、拒绝（`reject_once`）。编辑器回答别的内容或取消都算拒绝。同一个请求也会发给接着这个会话的终端和手机，谁先回答算谁的；别的客户端先回答了，编辑器的请求会以 `$/cancel_request` 撤回。“总是允许”的效果与终端里相同，见 [权限](permissions.md)。
- **对话框**（扩展的确认、选择、多选、输入、表单，项目信任问题，MCP 服务器要求填写的表单）：编辑器声明了 `elicitation.form` 能力时，转成 `elicitation/create` 表单（`mode` 为 `form`）；没有声明时，确认和单选借用 `session/request_permission`，其余按取消处理。
- **项目信任问题**是在会话打开途中问的，这时只有 `elicitation/create` 可用。编辑器没有声明 `elicitation.form` 时，这个问题按“不信任”处理，项目级的扩展、设置、技能和 MCP 服务器不加载。这个回答不记录下来，下次启动还会再问。遇到这种情况，先在终端里用 TUI 打开这个目录并回答信任问题（或者用 `/trust` 命令记下）。
- **MCP 服务器要求登录**时，编辑器收到一个“在浏览器里打开或拒绝”的选择，网页在会话所在的机器上打开。

### 文件、终端和 MCP 服务器

- **文件读写不经过编辑器。** 工具直接读写会话所在机器的磁盘，所以 `tau` 看不到编辑器里尚未保存的改动；`tau` 写文件后，编辑器会提示文件在外部被修改。改动仍然以 diff 推送给编辑器。
- **命令不在编辑器的终端里执行。** 命令在会话所在的机器上运行，输出作为工具结果上报。
- **编辑器配置的 MCP 服务器**（标准输入输出方式和 HTTP 方式）随会话启动，会话从内存卸载时停止；接上一个已经在运行的会话时不会重复启动。带 `--no-mcp` 时一个也不启动。

### 不支持的部分

- `tau` 不调用编辑器的 `fs/*` 和 `terminal/*` 方法，原因见上一节。
- `session/delete` 等上表以外的方法应答 `-32601`。
- `session/new` 等请求里的 `additionalDirectories` 被忽略。
- SSE 方式的 MCP 服务器被忽略，不报错。
- 提示词里的音频内容被忽略。
- `authenticate` 会应答但不做任何事。

## 排错

| 现象 | 原因和处理 |
|---|---|
| 标准输出里混进了不是 JSON 的行 | `tau` 自己只往标准输出写协议记录。检查是不是把标准错误合并进来了（`2>&1`） |
| 记录在字符串中间被切断 | 读取方按 U+2028 或 U+2029 断了行。改成只按 LF 切分 |
| `--mode json needs a prompt: -p <prompt>, or the prompt on stdin.` | 没有给提示词。在终端里直接运行时不读标准输入，要用 `-p` |
| `Unexpected argument: … (--mode json takes the prompt with -p or on stdin)` | 提示词写成了命令行上的词。改用 `-p "..."` 或标准输入 |
| JSON 模式下工具结果是 `Denied by policy: approval required (…), but no approval handler is available.` | 这次调用需要审批而没有人可问。用 `--permission-mode` 选一个不询问的档位，或者用 `--allowed-tools` 放行具体的调用，见 [权限](permissions.md) |
| RPC 模式下会话没有反应，命令都得不到应答 | 多半有一条 `extension_ui_request` 没有回答（包括启动时的项目信任问题，它不回答时后面的命令都在排队）。回一条 `extension_ui_response` |
| RPC 应答 `unsupported command: …` | 命令名拼错，或者是 `tau` 不支持的 pi 命令。`unsupported command: (missing type)` 表示这条命令没有 `type` 字段 |
| RPC 应答 `Failed to parse command: …` 或 `A command must be a JSON object` | 这一行不是合法的 JSON 对象。这两种应答的 `command` 是 `"parse"`，不带 `id` |
| RPC 应答里没有 `id` | 命令的 `id` 不是字符串。改成字符串，例如 `"id": "7"` |
| RPC 应答 `The agent is running: pass streamingBehavior "steer" or "followUp".` | 一轮还在运行时又发了 `prompt`。带上 `streamingBehavior`，或者等 `agent_settled` 事件之后再发 |
| RPC 应答 `No turn is running` | 没有一轮在运行时发了 `steer` 或 `follow_up`。改用 `prompt` |
| `@file arguments are not supported in --mode rpc.` | RPC 模式不接受 `@文件` 参数。图片用 `prompt` 命令的 `images` 发，文本文件的内容自己放进 `message` |
| `Unexpected argument: … (--mode rpc takes the prompt with -p or on stdin)` | RPC 模式的命令行上多了词。这个模式下提示词只能在启动后用 `prompt` 命令发；报错里说的 `-p` 和标准输入对它不适用 |
| `--worktree works with the TUI, the REPL, -p and --mode json.` | `--mode rpc` 和 `--mode acp` 不能和 `--worktree` 一起用 |
| `Error: --resume picks a session in the TUI. …` | 会话选择器只在 TUI 里有。改用 `--session <id、名字或路径>`，或 `-c` 接上最近的会话 |
| 编辑器报告找不到 `tau` 命令 | 编辑器配置里写了 shell 别名。改成 `node` 加入口文件的完整路径，见 [`--mode acp`](#--mode-acp接进编辑器) |
| 编辑器里看不到终端里的会话 | `tau --mode acp` 没有连上常驻服务。看编辑器的 Agent 日志里有没有一行说明原因，例如 `Running without the resident server: --extension is set when the server starts.`；带了 `--no-daemon`，或者设置了 `daemon.autoStart: false` 而没有服务在运行时，日志里没有说明，见 [会话在哪里运行](#会话在哪里运行) |
| 编辑器里新开的会话没有用服务的默认模型 | 编辑器启动 `tau` 的环境里设了 `TAU_MODEL`，或者参数里带了 `-m`，它会作为这个会话的模型发给常驻服务。去掉它即可 |
| 编辑器日志里出现 `Lost the connection to the resident server; reconnecting…` | 常驻服务停了或重启了。`tau` 会在 60 秒内不断重连并接回原来的会话；等待中的 `session/prompt` 以错误结束，重发即可 |

## 相关

- [常驻服务与 `tau/1` 协议](daemon.md)：多个客户端共享会话，以及自己写客户端
- [权限](permissions.md)：档位、规则，以及无人值守时怎样放行工具
- [安装与首次运行](install.md)：`-p`、模型配置、接着上次的会话
- [设置](settings.md)：`daemon.autoStart` 等选项
- [协议支持一览](../reference/protocols.md)：MCP、ACP 等协议各支持到什么程度
