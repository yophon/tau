# Phase 80：装配包 `@yophon/tau-assembly` 规格书

> 状态：2026-12-12 已实现并通过本地验证。
> 对应 roadmap 阶段：P80。

## 目标

P73–P78 把子代理、压缩、权限、重试、provider 事件、计价、图片、`/tree` 都搬出了内核，代价是每个嵌入方都要自己按对的顺序把它们接回去，而接线规则只写在 roadmap 的一段话和 CLI 的 `workspace.ts` 里。做完后：

1. 新包 `@yophon/tau-assembly`（纯 ES，过纯度门禁）用一个函数 `createAssembly(options)` 给出一个注册表的标准组合，接线规则在包里只写一遍：
   - 压缩注册在最前（同一批里先于 provider 事件、`/tree`）；重试注册在最后；图片在 `tool_result` 处理器之后、宿主的输出事件流之前；权限在图片之前。
   - 通道包装顺序 `providerEvents.wrap(withPricing(base))`；摘要模型和备用模型的通道在用到它们的 Agent 的上下文里包上 provider 事件。
   - 每个 Agent 一把新的预检锁，子 Agent 共用父的；子代理在 Agent 建好后补上父 Agent（`childAgents().attach`）；子 Agent 拆掉 provider 事件层（`unwrapProviderEvents`），各带一套压缩（不报事件、摘要不走父的事件）、按父策略收窄的权限、图片、只重试不换模型的重试，顺序同父。
   - read 的 `allow_large` 余量取压缩的占用估算（`contextUsage`）。
2. CLI 改用它：`workspace.ts`、`extension-loading.ts` 里手写的接线换成 assembly，CLI 的选项、输出、行为不变。
3. 精简用法（不要压缩、重试、事件、导航，只要预检锁和子代理接线）和完整用法都有测试。

## 参照

| 来源 | 读后结论 |
|---|---|
| pi `packages/coding-agent/src/core/sdk.ts` 的 `createAgentSession()` | 一个函数把模型、工具、扩展、会话、设置组装成会话，绑 Node（cwd、agentDir、文件系统上的设置）。**拿来的**：嵌入方只调一个函数拿到接好的东西，选项缺省即标准组合。**偏离的**：tau 的装配包不碰宿主——不读设置文件、不找目录、不建会话文件；平台、通道、能力、会话记录器由宿主给，包只管"哪些扩展、什么顺序、怎么接"。 |
| 本仓库 CLI `workspace.ts`（P73–P78 的接线）、roadmap「装配包」一条 | 规则逐条搬进包里，CLI 的 `lastExtensions`、`toolPermissions`、`attachAgent` 那段 `childExtensions`、`extension-loading.ts` 里建压缩、provider 事件、导航的那段改为调用 assembly。 |

## 接口草案

