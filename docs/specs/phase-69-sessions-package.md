# Phase 69：会话的文件存储搬出内核，成为独立包 `@yophon/tau-sessions` 规格书

> 状态：已完成（2026-12-09），已提交 `416ebfe`，push 后 CI 全绿。已确认（2026-12-09）。用户：「不着急同步；其他按你建议来，开搞吧」（对象是精简内核第二轮的方案：先会话 P69、后模型协议 P70；会话格式不改；gopan 不着急同步）。
> 对应 roadmap 阶段：Phase 69。精简内核第二轮的第一步（第一轮搬家是 P66–P68）。

## 目标

`packages/kernel/src/session.ts`（908 行）里有四块：条目格式与 `SessionStore` 接口、内存存储；`SessionRepo`（列出、新建、打开、删除、分叉会话）与它的两个实现 `InMemorySessionRepo`、`JsonlSessionRepo`；JSONL 文件的读写与解析、按工作目录命名的目录（`sessionDirSlug`）；记录器与恢复会话。内核自己从不用 `SessionRepo`——`Agent` 只认一个 `SessionStore`，"一个目录里有哪些会话、怎么存成文件"是宿主的事（CLI 的 `--continue`、`/resume`、`/fork`，浏览器宿主的 OPFS）。

做完以后：

1. 内核里不再有"会话文件"这个概念：`SessionRepo` 及其选项、两个 repo 实现、JSONL 读写与解析、`sessionDirSlug` 都在独立包 `@yophon/tau-sessions`（纯 ES、过纯度门禁、只用内核的公开导出）。
2. 内核只留条目格式、`SessionStore`、`InMemorySessionStore`（`Agent` 不传存储时的缺省）、`SessionRecorder`、`restoreSession`/`messagesFromPath` 与投影。
3. 会话格式一个字段都不改：`~/.tau` 里已有的会话、gopan 数据库里的条目照样能读。
4. CLI 与浏览器宿主的用户看不出任何变化。

## 参照（可选）

| 来源 | 读后结论 |
|---|---|
| pi 的 `SessionRepo` / `SessionStorage`（tau 起初照它的形状写，D13） | 形状不变，只是换了包。D65 以后格式不必再迁就 pi，但这一步不改格式。 |

## 接口草案

### 新包 `@yophon/tau-sessions`（`packages/sessions`）

```ts
// repo.ts —— 从 kernel/src/session.ts 原样搬来
export interface CreateSessionOptions { id?: string; parentSession?: string }
export interface SessionRepo {
	create(options?: CreateSessionOptions): Promise<SessionStore>;
	open(metadata: SessionMetadata): Promise<SessionStore>;
	list(): Promise<SessionMetadata[]>;
	delete(metadata: SessionMetadata): Promise<void>;
	fork(source: SessionMetadata, options?: ForkOptions): Promise<SessionStore>;
}
export interface ForkOptions { entryId?: string; position?: "before" | "at"; id?: string }
export function getEntriesToFork(store: SessionStore, options: ForkOptions): Promise<SessionEntry[]>;
export class InMemorySessionRepo implements SessionRepo { constructor(platform: Platform, cwd?: string) }

// jsonl.ts —— JSONL 段（session.ts 369–755 行）原样搬来
export interface SessionHeader { type: "session"; version: 3; id: string; timestamp: string; cwd: string; parentSession?: string }
export function sessionDirSlug(cwd: string): string;
export class JsonlSessionRepo implements SessionRepo {
	constructor(fs: FileSystem, platform: Platform, sessionsDir: string, cwd: string);
	importFile(sourcePath: string): Promise<SessionStore>;
}
```

名字、签名、行为都不变，只是从 `@yophon/tau-kernel` 换成 `@yophon/tau-sessions`。`SessionStore`、`SessionEntry`、`SessionMetadata`、`SessionError`、`uuidv7`、`FileSystem`、`Platform` 从内核的公开导出引。

