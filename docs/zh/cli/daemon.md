# 常驻服务与 `tau/1` 协议

常驻服务（daemon）是一个在后台运行的 `tau` 进程，会话由它持有。终端界面（TUI）、编辑器和手机都作为客户端连上它，所以同一个会话可以在几处同时打开，关掉终端后正在运行的那一轮也不会中断。这一页先讲怎么使用常驻服务和远程设备，后半部分是客户端与服务之间的 `tau/1` 协议参考，供想自己写客户端的人查阅。

```bash
tau serve status     # is a resident server running?
tau serve start      # start it in the background
tau                  # the TUI connects to it
tau serve stop       # stop it; running turns get a grace period
```

## 常驻服务怎么工作

默认情况下不需要手动启动。打开 TUI 或以 `--mode acp` 启动时，`tau` 先找正在运行的常驻服务；没有就在后台启动一个，并提示：

```text
Started the resident server in the background (`tau serve stop` stops it; settings daemon.autoStart: false turns this off).
```

连上常驻服务后：

- **退出 TUI 不会结束会话。** 一轮对话还在运行时退出，它会在服务里继续，`tau` 提示 `The session is still running in the resident server`。之后用 `tau -c` 或 `/resume` 接回来。
- **几个客户端可以接同一个会话。** 任何一个发的话、收到的回复和工具调用，其他客户端都实时看到。审批和对话框发给所有客户端，谁先回答算谁的。
- **`/resume` 的列表里多了服务内存里的会话**，包括其他目录里的，并标出状态和客户端数，例如 `running · 2 clients`。状态有 `running`（正在运行一轮）、`waiting for an answer`（有审批或对话框等人回答）和 `idle`。
- **一个服务管多个目录。** 每个会话在打开它的客户端所在的目录里工作，读那个目录的项目设置。
- **空闲的会话会从内存卸载。** 没有客户端接着、没有在运行、没有排队的消息和等待回答的请求时，会话 60 秒后卸载。存档还在磁盘上，再打开即可。

只有 TUI 和 `--mode acp` 使用常驻服务。`-p`、`--repl`、`--mode json`、`--mode rpc` 始终在自己的进程里运行会话。

## 管理命令

下面四个命令各向标准输出写一行 JSON；失败时写 `{"status":"error","error":"…"}`，退出码为 1。

| 命令 | 作用 | 输出 |
|---|---|---|
| `tau serve start [选项]` | 在后台启动服务，等它能应答后返回（最多等 15 秒）。已在运行时直接返回，这一次给的选项不生效 | `status`（`started` 或 `running`）、`address`、`version`、`pid` |
| `tau serve stop` | 让服务退出 | `status`（`stopped` 或 `notRunning`）；停掉了服务时有 `pid`，被强制结束时有 `forced: true` |
| `tau serve restart [选项]` | 先停再启动。升级 `tau` 或改了服务启动时读取的配置后用它 | 同 `start`，另有 `stopped: true \| false`（之前是否有服务被停掉） |
| `tau serve status` | 报告服务的状态 | `status`（`running`、`notRunning` 或 `incompatible`）和 `address`，其余见下 |

```bash
tau serve status
```

```json
{"status":"running","address":"/home/me/.tau/daemon/serve.sock","version":"0.2.0","pid":12345,"startedAt":"…","cwd":"/home/me","sessions":{"loaded":2,"running":1},"clients":3}
```

`sessions.loaded` 是内存里的会话数，`sessions.running` 是其中正在运行的，`clients` 是各会话上客户端数的总和。开了远程访问时另有 `remote: { listen, devices }`，`devices` 是已配对设备的个数。没有服务在运行时输出只有 `{"status":"notRunning","address":"…"}`。`status` 为 `incompatible` 表示那个地址上有一个无法用当前版本的协议通信的服务（通常是另一个版本的 `tau`），`error` 里是原因。

**停止时的宽限期。** `tau serve stop` 之后服务不再开始新的工作，排队中的轮次被丢弃，正在运行的轮次可以在宽限期内跑完，到时仍未结束的被中止。宽限期默认 60 秒，由全局设置的 `daemon.shutdownGraceSeconds`（0 到 300 的整数）决定；这个值在执行 `tau serve stop` 或 `restart` 时读取，改了之后不需要先重启服务。会话都停下之后服务进程仍未退出时，`tau serve stop` 再等 10 秒，然后强制结束它，输出里带 `forced: true`。

**`start` 和 `restart` 后面的选项**会传给服务，成为它所有会话的默认值，例如 `tau serve start -m deepseek/flash`。`restart` 只用这一次给出的选项，不沿用上次启动时的。服务已经在运行时 `start` 不会改变它的选项，要换选项用 `restart`。

服务用到的文件都在 `~/.tau/daemon/` 下：

| 文件 | 内容 |
|---|---|
| `daemon.json` | 正在运行的服务的 `pid`、`version`、`address`、`startedAt`、`cwd`，开了远程访问时还有 `remote`（监听地址）。服务退出时删除 |
| `serve.log` | 服务的输出。每次启动时清空重写 |
| `serve.sock` | Linux 和 macOS 上的本机 socket。目录权限是 0700；路径太长时改用 `/tmp/tau-<uid>/serve.sock` |
| `devices.json` | 已配对的远程设备（权限 0600） |

Windows 上不用 socket 文件，用的是命名管道 `\\.\pipe\tau-<家目录的哈希>`。一个家目录只运行一个常驻服务。

## 哪些情况不使用常驻服务

以下情况 TUI 和 `--mode acp` 在自己的进程里运行会话，行为和没有常驻服务时一样，退出时会话随之结束。有的情况 `tau` 启动时会打印一行原因（TUI 显示在界面里，`--mode acp` 写到标准错误），有的不打印：

| 情况 | 打印的原因 |
|---|---|
| 命令行带了 `--no-daemon` | 不打印 |
| 全局设置 `daemon.autoStart` 为 `false`，并且当前没有服务在运行 | 不打印 |
| 命令行带了服务启动时就已固定的选项（见下） | 这时正好有服务在运行才打印：`Running without the resident server: --extension is set when the server starts.`（`--extension` 处是用到的那个选项） |
| 在 Windows 的管理员终端里运行 | `Running as administrator: the resident server is not used (start tau in a terminal without it).` |
| 正在运行的服务无法用当前版本的协议通信 | ``Running without the resident server: <原因>. `tau serve restart` runs this version.`` |
| 自动启动服务失败 | `Could not start the resident server (<原因>).` |

**`daemon.autoStart: false` 只阻止自动启动。** 已经有服务在运行时（例如你手动执行过 `tau serve start`），TUI 和 `--mode acp` 照样连上它。要让某一次运行确定不使用常驻服务，带 `--no-daemon`。

**服务启动时就已固定的选项**是下面这些。它们配置的是服务启动时就定下来的东西，无法为单个会话更改，所以带了其中任何一个，这一次就在自己的进程里运行：

`--base-url`、`--api-key`、`--provider`、`--models`、`--system-prompt`、`--append-system-prompt`、`--context-window`、`--pricing`、`--allowed-tools`、`--disallowed-tools`、`--add-dir`、`--tool-execution`、`--worktree`、`--session-dir`、`--fallback-model`、`--no-context-files`、`--extension`、`--no-extensions`、`--no-mcp`、`--skill`、`--no-skills`、`--prompt-template`、`--no-prompt-templates`、`--tools`、`--no-tools`，以及任何 `tau` 自己不认识的 `--选项`（扩展声明的选项属于这一类）。

要让这些选项对常驻服务里的会话生效，把它们交给服务：`tau serve restart <选项>`。

`-m`、`--permission-mode`、`-c`、`--session`、`--no-session` 不在上面的列表里，带着它们仍然使用常驻服务。它们各自怎样作用到会话上，见下一节的“这一次运行带给会话的东西”。

## 配置以服务启动时为准

会话在服务进程里运行，所以它用的配置是服务进程读到的，不是你当前终端里的。一项配置在什么时候读取，决定了改它之后要做什么才生效。

