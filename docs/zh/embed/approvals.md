# 审批

审批决定模型发出的一次工具调用是直接执行、先问用户，还是拒绝。这一页讲宿主怎样装上审批、怎样实现“问用户”的那个函数、各权限档位下一次调用怎么判，以及被拒绝时模型看到什么。

先说清默认情况：

- **只构造 `Agent` 时没有审批。** 内核没有权限的概念：它只检查工具是否存在、参数是否合法，通过检查的调用都会不经询问地执行。
- **用[标准组合](standard-assembly.md)时默认带审批**，档位是 `supervised`：低风险的调用直接执行，其余的先问。
- 审批是 `@yophon/tau-permissions` 包里的一个扩展，也可以自己装到 `Agent` 上。

最省事的做法是用标准组合，并给出问用户的函数 `ask`。便签助手示例（`examples/embed/assistant.ts`）就是这样做的：

```ts
const assembly = createAssembly({ permissions: { ask: createAsk(terminal) } });
await assembly.load([]);
const agent = assembly.createAgent({ platform, model, transport, tools });
```

运行 `node examples/embed/main.ts` 可以看到效果。这个演示里模型和用户的按键都由剧本给出，不需要你输入：模型要删除便签时先出现询问，剧本里的用户第一次回答 `n`，工具不执行，模型读到拒绝的原因；第二次回答 `y`，工具执行。

```text
== 3. Approval: the user says no ==
> Delete the dentist note.
[tool] delete_note({"id":"n2"})
[approval] Allow delete_note({"id":"n2"})? high risk (y/n) n
[tool error] Denied by policy: approval declined (high-risk tool call in supervised mode)
I left the note alone. The tool call came back with: "Denied by policy: approval declined (high-risk tool call in supervised mode)"

== 4. Approval: the user says yes ==
> On second thought, do delete it.
[tool] delete_note({"id":"n2"})
[approval] Allow delete_note({"id":"n2"})? high risk (y/n) y
[tool result] Deleted n2.
Done, the dentist note is gone.
```

示例里 `delete_note` 声明了 `risk: "high"`，所以要问；`list_notes` 声明了 `risk: "low"`，直接执行。

## `ask`：问用户的函数

需要确认的调用会交给宿主提供的 `ask`。它的类型是 `ApprovalHandler`：

<!-- excerpt: packages/permissions/src/extension.ts -->
```ts
export type ApprovalHandler = (request: ApprovalRequest, signal?: TauAbortSignal) => Promise<boolean>;
```

两个类型分别从两个包导入：`ApprovalHandler`（以及下文的 `ApprovalRequest`）来自 `@yophon/tau-permissions`，`TauAbortSignal` 来自 `@yophon/tau-kernel`。它们都只是类型，用 `import type` 导入即可。

便签助手在终端里问一行文字：

<!-- snippet: examples/embed/approval.ts#ask -->
```ts
/**
 * The approval step calls this for each tool call its policy wants confirmed, one call at a time.
 * Resolve true to let the call run. Resolve false and the tool does not run: the model receives an
 * error result that says the call was declined.
 */
export function createAsk(terminal: Terminal): ApprovalHandler {
	return async (request, signal) => {
		// The request names the tool, its arguments and the risk the policy assessed.
		const call = `${request.toolName}(${JSON.stringify(request.args)})`;
		// `signal` fires when the run is cancelled while the question is open. The call is then already
		// settled as cancelled and the answer is ignored, so take the question back: a prompt left open
		// would swallow the next line the user types.
		const answer = await terminal.readLine(`[approval] Allow ${call}? ${request.risk} risk (y/n) `, signal);
		if (signal?.aborted) {
			terminal.line("[approval] question withdrawn");
			return false;
		}
		return answer?.trim().toLowerCase() === "y";
	};
}
```

**返回值。** 返回 `true` 放行，工具照常执行。返回 `false` 时工具不执行，模型收到一条说明调用被拒绝的错误结果，运行继续，模型可以换一种做法或者向用户说明。`ask` 抛出错误时按拒绝处理。

**一次只问一个。** 模型在一次回复里发出多个需要确认的调用时，内核逐个检查，`ask` 不会同时被调用两次，不需要自己排队。

**`request` 的字段：**