```ts
// @yophon/tau-assembly
export interface AssemblyOptions {
	/** P74。false：不压缩。函数在每次用到时以压缩方 Agent 的上下文读取。缺省：pi 的默认值。 */
	compaction?: false | CompactionOptions | ((ctx?: ExtensionContext) => CompactionOptions);
	/** P76。false：不重试。缺省：默认退避、不换模型。 */
	retry?: false | RetryOptions | ((ctx?: ExtensionContext) => RetryOptions);
	/** P77a，缺省 true。 */
	providerEvents?: boolean;
	/** P78 的 /tree 导航与两个树事件，缺省 true。 */
	navigation?: boolean;
	/** P75 的审批；函数在 last() 与每个子 Agent 建立时读。缺省：不装。 */
	permissions?: AssemblyPermissions | (() => AssemblyPermissions | undefined);
	/** P77a 的工具结果图片处理器；缺省：不装。 */
	images?: ImageProcessor;
	/** 给了就在 first() 末尾装 createSubagentsExtension（createAgent 由 assembly 给）。 */
	subagents?: Omit<SubagentsOptions, "createAgent">;
}
export interface AssemblyPermissions { policy: () => PermissionPolicy; ask?: (request: ApprovalRequest) => Promise<boolean> }

export interface AssembledAgentOptions extends AgentOptions {
	pricing?: ModelPricing | ((model: string) => ModelPricing | undefined); // 包在 provider 事件里面
	policy?: PermissionPolicy;            // 这个 Agent 的策略；子 Agent 由它 forChild
	childExtensions?: (request: ChildAgentRequest) => readonly Extension[]; // 标准子扩展之后、重试之前
}

export interface Assembly {
	readonly compaction?: Compaction; readonly retry?: Retry;
	readonly providerEvents?: ProviderEvents; readonly navigation?: TreeNavigation;
	readonly createChildAgent: CreateChildAgent;      // 给 createSubagentsExtension
	readonly contextUsage?: ReadToolOptions["contextUsage"];
	first(): Extension[];                             // 压缩、provider 事件、导航、(子代理)
	last(tail?: readonly Extension[]): Extension[];   // 权限、图片、tail、重试
	load(extensions, options?: { host?, tail? }): Promise<ExtensionRegistry>; // first + extensions + last
	transport(base: ChatTransport, context: () => ExtensionContext, pricing?): ChatTransport;
	codingTools(capabilities, options?): Tool[];      // createCodingTools，补上 images 与 contextUsage
	createAgent(options: AssembledAgentOptions): Agent;
}
export function createAssembly(options?: AssemblyOptions): Assembly;
```

一个 assembly 对应一个注册表（压缩、重试、事件、导航、子代理接线都按注册表一份）；同一注册表上同一时刻一个 Agent（CLI 已是如此）。

## 范围内

- 新包 `packages/assembly`（`package.json`、`tsconfig*.json`、`src/index.ts`、`test/`），加进根 `package.json` 的 `check:types`/`test`、`package-lock.json` 的工作区条目、`release-lib.mjs` 的发布列表（依赖序）、`check-kernel-purity.mjs` 的纯包列表；CLI 依赖它，`npm-shrinkwrap.json` 重生成。
- CLI：`extension-loading.ts` 收一个 assembly（取代 `compactionOptions` 参数和自建的压缩、provider 事件、导航、子代理接线）；`workspace.ts` 每次加载建一个 assembly，`buildAgent` 用 `assembly.createAgent`/`codingTools`，`lastExtensions`/`toolPermissions`/子 Agent 扩展删掉；`compaction-host.ts`、`retry-host.ts` 只留事件转发。
- 测试：精简用法、完整用法（顺序、通道包装、子 Agent 拆层与共用锁、权限收窄、摘要/备用通道包事件、图片、`contextUsage`、`load`）。

## 范围外

- gopan 改用（另一个仓库，本次不碰）。
- 会话存储：仍由宿主建 `JsonlSessionRepo`/记录器传给 `createAgent`（`session`、`initialMessages` 原样转交）；包不碰文件系统。
- CLI 特有的扩展（审计、钩子、状态栏、ask_user、MCP、LSP、事件流）和 `/model` 切换的通道包装（`provider-host.ts`）不进包。

## 验收清单

- [x] `createAssembly()` 精简与完整两种用法的单测通过（假通道，不碰宿主 API）
- [x] 纯度门禁覆盖新包；结构门禁通过
- [x] CLI 相关测试（p57-hub、p73/p74/p75/p76/p77a 的 CLI 测试、e2e）不改断言通过
- [x] 锁文件、shrinkwrap 一致（`check:shrinkwrap`）
- [x] 本地综合验证通过。`npm run check`、全套测试（1,661 通过、4 跳过、0 失败）、`npm run smoke:pack` 和 Windows QuickJS MCP 冒烟（连续 5 次）均通过。

## 风险与开放问题

- CLI 原来每次 `add` 一批，现在 `last()` 合成一批加入：顺序不变，只是同一次 `add`；注册失败的回滚粒度变大（这些都是内置扩展，不会失败）。
- 子 Agent 的重试设置原来在子 Agent 建立时读一次，现在同样在建立时读一次（不变）。

