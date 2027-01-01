import { describe, test, expect } from "bun:test";
import { generate, generateSync, type JsonSchema } from "../../src/index.js";
import { assertValid, assertValidMultipleSeeds } from "../helpers/validate.js";

describe("null generator", () => {
  test("generates null", async () => {
    expect(await generate({ type: "null" })).toBe(null);
  });

  test("validates", async () => {
    assertValid({ type: "null" }, await generate({ type: "null" }));
  });
});

describe("boolean generator", () => {
  test("generates boolean", async () => {
    const val = await generate({ type: "boolean" });
    expect(typeof val).toBe("boolean");
  });

  test("validates across seeds", async () => {
    await assertValidMultipleSeeds({ type: "boolean" }, 50, generate);
  });
});

describe("number generator", () => {
  test("generates number", async () => {
    const val = await generate({ type: "number" });
    expect(typeof val).toBe("number");
  });

  test("respects minimum/maximum", async () => {
    const schema = { type: "number" as const, minimum: 10, maximum: 20 };
    for (let seed = 1; seed <= 50; seed++) {
      const val = await generate(schema, { seed }) as number;
      expect(val).toBeGreaterThanOrEqual(10);
      expect(val).toBeLessThanOrEqual(20);
    }
  });

  test("respects exclusiveMinimum/exclusiveMaximum", async () => {
    const schema = { type: "number" as const, exclusiveMinimum: 0, exclusiveMaximum: 1 };
    for (let seed = 1; seed <= 50; seed++) {
      const val = await generate(schema, { seed }) as number;
      expect(val).toBeGreaterThan(0);
      expect(val).toBeLessThan(1);
    }
  });

  test("respects multipleOf", async () => {
    const schema = { type: "number" as const, multipleOf: 5, minimum: 0, maximum: 100 };
    for (let seed = 1; seed <= 50; seed++) {
      const val = await generate(schema, { seed }) as number;
      expect(val % 5).toBe(0);
    }
  });

  test("validates across seeds", async () => {
    await assertValidMultipleSeeds(
      { type: "number", minimum: -50, maximum: 50, multipleOf: 0.5 },
      100,
      generate
    );
  });
});

describe("integer generator", () => {
  test("generates integer", async () => {
    const val = await generate({ type: "integer" });
    expect(Number.isInteger(val)).toBe(true);
  });

  test("preserves autoIncrement sequences across array items", async () => {
    const val = await generate({
      type: "array",
      minItems: 3,
      maxItems: 3,
      items: {
        type: "object",
        properties: {
          id: {
            type: "integer",
            autoIncrement: true,
            initialOffset: 100001,
          },
        },
        required: ["id"],
      },
    }) as Array<{ id: number }>;

    expect(val).toEqual([
      { id: 100001 },
      { id: 100002 },
      { id: 100003 },
    ]);
  });

  test("keeps autoIncrement counters independent for digit-only property names", async () => {
    const val = await generate({
      type: "array",
      minItems: 3,
      maxItems: 3,
      items: {
        type: "object",
        properties: {
          "0": { type: "integer", autoIncrement: true },
          "1": { type: "integer", autoIncrement: true },
        },
        required: ["0", "1"],
      },
    }) as Array<{ "0": number; "1": number }>;

    expect(val).toEqual([
      { "0": 1, "1": 1 },
      { "0": 2, "1": 2 },
      { "0": 3, "1": 3 },
    ]);
  });

  test("keeps autoIncrement counters independent for slash-containing property names", async () => {
    const val = await generate({
      type: "array",
      minItems: 3,
      maxItems: 3,
      items: {
        type: "object",
        properties: {
          a: { type: "integer", autoIncrement: true },
          "a/": { type: "integer", autoIncrement: true },
        },
        required: ["a", "a/"],
      },
    }) as Array<{ a: number; "a/": number }>;

    expect(val).toEqual([
      { a: 1, "a/": 1 },
      { a: 2, "a/": 2 },
      { a: 3, "a/": 3 },
    ]);
  });

  test("respects bounds", async () => {
    const schema = { type: "integer" as const, minimum: 1, maximum: 10 };
    for (let seed = 1; seed <= 50; seed++) {
      const val = await generate(schema, { seed }) as number;
      expect(val).toBeGreaterThanOrEqual(1);
      expect(val).toBeLessThanOrEqual(10);
      expect(Number.isInteger(val)).toBe(true);
    }
  });

  test("validates across seeds", async () => {
    await assertValidMultipleSeeds(
      { type: "integer", minimum: 0, maximum: 1000 },
      100,
      generate
    );
  });
});

