import { describe, expect, test } from "bun:test";
import { generate, type JsonSchema } from "../../src/index.js";
import { assertValidMultipleSeeds } from "../helpers/validate.js";

const has = (key: string) => ({ properties: { [key]: { const: key } }, required: [key] });
const eitherOr = [has("b"), has("c")];
const conditional = {
  type: "object",
  properties: { kind: { enum: ["a", "b"] }, value: { type: "string" } },
  required: ["kind"],
  if: { properties: { kind: { const: "a" } } },
  then: { required: ["value"] },
  else: { properties: { value: { maxLength: 0 } } },
};

const cases: Array<[string, Record<string, unknown>]> = [
  ["allOf and anyOf", { type: "object", allOf: [has("a")], anyOf: eitherOr }],
  ["allOf and oneOf", { type: "object", allOf: [has("a")], oneOf: eitherOr }],
  ["anyOf and oneOf", { type: "object", anyOf: [has("a"), has("d")], oneOf: eitherOr }],
  ["allOf, anyOf and oneOf", { type: "object", allOf: [has("e")], anyOf: [has("a"), has("d")], oneOf: eitherOr }],
  ["two anyOf in allOf", { type: "object", allOf: [{ anyOf: [has("a"), has("d")] }, { anyOf: eitherOr }] }],
  ["two oneOf in allOf", { type: "object", allOf: [{ oneOf: [has("a"), has("d")] }, { oneOf: eitherOr }] }],
  ["anyOf in an anyOf branch", { type: "object", anyOf: [{ ...has("a"), anyOf: eitherOr }] }],
  ["anyOf and if", { ...conditional, anyOf: eitherOr }],
  ["oneOf and if", { ...conditional, oneOf: eitherOr }],
  ["allOf, anyOf and if", { ...conditional, allOf: [has("a")], anyOf: eitherOr }],
  ["if in an anyOf branch", { anyOf: [conditional, { type: "null" }] }],
  ["if in a oneOf branch", { oneOf: [conditional, { type: "null" }] }],
];

describe("composition keywords next to each other", () => {
  for (const [name, schema] of cases) {
    test(name, async () => {
      await assertValidMultipleSeeds(schema as JsonSchema, 50, generate);
    });
  }

  test("never picks a false branch", async () => {
    for (const keyword of ["anyOf", "oneOf"]) {
      await assertValidMultipleSeeds({ type: "object", [keyword]: [false, has("b")] } as JsonSchema, 50, generate);
      await assertValidMultipleSeeds({ type: "object", allOf: [has("a")], [keyword]: [false, has("b")] } as JsonSchema, 50, generate);
      await expect(generate({ allOf: [has("a")], [keyword]: [false] } as JsonSchema)).rejects.toThrow("'false' schema");
    }
  });

  test("uses every branch of an anyOf next to an allOf", async () => {
    const schema = { type: "object", allOf: [has("a")], anyOf: eitherOr } as JsonSchema;
    const keys = new Set<string>();
    for (let seed = 1; seed <= 50; seed++) {
      keys.add(Object.keys(await generate(schema, { seed }) as object).sort().join());
    }
    expect([...keys].sort()).toEqual(["a,b", "a,c"]);
  });
});
