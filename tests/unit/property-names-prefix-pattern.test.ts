import { describe, expect, test } from "bun:test";
import { generate, generateSync } from "../../src/index.js";
import type { JsonSchemaObject } from "../../src/types.js";
import { assertValid } from "../helpers/validate.js";

async function checkSeeds(schema: JsonSchemaObject, seeds = 100): Promise<void> {
  const original = JSON.stringify(schema);
  for (let seed = 1; seed <= seeds; seed++) {
    const options = { seed };
    const asyncValue = await generate(schema, options);
    const syncValue = generateSync(schema, options);
    expect(syncValue).toEqual(asyncValue);
    assertValid(schema, asyncValue);
    assertValid(schema, syncValue);
  }
  expect(JSON.stringify(schema)).toBe(original);
}

async function expectTooFewKeys(schema: JsonSchemaObject): Promise<void> {
  const original = JSON.stringify(schema);
  await expect(generate(schema, { seed: 1 })).rejects.toThrow("propertyNames allows too few keys");
  expect(() => generateSync(schema, { seed: 1 })).toThrow("propertyNames allows too few keys");
  expect(JSON.stringify(schema)).toBe(original);
}

describe("Issue #922 - propertyNames prefix pattern with minProperties >= 2", () => {
  test("pads duplicate keys for prefix patterns", async () => {
    await checkSeeds({ type: "object", minProperties: 2, propertyNames: { pattern: "^x-" } });
    await checkSeeds({ type: "object", minProperties: 2, propertyNames: { pattern: "^foo" } });
    await checkSeeds({ type: "object", minProperties: 2, propertyNames: { pattern: "foo" } });
  });

  test("preserves existing control cases", async () => {
    await checkSeeds({ type: "object", minProperties: 1, propertyNames: { pattern: "^foo" } });
    await checkSeeds({ type: "object", minProperties: 2, propertyNames: { pattern: "^foo.*$" } });
    await checkSeeds({
      type: "object",
      minProperties: 2,
      patternProperties: { "^x-": { type: "string" } },
      additionalProperties: false,
    });
  });

  test("avoids already-present keys when padding", async () => {
    await checkSeeds({
      type: "object",
      required: ["x-"],
      properties: { "x-": { type: "string" } },
      minProperties: 2,
      propertyNames: { pattern: "^x-" },
    });
  });

  test("respects short maxLength when multiple keys exist", async () => {
    await checkSeeds({
      type: "object",
      minProperties: 2,
      propertyNames: { pattern: "^x-", maxLength: 3 },
    });
  });

  test("respects composed propertyNames constraints in allOf", async () => {
    await checkSeeds({
      type: "object",
      minProperties: 3,
      allOf: [
        { propertyNames: { pattern: "^x-" } },
        { propertyNames: { minLength: 4, maxLength: 6 } },
      ],
    });
  });

  test("still throws when propertyNames allows too few keys", async () => {
    await expectTooFewKeys({ type: "object", minProperties: 2, propertyNames: { enum: ["only"] } });
    await expectTooFewKeys({ type: "object", minProperties: 2, propertyNames: { const: "x-" } });
    await expectTooFewKeys({ type: "object", minProperties: 2, propertyNames: { pattern: "^x-$" } });
    await expectTooFewKeys({
      type: "object",
      minProperties: 2,
      propertyNames: { pattern: "^x-", maxLength: 2 },
    });
    await expectTooFewKeys({
      type: "object",
      $defs: { long: { minLength: 3 } },
      minProperties: 2,
      propertyNames: { pattern: "^x-", not: { $ref: "#/$defs/long" } },
    });
    await expectTooFewKeys({
      type: "object",
      minProperties: 2,
      propertyNames: { pattern: "^x-", not: { minLength: 3 } },
    });
    await expectTooFewKeys({
      type: "object",
      minProperties: 2,
      allOf: [
        { propertyNames: { pattern: "^x-" } },
        { propertyNames: { maxLength: 2 } },
      ],
    });
  });
});
