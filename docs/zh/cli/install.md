# 安装与首次运行

这一页带你把 `tau` 命令跑起来：准备环境、从源码启动、配好模型、完成第一次对话，以及界面里最常用的操作。

```bash
git clone https://github.com/yophon/tau.git
cd tau
npm ci --ignore-scripts

export TAU_BASE_URL=https://api.deepseek.com/v1
export TAU_API_KEY=sk-...
export TAU_MODEL=deepseek-chat
npm run tau
```

上面用的是一个 OpenAI 兼容端点。换成别的服务时改这三个变量即可，其他协议见下文“配置模型”。

本页的命令按 bash 写（macOS、Linux，以及 Windows 上的 Git Bash）。在 PowerShell 里，设置环境变量的写法是：

```powershell
$env:TAU_BASE_URL = "https://api.deepseek.com/v1"
$env:TAU_API_KEY = "sk-..."
$env:TAU_MODEL = "deepseek-chat"
```

## 需要什么

- Node.js 22.19 或更高版本。tau 直接运行 TypeScript 源码，不需要构建。
- git。克隆仓库要用；`--worktree`、`/diff` 等功能也依赖它。
- Windows 上建议安装 Git for Windows。`bash` 工具在 Windows 上使用其中的 Git Bash，找不到时退回 `cmd.exe`。

## 从源码运行

npm 上的 `@yophon/tau-cli` 是较早发布的版本，落后于仓库。本文档描述的是仓库里的当前版本，所以请从源码运行：

```bash
git clone https://github.com/yophon/tau.git
cd tau
npm ci --ignore-scripts
npm run tau -- --version
```

`npm run tau` 把 `--` 之后的参数原样传给 `tau`，例如 `npm run tau -- --help` 打印全部参数。

`npm run tau` 总是把仓库根目录当作工作目录。要让 tau 在别的项目里工作，进入那个项目的目录，直接用 Node 运行入口文件。下面假定仓库克隆在 `~/code/tau`，请换成你实际的路径：

```bash
cd ~/code/my-project
node --disable-warning=ExperimentalWarning ~/code/tau/packages/cli/src/main.ts
```

可以给这条命令起一个别名，写进 shell 的启动文件（如 `~/.bashrc`）后每次打开终端都可用。本文档其余部分把它写作 `tau`：

```bash
alias tau='node --disable-warning=ExperimentalWarning ~/code/tau/packages/cli/src/main.ts'
```

PowerShell 里用函数代替别名，写进 `$PROFILE` 指向的文件：

```powershell
function tau { node --disable-warning=ExperimentalWarning C:\code\tau\packages\cli\src\main.ts @args }
```

别名和函数只在 shell 里有效。别的程序（编辑器、脚本里的子进程）要启动 tau 时，直接写上面那条完整的 `node` 命令。

## 配置模型

tau 不内置任何模型和密钥，你需要告诉它用哪个服务。有两种方式：环境变量（或命令行参数）指定一个端点，或者在 `~/.tau/models.json` 里一次描述多个模型。

### 用环境变量或参数指定一个端点

| 命令行参数 | 环境变量 | 含义 |
|---|---|---|
| `-b`, `--base-url <url>` | `TAU_BASE_URL` | 服务地址 |
| `-k`, `--api-key <key>` | `TAU_API_KEY` | 密钥 |
| `-m`, `--model <model>` | `TAU_MODEL` | 模型名 |
| `--provider <name>` | `TAU_PROVIDER` | 协议，见下表，默认 `openai` |

`--provider` 选的是和服务通信的协议，不是厂商。DeepSeek、Ollama 这类兼容 OpenAI 接口的服务都用默认的 `openai`，不需要写 `--provider`。

tau 支持四种协议：

