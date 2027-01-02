import { describe, expect, test } from "bun:test";
import { generate, generateSync, type JsonSchema } from "../../src/index.js";
import { assertValidMultipleSeeds } from "../helpers/validate.js";

const target = { $anchor: "target", const: "target" };
const even = { $anchor: "even", type: "integer", minimum: 2, maximum: 40, multipleOf: 2 };

const schemaKeywords = [
  "additionalItems", "additionalProperties", "contains", "contentSchema", "else", "if", "items", "not",
  "propertyNames", "then", "unevaluatedItems", "unevaluatedProperties",
];
const arrayKeywords = ["allOf", "anyOf", "items", "oneOf", "prefixItems"];
const mapKeywords = ["$defs", "definitions", "dependencies", "dependentSchemas", "patternProperties", "properties"];
const locations: Array<[string, Record<string, unknown>]> = [
  ...schemaKeywords.map((key): [string, Record<string, unknown>] => [key, { [key]: target }]),
  ...arrayKeywords.map((key): [string, Record<string, unknown>] => [`an array in ${key}`, { [key]: [{}, target] }]),
  ...mapKeywords.map((key): [string, Record<string, unknown>] => [key, { [key]: { a: target } }]),
];

const otherId = "https://example.com/other";
const rootAnchor = { $anchor: "name", const: "root" };
const usesName = { type: "object", properties: { v: { $ref: "#name" } }, required: ["v"] };
const declaresName: Array<[string, Record<string, unknown>]> = [
  ["$anchor", { $defs: { a: { $anchor: "name", const: "other" } } }],
  ["$dynamicAnchor", { $defs: { a: { $dynamicAnchor: "name", const: "other" } } }],
  ["a draft-07 $id", { definitions: { a: { $id: "#name", const: "other" } } }],
];

describe("$ref to an $anchor in the same document", () => {
  for (const [name, schema] of locations) {
    test(`finds an anchor in ${name}`, async () => {
      expect(await generate({ $ref: "#target", $defs: { outer: schema } } as JsonSchema)).toBe("target");
    });
  }

  const valid: Array<[string, Record<string, unknown>]> = [
    ["a property", { type: "object", properties: { n: { $ref: "#even" } }, required: ["n"], $defs: { even } }],
    ["keywords next to the $ref", { $ref: "#even", minimum: 30, $defs: { even } }],
  ];
  for (const [name, schema] of valid) {
    test(`generates valid values for ${name}`, async () => {
      const before = structuredClone(schema);
      await assertValidMultipleSeeds(schema as JsonSchema, 30, generate);
      await assertValidMultipleSeeds(schema as JsonSchema, 30, async (s, options) => generateSync(s, options));
      expect(schema).toEqual(before);
    });
  }

  test("resolves a recursive $ref to the anchor of the root schema", async () => {
    const schema = {
      $id: "https://example.com/node",
      $anchor: "node",
      type: "object",
      properties: { id: { const: 1 }, next: { $ref: "#node" } },
      required: ["id"],
    } as JsonSchema;
    expect(await generate(schema, { alwaysFakeOptionals: true, maxDepth: 3 })).toMatchObject({ id: 1, next: { id: 1 } });
  });

  test("resolves a $ref that is merged or under another key when there is only one resource", async () => {
    const $defs = { target };
    expect(await generate({ anyOf: [{ $ref: "#target" }], $defs } as JsonSchema)).toBe("target");
    const components = { schemas: { a: { $ref: "#target" } } };
    expect(await generate({ $ref: "#/components/schemas/a", components, $defs } as JsonSchema)).toBe("target");
  });

  test("looks below a draft-07 plain-name $id", async () => {
    const schema = { $ref: "#target", definitions: { outer: { $id: "#outer", definitions: { target } } } } as JsonSchema;
    expect(await generate(schema)).toBe("target");
  });

  test("ignores $anchor in instance data and property names", async () => {
    const schema = {
      $ref: "#name",
      $defs: {
        data: { const: { $anchor: "name" }, default: { $anchor: "name" }, enum: [{ $anchor: "name" }] },
        keys: { properties: { $anchor: { type: "string" } } },
      },
    } as JsonSchema;
    await expect(generate(schema)).rejects.toThrow("Unresolved $ref: #name");
  });

  test("accepts a schema object that contains itself", async () => {
    const list: Record<string, unknown> = { $anchor: "list", type: "array", maxItems: 1 };
    list.items = list;
    expect(await generate({ $ref: "#list", $defs: { list } } as JsonSchema, { maxDepth: 3 })).toBeArray();
  });
});

describe("$ref to an $anchor with several schema resources", () => {
  const expectOk = async (schema: unknown, fetched?: unknown) => {
    const refResolver = fetched ? async () => fetched as JsonSchema : undefined;
    for (let seed = 1; seed <= 20; seed++) {
      expect(await generate(schema as JsonSchema, { seed, refResolver })).toBe("ok");
    }
  };

  test("resolves a $ref of the root resource to the anchor of the root resource", async () => {
    const schema = {
      type: "object",
      properties: { a: { $ref: "#name" }, b: { $ref: otherId }, c: { $ref: "#name" } },
      required: ["a", "b", "c"],
      $defs: { rootAnchor, other: { $id: otherId, $anchor: "name", const: "other" } },
    } as JsonSchema;
    expect(await generate(schema)).toEqual({ a: "root", b: "other", c: "root" });
  });

  test("does not resolve an anchor of an embedded resource from the root resource", async () => {
    const schema = { $ref: "#name", $defs: { other: { $id: otherId, $anchor: "name" } } } as JsonSchema;
    await expect(generate(schema)).rejects.toThrow("Unresolved $ref: #name");
  });

  for (const [name, declaration] of declaresName) {
    const other = { ...usesName, ...declaration };

    test(`keeps the root anchor out of an embedded resource with ${name}`, async () => {
      await expectOk({ anyOf: [{ $ref: otherId }, { const: "ok" }], $defs: { rootAnchor, other: { $id: otherId, ...other } } });
    });

    test(`keeps the root anchor out of a fetched schema with ${name}`, async () => {
      await expectOk({ anyOf: [{ $ref: otherId }, { const: "ok" }], $defs: { rootAnchor } }, other);
    });
  }

  test("keeps the root anchor out of schemas under other keys", async () => {
    const $ref = "#/components/schemas/other";
    const other = { ...usesName, ...declaresName[0][1] };
    const schema = { anyOf: [{ $ref }, { const: "ok" }], $defs: { rootAnchor } };
    await expectOk({ ...schema, components: { schemas: { other: { $id: otherId, ...other } } } });
    await expectOk(schema, other);
    await expectOk({ ...schema, anyOf: [{ $ref: otherId + $ref }, { const: "ok" }] }, { components: { schemas: { other } } });
  });
});