describe("numbers with only one bound", () => {
  const bounds = [
    { minimum: 5000 },
    { minimum: 1682899200000 },
    { exclusiveMinimum: 1000 },
    { maximum: -5000 },
    { exclusiveMaximum: -1000 },
    { maximum: -5000, multipleOf: 10 },
  ];

  for (const type of ["number", "integer"] as const) {
    for (const bound of bounds) {
      test(`${type} respects ${JSON.stringify(bound)}`, async () => {
        const schema = { type, ...bound };
        const values = new Set<unknown>();
        for (let seed = 1; seed <= 50; seed++) {
          const val = await generate(schema, { seed });
          assertValid(schema, val);
          assertValid(schema, generateSync(schema, { seed }));
          values.add(val);
        }
        expect(values.size).toBeGreaterThan(1);
      });
    }
  }

  test("keeps valid values valid with a fractional multipleOf", async () => {
    await assertValidMultipleSeeds({ type: "number", minimum: 5000, multipleOf: 0.01 }, 50, generate);
    await assertValidMultipleSeeds({ type: "number", maximum: -1000, multipleOf: 0.01 }, 50, generate);
    await assertValidMultipleSeeds({ type: "integer", minimum: 5000, multipleOf: 0.5 }, 50, generate);
  });

  test("keeps the default range when the bound is inside it", async () => {
    for (let seed = 1; seed <= 50; seed++) {
      const val = await generate({ type: "integer", minimum: 900 }, { seed }) as number;
      expect(val).toBeGreaterThanOrEqual(900);
      expect(val).toBeLessThanOrEqual(1000);
    }
  });
});

describe("floating point numbers", () => {
  const schemas: JsonSchema[] = [
    { type: "number", multipleOf: 0.1 },
    { type: "number", multipleOf: 0.01, minimum: -2, maximum: 6 },
    { type: "number", multipleOf: 0.7, minimum: 0, maximum: 1000 },
    { type: "number", multipleOf: 1e-7, minimum: 0, maximum: 1 },
    { type: "number", multipleOf: 0.1, minimum: 1.1, maximum: 1.1 },
    { type: "number", multipleOf: 0.7, minimum: 999.5 },
    { type: "number", multipleOf: 0.7, minimum: 1000000 },
    { type: "number", multipleOf: 0.1, exclusiveMinimum: 0.4, exclusiveMaximum: 0.6 },
    { type: "number", multipleOf: 3, maximum: -1000 },
    { type: "number", multipleOf: 3, minimum: 1000 },
    { type: "number", exclusiveMinimum: 1000, exclusiveMaximum: 1000.0000000000005 },
    { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1e-20 },
  ];

  for (const schema of schemas) {
    test(`is valid for ${JSON.stringify(schema)}`, async () => {
      await assertValidMultipleSeeds(schema, 200, generate);
    });
  }

  test("has no more decimals than multipleOf", async () => {
    for (let seed = 1; seed <= 200; seed++) {
      expect(String(await generate({ type: "number", multipleOf: 0.01 }, { seed }))).toMatch(/^-?\d+(\.\d{1,2})?$/);
    }
  });
});

describe("numbers with an inclusive and an exclusive bound on the same side", () => {
  const schemas: JsonSchema[] = [
    { type: "integer", minimum: 6000, exclusiveMinimum: 5000 },
    { type: "integer", minimum: 5000, exclusiveMinimum: 6000 },
    { type: "integer", maximum: 10, exclusiveMaximum: 500 },
    { type: "integer", maximum: 500, exclusiveMaximum: 10 },
    { type: "integer", minimum: 5, exclusiveMinimum: 5, maximum: 7, exclusiveMaximum: 7 },
    { type: "number", minimum: 50, exclusiveMinimum: 0, maximum: 100 },
    { type: "integer", minimum: 50, exclusiveMinimum: 0, maximum: 100, multipleOf: 5 },
    { type: "integer", allOf: [{ minimum: 50 }, { exclusiveMinimum: 0 }], maximum: 100 },
  ];

  for (const schema of schemas) {
    test(`uses the stricter bound of ${JSON.stringify(schema)}`, async () => {
      for (let seed = 1; seed <= 50; seed++) {
        assertValid(schema, await generate(schema, { seed }));
        assertValid(schema, generateSync(schema, { seed }));
      }
    });
  }
});

describe("string generator", () => {
  test("generates string", async () => {
    const val = await generate({ type: "string" });
    expect(typeof val).toBe("string");
  });

  test("respects minLength/maxLength", async () => {
    const schema = { type: "string" as const, minLength: 5, maxLength: 10 };
    for (let seed = 1; seed <= 50; seed++) {
      const val = await generate(schema, { seed }) as string;
      expect(val.length).toBeGreaterThanOrEqual(5);
      expect(val.length).toBeLessThanOrEqual(10);
    }
  });

  test("validates across seeds", async () => {
    await assertValidMultipleSeeds(
      { type: "string", minLength: 3, maxLength: 20 },
      100,
      generate
    );
  });
});

