import { describe, test, expect } from "bun:test";
import { generate } from "../../src/index.js";
import { assertValid, assertValidMultipleSeeds } from "../helpers/validate.js";

describe("string pattern generator", () => {
  test("generates matching simple pattern", async () => {
    const schema = { type: "string" as const, pattern: "^[a-z]+$" };
    for (let seed = 1; seed <= 20; seed++) {
      const val = await generate(schema, { seed }) as string;
      expect(val).toMatch(/^[a-z]+$/);
    }
  });

  test("generates matching digit pattern", async () => {
    const schema = { type: "string" as const, pattern: "^\\d{3}-\\d{4}$" };
    for (let seed = 1; seed <= 20; seed++) {
      const val = await generate(schema, { seed }) as string;
      expect(val).toMatch(/^\d{3}-\d{4}$/);
    }
  });

  test("generates matching alternation", async () => {
    const schema = { type: "string" as const, pattern: "^(foo|bar|baz)$" };
    for (let seed = 1; seed <= 20; seed++) {
      const val = await generate(schema, { seed }) as string;
      expect(val).toMatch(/^(foo|bar|baz)$/);
    }
  });

  test("validates across seeds", async () => {
    await assertValidMultipleSeeds(
      { type: "string", pattern: "^[A-Z][a-z]{2,5}$" },
      100,
      generate
    );
  });

  test.each([
    ["^[a-z]+$", 12, 20],
    ["^\\d*$", 30, undefined],
    ["^[a-z]{3,40}$", 25, 30],
    ["^[A-Z]{2}\\d+$", 16, 16],
    ["^(foo|quux)+$", 21, 24],
    ["^([a-z]+-)*[a-z]+$", 40, 50],
    ["^\\w+@\\w+\\.(com|museum)$", 25, 30],
    ["^(a{40}|b+)$", 20, 30],
  ])("keeps %s with minLength %p and maxLength %p", async (pattern, minLength, maxLength) => {
    await assertValidMultipleSeeds({ type: "string", pattern, minLength, maxLength }, 100, generate);
  });

  test.each([
    ["\\.com$", 10],
    ["[0-9]$", 3],
    ["^[a-z]", 3],
    ["foo", 5],
  ])("keeps %s when padding to minLength %p", async (pattern, minLength) => {
    await assertValidMultipleSeeds({ type: "string", pattern, minLength }, 100, generate);
  });

  test.each([
    ["(?i)[a-z]{2}", 5],
    ["(?P<y>[0-9]{4})", 6],
  ])("pads %s to minLength %p when JavaScript can't compile it", async (pattern, minLength) => {
    const schema = {
      type: "object",
      required: ["id", "code"],
      properties: { id: { type: "integer" }, code: { type: "string", pattern, minLength } },
    };
    for (let seed = 0; seed < 100; seed++) {
      const value = await generate(schema, { seed }) as { id: number; code: string };
      expect(Number.isInteger(value.id)).toBe(true);
      expect(value.code.length).toBeGreaterThanOrEqual(minLength);
    }
  });
});

describe("string format generator", () => {
  test("generates valid email", async () => {
    await assertValidMultipleSeeds({ type: "string", format: "email" }, 50, generate);
  });

  test("generates valid date-time", async () => {
    await assertValidMultipleSeeds({ type: "string", format: "date-time" }, 50, generate);
  });

  test("generates valid date", async () => {
    await assertValidMultipleSeeds({ type: "string", format: "date" }, 50, generate);
  });

  test("generates valid time", async () => {
    await assertValidMultipleSeeds({ type: "string", format: "time" }, 50, generate);
  });

  test("generates valid uri", async () => {
    await assertValidMultipleSeeds({ type: "string", format: "uri" }, 50, generate);
  });

  test("generates valid uuid", async () => {
    await assertValidMultipleSeeds({ type: "string", format: "uuid" }, 50, generate);
  });

  test("generates valid ipv4", async () => {
    await assertValidMultipleSeeds({ type: "string", format: "ipv4" }, 50, generate);
  });

  test("generates valid ipv6", async () => {
    await assertValidMultipleSeeds({ type: "string", format: "ipv6" }, 50, generate);
  });

  test("generates valid hostname", async () => {
    await assertValidMultipleSeeds({ type: "string", format: "hostname" }, 50, generate);
  });

  test("generates valid json-pointer", async () => {
    await assertValidMultipleSeeds({ type: "string", format: "json-pointer" }, 50, generate);
  });

  test("duration", async () => {
    const date = /(\d+Y(\d+M(\d+D)?)?|\d+M(\d+D)?|\d+D)/.source;
    const time = /T(\d+H(\d+M(\d+S)?)?|\d+M(\d+S)?|\d+S)/.source;
    const rfc3339 = new RegExp(`^P(${date}(${time})?|${time})$`);
    const schema = { type: "string", format: "duration" } as const;
    for (let seed = 1; seed <= 500; seed++) {
      const val = await generate(schema, { seed });
      assertValid(schema, val);
      expect(val).toMatch(rfc3339);
    }
  });
});