**`JsonlSessionStore` 的内部改写（唯一不是原样搬的地方）**：原来它和 `InMemorySessionStore` 共用内核内部的 `EntryTree`（条目树、叶子、深冻结、列表摘要）与 `generateEntryId`。新包只能用内核的公开导出，所以改成**包一层 `InMemorySessionStore`**：条目照旧先写文件、再交给内存存储；`createEntryId`、`getEntry`、`getPathToRoot`、`getEntries` 和名字、第一条用户消息、消息数都交给它；`modified` 由 JSONL 存储自己记最后一条条目的时间（含 leaf 条目，和原来 `tree.entries.at(-1)` 一致）。`EntryTree` 和 `generateEntryId` 仍只在内核里有一份，条目 id 的生成、深冻结、叶子规则不会两处各写一份。列表用的 `readSessionMetadata` 要取第一条用户消息的文字，内核里那个 12 行的 `contentLine` 在新包里放一份同样的（逻辑必须一致，测试守住：列表里的 `firstMessage` 与打开后 `getMetadata()` 的相同）。

### 内核

- `session.ts` 删掉上面搬走的部分，留下：`SessionEntryBase`、`ContextEditableContent`、`SessionEntry`、`SessionEntryDraft`、`SessionMetadata`、`SessionStore`、`InMemorySessionStore`、`SessionRecorder`、`RestoredSession`、`messagesFromPath`、`restoreSession`。文件头的说明改成"会话条目的格式（pi v3 JSONL 的条目形状），文件读写在 `@yophon/tau-sessions`"。
- `index.ts` 去掉 8 个名字：`CreateSessionOptions`、`ForkOptions`、`getEntriesToFork`、`InMemorySessionRepo`、`JsonlSessionRepo`、`SessionHeader`、`SessionRepo`、`sessionDirSlug`。
- `SessionMetadata` 留在内核：`SessionStore.getMetadata()` 返回它（gopan 的 `GopanSessionStore`、CLI 都用）。它的 `filePath`、`parentSession` 字段语义不变。

## 数据/格式

不变。文件仍是 pi v3 的 JSONL：头一行 `{"type":"session","version":3,…}`，之后每行一个条目；未知类型照旧作为不透明链节点保留，坏行照旧跳过，缺最后换行照旧在下一次追加时补上，新会话照旧在第一条消息时才写文件。gopan 用的 `InMemorySessionStore`、`SessionRecorder`、`restoreSession`、`SessionStore` 都留在内核，gopan 的会话存储（`ai_entries`）与条目都不受影响，**这一步 gopan 不用改**。

## 范围内

- 新建 `packages/sessions`（`package.json`、两个 tsconfig、`src/index.ts`、`src/repo.ts`、`src/jsonl.ts`），按上面的接口搬代码。
- 内核 `session.ts`、`index.ts` 删掉搬走的部分；`test/barrel.test.ts` 跟着改（如有名单）。
- 使用方改 import：CLI（`all-sessions.ts`、`builtins.ts`、`modes/repl.ts`、`workspace.ts`）、`host-browser/src/session.ts`、`scripts/bench-long-session.mjs`；CLI 与 host-browser 的 `package.json` 加依赖。
- 测试：`kernel/test/session.test.ts` 里只测 repo 与 JSONL 的用例（两种实现的往返、分叉语义、JSONL 分叉、`importFile`、坏头与坏行、`create({ parentSession })`）原样搬进 `sessions/test/sessions.test.ts`；`uuidv7`、Agent 记录与恢复、扩展动作、条目 id 这几条留在内核。别的测试只改 import：内核测试（`agent-errors`、`compaction`、`hf-loop`、`p40`、`p42`、`p48`、`p58-session-name`、`retry-and-actions`、`session-pi`、`tool-surface`、`branch`）经相对路径 `../../sessions/src/index.ts` 引（P66、P68 的先例，只在测试里），CLI 测试、ext-checkpoint、ext-memory 的测试改从 `@yophon/tau-sessions` 或相对路径引。
- 根目录 `package.json` 的 `check:types` 与 `test` 列表、`scripts/check-kernel-purity.mjs`、`scripts/release-lib.mjs`、CLI 的 `npm-shrinkwrap.json`、`package-lock.json`。
- 文档：architecture.md（代码地图 `session.ts` 一行、新包一条、host-browser 一条、分层图）、decisions.md 加 D69、roadmap（P69 行、"精简内核：第二轮"一节）、CHANGELOG、两份 README 的包表、CLAUDE.md 与 development.md 里的包名清单（如有）。
- 量数字记进实施记录：内核行数、公开导出、"只引入 Agent"的打包。

## 范围外（明确不做，防蔓延）

