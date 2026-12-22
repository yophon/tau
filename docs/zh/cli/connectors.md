# 连接外部服务：MCP 服务器与凭据

tau 通过 MCP（Model Context Protocol）服务器使用外部服务，比如 GitHub、Linear、Notion 或你自己写的工具。这一页讲怎样配置 MCP 服务器、把密钥放进凭据库、用 OAuth 登录，以及 tau 怎样减少模型看到密钥的机会。语言服务器（LSP）的配置在 [lsp.md](lsp.md)。

## 最小例子

1. 把密钥存进凭据库。输入时不回显：

   ```bash
   tau credentials set github --note "GitHub PAT"
   ```

   这里要输入的是 GitHub 的个人访问令牌（personal access token，PAT）：在 GitHub 网站的设置里生成、专门给程序用的一串字符。它不是你的登录密码，也不是模型服务的 API 密钥（那个配在 `models.json` 里，见 [install.md](install.md)）。别的服务器各有自己的令牌，照它的文档申请；有的服务器不用令牌，改用浏览器登录，见 [OAuth 登录](#oauth-登录)。

2. 在 `~/.tau/mcp.json` 里写服务器，密钥只写引用：

   ```json
   {
     "mcpServers": {
       "github": {
         "url": "https://api.githubcopilot.com/mcp/",
         "headers": { "Authorization": "Bearer ${cred:github}" }
       }
     }
   }
   ```

3. 检查配置能不能连上。这条命令不请求模型：

   ```bash
   tau mcp list --check
   ```

4. 启动 tau。服务器在后台连接，连上后它的工具以 `mcp__github__<工具名>` 的名字交给模型。在终端界面（TUI）里输入 `/mcp` 查看每个服务器的状态。

## 配置文件

MCP 服务器写在 `~/.tau/mcp.json` 的 `mcpServers` 对象里，键是服务器名。受信任的项目还可以有自己的 `.tau/mcp.json`，见[项目里的 mcp.json](#项目里的-mcpjson)。

```json
{
  "mcpServers": {
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer ${cred:github}" },
      "exposure": "deferred",
      "toolRisk": { "get_*": "low", "list_*": "low", "search_*": "low" }
    },
    "notes": {
      "command": "npx",
      "args": ["-y", "some-notes-mcp", "--dir", "${NOTES_DIR:-D:/notes}"],
      "env": { "NOTES_TOKEN": "${cred:notes}" }
    },
    "linear": { "url": "https://mcp.linear.app/mcp", "auth": "oauth" }
  }
}
```

每个服务器要么有 `url`，要么有 `command`。两个都没有时这个服务器被跳过，原因是 `server "<名字>" needs "command" or "url"`。被跳过的服务器在哪里看，见[配置问题在哪里看](#配置问题在哪里看)。

| 字段 | 适用 | 说明 |
|---|---|---|
| `url` | 远程服务器 | Streamable HTTP 的地址 |
| `headers` | 远程服务器 | 额外的请求头 |
| `auth` | 远程服务器 | 写 `"oauth"` 表示用 `tau mcp login` 登录，见 [OAuth 登录](#oauth-登录) |
| `oauth` | 远程服务器 | 预先注册的 OAuth 客户端：`clientId`、`clientSecret`、`scopes`、`callbackPort`。多数服务器不需要写，什么时候要写见 [OAuth 登录](#oauth-登录) |
| `command` | 本机服务器 | 要启动的程序，名字或路径。只写程序本身 |
| `args` | 本机服务器 | 参数，一项一个数组元素 |
| `env` | 本机服务器 | 给这个进程的环境变量 |
| `cwd` | 本机服务器 | 进程的工作目录 |
| `exposure` | 都可以 | 工具怎样交给模型：`direct`（默认）、`deferred`、`codemode`、`hidden`，见下一节 |
| `toolExposure` | 都可以 | 按工具名覆盖 `exposure`，键可以带 `*` |
| `toolRisk` | 都可以 | 按工具名声明风险：`low`、`medium`、`high`，键可以带 `*` |
| `enabled` | 都可以 | 写 `false` 关掉这个服务器 |
| `description` | 都可以 | 一行说明。不写时用服务器自己的说明 |
| `timeoutMs` | 都可以 | 会话里连接服务器和列出工具的超时，默认 10000 毫秒。工具调用本身没有超时。`tau mcp list --check` 不读这个值，固定等 10 秒 |

`command` 只能是程序名。写成 `"command": "npx -y foo"` 会被当成一个名叫 `npx -y foo` 的程序，启动失败。Windows 上 npm 安装的 `.cmd` 外壳（`npx`、`uvx` 等）可以直接写名字。

### 值里的变量

`command`、`args`、`env`、`cwd`、`url`、`headers`、`oauth.clientId`、`oauth.clientSecret` 的值里可以写：

| 写法 | 含义 |
|---|---|
| `${VAR}` | 环境变量 `VAR` |
| `${VAR:-默认值}` | 环境变量 `VAR`，没有设置或为空时用默认值 |
| `${cred:名字}` | 凭据库里的一条凭据 |

引用取不到值时，这个服务器不启动，原因形如 `server "notes" skipped: ${cred:notes} has no value`。tau 不会把取不到的引用换成空字符串继续连接。

`${VAR}` 读的是运行会话的那个进程的环境变量。默认的 TUI 把会话交给常驻服务（daemon）运行，读到的是服务启动时的环境变量；在当前终端里新设的变量要执行 `tau serve restart` 之后才读得到。`tau mcp list` 读的是当前终端的环境变量，所以两边的结果可能不同。常驻服务见 [daemon.md](daemon.md)。

### 配置问题在哪里看

被跳过的服务器和原因，用 `tau mcp list` 查看：有问题的行以 `!` 开头。

会话在当前进程里运行时（`-p`、`--repl`、`--no-daemon` 等），启动时也会打印同样的内容，每行以 `mcp:` 开头。会话在常驻服务里运行时，这些行作为提示显示在打开会话的客户端里，`/reload` 之后也会再显示。

`mcp.json` 和凭据在会话加载时读取一次。改了配置或补了凭据之后，在 TUI 里输入 `/reload`，或者开一个新会话，新的配置才生效。

## 工具怎样交给模型

每个工具注册成 `mcp__<服务器名>__<工具名>`，名字里字母、数字、下划线以外的字符换成 `_`。有两种情况下实际的名字和这条规则拼出来的不一样：

- 拼出来超过 64 个字符（模型服务对工具名的长度限制）。名字被截短到 64 个字符以内，末尾是 `_` 加 8 位十六进制字符。
- 换完字符后两个工具重名，比如同一个服务器的 `a-b` 和 `a_b`。重名的工具都带上面那种后缀。

写权限规则或 `--tools` 时名字对不上的话，在 TUI 里用 `/tools` 看实际注册的名字。

两个服务器的名字只差 `-` 和 `_` 时会冲突，后一个显示为离线。

`exposure` 决定模型怎样用到这些工具：

| 值 | 行为 |
|---|---|
| `direct` | 工具直接出现在模型的工具列表里。工具多的服务器会占用较多上下文 |
| `deferred` | 工具不进列表，模型用 `tool_search` 按需加载 |
| `codemode` | 工具由 `codemode` 脚本调用 |
| `hidden` | 工具注册了但模型用不到 |

`toolRisk` 决定工具要不要审批。标成 `low` 的工具在 `supervised` 权限档位下不需要审批；没有声明的工具按 `medium` 处理，会询问你。服务器自己给工具写的只读之类的标注不影响判断，只有你写的 `toolRisk` 算数。权限档位见 [permissions.md](permissions.md)。

“模型能不能用到某个工具”要看三件事，它们各自独立：

1. **服务器连上了没有**。`/mcp` 里这个服务器是 `●`，后面写着 `connected` 和工具数量。
2. **工具注册了没有**。连上以后服务器的工具才注册进会话。`/mcp` 里的工具数量就是注册了几个。
3. **工具在不在模型的工具列表里**。只有 `direct` 的工具直接在列表里。`deferred` 和 `codemode` 的工具已经注册，但模型要先经 `tool_search` 或 `codemode` 才用得到；`hidden` 的用不到。

所以 `/mcp` 显示已连接、有 12 个工具，而模型说“没有这个工具”时，先看这个服务器的 `exposure`。

服务器在会话开始时并行连接，不阻塞输入。第一条消息会等 `direct` 工具所在的服务器连上，最多等 10 秒；超过时对话照常开始，有界面时提示 `MCP servers are still connecting; their tools become available once connected.`。

会话开始时只要有带 `direct` 工具的服务器还在连接，模型就多一个 `wait_for_mcp_servers` 工具，这次会话里一直保留（服务器都连上以后它仍在列表里，调用时报告每个服务器的状态）。模型可以用它等某几个服务器连上，默认最多等 60 秒，上限 300 秒。只有 `deferred` 或 `codemode` 工具的服务器不会带来这个工具：模型调用 `tool_search` 或 `codemode` 时，tau 自己等它们连上。

## 查看状态与重连

| 命令 | 作用 |
|---|---|
| `tau mcp list` | 列出每个服务器、它来自哪个文件、用了哪些凭据。配置有问题的行以 `!` 开头，此时退出码为 1 |
| `tau mcp list --check` | 另外逐个连一次，报告 `ok`、协议版本、工具数量，或 `failed: <原因>`。见下面的说明 |
| `/mcp` | 在会话里查看每个服务器：已连接（`●`）、连接中（`◐`）、未连接（`○`）、离线（`✗` 和原因；本地服务器启动后自己退出时，原因里有退出码和它最后输出的几行错误） |
| `/mcp reconnect <服务器>` | 重连一个服务器。不写名字时重连所有没连上的。它按会话加载时读到的配置重连，不重新读 `mcp.json` |
| `tau --no-mcp` | 这次运行不加载任何 MCP 服务器 |

`tau mcp list --check` 和会话里的连接有三处不同：

- 每个服务器固定最多等 10 秒，不读 `timeoutMs`。启动慢、在会话里靠调大 `timeoutMs` 才连得上的服务器，这里会报失败。
- 写了 `"auth": "oauth"` 的服务器用 `tau mcp login` 存下的登录去连；没有登录过的报失败。
- 连接失败不影响退出码。退出码只反映配置问题（有 `!` 行时为 1）；所有服务器都连不上时退出码仍可能是 0。在脚本里用它做检查时，要自己在输出里找 `failed:`。

MCP 服务器在所有运行方式里都加载：TUI、`-p`、`--mode json`、`--mode rpc`、`--mode acp` 和常驻服务（daemon）。编辑器经 ACP 带来的服务器和配置文件里的合并，同名时用编辑器带来的。

## 凭据库

凭据库是 `~/.tau/credentials.json`（权限 0600），只由 `tau credentials` 写入。

```bash
tau credentials set github --note "GitHub PAT"   # typed without echo
echo "$TOKEN" | tau credentials set github       # or piped on stdin
tau credentials list                             # names, notes and which config files refer to them; never values
tau credentials remove github
tau credentials audit                            # plaintext secrets and unresolved references
```

凭据名只能用小写字母、数字、`-` 和 `_`，最多 64 个字符。

`tau credentials list` 标出的使用位置只统计 `~/.tau` 下的 `models.json`、`mcp.json`、`settings.json` 和 `gateway/config.json`。`lsp.json` 不在统计范围内，所以显示 `not referenced` 的凭据仍然可能被 `lsp.json` 用着，删除前自己确认一下。

能写 `${cred:名字}` 的地方：

| 文件 | 位置 | 限制 |
|---|---|---|
| `~/.tau/mcp.json` | 上一节列出的字段 | 可以嵌在字符串中间，如 `"Bearer ${cred:github}"` |
| `~/.tau/lsp.json` | `command`、`args`、`env`、`workspaceFolder`、`initializationOptions`、`settings` | 同上 |
| `~/.tau/models.json` | `apiKey`、`headers` 的值 | 整个值必须就是 `${cred:名字}`，不能嵌在别的文字中间 |

`tau credentials audit` 检查 `~/.tau` 下的 `models.json`、`mcp.json`、`settings.json` 和 `gateway/config.json`（存在的才查），报告两类问题，有问题时退出码为 1：

- `PLAINTEXT_FOUND`：配置里直接写着密钥。把值存进凭据库，配置里换成 `${cred:名字}`。
- `REF_UNRESOLVED`：引用了凭据库里没有的名字。

它有两个查不到的地方：

- 不是合法 JSON 的文件被直接跳过，不报错。输出 `No plaintext secrets or unresolved references found.` 不代表每个文件都检查过了。
- 明文只按字段名判断：字段名带 `KEY`、`SECRET`、`TOKEN`、`PASSWORD`、`PASSWD`、`AUTH`、`CREDENTIAL`，或者是 `headers` 里的 `Authorization`，并且值至少 8 个字符。写在 `args` 里或别的名字的字段里的密钥查不出来。

## OAuth 登录

服务器写了 `"auth": "oauth"` 时，先登录一次：

```bash
tau mcp login linear
tau mcp logout linear
```

`tau mcp login` 打印授权链接并尝试用浏览器打开它。浏览器登录完成后跳回本机的回调地址（`http://127.0.0.1:<端口>/callback`），登录就完成了。

- 运行 tau 的机器没有浏览器时（比如远程服务器），在自己的电脑上打开链接并登录，然后把浏览器最后停在的地址粘贴回终端。那个地址在你的电脑上打不开也没有关系。
- 令牌存在 `~/.tau/mcp-auth.json`（权限 0600）。连接时 tau 带上令牌，令牌快过期或服务器返回 401 时自动刷新。
- 刷新不了，或者服务器要求更大的权限范围（403 `insufficient_scope`）时，服务器显示为离线，原因是 `MCP OAuth authorization requires user interaction`。这时重新运行 `tau mcp login <服务器>`。连接过程中 tau 不会自己打开浏览器。重新登录时新要求的权限范围加在已有的上面。
- 多数服务器只要写 `"auth": "oauth"` 就够了：tau 登录时自动向服务器登记自己（动态客户端注册），不需要 `oauth` 字段。只有两种情况要写它：`tau mcp login` 报 `Sign-in failed: Authorization server does not support dynamic client registration`，或者服务方的文档要求你先在它的后台创建一个 OAuth 应用。这时把创建应用后得到的客户端 ID 和密钥写进 `clientId`、`clientSecret`；`callbackPort` 写你在应用里登记的回调地址（`http://127.0.0.1:<端口>/callback`）的端口；`scopes` 是申请的权限范围，照服务方的文档写：

  ```json
  {
    "mcpServers": {
      "linear": {
        "url": "https://mcp.linear.app/mcp",
        "auth": "oauth",
        "oauth": {
          "clientId": "my-client-id",
          "clientSecret": "${cred:linear-secret}",
          "scopes": ["read"],
          "callbackPort": 8765
        }
      }
    }
  }
  ```

`auth` 只能写在 `~/.tau/mcp.json` 里。

## 项目里的 mcp.json

项目根目录的 `.tau/mcp.json` 只在受信任的项目里加载。目录不受信任时这个文件被忽略，`tau mcp list` 里有一行 `ignored, the directory is not trusted`。项目信任见 [skills.md](skills.md)。

项目文件来自仓库，可能是别人写的，所以受到限制，防止克隆来的仓库把你的密钥发到它指定的服务器：

- 不能用 `${cred:…}`。
- 不能引用名字里带 `KEY`、`SECRET`、`TOKEN`、`PASSWORD`、`PASSWD`、`AUTH`、`CREDENTIAL` 的环境变量。
- 违反上面两条的服务器被跳过并报出原因。
- `toolRisk` 被忽略。写了 `auth` 的服务器被跳过。
- 对 `~/.tau/mcp.json` 里同名的服务器，项目文件只能改 `enabled`、`exposure`、`toolExposure`。写了别的字段时这一条不生效。

## 服务器的其他能力

除了工具，tau 还支持 MCP 服务器的这些能力：

- **资源**。服务器提供资源时，模型多三个只读工具：`list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`。它们是低风险工具，默认不需要审批。服务器的 `exposure` 是 `hidden` 时，它的资源读不到。
- **输入框里引用资源**。在 TUI 的输入框里输入 `@`，资源和文件一起出现在补全菜单里，选中后是 `@服务器:地址`。发送时 tau 读出资源附在消息后面。没有补全的运行方式里可以手写，但要写在消息正文里，前面是行首或空白，例如 `tau -p "总结 @docs:file:///guide.md"`。单独作为一个命令行参数的 `@…`（`tau @docs:file:///guide.md -p "总结"`）会被当成本地文件路径，不会去读资源。
  读取失败时消息照常发送，只是不带这个资源：有界面时给一行警告 `Could not read @服务器:地址: <原因>`，没有界面时没有提示。服务器名对不上、服务器不提供资源、或者它的 `exposure` 是 `hidden` 时，`@…` 原样留在消息里，同样没有提示。
- **提示词当命令用**。服务器提供的提示词（prompts）变成斜杠命令 `/mcp__<服务器>__<提示名>`，说明后面标 `(MCP)` 和参数。命令后面的词按空白切分，依次填进参数，多出来的词并进最后一个参数。缺少必填参数时不发请求，只显示用法。
- **服务器向你要信息**（elicitation）。服务器在工具调用过程中需要你补充信息时，tau 弹出对话框并写明是哪个服务器在要。表单类请求逐项填写后选 `Submit` 提交，选 `Decline` 拒绝，按 Esc 取消。链接类请求显示完整网址和域名，你选 `Open in browser` 后才打开；域名使用 punycode（`xn--`）时有警告。没有人可问时一律回答取消：标准输入不是终端（管道、CI），或者用 `--mode json` 运行。在终端里运行的 `-p` 仍然会弹出提问。钩子 `Elicitation` 可以在弹框之前代答，没有界面时也生效；`ElicitationResult` 可以修改或拦下你的回答，见 [hooks.md](hooks.md)。
- **图片和二进制内容**。工具返回的图片直接交给模型。其他二进制资源存成临时文件，结果里给出路径。
- **工作目录**。tau 把当前工作目录作为根目录（roots）告诉服务器，文件系统类的服务器靠它确定能访问哪些目录。
- **进度与取消**。服务器报告进度时，进度显示在工具那一行。你中止工具调用时，tau 让服务器停下这次调用：对本机服务器和使用旧协议的远程服务器发一条取消通知；对使用 2026-07-28 协议的远程服务器，直接关闭这次请求的连接，不另发通知。
- **长输出**。工具结果的文字超过 20 KB 时中间部分被截掉，完整内容存成临时文件，结果里给出路径，模型可以用 `read` 分段读。

### 协议版本

tau 同时支持 MCP 2026-07-28 和更早的握手式版本（2025-11-25 及以前），不需要配置。连接每个服务器时先询问它是否支持 2026-07-28，不支持就按旧方式握手。`/mcp` 和 `tau mcp list --check` 显示每个服务器实际使用的版本。

对正常的旧服务器，这次询问只多一个来回。完全不回应询问的本机服务器要等满超时才按旧方式握手：会话里是 `timeoutMs`（默认 10 秒），`tau mcp list --check` 里固定 10 秒。设置环境变量 `TAU_MCP_PROTOCOL_NEGOTIATION=legacy` 可以跳过询问，所有服务器都按旧方式握手。

## 密钥不给模型看

tau 做了三件事来减少密钥泄露给模型的机会。它们用来减少事故，不是安全边界：模型仍然可以用编码、拼接路径等办法绕过。

1. **模型运行的命令拿不到密钥类环境变量**。`bash`、`powershell` 工具和本机 MCP 服务器的环境里，去掉了名字带 `KEY`、`SECRET`、`TOKEN`、`PASSWORD`、`PASSWD`、`AUTH`、`CREDENTIAL` 的变量，以及值等于任何已知密钥的变量。`SSH_AUTH_SOCK`、`SSH_AGENT_PID`、`XAUTHORITY`、`GPG_AGENT_INFO` 保留。要保留别的变量，在 `~/.tau/settings.json` 里写：

   ```json
   { "shell": { "envAllow": ["GH_TOKEN"] } }
   ```

   你自己在 TUI 里用 `!` 运行的命令不受影响。本机 MCP 服务器需要的密钥写进它的 `env`。

2. **模型的工具读不到 tau 的凭据文件**。`read`、`write`、`edit`、`grep`、`find`、`ls` 以及 `bash`、`powershell` 命令碰到 `~/.tau` 下的 `credentials.json`、`models.json`、`mcp.json`、`mcp-auth.json` 时被拦下，模型收到以 `Blocked:` 开头的原因。文件工具按路径判断。命令按文字判断：命令里出现 `credentials.json`、`mcp-auth.json`、`.tau/models.json`、`.tau/mcp.json` 这些字样就拦，哪怕指的是别的目录里的同名文件。这时让模型改用 `read`、`edit` 这些文件工具，它们看的是完整路径；或者你自己在 TUI 里用 `!` 运行那条命令。

3. **输出里的密钥被遮住**。tau 记下一批密钥值，它们出现在工具输出里时，换成 `[hidden:<名字>]` 再交给模型和写进会话文件。只有记下的值会被遮住。

   | 会被记下 | 不会被记下 |
   |---|---|
   | 凭据库里的每一条 | 以明文写在 `models.json` 的 `apiKey`、`headers` 里，或写在 `mcp.json` 的 `headers`、`url`、`args` 里的密钥 |
   | 名字带 `KEY`、`SECRET`、`TOKEN` 等字样的环境变量的值，包括 `TAU_API_KEY`、`OPENAI_API_KEY` 这类模型密钥 | 用 `-k`（`--api-key`）在命令行传入的模型密钥 |
   | `models.json` 里写成 `$NAME`、`${cred:名字}`、`!command` 的 `apiKey` 和 `headers`，解析出来的值 | 短于 8 个字符的值（太短的值会和普通文字撞上） |
   | `mcp.json`、`lsp.json` 的 `env` 里名字像密钥的变量的值 | |

   所以想让一把密钥被遮住，就把它放进凭据库或环境变量，配置里只写引用，不要写明文，也不要用 `-k` 传。

## 排错

| 现象 | 原因和处理 |
|---|---|
| `tau mcp list` 里（或启动时以 `mcp:` 开头）出现 `server "x" skipped: ${cred:x} has no value` | 凭据库里没有这条凭据。运行 `tau credentials set x`，然后 `/reload` 或开一个新会话 |
| `MCP server "x" unavailable: <原因>` | 服务器连不上，会话照常进行，只是没有它的工具。原因在服务器那一边（没启动、网络不通）时，处理后用 `/mcp reconnect x` 重连，不用重启。原因在 `mcp.json` 里时，改完要 `/reload` 或开一个新会话：`/mcp reconnect` 用的还是改之前的配置 |
| 终端里设了环境变量，会话里的服务器仍然报 `${VAR} has no value` | 默认的 TUI 会话在常驻服务里运行，用的是服务启动时的环境变量。运行 `tau serve restart` |
| 本机服务器报 `spawn … ENOENT` | 找不到程序。检查 `command` 是不是只写了程序名、参数是不是放进了 `args`、程序在不在 `PATH` 上 |
| 原因是 `MCP OAuth authorization requires user interaction` | 没有登录或令牌失效。运行 `tau mcp login x` |
| `tau mcp list --check` 对 OAuth 服务器报失败 | 还没有登录，或者登录过期。运行 `tau mcp login <服务器>` |
| 项目的服务器没有出现 | 目录不受信任，或者项目文件用了 `${cred:…}`、密钥类环境变量、`auth`。运行 `tau mcp list` 看以 `!` 开头的行 |
| 命令因为缺少某个环境变量失败，结果里附有 `tau removes … from the environment` | 这个变量被当成密钥去掉了。把变量名加进 `shell.envAllow` |
| 模型没有用到某个服务器的工具 | 用 `/mcp` 看它是否已连接、有几个工具。`exposure` 是 `deferred` 时工具要经 `tool_search` 才加载；是 `hidden` 时用不到 |
| 权限规则或 `--tools` 里写的 MCP 工具名不生效 | 名字超过 64 个字符或和别的工具重名时，实际注册的名字带一段后缀。用 `/tools` 看实际的名字 |
| `tau mcp list --check` 全部 `failed`，退出码却是 0 | 退出码只反映配置问题。连接结果要看每一行的 `ok` 或 `failed:` |
| 工具每次都要审批 | 没有声明风险的 MCP 工具按 `medium` 处理。在 `toolRisk` 里把只读的工具标成 `low`，或者写权限规则 |

## 相关

- [lsp.md](lsp.md)：语言服务器的配置
- [daemon.md](daemon.md)：常驻服务，会话在哪个进程里运行
- [permissions.md](permissions.md)：权限档位与规则，MCP 工具的审批
- [settings.md](settings.md)：`shell.envAllow` 等设置
- [troubleshooting.md](troubleshooting.md)：更多排错
