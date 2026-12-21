import { describe, expect, test } from "bun:test";
import { generate, generateSync } from "../../src/index.js";
import { mergeSchemas } from "../../src/merge.js";
import type { GenerateOptions, JsonSchemaObject } from "../../src/types.js";
import { assertValid } from "../helpers/validate.js";

const base: JsonSchemaObject = {
  type: "object",
  properties: {
    card: { const: "blue" },
    address: { const: "here" },
    pin: { const: null },
  },
  required: ["card"],
  additionalProperties: false,
};

const expected = { card: "blue", address: "here", pin: null };

async function check(
  schema: JsonSchemaObject,
  expectedValue: unknown,
  options: GenerateOptions = {},
): Promise<void> {
  const original = JSON.stringify(schema);
  for (let seed = 1; seed <= 30; seed++) {
    const opts = { optionalsProbability: 0, ...options, seed };
    for (const value of [await generate(schema, opts), generateSync(schema, opts)]) {
      assertValid(schema, value);
      expect(value).toEqual(expectedValue);
    }
  }
  expect(JSON.stringify(schema)).toBe(original);
}

describe("Issue #895 - property dependencies survive composition", () => {
  test("preserves dependentRequired inside allOf, including null-valued properties", async () => {
    await check({
      ...base,
      allOf: [{ dependentRequired: { card: ["address", "pin"] } }],
    }, expected);
  });

  test("unions root and branch dependencies for the same trigger", async () => {
    await check({
      ...base,
      dependentRequired: { card: ["address"] },
      allOf: [
        { dependentRequired: { card: ["pin"] } },
        { dependentRequired: { card: ["address", "pin"] } },
      ],
    }, expected);
  });

  test("merges without mutating the input maps or duplicating targets", () => {
    const first = { dependentRequired: { card: ["address"] } };
    const second = { dependentRequired: { card: ["address", "pin"], address: ["pin"] } };
    const original = JSON.stringify([first, second]);

    expect(mergeSchemas([first, second]).dependentRequired).toEqual({
      card: ["address", "pin"],
      address: ["pin"],
    });
    expect(JSON.stringify([first, second])).toBe(original);
  });

  test("preserves nested allOf and resolves local refs", async () => {
    await check({
      ...base,
      $defs: { rule: { dependentRequired: { card: ["address"] } } },
      allOf: [
        { $ref: "#/$defs/rule" },
        { allOf: [{ dependentRequired: { address: ["pin"] } }] },
      ],
    }, expected);
  });

  test("does not promote dependencies when the trigger is absent", async () => {
    await check({
      ...base,
      required: [],
      allOf: [{ dependentRequired: { card: ["address", "pin"] } }],
    }, {});
  });

  test("backfills dependencies of a selected optional trigger", async () => {
    await check({
      ...base,
      required: [],
      allOf: [{ dependentRequired: { card: ["address", "pin"] } }],
    }, expected, { optionalsProbability: 1 / 3, fixedProbabilities: true });
  });

  test("backfills dependencies when minProperties selects the trigger", async () => {
    await check({
      type: "object",
      properties: { card: { const: "blue" } },
      required: [],
      additionalProperties: { const: "required" },
      minProperties: 1,
      allOf: [{ dependentRequired: { card: ["address", "pin"] } }],
    }, { card: "blue", address: "required", pin: "required" });
  });

  test("keeps the generated dependencies when maxProperties trims extra optionals", async () => {
    await check({
      ...base,
      properties: { note: { const: "optional" }, ...base.properties },
      maxProperties: 3,
      allOf: [{ dependentRequired: { card: ["address", "pin"] } }],
    }, expected, { alwaysFakeOptionals: true });
  });

  test("enforces reverse-ordered chains and terminates cycles", async () => {
    await check({
      ...base,
      allOf: [
        { dependentRequired: { address: ["pin"] } },
        { dependentRequired: { card: ["address"], pin: ["card"] } },
      ],
    }, expected);
  });

  test("expands transitive required dependencies at the maxDepth boundary", async () => {
    const child: JsonSchemaObject = {
      ...base,
      allOf: [
        { dependentRequired: { address: ["pin"] } },
        { dependentRequired: { card: ["address"], pin: ["card"] } },
      ],
    };
    await check({
      type: "object",
      properties: { child },
      required: ["child"],
      additionalProperties: false,
    }, { child: expected }, { maxDepth: 1 });
  });

  test("expands uncomposed dependencies at the maxDepth boundary too", async () => {
    await check({
      type: "object",
      properties: {
        child: {
          ...base,
          dependentRequired: { address: ["pin"], card: ["address"], pin: ["card"] },
        },
      },
      required: ["child"],
      additionalProperties: false,
    }, { child: expected }, { maxDepth: 1 });
  });

  for (const keyword of ["anyOf", "oneOf"] as const) {
    test(`preserves dependencies inside ${keyword}`, async () => {
      const schema: JsonSchemaObject = {
        ...base,
        properties: { ...base.properties, card: { enum: ["blue", "red"] } },
        [keyword]: [
          { properties: { card: { const: "blue" } }, dependentRequired: { card: ["address"] } },
          { properties: { card: { const: "red" } }, dependentRequired: { card: ["pin"] } },
        ],
      };
      const original = JSON.stringify(schema);
      for (let seed = 1; seed <= 30; seed++) {
        const options = { optionalsProbability: 0, seed };
        for (const value of [await generate(schema, options), generateSync(schema, options)]) {
          assertValid(schema, value);
          const card = (value as Record<string, unknown>).card;
          expect(value).toEqual(card === "blue" ? { card: "blue", address: "here" } : { card: "red", pin: null });
        }
      }
      expect(JSON.stringify(schema)).toBe(original);
    });
  }

  test("preserves dependencies from the selected conditional branch", async () => {
    await check({
      ...base,
      if: { properties: { card: { const: "blue" } }, required: ["card"] },
      then: { dependentRequired: { card: ["address", "pin"] } },
      else: { dependentRequired: { card: ["unlisted"] } },
    }, expected);
  });

  test("preserves legacy array-form dependencies", async () => {
    await check({
      ...base,
      dependencies: { card: ["address"] },
      allOf: [
        { dependencies: { card: ["pin"] } },
        { dependencies: { card: ["address", "pin"] } },
      ],
    }, expected);
  });

  test("combines legacy array-form and modern property dependencies", async () => {
    await check({
      ...base,
      dependencies: { card: ["address"] },
      allOf: [{ dependentRequired: { card: ["pin"] } }],
    }, expected);
  });
});
