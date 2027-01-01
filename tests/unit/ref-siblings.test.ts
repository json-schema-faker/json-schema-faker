import { describe, expect, test } from "bun:test";
import { generate, generateSync, type JsonSchema } from "../../src/index.js";
import { assertValidMultipleSeeds } from "../helpers/validate.js";

const has = (key: string) => ({ properties: { [key]: { const: key } }, required: [key] });
const user = {
  type: "object",
  properties: { id: { type: "integer" }, email: { type: "string", format: "email" } },
  required: ["id"],
};
const role = { properties: { role: { type: "string" } }, required: ["role"] };
const target = "#/$defs/target";

const cases: Array<[string, Record<string, unknown>]> = [
  ["more properties", { $ref: target, ...role, $defs: { target: user } }],
  ["unevaluatedProperties", { $ref: target, ...role, unevaluatedProperties: false, $defs: { target: user } }],
  ["required only", { $ref: target, required: ["email"], $defs: { target: user } }],
  ["a narrower property", { $ref: target, properties: { id: { minimum: 5000 } }, $defs: { target: user } }],
  ["a wider range", { $ref: target, minimum: 0, maximum: 1000, $defs: { target: { type: "integer", minimum: 10, maximum: 20 } } }],
  ["a second allOf", { $ref: target, allOf: [has("a")], $defs: { target: { type: "object", allOf: [has("b")] } } }],
  ["a second anyOf", {
    $ref: target,
    anyOf: [has("a"), has("b")],
    $defs: { target: { type: "object", anyOf: [has("c"), has("d")] } },
  }],
  ["a second contains", {
    $ref: target,
    contains: { const: 1 },
    $defs: { target: { type: "array", items: { type: "integer" }, contains: { const: 2 } } },
  }],
  ["a chain of $ref", { $ref: "#/$defs/outer", ...has("a"), $defs: { outer: { $ref: target, ...has("b") }, target: user } }],
  ["a $ref in allOf", { allOf: [{ $ref: target, ...has("a") }, has("b")], $defs: { target: user } }],
  ["a property that is a $ref in one allOf member", {
    type: "object",
    allOf: [
      { properties: { user: { $ref: target } }, required: ["user"] },
      { properties: { user: { required: ["email"] } } },
    ],
    $defs: { target: user },
  }],
];

describe("keywords next to a $ref", () => {
  for (const [name, schema] of cases) {
    test(`hold together with the target: ${name}`, async () => {
      const before = structuredClone(schema);
      await assertValidMultipleSeeds(schema as JsonSchema, 50, generate);
      await assertValidMultipleSeeds(schema as JsonSchema, 50, async (s, options) => generateSync(s, options));
      expect(schema).toEqual(before);
    });
  }

  test("keep the tuple of a Draft 2019-09 target", async () => {
    const schema = {
      $ref: target,
      minItems: 2,
      $defs: { target: { type: "array", items: [{ const: 1 }, { const: "a" }], additionalItems: false } },
    } as JsonSchema;
    for (let seed = 1; seed <= 20; seed++) {
      expect(await generate(schema, { seed })).toEqual([1, "a"]);
    }
  });

  test("still replace the default of the target", async () => {
    const schema = { $ref: target, default: "b", $defs: { target: { type: "string", default: "a" } } } as JsonSchema;
    expect(await generate(schema, { useDefaultValue: true })).toBe("b");
  });

  test("still decide the type when the target has another one", async () => {
    const schema = { $ref: target, type: "integer", $defs: { target: { type: "string" } } } as JsonSchema;
    expect(await generate(schema, { seed: 1 })).toBeNumber();
  });
});
