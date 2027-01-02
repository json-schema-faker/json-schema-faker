import { describe, expect, test } from "bun:test";
import { generate, generateSync } from "../../src/index.js";
import { mergeSchemas } from "../../src/merge.js";
import type { JsonSchemaObject } from "../../src/types.js";
import { assertValid } from "../helpers/validate.js";

async function check(schema: JsonSchemaObject, expected?: unknown): Promise<void> {
  const original = structuredClone(schema);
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
  expect(schema).toEqual(original);
}

describe("Issue #897 - not survives composition", () => {
  test("keeps not inside allOf, matching the root equivalent", async () => {
    const base: JsonSchemaObject = { type: "string", enum: ["bad", "good"] };
    const rule: JsonSchemaObject = { not: { const: "bad" } };
    await check({ ...base, ...rule }, "good");
    await check({ ...base, allOf: [rule] }, "good");
  });

  test("conjoins root not with allOf not", async () => {
    await check(
      {
        type: "string",
        enum: ["a", "b", "c"],
        not: { const: "a" },
        allOf: [{ not: { const: "b" } }],
      },
      "c"
    );
  });

  test("conjoins multiple not constraints across allOf members", async () => {
    await check(
      {
        type: "string",
        enum: ["a", "b", "c", "d"],
        allOf: [
          { not: { const: "a" } },
          { not: { enum: ["b", "c"] } },
        ],
      },
      "d"
    );
  });

  test("conjoins multiple not.type constraints across allOf members", async () => {
    const schema: JsonSchemaObject = {
      type: ["string", "boolean", "integer"],
      allOf: [{ not: { type: "string" } }, { not: { type: "boolean" } }],
    };
    await check(schema);
    for (let seed = 1; seed <= 20; seed++) {
      const value = await generate(schema, { seed });
      expect(typeof value).toBe("number");
      expect(Number.isInteger(value)).toBe(true);
    }
  });

  test("combines not.type and not.const exclusions on mixed enum schemas", async () => {
    await check(
      {
        enum: ["a", 1, 2],
        allOf: [{ not: { type: "string" } }, { not: { const: 1 } }],
      },
      2
    );
  });

  test("keeps non-pure not.type with extra keywords while enforcing pure not.type", async () => {
    await check({
      type: ["string", "boolean"],
      maxLength: 2,
      allOf: [{ not: { type: "string", minLength: 3 } }, { not: { type: "boolean" } }],
    });
  });

  test("does not throw when not has const/enum with extra keywords or mismatched type", async () => {
    await check({ enum: ["a"], not: { const: "a", minLength: 3 } }, "a");
    await check({ enum: ["a", "b"], not: { type: "integer", enum: ["a", "b"] } });
    await check({ const: "a", not: { const: "a", minLength: 3 } }, "a");
    await check({ enum: ["a", "b"], not: { const: "a", enum: ["b"] } });
    await check(
      {
        enum: ["a", "b"],
        allOf: [{ not: { const: "b" } }, { not: { const: "a", minLength: 3 } }],
      },
      "a"
    );
    await check({ enum: ["aaaa", "b"], not: { const: "aaaa", minLength: 3 } }, "b");
  });

  test("excludes values only when certain to match not with type and annotations", async () => {
    await check({ enum: [1, "a"], not: { type: "integer", enum: [1, "a"] } }, "a");
    await check(
      {
        enum: ["a", "b"],
        not: { type: "string", const: "a", title: "disallow a" },
      },
      "b"
    );
    await check({ enum: ["a", "b"], not: { const: "a", enum: ["a", "b"] } }, "b");
    await check({ enum: ["a", 1], not: { type: "string", title: "no strings" } }, 1);
    await check(
      {
        type: "string",
        enum: ["", "ok"],
        not: { type: "string", const: "" },
      },
      "ok"
    );
  });

  test("preserves sibling not alongside allOf, anyOf, oneOf, and if/then/else", async () => {
    await check(
      {
        type: "string",
        enum: ["bad", "good"],
        not: { const: "bad" },
        allOf: [{ minLength: 1 }],
      },
      "good"
    );

    await check(
      {
        not: { type: "string" },
        anyOf: [{ type: "string" }, { type: "integer" }],
      }
    );

    await check(
      {
        not: { const: "a" },
        oneOf: [{ const: "a" }, { const: "b" }],
      },
      "b"
    );

    await check(
      {
        type: "string",
        enum: ["a", "b", "c"],
        not: { const: "a" },
        if: { enum: ["a", "b"] },
        then: { minLength: 1 },
        else: { const: "c" },
      }
    );
  });

  test("treats not: false as identity and not: true as impossible in allOf", async () => {
    await check(
      {
        type: "string",
        enum: ["bad", "good"],
        allOf: [{ not: false }, { not: { const: "bad" } }, { not: false }],
      },
      "good"
    );

    const impossible: JsonSchemaObject = {
      type: "string",
      allOf: [{ not: { const: "bad" } }, { not: true }],
    };
    await expect(generate(impossible, { seed: 1 })).rejects.toThrow("'not: true'");
    expect(() => generateSync(impossible, { seed: 1 })).toThrow("'not: true'");

    await check(
      {
        anyOf: [impossible, { const: "ok" }],
      },
      "ok"
    );
  });

  test("rejects unsatisfiable not type or enum exclusions and retries alternatives", async () => {
    const impossibleType: JsonSchemaObject = {
      type: ["string", "boolean"],
      allOf: [{ not: { type: "string" } }, { not: { type: "boolean" } }],
    };
    const impossibleEnum: JsonSchemaObject = {
      type: "string",
      enum: ["a", "b"],
      allOf: [{ not: { const: "a" } }, { not: { const: "b" } }],
    };

    for (const schema of [impossibleType, impossibleEnum]) {
      await expect(generate(schema, { seed: 1 })).rejects.toThrow("Cannot generate value for 'not");
      expect(() => generateSync(schema, { seed: 1 })).toThrow("Cannot generate value for 'not");
      await check({ oneOf: [schema, { const: "fallback" }] }, "fallback");
    }
  });

  test("supports nested allOf, local $ref, and $ref sibling not constraints", async () => {
    await check(
      {
        type: "string",
        enum: ["a", "b", "c"],
        $defs: {
          noA: { not: { const: "a" } },
          bVal: { const: "b" },
        },
        allOf: [
          { $ref: "#/$defs/noA" },
          { allOf: [{ not: { $ref: "#/$defs/bVal" } }] },
        ],
      },
      "c"
    );

    await check(
      {
        $defs: {
          choice: {
            type: "string",
            enum: ["a", "b", "c"],
            not: { const: "a" },
          },
        },
        $ref: "#/$defs/choice",
        not: { const: "b" },
      },
      "c"
    );
  });

  test("preserves not when merging nested object properties across allOf", async () => {
    await check(
      {
        type: "object",
        required: ["status"],
        allOf: [
          { properties: { status: { type: "string", enum: ["draft", "published"] } } },
          { properties: { status: { not: { const: "draft" } } } },
        ],
      },
      { status: "published" }
    );
  });

  test("mergeSchemas combines not without mutating inputs", () => {
    const first: JsonSchemaObject = { not: { const: "a" } };
    const second: JsonSchemaObject = { not: { const: "b" } };
    const third: JsonSchemaObject = { not: { const: "c" } };
    const merged = mergeSchemas([first, second, third]);
    expect(merged.not).toEqual({
      anyOf: [{ const: "a" }, { const: "b" }, { const: "c" }],
    });
    expect(first.not).toEqual({ const: "a" });
    expect(second.not).toEqual({ const: "b" });
    expect(third.not).toEqual({ const: "c" });
    expect(mergeSchemas([{ not: false }, first]).not).toEqual({ const: "a" });
    expect(mergeSchemas([first, { not: false }]).not).toEqual({ const: "a" });
    expect(mergeSchemas([first, { not: true }]).not).toBe(true);
    expect(mergeSchemas([{ not: true }, first]).not).toBe(true);
  });
});
