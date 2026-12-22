# 排错

这一页按现象组织。每一条先说怎么确认原因，再说怎么解决。引号里的英文是 tau 实际打印的文字，可以直接用来搜索本页。

动手之前，下面三条命令都不会向模型发请求，可以先用来看清现状：

```bash
tau --version          # which version is running
tau --list-models      # the models tau can use from ~/.tau/models.json
tau serve status       # whether the resident server is running, and its version
```

在终端界面（TUI）里，`/diagnostics` 列出已加载的扩展、技能和提示词模板，以及它们的警告，`/session` 显示当前会话的文件和 id。

## 启动时报没有模型

| 打印的文字 | 原因 | 解决 |
|---|---|---|
| `No model configured. Describe your models once in ...` | 没有 `~/.tau/models.json`，也没有给出服务地址和模型名 | 设置 `TAU_BASE_URL` 和 `TAU_MODEL`，或者创建 `models.json`。见[安装与首次运行](install.md#配置模型) |
| `No model in ... has a usable API key, and no --base-url/--model was given.` | `models.json` 存在，但没有能用来启动的模型：每个模型的 `apiKey` 都取不到值；或者文件不合法、条目全被跳过（看上方的 `Warning:` 行）；或者命令行给了 `--api-key`、`--provider` 却没有给全服务地址和模型名 | `apiKey` 写成 `$NAME` 时，确认当前 shell 里 `NAME` 已导出；写成 `!command` 时，确认命令能在 15 秒内输出密钥。有 `Warning:` 行时先按它修正文件 |
| `--provider anthropic requires an API key (...)` | `anthropic`、`openai-responses`、`google` 三种协议必须有密钥 | 用 `-k`、对应厂商的环境变量，或者同时设置 `TAU_API_KEY` 和 `TAU_PROVIDER`。上方还有一行 `Not sending ...` 时，环境里的密钥和地址不是设在一处，按那一行说的设 |
| `Warning: ...models.json: invalid JSON (...)` | 文件不是合法的 JSON | 按括号里的位置修正。JSON 不允许注释和末尾多余的逗号 |
| `Warning: ...: "baseUrl" is required for openai-completions; skipped` | 这个模型没有服务地址，被跳过 | 在服务或模型上补 `baseUrl` |
| `Warning: ...: api "..." is not supported (...); skipped` | `api` 写了不支持的协议名 | 改成 `openai-completions`、`anthropic-messages`、`openai-responses`、`google-generative-ai` 之一 |
| `Model "..." exists on several providers; use provider/id.` | `-m` 给的 id 在多个服务下都有 | 写全名，例如 `-m deepseek/deepseek-chat` |

## 设置了环境变量或改了配置，但没有生效

按下面的顺序检查：

1. **`models.json` 优先于环境变量。** 只要 `~/.tau/models.json` 里有可用的模型，`TAU_BASE_URL`、`TAU_API_KEY` 和 `TAU_MODEL` 就不起作用。要指定模型用 `-m`，见[安装与首次运行](install.md#启动时用哪个模型)。要临时用别的端点，在命令行上给 `--base-url`、`--api-key` 或 `--provider`。
2. **`TAU_BASE_URL` 和 `TAU_API_KEY` 只对一种协议生效。** 它们属于 `TAU_PROVIDER` 指定的协议，没设 `TAU_PROVIDER` 时是 `openai`。用 `--provider anthropic` 启动而只设了 `TAU_API_KEY`，这个密钥不会被使用。另外，密钥只发给和它设在一处的地址（见[安装与首次运行](install.md#用环境变量或参数指定一个端点)），环境里的密钥因此没被使用时，启动时打印一行 `Not sending ...`。
3. **变量的值不合法时会被忽略，并打印一行 `Ignoring ...`。** 例如 `Ignoring TAU_PROVIDER="claude" (expected one of: ...)`、`Ignoring TAU_STALL_TIMEOUT_MS="120s" (expected a whole number >= 0)`。留意启动时的输出。
4. **常驻服务（daemon）还在用它启动时的配置。** 终端界面默认连接后台的常驻服务，会话在服务进程里运行，而不是在你眼前这个终端的进程里。服务在自己启动时读取 `models.json`、密钥和环境变量，以及全局设置里的 `defaultModel`、`defaultProvider`、`defaultThinkingLevel`、`httpProxy`、`httpIdleTimeoutMs`、`worktree` 和 `daemon.remote.listen`。之后你在终端里改环境变量对它没有影响，模型运行的命令看到的也是服务启动时的环境变量。改了这些之后运行 `tau serve restart`。其余设置不需要重启服务：它们在打开会话时读取，多数在运行 `/reload` 时也会重读，每个键的生效时机见[设置](settings.md#改了之后什么时候生效)。想确认是不是这个原因，加 `--no-daemon` 再试一次。
5. **项目里的配置没有被信任。** 见下文“项目里的配置、技能或 MCP 服务器没有加载”。

## 设置文件不生效，或者写不进去

`settings.json` 写错的地方不采用，打开会话和 `/reload` 时各提示一行，以 `settings:` 开头：

- **整份文件不是合法的 JSON** 时，它被当作空文件。JSON 不允许注释和末尾多余的逗号。提示 `<文件>: not valid JSON (...); none of its settings are in force`。
- **某个键的类型或取值不对** 时，只有这个键被忽略，提示里写明应该是什么。键名拼错不会提示，对照[设置](settings.md)里的键表检查。
- **有些键只认全局设置** `~/.tau/settings.json`，写在项目设置里不起作用，例如 `defaultModel`、`httpProxy`、`worktree`、`daemon`。
- **项目设置** `.tau/settings.json` 只在受信任的项目里读取。其中的 `permissions.deny` 和 `permissions.ask` 规则是例外，它们在不受信任的项目里也生效。

文件不合法时，会改写设置的操作（`/settings`、`/statusline off`、`tau serve remote on` 等）不写入，报错说明是哪个文件、哪里不对（`<文件> is not valid JSON (...); fix it first. Nothing was written.`），文件保持原样。先修好文件再操作。手工编辑 `settings.json` 后可以这样确认它能被解析：

```bash
node -e "JSON.parse(require(\"fs\").readFileSync(process.argv[1], \"utf8\"))" ~/.tau/settings.json
```

## 连不上模型

请求失败时，tau 先判断这次失败是不是暂时的。连接失败、超时、`429`、`500`、`502`、`503`、`504`、`overloaded` 这类属于暂时的失败，默认自动重试 3 次，间隔从 2 秒起按指数增长，界面上显示 `Retrying in 2s (1/3): ...`，重试用完后才报错。其余的失败（例如 `HTTP 400`、`401`、`403`、`404`）不重试，直接报错。

| 报错 | 原因 | 解决 |
|---|---|---|
| `Network request failed: ...` | 没有连上服务：地址写错、DNS 解析失败、需要代理、服务没有启动 | 核对服务地址；本地服务先确认它在运行；需要代理见下一条 |
| `HTTP 404: ...` | 地址连上了但路径不对 | `openai` 协议下 tau 请求的是 `<服务地址>/chat/completions`，所以服务地址通常要带上 `/v1`，例如 `https://api.deepseek.com/v1`。也可能是模型名写错 |
| `Waiting for response headers timed out: no data for 120000ms`，或 `Response stream timed out: no data for 120000ms` | 服务在 120 秒内没有发来任何数据 | 模型本身就慢时，用 `TAU_STALL_TIMEOUT_MS` 调大这个时限（毫秒），设为 `0` 关闭检查 |
| `Stream ended without finish_reason` | 服务的流式回复结束时没有给出结束原因 | 这类服务设置 `TAU_SUPPORTS_FINISH_REASON=0` |

**代理。** tau 的所有网络请求（模型、`web_fetch`、MCP、OAuth 登录）都遵守 `HTTP_PROXY`、`HTTPS_PROXY` 和 `NO_PROXY`。也可以在 `~/.tau/settings.json` 里写 `"httpProxy": "http://127.0.0.1:7890"`，它在这两个环境变量没有设置时充当默认值。本地服务（如 `http://localhost:11434`）被代理拦住时，把它加进 `NO_PROXY`。

**调整重试。** `TAU_MAX_RETRIES` 设置重试次数（`0` 关闭），`TAU_RETRY_BASE_DELAY_MS` 设置第一次重试前的等待时间。

## 401 或 403

报错形如 `HTTP 401: ...`，冒号后面是服务返回的原文（最多前 2000 个字符）。密钥无效、过期，或者发到了别的厂商的地址。这类错误不属于会自动重试的错误。

1. 确认 tau 实际用的是哪个密钥。使用 `models.json` 时是该服务 `apiKey` 字段解析出的值；否则是 `-k`，或者和服务地址设在一处的密钥变量（`TAU_BASE_URL` 配 `TAU_API_KEY`，`OPENAI_BASE_URL` 配 `OPENAI_API_KEY`，规则见[安装与首次运行](install.md#用环境变量或参数指定一个端点)）。
2. 确认密钥和服务地址属于同一家。环境里的密钥和地址不是设在一处时，tau 不发这个密钥，启动时打印一行 `Not sending ...`。例如设了 `TAU_BASE_URL` 和 `OPENAI_API_KEY`、没设 `TAU_API_KEY`，请求不带密钥，服务多半返回 401。
3. 403 也可能是这个密钥没有访问该模型的权限，或者服务按地区、按 IP 限制了访问。以服务返回的原文为准。

## 429 或服务繁忙

`HTTP 429`、`HTTP 503`、`overloaded`、`rate limit` 这类错误是暂时的，tau 会自动重试；服务在响应头里要求等待多久，tau 就等多久。几种情况例外：

- 服务返回的文字表明是额度或余额问题（例如 `insufficient_quota`、`quota exceeded`、`billing`）时不重试，因为等待没有用。需要充值或更换密钥。
- 服务要求等待的时间超过上限（默认 60 秒，设置里的 `retry.maxAgentDelayMs`）时不再等待，这次请求按失败处理，稍后再试。此前已经重试过时，结束提示里会写 `Server requested ...s retry delay (max: ...s)`；第一次失败就超限时，看到的是服务原来的报错。

经常遇到限流时，可以配置一个备用模型。重试用完后，tau 在同时满足下面的条件时换到它继续：这一轮还没有收到模型的任何输出；失败属于限流、过载、网络、密钥、额度这几类之一（可用设置里的 `fallback.on` 收窄）。

```bash
tau --fallback-model deepseek/deepseek-chat
```

备用模型必须是 `models.json` 里的模型。也可以在[设置](settings.md)里用 `fallbackModels` 固定下来。

## 回复中途出错

| 报错 | 原因 | 解决 |
|---|---|---|
| `Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.` | 对话超出了模型的上下文窗口，自动压缩一次之后仍然放不下 | 用 `/compact` 手动压缩、`/new` 开新会话，或换上下文更大的模型。确认 `models.json` 里的 `contextWindow`（或 `-w`）与模型的实际窗口一致：没有这个值，tau 无法在接近上限前提前压缩 |
| 发送图片后服务报错 | 模型不接受图片 | 在 `models.json` 里把该模型的 `input` 写成 `["text"]`；用环境变量配置的端点设 `TAU_INPUT=text`。之后图片会以占位文字发送，tau 会提示 `The current model does not take images: they are sent as a placeholder.` |
| `/compact` 或自动压缩时服务报输出上限的参数不被接受 | 一些模型要求用 `max_completion_tokens` 而不是 `max_tokens` | 设置 `TAU_MAX_TOKENS_FIELD=max_completion_tokens` |
| Anthropic 协议下较老的模型拒绝推理参数 | tau 默认发送自适应推理的参数 | 设置 `TAU_ANTHROPIC_THINKING=budget` |
| Anthropic 协议下回复总是被截断 | 这个协议必须在请求里带上输出上限。没有配置时，tau 对 Claude 3.7 和 Claude 4 及之后的模型用 32000 个 token，对其余模型用 8192 个 | 用 `TAU_MAX_TOKENS` 调大，或在 `models.json` 里给模型写 `maxTokens` |

## 模型不调用工具

现象是模型只用文字描述它“将要”做什么，或者把工具调用写成一段 JSON 文字，但没有任何工具真的运行。

1. **确认工具是开着的。** 在终端界面里运行 `/tools` 查看哪些工具处于启用状态。启动时的 `--no-tools`、`--tools <list>`，以及设置里的 `defaultTools` 都会减少工具。权限档位 `read-only` 下，内置工具里只有只读的（`read`、`grep`、`find`、`ls`），没有写文件和运行命令的工具。以 `read-only` 启动之后，用 `/mode` 换到别的档位只改变审批的规则，不会把这些工具加回当前会话；需要它们时，用别的 `--permission-mode` 重新启动。
2. **模型或服务不支持原生的工具调用。** 一些本地模型和转发服务不支持。让 tau 改用提示词约定的格式：在 `models.json` 里给这个模型写 `"toolCalling": "prompt"`；用环境变量配置的端点设 `TAU_TOOL_SHIM=1`。此时工具列表和调用格式写进系统提示词，模型在回复里用特定的代码块发起调用。
3. **模型能力不足。** 换一个更擅长工具调用的模型对比一下。

## 工具调用被拒绝

先分清两种情况。模型手里根本没有某个工具（`/tools` 里看不到）属于上一节，改权限规则没有用。工具在、但某次调用没有被执行，才是本节的情况：被拒绝的调用会把原因作为工具结果交给模型，文字以 `Denied by policy:` 开头。

| 文字 | 含义 | 解决 |
|---|---|---|
| `Denied by policy: approval required (...), but no approval handler is available.` | 这次调用需要你批准，但当前没有人可以问：标准输入不是终端（管道、CI） | 用 `--permission-mode` 选一个不需要询问的档位，或者用 `--allowed-tools` 事先放行具体的命令，例如 `--allowed-tools "Bash(npm test *)"` |
| `Denied by policy: approval declined (...)` | 你在审批时选择了拒绝 | — |
| `Denied by policy: approval cancelled (...)` | 审批还在等待时这一轮被中断了 | — |
| `Denied by policy: approval required (...), and ci mode never asks` | `ci` 档位不询问，凡是需要询问的一律拒绝 | 换档位，或者为这类调用加允许规则 |
| `Denied by policy: medium-risk tool call in read-only mode` | 档位是 `read-only`，这次调用不是只读的 | 用 `/mode` 换档位。如果是以 `read-only` 启动的，写文件和运行命令的工具并不存在，见上一节 |
| `Denied by policy: <规则> (deny rule in <文件>)` | 命中了一条拒绝规则 | 运行 `/permissions` 查看或删除这条规则 |

档位的含义、规则的写法和受保护的路径见[权限](permissions.md)。[钩子](hooks.md)也可以拒绝调用，那时原因是钩子自己给出的文字。想知道某次调用为什么被放行或拒绝，用 `tau audit` 查看记录，见[审计](audit.md)。

## MCP 服务器连不上

在会话里，连不上的服务器会显示一条 `MCP server "x" unavailable: <原因>`，`/mcp` 列出每个服务器的状态。原因在服务器那边时（服务没有启动、刚完成登录、网络恢复了），修好后运行 `/mcp reconnect x` 重新连接。如果改的是 `mcp.json`，要运行 `/reload` 让 tau 重新读取配置：`/mcp reconnect` 用的仍是已经读进来的旧配置。两种情况都不需要重启 tau。

也可以在终端里检查配置和连接，这条命令会逐个连接服务器并报告工具数量或错误：

```bash
tau mcp list --check
```

`--check` 不使用 OAuth 登录得到的令牌，所以配置了 `"auth": "oauth"` 的服务器在这里会显示失败。这类服务器以会话里 `/mcp` 的状态为准。

| 现象 | 原因 | 解决 |
|---|---|---|
| `No MCP servers. Add them to ...` | 没有读到任何服务器 | 确认文件是 `~/.tau/mcp.json`，顶层是 `{ "mcpServers": { ... } }` |
| `server "x" needs "command" or "url"` | 这个服务器既没有 `command` 也没有 `url`，被跳过 | 补上其中一个 |
| `server "x" skipped: ${cred:x} has no value` | 配置引用的凭据不在凭据库里 | 运行 `tau credentials set x` |
| `.../.tau/mcp.json: ignored, the directory is not trusted` | 项目的 `.tau/mcp.json` 只在受信任的项目里读取 | 在终端界面里运行 `/trust`，再 `/reload` |
| `credentials can only be used in ~/.tau/mcp.json`，或 `auth is only allowed in ~/.tau/mcp.json` | 项目文件里的服务器不能引用凭据，也不能配置登录 | 把这个服务器移到 `~/.tau/mcp.json` |
| 本机（stdio）服务器报 `spawn ... ENOENT` | 找不到要启动的程序 | `command` 只写程序名或完整路径，参数放进 `args`；程序要在 `PATH` 里 |
| `... unavailable: MCP OAuth authorization requires user interaction` | 还没有登录，或者登录已经失效 | 运行 `tau mcp login x` |
| `MCP servers are still connecting; their tools become available once connected.` | 服务器还在连接，它们的工具暂时不可用 | 稍等，或用 `/mcp` 查看进度 |
| MCP 工具每次调用都要审批 | 来自 MCP 服务器的工具默认需要询问 | 在 `~/.tau/mcp.json` 里用 `toolRisk` 把只读的工具标成 `low`，或者写一条允许规则，见[权限](permissions.md) |

排查其他问题时可以加 `--no-mcp` 暂时不加载任何 MCP 服务器。配置的完整说明见[连接器](connectors.md)。

## 项目里的配置、技能或 MCP 服务器没有加载

项目目录下 `.tau/` 里的扩展、设置、钩子、MCP 服务器、技能和提示词模板，只在你确认信任这个目录之后才加载。例外是项目设置里的 `permissions.deny` 和 `permissions.ask` 规则：它们在不受信任的项目里也生效，可能正是某次调用被拒绝或被询问的原因，用 `/permissions` 查看。

- 启动时打印 `Ignored ...: directory not trusted.` 或 `Skipped N project extension(s): directory not trusted.`，说明这个目录没有被信任。标准输入不是终端时没有人回答信任问题，也按不信任处理。
- 在终端界面里运行 `/trust` 选择信任，再运行 `/reload`。
- 信任按启动时的工作目录记录在 `~/.tau/trust.json`。在子目录里启动 tau 是另一条记录，而且那里读不到项目根目录的 `.tau/`。
- 这些资源的内容变化后，tau 会重新询问一次。
- 启动时回答“不信任”只管这一次，不会记下来，下次启动还会再问。从编辑器（`--mode acp`）或别的客户端打开、而那个客户端无法显示信任问题时也一样：这次按不信任处理，下次再问。想一直不信任，用 `/trust` 记下。
- `~/.tau/trust.json` 不是合法的 JSON 时，tau 不改写它，启动时打印一行 `... could not be read (...)`：这次的信任决定只在进程结束前有效，常驻服务也不知道它。修好或删掉这个文件后才能记下。

`AGENTS.md` 和 `CLAUDE.md` 不受信任限制。它们没有生效时，检查是否加了 `-nc`，以及文件是否在当前工作目录或其上级目录里。详见[技能与指令文件](skills.md)。

## 会话恢复不了

| 现象 | 原因 | 解决 |
|---|---|---|
| `tau -c` 开始了一个新会话 | 会话按启动时的工作目录归档，当前目录下没有会话 | 回到当初启动 tau 的目录再运行。在 `--worktree` 里进行的会话属于 worktree 的目录 |
| `Error: no session matches "..."` | `--session` 给的既不是存在的文件，也不是当前目录某个会话的 id 或名字 | 给出会话文件的完整路径。会话文件在 `~/.tau/sessions/` 下以工作目录命名的子目录里 |
| `Error: several sessions match "..."; use a longer id or the file path.` | 给的 id 前缀或名字对应多个会话 | 写更长的 id，或者给文件路径 |
| `Error: --resume cannot be combined with ...` | `-r` 不能与 `-c`、`--session`、`--no-session` 同时使用 | 只保留一个 |
| `Error: --resume picks a session in the TUI. ...` | `-r` 需要终端界面来显示列表，当前是 `-p`、`--repl` 或某种 `--mode` | 改用 `--session <id>` 或 `-c` |
| `No active session (--no-session).` | 用 `--no-session` 启动后，`/name`、`/fork` 等需要会话文件的命令不可用 | 去掉 `--no-session` |
| `Invalid session file ...` | 会话文件损坏或被手工改坏了，报错里写明了文件和出问题的位置 | 会话文件是每行一个 JSON 对象的文本文件。无法修复时不带 `-c` 启动，开始一个新会话；其他会话不受影响 |
| 以前的会话在列表里找不到 | 用过 `--session-dir` 或设置里的 `sessionDir`，会话存在别处 | 用同样的 `--session-dir` 启动 |
| `Lost the connection to the resident server; the session is saved: ...` | 常驻服务停止或重启了，终端界面没能重新连上 | 会话已保存，运行 `tau -c` 继续 |

## 界面显示不正常

| 现象 | 解决 |
|---|---|
| 屏幕上有残留的字符或边框 | 按 Ctrl+L 重画 |
| 全屏界面下不能用终端自己的回滚和选择 | 全屏界面自己处理滚动和鼠标：滚轮或 PgUp/PgDn 滚动，拖动选择并复制，Ctrl+F 搜索。想用终端原生的回滚区，加 `--inline`，或设 `TAU_TUI_MODE=inline`，或在 `/settings` 的 `Screen` 一项里切换 |
| Shift+Enter 直接发送了，没有换行 | 终端没有把 Shift+Enter 和 Enter 区分开。改用 Ctrl+J，或者在行尾输入 `\` 再按 Enter |
| 修饰键组合（如 Shift+Enter、Ctrl+方向键）不正常 | tau 启动时会请求终端开启增强的按键上报：Windows Terminal 里是 win32-input-mode，其他终端里是 kitty 键盘协议。终端对它的支持不完整时，设置 `TAU_KEYBOARD=legacy` 不发这个请求 |
| 在 tmux 里 Ctrl+B 没有反应 | Ctrl+B 是 tmux 的前缀键，连按两次才会传给 tau |
| 终端界面在你的终端里无法正常使用 | 加 `--repl` 改用按行读写的界面 |
| `--tui requires a TTY stdin/stdout` | 标准输入或输出被重定向了。去掉 `--tui`，或改用 `-p` |
| 不想要完成通知或终端标题变化 | 在设置里写 `"tui": { "notify": "off", "title": false }`，见[设置](settings.md) |

## 常驻服务

终端界面和 `--mode acp` 默认连接后台的常驻服务，没有运行时会自动启动它。启动时界面顶部的提示说明了当前的情况：

| 提示 | 含义 |
|---|---|
| `Started the resident server in the background (...)` | 这次启动了常驻服务 |
| `Resident server v... ≠ tau v... · tau serve restart` | 常驻服务是另一个版本的 tau 启动的。运行 `tau serve restart` |
| `Running without the resident server: ... is set when the server starts.` | 这次给的某个参数（如 `--base-url`、`--tools`、`--add-dir`）属于服务启动时才能定的配置，所以这次会话在当前进程里运行 |
| `Running as administrator: the resident server is not used (...)` | Windows 上以管理员身份运行的终端不使用常驻服务 |
| `Could not start the resident server (...)` | 启动失败，会话在当前进程里运行。括号里是原因，常驻服务自己的日志在 `~/.tau/daemon/serve.log` |
| `tau serve did not start`，后面跟着几行日志 | 服务一启动就退出了，或者 15 秒内没有应答。常见原因是没有可用的模型，日志里会有 `No model in ... has a usable API key` |
| `Lost the connection to the resident server; reconnecting…` | 常驻服务停止或重启了。终端界面在 60 秒内自动重连；超时后退出，会话已保存，用 `tau -c` 继续 |
| 退出时提示 `The session is still running in the resident server` | 正常。这一轮在服务里继续运行，用 `tau -c` 或 `/resume` 接回 |

哪些配置在服务启动时就定下来、改了之后要 `tau serve restart`，见上文“设置了环境变量或改了配置，但没有生效”的第 4 条。

不想使用常驻服务时，每次加 `--no-daemon`。设置里的 `"daemon": { "autoStart": false }` 只是让 tau 不再自动启动它：服务已经在运行时，终端界面仍然会连上去。`tau serve stop` 停止它。

从手机等远程设备连接时：

| 现象 | 解决 |
|---|---|
| `The resident server is not running (tau serve start)`，或 `Remote access is off (tau serve remote on)` | `tau serve pair`、`devices`、`revoke` 需要服务在运行并且已经打开远程访问 |
| `Remote access did not start (see serve.log)` | 远程端口没有监听成功，例如端口被占用。换一个端口：`tau serve remote on --listen ws://HOST:PORT` |
| 页面显示 `tau's web client is not built here` | 从源码运行时要先在仓库里执行 `npm run build:web` |
| `Wrong pairing code`，或 `No pairing code is waiting (tau serve pair)` | 配对码输错、已过期（10 分钟）、已经用过，或者输错满 5 次。重新运行 `tau serve pair` |

更多内容见[常驻服务](daemon.md)。

## Windows

- **`bash` 工具用的是 Git Bash。** tau 在常见的安装位置和 `PATH` 里寻找 Git for Windows 的 `bash.exe`。找不到时命令交给 `cmd.exe` 执行，按 bash 语法写的命令在那里通常无法运行。安装 Git for Windows；装在非常规位置时用环境变量 `TAU_GIT_BASH` 指向 `bash.exe`，或在设置里写 `shellPath`。`WindowsApps` 目录里那个启动 WSL 的 `bash.exe` 不会被使用。
- **`Custom shell path not found: ...`**：设置里的 `shellPath` 指向了不存在的文件。
- **PowerShell。** 系统里装有 PowerShell 时，模型另有一个 `powershell` 工具可用。
- **配置目录是哪一个。** tau 的配置在 `~/.tau/` 下。环境变量 `HOME` 有值时 `~` 取它，否则取系统的用户目录（`%USERPROFILE%`）。如果你在某个 shell 里把 `HOME` 设成了别的目录，从那个 shell 启动的 tau 读写的是另一套配置和会话。
- **以管理员身份运行的终端**不使用常驻服务，见上一节。
- **Shift+Enter 换行**在 Windows Terminal 里可用；在其他终端里不行时用 Ctrl+J。

## 各功能自己的排错

下面这些页面的末尾各有一节“排错”，列出该功能特有的报错：

- [设置](settings.md#排错)、[权限](permissions.md#排错)、[钩子](hooks.md#排错)
- [连接器](connectors.md#排错)、[语言服务器](lsp.md#排错)
- [技能与指令文件](skills.md#排错)、[记忆](memory.md#排错)
- [子代理](subagents.md#排错)、[worktree](worktrees.md#排错)
- [自定义状态栏](statusline.md#排错)、[审计日志](audit.md#排错)
- [程序化驱动](automation.md#排错)、[常驻服务](daemon.md#排错)

## 相关

- [安装与首次运行](install.md)
- [设置](settings.md)
- [权限](permissions.md)
- [连接器](connectors.md)
- [审计](audit.md)：查看 tau 运行过哪些工具、每次审批是怎么决定的