### 什么时候读取

| 什么时候读 | 包括 | 改了之后怎样生效 |
|---|---|---|
| 服务启动时，只读一次 | `tau serve start`、`restart` 后面跟的选项；模型表 `~/.tau/models.json`；服务进程的环境变量（接口地址、密钥、`TAU_PERMISSION_MODE`、`TAU_MAX_RETRIES`、代理、`PATH` 等）；全局设置里的 `defaultProvider`、`defaultModel`、`defaultThinkingLevel`、`httpProxy`、`httpIdleTimeoutMs`、`worktree.*`、`daemon.remote.listen` | `tau serve restart` |
| 服务打开一个会话时（新建，或从磁盘加载） | 其余的设置键，包括会话所在目录的项目设置：`shell.envAllow`、`audit.details`、`sessionDir`、`permissions.defaultMode`、`webSearch`、`defaultTools`、`compaction.*`、`retry.*`、`fallbackModels`、`hooks` 等；`~/.tau/mcp.json`、`~/.tau/lsp.json`、扩展、技能、提示词模板；`AGENTS.md`、`CLAUDE.md` 等项目上下文文件 | 新开的会话直接用新值。已经开着的会话：前四个键要等它卸载后重新打开，其余的在 TUI 里执行 `/reload` |
| 每次工具调用时 | 权限规则（`permissions.allow`、`ask`、`deny` 和附加目录） | 立即 |
| 你运行 `tau` 的这个终端进程启动时 | `daemon.autoStart`、`tui.*`、状态栏、`~/.tau/keybindings.json` 等只和界面有关的设置 | 退出后重新运行 `tau` |

