import { describe, test, expect } from "bun:test";
import { generate, generateSync } from "../../src/index.js";
import { compilePattern } from "../../src/pattern/regex-gen.js";
import { assertValid } from "../helpers/validate.js";

/**
 * Bun tests for issues that cannot be easily expressed as JSON schema fixtures.
 * These document known bugs and edge cases for later investigation.
 */

describe("Issue #739 - Generate hangs with strict patternProperties", () => {
  test("should not hang when patternProperties limits possible unique keys", async () => {
    // Schema with only 3 possible valid property names (A, B, C)
    const schema = {
      type: "object",
      patternProperties: {
        "^[ABC]": { type: "string" },
      },
    };

    // Use a timeout to detect hangs — if this resolves we're good
    const result = await Promise.race([
      generate(schema),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Timed out: generate() hung for >2s")), 2000)
      ),
    ]);

    expect(result).toBeDefined();
    expect(typeof result).toBe("object");
  });
});

describe("Issue #588 - optionalsProbability + maxItems can produce oversized arrays", () => {
  test("should not produce arrays larger than maxItems when optionalsProbability is set and minItems is undefined", async () => {
    // When minItems is undefined, random.number() may return a large negative number
    // which Math.abs() turns into a large positive — violating maxItems.
    const schema = {
      type: "array",
      items: { type: "string" },
      maxItems: 3,
    };

    const options = { optionalsProbability: 0.5 };

    // Run multiple times to catch probabilistic failure
    for (let i = 0; i < 20; i++) {
      const result = await generate(schema, options);
      expect(Array.isArray(result)).toBe(true);
      expect((result as unknown[]).length).toBeLessThanOrEqual(3);
    }
  });
});