## 实施记录

**改了什么**

- 新包 `packages/assembly`（`src/index.ts` 一个文件，`test/assembly.test.ts` 6 个用例）。接口与草案一致；补了 `AnyExtension`（`first()`/`last()` 收发 `Extension | InlineExtension`，导航的扩展是 `InlineExtension`）。P79 落地后 `navigation` 选项也管 `session_before_fork`/`session_before_switch`（同一个导航扩展定义），注释已写明。
- CLI：`extension-loading.ts` 的最后一个参数从 `compactionOptions` 换成 `assembly`（缺省 `createAssembly()`），`LoadedExtensions` 去掉 `attachAgent`/`compaction`/`providerEvents`/`navigation`；`workspace.ts` 每次加载（含 `/reload`）`assemble()` 一份 assembly 加压缩和重试的监听表，四张按注册表的 WeakMap 合成一张 `assembled`，`toolPermissions`、`lastExtensions`、`policyOf` 和子 Agent 扩展表删掉，`buildAgent` 用 `assembly.codingTools` 与 `assembly.createAgent({ …, policy })`；工作区没加载过的注册表（实际没有）拿一份全关的 assembly，和原来查不到时的降级一样。`compaction-host.ts` 加 `eventListeners`（`createHostCompaction` 改用它，测试还在用），`retry-host.ts` 删 `createHostRetry`，`provider-host.ts` 删 `contextTransport`。
- 工程：根 `package.json` 的 `check:types`、`test` 加上新包；`package-lock.json` 手工加工作区条目（`node_modules/@yophon/tau-assembly` 链接、`packages/assembly`、CLI 的依赖）；`packages/cli/npm-shrinkwrap.json` 按生成脚本的遍历顺序手工加条目（CLI 依赖按字母序它排第一，它依赖的 8 个包都已是 CLI 的依赖，其余条目顺序不变）；`release-lib.mjs` 的发布列表把它排在 ext-retry 之后；`check-kernel-purity.mjs` 的纯包列表加上它（8 个外部依赖）。CI 不用改（`npm ci` 建链接，check/test 跟着根脚本走）。

**和规格的偏差**：无。顺手修了 architecture.md 里 `workspace.ts` 一行还写着 P78 已删的 `commandOutput`、扩展系统一节同样的旧句子，以及纯度门禁的包列表漏了 ext-retry、sessions、host-ext。

**验证记录**

- `node --test packages/assembly/test/assembly.test.ts`：6/6 通过（精简用法：不装任何标准扩展、通道原样、预检锁父子共用、给定的锁照用、没有 Agent 时子代理报不可用；完整用法：`first()`/`last()` 的顺序、`codingTools` 的只读、通道是事件包计价、备用模型的请求走 Agent 的 provider 事件、子 Agent 拆事件层留计价、子 Agent 自己重试不向父的监听报事件、权限按模式收窄、宿主的 `childExtensions`、会话记录器原样转交、`/tree` 导航跑注册表里的树事件）。
- CLI（`--test-concurrency=1`，与 P78a、P79 的改动同在工作树里）：e2e、p36、p37 58 过 1 跳过；p46、p49、p40、p55、modes 46 过 1 跳过；p44-loop、p46-worktree、p60-acp、p62、e2e-anthropic、credentials、p56-hub 50/50；p54、p53、p78 全过；P79 完成后 p57-hub、p44-hooks、hooks、p49-hooks、p44、p78 与本包 56/56。
- 内核与被装配的包：kernel、ext-retry、ext-compaction、ext-subagents、providers、permissions、tools 的测试 582/582。
- 装配包已纳入工作区类型、纯度和发布检查。CLI shrinkwrap 校验通过。

**新包的落地**：`node_modules/@yophon/tau-assembly` 的工作区链接已在本机（指向 `packages/assembly`）；别的检出跑 `npm install --ignore-scripts` 或 `npm ci` 即可建立。