每个设置键属于哪一类，见 [设置](settings.md#改了之后什么时候生效) 里各表的“生效”一列。

几点容易弄错：

- **密钥跟着服务走。** `models.json` 里写成 `$NAME` 的密钥取服务进程的环境变量，写成 `!命令` 的在服务进程里执行，结果在服务运行期间一直沿用。在当前终端里 `export` 一个新密钥对已经在运行的服务没有作用。
- **命令的环境变量是服务的。** 工具和 `!` 命令在服务里执行，用的是服务启动时的环境变量，不是你当前终端的。常驻服务的工作目录是家目录，但每个会话的命令在会话自己的目录里运行。
- **“打开会话”指的是服务把它加载进内存。** 接上一个已经在服务内存里的会话（它还在运行，或者 60 秒的卸载时间还没到）时什么都不重读。在 TUI 里用 `/new`、`/resume` 从一个会话换到同一目录的另一个会话时，如果旧会话只有你一个客户端并且空闲，新会话沿用旧会话那一套已经加载的扩展和设置，也不重读；这时用 `/reload`。

### 这一次运行带给会话的东西

你在终端里运行 `tau`（或编辑器运行 `tau --mode acp`）时，下面几样会从这个进程发给服务。其余的命令行选项和环境变量（例如这个终端里的 `TAU_BASE_URL`、`TAU_API_KEY`）不会带过去。

| 带过去的 | 来自 | 作用 |
|---|---|---|
| 工作目录 | 运行 `tau` 时所在的目录 | 新会话在这个目录里工作；`-c` 和 `--session <id 或名字>` 在这个目录的存档里找会话 |
| 模型 | `-m`；没有 `-m` 时取这个终端的环境变量 `TAU_MODEL` | 作为这次打开的会话的模型。打开存档会话时，它优先于会话上次使用的模型 |
| 权限档位 | `--permission-mode`；没有时取这个终端的环境变量 `TAU_PERMISSION_MODE` | 作为这次打开的会话的档位 |
| 不存档 | `--no-session` | 新开的会话不写存档 |

模型和权限档位只在**服务为这次请求新建会话，或者从磁盘加载会话**时应用。以下两种情况不应用，会话保持原样：

- **接上一个已经在服务内存里的会话**。例如 `tau -c` 找到的最近会话正在另一个终端里开着，或者你刚退出、它还没有卸载。要改它的模型或档位，接上之后用 `/model`、`/mode`。
- **`--session <文件路径>`**。按路径打开会话文件时，`-m`、`TAU_MODEL`、`--permission-mode`、`TAU_PERMISSION_MODE` 都不带过去，模型和档位按下面“没有带”的规则确定。用 `--session <id 或名字>` 打开同一个会话则会带过去。

TUI 只在打开第一个会话时带这两项；之后在 TUI 里 `/new`、`/resume` 开的会话不带。`--mode acp` 对它打开的每个会话都带。`--no-session` 只对新开的会话有意义：和 `-c` 或 `--session` 一起用时，打开的仍然是那个存档会话，之后的对话照常写进它的文件。

没有带模型时，会话的模型这样确定：

1. 打开的是存档会话，并且它上次使用的模型还在服务的模型表里：用那个模型。服务本身以 `-m` 启动时跳过这一步。
2. 否则，用这个客户端在这次连接里上一次切换到的模型（在 TUI 里用 `/model` 换过）。
3. 否则，用服务的默认模型：服务启动时的 `-m`，或全局设置的 `defaultProvider`、`defaultModel`。

带过去的模型不在服务的模型表里时，它被当作服务默认服务商上的一个模型 id 使用。在一个会话里切换模型只影响这个会话，不改变服务的默认模型，也不影响其他客户端开的会话。

没有带权限档位时，会话的档位这样确定：

1. 设置里有 `permissions.defaultMode`（全局设置，或会话所在目录受信任的项目设置）：用它。服务本身以 `--permission-mode` 或环境变量 `TAU_PERMISSION_MODE` 启动时跳过这一步。
2. 否则，用服务当前的默认档位。它起初是服务启动时的 `--permission-mode` 或 `TAU_PERMISSION_MODE`，都没有时是 `supervised`。

服务当前的默认档位会被改变：在一个打开时没有带档位的会话里换档（TUI 的 `/mode` 或 Shift+Tab），或者这个会话按第 1 步用了设置里的档位，这个档位同时成为服务的默认档位。之后按第 2 步确定档位的会话都从它开始，不论是哪个客户端、哪个目录开的。例如你在一个会话里执行了 `/mode bypass`，之后在别的目录新开的会话也会以 `bypass` 开始。要避免这一点，在全局设置里写上 `permissions.defaultMode`，或者每次运行都带 `--permission-mode`：带了档位打开的会话，换档只影响它自己。不带参数的 `/mode` 显示会话当前的档位。

**版本可以不同。** TUI 和服务版本不一致时仍然连接，并提示 `Resident server v… ≠ tau v… · tau serve restart`。

## 远程设备：手机和网页客户端

常驻服务可以另开一个 WebSocket 端口，让手机等设备通过浏览器使用同一批会话。网页客户端能列出服务持有的会话和各目录最近的会话，新开会话，查看实时输出，回答审批和对话框，发消息，中止运行，切换模型和权限档位，给会话改名，压缩上下文。它不显示扩展自己绘制的界面组件。这套功能有自动化测试覆盖，真实手机上的验证情况见 [真机验收清单](../internals/device-acceptance.md)。

1. 从源码运行时先构建网页客户端：`npm run build:web`。没有构建时，页面只显示 `tau's web client is not built here`。
2. 开启远程访问：

   ```bash
   tau serve remote on                              # listens on ws://0.0.0.0:7700
   tau serve remote on --listen ws://127.0.0.1:7700 # or pick the address
   ```

   这条命令把地址写进全局设置的 `daemon.remote.listen`，并重启正在运行的服务；服务没有在运行时只写设置，不会把服务启动起来，下次启动时生效。重启时不带任何选项：如果服务当初是用 `tau serve start <选项>` 启动的，之后要再执行一次 `tau serve restart <选项>`。`--listen` 必须紧跟在 `on` 后面；地址只接受 `ws://HOST:PORT` 的形式，端口省略时为 7700。命令输出一行 JSON：`status`（`on` 或 `off`）、`listen`、`restarted`（是否重启了服务）和一句提醒未加密的 `note`。
3. 配对一台设备：

   ```bash
   tau serve pair --name phone
   ```

   终端里显示一个 6 位配对码、这台电脑可以被访问的网址（形如 `http://192.168.1.5:7700/#pair=483920`）和一个二维码。监听地址是 `0.0.0.0` 时，这台电脑每个网卡的 IPv4 地址各列一个网址，二维码对应第一个。配对码只能用一次，10 分钟内有效，输错 5 次作废；再次执行 `tau serve pair` 会让上一个码失效。`--name` 是这台设备在列表里的名字；省略时用配对页面上填的名字，都没有时是 `device`。重名时自动加 `-2`、`-3`。加 `--json` 时只输出 `{ code, expiresAt, urls }`。
4. 用手机扫二维码或打开网址。配对成功后浏览器保存一个设备令牌，之后直接打开网址即可。

管理已配对的设备：

```bash
tau serve devices          # list devices: name, pairedAt, lastSeenAt, connected
tau serve revoke phone     # forget a device; its open connections are closed
tau serve remote off       # turn remote access off (restarts a running server)
```

`tau serve devices` 输出 `{ devices, listen }`，`tau serve revoke <名字>` 输出 `{ revoked }`（没有这个名字的设备时为 `false`）。`pair`、`devices`、`revoke` 都要求服务正在运行并且已经开启远程访问。

### 安全

- **每个远程连接都要设备令牌**，从本机回环地址连进来也一样。服务只保存令牌的 SHA-256。
- **浏览器请求的 `Origin` 必须是这个服务自己**，其他网站的页面连不上。不带 `Origin` 头的请求（不是浏览器发的，例如你自己写的客户端）不受这一条限制，但仍然需要设备令牌。
- **远程设备不能管理服务**：不能配对或撤销设备，不能停止服务，也不能让服务启动 MCP 服务器程序。这些只对本机的客户端开放。
- **不带 TLS。** 局域网内是明文的 `http` 和 `ws`，同一网络里的人能看到流量。离开局域网或需要加密时，请通过隧道访问（例如 Tailscale 的 `tailscale serve --bg 7700`），这时可以把监听地址绑在 `127.0.0.1`。
- 服务每 30 秒向各连接发一次 ping，没有回应的连接（例如手机已经离开）会被断开。

远程端口上的路径：

| 路径 | 内容 |
|---|---|
| `GET /` 及其他路径 | 网页客户端的静态文件；找不到的路径返回首页 |
| `GET /readyz` | 返回 `ok`，用于探活 |
| `POST /pair` | 请求体 `{ code, name? }`（JSON），返回 `{ name, token }`。配对码不对、过期或已用过时返回 403 和 `{ error }`。`tau serve pair --name` 给过名字时以它为准 |
| WebSocket `/rpc` | `tau/1` 协议，一帧一条消息。`Origin` 不符时返回 403 |

## 在前台运行

`tau serve` 不带 `start` 时在前台运行，适合自己写的客户端把它当子进程，或者调试：

```bash
tau serve                                    # stdio: one JSON-RPC message per line on stdin/stdout
tau serve -m deepseek/flash --permission-mode supervised
tau serve --listen unix://                   # the local socket (a named pipe on Windows), in the foreground
tau serve --listen unix:///tmp/my-tau.sock   # a socket of your choice
tau serve --listen unix:// --remote ws://127.0.0.1:7700   # with remote access
```

`--listen` 默认是 `stdio`，这时只有一个客户端（启动它的进程），标准输入关闭后服务退出。`--listen` 只接受 `stdio`、`unix://` 和 `unix://路径`，其他值报错退出。`tau serve` 后面可以跟 `tau` 的普通选项，它们是这个服务里所有会话的默认值。日志写到标准错误，标准输出只有协议消息。

以 `unix://` 监听时，按一次 Ctrl+C 开始有宽限期的停止（宽限期取服务启动时读到的 `daemon.shutdownGraceSeconds`），再按一次立即退出。`unix://` 后面不带路径就是常驻服务的默认地址，TUI 会连上它，`tau serve status` 和 `tau serve stop` 也对它有效；自己指定路径的服务不写 `daemon.json`，只有知道这个路径的客户端能连。在 Windows 上“路径”是一个命名管道的名字，例如 `unix://\\.\pipe\my-tau`。

远程访问只在以 `unix://` 监听时有效：给了 `--remote` 用它的地址，没给时用全局设置的 `daemon.remote.listen`（有的话）。以 `stdio` 运行的服务不开远程端口，也不接受 `server/shutdown`、`server/pair` 等服务管理方法。

## `tau/1` 协议参考

协议的类型定义在 `@yophon/tau-protocol` 包里（[`packages/protocol/src/types.ts`](../../../packages/protocol/src/types.ts)），以它为准。协议只增加字段，不改已有字段的含义。下文里“服务端”指持有会话的一方：常驻服务，或者 TUI、`--mode rpc`、`--mode acp` 在自己进程里启动的那一份。

### 传输与握手

消息是 JSON-RPC 2.0。客户端和服务端都可以发请求和通知。

| 传输 | 怎么用 | 说明 |
|---|---|---|
| 标准输入输出 | `tau serve`（`--listen stdio`） | 一行一条消息（UTF-8，以 `\n` 结尾）；只有一个客户端，就是启动它的进程 |
| 本机 socket | `tau serve --listen unix://[PATH]`，或常驻服务 | 一行一条消息；每个连接是一个客户端。默认地址见上文“管理命令”，也可以从 `daemon.json` 的 `address` 读到 |
| WebSocket | 常驻服务开启远程访问后的 `/rpc` | 一帧一条消息；`initialize` 必须带设备令牌 |
| 进程内 | `createMemoryTransportPair()` | 对象直接传递，不经过 JSON |

客户端必须先发 `initialize`，在此之前的请求都以 `-32600`（`Call initialize first`）拒绝：

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"my-client"},"protocolVersion":"tau/1","capabilities":{"nativeEvents":true}}}
{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"name":"tau","version":"0.2.0"},"protocolVersion":"tau/1"}}
```

`initialize` 的参数：

| 字段 | 含义 |
|---|---|
| `clientInfo` | `{ name, version? }` |
| `protocolVersion` | 必须是 `"tau/1"`，否则以 `-32600` 拒绝（`Unsupported protocol version …; this server speaks tau/1`） |
| `capabilities.nativeEvents` | 要内核的原样数据（见“原样数据”）。完整客户端用它维护对话的镜像 |
| `capabilities.stateEvents` | 只要会话状态（`thread/state/changed`，加入结果也带 `state`），不要其余原样数据。适合轻量客户端显示顶栏 |
| `capabilities.sessionEvents` | 要 JSON 模式的事件记录（`thread/sessionEvent`），即 `tau --mode json` 打印的那些 |
| `capabilities.width` | 客户端的列数，扩展的组件按它绘制；变化时调用 `client/resize`。没有给时按 80 列 |
| `auth` | `{ token }`：配对得到的设备令牌。WebSocket 连接必须带；没带或不对时以 `-32600`（`This device is not paired (tau serve pair)`）拒绝并断开 |

其他约定：

- 不是 JSON 的行或帧，以及不是 JSON 对象的消息（数字、字符串、`null`、数组）被丢弃，不应答。
- 应答按 `id` 对应，顺序不一定与请求相同。
- 服务端发起的请求，`id` 以 `s` 开头（如 `"s1"`）。
- 客户端不认识的服务端请求应答 `-32601` 即可，服务端会等其他客户端回答。

### 错误码

除 JSON-RPC 的标准错误码（`-32700`、`-32600`、`-32601`、`-32602`、`-32603`）外：

| 代码 | 含义 |
|---|---|
| `-32000` | 连接已关闭，请求没有得到应答 |
| `-32001` | 被扩展拒绝。`data.by` 是 `"switch"`（换会话）或 `"fork"`（分叉） |
| `-32002` | 会话正忙：它在做另一件事 |

常见的错误原文：

| 代码 | 消息 | 什么时候 |
|---|---|---|
| `-32600` | `Call initialize first` | 连接后还没有 `initialize` 就发了别的请求 |
| `-32600` | `The server is shutting down` | 服务正在停止，开始新工作的方法（开会话、`turn/start`、各种任务、`command/run`、`shortcut/run`）被拒绝 |
| `-32600` | `No turn is running` | 没有一轮在运行时调用 `turn/steer`、`turn/followUp` |
| `-32600` | `No session file (--no-session)` | 对一个不存档的会话调用 `thread/fork`、`thread/setName` |
| `-32600` | `Session <id> is open; it cannot be deleted` | `thread/delete` 的目标在服务内存里 |
| `-32600` | `Only this machine's clients …`、`Remote access is off (tau serve remote on)`、`This server is not stopped this way` | 见“服务管理” |
| `-32601` | `Method not found: <方法>` | 方法名不存在 |
| `-32602` | `Session <id> is not loaded; call thread/resume first` | 对一个不在服务内存里的会话调用了需要它已加载的方法 |
| `-32602` | `No session <id> in <目录>` | 在这个目录的存档里找不到这个会话 |
| `-32602` | `Unknown permission mode <值>`、`Unknown reasoning level <值>` | 档位或推理强度不在取值范围内 |
| `-32602` | `input is text or a list of text and image blocks` | `input` 的形状不对 |
| `-32603` | `Compaction failed: …`、`Reload failed: …`、`Command failed: …` | 任务执行中出错 |

