# 结构化输出

这一页讲怎样让一次提问返回一个符合 JSON Schema 的值，而不是一段要你自己解析的文字。用到的包是 `@yophon/tau-ext-output`，代码取自 `examples/embed/structured-output.ts`，不需要密钥就能运行：

```bash
node examples/embed/structured-output.ts
```

## 向 Agent 要一个值

先写好格式。`Triage` 是给 TypeScript 看的类型，`triageSchema` 是发给模型并用来校验的格式，两者要由你保持一致：

<!-- snippet: examples/embed/structured-output.ts#schema -->
```ts
interface Triage {
	area: "billing" | "export" | "login";
	customers: number;
	summary: string;
}

const triageSchema = {
	type: "object",
	properties: {
		area: { type: "string", enum: ["billing", "export", "login"] },
		customers: { type: "integer", minimum: 1, description: "How many customers reported it" },
		summary: { type: "string", maxLength: 80 },
	},
	required: ["area", "customers", "summary"],
	additionalProperties: false,
};
```

扩展装进注册表一次，之后每次提问用 `request()`，各给各的格式：

<!-- snippet: examples/embed/structured-output.ts#request -->
```ts
const output = createStructuredOutput();
const extensions = await ExtensionRegistry.load([output.extension], { strict: true });
const agent = new Agent({
	platform: defaultPlatform(),
	model: { id: "scripted" },
	transport,
	tools: [readTicket],
	extensions,
});

const triage = await output.request<Triage>(agent, "Triage ticket 7.", {
	schema: triageSchema,
	description: "The triage of one support ticket.",
	// A rule the schema cannot say. The returned text goes to the model, which then tries again.
	check: (value) => (value.summary.endsWith(".") ? undefined : "summary must be a full sentence"),
	// The same events agent.prompt() yields.
	onEvent: (event) => {
		if (event.type === "tool_result")
			console.log(`${event.toolCall.name}: ${event.result.isError ? "refused" : "ok"}`);
	},
});
console.log(triage);

// Another request on the same agent, with a schema of its own. The root does not have to be an object.
const tags = await output.request<string[]>(agent, "Which tags fit?", {
	schema: { type: "array", items: { type: "string" }, minItems: 1 },
});
console.log(tags);
```

`request()` 返回的值一定通过了格式和 `check` 的检查。示例里的模型第一次把 `customers` 写成了 0，被退回后改对，所以输出是：

```text
read_ticket: ok
final_output: refused
final_output: ok
```

| 选项 | 含义 |
|---|---|
| `schema` | 值要符合的 JSON Schema。根可以是任何类型 |
| `description` | 告诉模型这个答案是什么 |
| `check` | 格式表达不了的规则。返回文字表示不合格，文字原样交给模型；返回 `undefined` 表示合格。可以是异步函数，也可以在这里调用 zod 之类的库 |
| `retries` | 不合格后最多重答几次，默认 2 |
| `signal` | 取消信号 |
| `onEvent` | 接收这次运行的事件，和 `agent.prompt()` 产出的相同 |

## 它怎么运作

`request()` 期间，Agent 多声明一个名为 `final_output` 的工具，参数就是你给的格式。模型可以先用别的工具，做完后调用它交出答案，运行随即结束。只要端点支持工具调用就能用，不要求它支持原生的 JSON Schema 输出。

- **答案不合格**：具体问题作为工具结果返回，一次最多列 8 条，模型接着改。
- **模型直接用文字作答**：追加一条提醒，再请求一次。
- **答案被输出长度上限截断**：算一次不合格。最后仍然失败时，错误里会写明是被截断的。
- **一条回复里多次提交**：全部退回，要求合成一次。有的模型会把列表拆成每次一项，只取其中一次会丢数据。
- **和别的工具在同一条回复里提交**：先记下答案，再走一轮，让模型看到其他工具的结果。它可以改交一份，也可以直接结束。

前四种共用 `retries` 这一个次数。

`request()` 结束后，不管成功还是失败，`final_output` 都会撤掉，普通提问看不到它。提问、调用和提醒都照常写进会话。装了[审批](approvals.md)时，提交答案在默认策略的每个权限档位下都不需要询问。

