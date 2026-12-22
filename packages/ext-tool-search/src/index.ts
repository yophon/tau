// Tool discovery (pi coding-agent extensions/tool-search, 1.2.0; the ranking's
// fields and coverage after pi 1.5.0, #11331, P65): a BM25 ranker over tool
// metadata, shared with codemode's searchTools(), and the optional
// `tool_search` tool. tool_search searches tools that are not declared to the
// model (`codemode` and `deferred` exposure) and activates the matches, so the
// next request declares them. Activation goes through the active tool set, so it
// is recorded in the transcript like any tool change and survives /tree, resume
// and fork on that branch.
//
// Pure ES (no host APIs): runs wherever the kernel runs.
import {
	type Extension,
	type ExtensionAPI,
	type JsonSchema,
	type Tool,
	type ToolExposure,
	type ToolInfo,
	type ToolNamespace,
	textResult,
} from "@yophon/tau-kernel";

// P75 (D75): the kernel's Tool has no risk any more; @yophon/tau-permissions' policy reads this
// field, declared here the same way it declares it, so this package needs no dependency on it.
declare module "@yophon/tau-kernel" {
	interface Tool {
		/** Self-declared risk for @yophon/tau-permissions' default policy. */
		risk?: "low" | "medium" | "high";
	}
}

export const TOOL_SEARCH_TOOL_NAME = "tool_search";
export const DEFAULT_TOOL_SEARCH_LIMIT = 8;

/** A tool as the ranker sees it, in the fields built by {@link createToolSearchDocument}. */
export interface ToolSearchDocument {
	/** The tool's name. The ranker reads the name's terms from here; `text` does not repeat it. */
	name: string;
	/** The description, and the schema's descriptions and property names. */
	text: string;
	/** Name, description and instructions of the tool's namespace, the same for every tool of a server. */
	namespaceText?: string;
}

export interface ToolSearchMatch {
	name: string;
	score: number;
}

/** Ranks tools for a query. BM25 today; a hybrid ranker with embeddings can replace it. */
export interface ToolRanker {
	rank(query: string, documents: readonly ToolSearchDocument[], limit: number): ToolSearchMatch[];
}

const STOP_WORDS: ReadonlySet<string> = new Set([
	"a",
	"an",
	"and",
	"are",
	"as",
	"at",
	"be",
	"by",
	"for",
	"from",
	"in",
	"is",
	"it",
	"of",
	"on",
	"or",
	"that",
	"the",
	"this",
	"to",
	"with",
]);

/** Naive singular form, so `issues` matches `issue` and `searches` matches `search`. */
function stem(term: string): string {
	if (term.length > 4 && term.endsWith("ies")) return `${term.slice(0, -3)}y`;
	if (term.length > 4 && /(ches|shes|sses|xes|zes)$/.test(term)) return term.slice(0, -2);
	if (term.length > 3 && term.endsWith("s") && !term.endsWith("ss")) return term.slice(0, -1);
	return term;
}

/**
 * Scripts written without spaces between words. Intl.Segmenter would split them into words, but
 * bare engines such as QuickJS have no Intl, so their runs become overlapping two-character terms
 * instead (P64; the usual approach for CJK full-text search, e.g. Lucene's CJKAnalyzer). Script
 * extensions, so the shared marks ー and 々 stay inside their run.
 */
const UNSPACED_RUN =
	/([\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]+)/u;

function bigrams(run: string): string[] {
	const chars = Array.from(run);
	if (chars.length === 1) return chars;
	const terms: string[] = [];
	for (let i = 0; i + 1 < chars.length; i++) terms.push(chars[i] + chars[i + 1]);
	return terms;
}

/**
 * Lowercase terms, split at camelCase boundaries and at anything but letters, marks and digits,
 * without stop words. ASCII words fold plurals; other words are kept as written (after NFC), and
 * runs of unspaced scripts (Chinese, Japanese, Thai, …) become two-character terms.
 */
