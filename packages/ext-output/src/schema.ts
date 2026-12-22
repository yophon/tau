// The JSON Schema check behind structured output. The kernel's validateToolArgs covers the few keywords
// that catch a malformed call and ignores the rest; an answer promised to match a schema needs the rest
// too, and a keyword this check cannot enforce has to be refused rather than ignored.
import { type JsonSchema, type JsonValue, TauError } from "@yophon/tau-kernel";

/** What is wrong with a value, one `path: message` each; empty = it matches. */
export type SchemaCheck = (value: unknown) => string[];

type Schema = JsonSchema | boolean;

/** Say something about the schema or the value without restricting it (`format` as in Claude Code: not checked). */
const ANNOTATIONS: ReadonlySet<string> = new Set([
	"$schema",
	"$id",
	"$comment",
	"$defs",
	"definitions",
	"title",
	"description",
	"default",
	"examples",
	"format",
	"deprecated",
	"readOnly",
	"writeOnly",
	"contentEncoding",
	"contentMediaType",
	"discriminator",
]);

const TYPES: ReadonlySet<unknown> = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const isSchema = (value: unknown): value is Schema => typeof value === "boolean" || isRecord(value);
const isCount = (value: unknown): boolean => Number.isInteger(value) && (value as number) >= 0;
const isNumber = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value);
const isSchemaList = (value: unknown): boolean => Array.isArray(value) && value.length > 0 && value.every(isSchema);
const isSchemaMap = (value: unknown): boolean => isRecord(value) && Object.values(value).every(isSchema);

/** The keywords this check enforces, with the shape each must have. */
const KEYWORDS: Readonly<Record<string, (value: unknown) => boolean>> = {
	$ref: (value) => typeof value === "string",
	type: (value) => TYPES.has(value) || (Array.isArray(value) && value.length > 0 && value.every((v) => TYPES.has(v))),
	enum: (value) => Array.isArray(value) && value.length > 0,
	const: () => true,
	anyOf: isSchemaList,
	oneOf: isSchemaList,
	allOf: isSchemaList,
	properties: isSchemaMap,
	required: (value) => Array.isArray(value) && value.every((name) => typeof name === "string"),
	additionalProperties: isSchema,
	propertyNames: isSchema,
	minProperties: isCount,
	maxProperties: isCount,
	items: isSchema,
	prefixItems: isSchemaList,
	minItems: isCount,
	maxItems: isCount,
	uniqueItems: (value) => typeof value === "boolean",
	minLength: isCount,
	maxLength: isCount,
	pattern: (value) => typeof value === "string",
	minimum: isNumber,
	maximum: isNumber,
	exclusiveMinimum: isNumber,
	exclusiveMaximum: isNumber,
	multipleOf: (value) => isNumber(value) && (value as number) > 0,
};

const invalid = (where: string, message: string): TauError =>
	new TauError("invalid_options", `Invalid output schema at ${where}: ${message}`);

/** Every schema directly inside `schema`, with its pointer. `sameValue`: it applies to the same value, not a part of it. */
function* children(schema: JsonSchema, at: string): Generator<{ schema: Schema; at: string; sameValue: boolean }> {
	for (const key of ["anyOf", "oneOf", "allOf", "prefixItems"]) {
		const list = schema[key];
		if (!Array.isArray(list)) continue;
		for (const [i, child] of list.entries())
			yield { schema: child as Schema, at: `${at}/${key}/${i}`, sameValue: key !== "prefixItems" };
	}
	for (const key of ["properties", "$defs", "definitions"]) {
		const map = schema[key];
		if (!isRecord(map)) continue;
		for (const [name, child] of Object.entries(map))
			yield { schema: child as Schema, at: `${at}/${key}/${name}`, sameValue: false };
	}
	for (const key of ["items", "additionalProperties", "propertyNames"]) {
		if (isSchema(schema[key])) yield { schema: schema[key], at: `${at}/${key}`, sameValue: false };
	}
}

/** The schema a `#…` reference names, or undefined. */
function resolve(root: JsonSchema, ref: string): Schema | undefined {
	if (ref === "#") return root;
	if (!ref.startsWith("#/")) return undefined;
	let at: unknown = root;
	for (const part of ref.slice(2).split("/")) {
		let key: string;
		try {
			key = decodeURIComponent(part).replaceAll("~1", "/").replaceAll("~0", "~");
		} catch {
			return undefined;
		}
		if (typeof at !== "object" || at === null || !Object.hasOwn(at, key)) return undefined;
		at = (at as Record<string, unknown>)[key];
	}
	return isSchema(at) ? at : undefined;
}

