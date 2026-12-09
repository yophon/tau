// P70: tests written against the old AgentOptions (`config: OpenAICompatConfig`, transport optional)
// build their agents through this, so their assertions stay as they were: the OpenAI-compatible
// client the kernel used to default to now comes from @yophon/tau-providers (by relative path, as
// P66–P68's tests reach the packages that left the kernel).
import { createOpenAICompatTransport, type OpenAICompatConfig } from "../../providers/src/index.ts";
import type { AgentOptions } from "../src/agent.ts";
import { defaultPlatform } from "../src/platform.ts";
import type { ChatTransport, ModelInfo } from "../src/transport.ts";

/** The old shape: an OpenAI-compatible config, and a transport only when the test injects one. */
export type CompatAgentOptions = Omit<AgentOptions, "model" | "transport"> & {
	config: OpenAICompatConfig;
	transport?: ChatTransport;
};

/** The model information an OpenAI-compatible config carried (id, labels, window, output limit). */
export function modelInfoOf(config: OpenAICompatConfig): ModelInfo {
	return {
		id: config.model,
		...(config.provider !== undefined ? { provider: config.provider } : {}),
		...(config.api !== undefined ? { api: config.api } : {}),
		...(config.contextWindow !== undefined ? { contextWindow: config.contextWindow } : {}),
		...(config.maxOutputTokens !== undefined ? { maxOutputTokens: config.maxOutputTokens } : {}),
	};
}

/**
 * New AgentOptions from the old shape. Without a transport: the OpenAI-compatible client over
 * `config`, as the kernel's default was. With an injected one that has no labels of its own: the
 * labels the kernel used to default to ("openai-compat" / "openai-completions").
 */
export function withCompat(options: CompatAgentOptions): AgentOptions {
	const { config, transport, ...rest } = options;
	const model = modelInfoOf(config);
	if (transport) {
		if (model.provider === undefined && transport.provider === undefined) model.provider = "openai-compat";
		if (model.api === undefined && transport.api === undefined) model.api = "openai-completions";
	}
	return {
		...rest,
		model,
		transport: transport ?? createOpenAICompatTransport(config, rest.platform ?? defaultPlatform()),
	};
}
