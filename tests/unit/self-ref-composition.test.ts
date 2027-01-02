import { describe, test, expect } from "bun:test";
import { generate, generateSync, type JsonSchema } from "../../src/index.js";

const self = { $ref: "#/$defs/b" };
const def = (b: JsonSchema): JsonSchema => ({ $ref: "#/$defs/b", $defs: { b } });

async function generateWithin<T>(promise: Promise<T>, ms = 2000): Promise<T> {
  return await Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`Timed out: generate() hung for >${ms}ms`)), ms)
    ),
  ]);
}

describe("Issue #928 - self-referencing oneOf/allOf", () => {
  const hanging: Array<[string, JsonSchema, { seed: number; refDepthMax?: number }]> = [
    ["oneOf with one self $ref", def({ oneOf: [self] }), { seed: 1 }],
    ["oneOf with two self $refs", def({ oneOf: [self, self] }), { seed: 1 }],
    ["allOf with one self $ref", def({ allOf: [self] }), { seed: 1 }],
    ["allOf with a type and a self $ref", def({ allOf: [{ type: "integer" }, self] }), { seed: 1 }],
    ["oneOf with one self $ref and refDepthMax", def({ oneOf: [self] }), { seed: 1, refDepthMax: 3 }],
    ["allOf with two self $refs and refDepthMax", def({ allOf: [self, self] }), { seed: 1, refDepthMax: 3 }],
  ];

  for (const [name, schema, options] of hanging) {
    test(`generateSync terminates for ${name}`, () => {
      expect(generateSync(schema, options)).toBeNull();
    });

    test(`generate terminates for ${name}`, async () => {
      expect(await generateWithin(generate(schema, options))).toBeNull();
    });
  }

  test("anyOf with two self $refs returns null", async () => {
    const schema = def({ anyOf: [self, self] });
    expect(generateSync(schema, { seed: 1 })).toBeNull();
    expect(await generate(schema, { seed: 1 })).toBeNull();
  });

  test("a plain self $ref returns null", async () => {
    const schema = def(self);
    expect(generateSync(schema, { seed: 1 })).toBeNull();
    expect(await generate(schema, { seed: 1 })).toBeNull();
  });

  test("oneOf with self $refs and an integer branch returns an integer", async () => {
    const schema = def({ oneOf: [self, self, { type: "integer" }] });
    for (let seed = 1; seed <= 20; seed++) {
      const syncVal = generateSync(schema, { seed });
      const asyncVal = await generate(schema, { seed });
      expect(Number.isInteger(syncVal)).toBe(true);
      expect(Number.isInteger(asyncVal)).toBe(true);
    }
  });

  test("oneOf with an integer and a recursive object branch terminates", async () => {
    const schema = def({
      oneOf: [
        { type: "integer" },
        { type: "object", properties: { l: self, r: self }, required: ["l", "r"] },
      ],
    });
    for (let seed = 1; seed <= 20; seed++) {
      const syncVal = generateSync(schema, { seed });
      const asyncVal = await generate(schema, { seed });
      for (const value of [syncVal, asyncVal]) {
        if (typeof value === "number") {
          expect(Number.isInteger(value)).toBe(true);
        } else {
          expect(value).toHaveProperty("l");
          expect(value).toHaveProperty("r");
        }
      }
    }
  });
});
