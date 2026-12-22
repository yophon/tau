# Structured output

This page covers how to make a prompt return a value that matches a JSON Schema instead of text you have to parse yourself. The package is `@yophon/tau-ext-output`. The code comes from `examples/embed/structured-output.ts`, which runs without an API key:

```bash
node examples/embed/structured-output.ts
```

## Asking an Agent for a value

Start with the schema. `Triage` is the type TypeScript sees; `triageSchema` is what the model gets and what the answer is checked against. Keeping the two in step is up to you:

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

Load the extension into the registry once. After that, each `request()` brings a schema of its own:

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

A value returned by `request()` has always passed both the schema and `check`. In the example, the model first writes 0 for `customers`, has the answer refused, and corrects it, so the output is:

```text
read_ticket: ok
final_output: refused
final_output: ok
```

| Option | Meaning |
|---|---|
| `schema` | The JSON Schema the value must match. The root can be any type |
| `description` | Tells the model what the answer is |
| `check` | A rule the schema cannot express. Returning text refuses the value, and the model reads that text as is; `undefined` accepts it. It may be async, and is the place to call a library such as zod |
| `retries` | How many times the model may answer again after an answer that does not do. Default 2 |
| `signal` | Cancellation signal |
| `onEvent` | Receives the events of this run, the same ones `agent.prompt()` yields |

## How it works

During `request()`, the Agent declares one more tool, `final_output`, whose parameters are your schema. The model can use its other tools first, then calls this one to hand in the answer, which ends the run. Any endpoint that supports tool calls will do; it does not need native JSON Schema output.

- **The answer does not match**: the specific problems, at most 8 at a time, come back as the tool result, and the model corrects them.
- **The model answers in text**: a reminder is appended and the model is asked once more.
- **The answer is cut off by the output token limit**: this counts as an answer that does not do. If the request fails in the end, the error says the answer was cut off.
- **Several calls in one reply**: all of them are refused, and the model is asked for a single one. Some models hand in a list one item per call, and keeping only one would lose data.
- **A call next to other tools in the same reply**: the answer is kept and one more turn runs, so the model sees the results of the other tools. It can hand in a new answer or simply finish.

The first four share the one `retries` budget.

When `request()` ends, whether it succeeded or failed, `final_output` is removed again, and ordinary prompts do not see it. The prompt, the calls and the reminders are written to the session as usual. With [approval](approvals.md) installed, handing in an answer needs no approval in any permission mode of the default policy.

## When there is no value

When the tries are used up, `request()` throws `StructuredOutputError`. Its `code` is `"invalid_response"`, `problems` says what was wrong with the last answer, and `received` holds the last thing the model gave:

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

`request()` differs from `agent.prompt()` in one way. When a model request fails, `prompt()` ends with a failed reply; `request()` has no value to return, so it throws.

| Case | Error thrown |
|---|---|
| The tries are used up, or the run ended early, without a valid answer | `StructuredOutputError` |
| The model request failed; with the retry extension, it still failed after the retries | That request's error |
| Cancelled | `aborted` |
| `maxTurnsPerPrompt` is used up | `max_turns` |
| The Agent is already running | `busy` |
| The schema has a problem, or the extension is not in this Agent's registry | `invalid_options`, thrown before the model is asked |

## Supported schemas

Keywords that are checked:

| Kind | Keywords |
|---|---|
| General | `type`, `enum`, `const`, `anyOf`, `oneOf`, `allOf`, `$ref` within the document (with `$defs` or `definitions`) |
| Objects | `properties`, `required`, `additionalProperties`, `propertyNames`, `minProperties`, `maxProperties` |
| Arrays | `items`, `prefixItems`, `minItems`, `maxItems`, `uniqueItems` |
| Strings | `minLength`, `maxLength`, `pattern` |
| Numbers | `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf` |

`title`, `description`, `default`, `examples`, `format` and the like are only for the model to read and are not checked. To guarantee a valid email address or date, use `pattern` or `check`. A keyword that would affect the result but is not supported, such as `not` or `if`, throws `invalid_options` naming its place before the model is asked. It is never silently ignored.

A schema whose root is not an object goes to the model wrapped as `{ value: … }` and comes back unwrapped. A `$ref` in such a schema can only point into `$defs` or `definitions`.

To use the checker alone, `compileSchema(schema)` returns a function that takes a value and returns a list of problems. An empty array means the value passed.

## In the lightweight loop

`runLoop()` has no extensions. `outputTool()` gives you an ordinary tool instead; read `result()` after the run:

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

It corrects an answer that does not match, but it cannot see the whole run, so it does less than `request()`:

- A model that answers in text gets no reminder. `result()` is `undefined`, and whether to ask again is up to you.
- There is no `retries`. The `maxTurns` option of `runLoop()` limits the number of tries.
- It does not notice several calls in one reply and keeps only the result of the last one.

Create a new `outputTool()` for each run; do not reuse one.

## Prompt caching

Tool declarations come before the conversation in a request. They change once when `final_output` is added and once when it is removed, so a service that caches prompts by prefix processes the conversation after them again. With a long conversation that often alternates between `request()` and ordinary prompts, this costs extra. For dedicated extraction work, a separate Agent with a short conversation is a better fit.

## Related pages

- [Custom tools](tools.md)
- [When things go wrong](errors.md)
- [The lightweight loop](loop.md)
- [`--output-schema` on the command line](../cli/automation.md#--output-schema-just-one-json-value)