| `--provider` | 协议 | 必须提供 | 厂商专用的环境变量 |
|---|---|---|---|
| `openai`（默认） | OpenAI Chat Completions，以及兼容它的服务 | 服务地址、模型名。密钥可以省略（本地服务通常不需要） | `OPENAI_BASE_URL`、`OPENAI_API_KEY` |
| `anthropic` | Anthropic Messages API | 密钥、模型名。服务地址默认是官方地址 | `ANTHROPIC_BASE_URL`、`ANTHROPIC_API_KEY` |
| `openai-responses` | OpenAI Responses API | 密钥、模型名。服务地址默认是官方地址 | `OPENAI_BASE_URL`、`OPENAI_API_KEY` |
| `google` | Gemini API | 密钥、模型名。服务地址默认是官方地址 | `GEMINI_API_KEY` |

服务地址的取值顺序是：命令行参数，然后 `TAU_BASE_URL`，最后是厂商专用的变量。密钥只发给和它设在同一处的地址：

- `--base-url` 给的地址用 `--api-key`；没给 `--api-key` 时，如果 `TAU_BASE_URL` 没设或者和 `--base-url` 相同，用 `TAU_API_KEY`。
- `TAU_BASE_URL` 用 `--api-key` 或 `TAU_API_KEY`。
- `OPENAI_BASE_URL`、`ANTHROPIC_BASE_URL` 用 `--api-key` 或同一厂商的密钥变量。
- 没给地址、用官方地址时，用 `--api-key`、同一厂商的密钥变量，或者 `TAU_PROVIDER` 指定这个协议时的 `TAU_API_KEY`。

环境里有密钥、但它和地址不是设在一处而没有被使用时，启动时会打印一行 `Not sending ... to the ... endpoint`，说明该设哪个变量或者用 `--api-key`。例如设了 `TAU_BASE_URL` 和 `OPENAI_API_KEY`、没设 `TAU_API_KEY`，请求不带密钥。

`TAU_BASE_URL` 和 `TAU_API_KEY` 只对 `TAU_PROVIDER` 指定的那个协议生效（没设 `TAU_PROVIDER` 时是 `openai`）。这样做是为了不把一家的密钥发到另一家的地址。例如环境里设了 `TAU_API_KEY`，又用 `--provider anthropic` 启动，那么 `TAU_API_KEY` 不会被使用，要么同时设 `TAU_PROVIDER=anthropic`，要么改用 `ANTHROPIC_API_KEY`。

```bash
# Anthropic
export ANTHROPIC_API_KEY=sk-ant-...
tau --provider anthropic -m <model-id>

# Gemini
export GEMINI_API_KEY=...
tau --provider google -m <model-id>
```

### 用 `models.json` 描述多个模型

把常用的服务和模型写进 `~/.tau/models.json`，之后就可以用 `-m` 和界面里的 `/model` 在它们之间切换，切换时地址、密钥和协议一起换。

```json
{
  "providers": {
    "deepseek": {
      "baseUrl": "https://api.deepseek.com/v1",
      "api": "openai-completions",
      "apiKey": "$DEEPSEEK_API_KEY",
      "models": [{ "id": "deepseek-chat", "contextWindow": 128000 }]
    },
    "anthropic": {
      "api": "anthropic-messages",
      "apiKey": "$ANTHROPIC_API_KEY",
      "models": [{ "id": "<model-id>", "contextWindow": 200000, "input": ["text", "image"], "reasoning": true }]
    }
  }
}
```

`providers` 下的每个键是你给这个服务起的名字。模型的全名是 `服务名/模型id`，例如 `deepseek/deepseek-chat`；模型 id 在所有服务里唯一时可以只写 id。服务名和上一节的 `--provider` 不是一回事：`--provider` 只能取那四个协议名，服务名由你随便起，它用哪种协议由 `api` 字段决定。

文件的格式与 pi 的 `models.json` 相同，已有的文件可以直接复制过来。tau 只读取下面列出的字段，其余字段被忽略；`api` 不在支持范围内的模型会被跳过并给出警告。

服务一级的字段：

