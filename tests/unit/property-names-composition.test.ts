import { describe, expect, test } from "bun:test";
import { generate, generateSync } from "../../src/index.js";
import { mergeSchemas } from "../../src/merge.js";
import type { JsonSchemaObject } from "../../src/types.js";
import { assertValid } from "../helpers/validate.js";

const base: JsonSchemaObject = {
  type: "object",
  minProperties: 1,
  maxProperties: 1,
  additionalProperties: { const: "X" },
};

async function check(schema: JsonSchemaObject, expected?: unknown): Promise<void> {
  const original = JSON.stringify(schema);
  for (let seed = 1; seed <= 30; seed++) {
    const options = { seed, optionalsProbability: 0 };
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

describe("Issue #897 - propertyNames survives composition", () => {
  test("keeps propertyNames inside allOf, like the root equivalent", async () => {
    const rule = { propertyNames: { enum: ["legal"] } };
    const expected = { legal: "X" };
    await check({ ...base, ...rule }, expected);
    await check({ ...base, allOf: [rule] }, expected);
  });

  test("conjoins root propertyNames with allOf propertyNames via enum intersection", async () => {
    await check({
      ...base,
      propertyNames: { enum: ["alpha", "legal"] },
      allOf: [{ propertyNames: { enum: ["legal", "beta"] } }],
    }, { legal: "X" });
  });

  test("conjoins multiple propertyNames across allOf members", async () => {
    await check({
      ...base,
      allOf: [
        { propertyNames: { pattern: "^[a-z]+$" } },
        { propertyNames: { minLength: 4, maxLength: 6 } },
      ],
    });
  });

  test("supports three-way propertyNames conjunction in allOf", async () => {
    await check({
      ...base,
      allOf: [
        { propertyNames: { enum: ["a", "b", "c"] } },
        { propertyNames: { enum: ["b", "c", "d"] } },
        { propertyNames: { enum: ["c", "d", "e"] } },
      ],
    }, { c: "X" });
  });

  test("treats true as a conjunction identity", async () => {
    await check({
      ...base,
      allOf: [
        { propertyNames: true },
        { propertyNames: { enum: ["legal"] } },
        { propertyNames: true },
      ],
    }, { legal: "X" });
  });

  test("treats false as dominant when minProperties is 0", async () => {
    await check({
      type: "object",
      minProperties: 0,
      maxProperties: 1,
      additionalProperties: { const: "X" },
      allOf: [
        { propertyNames: { enum: ["legal"] } },
        { propertyNames: false },
      ],
    }, {});
  });

  test("rejects object when composed propertyNames becomes false and minProperties > 0", async () => {
    const schema: JsonSchemaObject = {
      ...base,
      allOf: [
        { propertyNames: { enum: ["legal"] } },
        { propertyNames: false },
      ],
    };
    await expect(generate(schema, { seed: 1, optionalsProbability: 0 })).rejects.toThrow("propertyNames allows too few keys");
    expect(() => generateSync(schema, { seed: 1, optionalsProbability: 0 })).toThrow("propertyNames allows too few keys");
  });

  test("supports nested allOf and local $ref to propertyNames rules", async () => {
    await check({
      ...base,
      $defs: {
        keyRule: { propertyNames: { enum: ["alpha", "legal"] } },
        keySub: { enum: ["legal", "gamma"] },
      },
      allOf: [
        { $ref: "#/$defs/keyRule" },
        { allOf: [{ propertyNames: { $ref: "#/$defs/keySub" } }] },
      ],
    }, { legal: "X" });
  });

  test("merges propertyNames on a $ref target with sibling propertyNames", async () => {
    await check({
      $defs: {
        obj: {
          ...base,
          propertyNames: { enum: ["alpha", "legal"] },
        },
      },
      $ref: "#/$defs/obj",
      propertyNames: { enum: ["legal", "beta"] },
    }, { legal: "X" });
  });

  test("preserves propertyNames when merging nested object properties across allOf", async () => {
    await check({
      type: "object",
      required: ["meta"],
      allOf: [
        { properties: { meta: { ...base } } },
        { properties: { meta: { propertyNames: { enum: ["legal"] } } } },
      ],
    }, { meta: { legal: "X" } });
  });

  test("mergeSchemas combines propertyNames without mutating inputs", () => {
    const first: JsonSchemaObject = { propertyNames: { enum: ["a", "b"] } };
    const second: JsonSchemaObject = { propertyNames: { enum: ["b", "c"] } };
    const merged = mergeSchemas([first, second]);
    expect(merged.propertyNames).toEqual({
      allOf: [{ enum: ["a", "b"] }, { enum: ["b", "c"] }],
    });
    expect(first.propertyNames).toEqual({ enum: ["a", "b"] });
    expect(second.propertyNames).toEqual({ enum: ["b", "c"] });
    expect(mergeSchemas([{ propertyNames: true }, first]).propertyNames).toEqual({ enum: ["a", "b"] });
    expect(mergeSchemas([first, { propertyNames: false }]).propertyNames).toBe(false);
    expect(mergeSchemas([{ propertyNames: false }, first]).propertyNames).toBe(false);
  });
});
