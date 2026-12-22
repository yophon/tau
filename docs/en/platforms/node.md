# Node

In Node you do not need a platform adapter: the kernel's built-in `defaultPlatform()` uses Node's global `fetch`. To let the agent read and write files and run commands, add the file system and shell from `@yophon/tau-host-node`. This page covers both parts, and the conditions for running `.ts` files directly.

The minimal setup hands the two `host-node` capabilities to the coding tools, which gives you a set of tools you can put straight into an `Agent`:

<!-- excerpt: packages/host-node/test/host.test.ts -->
```ts
const tools = createCodingTools({ fs: new NodeFileSystem(dir), shell: new NodeShell(dir) });
const byName = new Map(tools.map((tool) => [tool.name, tool]));
assert.deepEqual([...byName.keys()].sort(), ["apply_patch", "bash", "edit", "find", "grep", "ls", "read", "write"]);
```

These three lines come from the `host-node` tests. `dir` is a directory path (a temporary directory in the test; use your project directory in your own code), `assert` is Node's built-in `node:assert/strict`, and the third line only checks which tools you get. `createCodingTools` comes from `@yophon/tau-tools`, and `NodeFileSystem` and `NodeShell` come from `@yophon/tau-host-node`. The tools you get depend on the capabilities you pass: with only `fs` there is no `bash`. Pass the resulting `tools` as the `tools` option of `new Agent({ model, transport, tools })`.

## Versions

The minimum is Node 22.19. CI runs the full test suite on Node 22 and Node 24; Node 22 runs on both Ubuntu and Windows.

## `defaultPlatform()`

`defaultPlatform()` is exported from `@yophon/tau-kernel` and returns a `Platform` built on global objects:

| `Platform` member | Uses |
|---|---|
| `fetch` | `globalThis.fetch`, with the kernel's abort signal converted to a real `AbortSignal` |
| `createUtf8Decoder` | `TextDecoder` |
| `randomBytes` | `crypto.getRandomValues` |
| `sleep` | `setTimeout` |

If the environment has no `fetch` or `TextDecoder`, it throws `TauError("platform_missing")`. Node 22 has both.

If you construct an `Agent` without `platform`, it calls `defaultPlatform()` itself (`model` and `transport` are required; `platform` is not). Pass the platform explicitly to the transport factory: `createOpenAICompatTransport(config, defaultPlatform())`.

## What `@yophon/tau-host-node` provides

| Export | Purpose |
|---|---|
| `NodeFileSystem` | The file system capability. `new NodeFileSystem(cwd)`; relative paths resolve against `cwd`; `moveTo(cwd)` changes the working directory |
| `NodeShell` | The shell capability. `new NodeShell(cwd, options?)`, `exec(command, { timeoutSeconds, signal, onStdout, onStderr })`. Every field of `options` is optional: `env` (environment variables for commands; inherits the current process's when omitted), `commandEnv` (a function called before each command runs, returning variables to add or remove), `interpreter` (`"bash"` or `"powershell"`), `shellPath` (the path to the bash executable), and `commandPrefix` (a line prepended to every bash command) |
| `NodeBackgroundShell` | The background command capability: a command returns as soon as it starts, its output goes to a file, and you can stop it by ID. Pass it as `background` together with `shell` in `createCodingTools({ shell, background })`; only then does the `bash` tool get background runs and the `task_stop` tool appear. Without `shell`, `createCodingTools` throws `invalid_options`; with `readOnly` set, it adds no tools |
| `NodeImageProcessor` | The image processing capability. PNG, JPEG, GIF, and WebP are kept as they are; other formats are converted to PNG first; oversized images are scaled down. This decision uses only this fixed format table and does not look at what the current model actually accepts. When an image cannot be converted or cannot be scaled within the limit, it returns `{ ok: false, message }`, and the caller uses that text in place of the image |
| `convertImageToPng` | Converts an image's bytes to PNG bytes; returns `null` when the image library cannot be loaded or decoding fails |
| `loadExtensionsFromDir` | Loads the extension files in a directory (`.ts`, `.js`, `.mjs`, each with a default export that is an extension function); pass the result to `ExtensionRegistry.load()` |
| `listExtensionFiles`, `importExtensionFiles` | The two steps of the previous function: list the files, then load them. Call them separately when you need the user to confirm whether to trust the directory first, because loading runs the code in the files |
| `digestDirectory` | A SHA-256 digest of a directory, used to tell whether the contents of a trusted directory have changed. It covers the relative paths and contents of all regular files in the directory, not only source files; files and directories whose names start with `.`, `node_modules`, and symbolic links are excluded. Note that `loadExtensionsFromDir` does load symbolic links that point to regular files, so if an extension file is placed in the directory as a symbolic link, changes to its contents do not change the digest. Returns `undefined` when the directory does not exist |
| `bashAvailable`, `findPowerShell`, `shellInvocation`, `commandEnvironment` | Helpers for finding a shell and building a child process environment |

Behavior to be aware of:

- `NodeFileSystem` does not confine access to `cwd`; absolute paths are read and written as usual. Restrict which files the model can touch with [approvals](../embed/approvals.md), not with the file system.
- `NodeShell` uses `/bin/bash` on Linux and macOS (or `sh` when bash is missing). On Windows it looks for the bash that ships with Git first, and falls back to `cmd.exe` if it cannot find one; commands that look like native Windows syntax go straight to `cmd.exe`.
- Commands inherit all environment variables of the current process by default. To keep commands from reading secrets, pass a filtered environment in `options.env`.
- These capabilities are only implementations and include no approval. If you give the tools directly to an `Agent` without loading an approval extension, every call the model makes runs.
- When the program ends, after `await registry.close()`, close the input you opened yourself and let the event loop end on its own; set `process.exitCode` if you need an exit code. Do not call `process.exit()` right after `close()`: on Windows with Node 24 this has crashed the process with `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`. See [the standard assembly](../embed/standard-assembly.md#closing).

To store sessions as files, use `JsonlSessionRepo` from `@yophon/tau-sessions`, which reads and writes through `NodeFileSystem`. See [Sessions](../embed/sessions.md).

## Running `.ts` directly

The Node versions tau requires can run `node app.ts` directly: Node strips type annotations at run time, so there is no compile step. All code in the repository that runs on Node (the packages, the CLI, the tests, and the Node examples under `examples/`) runs this way, and there is no build step during development; code for the browser, mini-programs, and QuickJS is bundled with esbuild first. To run your own project this way, you need:

1. `"type": "module"` in `package.json`.
2. Only TypeScript syntax that can be erased whole: no `enum`, no `namespace`, and no constructor parameter properties (a modifier such as `private` or `readonly` on a constructor parameter, which also declares a member, as in `constructor(private dir: string) {}`). These forms generate runtime code, so the program is wrong once the type annotations are stripped. Turn on `erasableSyntaxOnly` in `tsconfig.json` to have the compiler check this for you.
3. The `.ts` extension written out in relative imports, for example `import { openSession } from "./session.ts"`.
4. Node does no type checking at run time. To find type errors, run `tsc --noEmit` separately.

Node does not strip types from `.ts` files inside `node_modules`, so the packages published to npm ship compiled JavaScript. In the repository, each package's entry points directly at `src/*.ts`; this works only inside the workspace.

## Related

- [Platform support](support.md)
- [Custom tools](../embed/tools.md)
- [Sessions](../embed/sessions.md)
- [Approvals](../embed/approvals.md)
- [Package index](../reference/packages.md)