| 字段 | 含义 |
|---|---|
| `api` | 协议：`openai-completions`（默认）、`anthropic-messages`、`openai-responses`、`google-generative-ai` |
| `baseUrl` | 服务地址。`openai-completions` 必填，其余协议省略时用官方地址 |
| `apiKey` | 密钥的来源，写法见下。本地服务不需要密钥时省略这个字段 |
| `headers` | 每次请求附带的请求头，值的写法与 `apiKey` 相同 |
| `models` | 模型列表，至少一项 |

模型一级的字段：

| 字段 | 含义 |
|---|---|
| `id` | 模型名，必填 |
| `name` | 显示用的名字 |
| `contextWindow` | 上下文窗口的大小（token 数）。知道窗口大小后，tau 才会在对话接近上限时自动压缩。不用 `models.json` 时可以用 `-w` 或 `TAU_CONTEXT_WINDOW` 指定 |
| `maxTokens` | 模型的输出上限。`anthropic-messages`、`openai-responses`、`google-generative-ai` 三种协议下，它作为每次回复的输出上限发给服务。`openai-completions` 下普通的对话请求不带输出上限，这个值只用在压缩对话时的摘要请求上 |
| `input` | 模型接受的输入，`["text"]` 或 `["text", "image"]`。省略时按只接受文字处理 |
| `reasoning` | 模型是否支持推理，默认 `false` |
| `cost` | 单价，美元每百万 token：`input`、`output`、`cacheRead`、`cacheWrite`。填了 `input` 和 `output` 后界面会显示费用 |
| `toolCalling` | `"prompt"` 表示模型不支持原生的工具调用，tau 改用提示词约定的格式让它调用工具。默认 `"native"` |
| `api`、`baseUrl` | 覆盖服务一级的同名字段 |
| `headers` | 与服务一级的 `headers` 合并。两边有同名的请求头时用模型一级的，服务一级的其他请求头保留 |

`apiKey` 和 `headers` 的值有四种写法：

| 写法 | 取值 |
|---|---|
| `$NAME` 或 `${NAME}` | 环境变量 `NAME` |
| `!command` | 运行这条命令，取它的标准输出。每个进程只运行一次 |
| `${cred:name}` | tau 凭据库里名为 `name` 的条目，见[连接器](connectors.md) |
| 其他 | 字面值 |

只读取 `~/.tau/models.json`，项目目录里的同名文件不会被读取：密钥发往哪个地址只由你自己的配置决定。

用 `tau --list-models` 列出当前可用的模型。一个模型“可用”是指它的 `apiKey` 能取到非空的值，或者它没有 `apiKey` 字段。没有 `apiKey` 只适合不需要密钥的 `openai-completions` 服务（例如本机的模型服务）。其余三种协议必须有密钥：这样的模型虽然会被列出，用它启动时会报 `--provider ... requires an API key`。

### 启动时用哪个模型

1. 命令行给了 `--base-url`、`--api-key` 或 `--provider` 中的任何一个：使用这些参数（缺的部分取环境变量）指定的端点，不从 `models.json` 里选模型。这个文件仍然会被读取，所以其中的警告照常打印，`apiKey` 里的 `!command` 也照常执行。
2. 否则，`models.json` 里有可用的模型，就从表里选：
   - 给了 `-m`，表里有这个模型：用它。
   - 给了 `-m`，表里没有这个模型：如果写成 `服务名/模型id` 而且表里有这个服务，就向这个服务请求这个 id；否则向默认模型所在的服务请求这个 id。这样可以使用服务支持、但你没有写进表里的模型，不过它没有表里的上下文窗口和单价。
   - 没给 `-m`：用[设置](settings.md)里的 `defaultModel`（可配合 `defaultProvider`）；没有设置或在表里找不到时，用表里第一个可用的模型。

   此时 `TAU_BASE_URL` 和 `TAU_API_KEY` 不起作用。`TAU_MODEL` 分两种情况：在 `--mode acp` 下，以及终端界面连着常驻服务时（终端界面的默认情况，见下文），它相当于 `-m`；会话在当前进程里运行时（`-p`、`--repl`、`--mode json`、`--mode rpc`，或终端界面加了 `--no-daemon`），它不起作用。
