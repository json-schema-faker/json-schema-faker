import { describe, test, expect } from "bun:test";
import Ajv2019 from "ajv/dist/2019.js";
import { generate, generateSync } from "../../src/index.js";
import { assertValid, assertValidMultipleSeeds } from "../helpers/validate.js";
import type { JsonSchema } from "../../src/types.js";

const ajv2019 = new Ajv2019({ strict: false });

async function assertValid2019(schema: JsonSchema, seeds: number): Promise<void> {
  const validate = ajv2019.compile(schema as object);
  for (let seed = 1; seed <= seeds; seed++) {
    for (const value of [await generate(schema, { seed }), generateSync(schema, { seed })]) {
      if (!validate(value)) {
        throw new Error(`seed ${seed}: ${JSON.stringify(value)} is invalid for ${JSON.stringify(schema)}`);
      }
    }
  }
}

describe("array generator", () => {
  test("generates array", async () => {
    const val = await generate({ type: "array", items: { type: "integer" } });
    expect(Array.isArray(val)).toBe(true);
  });

  test("respects minItems/maxItems", async () => {
    const schema = {
      type: "array" as const,
      items: { type: "number" as const },
      minItems: 3,
      maxItems: 5,
    };
    for (let seed = 1; seed <= 50; seed++) {
      const val = await generate(schema, { seed }) as unknown[];
      expect(val.length).toBeGreaterThanOrEqual(3);
      expect(val.length).toBeLessThanOrEqual(5);
    }
  });

  test("handles prefixItems", async () => {
    const schema = {
      type: "array" as const,
      prefixItems: [
        { type: "string" as const },
        { type: "number" as const },
        { type: "boolean" as const },
      ],
      items: false as const,
    };
    await assertValidMultipleSeeds(schema, 50, generate);
  });

  test("handles Draft 2019-09 tuples like prefixItems", async () => {
    const first = [{ type: "string" }, { type: "integer" }];
    const second = [{ maxLength: 3 }];
    const rest = { type: "boolean" };
    const pairs: [JsonSchema, JsonSchema][] = [
      [{ items: first, additionalItems: rest }, { prefixItems: first, items: rest }],
      [{ items: first, additionalItems: false, minItems: 2 }, { prefixItems: first, items: false, minItems: 2 }],
      [{ type: "array", items: first }, { type: "array", prefixItems: first }],
      [
        { anyOf: [{ type: "array", items: first }, { type: "null" }] },
        { anyOf: [{ type: "array", prefixItems: first }, { type: "null" }] },
      ],
      [
        { allOf: [{ items: first, additionalItems: rest, minItems: 4 }, { items: second }] },
        { allOf: [{ prefixItems: first, items: rest, minItems: 4 }, { prefixItems: second }] },
      ],
    ];

    for (const [tuple, expected] of pairs) {
      await assertValid2019(tuple, 20);
      for (let seed = 1; seed <= 20; seed++) {
        const value = await generate(tuple, { seed });
        assertValid(expected, value);
        expect(value).toEqual(await generate(expected, { seed }));
      }
    }
  });

  test("Draft 2019-09 tuples meet items of another allOf member", async () => {
    const tuple = { items: [{ type: "integer" }] };
    const all = { items: { const: 42 } };
    for (const allOf of [[tuple, all], [all, tuple]]) {
      await assertValid2019({ type: "array", minItems: 1, maxItems: 1, allOf }, 20);
      await assertValid2019({ type: "array", minItems: 3, maxItems: 3, allOf }, 20);
    }
  });

  test("a narrower item schema of a later allOf member is kept", async () => {
    const $defs = {
      user: { type: "object", required: ["id", "name"], properties: { id: { type: "integer" }, name: { type: "string" } } },
    };
    const pairs: [JsonSchema, JsonSchema][] = [
      [{ type: "number" }, { type: "integer" }],
      [{ type: "object", required: ["id"], properties: { id: { type: "integer" } } }, { $ref: "#/$defs/user" }],
    ];
    for (const [wide, narrow] of pairs) {
      const array = { type: "array" as const, $defs, minItems: 1, maxItems: 1 };
      for (const allOf of [
        [{ items: wide }, { items: narrow }],
        [{ items: wide }, { prefixItems: [narrow] }],
        [{ prefixItems: [narrow] }, { items: wide }],
      ]) {
        await assertValidMultipleSeeds({ ...array, allOf }, 20, generate);
      }
      await assertValid2019({ ...array, allOf: [{ items: wide }, { items: [narrow] }] }, 20);
    }
  });

  test("Draft 2019-09 tuples without additionalItems meet minItems", async () => {
    await assertValid2019({ type: "array", items: [{ type: "string" }, { type: "integer" }], minItems: 3, maxItems: 3 }, 20);
    await assertValidMultipleSeeds({ type: "array", prefixItems: [{ type: "string" }], minItems: 2 }, 20, generate);
  });

  test("a false tuple item ends the array", async () => {
    await assertValid2019({ type: "array", items: [true, false], maxItems: 2 }, 20);
    await assertValidMultipleSeeds({ type: "array", prefixItems: [{ type: "string" }, false] }, 20, generate);
    await expect(generate({ type: "array", items: [true, false], minItems: 2 })).rejects.toThrow("missing items");
  });

  test("Issue #899: contains respects prefixItems positions", async () => {
    const schemas: JsonSchema[] = [
      {
        type: "array",
        prefixItems: [{ type: "string" }, { type: "integer" }],
        items: false,
        contains: { type: "integer" },
      },
      {
        type: "array",
        prefixItems: [{ type: "string" }, { type: "integer" }],
        contains: { const: 7 },
        minItems: 3,
      },
      {
        type: "array",
        prefixItems: [{ type: "string" }, { type: "integer" }],
        items: { type: "boolean" },
        contains: { const: "must-have" },
        uniqueItems: true,
        minItems: 4,
        maxItems: 8,
      },
      {
        type: "array",
        prefixItems: [{ type: "string" }, { type: "integer" }],
        items: false,
        allOf: [{ contains: { type: "integer" } }, { contains: { minimum: 100 } }],
      },
    ];
    for (const schema of schemas) {
      for (let seed = 1; seed <= 100; seed++) {
        for (const value of [await generate(schema, { seed }), generateSync(schema, { seed })]) {
          assertValid(schema, value);
        }
      }
    }
  });

  test("handles uniqueItems", async () => {
    const schema = {
      type: "array" as const,
      items: { type: "integer" as const, minimum: 0, maximum: 100 },
      uniqueItems: true,
      minItems: 5,
      maxItems: 10,
    };
    for (let seed = 1; seed <= 50; seed++) {
      const val = await generate(schema, { seed }) as number[];
      const uniqueSet = new Set(val.map((v) => JSON.stringify(v)));
      expect(uniqueSet.size).toBe(val.length);
    }
  });

  test("validates across seeds", async () => {
    await assertValidMultipleSeeds(
      {
        type: "array",
        items: { type: "string", minLength: 1 },
        minItems: 1,
        maxItems: 5,
      },
      100,
      generate
    );
  });

  test("items with oneOf produces a mix of schemas", async () => {
    const schema = {
      type: "array" as const,
      items: {
        oneOf: [
          { type: "string" as const },
          { type: "number" as const },
          { type: "boolean" as const },
        ],
      },
      minItems: 10,
      maxItems: 10,
    };

    // Over multiple seeds, the array must not be all-string, all-number, or all-boolean
    const seenTypes = new Set<string>();
    for (let seed = 1; seed <= 20; seed++) {
      const val = await generate(schema, { seed }) as unknown[];
      expect(val.length).toBe(10);
      for (const item of val) {
        seenTypes.add(typeof item);
      }
    }
    // With 20 seeds × 10 items each, all three types must appear at least once
    expect(seenTypes.has("string")).toBe(true);
    expect(seenTypes.has("number")).toBe(true);
    expect(seenTypes.has("boolean")).toBe(true);
  });

  test("items with anyOf produces a mix of schemas", async () => {
    const schema = {
      type: "array" as const,
      items: {
        anyOf: [
          { type: "string" as const },
          { type: "number" as const },
          { type: "boolean" as const },
        ],
      },
      minItems: 10,
      maxItems: 10,
    };

    const seenTypes = new Set<string>();
    for (let seed = 1; seed <= 20; seed++) {
      const val = await generate(schema, { seed }) as unknown[];
      expect(val.length).toBe(10);
      for (const item of val) {
        seenTypes.add(typeof item);
      }
    }
    expect(seenTypes.has("string")).toBe(true);
    expect(seenTypes.has("number")).toBe(true);
    expect(seenTypes.has("boolean")).toBe(true);
  });

  test("items with oneOf mixing object, number and string", async () => {
    const schema = {
      type: "array" as const,
      items: {
        oneOf: [
          { type: "string" as const, format: "uuid" as const },
          { type: "number" as const },
          {
            type: "object" as const,
            required: ["d"],
            properties: { d: { type: "string" as const, enum: ["foo"] } },
          },
        ],
      },
      minItems: 6,
      maxItems: 6,
    };

    const seenTypes = new Set<string>();
    for (let seed = 1; seed <= 20; seed++) {
      const val = await generate(schema, { seed }) as unknown[];
      expect(val.length).toBe(6);
      for (const item of val) {
        seenTypes.add(typeof item);
      }
    }
    expect(seenTypes.has("string")).toBe(true);
    expect(seenTypes.has("number")).toBe(true);
    expect(seenTypes.has("object")).toBe(true);
  });
});
