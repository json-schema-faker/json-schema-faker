/**
 * JSON Schema keywords that shouldn't be treated as properties
 * Used to distinguish between schema definitions and property names
 */
export const SCHEMA_KEYWORDS = new Set([
  // Meta (2020-12 spec)
  "$schema",
  "$id",
  "$ref",
  "$defs",
  "definitions",
  "$anchor",
  "$dynamicRef",
  "$dynamicAnchor",
  "$recursiveRef",
  "$recursiveAnchor",
  "$vocabulary",
  "$comment",

  // Type
  "type",
  "enum",
  "const",

  // Numeric
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",

  // String
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "contentEncoding",
  "contentMediaType",
  "contentSchema",

  // Array
  "items",
  "prefixItems",
  "unevaluatedItems",
  "contains",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minContains",
  "maxContains",
  "additionalItems",

  // Object
  "properties",
  "required",
  "additionalProperties",
  "unevaluatedProperties",
  "patternProperties",
  "minProperties",
  "maxProperties",
  "propertyNames",
  "dependentRequired",
  "dependentSchemas",
  "dependencies",

  // Composition
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",

  // Extensions (non-standard)
  "faker",
  "chance",
  "jsonPath",
  "template",

  // Metadata
  "default",
  "examples",
  "description",
  "title",
  "readOnly",
  "writeOnly",
  "deprecated",
]);

/** Keywords whose value is a schema or an array of schemas */
export const SUBSCHEMA_KEYWORDS = new Set([
  "items", "prefixItems", "additionalItems", "unevaluatedItems", "contains",
  "additionalProperties", "unevaluatedProperties", "propertyNames", "contentSchema",
  "allOf", "anyOf", "oneOf", "not", "if", "then", "else",
]);

/** Keywords whose value maps names to schemas */
export const SUBSCHEMA_MAP_KEYWORDS = new Set([
  "$defs", "definitions", "properties", "patternProperties", "dependentSchemas", "dependencies",
]);

/**
 * Check if a key is a JSON Schema keyword
 */
export function isSchemaKeyword(key: string): boolean {
  return SCHEMA_KEYWORDS.has(key);
}

/**
 * Check if a value looks like a JSON Schema (has schema keywords)
 */
export function isJsonSchema(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return Object.keys(obj).some((key) => SCHEMA_KEYWORDS.has(key));
}
