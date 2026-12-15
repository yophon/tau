# @yophon/tau-providers

Model channels for tau: the four model protocols (OpenAI-compatible Chat Completions, Anthropic Messages, OpenAI Responses, Gemini), each as a function the kernel can send a conversation through.

English · [简体中文](README.zh-CN.md)

## When to use it

[`@yophon/tau-kernel`](../kernel/README.md) knows no model protocol: an `Agent` takes a `transport`, and this package is where transports come from. Almost every program that talks to a real model installs it next to the kernel. You can do without it only if you write the `ChatTransport` yourself.

Besides the four protocols it has what sits around a model request: classifying a failure (retryable, context overflow, a reason to switch models), filling in the cost of each reply from your prices, a wrapper for models without native tool calling, and the provider events that let extensions see and change a request. tau has no model database and no built-in keys: you pass the endpoint, the key and the model name.

## Runs on

Pure ECMAScript. Requests go through the `fetch` of the `Platform` you pass in, so it runs wherever the kernel runs: Node, browsers, React Native, WeChat mini programs, bare QuickJS. In a browser, most model services refuse direct requests because of cross-origin rules. The package has no top-level side effects, so a bundler keeps only the protocols you import.

Runtime dependencies: `@yophon/tau-kernel`.

## Install

This package is not on npm yet. Install it from a clone of the repository:

```bash
git clone https://github.com/yophon/tau.git
cd tau && npm ci --ignore-scripts && cd ..
npm install ./tau/packages/providers
```

The clone exports TypeScript sources. Node 22.19 or later runs them directly; for other targets, bundle with a tool that reads TypeScript. Install every other tau package your code imports from the same clone, for example `./tau/packages/kernel`. Once the package is published:

```bash
npm install @yophon/tau-providers
```

## Usage

One question to an OpenAI-compatible endpoint. Set `TAU_BASE_URL`, `TAU_MODEL` and, if the endpoint needs one, `TAU_API_KEY` before running it.

```ts
import { Agent, type AssistantMessage, defaultPlatform } from "@yophon/tau-kernel";
import { createOpenAICompatTransport } from "@yophon/tau-providers";

// Any OpenAI-compatible endpoint. baseUrl ends with the version segment, e.g. https://api.openai.com/v1
const { TAU_BASE_URL: baseUrl = "", TAU_API_KEY: apiKey, TAU_MODEL: model = "" } = process.env;
const platform = defaultPlatform();
const transport = createOpenAICompatTransport({ baseUrl, apiKey, model }, platform);
const agent = new Agent({ platform, model: { id: model }, transport });

let last: AssistantMessage | undefined;
for await (const event of agent.prompt("Say hello in five words.")) {
	if (event.type === "text_delta") process.stdout.write(event.delta);
	if (event.type === "assistant_message") last = event.message;
}
// A failed request does not throw: the last reply then has stopReason "error". Judge it after the stream ends.
if (last?.stopReason === "error") console.error(`failed: ${last.errorMessage}`);
```

It streams the model's answer to the terminal, or prints `failed:` and the reason when the request fails. The other three factories take `(config, platform)` in the same way; only the fields of `config` differ.

## Exports

| Export | What it is |
| --- | --- |
| `createOpenAICompatTransport()` | Chat Completions, for OpenAI and the many services that speak its format. Needs `baseUrl` and `model`; `apiKey` is optional for local endpoints |
| `createAnthropicTransport()` | Anthropic Messages. Needs `apiKey` and `model` |
| `createOpenAIResponsesTransport()` | OpenAI Responses. Needs `apiKey` and `model` |
| `createGoogleTransport()` | Gemini. Needs `apiKey` and `model` |
| `withPricing()`, `computeUsageCost()` | Wraps a transport so each reply's usage carries its cost, from the per-million-token prices you give |
| `withPromptToolShim()` | Wraps a transport for a model without native tool calling: the tools are written into the prompt and the calls are parsed from the text |
| `classifyFailure()`, `fallbackReasonOf()`, `isContextOverflowError()` | What a failed request was: whether it can be retried, whether the context was too long, and why a host might switch models |
| `createProviderEvents()` | The four provider events for one extension registry, so extensions can change request headers and bodies and watch responses |
| `completeText()`, `completeOver()` | One request outside the conversation, such as a summary or a title; nothing is recorded in the session |
| `withStallTimeout()` | Races one wait for data against a clock, so a response that stops sending fails with a timeout instead of hanging. For hosts that write their own transport |
| `transformMessages()`, `buildAnthropicRequestBody()`, `messagesToWire()` and similar | The conversion functions each protocol uses, for a host that writes its own transport or wants to check what would be sent |

## Documentation

- [Quick start](../../docs/en/guide/quickstart.md)
- [Retries, compaction and reading the final result](../../docs/en/embed/reliability.md)
- [What happens when a request fails](../../docs/en/embed/errors.md)
- [Protocol support](../../docs/en/reference/protocols.md)
- [Browsers and cross-origin requests](../../docs/en/platforms/browser.md)
