import { describe, test, expect } from "bun:test";
import { generate } from "../../src/index.js";
import { assertValid, assertValidMultipleSeeds } from "../helpers/validate.js";
import { compilePattern } from "../../src/pattern/regex-gen.js";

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

  test.each([
    // outside a class
    "^a\\tb\\nc\\r\\f\\v\\0$",
    "^\\x41\\u0042\\cJ$",
    "^\\u{1F600}{2}$",
    // inside a class, alone and as range ends
    "^[\\x20-\\x7E]{8}$",
    "^[\\u0041-\\u005A]{8}$",
    "^[\\t\\n]{8}$",
    "^[a\\-z]{8}$",
    "^[\\u{1F600}-\\u{1F64F}]$",
    // identity escapes and incomplete escapes stay literal
    "^\\.\\-\\x$",
  ])("honours the character escapes in %s", async (pattern) => {
    const schema = { type: "string" as const, pattern };
    const regex = compilePattern(pattern);
    for (let seed = 1; seed <= 30; seed++) {
      const val = await generate(schema, { seed }) as string;
      expect(val).toMatch(regex);
    }
  });
});