export function tokenize(text: string): string[] {
	const normalized = typeof text.normalize === "function" ? text.normalize("NFC") : text;
	const terms: string[] = [];
	const chunks = normalized
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
		.toLowerCase()
		.split(/[^\p{L}\p{M}\p{N}]+/u);
	for (const chunk of chunks) {
		// Splitting with a capturing group alternates other text (even indexes) with unspaced runs (odd).
		const parts = chunk.split(UNSPACED_RUN);
		for (let i = 0; i < parts.length; i++) {
			const part = parts[i];
			if (part.length === 0) continue;
			if (i % 2 === 1) terms.push(...bigrams(part));
			else if (!/^[a-z0-9]+$/.test(part)) terms.push(part);
			else if (!STOP_WORDS.has(part)) terms.push(stem(part));
		}
	}
	return terms;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Schema descriptions and property names, recursively. */
function schemaText(schema: unknown, parts: string[]): void {
	if (!isObject(schema)) return;
	if (typeof schema.description === "string") parts.push(schema.description);
	if (isObject(schema.properties)) {
		for (const [name, property] of Object.entries(schema.properties)) {
			parts.push(name);
			schemaText(property, parts);
		}
	}
	schemaText(schema.items, parts);
	for (const key of ["anyOf", "oneOf", "allOf"]) {
		const variants = schema[key];
		if (Array.isArray(variants)) for (const variant of variants) schemaText(variant, parts);
	}
}

/**
 * Search fields of a tool: the name; the description with the schema's descriptions and property
 * names; and the namespace's name, description and instructions.
 */
export function createToolSearchDocument(
	tool: { name: string; description: string; parameters: JsonSchema },
	namespace?: ToolNamespace,
): ToolSearchDocument {
	const parts = [tool.description];
	schemaText(tool.parameters, parts);
	const document: ToolSearchDocument = { name: tool.name, text: parts.filter((part) => part.trim()).join(" ") };
	if (namespace) {
		const namespaceText = [namespace.name, namespace.description ?? "", namespace.instructions ?? ""]
			.filter((part) => part.trim())
			.join(" ");
		if (namespaceText) document.namespaceText = namespaceText;
	}
	return document;
}

/**
 * A query term in the name counts this many times its IDF. The description's part of a term is at
 * most `k1 + 1` (2.2) times its IDF and about 1 for one mention, so a name match beats any number
 * of mentions in the description.
 */
const NAME_WEIGHT = 3;

/**
 * A query term in the namespace counts this many times its IDF. The namespace is the same for every
 * tool of a server, so it helps find the server but not the tool in it.
 */
const NAMESPACE_WEIGHT = 0.5;

/** A name as a script identifier, lowercase: anything but a-z, 0-9, `_` and `$` becomes `_` (`dev-app` → `dev_app`). */
function identifierOf(name: string): string {
	return name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_$]/g, "_");
}

/**
 * Whether the whole query is the tool's name: as written (case aside), or as an identifier that is
 * the name or the part of it after a `__`, so `thread read`, `Thread_Read` and `app__thread_read`
 * all name `mcp__app__thread_read`. The identifier form needs an ASCII letter or digit, so a query
 * in another script, which becomes all `_`, does not name a tool by accident.
 */
function isNameQuery(query: string, queryIdentifier: string, name: string): boolean {
	if (query.trim().toLowerCase() === name.trim().toLowerCase()) return true;
	if (!/[a-z0-9]/.test(queryIdentifier)) return false;
	const identifier = identifierOf(name);
	return identifier === queryIdentifier || identifier.endsWith(`__${queryIdentifier}`);
}

/** A document split into the fields the ranker weighs differently. */
interface IndexedDocument {
	nameTerms: ReadonlySet<string>;
	/** Terms of the name after its last `__`, the part a model says: `thread`, `read` for `mcp__app__thread_read`. */
	localNameTerms: readonly string[];
	textCounts: ReadonlyMap<string, number>;
	textLength: number;
	namespaceTerms: ReadonlySet<string>;
}