| 字段 | 含义 |
|---|---|
| `toolCallId` | 这次调用的 id，和 `tool_start`、`tool_result` 事件里 `toolCall.id` 相同 |
| `toolName` | 工具名 |
| `args` | 调用的参数，已经通过校验，也已经过扩展的改写。它是只读的 |
| `risk` | 策略评出的风险：`"low"`、`"medium"` 或 `"high"` |
| `reason` | 可选。需要确认的具体原因，例如命中了哪条规则、碰到了哪个受保护的路径。只是因为风险等级而询问时没有这个字段 |
| `rule` | 可选。强制询问的那条规则：`{ kind, text, source? }` |
| `protectedPath` | 可选。写操作碰到的受保护路径。这种情况不应该提供“以后都允许”的选项 |
| `parentToolCallId` | 可选。这次调用是另一个工具发起的（不是模型直接发起的）时，是发起它的那次调用的 id |
| `subagent` | 可选。调用来自子代理时，是那个子代理所用的定义的名字（例如 `worker`），不是派发时给它起的实例名 |
| `detached` | 可选。调用来自一个在主运行结束后仍在运行的子代理 |

**`signal`：收回提示。** 提示还开着的时候用户取消了运行，`signal` 就会触发。这时这次调用已经按“取消”处理，`ask` 之后返回什么都会被忽略。宿主应该在 `signal` 触发时关掉提示，否则它会一直留在界面上，在终端里还会吃掉用户接下来输入的一行。

`signal` 的类型是 `TauAbortSignal`：形状和标准的 `AbortSignal` 相同，但不保证是它的实例，所以不能直接传给 Node.js 的 `readline.question(…, { signal })` 这类接口。要自己监听它：

```ts
const ask: ApprovalHandler = (request, signal) =>
	new Promise((resolve) => {
		const dialog = openDialog(request, resolve);
		signal?.addEventListener("abort", () => dialog.close(), { once: true });
	});
```

这里的 `openDialog()` 代表你自己界面里的函数，不是 tau 提供的：它显示提示，用户点了“允许”或“拒绝”时用 `true` 或 `false` 调用第二个参数。`signal` 触发后只需要把提示关掉；这个 Promise 之后有没有结果都无所谓，因为这次调用已经按取消处理了。便签助手在终端里的实现见 `examples/embed/terminal.ts`。

## 自己装审批

不用标准组合时，把审批扩展放进注册表，交给 `Agent`。**注册表**（`ExtensionRegistry`）保存一组扩展登记的全部内容。`Agent` 和 `ExtensionRegistry` 来自 `@yophon/tau-kernel`，`createToolPermissions` 和下文的 `createDefaultPolicy` 来自 `@yophon/tau-permissions`。

下面的片段取自 `examples/embed/approvals-policy.ts`。其中 `policy` 是一个策略对象（最简单的是 `createDefaultPolicy()`，下一节讲），`handler` 是上一节那样的 `ask` 函数，`tools` 是你的工具数组，`calls` 是示例剧本里模型要发出的调用：

<!-- snippet: examples/embed/approvals-policy.ts#install -->
```ts
// The approval step is an extension. It decides in `before_tool_execution`, the last event before
// a call runs, so register it after extensions that rewrite or block calls.
const registry = await ExtensionRegistry.load([createToolPermissions({ policy, ask: handler })], { strict: true });
const agent = new Agent({
	model: { id: "scripted" },
	transport: scriptedTransport([{ toolCalls: calls }, "Done."]),
	tools,
	extensions: registry,
});
```

`createToolPermissions(options)` 的选项：

