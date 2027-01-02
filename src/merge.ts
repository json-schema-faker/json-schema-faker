import type { JsonSchema, JsonSchemaObject, NormalizedSchemaObject } from "./types.js";

// Keep the component patterns separate: concatenating regex sources changes anchors and backreferences.
const patterns = Symbol("patterns");
type PatternSchema = JsonSchemaObject & { [patterns]?: string[] };

export function patternsOf(schema: PatternSchema): string[] {
  return schema[patterns] ?? (schema.pattern === undefined ? [] : [schema.pattern]);
}

function mergePatterns(target: PatternSchema, source: PatternSchema): void {
  if (!source.pattern) return;
  if (target.pattern || source[patterns]) {
    const all = [...new Set([...patternsOf(target), ...patternsOf(source)])];
    if (all.length > 1) target[patterns] = all;
  }
  target.pattern = source.pattern;
}

export function mergeSchemas(schemas: JsonSchema[]): JsonSchemaObject {
  const result: NormalizedSchemaObject = {};

  for (const schema of schemas) {
    if (typeof schema === "boolean") {
      if (!schema) return { not: {} } as JsonSchemaObject; // false schema
      continue; // true schema adds nothing
    }
    mergePairInto(result, schema);
  }

  return result;
}

/**
 * Merge the keywords next to a $ref into its target, as both have to hold.
 * Of keywords that mergeSchemas does not know, the one next to the $ref is kept
 */
export function mergeRefSiblings(target: JsonSchemaObject, siblings: JsonSchemaObject): JsonSchemaObject {
  // The type goes first, as it is the one mergeSchemas keeps if none is in common
  const merged = mergeSchemas([{ type: siblings.type }, target, siblings]);
  for (const [key, value] of Object.entries({ ...target, ...siblings })) {
    // mergeSchemas may have rewritten these to other keywords
    if (key in merged || ["items", "additionalItems", "contains", "dependencies"].includes(key)) continue;
    merged[key] = value;
  }
  return merged;
}

/**
 * Merge two JSON schemas together, returning a new merged schema
 */
function mergePair(a: JsonSchema, b: JsonSchema): NormalizedSchemaObject {
  if (typeof a === "boolean" || typeof b === "boolean") {
    return {};
  }
  if (typeof a !== "object" || a === null) {
    return typeof b === "object" && b !== null ? tupleToPrefixItems(b) : {};
  }
  if (typeof b !== "object" || b === null) {
    return tupleToPrefixItems(a);
  }
  
  const result: NormalizedSchemaObject = { ...tupleToPrefixItems(a) };
  mergePairInto(result, b);
  return result;
}

export function collectSchemaDependencies(
  schema: JsonSchemaObject,
  dependencies = new Map<string, JsonSchema>()
): Map<string, JsonSchema> {
  const add = (trigger: string, dependency: JsonSchema) => {
    const previous = dependencies.get(trigger);
    if (previous === undefined || previous === true) {
      dependencies.set(trigger, dependency);
    } else if (previous === false || dependency === false) {
      dependencies.set(trigger, false);
    } else if (dependency !== true) {
      dependencies.set(trigger, { allOf: [previous, dependency] });
    }
  };
  for (const [trigger, dependency] of Object.entries(schema.dependencies ?? {})) {
    if (!Array.isArray(dependency)) add(trigger, dependency);
  }
  for (const [trigger, dependency] of Object.entries(schema.dependentSchemas ?? {})) {
    add(trigger, dependency);
  }
  return dependencies;
}

function flattenNotBranches(schema: JsonSchema): JsonSchema[] {
  if (
    typeof schema === "object" &&
    schema !== null &&
    Array.isArray(schema.anyOf) &&
    Object.keys(schema).length === 1
  ) {
    return schema.anyOf;
  }
  return [schema];
}

function mergeNot(previous: JsonSchema | undefined, next: JsonSchema): JsonSchema {
  if (previous === undefined || previous === false) return next;
  if (previous === true || next === true) return true;
  if (next === false) return previous;
  return { anyOf: [...flattenNotBranches(previous), ...flattenNotBranches(next)] };
}