3. 否则，使用环境变量描述的端点。

## 第一次对话

在项目目录里运行 `tau`。在终端里它会打开终端界面（TUI）：上方是对话，下方是输入框。

1. 如果项目目录里有 `.tau/` 下的扩展、设置、技能等资源，tau 先问是否信任这个目录。回答“否”时这些资源不加载，其余功能照常；只有项目设置里的 `deny` 和 `ask` 权限规则例外，它们只会收紧权限，所以始终生效。详见[技能与指令文件](skills.md#项目信任)。
2. 输入一句话，按 Enter 发送。
3. 模型要运行命令或修改文件时，tau 会先征求你的同意。默认的权限档位是 `supervised`：读文件直接执行，写文件和运行命令要问。可以只放行这一次、让这个项目里同类的调用以后都放行，或者拒绝。档位和规则见[权限](permissions.md)。
4. 对话自动保存在 `~/.tau/sessions/` 下按工作目录划分的子目录里，之后可以接着聊。

默认情况下，终端界面会在后台启动一个常驻服务（daemon）来运行会话，这样关掉终端窗口后，正在进行的一轮可以继续跑完。加 `--no-daemon` 让会话只在当前进程里运行，详见[常驻服务](daemon.md)。

## 界面的基本操作

| 按键或输入 | 作用 |
|---|---|
| Enter | 发送。模型正在工作时发送的内容会插入当前这一轮 |
| Shift+Enter 或 Ctrl+J | 换行。行尾输入 `\` 再按 Enter 也会换行 |
| Tab | 补全命令、`@` 文件和路径。模型正在工作时：把输入排到这一轮结束后发送 |
| Esc | 中断模型当前的工作。空闲时清空输入框 |
| Ctrl+C | 中断；空闲时清空输入框；输入框为空时连按两次退出 |
| Ctrl+D | 输入框为空时退出。输入 `exit`、`quit` 或 `/quit` 也可以退出 |
| ↑ / ↓ | 在输入框的行间移动，到头后翻阅之前发过的内容 |
| Shift+Tab | 切换权限档位 |
| Ctrl+O | 展开或收起工具调用的详情 |
| Ctrl+T | 显示或隐藏模型的推理过程 |
| `?`（输入框为空时） | 显示全部快捷键 |
| `!command` | 直接运行一条 shell 命令，输出进入对话。`!!command` 的输出不进入对话 |

按键可以改：`/keybindings` 会在编辑器里打开 `~/.tau/keybindings.json`。

以 `/` 开头的输入是命令。输入 `/` 后会列出全部命令，常用的有：

| 命令 | 作用 |
|---|---|
| `/help` | 列出全部命令和快捷键 |
| `/model [model]` | 查看或切换模型 |
| `/thinking [level]` | 查看或设置推理强度 |
| `/mode [mode]` | 查看或切换权限档位 |
| `/new`（也可写 `/clear`） | 开始一个新会话，上下文清空 |
| `/resume [session]` | 切换到一个已保存的会话 |
| `/compact [instructions]` | 把较早的对话压缩成摘要，腾出上下文 |
| `/context` | 查看上下文窗口被什么占用 |
| `/usage` | 查看每一轮的 token 用量和费用 |
| `/diff` | 查看未提交的改动 |
| `/rewind` | 回到之前某条消息之前，可以恢复代码、对话或两者 |
| `/init` | 让模型为这个项目写一份 `AGENTS.md` |
| `/settings` | 修改模型、推理强度、权限档位和显示方式 |
| `/reload` | 重新加载扩展、提示词模板和指令文件 |
| `/diagnostics` | 查看已加载的扩展、资源和它们的诊断信息 |

终端界面默认占满整个屏幕并自带滚动。加 `--inline` 改为在终端的主屏幕里输出，历史留在终端自己的回滚区里；也可以用环境变量 `TAU_TUI_MODE=inline` 或在 `/settings` 里选择。加 `--repl` 则使用按行读写的简单界面。

## 一次性提问

`-p` 运行一条提示后退出，适合在脚本里用：

```bash
tau -p "Summarize what this repository does"
tau -p "Review this file" @src/main.ts
tau --mode json -p "List the TODO comments under src/"
```

- `@文件` 参数把文字文件的内容放进第一条消息，图片则作为附件。
- 请求出错、被中断或回复被截断时，退出码是 1。
- 标准输入是终端时，`-p` 仍会就需要审批的工具调用询问你。标准输入不是终端（管道、CI）时没有人可以答复，这类调用会被拒绝；要用 `--permission-mode` 或 `--allowed-tools` 事先放行，见[权限](permissions.md)。
- 需要结构化的输出或由程序驱动时，见[程序化驱动](automation.md)。

## 接着上次的会话

| 参数 | 作用 |
|---|---|
| `-c`, `--continue` | 接着当前目录最近的一个会话。当前目录没有会话时开始新会话 |
| `-r`, `--resume` | 打开会话列表供你选择。只能在终端界面里用 |
| `--session <session>` | 恢复指定的会话。可以是会话文件的路径，也可以是当前目录某个会话的 id 或名字 |
| `--no-session` | 新开的这次对话不保存。不要和 `-c`、`--session` 一起用：终端界面里那样仍然会恢复原会话并继续往里写，`-p` 和 `--repl` 则会忽略 `-c`、`--session`，开一个不保存的新对话 |
| `--session-dir <dir>` | 把会话保存在指定目录，而不是 `~/.tau/sessions/` 下 |

在界面里用 `/resume` 切换会话，`/name <name>` 给当前会话起名字，`/session` 查看当前会话的文件和 id。

会话按启动时的工作目录归档。`-c` 和 `--session <id>` 只在当前目录的会话里找，所以要在当初启动 tau 的那个目录里运行。恢复会话时，如果它最后使用的模型在 `models.json` 里，tau 会切回那个模型，除非这次用 `-m` 另外指定。会话由常驻服务运行时，有两种情况 `-m` 不起作用，要进去之后用 `/model` 切换：一是用 `--session <文件路径>` 恢复；二是这个会话已经在服务里打开着（例如另一个终端正连着它），这时是直接接上去，沿用它当前的模型和权限档位。

## 排错

| 现象 | 原因和处理 |
|---|---|
| 启动时打印 `No model configured.` 和用法说明 | 没有 `models.json`，也没有给出服务地址和模型名。按“配置模型”设置 |
| `No model in ~/.tau/models.json has a usable API key, and no --base-url/--model was given.` | `models.json` 存在，但没有能用来启动的模型。可能的原因：每个模型的 `apiKey` 都取不到值（检查它引用的环境变量）；文件不是合法的 JSON，或者每个条目都被跳过了（看这句话上方的 `Warning:` 行）；命令行给了 `--api-key` 或 `--provider` 但没有给全服务地址和模型名 |
| `--provider anthropic requires an API key (...)` | 这个协议需要密钥。注意 `TAU_API_KEY` 只对 `TAU_PROVIDER` 指定的协议生效 |
| `Warning: ...models.json: ...` | `models.json` 里有被跳过的条目，警告里写明了位置和原因 |
| `--tui requires a TTY stdin/stdout` | 标准输入或输出被重定向了。去掉 `--tui`，或改用 `-p` |

更多情况见[排错](troubleshooting.md)。

## 相关

- [设置](settings.md)：`~/.tau/settings.json` 里的默认模型、界面和行为选项
- [权限](permissions.md)：权限档位、规则和审批
- [技能与指令文件](skills.md)：用 `AGENTS.md` 告诉模型项目的约定
- [程序化驱动](automation.md)：用 JSON、RPC 或 ACP 从别的程序驱动 tau
- [排错](troubleshooting.md)
