import { describe, expect, test } from "bun:test";
import { generate, type JsonSchema } from "../../src/index.js";
import { assertValid } from "../helpers/validate.js";

const properties = { a: { type: "string" }, b: { type: "string" }, c: { type: "string" } };
const kind = { type: "object", properties: { kind: { enum: ["x", "y"] } } };

const schemas: Record<string, unknown>[] = [
  // objects
  { type: "object", properties, not: { required: ["a", "b"] } },
  { type: "object", properties, required: ["a"], not: { required: ["a", "b"] } },
  { type: "object", properties, not: { type: "object", required: ["a", "b"] } },
  { type: "object", properties, not: { anyOf: [{ required: ["a"] }, { required: ["b"] }] } },
  { type: "object", properties, required: ["c"], not: { anyOf: [{ required: ["a", "b"] }, { required: ["a", "c"] }] } },
  { ...kind, required: ["kind"], not: { properties: { kind: { const: "x" } } } },
  { ...kind, not: { properties: { kind: { const: "x" } }, required: ["kind"] } },
  { ...kind, additionalProperties: false, not: { properties: { x: { const: "a" } }, required: ["x"] } },
  // strings and numbers
  { type: "string", not: { pattern: "^[a-m]" } },
  { type: "string", not: { minLength: 5 } },
  { type: "integer", minimum: 0, maximum: 20, not: { minimum: 10 } },
  { type: "integer", minimum: 0, maximum: 20, not: { minimum: 5, exclusiveMaximum: 15 } },
  { type: "integer", minimum: 0, maximum: 20, not: { multipleOf: 3 } },
  { type: "integer", minimum: 0, maximum: 20, not: { anyOf: [{ maximum: 5 }, { multipleOf: 2 }] } },
];

describe("not", () => {
  for (const schema of schemas) {
    test(`excludes the values of ${JSON.stringify(schema)}`, async () => {
      for (let seed = 1; seed <= 100; seed++) {
        for (const alwaysFakeOptionals of [false, true]) {
          assertValid(schema as JsonSchema, await generate(schema as JsonSchema, { seed, alwaysFakeOptionals }));
        }
      }
    });
  }

  test("excludes decimal multiples that are not exact when divided", async () => {
    const schema = { enum: [0.3, 0.7, 0.31], not: { multipleOf: 0.1 } } as JsonSchema;
    for (let seed = 1; seed <= 50; seed++) {
      expect(await generate(schema, { seed })).toBe(0.31);
    }
  });

  test("leaves out either property of a pair that excludes each other", async () => {
    const schema = { type: "object", properties, not: { required: ["a", "b"] } } as JsonSchema;
    const keys = new Set<string>();
    for (let seed = 1; seed <= 50; seed++) {
      keys.add(Object.keys(await generate(schema, { seed, alwaysFakeOptionals: true }) as object).sort().join());
    }
    expect([...keys].sort()).toEqual(["a,c", "b,c"]);
  });
});