function mergePairInto(target: NormalizedSchemaObject, input: JsonSchemaObject): void {
  const source = tupleToPrefixItems(input);

  // Type intersection
  if (source.type !== undefined) {
    if (target.type === undefined) {
      target.type = source.type;
    } else {
      target.type = intersectTypes(target.type, source.type);
    }
  }

  // Numeric bounds — take the tighter bound
  if (source.minimum !== undefined) {
    target.minimum = target.minimum !== undefined ? Math.max(target.minimum, source.minimum) : source.minimum;
  }
  if (source.maximum !== undefined) {
    target.maximum = target.maximum !== undefined ? Math.min(target.maximum, source.maximum) : source.maximum;
  }
  if (source.exclusiveMinimum !== undefined) {
    target.exclusiveMinimum = target.exclusiveMinimum !== undefined
      ? Math.max(target.exclusiveMinimum, source.exclusiveMinimum)
      : source.exclusiveMinimum;
  }
  if (source.exclusiveMaximum !== undefined) {
    target.exclusiveMaximum = target.exclusiveMaximum !== undefined
      ? Math.min(target.exclusiveMaximum, source.exclusiveMaximum)
      : source.exclusiveMaximum;
  }
  if (source.multipleOf !== undefined) {
    target.multipleOf = source.multipleOf;
  }

  // String bounds
  if (source.minLength !== undefined) {
    target.minLength = target.minLength !== undefined ? Math.max(target.minLength, source.minLength) : source.minLength;
  }
  if (source.maxLength !== undefined) {
    target.maxLength = target.maxLength !== undefined ? Math.min(target.maxLength, source.maxLength) : source.maxLength;
  }
  mergePatterns(target, source);
  if (source.format !== undefined) {
    target.format = source.format;
  }

  // Array bounds
  if (source.minItems !== undefined) {
    target.minItems = target.minItems !== undefined ? Math.max(target.minItems, source.minItems) : source.minItems;
  }
  if (source.maxItems !== undefined) {
    target.maxItems = target.maxItems !== undefined ? Math.min(target.maxItems, source.maxItems) : source.maxItems;
  }
  if (source.uniqueItems) target.uniqueItems = true;
  if (source.items !== undefined || source.prefixItems !== undefined) {
    // Each position must satisfy both schemas: a prefix item of one schema
    // also meets the items of the other when that one has no prefix item there
    const length = Math.max(target.prefixItems?.length ?? 0, source.prefixItems?.length ?? 0);
    if (length > 0) {
      const merged: JsonSchema[] = [];
      for (let i = 0; i < length; i++) {
        // The prefix item goes last so it wins for format and multipleOf
        const [a, b] = i < (source.prefixItems?.length ?? 0) ? [target, source] : [source, target];
        merged.push(mergeItems(itemAt(a, i), itemAt(b, i)) ?? true);
      }
      target.prefixItems = merged;
    }
    // Without a tuple the later items replaces the earlier one
    const items = length > 0 ? mergeItems(target.items, source.items) : source.items;
    if (items !== undefined) target.items = items;
  }
  if (source.contains !== undefined) {
    // Collect multiple contains constraints from allOf into containsAll
    if (target.containsAll !== undefined) {
      target.containsAll = [...target.containsAll, source.contains];
    } else if (target.contains !== undefined) {
      target.containsAll = [target.contains, source.contains];
      delete target.contains;
    } else {
      target.contains = source.contains;
    }
  }

  // Object — merge properties, union required
  if (source.properties) {
    target.properties = deepMergeProperties(target.properties ?? {}, source.properties);
  }
  if (source.required) {
    target.required = [...new Set([...(target.required ?? []), ...source.required])];
  }
  if (source.dependentRequired || source.dependencies) {
    const dependencies = new Map(Object.entries(target.dependentRequired ?? {}));
    const mergeRequired = (trigger: string, required: string[]) => {
      dependencies.set(trigger, [...new Set([...(dependencies.get(trigger) ?? []), ...required])]);
    };
    for (const [trigger, required] of Object.entries(source.dependentRequired ?? {})) {
      mergeRequired(trigger, required);
    }
    // Draft-07 property dependencies share the same internal representation.
    for (const [trigger, dependency] of Object.entries(source.dependencies ?? {})) {
      if (Array.isArray(dependency)) mergeRequired(trigger, dependency);
    }
    if (dependencies.size > 0) {
      target.dependentRequired = Object.fromEntries(dependencies);
    }
  }
  if (source.dependentSchemas || source.dependencies) {
    const dependencies = collectSchemaDependencies(source, new Map(Object.entries(target.dependentSchemas ?? {})));
    if (dependencies.size > 0) {
      target.dependentSchemas = Object.fromEntries(dependencies);
    }
  }
  if (source.propertyNames !== undefined) {
    const previous = target.propertyNames;
    if (previous === undefined || previous === true) {
      target.propertyNames = source.propertyNames;
    } else if (previous === false || source.propertyNames === false) {
      target.propertyNames = false;
    } else if (source.propertyNames !== true) {
      target.propertyNames = { allOf: [previous, source.propertyNames] };
    }
  }
  if (source.additionalProperties !== undefined) {
    target.additionalProperties = source.additionalProperties;
  }
  if (source.patternProperties) {
    target.patternProperties = { ...(target.patternProperties ?? {}), ...source.patternProperties };
  }
  if (source.minProperties !== undefined) {
    target.minProperties = target.minProperties !== undefined ? Math.max(target.minProperties, source.minProperties) : source.minProperties;
  }
  if (source.maxProperties !== undefined) {
    target.maxProperties = target.maxProperties !== undefined ? Math.min(target.maxProperties, source.maxProperties) : source.maxProperties;
  }

  // Enum/const
  if (source.const !== undefined) target.const = source.const;
  if (source.enum !== undefined) {
    if (target.enum !== undefined) {
      // Intersect enums
      const sourceSet = new Set(source.enum.map((v) => JSON.stringify(v)));
      target.enum = target.enum.filter((v) => sourceSet.has(JSON.stringify(v)));
    } else {
      target.enum = source.enum;
    }
  }

  // Refs
  if (source.$ref) target.$ref = source.$ref;
  if (source.$defs) target.$defs = { ...(target.$defs ?? {}), ...source.$defs };

  // Composition keywords - keep them for later processing
  if (source.allOf) {
    target.allOf = [...(target.allOf ?? []), ...source.allOf];
  }
  if (source.not !== undefined) {
    target.not = mergeNot(target.not, source.not);
  }
  // A second anyOf or oneOf has to hold too, so it moves into allOf
  for (const key of ["anyOf", "oneOf"] as const) {
    if (!source[key]) continue;
    if (target[key]) {
      target.allOf = [...(target.allOf ?? []), { [key]: source[key] }];
    } else {
      target[key] = source[key];
    }
  }
}

