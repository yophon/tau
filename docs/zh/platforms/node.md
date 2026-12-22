# Node

在 Node 里用 tau 不需要平台适配器：内核自带的 `defaultPlatform()` 直接用 Node 的全局 `fetch`。要让 Agent 读写文件和执行命令，再加上 `@yophon/tau-host-node` 提供的文件系统和 Shell。这一页讲这两部分，以及直接运行 `.ts` 文件的条件。

最小接法是把 `host-node` 的两个能力交给编码工具，得到一组可以直接放进 `Agent` 的工具：

<!-- excerpt: packages/host-node/test/host.test.ts -->
```ts
const tools = createCodingTools({ fs: new NodeFileSystem(dir), shell: new NodeShell(dir) });
const byName = new Map(tools.map((tool) => [tool.name, tool]));
assert.deepEqual([...byName.keys()].sort(), ["apply_patch", "bash", "edit", "find", "grep", "ls", "read", "write"]);
```

这三行取自 `host-node` 的测试：`dir` 是一个目录的路径（测试里是临时目录，自己用时换成项目目录），`assert` 是 Node 自带的 `node:assert/strict`，第三行只是确认得到了哪些工具。`createCodingTools` 来自 `@yophon/tau-tools`，`NodeFileSystem` 和 `NodeShell` 来自 `@yophon/tau-host-node`。给了哪些能力就有哪些工具：只给 `fs` 时没有 `bash`。得到的 `tools` 作为 `new Agent({ model, transport, tools })` 的 `tools`。

## 版本

最低 Node 22.19。CI 在 Node 22 和 Node 24 上跑全量测试，其中 Node 22 同时在 Ubuntu 和 Windows 上跑。

## `defaultPlatform()`

`defaultPlatform()` 从 `@yophon/tau-kernel` 导出，返回一个用全局对象实现的 `Platform`：

| `Platform` 成员 | 用的是 |
|---|---|
| `fetch` | `globalThis.fetch`，并把内核的取消信号转成真正的 `AbortSignal` |
| `createUtf8Decoder` | `TextDecoder` |
| `randomBytes` | `crypto.getRandomValues` |
| `sleep` | `setTimeout` |

环境里没有 `fetch` 或 `TextDecoder` 时它抛出 `TauError("platform_missing")`。Node 22 这两个都有。

构造 `Agent` 时不传 `platform`，它自己调用 `defaultPlatform()`（`model` 和 `transport` 是必填的，`platform` 不是）。模型通道的工厂函数要显式传：`createOpenAICompatTransport(config, defaultPlatform())`。

## `@yophon/tau-host-node` 提供什么

| 导出 | 作用 |
|---|---|
| `NodeFileSystem` | 文件系统能力。`new NodeFileSystem(cwd)`，相对路径按 `cwd` 解析；`moveTo(cwd)` 换工作目录 |
| `NodeShell` | Shell 能力。`new NodeShell(cwd, options?)`，`exec(command, { timeoutSeconds, signal, onStdout, onStderr })`。`options` 的字段都可选：`env`（命令的环境变量，不给就继承当前进程的）、`commandEnv`（每次执行命令前调用的函数，返回要追加或删除的变量）、`interpreter`（`"bash"` 或 `"powershell"`）、`shellPath`（bash 可执行文件的路径）、`commandPrefix`（加在每条 bash 命令前面的一行） |
| `NodeBackgroundShell` | 后台命令能力：启动后立刻返回，输出写到文件，可以按编号停止。它作为 `createCodingTools({ shell, background })` 的 `background` 和 `shell` 一起给，`bash` 工具才有后台运行，才有 `task_stop` 工具；不给 `shell` 时 `createCodingTools` 抛出 `invalid_options`，设了 `readOnly` 时不会多出任何工具 |
| `NodeImageProcessor` | 图片处理能力。PNG、JPEG、GIF、WebP 四种格式原样保留，其他格式先转成 PNG；过大的图片缩小。这个判断只按这张固定的格式表，不看当前模型实际接受什么。转不了或缩不到限制以内时返回 `{ ok: false, message }`，调用方用那段文字代替图片 |
| `convertImageToPng` | 把一张图片的字节转成 PNG 的字节；图片库加载不了或者解码失败时返回 `null` |
| `loadExtensionsFromDir` | 加载一个目录下的扩展文件（`.ts`、`.js`、`.mjs`，每个文件默认导出一个扩展函数），结果交给 `ExtensionRegistry.load()` |
| `listExtensionFiles`、`importExtensionFiles` | 上一个函数的两步：先列出文件，再加载。需要先让用户确认是否信任这个目录时分开调用，因为加载会执行文件里的代码 |
| `digestDirectory` | 一个目录的 SHA-256 摘要，用来判断受信任目录的内容有没有变。算进去的是目录下所有普通文件的相对路径和内容，不限于源码；名字以 `.` 开头的文件和目录、`node_modules`、符号链接不算。注意 `loadExtensionsFromDir` 会加载指向普通文件的符号链接，所以以符号链接放进目录的扩展文件，内容变了摘要不会变。目录不存在时返回 `undefined` |
| `bashAvailable`、`findPowerShell`、`shellInvocation`、`commandEnvironment` | 查找 Shell 和构造子进程环境的辅助函数 |