### 会话

协议里的会话叫 thread，就是 `tau` 的一个会话，`id` 相同，默认存在 `~/.tau/sessions` 下。客户端“订阅”一个会话之后才收到它的通知和请求；`thread/start`、`thread/resume`、`thread/import`、`thread/fork` 都会订阅。

一个服务可以管多个目录，方法用 `cwd` 指定目录（相对路径按服务启动时的目录解析）。不给 `cwd` 时：`thread/start`、`thread/resume`、`thread/import` 用 `previousThreadId` 指的那个会话的目录，没有时用服务启动时的目录；`thread/list`、`thread/read`、`thread/delete`、`thread/setName` 直接用服务启动时的目录。常驻服务启动时的目录是家目录，所以连常驻服务的客户端应当总是给 `cwd`。

| 方法 | 参数 → 结果 |
|---|---|
| `thread/start` | `{ cwd?, model?, permissionMode?, ephemeral?, previousThreadId?, parentSession?, mcpServers? }` → 加入结果。开一个新会话并订阅它。`ephemeral` 的会话不存档；不给 `ephemeral` 而给了 `previousThreadId` 时，沿用那个会话是否存档。`parentSession` 记下新会话来自哪个会话（文件或 id） |
| `thread/resume` | `{ threadId, afterSeq?, cwd?, model?, permissionMode?, previousThreadId?, mcpServers? }` → 加入结果。会话不在内存里时从 `cwd` 的存档打开；已在内存里（包括正在运行）时直接接上。`model`、`permissionMode`、`mcpServers` 只在这次从磁盘打开时生效，不改变已在内存里的会话 |
| `thread/import` | `{ path, copy, cwd?, previousThreadId? }` → 加入结果。打开别处的会话文件：`copy` 为真时先复制进 `cwd` 的会话目录，否则就地打开。它没有 `model`、`permissionMode`、`mcpServers` 参数 |
| `thread/fork` | `{ threadId, entryId?, position? }` → 加入结果。复制会话并转到副本。给了 `entryId` 时复制到该条目之前（`position` 默认 `"before"`），`position: "at"` 时包含该条目；不给时复制整个会话。源会话必须在内存里并且已存档 |
| `thread/unsubscribe` | `{ threadId }` → `{ status }`：`unsubscribed`、`notSubscribed` 或 `notLoaded` |
| `thread/list` | `{ cwd?, allDirectories?, limit? }` → `{ threads }`。某个目录的存档会话，以及在这个目录里新开、还没写盘的会话。`allDirectories` 为真时列出各个目录的存档会话，从新到旧，最多 `limit` 条（默认 50）；存在 `~/.tau/sessions` 以外的不在其中。TUI、`--mode rpc` 在自己进程里启动的服务端不支持 `allDirectories`（`-32600`） |
| `thread/loaded/list` | `{}` → `{ threads }`。服务内存里的全部会话，不分目录，带 `clients`、`waiting` 和 `preview` |
| `thread/read` | `{ threadId, cwd? }` → `{ thread, items }`。读对话内容，不订阅 |
| `thread/delete` | `{ threadId, cwd? }`。删除存档会话的文件；内存里的会话不能删 |
| `thread/setName` | `{ threadId, name, cwd? }`。内存里的或存档的会话都可以 |

`thread` 对象（`ThreadInfo`）：

| 字段 | 含义 |
|---|---|
| `id`、`name?`、`cwd` | 会话的 id、名字、所在目录 |
| `model` | `provider/id` 或模型 id。会话不在内存里时（`loaded: false`），这里是服务的默认模型，不是它上次使用的 |
| `status` | `"idle"` 或 `"running"` |
| `loaded?` | 服务当前是否把它放在内存里 |
| `createdAt?`、`updatedAt?` | 开始时间、最后变动时间（ISO 格式） |
| `preview?` | 第一句用户消息，最多 500 个字符 |
| `messageCount?`、`filePath?`、`parentSession?` | 消息条数、会话文件、分叉自哪个会话 |
| `clients?`、`waiting?` | 订阅它的客户端数、等待回答的审批和对话框数（`thread/loaded/list`） |

**加入结果**（`JoinResult`）是 `{ thread, events, seq?, items?, messages?, state? }`，内容取决于客户端的类型：

| 客户端 | 得到什么 |
|---|---|
| 声明了 `nativeEvents` | `messages`（当前这一轮之前的对话，内核消息）、`state`、`events`（当前这一轮的通知；没有在运行时为空） |
| 其他，带了 `afterSeq` 且它还在服务端的日志里 | `events` 是 `afterSeq` 之后的通知 |
| 其他 | `items`（当前这一轮之前的对话）和 `events`（当前这一轮的通知） |

`seq` 是生成结果时会话的最新编号。声明了 `nativeEvents` 的客户端带不带 `afterSeq` 得到的都一样。后两种客户端声明了 `stateEvents` 时结果里另有 `state`。加入之后，仍在等待回答的服务端请求会补发给这个客户端。

**开会话时的项目信任问题。** 目录里有未被信任的项目级资源时，服务端在会话打开途中向发起请求的客户端发一个 `ui/request`（`kind: "confirm"`，`threadId` 为空字符串）。客户端回答不了（不处理这个请求、或者回答取消）时按“不信任”处理并记录下来，项目级的扩展、设置、技能和 MCP 服务器不加载。

**客户端带来的 MCP 服务器。** `mcpServers` 是 `[{ name, command?, args?, env?, url?, headers? }]`，在会话的工作区里启动，会话卸载时停止；与 `~/.tau/mcp.json` 里同名的，以客户端给的为准。`name` 为空、`command` 和 `url` 都没有的条目被忽略。只接受本机的客户端：远程设备带它时以 `-32600` 拒绝。服务以 `--no-mcp` 启动时一个也不启动。

**换会话。** `previousThreadId` 表示调用者离开那个会话。它的扩展先收到 `session_before_switch`，拒绝时请求以 `-32001`（`data.by: "switch"`）失败。如果只有调用者订阅着旧会话、它空闲、并且目标在同一个目录，旧会话的工作区和扩展直接转去服务新会话，不会再启动第二套扩展和 MCP 服务器；否则调用者退订旧会话，新会话单独打开。几个客户端同时打开同一个存档会话时只打开一次。

扩展要求退出时会话结束，订阅者收到 `thread/closed`。

### 轮

| 方法 | 参数 → 结果 | 说明 |
|---|---|---|
| `turn/start` | `{ threadId, input }` → `{ turnId, queued }` | 发一句话。会话正在运行或在做别的任务时排队（`queued: true`） |
| `turn/steer` | `{ threadId, input }` → `{ disposition? }` | 插进正在运行的这一轮 |
| `turn/followUp` | `{ threadId, input }` → `{ disposition }` | 排在正在运行的这一轮之后 |
| `turn/interrupt` | `{ threadId }` | 停下当前这一轮或正在做的任务。等待中的审批算拒绝，对话框算取消 |

