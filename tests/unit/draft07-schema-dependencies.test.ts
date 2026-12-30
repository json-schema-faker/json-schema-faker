import { describe, expect, test } from "bun:test";
import Ajv from "ajv";
import { generate, generateSync } from "../../src/index.js";
import type { JsonSchemaObject } from "../../src/types.js";

const ajv = new Ajv({ strict: false });
const base: JsonSchemaObject = {
  type: "object",
  properties: { a: { const: "A" }, b: { const: "B" }, c: { const: "C" } },
  required: ["a"],
  additionalProperties: false,
};
const rule = { dependencies: { a: { required: ["b"] } } };

async function check(schema: JsonSchemaObject, expected: unknown, alwaysFakeOptionals = false) {
  const original = JSON.stringify(schema);
  const validate = ajv.compile(schema);
  for (let seed = 1; seed <= 30; seed++) {
    const options = { seed, optionalsProbability: 0, alwaysFakeOptionals };
    for (const value of [await generate(schema, options), generateSync(schema, options)]) {
      expect(validate(value)).toBe(true);
      expect(value).toEqual(expected);
    }
  }
  expect(JSON.stringify(schema)).toBe(original);
}

describe("Issue #897 - Draft-07 schema dependencies", () => {
  test("applies the same dependency at the root and inside allOf", async () => {
    await check({ ...base, ...rule }, { a: "A", b: "B" });
    await check({ ...base, allOf: [rule] }, { a: "A", b: "B" });
  });

  test("conjoins repeated triggers through nested allOf and a local reference", async () => {
    await check({
      ...base,
      definitions: { rule },
      allOf: [
        { $ref: "#/definitions/rule" },
        { dependencies: { a: true } },
        { allOf: [{ dependencies: { a: { required: ["c"] } } }] },
      ],
    }, { a: "A", b: "B", c: "C" });
  });

  test("preserves both array and schema dependencies for a trigger", async () => {
    await check({
      ...base,
      dependencies: { a: ["c"] },
      allOf: [rule],
    }, { a: "A", b: "B", c: "C" });
  });

  test("skips optional triggers forbidden by a false dependency", async () => {
    const optional = { ...base, required: ["b"] };
    const forbidden = { dependencies: { a: false } };
    await check({ ...optional, ...forbidden }, { b: "B", c: "C" }, true);
    await check({ ...optional, allOf: [forbidden, rule] }, { b: "B", c: "C" }, true);
  });

  test("rejects required triggers forbidden by a false dependency", async () => {
    const forbidden = { dependencies: { a: false } };
    for (const schema of [{ ...base, ...forbidden }, { ...base, allOf: [rule, forbidden] }]) {
      expect(() => generateSync(schema)).toThrow("Cannot satisfy schema dependency");
      await expect(generate(schema)).rejects.toThrow("Cannot satisfy schema dependency");
    }
  });
});
