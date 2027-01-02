import type { GenerateContext, JsonSchema, JsonSchemaObject } from "../types.js";
import { resolveFragment } from "../remote-resolver.js";

export function valueMatchesSchema(
  value: unknown,
  schema: JsonSchema | undefined,
  ctx: GenerateContext,
  depth = 0
): boolean {
  if (schema === undefined || schema === true) return true;
  if (schema === false) return false;
  if (depth > 50) return false;

  if (schema.$ref) {
    const resolved = ctx.refRegistry.get(schema.$ref)
      ?? (schema.$ref.startsWith("#/") && schema.$ref.length > 2
        ? resolveRootFragment(schema.$ref, ctx)
        : undefined);
    if (resolved === undefined) return false;
    const { $ref, ...siblings } = schema;
    if (!valueMatchesSchema(value, resolved, ctx, depth + 1)) return false;
    if (Object.keys(siblings).length > 0 && !matchesObject(value, siblings, ctx, depth)) return false;
  }

  if (schema.allOf && !schema.allOf.every((part) => valueMatchesSchema(value, part, ctx, depth + 1))) return false;
  if (schema.anyOf && !schema.anyOf.some((part) => valueMatchesSchema(value, part, ctx, depth + 1))) return false;
  if (schema.oneOf && schema.oneOf.filter((part) => valueMatchesSchema(value, part, ctx, depth + 1)).length !== 1) return false;
  if (schema.not && valueMatchesSchema(value, schema.not, ctx, depth + 1)) return false;
  if (schema.if && valueMatchesSchema(value, schema.if, ctx, depth + 1)) {
    if (schema.then && !valueMatchesSchema(value, schema.then, ctx, depth + 1)) return false;
  } else if (schema.else && !valueMatchesSchema(value, schema.else, ctx, depth + 1)) {
    return false;
  }

  return matchesObject(value, schema, ctx, depth);
}

function resolveRootFragment(ref: string, ctx: GenerateContext): JsonSchema | undefined {
  const root = ctx.refRegistry.get("#");
  if (typeof root !== "object" || root === null) return undefined;
  try {
    return resolveFragment(root, ref.slice(1));
  } catch {
    return undefined;
  }
}

function matchesObject(
  value: unknown,
  schema: JsonSchemaObject,
  ctx: GenerateContext,
  depth: number
): boolean {
  if (schema.const !== undefined && !jsonEqual(value, schema.const)) return false;
  if (schema.enum !== undefined && !schema.enum.some((entry) => jsonEqual(value, entry))) return false;

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesType(value, type))) return false;
  }

  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) return false;
    if (schema.maximum !== undefined && value > schema.maximum) return false;
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) return false;
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) return false;
    if (schema.multipleOf !== undefined) {
      const quotient = value / schema.multipleOf;
      if (Math.abs(quotient - Math.round(quotient)) > 1e-9) return false;
    }
  }

  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) return false;
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return false;
    if (schema.pattern !== undefined && !matchesPattern(value, schema.pattern)) return false;
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) return false;
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return false;
    if (schema.uniqueItems) {
      for (let i = 0; i < value.length; i++) {
        for (let j = i + 1; j < value.length; j++) {
          if (jsonEqual(value[i], value[j])) return false;
        }
      }
    }

    if (Array.isArray(schema.items)) {
      for (let i = 0; i < value.length; i++) {
        const itemSchema = i < schema.items.length ? schema.items[i] : schema.additionalItems;
        if (!valueMatchesSchema(value[i], itemSchema, ctx, depth + 1)) return false;
      }
    } else {
      const prefix = schema.prefixItems ?? [];
      for (let i = 0; i < Math.min(value.length, prefix.length); i++) {
        if (!valueMatchesSchema(value[i], prefix[i], ctx, depth + 1)) return false;
      }
      if (schema.items !== undefined) {
        for (let i = prefix.length; i < value.length; i++) {
          if (!valueMatchesSchema(value[i], schema.items, ctx, depth + 1)) return false;
        }
      }
    }

    if (schema.contains !== undefined) {
      const count = value.filter((item) => valueMatchesSchema(item, schema.contains, ctx, depth + 1)).length;
      if (count < (schema.minContains ?? 1)) return false;
      if (schema.maxContains !== undefined && count > schema.maxContains) return false;
    }
  }

  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (schema.minProperties !== undefined && keys.length < schema.minProperties) return false;
    if (schema.maxProperties !== undefined && keys.length > schema.maxProperties) return false;
    if (schema.required !== undefined && !schema.required.every((key) => key in record)) return false;
    if (schema.propertyNames !== undefined && !keys.every((key) => valueMatchesSchema(key, schema.propertyNames, ctx, depth + 1))) return false;

    for (const key of keys) {
      let matched = false;
      if (schema.properties && key in schema.properties) {
        matched = true;
        if (!valueMatchesSchema(record[key], schema.properties[key], ctx, depth + 1)) return false;
      }
      if (schema.patternProperties) {
        for (const [pattern, propertySchema] of Object.entries(schema.patternProperties)) {
          if (matchesPattern(key, pattern)) {
            matched = true;
            if (!valueMatchesSchema(record[key], propertySchema, ctx, depth + 1)) return false;
          }
        }
      }
      if (!matched && schema.additionalProperties !== undefined) {
        if (!valueMatchesSchema(record[key], schema.additionalProperties, ctx, depth + 1)) return false;
      }
    }

    if (schema.dependentRequired) {
      for (const [key, requiredKeys] of Object.entries(schema.dependentRequired)) {
        if (key in record && !requiredKeys.every((requiredKey) => requiredKey in record)) return false;
      }
    }
  }

  return true;
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    default:
      return false;
  }
}

function matchesPattern(value: string, pattern: string): boolean {
  try {
    return new RegExp(pattern, "u").test(value);
  } catch {
    try {
      return new RegExp(pattern).test(value);
    } catch {
      return false;
    }
  }
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => jsonEqual(item, b[index]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const aRecord = a as Record<string, unknown>;
    const bRecord = b as Record<string, unknown>;
    const aKeys = Object.keys(aRecord);
    const bKeys = Object.keys(bRecord);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => key in bRecord && jsonEqual(aRecord[key], bRecord[key]));
  }
  return false;
}