`input` 是字符串，或者 `[{ "type": "text", "text" }, { "type": "image", "data": "<base64>", "mimeType" }]`；其他形状以 `-32602` 拒绝。`disposition` 为 `"queued"` 表示已排入，`"handled"` 表示有扩展把它接走了。没有一轮在运行时，`turn/steer` 和 `turn/followUp` 以 `-32600`（`No turn is running`）失败。

会话是共享的：任何订阅了的客户端都能发消息和中止。`turn/start` 让一轮立刻开始时，它的 `turn/started` 通知先于 `turn/start` 的应答到达。

### 任务

除了轮，一个会话同一时间只做一件事：压缩、在会话树里移动、`!` 命令、重新加载、交接。这些统称任务。会话正忙时再发起任务，以 `-32002` 失败（`Busy: a turn is running`、`Busy: a compaction is running` 等）；这期间的 `turn/start` 排到任务之后。`turn/interrupt` 也能停下正在做的任务。任务开始和结束时有通知 `thread/task/started { kind, activity }` 和 `thread/task/ended { kind, error? }`，`kind` 是 `compaction`、`navigate`、`bash`、`reload`、`handoff` 之一。

“任务”“会话设置与读取”“扩展的界面”三节的表里，方法都要带 `threadId`（`client/resize` 除外），表里只列其余参数。

| 方法 | 参数 → 结果 |
|---|---|
| `thread/compact` | `{ instructions? }` → `{ compacted, summary?, tokensBefore?, cancelled? }`。`cancelled` 是 `"extension"`（扩展取消）或 `"interrupted"`（被中止） |
| `thread/navigate` | `{ entryId, summarize?, customInstructions? }` → `{ cancelled, interrupted?, editorText? }`。移动到会话树的某个条目；`summarize` 默认为真，给离开的分支写一段摘要。目标是自己的一句话时，那句话在 `editorText` 里。分支摘要失败时，服务端用 `ui/request` 问是否不带摘要移动。被 `turn/interrupt` 中止时 `cancelled` 和 `interrupted` 都为真 |
| `thread/bash` | `{ command, record }` → `{ output, exitCode, cancelled, reason?, recorded, stdout?, stderr? }`。运行一条 `!` 命令；`record` 为真时结果进入上下文。`output` 是显示用的合并文字，`stdout`、`stderr` 是分开的原文。扩展拒绝或命令为空时 `cancelled: true`、`exitCode: -1` 并带 `reason`；被中止时 `cancelled: true`、没有 `reason`。输出同时以一个 `bash` 工具调用的事件发给原样客户端 |
| `thread/reload` | 重新加载扩展、设置和上下文文件。失败时请求以 `-32603`（`Reload failed: …`）结束，旧的继续使用，`thread/task/ended` 带 `error`。会话移进或移出 worktree 后，服务端在这一轮结束时自动做一次 |
| `thread/handoff` | `{ goal }` → `{ prompt?, cancelled? }`。生成一段带走要点的提示词（模型什么都没写时为空字符串）。客户端随后用 `thread/start { previousThreadId, parentSession }` 开新会话 |
| `thread/aside` | `{ question, exchanges?, asideId? }` → `{ text, toolCalls, stopReason }`。旁白提问：不占任务位，运行中也能问，不进入对话。`exchanges` 是之前的旁白问答（`[{ question, answer }]`），由客户端自己保存并带上，服务端取最近 20 组；旁白不执行工具，`toolCalls` 是模型在回答里要求调用工具的次数。回答的文字边写边以 `thread/aside/delta { threadId, asideId?, delta }` 发给提问的客户端（这个通知不带 `seq`） |

### 会话设置与读取

| 方法 | 参数 → 结果 |
|---|---|
| `thread/state` | → 会话状态（见下表） |
| `thread/setModel` | `{ model }` → `{ model? \| cancelled? }`。`model` 是 `models.json` 里的 `provider/id` 或模型 id。扩展可以拒绝（结果是 `cancelled: { reason? }`）或改写（结果的 `model` 是实际换成的那个） |
| `thread/setThinking` | `{ level? }` → `{ level? \| cancelled? }`。推理强度：`none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`；省略表示模型默认值。扩展拒绝时结果是 `cancelled: { reason? }` |
| `thread/setPermissionMode` | `{ mode }`。权限档位：`read-only`、`supervised`、`ci`、`accept-edits`、`autonomous`、`bypass` |
| `thread/setActiveTools` | `{ names }`。启用的工具，整个列表替换 |
| `thread/setLabel` | `{ entryId, label? }`。会话树里条目的标签；省略 `label` 是去掉标签 |
| `thread/entries` | → `{ entries, leafId }`。会话树的全部条目和当前位置。不存档的会话是 `{ entries: [], leafId: null }` |
| `thread/clearQueue` | → `{ steering, followUp }`。取回排队的消息（文字） |
| `thread/escape` | 输入框为空且会话空闲时的 Esc：通知扩展（自定节奏的 `/loop` 据此停止等待） |
| `thread/backgroundCommand` | → `{ moved }`。把前台运行的命令移到后台 |
| `thread/backgroundTasks` | → `{ tasks }`。工作区的后台命令 |
| `thread/stopBackgroundTask` | `{ taskId }` → `{ task }` |
| `thread/checkpoints` | → `{ available, checkpoints }`。代码检查点，每个有 `id`、`label`、`timestamp`、`files`（`[{ path }]`）；关闭了检查点时 `available` 为 `false` |
| `thread/restoreCheckpoint` | `{ checkpointId }` → `{ restored, deleted }`。把之后改过的文件还原；两个字段是被还原和被删除的文件路径。关闭了检查点时以 `-32600`（`Checkpoints are off`）失败 |

会话状态（`ThreadState`）：

| 字段 | 含义 |
|---|---|
| `id`、`name?`、`sessionFile?`、`parentSession?` | 会话的标识和文件 |
| `cwd` | 会话当前所在的目录（进入 worktree 会改变它） |
| `model`、`modelChoices` | 当前模型和可选的模型 |
| `thinkingLevel?`、`permissionMode` | 推理强度、权限档位 |
| `sessionUsage`、`contextUsage` | 累计用量、上下文占用的估计 |
| `tools` | `{ all, active }`：全部工具（`name`、`description`、`exposure`、`parameters`）和启用的工具名 |
| `running`、`task?`、`queued` | 是否有一轮在运行、正在做的任务（`{ kind, activity }`）、是否有排队的消息 |
| `lastSessionStart` | 最近一次会话启动的原因：`startup`、`resume` 或 `reload` |
| `extensionsVersion` | 每次重新加载后加一：命令、渲染器、界面组件都要重新读取 |
| `extensions` | 扩展注册内容的计数（工具、命令、快捷键、各类渲染器、组件、状态项、诊断、自动补全、Markdown 变换） |
| `foregroundCommands` | 前台正在运行的命令数 |
| `projectTrusted?` | 项目级的资源和设置是否被信任 |
| `workingDirectories?` | 工作目录以外、会话另外可以工作的目录：设置里的 `permissions.additionalDirectories`、服务端启动时命令行的 `--add-dir` 和会话里用 `/add-dir` 加的。不含工作目录本身（它在 `cwd` 里）；没有附加目录时是空数组 |

### 通知

服务端发给客户端的消息按“断线后能不能补回来”分三种。写客户端时要分清，否则重连后会丢内容或者重复显示：

