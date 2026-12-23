import { TauError } from "./errors.ts";
import type { ExtensionToolContext } from "./extensions.ts";
import type { ImageContent, JsonValue, TextContent, Usage } from "./messages.ts";
import type { TauAbortSignal } from "./platform.ts";
import type { JsonSchema, ToolDefinition } from "./transport.ts";

/**
 * What a tool returns — pi's AgentToolResult (P23b; was `{ output, isError }`).
 * `content` goes to the model as the tool result; `details` is kept on the
 * ToolResultMessage for logs and renderers, never sent.
 */
export interface ToolResult {
	content: (TextContent | ImageContent)[];
	/** Structured data for logs/UI. Deviation: pi types it as a required `details: T`; optional here. */
	details?: JsonValue;
	/** Report a failure without throwing; the model sees `content` as an error result. */
	isError?: boolean;
	/**
	 * Hint that the agent should stop after the current tool batch. The run ends
	 * early only when every finalized result of the batch sets it (pi).
	 */
	terminate?: boolean;
	/** Usage of model calls the tool made itself (e.g. an agent the tool ran); counted in session totals, not context (pi 0.81.0). */
	usage?: Usage;
	/**
	 * Machine-readable result for tools that declare an `outputSchema` (pi 0.99.0). It
	 * may come with an error result too. Never sent to the model: codemode scripts
	 * receive it instead of the text content.
	 */
	structuredContent?: JsonValue;
}

/**
 * How the model reaches a tool (pi ToolExposure). "Callable" means callable from
 * other tools through `ctx.executeTool()`, as the codemode tool does.
 *
 * - `direct`: declared to the model while active, and callable while active.
 * - `model-only`: declared to the model while active, never callable. For
 *   orchestrating or interactive tools.
 * - `codemode`: callable whenever registered. Not declared to the model unless
 *   explicitly activated. Codemode tools list it in their description.
 * - `deferred`: like `codemode`, but codemode tools do not list it; tool search can find it.
 * - `hidden`: registered but unreachable. Activating it has no effect.
 *
 * `direct` and `model-only` tools are activated when they are registered; the
 * others are not. The active tool set is the set declared to the model.
 */
export type ToolExposure = "direct" | "model-only" | "codemode" | "deferred" | "hidden";

/** A group of related tools, such as the tools of one MCP server (pi 1.2.0). Codemode tools list them together. */
export interface ToolNamespace {
	/** For example `mcp__docs`. */
	name: string;
	/** Other names tools look the namespace up by (codemode's describeNamespace()), for example `docs`. */
	aliases?: readonly string[];
	/** Short summary shown once with the group in model-facing tool listings. */
	description?: string;
	/** Longer usage guidance, such as MCP server instructions; returned on request, not listed. */
	instructions?: string;
}

/**
 * The tools of an agent as {@link Tool.prepareLoadout} sees them (pi ToolLoadout).
 * Deviation: entries are ToolInfo (no `execute`) instead of pi's AgentTool, so the
 * only way for a tool to run another is `ctx.executeTool()` and its gates (D20).
 */
export interface ToolLoadout {
	/** Tools declared to the model (the active tools), in order, with their original descriptions. */
	readonly declared: readonly ToolInfo[];
	/** Tools callable through `ctx.executeTool()`. */
	readonly callable: readonly ToolInfo[];
	/** Every registered tool. */
	readonly registered: readonly ToolInfo[];
	getExposure(name: string): ToolExposure;
	getNamespace(name: string): ToolNamespace | undefined;
	/** A tool's `promptGuidelines`. */
	getPromptGuidelines(name: string): readonly string[];
}

/** Changes {@link Tool.prepareLoadout} makes to what the model sees (pi ToolLoadoutChanges). */
export interface ToolLoadoutChanges {
	/** Model-facing descriptions of declared tools, by tool name. */
	descriptions?: Readonly<Record<string, string>>;
	/**
	 * Declared tools whose declarations requests leave out. They stay active and
	 * callable, and the transcript still declares them, so the active set survives
	 * `/tree` and resume.
	 */
	hiddenDeclarations?: readonly string[];
}

/** A tool without `execute`, as extensions see it: getAllTools(), ToolLoadout, ctx.tools (pi ToolInfo). */
export interface ToolInfo {
	name: string;
	description: string;
	parameters: JsonSchema;
	/** Deviation: pi's ToolInfo has no outputSchema; tau hands out ToolInfo where pi hands out AgentTool. */
	outputSchema?: JsonSchema;
	exposure: ToolExposure;
	namespace?: ToolNamespace;
	promptSnippet?: string;
	promptGuidelines?: readonly string[];
	reachesTools?: (input: Record<string, unknown>) => "all" | readonly string[];
	effects?: Readonly<ToolEffects>;
	source: "builtin" | "extension";
}

export type ToolUpdateStream = "stdout" | "stderr";

/** How a batch of calls runs (AgentOptions.toolExecution; pi's ToolExecutionMode). */
export type ToolExecutionMode = "sequential" | "parallel";