function indexDocument(document: ToolSearchDocument): IndexedDocument {
	const textCounts = new Map<string, number>();
	let textLength = 0;
	for (const term of tokenize(document.text)) {
		textCounts.set(term, (textCounts.get(term) ?? 0) + 1);
		textLength++;
	}
	const segments = document.name.split("__");
	return {
		nameTerms: new Set(tokenize(document.name)),
		localNameTerms: [...new Set(tokenize(segments[segments.length - 1]))],
		textCounts,
		textLength,
		namespaceTerms: new Set(tokenize(document.namespaceText ?? "")),
	};
}

/**
 * Okapi BM25 (k1 1.2, b 0.75) over the description, with the name and the namespace as fields of
 * their own (P65):
 * - a query term in the name adds 3 times its IDF, in the namespace 0.5 times; only the
 *   description is length-normalized, so long namespace instructions do not lower a tool's score;
 * - a tool whose whole local name is in the query (`app` in `peekaboo app` for
 *   `mcp__peekaboo__app`) gets the sum of the query terms' IDF on top, as if every term matched
 *   once more;
 * - the order is: a query that is exactly the tool's name first, then tools matching more of the
 *   query's terms (in any field), then the score, then document order.
 * Scripts without spaces match by two-character terms (see {@link tokenize}), so a Chinese query
 * ranks the tools sharing more of its terms first.
 */
export class Bm25Ranker implements ToolRanker {
	private readonly k1: number;
	private readonly b: number;

	constructor(options: { k1?: number; b?: number } = {}) {
		this.k1 = options.k1 ?? 1.2;
		this.b = options.b ?? 0.75;
	}

	rank(query: string, documents: readonly ToolSearchDocument[], limit: number): ToolSearchMatch[] {
		const queryTerms = [...new Set(tokenize(query))];
		if (queryTerms.length === 0 || documents.length === 0 || limit <= 0) return [];
		const indexed = documents.map(indexDocument);
		const averageLength = indexed.reduce((sum, document) => sum + document.textLength, 0) / indexed.length || 1;
		const idf = new Map(
			queryTerms.map((term) => {
				const frequency = indexed.filter(
					(document) =>
						document.nameTerms.has(term) || document.textCounts.has(term) || document.namespaceTerms.has(term),
				).length;
				return [term, Math.log(1 + (indexed.length - frequency + 0.5) / (frequency + 0.5))] as const;
			}),
		);
		const wholeNameBonus = [...idf.values()].reduce((sum, value) => sum + value, 0);
		const querySet = new Set(queryTerms);
		const queryIdentifier = identifierOf(query);
		const ranked: { name: string; score: number; covered: number; exact: boolean; index: number }[] = [];
		indexed.forEach((document, index) => {
			const norm = this.k1 * (1 - this.b + (this.b * document.textLength) / averageLength);
			let score = 0;
			let covered = 0;
			for (const term of queryTerms) {
				const count = document.textCounts.get(term) ?? 0;
				const weight =
					(document.nameTerms.has(term) ? NAME_WEIGHT : 0) +
					(document.namespaceTerms.has(term) ? NAMESPACE_WEIGHT : 0) +
					(count * (this.k1 + 1)) / (count + norm);
				if (weight === 0) continue;
				covered++;
				score += (idf.get(term) ?? 0) * weight;
			}
			if (covered === 0) return;
			const local = document.localNameTerms;
			if (local.length > 0 && local.every((term) => querySet.has(term))) score += wholeNameBonus;
			const name = documents[index].name;
			ranked.push({ name, score, covered, exact: isNameQuery(query, queryIdentifier, name), index });
		});
		// The index breaks ties explicitly: engines differ in whether sort is stable.
		return ranked
			.sort(
				(a, b) => Number(b.exact) - Number(a.exact) || b.covered - a.covered || b.score - a.score || a.index - b.index,
			)
			.slice(0, limit)
			.map(({ name, score }) => ({ name, score }));
	}
}

export interface ToolSearchResultTool {
	name: string;
	description: string;
}

export interface ToolSearchToolOptions {
	/**
	 * The session's tools. tool_search searches the tools that are not declared to
	 * the model and activates the matches. Without it, the tool finds nothing. An
	 * ExtensionAPI fits.
	 */
	tools?: Pick<ExtensionAPI, "getAllTools" | "getActiveTools" | "setActiveTools">;
}