## 拿不到值时

次数用完时抛出 `StructuredOutputError`，它的 `code` 是 `"invalid_response"`，`problems` 是最后一次答案的问题，`received` 是最后一次收到的内容：

<!-- snippet: examples/embed/structured-output.ts#failure -->
```ts
try {
	await output.request(agent, "How long will the fix take, in days?", { schema: { type: "integer" }, retries: 0 });
} catch (error) {
	if (!(error instanceof StructuredOutputError)) throw error;
	console.log(error.code, error.problems);
	console.log("last answer:", error.received);
}
```

`request()` 和 `agent.prompt()` 有一处不同：模型请求失败时，`prompt()` 以一条出错的回复结束，`request()` 没有值可以返回，所以直接抛错。

| 情况 | 抛出的错误 |
|---|---|
| 次数用完，或者运行提前结束，还没有合格的答案 | `StructuredOutputError` |
| 模型请求失败，装了重试扩展时是重试之后仍然失败 | 那次请求的错误 |
| 取消 | `aborted` |
| 用完了 `maxTurnsPerPrompt` | `max_turns` |
| Agent 正在运行 | `busy` |
| 格式有问题，或者扩展没有装进这个 Agent 的注册表 | `invalid_options`，在请求模型之前抛出 |

## 支持哪些格式

会校验的关键字：

| 类别 | 关键字 |
|---|---|
| 通用 | `type`、`enum`、`const`、`anyOf`、`oneOf`、`allOf`、文档内的 `$ref`（配合 `$defs` 或 `definitions`） |
| 对象 | `properties`、`required`、`additionalProperties`、`propertyNames`、`minProperties`、`maxProperties` |
| 数组 | `items`、`prefixItems`、`minItems`、`maxItems`、`uniqueItems` |
| 字符串 | `minLength`、`maxLength`、`pattern` |
| 数字 | `minimum`、`maximum`、`exclusiveMinimum`、`exclusiveMaximum`、`multipleOf` |

`title`、`description`、`default`、`examples`、`format` 这类只给模型看，不校验。要保证是合法的邮箱或日期，用 `pattern` 或 `check`。遇到会影响结果而它不支持的关键字，例如 `not` 和 `if`，在请求模型之前就抛出 `invalid_options` 并指出位置，不会悄悄放过。

根不是对象的格式，发给模型时会包成 `{ value: … }`，返回时拆开。这种格式里的 `$ref` 只能指向 `$defs` 或 `definitions`。

只想用这个校验器时，`compileSchema(schema)` 返回一个函数，传入值得到问题列表，空数组表示通过。

## 在轻量循环里用

`runLoop()` 没有扩展，用 `outputTool()` 得到一个普通工具，运行结束后读 `result()`：

<!-- snippet: examples/embed/structured-output.ts#loop -->
```ts
const output = outputTool<Triage>({ schema: triageSchema });
const run = runLoop({
	model: "scripted",
	transport,
	input: "Triage ticket 7.",
	tools: fixedTools([readTicket, output.tool]),
});
for await (const event of run) {
	if (event.type === "agent_settled") console.log("aborted:", event.aborted);
}
// undefined when the model answered in text and never called the tool.
console.log(output.result()?.value);
```

它能纠正不合格的答案，但看不到整次运行，所以比 `request()` 少几样：

- 模型用文字作答时没有提醒，`result()` 是 `undefined`，由你决定要不要再问一次。
- 没有 `retries`，次数由 `runLoop()` 的 `maxTurns` 限制。
- 发现不了一条回复里的多次提交，只保留最后一次的结果。

`outputTool()` 的返回值每次运行新建一个，不要复用。

## 提示词缓存

工具声明在请求里排在对话之前。`final_output` 加进来和撤掉时，这部分各变一次，按前缀缓存提示词的服务会重新计算后面的对话。对话很长、又频繁穿插 `request()` 和普通提问时，这会多花钱。专门做提取的场景，另建一个对话很短的 Agent 更合适。

## 相关页面

- [自定义工具](tools.md)
- [出错时](errors.md)
- [轻量循环](loop.md)
- [命令行的 `--output-schema`](../cli/automation.md#--output-schema只要一个-json-值)