- 改会话格式、条目类型、`SessionStore` 接口。
- 把 `SessionRecorder`、`restoreSession`、`InMemorySessionStore` 搬出内核（`Agent` 与 gopan 都直接用）。
- 去掉"能读 pi 的会话文件"：读法就是 tau 自己的读法，没有单独的兼容代码可删。
- 模型协议（P70）。
- 改 gopan、tau-freehand（都不受影响）。
- 发 npm（技术债 #13 照旧）。

## 验收清单

- [x] 内核里 `grep -rnE "SessionRepo|JsonlSessionRepo|InMemorySessionRepo|sessionDirSlug|SessionHeader|getEntriesToFork|ForkOptions|CreateSessionOptions|appendFile|readTextFile|listDir" packages/kernel/src` 为空（`readTextFile` 等只是确认内核不再读写会话文件；内核别处若合法用到要在实施记录里说明）。
- [x] `packages/sessions/src` 只经 `@yophon/tau-kernel` 引内核，过纯度门禁。
- [x] 搬走的测试原样通过（断言不改）；新增一条：JSONL 列表里的 `firstMessage`、`messageCount`、`name`、`modified` 与打开后 `getMetadata()` 的一致，含 leaf 条目在末尾的情况。
- [x] 旧文件能读：内核 `session-pi` 测试的 pi 1.2.0 夹具、一份用 P68 的代码（`f8fa376`）写出的 tau 会话文件，都能被新包打开并恢复出同样的消息。
- [x] CLI e2e（mock 模型、临时 HOME）：新建会话写出文件；`--continue` 接着同一个文件跑；`-r` / `/resume` 列得出；`/fork`、`/handoff` 的新文件带 `parentSession`。
- [x] `smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:web`、`smoke:browser:runtime`（OPFS 会话）通过。
- [x] DoD 通用项（见 development.md）：都已满足（见实施记录）；push 后 CI run 48297373274 全绿。

## 决策（实现后记入 decisions.md）

- **D69**：会话的文件存储搬出内核成为独立包 `@yophon/tau-sessions`；内核只留条目格式、`SessionStore`、内存存储、记录与恢复。理由：内核从不用 `SessionRepo`，文件布局与列表是宿主的事；JSONL 只依赖 FileSystem，是纯 ES，所以放独立包而不是 host-node，CLI 与浏览器宿主共用。`JsonlSessionStore` 包一层 `InMemorySessionStore`，条目树与 id 生成只在内核里有一份。

## 风险与开放问题

- **包一层带来的行为差别**：原来 JSONL 存储和内存存储共用 `EntryTree`，现在经 `InMemorySessionStore` 的公开方法。要逐个对照的地方：`getMetadata()` 的 `name`（内存存储在没有 `session_info` 时回落到构造时给的 `metadata.name`，JSONL 构造时不给 name，结果一样）、`modified`（自己记最后一条的时间）、加载时逐条 `await appendEntry`（每条多一次微任务，`bench-long-session` 的冷加载看一眼）。
- **`contentLine` 两份**：列表摘要和打开后的摘要必须一致，靠新增的那条测试守。
- 本机内存紧，DoD 的重活（全量测试、浏览器冒烟）一次跑一个。

## 实施记录（2026-12-09）