/**
 * Check `schema` and return the check of a value against it. Throws TauError("invalid_options") for what
 * it cannot enforce: an unknown keyword, a malformed one, a reference outside the document, or schemas
 * that refer to each other without ever reaching into the value.
 */
export function compileSchema(schema: JsonSchema): SchemaCheck {
	if (!isRecord(schema)) throw invalid("#", "expected a JSON Schema object");
	const refs = new Map<string, Schema>();
	const patterns = new Map<string, RegExp>();
	const seen = new Set<Schema>();
	const inspect = (node: Schema, at: string): void => {
		if (typeof node === "boolean" || seen.has(node)) return;
		seen.add(node);
		for (const [key, value] of Object.entries(node)) {
			if (value === undefined || ANNOTATIONS.has(key) || key.startsWith("x-")) {
				if ((key === "$defs" || key === "definitions") && value !== undefined && !isSchemaMap(value))
					throw invalid(`${at}/${key}`, "expected an object of schemas");
				continue;
			}
			const wellFormed = Object.hasOwn(KEYWORDS, key) ? KEYWORDS[key] : undefined;
			if (!wellFormed) throw invalid(at, `"${key}" is not supported, so it could not be enforced`);
			if (!wellFormed(value)) throw invalid(`${at}/${key}`, "malformed value");
		}
		if (typeof node.$ref === "string" && !refs.has(node.$ref)) {
			const target = resolve(schema, node.$ref);
			if (target === undefined) throw invalid(at, `"${node.$ref}" names nothing in this schema`);
			refs.set(node.$ref, target);
			inspect(target, node.$ref);
		}
		if (typeof node.pattern === "string" && !patterns.has(node.pattern)) {
			try {
				patterns.set(node.pattern, new RegExp(node.pattern, "u"));
			} catch (error) {
				throw invalid(`${at}/pattern`, error instanceof Error ? error.message : String(error));
			}
		}
		for (const child of children(node, at)) inspect(child.schema, child.at);
	};
	inspect(schema, "#");

	// A chain of schemas about the same value that comes back to itself would never end.
	const done = new Set<Schema>();
	const walk = (node: Schema, path: Set<Schema>): void => {
		if (typeof node === "boolean" || done.has(node)) return;
		if (path.has(node)) throw invalid("#", "a reference leads back to itself without reaching into the value");
		path.add(node);
		if (typeof node.$ref === "string") walk(refs.get(node.$ref) as Schema, path);
		for (const child of children(node, "")) if (child.sameValue) walk(child.schema, path);
		path.delete(node);
		done.add(node);
	};
	for (const node of seen) walk(node, new Set());

	return (value) => {
		const problems: string[] = [];
		check(schema, value, "", problems, { refs, patterns });
		return problems;
	};
}

interface Compiled {
	refs: ReadonlyMap<string, Schema>;
	patterns: ReadonlyMap<string, RegExp>;
}

function typeOf(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
	return typeof value;
}

function equal(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (Array.isArray(a) || Array.isArray(b)) {
		return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => equal(item, b[i]));
	}
	if (!isRecord(a) || !isRecord(b)) return false;
	const keys = Object.keys(a);
	return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && equal(a[key], b[key]));
}

const show = (value: unknown): string => {
	const text = JSON.stringify(value as JsonValue) ?? String(value);
	return text.length > 80 ? `${text.slice(0, 77)}…` : text;
};