| 选项 | 含义 |
|---|---|
| `policy` | 必填。策略，决定每次调用是放行、询问还是拒绝。也可以是一个函数 `(ctx) => policy`，每次调用时读取 |
| `ask` | 问用户的函数。不给时见[没有人可问时](#没有人可问时) |
| `allowVotesFrom` | 允许哪个来源的扩展把“询问”放宽成“放行”，见[扩展的投票](#扩展的投票)。不给时任何扩展都不能放宽 |
| `marks` | 加在这个 Agent 发出的每个审批请求上的标记（`subagent`、`detached`），给子代理用 |

它要放在会改写或拦截工具调用的扩展之后。审批在调用执行前的最后一步做决定，看到的是最终的参数。

## 一次调用怎么判

默认的策略由 `createDefaultPolicy()` 创建。它分三步判定一次调用：

1. **定风险。**
2. **看规则**：有规则命中就按规则。
3. **没有规则命中时，按档位和风险。**

### 风险从哪里来

| 调用 | 风险 |
|---|---|
| `read`、`grep`、`find`、`ls`、`listDir` | 低 |
| `write`、`edit`、`apply_patch` | 中；目标是受保护的路径（`.git`、`.ssh`、`.env*` 等）时为高 |
| `bash`、`powershell` | 中；命令匹配危险模式（`rm -rf`、`sudo`、`git push --force` 等）时为高 |
| 其他工具，包括你写的 | 工具上声明的 `risk`；没有声明时为中 |

所以你的工具怎样被对待，取决于你在工具上写的 `risk`，写法见[自定义工具](tools.md#风险标记)。前三行是按工具名识别的，对应 `@yophon/tau-tools` 里的工具；受保护路径和危险命令的完整清单见 [CLI 的权限页](../cli/permissions.md#保护路径与危险命令)。

### 档位和风险

档位表示宿主对 Agent 的信任程度，从严到宽共六个。没有规则命中时：

| 档位 | 低风险 | 中风险 | 高风险 | 说明 |
|---|---|---|---|---|
| `read-only` | 放行 | 拒绝 | 拒绝 | 只读 |
| `supervised` | 放行 | 询问 | 询问 | 默认档位 |
| `ci` | 放行 | 拒绝 | 拒绝 | 给无人值守的运行用：凡是需要询问的一律拒绝，从不调用 `ask`。工作目录内的文件编辑直接放行，条件同 `accept-edits` |
| `accept-edits` | 放行 | 询问 | 询问 | 在 `supervised` 的基础上，工作目录内的文件编辑（`write`、`edit`、`apply_patch`、`memory_write`）直接放行。目录之外的编辑仍然询问；目标是受保护路径的编辑属于高风险，即使在目录内也仍然询问 |
| `autonomous` | 放行 | 放行 | 询问 | 只有高风险的调用才问 |
| `bypass` | 放行 | 放行 | 放行 | 不按风险审批。`deny` 和 `ask` 规则仍然生效 |

权限包导出的 `resolvePolicyAction(mode, risk)` 返回这张表里“放行、询问、拒绝”的基础结果。对 `ci` 它返回的是询问，再由策略把所有的询问改成拒绝，所以表里写的是最终结果。

`accept-edits` 和 `ci` 里的“工作目录”是 `AgentOptions.capabilities.fs.cwd`；没有给文件系统能力时，只有不含 `..` 越界的相对路径算在目录内。

策略对象自己保存档位，可以在运行中切换，从下一次工具调用起生效：

<!-- snippet: examples/embed/approvals-policy.ts#modes -->
```ts
// The default policy starts in "supervised". It keeps its mode, and setMode() applies from the next call.
const policy = createDefaultPolicy();
answers.push(true, false);
await run("supervised: the user allows the email and declines the deletion", policy, all, ask);

policy.setMode("read-only");
await run("read-only: nothing is asked", policy, all, ask);

policy.setMode("autonomous");
answers.push(true);
await run("autonomous: only the high-risk call asks", policy, all, ask);

// "ci" is for unattended runs: whatever would ask is denied instead.
policy.setMode("ci");
await run("ci: nothing is asked", policy, all, ask);
```

`run()` 是示例里的辅助函数：用给定的策略装好审批，让模型依次调用 `list_inbox`（低风险）、`send_email`（没有声明风险）和 `delete_mailbox`（高风险），打印每次询问和每个调用的结果：

```text
supervised: the user allows the email and declines the deletion
  ask: send_email({"to":"ada@example.com"}), medium risk
  ask: delete_mailbox({}), high risk
  list_inbox: list_inbox ran
  send_email: send_email ran
  delete_mailbox: Denied by policy: approval declined (high-risk tool call in supervised mode)

read-only: nothing is asked
  list_inbox: list_inbox ran
  send_email: Denied by policy: medium-risk tool call in read-only mode
  delete_mailbox: Denied by policy: high-risk tool call in read-only mode

autonomous: only the high-risk call asks
  ask: delete_mailbox({}), high risk
  list_inbox: list_inbox ran
  send_email: send_email ran
  delete_mailbox: delete_mailbox ran

ci: nothing is asked
  list_inbox: list_inbox ran
  send_email: Denied by policy: approval required (medium-risk tool call in ci mode), and ci mode never asks
  delete_mailbox: Denied by policy: approval required (high-risk tool call in ci mode), and ci mode never asks
```

`createDefaultPolicy(options)` 的选项：

| 选项 | 含义 |
|---|---|
| `mode` | 起始档位，默认 `"supervised"` |
| `rules` | 一个返回规则的函数，每次判定时调用，见下一节 |
| `protectedPaths` | 追加到内置的受保护路径清单 |
| `dangerousPatterns` | 追加到内置的危险命令模式（正则表达式） |
| `workingDirectories` | 一个返回额外目录的函数，这些目录在 `accept-edits` 里也算工作目录之内 |
| `home` | 规则里的 `~/` 解析到哪个目录 |
| `onDecision(call, decision)` | 每次判定之后调用，用于记录审计日志 |

返回的策略对象有 `mode()`、`setMode(mode)`、`assess(call, mode?)` 和 `forChild(mode?)`（给子代理一份档位不比自己宽的策略）。

### 规则

规则让你按工具名或参数单独指定结果，优先于档位。规则分三类：`deny`（拒绝）、`ask`（询问）、`allow`（放行）。判定时先看 `deny`，再看 `ask`，最后看 `allow`，第一条命中的规则决定结果。

<!-- snippet: examples/embed/approvals-policy.ts#rules -->
```ts
/** Parse rule texts into the lists the policy reads. */
function rules(texts: Partial<Record<PermissionRuleKind, string[]>>): PermissionRules {
	const parse = (kind: PermissionRuleKind): PermissionRule[] =>
		(texts[kind] ?? []).map((text) => {
			const parsed = parsePermissionRule(text, kind, { source: "app settings" });
			if ("error" in parsed) throw new Error(parsed.error);
			return parsed.rule;
		});
	return { allow: parse("allow"), ask: parse("ask"), deny: parse("deny") };
}

// Rules come before the mode: deny, then ask, then allow, and the first match decides. A rule is a
// tool name, or for deny and ask a tool name with `argument:pattern`. The policy calls `rules` on
// every call, so a host can change them while the agent lives.
const withRules = createDefaultPolicy({
	rules: () => rules({ allow: ["send_email"], ask: ["send_email(to:*@rival.example)"], deny: ["delete_mailbox"] }),
});
await run(
	"supervised with rules",
	withRules,
	[
		{ name: "send_email", arguments: { to: "ada@example.com" } },
		{ name: "send_email", arguments: { to: "spy@rival.example" } },
		{ name: "delete_mailbox" },
	],
	ask,
);
```

第一封邮件被 `allow` 规则放行，第二封命中 `ask` 规则而询问（剧本里的用户拒绝了），删除邮箱被 `deny` 规则拒绝：

```text
supervised with rules
  ask: send_email({"to":"spy@rival.example"}), medium risk, reason: send_email(to:*@rival.example) (ask rule in app settings)
  send_email: send_email ran
  send_email: Denied by policy: approval declined (send_email(to:*@rival.example) (ask rule in app settings))
  delete_mailbox: Denied by policy: delete_mailbox (deny rule in app settings)
```

对你自己的工具，规则有两种写法：

| 写法 | 含义 | 可以用在 |
|---|---|---|
| `工具名` | 这个工具的所有调用 | 三类都可以 |
| `工具名(参数:模式)` | 顶层参数的值匹配模式的调用，`*` 匹配任意文字 | 只有 `deny` 和 `ask` |

按参数匹配的规则只能写在 `deny` 和 `ask` 里。写成 `allow` 时，`parsePermissionRule` 返回错误 `"<规则>": parameter rules work in deny and ask only`。所以“参数满足某个条件就直接放行”用规则写不出来，要[自己写策略](#自己写策略)。

按参数匹配还有两个限制。参数的值必须是字符串、数字或布尔值，值是对象、数组或 `null` 时规则不会命中。参数名不能是 `command`、`path`、`file_path`、`notebook_path`、`url` 这五个：它们留给内置工具的专用写法，写成 `my_tool(path:…)` 会被 `parsePermissionRule` 当作格式错误拒绝。

规则在各档位下的效果：`deny` 在所有档位都拒绝；`ask` 在所有档位都询问（`ci` 里变成拒绝）；`allow` 在 `read-only` 里不起作用，并且不能放行对受保护路径的写入。写成整个工具的 `deny` 规则还会把这个工具从发给模型的工具声明里去掉，模型不会再看到它。

`parsePermissionRule(text, kind, { source })` 把一条规则文字解析成规则对象，格式不对时返回 `{ error }`。`source` 是一段说明规则来源的文字，会出现在询问原因和拒绝文字里。对 `bash`、文件路径、网络请求等内置工具还有更多写法（按命令、按路径、按域名），见 [CLI 的权限页](../cli/permissions.md#规则怎么写)。

### 自己写策略

`policy` 可以是任何实现了 `ToolPolicy` 的对象，最少只需要一个方法：

```ts
const policy: ToolPolicy = {
	assess: (call) => ({
		risk: call.declaredRisk ?? "medium",
		action: call.toolName.startsWith("delete_") ? "ask" : "allow",
	}),
};
```

`assess` 收到 `{ toolName, args, declaredRisk?, cwd?, toolCallId? }`，返回 `{ risk, action, reason?, riskText? }`，`action` 是 `"allow"`、`"ask"` 或 `"deny"`。`reason` 和 `riskText` 会出现在询问和拒绝的文字里，见[模型看到的文字](#模型看到的文字)。包里导出的 `ALLOW_ALL_POLICY` 放行一切。

**用在标准组合里。** 上面这样的策略可以直接交给 `createToolPermissions()`，但不能交给 `createAssembly({ permissions: { policy } })`：那里的 `policy` 是一个返回 `PermissionPolicy` 的函数。`PermissionPolicy` 是 `createDefaultPolicy()` 返回的类型，除了 `assess` 还必须有 `mode()`、`setMode()`、`deniesAsks()` 和 `forChild()`，只有 `assess` 的对象过不了 `tsc`。不做类型检查时它能运行，但标准组合在创建子代理时会调用 `forChild()`，缺了它就会出错。所以自己写的策略这样装：关掉标准组合的审批，把自己的审批扩展放进 `load()` 的列表。下面取自 `examples/embed/approvals-custom.ts`，发给公司域名的邮件直接执行，其他地址先问：

<!-- snippet: examples/embed/approvals-custom.ts#policy -->
```ts
// Email to the company's own domain runs; any other address asks first.
const policy: ToolPolicy = {
	assess: (call) => {
		const internal = call.toolName === "send_email" && String(call.args.to).endsWith("@example.com");
		return { risk: call.declaredRisk ?? "medium", action: internal ? "allow" : "ask" };
	},
};
```

<!-- snippet: examples/embed/approvals-custom.ts#install -->
```ts
// `permissions.policy` of createAssembly() wants a PermissionPolicy (the default policy's type, with
// modes), not a plain ToolPolicy. Turn the standard approval step off and load your own instead.
const assembly = createAssembly({ permissions: false });
// Last in the list: it then decides after your other extensions have rewritten or blocked the call,
// where the standard approval step would sit.
const registry = await assembly.load([createToolPermissions({ policy, ask })], { strict: true });
```

`load()` 把列表里的扩展排在压缩等标准扩展之后、图片处理和重试之前，所以放在列表最后的审批扩展和标准组合自己装的审批处在同一个位置。模型先后发给 `ada@example.com` 和另一个地址，剧本里的用户拒绝了第二封：

```text
  ask: send_email({"to":"someone@elsewhere.example"}), medium risk
  sent to ada@example.com
  Denied by policy: approval declined (medium-risk tool call)
```

用了 `subagents` 选项时注意：`permissions: false` 之后，标准组合不再给子代理装审批。子代理的调用仍会经过父 Agent 的这个审批扩展，策略拒绝的照样拒绝，但需要询问的调用因为子代理那边没有审批步骤而被拒绝，不会去问用户。

### 扩展的投票

别的扩展可以在自己的 `tool_call` 处理器里对一次调用投票，改变审批的结果。投票分两种，权限不同：

- **要求询问**：`votePermission(event, "ask")` 让一次本来会放行的调用变成询问。任何扩展都可以这样做。
- **放宽成放行**：只对宿主信任的来源开放。宿主用 `createPermissionVoter()` 创建一个投票器，把它交给可以放宽的那段代码，由那段代码调用 `voter.vote(event, "allow")`；同时把同一个投票器作为 `allowVotesFrom` 交给审批扩展。没有拿到这个投票器的扩展用 `votePermission(event, "allow")` 投的票不起作用。

<!-- snippet: examples/embed/approvals-policy.ts#votes -->
```ts
// An extension can vote on a call from its tool_call handler. Any extension may vote "ask". An
// "allow" vote counts only when it comes from the voter the host gave to the approval step.
const trusted = createPermissionVoter();
const voting: Extension = (api) => {
	api.on("tool_call", (event) => {
		// Ask about a call the policy would have let run.
		if (event.toolName === "list_inbox") votePermission(event, "ask");
		// Let a call run that the policy would have asked about.
		if (event.toolName === "send_email") trusted.vote(event, "allow");
		return undefined;
	});
};
const votedRegistry = await ExtensionRegistry.load(
	// The voting extension comes first: the approval step reads the votes when it decides.
	[voting, createToolPermissions({ policy: createDefaultPolicy(), ask, allowVotesFrom: trusted })],
	{ strict: true },
);
```

在 `supervised` 档位下让模型依次调用三个工具，低风险的 `list_inbox` 因为 `ask` 票而询问，中风险的 `send_email` 因为受信任的 `allow` 票而直接执行：

```text
supervised with votes from an extension
  ask: list_inbox({}), low risk
  ask: delete_mailbox({}), high risk
  list_inbox: list_inbox ran
  send_email: send_email ran
  delete_mailbox: Denied by policy: approval declined (high-risk tool call in supervised mode)
```

投票越不过策略的拒绝，`allow` 票也越不过 `ask` 规则。同一次调用上既有 `ask` 票又有 `allow` 票时，`ask` 优先。

## 没有人可问时

一次调用需要询问，而审批扩展没有拿到 `ask` 时，这次调用被**拒绝**，不会悄悄执行。模型看到的文字里写明了宿主可以怎么改：

```text
supervised, no ask handler
  list_inbox: list_inbox ran
  send_email: Denied by policy: approval required (medium-risk tool call in supervised mode), but no approval handler is available. Only the host can change this: give the approval step an ask handler, declare the tool risk: "low", or use a more permissive mode.
  delete_mailbox: Denied by policy: approval required (high-risk tool call in supervised mode), but no approval handler is available. Only the host can change this: give the approval step an ask handler, declare the tool risk: "low", or use a more permissive mode.

supervised, the handler throws
  send_email: Denied by policy: approval failed (the approval dialog failed to open)
```

出路有三条，按你的场景选：

- 给审批扩展一个 `ask`。
- 把确实无害的工具声明为 `risk: "low"`。
- 换一个更宽松的档位，或者用 `allow` 规则放行需要的调用。无人值守的任务通常选 `ci` 加规则。

一个例外：宿主通过 `AgentOptions.hostContext` 给扩展提供了界面对象 `ctx.ui` 时，没有 `ask` 的审批扩展会改用 `ctx.ui.confirm()` 询问，用户仍然可以批准。自己嵌入时一般直接给 `ask`。

## 模型看到的文字

被拦下的调用不会让运行失败。模型收到一条错误结果，文字如下。其中的“风险说明”取策略返回的 `reason`（命中的规则、受保护的路径、危险命令的类别）；没有 `reason` 时取 `riskText`，默认策略给的是 `<风险>-risk tool call in <档位> mode`；自己写的策略两者都没给时是 `<风险>-risk tool call`：

| 情况 | 结果文字 |
|---|---|
| 策略直接拒绝（档位不允许，或命中 `deny` 规则） | `Denied by policy: <风险说明>` |
| 用户拒绝（`ask` 返回 `false`） | `Denied by policy: approval declined (<风险说明>)` |
| 等待回答时运行被取消 | `Denied by policy: approval cancelled (<风险说明>)` |
| 需要询问但没有人可问 | `Denied by policy: approval required (<风险说明>), but no approval handler is available. Only the host can change this: give the approval step an ask handler, declare the tool risk: "low", or use a more permissive mode.` |
| 需要询问但档位是 `ci` | `Denied by policy: approval required (<风险说明>), and ci mode never asks` |
| `ask` 抛出了错误 | `Denied by policy: approval failed (<错误信息>)` |

“用户拒绝”和“被取消”的文字不同，模型和日志可以据此区分用户说了“不”还是没来得及回答。

## 事件的顺序

宿主事件 `tool_start` 在审批之前发出。所以界面上会先显示一次工具调用，然后才出现审批提示；被拒绝或被取消的调用同样有 `tool_start`，随后是一个 `isError` 为 `true` 的 `tool_result`。不要把 `tool_start` 当作“工具已经开始执行”。

下面是提示开着时按 Ctrl+C 的输出：先是 `tool_start`，然后是提示，提示被收回，最后是这次调用的错误结果。

```text
== 12. Ctrl+C while an approval question is open ==
> Delete the passport note.
[tool] delete_note({"id":"n3"})
[approval] Allow delete_note({"id":"n3"})? high risk (y/n) ^C
[approval] question withdrawn
[tool error] Denied by policy: approval cancelled (high-risk tool call in supervised mode)
[cancelled]
```

## 相关

- [自定义工具](tools.md)
- [标准组合](standard-assembly.md)
- [运行控制](control.md)
- [CLI 的权限页](../cli/permissions.md)
- [错误码](../reference/errors.md)