describe("Issue #853 - Deeply nested required properties ignored", () => {
  test("should generate required properties even at maxDepth boundary", async () => {
    // This schema has 5 levels of nesting (matching the default maxDepth of 5)
    // The innermost objects should still have their required 'name' and 'code' properties
    const schema = {
      type: "object",
      required: ["transactionReport"],
      additionalProperties: false,
      properties: {
        transactionReport: {
          type: "object",
          required: ["data"],
          additionalProperties: false,
          properties: {
            data: {
              type: "array",
              items: {
                type: "object",
                required: ["id", "items"],
                additionalProperties: false,
                properties: {
                  id: { type: "integer", minimum: 1 },
                  items: {
                    type: "array",
                    items: {
                      type: "object",
                      required: ["name", "code"],
                      additionalProperties: false,
                      properties: {
                        code: { type: "string" },
                        name: { type: "string" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };

    const result = await generate(schema, { minItems: 1, seed: 1 }) as {
      transactionReport: {
        data: Array<{
          id: number;
          items: Array<{ name: string; code: string }>;
        }>;
      };
    };

    // Verify structure
    expect(result.transactionReport).toBeDefined();
    expect(result.transactionReport.data).toBeDefined();
    expect(Array.isArray(result.transactionReport.data)).toBe(true);
    expect(result.transactionReport.data.length).toBeGreaterThan(0);

    // Verify deeply nested required properties exist
    for (const dataItem of result.transactionReport.data) {
      expect(dataItem.id).toBeDefined();
      expect(dataItem.items).toBeDefined();
      expect(Array.isArray(dataItem.items)).toBe(true);

      for (const item of dataItem.items) {
        // These are the critical assertions - previously these would be empty objects {}
        expect(item).toHaveProperty("name");
        expect(item).toHaveProperty("code");
        expect(typeof item.name).toBe("string");
        expect(typeof item.code).toBe("string");
      }
    }
  });

  test("should use const/default/enum values when available at maxDepth", async () => {
    // Set maxDepth=3 to force the innermost object to be generated at maxDepth
    // This tests that our stub value generation uses const/default/enum when available
    // Depth counting: root(0) -> level1(1) -> level2(2) -> level3(3=maxDepth)
    const schema = {
      type: "object",
      required: ["level1"],
      properties: {
        level1: {
          type: "object",
          required: ["level2"],
          properties: {
            level2: {
              type: "object",
              required: ["level3"],
              properties: {
                level3: {
                  type: "object",
                  required: ["constProp", "defaultProp", "enumProp"],
                  properties: {
                    constProp: { const: "constant-value" },
                    defaultProp: { type: "string", default: "default-value" },
                    enumProp: { enum: ["enum-val-1", "enum-val-2"] },
                  },
                },
              },
            },
          },
        },
      },
    };

    // At maxDepth=3, level3's properties are generated using stub values
    const result = await generate(schema, { maxDepth: 3, seed: 1 }) as any;

    const level3 = result?.level1?.level2?.level3;
    expect(level3).toBeDefined();
    expect(level3.constProp).toBe("constant-value");
    expect(level3.defaultProp).toBe("default-value");
    expect(level3.enumProp).toBe("enum-val-1"); // First enum value used as stub
  });
});

describe("Issue #866 - Unresolved $ref with arbitrary JSON pointer paths", () => {
  test("resolves $ref pointing to #/definitions/… (draft-07 style)", async () => {
    const schema = {
      $schema: "http://json-schema.org/draft-07/schema#",
      definitions: {
        Settings: {
          type: "object",
          required: ["currency"],
          properties: {
            currency: {
              type: "object",
              required: ["currency_code"],
              properties: {
                currency_code: { type: "string", default: "USD" },
                formatted: { type: "string", pattern: "^\\$?[0-9,]+(\\.[0-9]{2})?$" },
              },
            },
          },
        },
      },
      type: "object",
      required: ["settings"],
      properties: {
        id: { type: "string" },
        settings: { $ref: "#/definitions/Settings" },
        title: { type: "string" },
      },
    };

    const result = await generate(schema as any, { seed: 1 }) as any;
    expect(result.settings).toBeDefined();
    expect(result.settings.currency).toBeDefined();
    expect(typeof result.settings.currency.currency_code).toBe("string");
  });

  test("resolves $ref with any arbitrary JSON pointer path against the root schema", async () => {
    const schema = {
      "x-custom-types": {
        MyString: { type: "string", minLength: 3 },
      },
      type: "object",
      required: ["value"],
      properties: {
        value: { $ref: "#/x-custom-types/MyString" },
      },
    };

    const result = await generate(schema as any, { seed: 1 }) as any;
    expect(typeof result.value).toBe("string");
    expect(result.value.length).toBeGreaterThanOrEqual(3);
  });

  test('bare "#/" ref throws rather than silently self-referencing', async () => {
    const schema = {
      type: "object",
      required: ["value"],
      properties: {
        value: { $ref: "#/" },
      },
    };
    await expect(generate(schema as any, { seed: 1 })).rejects.toThrow("Unresolved $ref: #/");
  });
});

async function expectValidAcrossSeeds(schema: any, options: Record<string, unknown> = {}, seeds = 30): Promise<unknown[]> {
  const values: unknown[] = [];
  for (let seed = 1; seed <= seeds; seed++) {
    for (const value of [await generate(schema, { ...options, seed }), generateSync(schema, { ...options, seed })]) {
      assertValid(schema, value);
      values.push(value);
    }
  }
  return values;
}

describe("Issue #885 - minProperties with additionalProperties: false", () => {
  test("backfills from unselected optional properties", async () => {
    const schema = {
      type: "object",
      properties: { a: { type: "string" } },
      additionalProperties: false,
      minProperties: 1,
    };
    await expectValidAcrossSeeds(schema);
  });

  test("prefers defined properties over invented keys when additionalProperties is allowed", async () => {
    const schema = {
      type: "object",
      properties: { a: { type: "string" }, b: { type: "integer" } },
      minProperties: 2,
    };
    for (const value of await expectValidAcrossSeeds(schema)) {
      expect(Object.keys(value as object).sort()).toEqual(["a", "b"]);
    }
  });

  test("applies dependencies of backfilled properties", async () => {
    const schema = {
      type: "object",
      properties: { a: { type: "string" }, b: { type: "string" }, c: { type: "string" } },
      dependentRequired: { a: ["b"], b: ["a"] },
      dependentSchemas: { c: { required: ["a"] } },
      minProperties: 1,
    };
    await expectValidAcrossSeeds(schema, { optionalsProbability: 0 });
  });

  test("never backfills a property a dependency forbids", async () => {
    const schema = {
      type: "object",
      properties: { a: { type: "string" }, b: { type: "string" } },
      required: ["a"],
      dependentSchemas: { a: { not: { required: ["b"] } } },
      minProperties: 2,
    };
    for (const value of await expectValidAcrossSeeds(schema)) {
      expect(value).not.toHaveProperty("b");
    }
  });
});

describe("Issue #886 - contains items ignore the items schema", () => {
  test("contains items satisfy items", async () => {
    const schema = { type: "array", items: { type: "integer" }, contains: { minimum: 100 } };
    await expectValidAcrossSeeds(schema);
  });

  test("contains items satisfy items given as a $ref", async () => {
    const schema = {
      type: "array",
      $defs: { int: { type: "integer" } },
      items: { $ref: "#/$defs/int" },
      contains: { minimum: 100 },
    };
    await expectValidAcrossSeeds(schema);
  });

  test("every contains from allOf satisfies items", async () => {
    const schema = {
      type: "array",
      items: { type: "integer" },
      allOf: [{ contains: { minimum: 100 } }, { contains: { maximum: -100 } }],
    };
    await expectValidAcrossSeeds(schema);
  });

  test("contains keeps keywords that merging would drop", async () => {
    const schema = {
      type: "array",
      items: { type: "integer" },
      contains: { type: "integer", minimum: 0, maximum: 1, not: { const: 0 } },
    };
    await expectValidAcrossSeeds(schema, { optionalsProbability: 0 });
  });
});

describe("Issue #887 - not.type with an array type", () => {
  test("excludes the forbidden type from the schema's own types", async () => {
    const schema = { type: ["string", "number"], not: { type: "string" } };
    for (const value of await expectValidAcrossSeeds(schema)) {
      expect(typeof value).toBe("number");
    }
  });

  test("excluding number also excludes integer", async () => {
    const schema = { type: ["integer", "boolean"], not: { type: "number" } };
    for (const value of await expectValidAcrossSeeds(schema)) {
      expect(typeof value).toBe("boolean");
    }
  });

  test("generates when not has keywords besides type", async () => {
    const schema = { type: "string", maxLength: 2, not: { type: "string", minLength: 3 } };
    await expectValidAcrossSeeds(schema);
  });

  test("throws when every type is excluded", async () => {
    const schema = { type: "string", not: { type: "string" } };
    await expect(generate(schema as any, { seed: 1 })).rejects.toThrow("Cannot generate value for 'not");
    expect(() => generateSync(schema as any, { seed: 1 })).toThrow("Cannot generate value for 'not");
  });
});

describe("Issue #888 - propertyNames for generated keys", () => {
  test("generated keys match propertyNames.pattern", async () => {
    const schema = { type: "object", propertyNames: { pattern: "^[a-z]+$" }, minProperties: 1 };
    await expectValidAcrossSeeds(schema);
  });

  test("generated keys come from propertyNames.enum", async () => {
    const schema = { type: "object", propertyNames: { enum: ["x", "y", "z"] }, minProperties: 2 };
    await expectValidAcrossSeeds(schema);
  });

  test("propertyNames: false never invents keys", async () => {
    const schema = { type: "object", propertyNames: false, minProperties: 1 };
    await expect(generate(schema as any, { seed: 1 })).rejects.toThrow();
  });
});

describe("Issue #888 - generated keys that match other keywords", () => {
  test("a generated key matching patternProperties gets a value for that pattern", async () => {
    const schema = {
      type: "object",
      propertyNames: { enum: ["n1", "n2", "s1"] },
      patternProperties: { "^n": { type: "integer" } },
      additionalProperties: { type: "string" },
      minProperties: 3,
    };
    await expectValidAcrossSeeds(schema);
  });

  test("a generated key never revives an impossible defined property", async () => {
    const schema = {
      type: "object",
      properties: { banned: false },
      propertyNames: { enum: ["banned", "ok1", "ok2"] },
      minProperties: 2,
    };
    for (const value of await expectValidAcrossSeeds(schema)) {
      expect(value).not.toHaveProperty("banned");
    }
  });

  test("a generated key never matches a false patternProperties entry", async () => {
    const schema = {
      type: "object",
      propertyNames: { enum: ["xa", "xb", "y", "z"] },
      patternProperties: { "^x": false },
      minProperties: 2,
    };
    for (const value of await expectValidAcrossSeeds(schema)) {
      expect(Object.keys(value as object).some((key) => key.startsWith("x"))).toBe(false);
    }
  });

  test("names propertyNames when it allows too few keys", async () => {
    const schema = { type: "object", propertyNames: { enum: ["x"] }, minProperties: 2 };
    await expect(generate(schema as any, { seed: 1 })).rejects.toThrow("propertyNames allows too few keys");
  });
});

describe("Issue #890 - minProperties backfill with non-letter patternProperties", () => {
  test("generates digit-only keys for ^\\d+$ with additionalProperties: false", async () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      minProperties: 1,
      patternProperties: { "^\\d+$": { type: "string" } },
    };
    await expectValidAcrossSeeds(schema);
  });

  test("generates multiple keys for non-letter patterns", async () => {
    const digitSchema = {
      type: "object",
      additionalProperties: false,
      minProperties: 3,
      patternProperties: { "^\\d+$": { type: "integer" } },
    };
    await expectValidAcrossSeeds(digitSchema);

    const formattedSchema = {
      type: "object",
      additionalProperties: false,
      minProperties: 3,
      patternProperties: { "^[A-Z]{2}-\\d{3}$": { type: "string" } },
    };
    await expectValidAcrossSeeds(formattedSchema);
  });

  test("generates multiple distinct keys for unanchored prefix and suffix patterns", async () => {
    const prefixSchema = {
      type: "object",
      additionalProperties: false,
      minProperties: 3,
      patternProperties: { "^s_": { type: "string" } },
    };
    await expectValidAcrossSeeds(prefixSchema);

    const suffixSchema = {
      type: "object",
      additionalProperties: false,
      minProperties: 3,
      patternProperties: { "rid$": { type: "string" } },
    };
    await expectValidAcrossSeeds(suffixSchema);
  });

  test("allows empty string key when pattern matches ^$", async () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      minProperties: 1,
      patternProperties: { "^$": { type: "string" } },
    };
    for (const value of await expectValidAcrossSeeds(schema)) {
      expect(Object.keys(value as object)).toEqual([""]);
    }
  });

  test("skips keys matching a false patternProperties entry and merges overlapping patterns", async () => {
    const withFalse = {
      type: "object",
      additionalProperties: false,
      minProperties: 2,
      patternProperties: {
        "^0": false,
        "^\\d+$": { type: "string" },
      },
    };
    await expectValidAcrossSeeds(withFalse);

    const overlapping = {
      type: "object",
      additionalProperties: false,
      minProperties: 2,
      patternProperties: {
        "^\\d+$": { type: "integer", minimum: 10 },
        "^\\d{2,}$": { maximum: 20 },
      },
    };
    await expectValidAcrossSeeds(overlapping);
  });

  test("still throws when anchored patternProperties allows fewer keys than minProperties", async () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      minProperties: 2,
      patternProperties: { "^only$": { type: "string" } },
    };
    await expect(generate(schema as any, { seed: 1 })).rejects.toThrow("additionalProperties is false");
    expect(() => generateSync(schema as any, { seed: 1 })).toThrow("additionalProperties is false");
  });
});

describe("Issue #892 - Unicode property escapes in patterns", () => {
  test("generates Unicode letters for a string pattern with \\p{L}", async () => {
    await expectValidAcrossSeeds({ type: "string", pattern: "^\\p{L}+$" });
  });

  test("generates valid keys for patternProperties with \\p{L}", async () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      minProperties: 3,
      patternProperties: { "^\\p{L}+$": { type: "string" } },
    };
    await expectValidAcrossSeeds(schema);
  });

  test("supports common Unicode property classes and their negations", async () => {
    for (const pattern of ["^\\p{Lu}+$", "^\\p{Ll}+$", "^\\p{N}+$", "^\\P{L}+$"]) {
      await expectValidAcrossSeeds({ type: "string", pattern }, {}, 10);
    }
  });

  test("compiles patterns with the u flag and falls back for u-invalid patterns", () => {
    expect(compilePattern("^\\p{L}+$").flags).toContain("u");
    expect(compilePattern("^\\p{L}+$").test("abcÉ")).toBe(true);
    expect(compilePattern("^\\p{L}+$").test("p{L}}}}")).toBe(false);

    const fallback = compilePattern("^\\-a+$");
    expect(fallback.flags).not.toContain("u");
    expect(fallback.test("-aaa")).toBe(true);
  });

  test("still generates keys for patterns that are only valid without the u flag", () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      minProperties: 2,
      patternProperties: { "^\\-a+$": { type: "string" } },
    };
    for (let seed = 1; seed <= 5; seed++) {
      const value = generateSync(schema as any, { seed }) as Record<string, unknown>;
      const keys = Object.keys(value);
      expect(keys.length).toBeGreaterThanOrEqual(2);
      for (const key of keys) {
        expect(key).toMatch(/^\-a+$/);
      }
    }
  });

  test("treats \\p without braces as literal text, not a property escape", () => {
    // `\pL` is a SyntaxError with the `u` flag; compilePattern() falls back
    // to no flags where it means the literal text `pL`, and generation must
    // agree with that instead of treating `L` as a one-letter property.
    for (const pattern of ["^\\pa$", "^\\pL+$", "^\\p$", "^a\\p$", "^\\p{$"]) {
      for (let seed = 1; seed <= 5; seed++) {
        const value = generateSync({ type: "string", pattern } as any, { seed }) as string;
        expect(compilePattern(pattern).test(value)).toBe(true);
      }
    }
    expect(generateSync({ type: "string", pattern: "^\\pa$" } as any, { seed: 1 })).toBe("pa");
    expect(generateSync({ type: "string", pattern: "^\\p$" } as any, { seed: 1 })).toBe("p");
  });

  test("generates valid output for a standalone \\P{ASCII}", async () => {
    // The complement of ASCII over the printable pool is empty of valid
    // candidates, so the negated escape must emit its complement directly
    // instead of falling back to an ASCII letter.
    await expectValidAcrossSeeds({ type: "string", pattern: "^\\P{ASCII}+$" }, {}, 10);
  });

  test("keeps generation in sync with the fallback regex for u-invalid patterns", () => {
    // `\-` is not valid with the `u` flag, so compilePattern() falls back
    // and `\p{L}` means literal text there; generated output must match.
    const pattern = "^\\-\\p{L}$";
    const value = generateSync({ type: "string", pattern } as any, { seed: 1 }) as string;
    expect(value).toBe("-p{L}");
    expect(compilePattern(pattern).test(value)).toBe(true);
  });

  test("supports Unicode property escapes inside character classes", async () => {
    for (const pattern of ["^[\\p{L}]+$", "^[^\\p{L}]+$", "^[\\P{L}\\d]+$"]) {
      await expectValidAcrossSeeds({ type: "string", pattern }, {}, 10);
    }
  });

  test("finds characters outside the candidate pool via the BMP scan", async () => {
    // No control characters are in the candidate pool, and Join_Control is
    // only represented by its two joiner characters.
    await expectValidAcrossSeeds({ type: "string", pattern: "^\\p{Cc}$" }, {}, 10);
    await expectValidAcrossSeeds({ type: "string", pattern: "^\\p{Join_Control}$" }, {}, 10);
  });

  test("throws for unsupported Unicode property escapes", () => {
    expect(() =>
      generateSync({ type: "string", pattern: "^\\p{NotAProperty}$" } as any, { seed: 1 })
    ).toThrow('Unsupported Unicode property escape "\\p{NotAProperty}"');
    // Emoji modifiers exist only above the BMP, so neither the candidate
    // pool nor the BMP scan can supply a character for this property.
    expect(() =>
      generateSync({ type: "string", pattern: "^\\p{Emoji_Modifier}$" } as any, { seed: 1 })
    ).toThrow('Unsupported Unicode property escape "\\p{Emoji_Modifier}"');
  });
});