function check(schema: Schema, value: unknown, path: string, problems: string[], compiled: Compiled): void {
	const at = path === "" ? "value" : path;
	const say = (message: string): void => {
		problems.push(`${at}: ${message}`);
	};
	const run = (child: Schema, part: unknown, where: string): string[] => {
		const found: string[] = [];
		check(child, part, where, found, compiled);
		return found;
	};
	if (schema === true) return;
	if (schema === false) {
		say("not allowed");
		return;
	}

	const { type } = schema;
	if (type !== undefined) {
		const accepted = (Array.isArray(type) ? type : [type]) as string[];
		const actual = typeOf(value);
		if (!accepted.some((name) => name === actual || (name === "number" && actual === "integer"))) {
			say(`expected ${accepted.join(" or ")}, got ${actual}`);
			return; // What follows is about a value of the right type.
		}
	}
	if (Array.isArray(schema.enum) && !schema.enum.some((entry) => equal(entry, value)))
		say(`must be one of ${schema.enum.map(show).join(", ")}, got ${show(value)}`);
	if (Object.hasOwn(schema, "const") && schema.const !== undefined && !equal(schema.const, value))
		say(`must be ${show(schema.const)}, got ${show(value)}`);

	if (typeof schema.$ref === "string") check(compiled.refs.get(schema.$ref) as Schema, value, path, problems, compiled);
	for (const child of (schema.allOf as Schema[] | undefined) ?? []) check(child, value, path, problems, compiled);
	for (const key of ["anyOf", "oneOf"] as const) {
		const options = schema[key] as Schema[] | undefined;
		if (!options) continue;
		const results = options.map((option) => run(option, value, path));
		const matches = results.filter((found) => found.length === 0).length;
		if (matches === 0) {
			// The alternative that came closest is the one worth correcting.
			const closest = results.reduce((best, found) => (found.length < best.length ? found : best));
			say(`matches none of the ${options.length} allowed forms; the closest one says`);
			problems.push(...closest);
		} else if (key === "oneOf" && matches > 1) say(`must match exactly one of the allowed forms, matches ${matches}`);
	}

	const limit = (key: string, ok: (bound: number) => boolean, message: (bound: number) => string): void => {
		const bound = schema[key];
		if (typeof bound === "number" && !ok(bound)) say(message(bound));
	};
	if (typeof value === "number") {
		limit(
			"minimum",
			(n) => value >= n,
			(n) => `must be >= ${n}, got ${value}`,
		);
		limit(
			"maximum",
			(n) => value <= n,
			(n) => `must be <= ${n}, got ${value}`,
		);
		limit(
			"exclusiveMinimum",
			(n) => value > n,
			(n) => `must be > ${n}, got ${value}`,
		);
		limit(
			"exclusiveMaximum",
			(n) => value < n,
			(n) => `must be < ${n}, got ${value}`,
		);
		limit(
			"multipleOf",
			(n) => isMultiple(value, n),
			(n) => `must be a multiple of ${n}, got ${value}`,
		);
	} else if (typeof value === "string") {
		const length = [...value].length;
		limit(
			"minLength",
			(n) => length >= n,
			(n) => `must have at least ${n} characters, has ${length}`,
		);
		limit(
			"maxLength",
			(n) => length <= n,
			(n) => `must have at most ${n} characters, has ${length}`,
		);
		if (typeof schema.pattern === "string" && !compiled.patterns.get(schema.pattern)?.test(value))
			say(`must match the pattern ${schema.pattern}`);
	} else if (Array.isArray(value)) {
		limit(
			"minItems",
			(n) => value.length >= n,
			(n) => `must have at least ${n} items, has ${value.length}`,
		);
		limit(
			"maxItems",
			(n) => value.length <= n,
			(n) => `must have at most ${n} items, has ${value.length}`,
		);
		if (schema.uniqueItems === true && value.some((item, i) => value.slice(0, i).some((other) => equal(item, other))))
			say("items must be unique");
		const prefix = (schema.prefixItems as Schema[] | undefined) ?? [];
		for (const [i, item] of value.entries()) {
			const child = prefix[i] ?? schema.items;
			if (isSchema(child)) check(child, item, `${path}[${i}]`, problems, compiled);
		}
	} else if (isRecord(value)) {
		const keys = Object.keys(value);
		limit(
			"minProperties",
			(n) => keys.length >= n,
			(n) => `must have at least ${n} properties, has ${keys.length}`,
		);
		limit(
			"maxProperties",
			(n) => keys.length <= n,
			(n) => `must have at most ${n} properties, has ${keys.length}`,
		);
		for (const name of (schema.required as string[] | undefined) ?? [])
			if (!Object.hasOwn(value, name)) say(`missing required property "${name}"`);
		const properties = (schema.properties as Record<string, Schema> | undefined) ?? {};
		for (const key of keys) {
			const where = path === "" ? key : `${path}.${key}`;
			if (isSchema(schema.propertyNames)) {
				for (const problem of run(schema.propertyNames, key, "")) say(`property name "${key}": ${problem}`);
			}
			if (Object.hasOwn(properties, key)) check(properties[key] as Schema, value[key], where, problems, compiled);
			else if (schema.additionalProperties === false) say(`unknown property "${key}"`);
			else if (isRecord(schema.additionalProperties))
				check(schema.additionalProperties, value[key], where, problems, compiled);
		}
	}
}

/** 0.3 is a multiple of 0.1 although the floating-point quotient is not whole. */
function isMultiple(value: number, step: number): boolean {
	const quotient = value / step;
	return Math.abs(quotient - Math.round(quotient)) <= Number.EPSILON * Math.max(1, Math.abs(quotient)) * 2;
}
