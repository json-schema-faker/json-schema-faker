import { describe, expect, test } from "bun:test";
import { generate, generateSync } from "../../src/index.js";
import type { GenerateOptions, JsonSchemaObject } from "../../src/types.js";
import { assertValid } from "../helpers/validate.js";

const i = { type: "integer" };
const cycle = { a: ["b"], b: ["c"], c: ["a"] };

async function check(
  schema: JsonSchemaObject,
  opts: GenerateOptions = {},
  seeds = 30,
  expectedKeys?: string[],
): Promise<void> {
  const original = JSON.stringify(schema);
  for (let seed = 1; seed <= seeds; seed++) {
    const options = { ...opts, seed };
    const asyncValue = await generate(schema, options);
    const syncValue = generateSync(schema, options);
    assertValid(schema, asyncValue);
    assertValid(schema, syncValue);
    expect(asyncValue).toEqual(syncValue);
    if (expectedKeys) expect(Object.keys(syncValue as object).sort()).toEqual(expectedKeys);
  }
  expect(JSON.stringify(schema)).toBe(original);
}

describe("Issue #895 - property dependencies and cardinality", () => {
  test("optional trigger with too many dependencies can be omitted (review regression)", async () => {
    const base = {
      type: "object",
      properties: { a: i, b: i, c: i, d: i },
      maxProperties: 2,
    };
    for (const rule of [
      { dependentRequired: { c: ["a", "b", "d"] } },
      { allOf: [{ dependentRequired: { c: ["a", "b", "d"] } }] },
      { allOf: [{ dependencies: { c: ["a", "b", "d"] } }] },
    ]) {
      await check({ ...base, ...rule }, { alwaysFakeOptionals: true }, 500);
      await check({ ...base, ...rule }, {}, 500);
    }
  });

  test("oversized optional cycle can be replaced by unselected independent keys", async () => {
    const schema: JsonSchemaObject = {
      type: "object",
      properties: { a: i, b: i, c: i, x: i, y: i },
      additionalProperties: false,
      minProperties: 2,
      maxProperties: 2,
      allOf: [{ dependentRequired: cycle }],
    };
    for (const opts of [{ alwaysFakeOptionals: true }, {}, { optionalsProbability: 0 }]) {
      await check(schema, opts, 100, ["x", "y"]);
    }
  });

  test("backtracks when a smaller cycle blocks the only feasible exact size", async () => {
    const schema: JsonSchemaObject = {
      type: "object",
      properties: { a: i, b: i, c: i, d: i, e: i },
      additionalProperties: false,
      minProperties: 3,
      maxProperties: 3,
      dependentRequired: { a: ["b"], b: ["a"], c: ["d"], d: ["e"], e: ["c"] },
    };
    await check(schema, { alwaysFakeOptionals: true }, 30, ["c", "d", "e"]);
    await check(schema, {}, 100, ["c", "d", "e"]);
  });

  test("preserves unconditional requirements and shared transitive dependencies", async () => {
    const schema: JsonSchemaObject = {
      type: "object",
      properties: { a: i, b: i, c: i, d: i, x: i },
      required: ["a"],
      additionalProperties: false,
      minProperties: 2,
      maxProperties: 2,
      dependentRequired: { a: ["b"], c: ["b", "d"], d: ["b"] },
    };
    for (const opts of [{ alwaysFakeOptionals: true }, {}]) {
      await check(schema, opts, 100, ["a", "b"]);
    }
  });

  test("retains the dependencies of an already matched schema dependency", async () => {
    await check({
      type: "object",
      properties: { a: i, b: i, c: i, d: i, e: i },
      required: ["a"],
      additionalProperties: false,
      minProperties: 2,
      maxProperties: 2,
      dependentSchemas: { a: { required: ["b"] } },
      dependentRequired: { c: ["d", "e"] },
    }, { alwaysFakeOptionals: true }, 30, ["a", "b"]);
  });

  test("uses legal additional keys instead of an oversized optional cycle", async () => {
    const base: JsonSchemaObject = {
      type: "object",
      properties: { a: i, b: i, c: i },
      minProperties: 2,
      maxProperties: 2,
      dependentRequired: cycle,
    };
    await check({ ...base, additionalProperties: { const: "extra" } }, { alwaysFakeOptionals: true });
    await check({
      ...base,
      additionalProperties: { const: "extra" },
      propertyNames: { enum: ["a", "b", "c", "x", "y"] },
    }, { alwaysFakeOptionals: true }, 30, ["x", "y"]);
    await check({
      ...base,
      additionalProperties: false,
      patternProperties: { "^x[123]$": { const: "extra" } },
    }, { alwaysFakeOptionals: true });
  });

  test("generates valid closed subsets for deterministic random satisfiable schemas", async () => {
    let state = 12345;
    function random(): number {
      state = (Math.imul(1664525, state) + 1013904223) | 0;
      return (state >>> 0) / 4294967296;
    }
    let checked = 0;
    for (let n = 0; n < 300; n++) {
      const count = 2 + Math.floor(random() * 7);
      const names = Array.from({ length: count }, (_, i) => String.fromCharCode(97 + i));
      const properties = Object.fromEntries(names.map((key) => [key, { const: key }]));
      const required = names.filter(() => random() < 0.15);
      const dependentRequired: Record<string, string[]> = {};
      for (const key of names) {
        if (random() < 0.6) dependentRequired[key] = names.filter((dep) => dep !== key && random() < 0.3);
      }
      const minProperties = Math.floor(random() * (count + 1));
      const maxProperties = minProperties + Math.floor(random() * (count - minProperties + 1));
      const isValidSubset = (keys: string[]) =>
        keys.length >= minProperties && keys.length <= maxProperties &&
        required.every((key) => keys.includes(key)) &&
        keys.every((key) => (dependentRequired[key] ?? []).every((dep) => keys.includes(dep)));
      let satisfiable = false;
      for (let mask = 0; mask < (1 << count); mask++) {
        if (isValidSubset(names.filter((_, i) => (mask & (1 << i)) !== 0))) {
          satisfiable = true;
          break;
        }
      }
      if (!satisfiable) continue;
      const base = { type: "object", properties, required, minProperties, maxProperties, additionalProperties: false };
      const schema = n % 2 ? { ...base, allOf: [{ dependentRequired }] } : { ...base, dependentRequired };
      const options = { seed: n + 1, ...(n % 3 === 0 ? { alwaysFakeOptionals: true } : n % 3 === 1 ? { optionalsProbability: 0 } : {}) };
      const asyncValue = await generate(schema, options);
      const syncValue = generateSync(schema, options);
      assertValid(schema, asyncValue);
      assertValid(schema, syncValue);
      expect(asyncValue).toEqual(syncValue);
      checked++;
    }
    expect(checked).toBeGreaterThan(200);
  });

  test("rejects an impossible required closure instead of returning an oversized object", async () => {
    const schema: JsonSchemaObject = {
      type: "object",
      properties: { a: i, b: i },
      required: ["a"],
      additionalProperties: false,
      maxProperties: 1,
      dependentRequired: { a: ["b"] },
    };
    const message = "Cannot satisfy property dependencies";
    expect(() => generateSync(schema)).toThrow(message);
    await expect(generate(schema)).rejects.toThrow(message);
  });
});