function itemAt(schema: NormalizedSchemaObject, index: number): JsonSchema | undefined {
  const prefix = schema.prefixItems;
  return prefix !== undefined && index < prefix.length ? prefix[index] : schema.items;
}

function mergeItems(a: JsonSchema | undefined, b: JsonSchema | undefined): JsonSchema | undefined {
  if (a === undefined || a === true) return b;
  if (b === undefined || b === true) return a;
  if (a === false || b === false) return false;
  // Two different $ref cannot be merged before they are resolved, so let allOf
  // do that. Without duplicates, which a recursive $ref would multiply at
  // every level
  if (a.$ref !== b.$ref) {
    const members = [a, b].flatMap((s) => (s.allOf && Object.keys(s).length === 1 ? s.allOf : [s]));
    return { allOf: [...new Map(members.map((s) => [JSON.stringify(s), s])).values()] };
  }
  const merged = mergePair(a, b);
  // mergePair drops keywords it does not know (not, if/then/else, extensions);
  // before items were merged, the schema of the later one was kept whole
  for (const [key, value] of Object.entries(b)) {
    if (!(key in merged) && key !== "items" && key !== "additionalItems") merged[key] = value;
  }
  return merged;
}

/**
 * Rewrite a Draft 2019-09 tuple (an array in `items`, the rest in
 * `additionalItems`) to `prefixItems` and `items`
 */
export function tupleToPrefixItems(schema: JsonSchemaObject): NormalizedSchemaObject {
  const { items, additionalItems, ...rest } = schema;
  if (Array.isArray(items)) {
    const result: NormalizedSchemaObject = { ...rest, prefixItems: items };
    if (additionalItems !== undefined) result.items = additionalItems;
    return result;
  }
  if (additionalItems === undefined) return schema as NormalizedSchemaObject;
  // Without a tuple in items, additionalItems has no effect; the former
  // array generator still used it after prefixItems when items was missing
  if (items === undefined) return rest.prefixItems !== undefined ? { ...rest, items: additionalItems } : rest;
  return { ...rest, items };
}

function intersectTypes(
  a: string | string[],
  b: string | string[]
): string | string[] {
  const aArr = Array.isArray(a) ? a : [a];
  const bArr = Array.isArray(b) ? b : [b];
  // Every integer is also a number
  const isIn = (t: string, types: string[]) => types.includes(t) || (t === "integer" && types.includes("number"));
  const intersection = [...new Set([...aArr.filter((t) => isIn(t, bArr)), ...bArr.filter((t) => isIn(t, aArr))])];

  if (intersection.length === 0) return aArr[0]; // fallback
  if (intersection.length === 1) return intersection[0];
  return intersection;
}

function deepMergeProperties(
  target: Record<string, JsonSchema>,
  source: Record<string, JsonSchema>
): Record<string, JsonSchema> {
  const result: Record<string, JsonSchema> = { ...target };

  for (const [key, sourceSchema] of Object.entries(source)) {
    const targetSchema = target[key];

    if (targetSchema === undefined) {
      result[key] = sourceSchema;
    } else if (typeof targetSchema === "object" && typeof sourceSchema === "object") {
      result[key] = mergePair(targetSchema, sourceSchema) as JsonSchema;
    } else {
      result[key] = sourceSchema;
    }
  }

  return result;
}
