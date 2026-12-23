// Structured output (P123): ask for a value that matches a JSON Schema and get the value, not a text to
// parse. The model hands it in through a tool that ends the run, the way Claude Code (StructuredOutput),
// opencode (packages/core/src/tool/plugin/codemode-agents.ts, structured_output) and pi's example
// (structured-output.ts) do it, because every endpoint that calls tools can do that. From opencode: one
// reminder prompt for a model that ends in text, at most 8 problems in one correction, `$defs` moved up
// when the schema is wrapped. The call is never forced with tool_choice: thinking models refuse that.
// Unlike opencode, corrections and reminders share one budget, and a run past it fails.
import {
	AbortHandle,
	type Agent,
	type AgentEvent,
	type AssistantMessage,
	type Extension,
	type ExtensionAPI,
	errorResult,
	type JsonSchema,
	messageText,
	type TauAbortSignal,
	TauError,
	type Tool,
	type ToolResult,
	textResult,
	toolCallsOf,
	type UserContent,
} from "@yophon/tau-kernel";
import { compileSchema } from "./schema.ts";

export { compileSchema, type SchemaCheck } from "./schema.ts";

/** The tool the model hands its answer in with. */
export const OUTPUT_TOOL = "final_output";
/** customType of the message sent to a model that ended its turn without calling the tool. */
export const OUTPUT_REMINDER = "output_reminder";

const DEFAULT_RETRIES = 2;
const MAX_PROBLEMS = 8;

export interface OutputSpec<T> {
	/**
	 * What the value must match. Any root type: one that is not an object goes to the model wrapped as
	 * `{ value: … }` and comes back unwrapped. A keyword that cannot be enforced is refused up front with
	 * TauError("invalid_options"); `format` is only a hint to the model.
	 */
	schema: JsonSchema;
	/** Tells the model what the answer is. */
	description?: string;
	/** A rule the schema cannot say. A returned text means the value is refused; the model reads it. */
	check?: (value: T) => string | undefined | Promise<string | undefined>;
	/** How many times the model may try again after an answer that does not do (default 2). */
	retries?: number;
}

export interface OutputRequest<T> extends OutputSpec<T> {
	signal?: TauAbortSignal;
	/** The run's events, as agent.prompt() yields them. */
	onEvent?: (event: AgentEvent) => void;
}

/** The model used up its tries. */
export class StructuredOutputError extends TauError {
	/** What was wrong with the last answer. */
	readonly problems: readonly string[];
	/** The last answer: the JSON it handed in, or its text. */
	readonly received: string;

	constructor(problems: readonly string[], received: string) {
		super("invalid_response", `The model gave no valid structured output: ${listed(problems).join("; ")}`);
		this.name = "StructuredOutputError";
		this.problems = problems;
		this.received = received;
	}
}

export interface StructuredOutput {
	/** Load it into the registry of the agents request() is used with. */
	extension: Extension;
	/**
	 * Prompt `agent` and return a value that matches `options.schema`. The model may use its other tools
	 * first. Rejects with StructuredOutputError when its tries are used up, with the request's error when
	 * the model could not be reached, and with TauError "aborted", "max_turns", "busy" or
	 * "invalid_options" (a bad schema, or the extension is not in this agent's registry).
	 */
	request<T = unknown>(agent: Agent, input: UserContent, options: OutputRequest<T>): Promise<T>;
}

const listed = (problems: readonly string[]): string[] =>
	problems.length <= MAX_PROBLEMS
		? [...problems]
		: [...problems.slice(0, MAX_PROBLEMS), `…and ${problems.length - MAX_PROBLEMS} more`];

const refusal = (problems: readonly string[]): ToolResult =>
	errorResult(
		`The answer was not accepted:\n${listed(problems)
			.map((problem) => `- ${problem}`)
			.join("\n")}\n\nCall ${OUTPUT_TOOL} again with a corrected, complete answer.`,
	);

/** A schema as the tool's parameters: a root that is not an object goes into `{ value }`. */
function toParameters(schema: JsonSchema): { parameters: JsonSchema; wrapped: boolean } {
	if (schema.type === "object") return { parameters: schema, wrapped: false };
	const { $schema, $defs, definitions, ...value } = schema;
	// References resolve against the root, which is now the wrapper: the definitions move up with it.
	const stray = strayRef(schema);
	if (stray !== undefined) {
		throw new TauError(
			"invalid_options",
			`Invalid output schema: the root is not an object, so "${stray}" cannot be sent to the model; move what it names into $defs`,
		);
	}
	return {
		wrapped: true,
		parameters: {
			...($schema === undefined ? {} : { $schema }),
			type: "object",
			properties: { value },
			required: ["value"],
			additionalProperties: false,
			...($defs === undefined ? {} : { $defs }),
			...(definitions === undefined ? {} : { definitions }),
		},
	};
}