/** Whether tool_search can load a tool with this exposure. */
function isSearchable(exposure: ToolExposure): boolean {
	return exposure === "codemode" || exposure === "deferred";
}

/**
 * Rank the searchable tools that are not active yet and activate the matches, so
 * the next model call declares them. Activation is recorded in the transcript.
 */
function searchAndLoad(
	tools: NonNullable<ToolSearchToolOptions["tools"]>,
	query: string,
	limit: number,
): ToolSearchResultTool[] {
	const active = tools.getActiveTools();
	const candidates = tools
		.getAllTools()
		.filter((tool: ToolInfo) => isSearchable(tool.exposure) && !active.includes(tool.name));
	const documents = candidates.map((tool) => createToolSearchDocument(tool, tool.namespace));
	const matches = new Bm25Ranker().rank(query, documents, limit);
	if (matches.length > 0) tools.setActiveTools([...active, ...matches.map((match) => match.name)]);
	return matches.map((match) => ({
		name: match.name,
		description: candidates.find((tool) => tool.name === match.name)?.description ?? "",
	}));
}

/**
 * The tool_search description. It does not list the searchable tools or their
 * namespaces, so it stays the same while tools are registered, for example when
 * MCP servers connect (prompt cache).
 */
export const TOOL_SEARCH_DESCRIPTION = `# Tool discovery\n\nSearches over deferred tool metadata with BM25 and exposes matching tools for the next model call.\n\nSome of the tools, such as tools of MCP servers, may not have been provided to you upfront, and you should use this tool (\`${TOOL_SEARCH_TOOL_NAME}\`) to search for the required tools. For MCP tool discovery, always use \`${TOOL_SEARCH_TOOL_NAME}\`.`;

export function createToolSearchTool(options: ToolSearchToolOptions = {}): Tool {
	return {
		name: TOOL_SEARCH_TOOL_NAME,
		description: TOOL_SEARCH_DESCRIPTION,
		promptSnippet: "Search for tools that are not loaded yet and load the matches",
		parameters: {
			type: "object",
			properties: {
				query: { type: "string", description: "Search query for deferred tools." },
				limit: {
					type: "number",
					description: `Maximum number of tools to return. Defaults to ${DEFAULT_TOOL_SEARCH_LIMIT}.`,
				},
			},
			required: ["query"],
		},
		// Searching is not something scripts need; it changes what the model sees.
		exposure: "model-only",
		// A query can match any tool that is not declared yet.
		reachesTools: () => "all",
		execute: async (args, _signal, _onUpdate, ctx) => {
			const query = typeof args.query === "string" ? args.query : "";
			if (query.trim() === "") throw new Error("query must not be empty");
			const max = args.limit ?? DEFAULT_TOOL_SEARCH_LIMIT;
			if (typeof max !== "number" || !Number.isInteger(max) || max <= 0) {
				throw new Error("limit must be a positive integer");
			}
			const tools = options.tools ? searchAndLoad(ctx?.writer ?? options.tools, query, max) : [];
			const text =
				tools.length === 0
					? "No matching tools found."
					: `Loaded ${tools.length} tool${tools.length === 1 ? "" : "s"}. They are available from your next call:\n${tools
							.map((tool) => `- ${tool.name}: ${tool.description.trim().split(/\r?\n/)[0]}`)
							.join("\n")}`;
			return textResult(text, { loaded: tools.map((tool) => tool.name) });
		},
	};
}

/**
 * tool_search as an extension. Registering it activates it (P122; pi registers it inactive);
 * the deferred tools it finds stay inactive until a search loads them. A host's own
 * setActiveTools() and a resumed session's recorded tools win, as for any tool. Its risk is
 * low: it only changes which tools are declared; loaded tools keep their own risk and
 * approvals (D20).
 */
export function createToolSearchExtension(): Extension {
	return (api) => {
		api.registerTool({ ...createToolSearchTool({ tools: api }), risk: "low" });
	};
}

export default createToolSearchExtension();
