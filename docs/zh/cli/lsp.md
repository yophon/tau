# 语言服务器（LSP）

配好语言服务器后，模型每次用 `edit` 或 `write` 工具改一个文件，都会收到语言服务器对这个文件报出的新错误和警告，不需要运行编译。模型还多一个只读的 `lsp` 工具，可以跳到定义、查找引用、查看类型。这一页讲怎样配置语言服务器，以及它们什么时候启动、怎样排错。

语言服务器要你自己安装，tau 只负责启动它并和它通信。

## 最小例子

以 TypeScript 为例。先安装语言服务器：

```bash
npm install -g typescript-language-server typescript@6
```

然后在 `~/.tau/lsp.json` 里写：

```json
{
  "typescript": {
    "command": "typescript-language-server",
    "args": ["--stdio"],
    "extensionToLanguage": {
      ".ts": "typescript",
      ".tsx": "typescriptreact",
      ".js": "javascript",
      ".jsx": "javascriptreact"
    }
  }
}
```

启动 tau，让模型修改一个 `.ts` 文件。这一轮工具调用结束后，终端界面（TUI）里出现一行 `Found N new diagnostic issues in M files`，模型同时收到这些问题的内容。输入 `/lsp` 查看服务器的状态。

tau 为一种文件启动语言服务器，要同时满足三件事。它们是分开的，缺哪一件现象都不同：

| 条件 | 怎样确认 | 不满足时 |
|---|---|---|
| 语言服务器程序装在这台机器上 | 上面的 `npm install -g` 没有报错 | `/lsp` 里这个服务器是 `executable not found` |
| 程序所在的目录在 `PATH` 里，敲程序名就能运行 | `which typescript-language-server`（Windows 的 cmd 里用 `where`）能打印出路径 | 同上。装了却找不到，多半是安装目录不在 `PATH` 里 |
| `lsp.json` 里有一个服务器声明了这种文件的扩展名 | `/lsp` 里这个服务器的那一行列着 `.ts` | 没有任何提示：修改这种文件时不会有诊断 |