/** The first reference that does not lead into the definitions, or undefined. */
function strayRef(node: unknown): string | undefined {
	if (Array.isArray(node)) {
		for (const item of node) {
			const found = strayRef(item);
			if (found !== undefined) return found;
		}
		return undefined;
	}
	if (typeof node !== "object" || node === null) return undefined;
	for (const [key, value] of Object.entries(node)) {
		if (key === "$ref" && typeof value === "string" && !/^#\/(\$defs|definitions)\//.test(value)) return value;
		// Data, not schemas: a "$ref" in there names nothing.
		if (key === "enum" || key === "const" || key === "default" || key === "examples") continue;
		const found = strayRef(value);
		if (found !== undefined) return found;
	}
	return undefined;
}

/** One answer being asked for: its tool, and the last accepted value. */
class Submission<T> {
	readonly retries: number;
	accepted: { value: T } | undefined;
	/** How often the reply being run calls the tool; undefined where nobody can tell (a lightweight loop). */
	callsInReply: number | undefined;
	/** Why execute() refused the last answer; undefined when the call never got that far. */
	refused: readonly string[] | undefined;
	private readonly spec: OutputSpec<T>;
	private readonly parameters: JsonSchema;
	private readonly wrapped: boolean;
	private readonly matches: (value: unknown) => string[];

	constructor(spec: OutputSpec<T>) {
		const retries = spec.retries ?? DEFAULT_RETRIES;
		if (!Number.isInteger(retries) || retries < 0)
			throw new TauError("invalid_options", "retries must be a whole number >= 0");
		this.retries = retries;
		this.spec = spec;
		this.matches = compileSchema(spec.schema);
		({ parameters: this.parameters, wrapped: this.wrapped } = toParameters(spec.schema));
	}

	tool(exposure: Tool["exposure"]): Tool {
		return {
			name: OUTPUT_TOOL,
			description: `${this.spec.description ? `${this.spec.description}\n\n` : ""}Hand in your final answer with this tool once your work is done. Call it once, with the complete answer; an answer given as text is not read.`,
			parameters: this.parameters,
			effects: { changes: "agent" },
			...(exposure ? { exposure } : {}),
			execute: (args) => this.submit(args),
		};
	}

	/** A reply arrived that calls the tool `calls` times. An answer in it replaces the one before, whatever becomes of it. */
	replied(calls: number): void {
		this.callsInReply = calls;
		this.refused = undefined;
		if (calls > 0) this.accepted = undefined;
	}

	/** What the schema says about a call's arguments. */
	problemsOf(args: Record<string, unknown>): string[] {
		if (!this.wrapped) return this.matches(args);
		return Object.hasOwn(args, "value") ? this.matches(args.value) : ['missing required property "value"'];
	}

	private async submit(args: Record<string, unknown>): Promise<ToolResult> {
		// In a lightweight loop nobody calls replied(): a new answer replaces the one before here.
		this.accepted = undefined;
		this.refused = undefined;
		let problems: string[];
		if ((this.callsInReply ?? 1) > 1) {
			// Some models hand in a list one item per call; keeping one call would lose the others.
			problems = [
				`${OUTPUT_TOOL} was called ${this.callsInReply} times in one reply; put the whole answer in one call`,
			];
		} else {
			problems = this.problemsOf(args);
			if (problems.length === 0) {
				const value = (this.wrapped ? args.value : args) as T;
				const problem = await this.spec.check?.(value);
				if (problem === undefined) {
					this.accepted = { value };
					return { ...textResult("Answer accepted."), terminate: true };
				}
				problems = [problem];
			}
		}
		this.refused = problems;
		return refusal(problems);
	}
}

/**
 * The answer tool by itself, for runLoop() of @yophon/tau-kernel/loop: put `tool` into fixedTools() and
 * read `result()` after the run. It corrects a wrong answer; `retries` and the reminder for a model that
 * answers in text belong to request(), which sees the whole run — here `result()` is undefined then, and
 * maxTurns bounds the run. One per run.
 */
export function outputTool<T = unknown>(
	spec: Omit<OutputSpec<T>, "retries">,
): { tool: Tool; result(): { value: T } | undefined } {
	const submission = new Submission<T>(spec);
	return { tool: submission.tool(undefined), result: () => submission.accepted };
}

/** Per request: what the run's events said so far. */
interface Active {
	submission: Submission<unknown>;
	failures: number;
	/** The last answer that did not do. */
	last?: { problems: readonly string[]; received: string };
	/** The last turn failed: the request's error. */
	error?: TauError;
	stop: AbortHandle;
}

/** Structured output for agents: load `extension` once, then call request() with a schema of its own each time. */
export function createStructuredOutput(): StructuredOutput {
	let api: ExtensionAPI | undefined;
	let active: Active | undefined;

	const extension: Extension = (loaded) => {
		api = loaded;
		loaded.on("message_end", (event) => {
			if (active && event.message.role === "assistant") active.submission.replied(answersIn(event.message).length);
			return undefined;
		});
		loaded.on("turn_end", (event) => {
			if (!active) return undefined;
			active.error = undefined;
			if (event.outcome === "error") {
				active.error =
					event.failure ?? new TauError("invalid_response", event.message.errorMessage ?? "The model request failed");
				return undefined;
			}
			if (event.outcome !== "completed") return undefined;
			const problem = missing(active.submission, event.message, event.toolResults.length > 0);
			if (!problem) return undefined;
			active.last = problem;
			active.failures++;
			const exhausted = active.failures > active.submission.retries;
			if (event.toolResults.length > 0) {
				// The refusal is a tool result the model answers next, unless it has no try left.
				if (exhausted) active.stop.abort(new TauError("aborted", "No valid structured output"));
				return undefined;
			}
			if (exhausted) return undefined;
			return {
				continue: true,
				entries: [
					...event.entries,
					{
						type: "custom_message",
						customType: OUTPUT_REMINDER,
						content: `${problem.problems[0]}. Call ${OUTPUT_TOOL} now with your complete answer.`,
						display: false,
					},
				],
			};
		});
	};

	return {
		extension,
		async request<T>(agent: Agent, input: UserContent, options: OutputRequest<T>): Promise<T> {
			const submission = new Submission<T>(options);
			if (active || !agent.isIdle) throw new TauError("busy", "The agent is already running");
			if (options.signal?.aborted) throw new TauError("aborted", "Request aborted");
			if (!api) throw notLoaded();
			const host = api;
			host.replaceTools([submission.tool("model-only")]);
			const run: Active = { submission: submission as Submission<unknown>, failures: 0, stop: new AbortHandle() };
			active = run;
			let settledAborted = false;
			try {
				const names = agent.getActiveTools();
				if (!names.includes(OUTPUT_TOOL)) agent.setActiveTools([...names, OUTPUT_TOOL]);
				if (!agent.getActiveTools().includes(OUTPUT_TOOL)) throw notLoaded();
				run.stop.follow(options.signal);
				for await (const event of agent.prompt(input, run.stop.signal)) {
					if (event.type === "agent_settled") settledAborted = event.aborted;
					options.onEvent?.(event);
				}
			} finally {
				active = undefined;
				run.stop.unfollow();
				withdraw(host);
			}
			if (!submission.accepted && run.failures > submission.retries && run.last)
				throw new StructuredOutputError(run.last.problems, run.last.received);
			if (settledAborted) throw new TauError("aborted", "Request aborted");
			if (run.error) throw run.error;
			if (submission.accepted) return submission.accepted.value;
			throw run.last
				? new StructuredOutputError(run.last.problems, run.last.received)
				: new StructuredOutputError(["The run ended before the model answered"], "");
		},
	};
}

/** Take the tool out again; an extension unloaded meanwhile took it along already. */
function withdraw(host: ExtensionAPI): void {
	try {
		host.replaceTools([]);
	} catch (error) {
		if (!(error instanceof TauError && error.code === "stale_extension")) throw error;
	}
}

const notLoaded = (): TauError =>
	new TauError(
		"invalid_options",
		"createStructuredOutput().extension is not loaded in this agent's registry: ExtensionRegistry.load([output.extension])",
	);

const answersIn = (message: AssistantMessage) => toolCallsOf(message).filter((call) => call.name === OUTPUT_TOOL);

/** What the finished turn lacks: undefined when it handed in a valid answer or is still working. */
function missing(
	submission: Submission<unknown>,
	message: AssistantMessage,
	ranTools: boolean,
): { problems: readonly string[]; received: string } | undefined {
	if (submission.accepted) return undefined;
	const answers = answersIn(message);
	const cutOff = message.stopReason === "length";
	if (answers.length === 0) {
		if (ranTools) return undefined;
		return {
			problems: [
				cutOff
					? `The reply hit the output token limit before ${OUTPUT_TOOL} was called`
					: `The turn ended without a call to ${OUTPUT_TOOL}`,
			],
			received: messageText(message),
		};
	}
	const last = answers.at(-1);
	const args = last?.arguments ?? {};
	const received = JSON.stringify(answers.length === 1 ? args : answers.map((call) => call.arguments));
	if (cutOff) {
		return {
			problems: ["The answer hit the output token limit: raise the limit, or ask for less in one answer"],
			received,
		};
	}
	// A call the kernel refused never reached execute(): the schema says what was wrong with it.
	const problems = submission.refused ?? submission.problemsOf(args);
	return { problems: problems.length > 0 ? problems : ["The call was refused before it ran"], received };
}
