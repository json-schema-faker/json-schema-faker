import { describe, expect, test } from "bun:test";
import { generate, generateSync } from "../../src/index.js";
import { mergeSchemas } from "../../src/merge.js";
import type { JsonSchemaObject } from "../../src/types.js";
import { assertValid } from "../helpers/validate.js";

const base: JsonSchemaObject = {
  type: "object",
  properties: { a: { const: "A" }, b: { const: "B" }, c: { const: "C" } },
  required: ["a"],
  additionalProperties: false,
};

async function check(schema: JsonSchemaObject, expected?: unknown, alwaysFakeOptionals = false): Promise<void> {
  const original = JSON.stringify(schema);
  for (let seed = 1; seed <= 30; seed++) {
    const options = { seed, optionalsProbability: 0, alwaysFakeOptionals };
    const asyncValue = await generate(schema, options);
    const syncValue = generateSync(schema, options);
    expect(syncValue).toEqual(asyncValue);
    for (const value of [asyncValue, syncValue]) {
      assertValid(schema, value);
      if (expected !== undefined) expect(value).toEqual(expected);
    }
  }
  expect(JSON.stringify(schema)).toBe(original);
}

describe("Issue #897 - schema dependencies survive composition", () => {
  test("keeps a dependent schema inside allOf, like the root equivalent", async () => {
    const rule = { dependentSchemas: { a: { required: ["b"] } } };
    const expected = { a: "A", b: "B" };
    await check({ ...base, ...rule }, expected);
    await check({ ...base, allOf: [rule] }, expected);
  });

  test("keeps two distinct triggers, including backfilled triggers", async () => {
    await check({
      ...base,
      dependentSchemas: { a: { required: ["b"] } },
      allOf: [{ dependentSchemas: { b: { required: ["c"] } } }],
    }, { a: "A", b: "B", c: "C" });
  });

  test("applies all schemas for the same trigger rather than selecting one", async () => {
    await check({
      ...base,
      dependentSchemas: { a: { required: ["b"] } },
      allOf: [{ dependentSchemas: { a: { required: ["c"] } } }],
    }, { a: "A", b: "B", c: "C" });
  });

  test("conjoins constraints on the same dependent property", async () => {
    await check({
      type: "object",
      properties: { a: { const: "A" }, score: { type: "integer" } },
      required: ["a"],
      additionalProperties: false,
      allOf: [
        { dependentSchemas: { a: { properties: { score: { type: "integer", minimum: 5 } }, required: ["score"] } } },
        { dependentSchemas: { a: { properties: { score: { type: "integer", maximum: 6 } }, required: ["score"] } } },
      ],
    });
  });

  test("retains dependency siblings and the matching alternative in a conjunction", async () => {
    await check({
      ...base,
      properties: { ...base.properties, d: { const: "D" } },
      allOf: [
        { dependentSchemas: { a: {
          required: ["b"],
          allOf: [{
            anyOf: [
              { properties: { a: { const: "OTHER" } } },
              { properties: { a: { const: "A" } }, required: ["c"] },
            ],
          }],
        } } },
        { dependentSchemas: { a: { required: ["d"] } } },
      ],
    }, { a: "A", b: "B", c: "C", d: "D" });
  });

  test("supports nested allOf and local references to dependency rules", async () => {
    await check({
      ...base,
      $defs: { rule: { dependentSchemas: { a: { required: ["b"] } } } },
      allOf: [
        { $ref: "#/$defs/rule" },
        { allOf: [{ dependentSchemas: { a: { required: ["c"] } } }] },
      ],
    }, { a: "A", b: "B", c: "C" });
  });

  test("does not apply dependencies when the trigger is absent", async () => {
    await check({
      ...base,
      required: [],
      allOf: [
        { dependentSchemas: { a: { required: ["b"] } } },
        { dependentSchemas: { a: false } },
      ],
    }, {});
  });

  test("treats true as a conjunction identity", async () => {
    await check({
      ...base,
      allOf: [
        { dependentSchemas: { a: true } },
        { dependentSchemas: { a: { required: ["b"] } } },
        { dependentSchemas: { a: true } },
      ],
    }, { a: "A", b: "B" });
  });

  test("omits an optional trigger whose composed dependency is false", async () => {
    const schema = {
      ...base,
      required: ["b"],
      allOf: [
        { dependentSchemas: { a: { required: ["c"] } } },
        { dependentSchemas: { a: false } },
      ],
    };
    await check(schema, { b: "B", c: "C" }, true);
  });

  test("rejects a required trigger whose composed dependency is false", async () => {
    const schema = {
      ...base,
      allOf: [
        { dependentSchemas: { a: true } },
        { dependentSchemas: { a: false } },
      ],
    };
    expect(() => generateSync(schema)).toThrow("Cannot satisfy schema dependency");
    await expect(generate(schema)).rejects.toThrow("Cannot satisfy schema dependency");
  });

  test("omits an optional trigger with a nested false conjunct", async () => {
    const dependency = { dependentSchemas: { a: { allOf: [{ required: ["b"] }, { allOf: [true, false] }] } } };
    const optional = { ...base, required: ["b"] };
    await check({ ...optional, ...dependency }, { b: "B", c: "C" }, true);
    await check({ ...optional, allOf: [dependency] }, { b: "B", c: "C" }, true);
  });

  test("rejects a required trigger with a nested false conjunct", async () => {
    const dependency = { dependentSchemas: { a: { allOf: [{ required: ["b"] }, { allOf: [true, false] }] } } };
    for (const schema of [{ ...base, ...dependency }, { ...base, allOf: [dependency] }]) {
      expect(() => generateSync(schema)).toThrow("Cannot satisfy schema dependency");
      await expect(generate(schema)).rejects.toThrow("Cannot satisfy schema dependency");
    }
  });

  const forbiddenBase: JsonSchemaObject = {
    type: "object",
    properties: { a: { type: "integer" }, b: { type: "integer" }, c: { type: "integer" } },
    required: ["c"],
    additionalProperties: false,
  };

  function forbiddenSchemas(dependency: JsonSchemaObject): JsonSchemaObject[] {
    return [
      { ...forbiddenBase, dependentSchemas: { a: false, c: dependency } },
      { ...forbiddenBase, allOf: [
        { dependentSchemas: { a: false } },
        { dependentSchemas: { c: dependency } },
      ] },
    ];
  }

  test("does not generate a forbidden trigger from optional dependency properties", async () => {
    for (const schema of forbiddenSchemas({ properties: { a: { type: "integer", minimum: 1 } } })) {
      await check(schema);
      await check(schema, undefined, true);
    }
  });

  test("selects an alternative that does not require a forbidden trigger", async () => {
    for (const schema of forbiddenSchemas({ anyOf: [{ required: ["a"] }, { required: ["b"] }] })) {
      await check(schema);
      await check(schema, undefined, true);
    }
  });

  test("avoids a forbidden requirement in a nested alternative", async () => {
    const dependency = { oneOf: [
      { allOf: [{ required: ["a"] }] },
      { required: ["b"] },
    ] };
    for (const schema of forbiddenSchemas(dependency)) {
      await check(schema);
      await check(schema, undefined, true);
    }
  });

  test("still rejects a dependency that requires a forbidden trigger", async () => {
    for (const schema of forbiddenSchemas({ required: ["a"] })) {
      expect(() => generateSync(schema)).toThrow("Cannot satisfy schema dependency");
      await expect(generate(schema)).rejects.toThrow("Cannot satisfy schema dependency");
    }
  });

  test("preserves a false dependency in a merged conjunction", () => {
    const schemas = [
      { dependentSchemas: { a: { required: ["b"] } } },
      { dependentSchemas: { a: false } },
    ];
    const original = JSON.stringify(schemas);
    expect(mergeSchemas(schemas).dependentSchemas?.a).toBe(false);
    expect(mergeSchemas([...schemas].reverse()).dependentSchemas?.a).toBe(false);
    expect(JSON.stringify(schemas)).toBe(original);
  });
});