| 种类 | 有哪些 | 带 `seq` | 断线后 |
|---|---|---|---|
| 进日志的会话通知 | 下面“通知”表里的全部，以及“原样数据”里的 `thread/event`、`thread/messages/appended`、`thread/messages/reset` | 是 | 可以补发：用 `thread/resume { afterSeq }` 取回 `afterSeq` 之后的 |
| 不进日志的会话通知 | `thread/state/changed`、`thread/sessionEvent` | 是 | 不补发。状态不需要补：加入结果里的 `state` 总是最新的。`thread/sessionEvent` 断线期间的记录就丢了 |
| 只发给一个连接的临时通知 | `thread/aside/delta`（旁白回答的增量） | 否 | 不补发。它只发给发起 `thread/aside` 的那个连接，连接断了，这次请求连同它的应答一起失去 |

`seq` 在一个会话内递增，每条带 `seq` 的通知也都带 `threadId`。客户端记住最后收到的 `seq`，断线后用 `thread/resume { afterSeq }` 补齐。服务端为每个内存里的会话保留最近 20000 条进日志的通知；`afterSeq` 已经不在这个范围里时，加入结果改为给整个对话的快照，见上文“加入结果”。不进日志的通知和只发给部分客户端的通知也占用编号，所以一个客户端看到的 `seq` 可能不连续，不要把不连续当成丢消息。

`seq` 和日志只存在于内存里。会话从内存卸载后再次加载，或者服务重启之后，编号从 1 重新开始，旧的 `afterSeq` 对应的已经不是原来那条通知，协议里也没有字段标明会话被重新加载过。所以 `afterSeq` 只适合短暂断线（会话还在内存里）之后的补齐；断线超过 60 秒、或者知道服务重启过时，不要带 `afterSeq`，用加入结果里的快照重建对话。加入结果的 `seq` 比你记住的 `afterSeq` 小，说明编号已经重新开始。