/**
 * What a call of a tool does to the world (P128): said once, by the tool. Permissions
 * (@yophon/tau-permissions), checkpoints and diagnostics read it; the kernel reads only `exclusive`.
 * Nothing declared means anything may happen.
 */
export interface ToolEffects {
	/**
	 * The most a call can change. "nothing": it only looks. "agent": the agent's own state, such as its
	 * tasks, memory, reminders and subagents. "files": the files `paths` names. "anything" (default): all else.
	 */
	changes?: "nothing" | "agent" | "files" | "anything";
	/** With changes "files": the files this call changes, as given (relative to the working directory or absolute). */
	paths?: (args: Readonly<Record<string, unknown>>) => string[];
	/** The shell command this call runs, for policies that look at commands. */
	command?: (args: Readonly<Record<string, unknown>>) => string | undefined;
	/** How risky a call is, where `changes` does not say it: "medium" for a fetch that can carry data out. */
	risk?: "low" | "medium" | "high";
	/**
	 * The call runs alone: a batch with one such call runs one call at a time (pi's executionMode
	 * "sequential"). Tools are concurrent otherwise; write and edit queue per file instead.
	 */
	exclusive?: boolean;
}

/**
 * A tool the agent can run. Packages may add fields by declaration merging; the kernel passes the
 * object on as it is.
 */
export interface Tool extends ToolDefinition {
	/** What a call does to the world, and whether it runs alone. See {@link ToolEffects}. */
	effects?: ToolEffects;
	/**
	 * JSON Schema of `structuredContent` in successful results (pi 0.99.0). Tools that
	 * declare it should always set `structuredContent`.
	 */
	outputSchema?: JsonSchema;
	/** How the model reaches the tool. Default: `"direct"`. See {@link ToolExposure}. */
	exposure?: ToolExposure;
	/** Group the tool belongs to, for example its MCP server. */
	namespace?: ToolNamespace;
	/**
	 * For tools that reach other tools (codemode calls them, tool_search loads them):
	 * which tools a call with `input` may reach — `"all"`, or words of the input
	 * that may name a tool or namespace. Extensions that register tools late (MCP
	 * servers still connecting) use it from their tool_call handler.
	 */
	reachesTools?: (input: Record<string, unknown>) => "all" | readonly string[];
	/**
	 * Whether registering the tool activates it. Default: true for `direct` and
	 * `model-only` tools; other exposures are never activated on registration.
	 */
	defaultActive?: boolean;
	/**
	 * Adjust how the loadout is presented to the model while this tool is active
	 * (pi 0.99.0). Called whenever the request's tools are assembled; tools that
	 * orchestrate others list the callable tools in their own description.
	 */
	prepareLoadout?: (loadout: ToolLoadout) => ToolLoadoutChanges | undefined;
	/** One-line snippet for a host's tool list in the system prompt (pi). */
	promptSnippet?: string;
	/** Guideline bullets a host adds to the system prompt while the tool is declared (pi). */
	promptGuidelines?: string[];
	execute(
		args: Record<string, unknown>,
		signal?: TauAbortSignal,
		onUpdate?: (partialOutput: string, stream?: ToolUpdateStream) => void,
		ctx?: ExtensionToolContext,
	): Promise<ToolResult>;
}

/** A tool's exposure; absent = `"direct"` (pi). */
export function toolExposure(tool: Pick<Tool, "exposure">): ToolExposure {
	return tool.exposure ?? "direct";
}

/** Whether the model is offered the tool directly (pi _isDeclarable); only such tools are active by default. */
export function isDeclarable(tool: Pick<Tool, "exposure">): boolean {
	const exposure = toolExposure(tool);
	return exposure === "direct" || exposure === "model-only";
}

/** Whether registering the tool activates it (pi _isActivatedOnRegistration). */
export function isActivatedOnRegistration(tool: Pick<Tool, "exposure" | "defaultActive">): boolean {
	return isDeclarable(tool) && tool.defaultActive !== false;
}

/**
 * Apply the `+name` and `-name` entries of `entries` to `base` in order (pi applyToolModifiers):
 * `+name` adds a tool and `-name` removes one. Other entries are ignored.
 */
export function applyToolModifiers(base: readonly string[], entries: readonly string[]): string[] {
	const tools = [...base];
	for (const entry of entries) {
		if (!entry.startsWith("+") && !entry.startsWith("-")) continue;
		const name = entry.slice(1);
		const index = tools.indexOf(name);
		if (entry.startsWith("+") && index === -1 && name) tools.push(name);
		else if (entry.startsWith("-") && index !== -1) tools.splice(index, 1);
	}
	return tools;
}

/** Tool information without `execute` (a copy: extensions cannot mutate the registered tool through it). */
export function toToolInfo(tool: Tool, source: ToolInfo["source"]): ToolInfo {
	return {
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
		...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
		exposure: toolExposure(tool),
		...(tool.namespace ? { namespace: tool.namespace } : {}),
		...(tool.promptSnippet ? { promptSnippet: tool.promptSnippet } : {}),
		...(tool.promptGuidelines ? { promptGuidelines: [...tool.promptGuidelines] } : {}),
		...(tool.reachesTools ? { reachesTools: tool.reachesTools } : {}),
		...(tool.effects ? { effects: { ...tool.effects } } : {}),
		source,
	};
}