- **新包 `packages/sessions`**：`src/repo.ts`（110 行：`SessionRepo`、`CreateSessionOptions`、`ForkOptions`、`getEntriesToFork`、`InMemorySessionRepo`，原样）、`src/jsonl.ts`（437 行：JSONL 段原样，只有 `JsonlSessionStore` 改成包一层 `InMemorySessionStore`、`loadStore`/`create` 跟着改构造方式，删掉只有内核用的 `lastSessionName`）、`src/index.ts`（8 个导出）、`package.json`、两个 tsconfig。只经 `@yophon/tau-kernel` 引内核，进纯度门禁。
- **内核**：`session.ts` 908 → 425 行（删掉 repo、JSONL、`sessionDirSlug`、`joinSessionPath`；`lastSessionName`、`contentLine` 留下，`restoreSession` 与 `EntryTree` 要用；文件头说明改写）；`index.ts` 去掉 8 个名字。`barrel.test.ts` 没有涉及这几个名字，不用改。
- **使用方**：CLI 的 `all-sessions.ts`、`builtins.ts`、`modes/repl.ts`、`workspace.ts`，`host-browser/src/session.ts`，`scripts/bench-long-session.mjs` 改从新包引；CLI 与 host-browser 的 `package.json` 加依赖，`package-lock.json`、CLI 的 `npm-shrinkwrap.json` 重新生成；根 `package.json` 的 `check:types` 与 `test`、`check-kernel-purity.mjs`、`release-lib.mjs` 加上新包。
- **测试**：`kernel/test/session.test.ts` 里只测 repo 与 JSONL 的 6 个用例（两种实现各 2 个的往返与分叉、JSONL 分叉、`importFile`、坏头与坏行、`create({ parentSession })`）原样搬进 `sessions/test/sessions.test.ts`，断言没改；内核留 4 个（`uuidv7`、Agent 记录与恢复、扩展动作、条目 id）。新增 2 个：列表、打开前、打开后三处的名字、第一条消息、消息数、最后活动时间一致（含末尾是 leaf 条目），以及 P68 写出的会话文件能打开、恢复出同样的结果（夹具 `test-fixtures/tau-p68-session.jsonl`，在 `f8fa376` 上用 `JsonlSessionRepo` 写出：两轮对话、改名、叶子移回第一条）。别的测试只改 import：内核 11 个测试文件经相对路径 `../../sessions/src/index.ts` 引，CLI 的 10 个测试文件改从 `@yophon/tau-sessions` 引（`e2e.test.ts` 里是动态 import），ext-checkpoint、ext-memory 的测试经相对路径引（不为测试给它们加依赖）。
- **数字**：`packages/kernel/src` 12,038 → 11,547 行；内核公开导出 344 → 336（运行时导出 109 个）；新包源码 560 行、8 个导出；只引入 `Agent` 的打包 108.8 KB，不变（`Agent` 本来就不引 JSONL，`session.ts` 在里面 3.2 KB）。
- **冷加载**（风险一节）：把 `f8fa376` 的 `session.ts` 和新包放进同一进程，30,000 条的文件交替打开取中位数，四次分别是旧/新 94/102、128/129、119/119、91/108 ms，在机器波动范围内（P42 记过同样的波动）。也试过把逐条 `await` 改成一次 `Promise.all`，量不出差别，为了不依赖"内存存储的 `appendEntry` 同步加入"这个实现细节，保留逐条加载。
- **DoD**：`npm run check` 通过（第一次 biome 整理了 29 个文件的 import 顺序）；`npm test` 1508 个，1504 通过、4 跳过、0 失败（P68 后 1506 个，多的 2 个是新增的）；`smoke:quickjs`、`smoke:quickjs:legacy`、`smoke:web`、`smoke:browser`、`smoke:browser:runtime`（`BROWSER_BIN` 指向 Edge）通过。
- **e2e**（真 CLI、mock 模型、临时 HOME，脚本没入库）：`-p` 新建会话写出一个文件；`--continue -p` 接着同一个文件；把 P68 写出的旧文件放进这个项目的会话目录，`--repl --session <旧 id>` 里 `/sessions` 列出新旧两个会话、`/fork` 写出新文件且头里的 `parentSession` 指向旧文件、复制了全部条目；`--session <旧 id> -p` 在旧文件里原地续写，发给模型的是旧会话叶子所在的那条分支。
- **和规格的出入**：
  - 验收第一条的 grep 在内核里只剩 `capabilities.ts` 的 `FileSystem` 接口定义（`readTextFile`、`appendFile`、`listDir` 三个方法名），这是能力接口本身，不是会话文件读写。
  - `/handoff` 只在 TUI 里有（REPL 没有这个命令），e2e 没走；它写新会话用的是 `SessionRepo.create({ parentSession })`，由搬过去的 `create({ parentSession })` 用例与 `tui-p37` 测试覆盖。`-r` 是交互式选择器，列表由 e2e 里的 `/sessions` 和测试覆盖。
  - `smoke:browser:runtime` 不碰会话仓库；浏览器宿主的会话由 `host-browser` 的单测（`createBrowserSessionRepo` 在内存文件系统上往返）覆盖。
- **提交与 CI**：提交 `416ebfe`（用户：「不着急同步；其他按你建议来，开搞吧」，硬规则 6）已推送；push 后 CI run 48297373274 全绿：三路 gate（Ubuntu Node 22/24、Windows Node 22）、smoke（含 `smoke:pack`）、dialects。
