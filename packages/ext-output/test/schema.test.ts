// The schema check: every keyword passes and fails as JSON Schema says, and what cannot be enforced is refused.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type JsonSchema, TauError } from "@yophon/tau-kernel";
import { compileSchema } from "../src/index.ts";

const refuses = (schema: JsonSchema, text: RegExp): void =>
	assert.throws(
		() => compileSchema(schema),
		(error: unknown) => error instanceof TauError && error.code === "invalid_options" && text.test(error.message),
	);

const CASES: [name: string, schema: JsonSchema, good: unknown[], bad: unknown[]][] = [
	["type", { type: "integer" }, [1, 2.0], [1.5, "1", null]],
	["type: number takes integers", { type: "number" }, [1, 1.5], ["1", true]],
	["type list", { type: ["string", "null"] }, ["a", null], [1, {}]],
	["enum", { enum: ["a", 1, { k: [1] }] }, ["a", 1, { k: [1] }], ["b", { k: [2] }]],
	["const", { const: { a: 1, b: 2 } }, [{ b: 2, a: 1 }], [{ a: 1 }, null]],
	["const null", { const: null }, [null], [0]],
	["anyOf", { anyOf: [{ type: "string" }, { type: "number" }] }, ["a", 1], [true]],
	["oneOf", { oneOf: [{ minimum: 0 }, { maximum: 10 }] }, [-1, 11], [5]],
	["allOf", { allOf: [{ minimum: 0 }, { maximum: 10 }] }, [5], [-1, 11]],
	["required and properties", { required: ["a"], properties: { a: { type: "string" } } }, [{ a: "x" }], [{}, { a: 1 }]],
	["additionalProperties: false", { properties: { a: true }, additionalProperties: false }, [{ a: 1 }], [{ b: 1 }]],
	["additionalProperties: schema", { additionalProperties: { type: "number" } }, [{ a: 1 }], [{ a: "x" }]],
	["propertyNames", { propertyNames: { pattern: "^[a-z]+$" } }, [{ ab: 1 }], [{ A: 1 }]],
	["minProperties, maxProperties", { minProperties: 1, maxProperties: 1 }, [{ a: 1 }], [{}, { a: 1, b: 1 }]],
	["items", { items: { type: "number" } }, [[1, 2], []], [[1, "2"]]],
	[
		"prefixItems with items",
		{ prefixItems: [{ type: "string" }], items: { type: "number" } },
		[["a", 1]],
		[[1], ["a", "b"]],
	],
	["prefixItems with items: false", { prefixItems: [true], items: false }, [[1]], [[1, 2]]],
	["minItems, maxItems", { minItems: 1, maxItems: 2 }, [[1]], [[], [1, 2, 3]]],
	["uniqueItems", { uniqueItems: true }, [[1, "1", { a: 1 }]], [[{ a: 1 }, { a: 1 }]]],
	["minLength, maxLength count characters", { minLength: 1, maxLength: 2 }, ["😀😀"], ["", "abc"]],
	["pattern", { pattern: "^\\d+$" }, ["12"], ["a1"]],
	["minimum, maximum", { minimum: 0, maximum: 1 }, [0, 1], [-1, 2]],
	["exclusive bounds", { exclusiveMinimum: 0, exclusiveMaximum: 1 }, [0.5], [0, 1]],
	["multipleOf", { multipleOf: 0.1 }, [0.3, 1.1, 7], [0.35]],
	["$ref", { $defs: { n: { type: "number" } }, properties: { a: { $ref: "#/$defs/n" } } }, [{ a: 1 }], [{ a: "x" }]],
	["$ref with escapes", { $defs: { "a/b~c": { type: "number" } }, $ref: "#/$defs/a~1b~0c" }, [1], ["x"]],
	[
		"recursive $ref",
		{ type: "object", properties: { next: { $ref: "#" } }, required: ["v"] },
		[{ v: 1, next: { v: 2 } }],
		[{ v: 1, next: {} }],
	],
	["boolean schemas", { properties: { a: false, b: true } }, [{ b: 1 }], [{ a: 1 }]],
	["annotations are not enforced", { type: "string", format: "email", title: "t", "x-order": 1 }, ["no email"], [1]],
	["a keyword of another type does not apply", { minimum: 5, minLength: 3 }, [[], 5, "abc"], [4, "ab"]],
];

describe("compileSchema", () => {
	for (const [name, schema, good, bad] of CASES) {
		it(name, () => {
			const check = compileSchema(schema);
			for (const value of good) assert.deepEqual(check(value), [], `${JSON.stringify(value)} should pass`);
			for (const value of bad) assert.notDeepEqual(check(value), [], `${JSON.stringify(value)} should fail`);
		});
	}

	it("names the place of each problem, and the closest alternative of an anyOf", () => {
		const check = compileSchema({
			type: "object",
			properties: {
				list: { type: "array", items: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] } },
				shape: {
					anyOf: [
						{
							type: "object",
							properties: { kind: { const: "circle" }, r: { type: "number" } },
							required: ["kind", "r"],
						},
						{ type: "object", properties: { kind: { const: "box" }, w: { type: "number" } }, required: ["kind", "w"] },
					],
				},
			},
		});
		assert.deepEqual(check({ list: [{ n: 1 }, { n: "2" }, {}] }), [
			"list[1].n: expected integer, got string",
			'list[2]: missing required property "n"',
		]);
		assert.deepEqual(check({ shape: { kind: "box" } }), [
			"shape: matches none of the 2 allowed forms; the closest one says",
			'shape: missing required property "w"',
		]);
	});

	it("does not take inherited names for properties", () => {
		assert.equal(compileSchema({ required: ["toString"] })({}).length, 1);
		assert.equal(compileSchema({ properties: { a: true }, additionalProperties: false })({ constructor: 1 }).length, 1);
	});

	it("refuses what it cannot enforce", () => {
		refuses({ not: { type: "string" } }, /"not" is not supported/);
		refuses({ properties: { a: { dependentRequired: {} } } }, /#\/properties\/a: "dependentRequired"/);
		refuses({ $defs: { a: { if: {} } } }, /"if" is not supported/);
		refuses({ type: "strin" }, /#\/type: malformed/);
		refuses({ required: "a" }, /#\/required: malformed/);
		refuses({ exclusiveMinimum: true }, /#\/exclusiveMinimum: malformed/);
		refuses({ pattern: "(" }, /#\/pattern/);
		refuses({ $ref: "#/$defs/none" }, /names nothing/);
		refuses({ $ref: "https://example.com/a.json" }, /names nothing/);
		refuses(
			{ $defs: { a: { $ref: "#/$defs/b" }, b: { anyOf: [{ $ref: "#/$defs/a" }] } }, $ref: "#/$defs/a" },
			/back to itself/,
		);
		refuses([] as unknown as JsonSchema, /expected a JSON Schema object/);
	});
});
