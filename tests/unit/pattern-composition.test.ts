import { describe, expect, test } from "bun:test";
import { generate, generateSync } from "../../src/index.js";
import type { JsonSchemaObject } from "../../src/types.js";
import { assertValid } from "../helpers/validate.js";

async function check(schema: JsonSchemaObject) {
  const original = structuredClone(schema);
  for (const seed of [42, 1, 2, 3, 4, 5, 31, 34]) {
    const value = await generate(schema, { seed });
    expect(generateSync(schema, { seed })).toEqual(value);
    assertValid(schema, value);
  }
  expect(schema).toEqual(original);
}

describe("Issue #897 - patterns in allOf", () => {
  test("keeps both ends of the string regardless of branch order", async () => {
    const base = { type: "string", minLength: 2, maxLength: 5 };
    await check({ ...base, pattern: "^A.*Z$" });
    await check({ ...base, allOf: [{ pattern: "^A" }, { pattern: "Z$" }] });
    await check({ ...base, allOf: [{ pattern: "Z$" }, { pattern: "^A" }] });
    await check({ ...base, allOf: [{ pattern: "^A" }, { pattern: "Z$" }, { pattern: "^..$" }] });
  });

  test("keeps sibling and nested patterns through a local reference", async () => {
    await check({
      $defs: { code: { type: "string", pattern: "^ID-", minLength: 6, maxLength: 6 } },
      allOf: [{ $ref: "#/$defs/code" }, { allOf: [{ pattern: "Z$" }] }],
    });
  });

  test("pads between both anchors and keeps a third pattern", async () => {
    const base = { minLength: 6, maxLength: 6 };
    await check({ ...base, allOf: [{ pattern: "Z$" }, { pattern: "^A" }] });
    await check({ ...base, allOf: [{ pattern: "^A" }, { pattern: "Z$" }, { pattern: "-" }] });
    await check({ ...base, allOf: [{ pattern: "-" }, { pattern: "Z$" }, { pattern: "^A" }] });
  });

  test("checks padded candidates against the other length patterns", async () => {
    await check({ minLength: 2, maxLength: 5, allOf: [{ pattern: "^A" }, { pattern: "Z$" }, { pattern: "^...$" }] });
    await check({ minLength: 3, maxLength: 3, allOf: [{ pattern: "^.{3}$" }, { pattern: "Z$" }, { pattern: "^A" }] });
  });

  test("reuses a single match and ignores vacuous patterns", async () => {
    const base = { type: "string", minLength: 1, maxLength: 1 };
    await check({ ...base, pattern: "^A", allOf: [{ pattern: "A$" }] });
    await check({ ...base, pattern: "^A", allOf: [{ pattern: "" }] });
  });

  test("allows overlapping fragments with and without room to concatenate", async () => {
    const allOf = [{ pattern: "^ABC" }, { pattern: "BCD$" }];
    await check({ allOf, maxLength: 8 });
    await check({ allOf, minLength: 4, maxLength: 4 });
  });

  test("tries more than the minimum required overlap in both orders", async () => {
    const allOf = [{ pattern: "^ABC" }, { pattern: "BCD$" }];
    await check({ allOf, maxLength: 5 });
    await check({ allOf: [...allOf].reverse(), maxLength: 5 });
  });

  test("varies optional padding so unique array items can differ", async () => {
    await check({
      type: "array",
      uniqueItems: true,
      minItems: 2,
      maxItems: 2,
      items: { type: "string", minLength: 2, maxLength: 5, allOf: [{ pattern: "^A" }, { pattern: "Z$" }] },
    });
  });

  test("can use either pattern to generate distinct matching items", async () => {
    for (const pattern of ["^A[0-9]?$", "^A[0-9]?"]) {
      const allOf = [{ pattern: "^A" }, { pattern }];
      for (const branches of [allOf, [...allOf].reverse()]) {
        await check({
          type: "array",
          uniqueItems: true,
          minItems: 2,
          maxItems: 2,
          items: { type: "string", minLength: 1, maxLength: 5, allOf: branches },
        });
      }
    }
  });

  test("fits repeated fragments and Unicode code points into a fixed length", async () => {
    const base = { type: "string", minLength: 3, maxLength: 3 };
    await check({ ...base, allOf: [{ pattern: "^A+" }, { pattern: "Z$" }] });
    await check({ ...base, allOf: [{ pattern: "^A" }, { pattern: "^[A-Z][0-9]{2}$" }] });
    await check({ ...base, allOf: [{ pattern: "^😀" }, { pattern: "Z$" }] });
  });

  test("filters enum candidates against every pattern", async () => {
    await check({ enum: ["AZ", "BZ", "AX"], pattern: "^A", allOf: [{ pattern: "Z$" }] });
  });

  test("skips unsupported regex syntax without dropping the other patterns or properties", async () => {
    const invalid = { pattern: "(?i)^x" };
    const valid = { pattern: "^x" };
    for (const allOf of [[invalid, valid], [valid, invalid], [valid, invalid, { pattern: "z$" }]]) {
      const schema = {
        type: "object",
        required: ["id", "code"],
        properties: { id: { type: "integer" }, code: { type: "string", allOf } },
      };
      const value = await generate(schema, { seed: 42 });
      expect(generateSync(schema, { seed: 42 })).toEqual(value);
      // AJV also rejects the unsupported syntax. Validate the remaining constraints.
      assertValid({
        ...schema,
        properties: { ...schema.properties, code: { type: "string", allOf: allOf.filter(p => p !== invalid) } },
      }, value);
    }
  });

  test("keeps the length bounds when none of the merged patterns compile", async () => {
    const base = { type: "string", minLength: 4, maxLength: 4 };
    const schema = { ...base, allOf: [{ pattern: "(?i)^x" }, { pattern: "(?i)y$" }] };
    const value = await generate(schema, { seed: 42 });
    expect(generateSync(schema, { seed: 42 })).toEqual(value);
    assertValid(base, value);
  });

  test("overlaps a prefix with lengths specified only in the pattern", async () => {
    for (const allOf of [
      [{ pattern: "^[0-9]{10}$" }, { pattern: "^55" }],
      [{ pattern: "^.{3}$" }, { pattern: "^(a|b)" }],
    ]) {
      await check({ type: "string", allOf });
      await check({ type: "string", allOf: [...allOf].reverse() });
    }
  });

  test("rejects incompatible patterns instead of silently losing one", async () => {
    const schema = { type: "string", allOf: [{ pattern: "^A" }, { pattern: "^Z" }] };
    expect(() => generateSync(schema, { seed: 42 })).toThrow(/pattern/);
    await expect(generate(schema, { seed: 42 })).rejects.toThrow(/pattern/);
  });
});