`/lsp` 的最后还会列出已经装好、但还没有配置的语言服务器（`Installed but not configured: …`），照[推荐](#推荐)一节表里的启动命令把它写进 `lsp.json` 即可。

## 配置文件

语言服务器写在 `~/.tau/lsp.json` 里，顶层的键是服务器名，值是它的配置。文件格式与 Claude Code 插件里的 `.lsp.json` 一致，现有的配置可以直接用。

受信任的项目还可以有 `.tau/lsp.json`。项目文件里和全局文件同名的服务器会整个替换全局的那一份。项目信任见 [skills.md](skills.md)。

两个文件在会话加载时读取一次。改了配置以后，在 TUI 里输入 `/reload`，或者开一个新会话，新的配置才生效。

| 字段 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `command` | 是 | | 要启动的程序。写名字时从 `PATH` 里找；也可以写绝对路径，或者带 `/` 的相对路径（相对服务器的工作目录）。名字里不能有空格，参数放进 `args` |
| `extensionToLanguage` | 是 | | 文件扩展名（带点）到语言标识的对应，至少一项 |
| `args` | | | 参数数组 |
| `env` | | | 给服务器进程的环境变量 |
| `workspaceFolder` | | 会话的工作目录 | 服务器的工作目录和根目录 |
| `initializationOptions` | | | 随 `initialize` 请求发给服务器 |
| `settings` | | | 随 `workspace/didChangeConfiguration` 发给服务器 |
| `startupTimeout` | | 30000 | `initialize` 握手的超时，毫秒 |
| `requestTimeout` | | 60000 | 每个请求的超时，毫秒 |
| `shutdownTimeout` | | 5000 | 请求关闭到强制结束进程之间的等待，毫秒 |
| `restartOnCrash` | | `true` | 崩溃后下次用到时是否重启 |
| `maxRestarts` | | 3 | 最多重启几次 |
| `diagnostics` | | `true` | 写 `false` 时不接收诊断，`lsp` 工具照常可用 |
| `transport` | | | 只接受 `"stdio"` 和 `"socket"` 两个值以保持兼容；实际一律走标准输入输出 |

几条规则：

- **校验是整份文件一起的**。任何一个服务器有不认识的字段或类型不对的值，整份文件都不加载。原因在 `/lsp` 里显示，形如 `Invalid LSP server config for "<文件>": server "<名字>" unknown field "<字段>"`。会话在当前进程里运行时（`-p`、`--repl`、`--no-daemon` 等），启动时也会打印这一行，以 `lsp:` 开头；默认的 TUI 会话在常驻服务（daemon）里运行，这一行写进 `~/.tau/daemon/serve.log`，终端里看不到，所以以 `/lsp` 为准。
- **一个扩展名只归一个服务器**。两个服务器声明了同一个扩展名时，先出现的生效，`/lsp` 里会列出冲突。匹配扩展名时不区分大小写。
- **值里可以用变量**。`command`、`args`、`env`、`workspaceFolder`、`initializationOptions`、`settings` 里的字符串可以写 `${VAR}`、`${VAR:-默认值}`、`${cred:名字}`，含义与 `mcp.json` 相同，见 [connectors.md](connectors.md)。项目文件里不能用 `${cred:…}`，也不能引用密钥类环境变量；用了的服务器被跳过，`/lsp` 里有一行 `server "<名字>" skipped: <原因>`。
- **环境变量**。服务器进程的环境去掉了密钥类变量（规则与 MCP 的本机服务器相同），另外加上 `TAU_PROJECT_DIR` 和 `CLAUDE_PROJECT_DIR`，值都是会话的工作目录。`${VAR}` 和 `PATH` 取自运行会话的那个进程：默认的 TUI 会话在常驻服务里运行，用的是服务启动时的环境变量，在终端里改了环境变量或 `PATH` 之后要执行 `tau serve restart`。常驻服务见 [daemon.md](daemon.md)。
- **找程序时不看工作目录**。只写名字的 `command` 只在 `PATH` 里找，项目里放一个同名的脚本不会被当成语言服务器执行。Windows 上 npm 安装的 `.cmd` 外壳可以直接启动。

## 模型得到什么

### 诊断

- 模型用 `edit` 或 `write` 改了一个有对应语言服务器的文件后，tau 把文件的新内容同步给服务器。
- 这一轮工具调用结束时，tau 等待这些文件的新诊断：最后一次收到诊断后再等 150 毫秒，总共最多等 5 秒。然后把新问题作为一条消息交给模型。TUI 里显示一行 `Found N new diagnostic issues in M files`，按 Ctrl+O 展开全文。
- 来得更晚的诊断在下一轮工具调用结束时送出；这次回复已经没有工具调用了的话，随你的下一条消息送出。
- 同一个问题在这个文件下次被修改之前不会重复报告。错误、警告、信息、提示四个级别都会送给模型。
- 只有 `edit` 和 `write` 两个工具的改动会同步给服务器。用 `apply_patch`、`bash` 或 git 改动的文件不会同步，tau 下次用 `edit`、`write` 修改它，或者用 `lsp` 工具查询它时才同步。

### `lsp` 工具

只要配置了至少一个语言服务器，模型就有 `lsp` 工具。它只读，是低风险工具，默认在任何权限档位下都不需要审批；你写了匹配它的 `ask` 或 `deny` 权限规则时按规则处理。每次调用带 `operation`、`filePath`、`line`、`character` 四个参数，行号和列号从 1 开始；`workspaceSymbol` 另外带 `query`。支持的操作：

| 操作 | 作用 |
|---|---|
| `goToDefinition` | 找到符号的定义 |
| `findReferences` | 找到符号的所有引用 |
| `hover` | 查看符号的文档和类型 |
| `documentSymbol` | 列出一个文件里的符号 |
| `workspaceSymbol` | 按名字在整个工作区里搜索符号 |
| `goToImplementation` | 找到接口或抽象方法的实现 |
| `prepareCallHierarchy` | 取得某个位置上函数的调用层级条目 |
| `incomingCalls` | 找到调用这个函数的地方 |
| `outgoingCalls` | 找到这个函数调用的函数 |

服务器刚启动、还在索引项目时，查询结果可能不完整，比如查找引用只返回声明本身。等一会儿再查即可。

## 服务器的生命周期

- **按需启动**。第一次修改或写入匹配的文件，或者第一次对它用 `lsp` 工具时，服务器才启动。
- **找不到程序**。状态变成 `executable not found`，错误是 `Executable not found in PATH: "<程序>"`。装好程序后，下次用到时会再试，不用重启 tau。
- **崩溃**。服务器崩溃后，下次用到时重启，并重新打开之前打开的文件。重启次数超过 `maxRestarts`，或者 `restartOnCrash` 是 `false` 时，服务器停下，状态是 `stopped`。
- **会话结束**。tau 先请服务器正常关闭，等 `shutdownTimeout` 后还没退出就连同它的子进程一起结束。

`/lsp` 列出每个服务器的状态、启动命令、负责的扩展名和来自哪个文件。崩溃或停下的服务器还会显示最近的错误和最后几行输出。配置文件的错误、扩展名冲突、已经安装但还没有配置的服务器也在这里。

| `/lsp` 里的状态 | 含义 |
|---|---|
| `not started` | 还没有用到 |
| `starting` | 正在启动 |
| `running` | 运行中 |
| `crashed (restarts on next use)` | 崩溃了，下次用到时重启 |
| `stopped` | 不再重启 |
| `executable not found` | `PATH` 里找不到程序 |
| `shut down` | 已随会话关闭 |

## 推荐

tau 可以在发现语言服务器已经装好时主动问你要不要启用，省去手写配置。这个询问只在一种情况下出现：TUI 的会话在 TUI 自己的进程里运行。默认情况下 TUI 把会话交给常驻服务运行，**这时不会询问**。会话在 TUI 自己的进程里运行的情况，常见的有：

- 启动时带了 `--no-daemon`。
- 带了让这次运行不使用常驻服务的选项，比如 `--worktree`、`--tools`、`--no-mcp`。
- 设置里 `daemon.autoStart` 是 `false`，而且当时没有常驻服务在运行。

完整的清单见 [daemon.md](daemon.md#哪些情况不使用常驻服务)。

`-p`、`--repl` 和其他运行方式都不询问。不想为了这个询问换启动方式的话，用 `/lsp` 看 `Installed but not configured` 那一行，照下面的表手写配置，效果相同。

满足上面的条件时，模型用 `edit` 或 `write` 修改一个文件，如果下表里有负责这种文件的服务器、它的程序已经在 `PATH` 上、而你还没有为这个扩展名配置服务器，tau 会问一次要不要启用：

| 选项 | 结果 |
|---|---|
| `Yes, enable` | 把这个服务器写进 `~/.tau/lsp.json`，马上生效 |
| `No, not now` 或按 Esc | 这次不启用，以后启动 TUI 时还会问 |
| `Never for this server` | 以后不再推荐这一个 |
| `Disable all LSP recommendations` | 以后都不推荐 |

TUI 每次启动后最多问一次，`/new` 开的新会话不会再问；`/reload` 之后可以再问一次。30 秒不选对话框自动关闭，记为忽略一次；累计忽略 5 次后不再推荐。这些状态记在 `~/.tau/lsp-recommendations.json`，删掉这个文件可以恢复推荐。

选 `Yes, enable` 时写进 `lsp.json` 的是下表里的启动命令和这个服务器默认负责的全部扩展名（比如 TypeScript 的那一项还包括 `.mts`、`.cts`、`.mjs`、`.cjs`）。

可以被推荐的服务器和它们的安装方式：

| 语言 | 服务器名 | 启动命令 | 安装 |
|---|---|---|---|
| C/C++ | `clangd` | `clangd --background-index` | 系统的包管理器，或 clangd.llvm.org |
| C# | `csharp-ls` | `csharp-ls` | `dotnet tool install --global csharp-ls` |
| Go | `gopls` | `gopls` | `go install golang.org/x/tools/gopls@latest` |
| Java | `jdtls` | `jdtls` | JDK 17 以上加 Eclipse JDT Language Server，`PATH` 上要有 `jdtls` 启动脚本 |
| Kotlin | `kotlin-lsp` | `kotlin-lsp --stdio` | JetBrains kotlin-lsp |
| Lua | `lua` | `lua-language-server` | 系统的包管理器 |
| PHP | `intelephense` | `intelephense --stdio` | `npm install -g intelephense` |
| Python | `pyright` | `pyright-langserver --stdio` | `npm install -g pyright` |
| Ruby | `ruby-lsp` | `ruby-lsp` | `gem install ruby-lsp` |
| Rust | `rust-analyzer` | `rust-analyzer` | `rustup component add rust-analyzer` |
| Swift | `sourcekit-lsp` | `sourcekit-lsp` | 随 Swift 工具链安装 |
| TypeScript/JavaScript | `typescript` | `typescript-language-server --stdio` | `npm install -g typescript-language-server typescript@6` |

TypeScript 要装 6.x：`typescript` 7.x 是原生编译器，不带 `typescript-language-server` 需要的 tsserver。

## 排错

| 现象 | 原因和处理 |
|---|---|
| 启动时出现 `lsp: Invalid LSP server config for …` | 配置文件有不认识的字段或类型不对的值，整份文件没有加载。按提示改掉那一处 |
| `/lsp` 显示 `executable not found` | 程序不在 `PATH` 上。安装它，或者把 `command` 写成绝对路径。在终端里能运行、`/lsp` 仍然找不到时：默认的 TUI 会话在常驻服务里运行，用的是服务启动时的 `PATH`，执行 `tau serve restart` |
| 语言服务器装好了，tau 却没有问要不要启用 | 询问只在会话运行在 TUI 自己的进程里时出现，默认连接常驻服务时不出现，见[推荐](#推荐)。用 `/lsp` 看 `Installed but not configured` 一行，手写配置 |
| 改了 `lsp.json` 没有变化 | 配置在会话加载时读取。输入 `/reload` 或开一个新会话 |
| 提示 `"command" must not contain spaces; put arguments in "args"` | 把参数从 `command` 挪到 `args` |
| `/lsp` 显示 `LSP server "x" is not used for .ts files` | 这个扩展名已经归另一个服务器。删掉其中一处声明 |
| 改了文件但模型没有收到诊断 | 用 `/lsp` 确认服务器是 `running`、没有标 `diagnostics off`；确认文件是用 `edit` 或 `write` 改的（`apply_patch` 和 `bash` 的改动不同步）；诊断超过 5 秒才到的话，在下一轮工具调用结束时或随下一条消息送出 |
| 查找引用的结果不全 | 服务器还在索引。等一会儿再查 |
| 服务器反复崩溃后不再启动 | 达到了 `maxRestarts`。用 `/lsp` 看最后几行输出找原因；修好后重新开始会话 |
| 项目的 `.tau/lsp.json` 没有生效 | 目录不受信任，或者文件里用了 `${cred:…}` 或密钥类环境变量 |

## 相关

- [connectors.md](connectors.md)：MCP 服务器、凭据库、值里的变量
- [daemon.md](daemon.md)：常驻服务，以及哪些情况下会话不经过它
- [skills.md](skills.md)：项目信任
- [settings.md](settings.md)：`shell.envAllow`
- [troubleshooting.md](troubleshooting.md)：更多排错