describe("enum/const generator", () => {
  test("generates const value", async () => {
    expect(await generate({ const: 42 })).toBe(42);
  });

  test("prefers default over enum when useDefaultValue is enabled", async () => {
    const val = await generate({
      type: "string",
      enum: ["h1", "h2", "h3"],
      default: "h2",
    }, {
      useDefaultValue: true,
    });

    expect(val).toBe("h2");
  });

  test("keeps supplementary Unicode characters within enum maxLength", async () => {
    const schema: JsonSchema = { type: "string", enum: ["😀", "ab"], maxLength: 1 };
    const value = await generate(schema, { seed: 1 });
    expect(value).toBe("😀");
    assertValid(schema, value);
  });

  test("filters enum values shorter than minLength in Unicode code points", () => {
    const schema: JsonSchema = { type: "string", enum: ["😀", "ab"], minLength: 2 };
    for (let seed = 1; seed <= 10; seed++) {
      const value = generateSync(schema, { seed });
      expect(value).toBe("ab");
      assertValid(schema, value);
    }
  });

  test("applies pattern only to string enum values", async () => {
    const pattern = "^[A-Z]+$";
    const schema: JsonSchema = { type: "string", enum: ["PAID", "draft"], pattern };
    assertValid(schema, await generate(schema, { seed: 1 }));
    expect(generateSync({ enum: [null, "draft"], pattern }, { seed: 1 })).toBeNull();
  });

  test("skips unsupported enum patterns and keeps other constraints", async () => {
    const pattern = "(?i)^x";
    const schema: JsonSchema = { type: "string", enum: ["x1", "X2"] };
    const options = { seed: 1 };
    expect(await generate({ ...schema, pattern }, options)).toBe(await generate(schema, options));
    expect(generateSync({ enum: [2, 1], minimum: 2, pattern }, options)).toBe(2);
  });

  test("reports the pattern when it excludes every enum value", () => {
    expect(() => generateSync({ enum: ["draft"], pattern: "^[A-Z]+$" }))
      .toThrow("pattern: ^[A-Z]+$");
  });

  test("picks from enum", async () => {
    const schema = { enum: [1, "two", null, true] };
    for (let seed = 1; seed <= 50; seed++) {
      const val = await generate(schema, { seed });
      expect([1, "two", null, true]).toContain(val as any);
    }
  });

  test("validates across seeds", async () => {
    await assertValidMultipleSeeds({ enum: ["a", "b", "c"] }, 100, generate);
  });

  test("enforces both inclusive and exclusive numeric bounds on the same side", async () => {
    const schemas: JsonSchema[] = [
      { enum: [6, 12], minimum: 10, exclusiveMinimum: 5 },
      { enum: [6, 12], minimum: 5, exclusiveMinimum: 10 },
      { enum: [5, 15], maximum: 10, exclusiveMaximum: 20 },
      { enum: [5, 15], maximum: 20, exclusiveMaximum: 10 },
      { enum: [10, 60], minimum: 50, exclusiveMinimum: 0, maximum: 100 },
    ];

    for (const schema of schemas) {
      for (let seed = 1; seed <= 50; seed++) {
        assertValid(schema, await generate(schema, { seed }));
        assertValid(schema, generateSync(schema, { seed }));
      }
    }

    await expect(
      generate({ enum: [6], minimum: 10, exclusiveMinimum: 5 })
    ).rejects.toThrow("enum values conflict with constraints");
    await expect(
      generate({ enum: [15], maximum: 10, exclusiveMaximum: 20 })
    ).rejects.toThrow("enum values conflict with constraints");
  });

  describe("github issues", () => {
    test("issue #728: invalid enums when using refs multiple times", async () => {
      const schema = {
        type: "object",
        properties: {
          prop1: { $ref: "#/$defs/EnumType", description: "My prop1 description." },
          prop2: { $ref: "#/$defs/PropType", description: "My prop2 description." },
          prop3: { $ref: "#/$defs/EnumType", description: "My prop3 description." },
          prop4: { $ref: "#/$defs/PropType", description: "My prop4 description." },
        },
        required: ["prop1", "prop2", "prop3", "prop4"],
        additionalProperties: false,
        $defs: {
          EnumType: { type: "string", enum: ["Value1", "Value2"], description: "My enum description." },
          PropType: {
            type: "object",
            properties: { subProp: { $ref: "#/$defs/EnumType", description: "Sub Prop Description" } },
            additionalProperties: false,
          },
        },
      };

      const val = await generate(schema as any, { alwaysFakeOptionals: true });
      expect(val).toHaveProperty("prop1");
      expect(val).toHaveProperty("prop2");
      expect(val).toHaveProperty("prop3");
      expect(val).toHaveProperty("prop4");

      assertValid(schema as any, val);
    });
  });
});