/** A plain text result. */
export function textResult(text: string, details?: JsonValue): ToolResult {
	return details === undefined ? { content: [{ type: "text", text }] } : { content: [{ type: "text", text }], details };
}

export function errorResult(message: string): ToolResult {
	return { content: [{ type: "text", text: message }], isError: true };
}

/** A result's content as text (images as a marker): for renderers and hosts that print results. */
export function toolResultText(result: Pick<ToolResult, "content">): string {
	return result.content.map((block) => (block.type === "text" ? block.text : "[image]")).join("\n");
}

export function requireString(args: Record<string, unknown>, key: string): string {
	const value = args[key];
	if (typeof value !== "string" || value === "") {
		throw new Error(`Missing or invalid required string argument "${key}"`);
	}
	return value;
}

export function optionalNumber(args: Record<string, unknown>, key: string): number | undefined {
	const value = args[key];
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new Error(`Invalid numeric argument "${key}"`);
	}
	return value;
}

type SchemaType = "string" | "number" | "integer" | "boolean" | "object" | "array" | "null";

function schemaTypeOf(value: unknown): SchemaType {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
	if (typeof value === "string") return "string";
	if (typeof value === "boolean") return "boolean";
	return "object";
}

function typeAccepts(declared: string, actual: SchemaType): boolean {
	if (declared === actual) return true;
	return declared === "number" && actual === "integer";
}

function validateValue(schema: JsonSchema, value: unknown, path: string, problems: string[]): void {
	const label = path === "" ? "arguments" : path;

	const declaredType = schema.type;
	if (typeof declaredType === "string" || Array.isArray(declaredType)) {
		const accepted = (Array.isArray(declaredType) ? declaredType : [declaredType]).filter(
			(entry): entry is string => typeof entry === "string",
		);
		const actual = schemaTypeOf(value);
		if (accepted.length > 0 && !accepted.some((entry) => typeAccepts(entry, actual))) {
			problems.push(`${label}: expected ${accepted.join(" | ")}, got ${actual}`);
			return; // Structural checks below assume the declared type.
		}
	}

	const allowed = schema.enum;
	if (Array.isArray(allowed) && allowed.length > 0 && !allowed.some((entry) => entry === value)) {
		problems.push(`${label}: must be one of ${allowed.map((entry) => JSON.stringify(entry)).join(", ")}`);
		return;
	}

	if (Array.isArray(value)) {
		const items = schema.items;
		if (items !== undefined && items !== null && typeof items === "object" && !Array.isArray(items)) {
			value.forEach((element, index) => {
				validateValue(items as JsonSchema, element, `${label}[${index}]`, problems);
			});
		}
		return;
	}

	if (value !== null && typeof value === "object") {
		const record = value as Record<string, unknown>;
		const required = schema.required;
		if (Array.isArray(required)) {
			for (const key of required) {
				if (typeof key === "string" && record[key] === undefined) {
					problems.push(`${label}: missing required property "${key}"`);
				}
			}
		}
		const properties = schema.properties;
		if (properties !== undefined && properties !== null && typeof properties === "object") {
			for (const [key, propertySchema] of Object.entries(properties as Record<string, unknown>)) {
				if (record[key] === undefined) continue;
				if (propertySchema === null || typeof propertySchema !== "object" || Array.isArray(propertySchema)) continue;
				validateValue(propertySchema as JsonSchema, record[key], path === "" ? key : `${label}.${key}`, problems);
			}
		}
	}
}

/** True when the tool carries an object JSON Schema the wire and validator can use. */
export function hasToolSchema(tool: Pick<Tool, "parameters">): boolean {
	const schema: unknown = tool.parameters;
	return typeof schema === "object" && schema !== null && !Array.isArray(schema);
}

/**
 * Reject a tool without an object `parameters` schema (pi 0.86.0 rejects
 * schemaless extension tools at registration). Without one, a model call to the
 * tool threw a TypeError out of prompt() and left an unpaired tool_call in the
 * session, so every later request was refused by the endpoint (HF-8).
 */
export function assertToolSchema(tool: Pick<Tool, "name" | "parameters">): void {
	if (!hasToolSchema(tool)) {
		throw new TauError("invalid_tool", `Tool "${tool.name}" must declare a JSON Schema object in \`parameters\``);
	}
}

/**
 * Validate tool-call arguments against a JSON Schema subset: type (incl.
 * arrays of types), properties, required, enum, items, and the basic scalar
 * types. Unknown keywords are ignored and extra properties are permitted —
 * the goal is catching malformed model output so it can self-correct, not
 * full JSON Schema conformance. Returns problem descriptions; empty = valid.
 */
export function validateToolArgs(schema: JsonSchema, args: Record<string, unknown>): string[] {
	const problems: string[] = [];
	validateValue(schema, args, "", problems);
	return problems;
}