服务端发来的**请求**（审批、对话框）不属于以上三种：仍在等回答的请求在客户端加入会话后重新发给它，见 [服务端发给客户端的请求](#服务端发给客户端的请求)。

| 通知 | 参数 |
|---|---|
| `thread/status/changed` | `{ status }` |
| `turn/started` | `{ turnId, input? }`。`input` 是 `turn/start` 发的那句话；会话自己继续运行时没有 |
| `item/started` | `{ turnId?, item }` |
| `item/agentMessage/delta` | `{ itemId, delta }` |
| `item/reasoning/textDelta` | `{ itemId, delta }` |
| `item/tool/outputDelta` | `{ itemId, delta }`。工具运行中的输出 |
| `item/completed` | `{ turnId?, item }` |
| `turn/completed` | `{ turnId, stopReason, aborted, errorMessage? }`。`stopReason` 是最后一条回复的结束原因：`stop`（正常结束）、`length`（被长度上限截断）、`toolUse`（停在工具调用之后）、`error`、`aborted` |
| `thread/notice` | `{ level, text, turnError? }`。不属于对话的提示：扩展的通知、重试、错误。`level` 是 `info`、`warning` 或 `error`；`turnError` 为真表示这一轮因这个错误失败 |
| `thread/task/started`、`thread/task/ended` | 见“任务” |
| `thread/closed` | `{ reason: "shutdown" }`。扩展要求退出，会话结束 |
| `serverRequest/resolved` | `{ requestId }`。某个服务端请求已经有了结果（有人回答、超时或被取消），客户端应关掉对应的对话框 |

条目（`item`）是给轻量客户端用的对话单位：

| `type` | 其余字段 |
|---|---|
| `userMessage` | `id`、`content`（形状同 `input`） |
| `agentMessage` | `id`、`text` |
| `reasoning` | `id`、`text` |
| `toolCall` | `id`、`toolCallId`、`toolName`、`args`、`status`（`running`、`completed`、`failed`）、`result?`（结果的文字） |
| `compaction` | `id`、`summary` |

### 原样数据

声明了 `nativeEvents` 的客户端另外收到内核自己的数据，可以据此维护一份与服务端一致的对话。这些数据的形状是内核的消息和事件，在协议包里只做了宽松的类型标注。

| 通知 | 参数 |
|---|---|
| `thread/event` | `{ event }`。内核的 Agent 事件（`agent_end` 不带消息列表）。`!` 命令的输出也以一个 `bash` 调用的 `tool_start`、`tool_update`、`tool_result` 出现 |
| `thread/messages/appended` | `{ start, messages }`。对话从下标 `start` 起追加了这些消息 |
| `thread/messages/reset` | `{ messages }`。对话不是以追加的方式变化的（压缩、在会话树里移动、重新加载），整体替换 |
| `thread/state/changed` | `{ state }`。会话状态。不进日志，加入时总是给最新的；声明了 `stateEvents` 的客户端也会收到 |

客户端用加入结果里的 `messages`，加上 `appended` 和 `reset` 两种通知维护镜像。

`thread/sessionEvent { record }` 只发给声明了 `sessionEvents` 的客户端，`record` 是一条 JSON 模式的事件记录（见 [程序化驱动](automation.md#输出)）。它不进日志，加入结果里没有它，断线期间的记录不补发。

### 扩展的界面

扩展的渲染器、组件、状态项和命令都在服务端运行，结果以数据发给客户端。渲染结果（`Rendered`）是 `{ kind: "text", text }`、`{ kind: "markdown", text }`（客户端按自己的宽度排版）或 `{ kind: "lines", lines }`（组件按给定宽度画好的行）。没有渲染器处理时结果是空对象，客户端用自己的默认画法；渲染器抛错时结果是 `failed: { renderer, error }`。表里的 `width` 不给时用 `initialize` 或 `client/resize` 报的列数，再没有就是 80。

| 方法 | 参数 → 结果 |
|---|---|
| `render/tool` | `{ event, width }` → `{ rendered? \| failed? }`。`event` 含 `phase`（`start`、`update`、`result`）和工具调用 |
| `render/message` | `{ message, width }` → `{ rendered? \| failed? }` |
| `render/entry` | `{ entry, width }` → `{ rendered? \| failed? }`。`rendered` 还可以是选择器里的一行：`{ kind: "label", label, description? }` |
| `markdown/transform` | `{ items }` → `{ texts }`。在客户端绘制前让扩展变换 Markdown 文本。每项有 `text`、`messageType`（`user`、`assistant`、`assistant-thinking`）、`isStreaming`、`availableWidth`；`texts` 与 `items` 一一对应 |
| `surfaces/read` | `{ width, parts? }` → `{ status, widgets }`。`status` 是页眉页脚各状态项的文字；`widgets` 的每项有 `name`、`placement`（`above-editor` 或 `below-editor`）、`clickable`，以及 `rendered` 或 `error`。`parts` 是 `["status"]`、`["widgets"]` 或两者，默认两者都取 |
| `widget/click` | `{ name }`。点击组件 |
| `diagnostics/read` | → `{ lastSessionStart, counts, resources?, resourcesError?, items }`。`counts` 同会话状态的 `extensions`；`resources` 是技能和提示词模板路径的个数；`items` 的每项有 `name`，以及 `result` 或 `error` |
| `command/list` | → `{ commands, shortcuts }`。扩展注册的命令和快捷键。命令有 `name`、`description`，可能有 `source`（`skill`、`prompt`、`mcp`）、`hidden`（不列在菜单里，但输入了能运行）、`completes`（有参数补全）；快捷键有 `name`、`key`、`description`。客户端自己的内置命令不在其中 |
| `command/run` | `{ name, args }` → `{ output? \| turn? \| blocked? \| unknown? }`。`output` 是命令给出的文字；命令要发出提示词时，服务端把它作为一轮开始（`turn: { turnId, queued }`）；被钩子拦下时是 `blocked: { reason? }`；没有这个命令时是 `unknown: true`。四个字段都没有表示命令执行完了、没有输出 |
| `command/complete` | `{ name, prefix }` → `{ items }`。命令参数的补全，每项是 `{ value, label, description? }`；命令不提供补全时 `items` 为 `null` |
| `shortcut/run` | `{ name }` → 同 `command/run` |
| `completion/request` | `{ lines, line, col, force?, base? }` → `{ items, prefix }` 或 `null`。扩展提供的输入补全。`base` 是客户端自己的补全结果，作为补全链的最底层 |
| `completion/apply` | `{ lines, line, col, item, prefix }` → `{ lines, line, col }` 或 `null`。应用一项补全；`null` 表示这一项是客户端自己的，由客户端应用 |
| `client/resize` | `{ width }`。客户端的列数变了（这个方法不带 `threadId`） |

MCP 服务器的提示词在它启动完成后才注册成命令，所以客户端找不到某个命令时应当重新读一次 `command/list`。组件不接收按键，协议里没有转发按键的方法。

### 服务端发给客户端的请求

审批和对话框由服务端作为请求发给**所有**订阅了会话的客户端，同一个请求在各客户端上的 `requestId` 相同（各自的 JSON-RPC `id` 不同）。第一个有效的回答生效，随后所有订阅者收到 `serverRequest/resolved`，之后到达的回答被忽略。客户端回答不了（应答错误）时，服务端继续等其他客户端。**没有客户端订阅时请求一直等着**，有客户端加入时补发给它。

请求没有等到回答就结束时按默认值处理：审批算拒绝，对话框算取消。会结束它的情况有 `turn/interrupt`、会话停止、对话框自己的 `timeoutMs` 到时，以及这次工具调用被取消。

开会话途中的项目信任问题是例外：它只发给发起请求的那个客户端，`threadId` 是空字符串，`requestId` 形如 `open1`，没有 `serverRequest/resolved`。

| 方法 | 参数 → 结果 |
|---|---|
| `item/tool/requestApproval` | `{ threadId, requestId, toolCallId, toolName, args, risk, reason?, always?, alwaysKind?, subagent?, rule?, protectedPath?, parentToolCallId?, detached? }` → `{ decision }`，`decision` 是 `"once"`、`"always"` 或 `"deny"` |
| `ui/request` | `{ threadId, requestId, kind, title, message?, options?, placeholder?, prefill?, form?, timeoutMs?, signIn? }` → `{ confirmed? \| value? \| values? \| form? \| cancelled? }` |

`item/tool/requestApproval` 的字段：

| 字段 | 含义 |
|---|---|
| `risk` | `"low"`、`"medium"` 或 `"high"` |
| `reason?` | 为什么要问 |
| `always?` | “总是允许”在这次调用里具体指什么（一段说明文字）。没有这个字段时只应提供“允许一次”和“拒绝” |
| `alwaysKind?` | `"rules"`：保存权限规则；`"edits"`：本会话内放行文件编辑 |
| `subagent?` | 发起调用的子代理 |
| `rule?` | 强制询问的那条规则：`{ kind, text, source? }` |
| `protectedPath?` | 这次写入涉及的受保护路径（这种调用没有“总是允许”） |
| `parentToolCallId?` | 这次调用是另一个工具发起的 |
| `detached?` | 后台子代理的审批，可能比当前这一轮存在得更久 |

`ui/request` 的 `kind` 及对应的回答：

| `kind` | 回答 |
|---|---|
| `confirm` | `{ confirmed: true \| false }` |
| `select` | `{ value }`，取自 `options` |
| `selectMany` | `{ values }`，取自 `options` |
| `input`、`editor` | `{ value }` |
| `form` | `{ form }`。请求里的 `form` 是表单定义（标题和各字段），回答里的 `form` 是填写结果 |

任何一种都可以回答 `{ cancelled: true }` 表示关掉了对话框。`timeoutMs` 到时服务端自己结束这个请求并发 `serverRequest/resolved`。`signIn` 为真表示这是 MCP 服务器的登录页面确认。

### 服务管理

| 方法 | 参数 → 结果 | 限制 |
|---|---|---|
| `server/shutdown` | `{ graceSeconds? }`。不给时用服务启动时读到的 `daemon.shutdownGraceSeconds` | 只有以本机 socket 运行的服务接受（否则 `This server is not stopped this way`），只接受本机的客户端（否则 `Only this machine's clients stop the server`）。先应答再退出 |
| `server/pair` | `{ name? }` → `{ code, expiresAt, urls }` | 只接受本机的客户端（否则 `Only this machine's clients manage devices`）；需要已开启远程访问（否则 `Remote access is off (tau serve remote on)`） |
| `server/devices` | `{}` → `{ devices, listen? }`，每个设备有 `name`、`pairedAt`、`lastSeenAt?`、`connected?` | 同上 |
| `server/revoke` | `{ name }` → `{ revoked }`。被撤销设备的连接立即断开 | 同上 |

“本机的客户端”指通过标准输入输出、本机 socket 或进程内传输连上的客户端；通过 WebSocket 连上的都算远程设备。以上限制的错误码都是 `-32600`。

## 用 `@yophon/tau-protocol` 写客户端

`@yophon/tau-protocol` 没有依赖，可以在 Node 和浏览器里使用。它提供带类型的客户端 `TauClient`、三种传输，以及协议的全部类型（`ClientRequests`、`ServerNotifications`、`ServerRequests` 等，定义在 [`types.ts`](../../../packages/protocol/src/types.ts)）。这个包还没有发布到 npm，安装方法和一个完整可运行的客户端见 [包的 README](../../../packages/protocol/README.zh-CN.md)。

把 `tau serve` 当子进程驱动时，调用的形状是这样的（`<tau>` 换成你克隆仓库的路径；`spawn` 来自 `node:child_process`，`createLineTransport` 和 `TauClient` 来自 `@yophon/tau-protocol`）：

```ts
const tau = ["--disable-warning=ExperimentalWarning", "<tau>/packages/cli/src/main.ts"];
const child = spawn(process.execPath, [...tau, "serve"], { stdio: ["pipe", "pipe", "inherit"] });
const transport = createLineTransport({ write: (line) => child.stdin.write(line) });
child.stdout.setEncoding("utf8").on("data", (chunk: string) => transport.feed(chunk));

const client = new TauClient(transport, { name: "my-client" });
await client.initialize();
const { thread } = await client.startThread();
await client.startTurn(thread.id, "hello");
```

子进程要用 `process.execPath`（当前的 Node）加入口文件来启动。安装页定义的 `tau` 是 shell 别名，`spawn("tau", …)` 找不到它；只有 `tau` 是 `PATH` 上的可执行文件时才能那样写。服务用的模型配置和交互使用时相同（环境变量或 `~/.tau/models.json`），需要先配好。关闭子进程的标准输入，服务就退出。

| 要做的事 | 用什么 |
|---|---|
| 发任意方法 | `client.call(method, params)`，参数和结果都有类型 |
| 常用方法的简写 | `initialize(capabilities?)`、`startThread(params?)`、`resumeThread(threadId, afterSeq?)`、`unsubscribe(threadId)`、`listThreads(cwd?)`、`readThread(threadId)`、`startTurn(threadId, input)`、`steer(threadId, input)`、`interrupt(threadId)`。其余方法（包括带 `cwd`、`model` 的 `thread/resume`）用 `call` |
| 收通知 | `client.on(method, handler)`；`client.on("*", (params, method) => …)` 收全部。返回值是取消订阅的函数 |
| 回答服务端的请求 | `client.handle("item/tool/requestApproval" \| "ui/request", handler)`。每种请求只有一个处理器，再次调用会替换它 |
| 连接关闭时得到通知 | `client.peer.onClose(handler)` |
| 关闭 | `client.close()` |

三种传输：

- `createLineTransport({ write, close?, onError? })`：一行一条消息的字节流（标准输入输出、socket）。收到数据时调用返回对象的 `feed(chunk)`，流结束时调用 `end()`；不调用 `end()`，客户端不知道连接已经关闭，等待中的请求不会失败。
- `createWebSocketTransport(socket, { onError? })`：一帧一条消息，浏览器的 `WebSocket` 和 Node 的 `ws` 都可以。要在连接打开之后再发 `initialize`。
- `createMemoryTransportPair()`：进程内相连的一对，对象直接传递。

几个要点：

- **读回复**：`turn/start` 的应答只表示这一轮开始了或排上了队。回复的文字从 `item/agentMessage/delta` 通知里来，这一轮结束的标志是 `turn/completed` 通知。
- **一定要处理两种请求**：用 `client.handle` 回答 `item/tool/requestApproval`（工具审批）和 `ui/request`（对话框），`ui/request` 至少回答 `{ cancelled: true }`。不处理时客户端自动应答“方法不存在”：审批会一直等别的客户端来回答，这一轮就停在那里；开会话途中的项目信任问题会被当作“不信任”并记录下来。
- **连常驻服务**：用 `net.connect(address)` 连上本机 socket，把它接到 `createLineTransport` 上。地址可以从 `~/.tau/daemon/daemon.json` 的 `address` 读到。连常驻服务时给 `thread/start`、`thread/resume`、`thread/list` 带上 `cwd`，否则用的是服务启动时的目录（家目录）。
- **WebSocket 要带令牌**：`client.initialize()` 没有传令牌的参数，这时用 `client.call("initialize", { clientInfo, protocolVersion: "tau/1", capabilities, auth: { token } })`。
- **请求失败**时 `call` 抛出 `JsonRpcError`，带 `code` 和 `data`。连接断开时，未完成的请求以 `-32000` 失败。

## 与 JSON、RPC、ACP 模式的关系

`--mode rpc` 和 `--mode acp` 都是 `tau/1` 上的适配层：它们把各自协议的命令转成上面的方法，把通知转成各自协议的事件。`--mode rpc` 总是在自己的进程里启动一份服务端；`--mode acp` 和 TUI 一样优先连常驻服务，所以编辑器、终端和手机接的是同一批会话。两者的用法见 [程序化驱动](automation.md)。

## 排错

| 现象 | 原因和处理 |
|---|---|
| 启动 TUI 时提示 `Could not start the resident server (…)` | 后台服务没能启动，这次在自己的进程里运行。看 `~/.tau/daemon/serve.log` 的末尾几行 |
| `tau serve start` 输出 `tau serve did not start` 加几行日志 | 服务启动后退出了，或者 15 秒内没有应答。后面那几行是 `serve.log` 的末尾，常见的是没有可用的模型配置（例如 `No model in … has a usable API key …`）。修正后重试 |
| `tau serve start` 输出 `Another tau serve answers at …` | 那个地址上有另一个版本的服务。先 `tau serve stop`，或直接 `tau serve restart` |
| `tau serve is already running at …` | 前台启动 `tau serve --listen unix://` 时，同一地址已有服务 |
| 提示 `Resident server v… ≠ tau v… · tau serve restart` | 升级了 `tau` 而服务还是旧的。执行 `tau serve restart` |
| 提示 `Running without the resident server: … is set when the server starts.` | 命令行带了服务启动时固定的选项，这次在自己的进程里运行。要让它对服务生效，用 `tau serve restart <选项>` |
| 没有任何提示，但退出 TUI 后会话没有留在后台、别的客户端也看不到它 | 这次没有使用常驻服务，而且是不打印原因的情况：带了 `--no-daemon`；设置了 `daemon.autoStart: false` 而当时没有服务在运行；或者带了服务启动时固定的选项而当时没有服务在运行。见 [哪些情况不使用常驻服务](#哪些情况不使用常驻服务) |
| 设置了 `daemon.autoStart: false`，`tau` 仍然连上了常驻服务 | 这个设置只阻止自动启动，已经在运行的服务照样会被连接。停掉它（`tau serve stop`），或者这一次带 `--no-daemon` |
| 提示 `Running as administrator: the resident server is not used …` | Windows 的管理员终端不共享常驻服务。在普通终端里启动 |
| 改了 `models.json`、密钥、环境变量，或者 `defaultModel`、`httpProxy` 这类全局设置后不生效 | 这些在服务启动时读取。执行 `tau serve restart` |
| 改了别的设置、`mcp.json`、扩展或 `AGENTS.md` 后，已经开着的会话没有变化 | 这些在服务打开会话时读取，不需要重启服务。在 TUI 里执行 `/reload`，或者新开一个会话，见 [什么时候读取](#什么时候读取) |
| 在当前终端里换了 `TAU_BASE_URL`、`TAU_API_KEY` 后请求仍然发往原来的地址 | 会话在服务里运行，用的是服务启动时的环境变量。在设好变量的终端里执行 `tau serve restart`，或者这一次带 `--no-daemon` |
| `tau -c` 接回的会话换了模型，或者新会话没有用服务的默认模型 | 这个终端的环境变量里设了 `TAU_MODEL`（或者带了 `-m`），它会作为这次打开的会话的模型发给服务，并且优先于会话上次使用的模型。去掉这个变量，见 [这一次运行带给会话的东西](#这一次运行带给会话的东西) |
| 带了 `-m` 或 `--permission-mode`，打开的会话却没有变 | 这个会话已经在服务内存里（别处开着，或者刚退出还没卸载），或者是用 `--session <文件路径>` 打开的。接上之后用 `/model`、`/mode` 改 |
| 新开的会话一开始就是 `bypass` 等不是你设置的档位 | 之前在另一个会话里换过档，它成了服务的默认档位。用 `/mode` 改回来；在全局设置里写 `permissions.defaultMode` 可以固定每个新会话的起始档位，见 [这一次运行带给会话的东西](#这一次运行带给会话的东西) |
| `tau serve start <选项>` 之后选项没有生效，输出里 `status` 是 `running` | 服务已经在运行，`start` 直接返回。用 `tau serve restart <选项>` |
| `--listen … is not supported (stdio, unix:// or unix://PATH; WebSocket comes later)` | `tau serve --listen` 只接受 `stdio` 和 `unix://`。给远程设备用的 WebSocket 端口不是用 `--listen` 开的：用 `tau serve remote on`，或者前台运行时加 `--remote ws://HOST:PORT` |
| 提示 `Lost the connection to the resident server; reconnecting…` | 服务停了或在重启。TUI 在 60 秒内不断重连并接回会话；超时后退出并提示会话已保存，用 `tau -c` 继续 |
| `tau serve pair` 输出 `The resident server is not running (tau serve start)` | 配对和设备管理需要服务在运行 |
| `tau serve pair` 输出 `Remote access is off (tau serve remote on)` | 还没有开启远程访问 |
| `tau serve pair` 输出 `Remote access did not start (see serve.log)` | 远程端口没能监听（例如端口被占用）。看 `serve.log` 里 `remote access did not start` 那一行，换一个端口重新 `tau serve remote on --listen ws://HOST:PORT` |
| `Remote listen address … is not ws://HOST:PORT` | `--listen` 的地址格式不对。只接受 `ws://` 开头，端口省略时为 7700 |
| 手机打开网址只看到 `tau's web client is not built here` | 从源码运行而没有构建网页客户端。执行 `npm run build:web` |
| 手机页面回到配对界面 | 设备被撤销了，或者 `devices.json` 被删除。重新 `tau serve pair` |
| 网页上输入配对码后提示 `Wrong pairing code` 或 `No pairing code is waiting (tau serve pair)` | 码输错了；或者码已用过、过期、输错满 5 次。重新执行 `tau serve pair` |
| 手机打不开网址 | 手机和电脑不在同一个网络，或者防火墙拦了端口。`tau serve pair` 列出了这台电脑的所有地址，逐个尝试；局域网以外请用隧道 |
| 自己的客户端收到 `-32600 Call initialize first` | 连接后第一个请求必须是 `initialize` |
| 自己的客户端收到 `-32602 Session … is not loaded; call thread/resume first` | 会话空闲 60 秒后从内存卸载了。先 `thread/resume` |
| 自己的客户端收到 `-32002 Busy: … is running` | 会话正在运行一轮或做另一个任务。等 `turn/completed` 或 `thread/task/ended` 之后再发 |

## 相关

- [程序化驱动：JSON、RPC、ACP](automation.md)：不写协议客户端时的三种驱动方式
- [设置](settings.md)：`daemon.autoStart`、`daemon.shutdownGraceSeconds`、`daemon.remote.listen`
- [权限](permissions.md)：审批请求里的档位、规则和“总是允许”
- [排错](troubleshooting.md)：其他常见问题
- [协议支持一览](../reference/protocols.md)：`tau` 支持的各种协议