需要注意的行为：

- `NodeFileSystem` 不把访问限制在 `cwd` 之内，绝对路径照常读写。限制模型能动哪些文件靠[审批](../embed/approvals.md)，不靠文件系统。
- `NodeShell` 在 Linux 和 macOS 上用 `/bin/bash`（没有时用 `sh`）。在 Windows 上先找 Git 自带的 bash，找不到时用 `cmd.exe`；看起来是 Windows 原生写法的命令直接交给 `cmd.exe`。
- 命令默认继承当前进程的全部环境变量。不想让命令读到密钥时，用 `options.env` 传一份筛过的环境。
- 这些能力只是实现，不带审批。把工具直接交给 `Agent` 而没有加载审批扩展时，模型发起的调用都会执行。
- 程序结束时，`await registry.close()` 之后关掉自己打开的输入，让事件循环自然结束，需要退出码就设 `process.exitCode`。不要在 `close()` 之后紧接着调用 `process.exit()`：在 Windows 上的 Node 24 里这样做曾让进程以 `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` 崩溃。见[标准组合](../embed/standard-assembly.md#关闭)。

把会话存成文件用 `@yophon/tau-sessions` 的 `JsonlSessionRepo`，它通过 `NodeFileSystem` 读写，见[会话](../embed/sessions.md)。

## 直接运行 `.ts`

tau 要求的 Node 版本可以直接 `node app.ts`：Node 在运行时去掉类型标注，不需要先编译。仓库里在 Node 上跑的代码（各个包、CLI、测试、`examples/` 下的 Node 示例）都是这样跑的，开发时没有构建步骤；给浏览器、小程序和 QuickJS 用的代码要先用 esbuild 打包。自己的项目要这样跑，需要满足：

1. `package.json` 里有 `"type": "module"`。
2. 只用可以整段擦除的 TypeScript 语法：不用 `enum`、`namespace` 和构造函数参数属性（在构造函数的参数前写 `private`、`readonly` 之类的修饰符，让它同时声明一个成员，比如 `constructor(private dir: string) {}`）。这几种写法会生成运行时代码，去掉类型标注之后程序就不对了。在 `tsconfig.json` 里打开 `erasableSyntaxOnly` 可以让编译器替你检查。
3. 相对引入写出 `.ts` 后缀，比如 `import { openSession } from "./session.ts"`。
4. Node 运行时不做类型检查。类型错误要靠自己另外跑 `tsc --noEmit` 发现。

Node 不会给 `node_modules` 里的 `.ts` 文件去类型，所以发布到 npm 的包带的是编译好的 JavaScript。在仓库里各个包的入口直接指向 `src/*.ts`，这只在工作区里成立。

## 相关

- [平台支持](support.md)
- [自定义工具](../embed/tools.md)
- [会话](../embed/sessions.md)
- [审批](../embed/approvals.md)
- [包索引](../reference/packages.md)
