import type { JsonSchema, JsonSchemaObject, GenerateContext } from "../types.js";
import { type Gen, walkCall } from "../coroutine.js";
import { collectSchemaDependencies, mergeSchemas } from "../merge.js";
import { generateFromRegex, compilePattern } from "../pattern/regex-gen.js";
import {
  createOptionalPropertySelector,
  createPropertyContext,
  getInferredProperties,
  getInferredRequired,
} from "../utils/optional-properties.js";

/**
 * Check if a generated value matches a constraint schema (enum, const)
 */
function matchesConstraint(value: unknown, constraint: JsonSchema): boolean {
  if (typeof constraint !== "object" || constraint === null) {
    return false;
  }
  
  const constraintObj = constraint as JsonSchemaObject;
  
  // Check const
  if (constraintObj.const !== undefined) {
    return value === constraintObj.const;
  }
  
  // Check enum
  if (constraintObj.enum !== undefined) {
    return constraintObj.enum.some((v) => v === value);
  }
  
  return false;
}

// A mandatory false conjunct forbids the trigger just like a literal false
// dependency. Do not treat false alternatives inside oneOf/anyOf that way.
function hasFalseConjunct(schema: JsonSchema): boolean {
  return schema === false || (typeof schema === "object" && schema !== null &&
    (schema.allOf?.some(hasFalseConjunct) ?? false));
}

function canAvoidForbiddenTriggers(schema: JsonSchema, forbiddenTriggers: ReadonlySet<string>): boolean {
  if (typeof schema === "boolean") return schema;
  if (schema.required?.some((key) => forbiddenTriggers.has(key))) return false;
  if (schema.allOf?.some((branch) => !canAvoidForbiddenTriggers(branch, forbiddenTriggers))) return false;
  const alternatives = schema.oneOf ?? schema.anyOf;
  return !alternatives || alternatives.some((branch) => canAvoidForbiddenTriggers(branch, forbiddenTriggers));
}

function matchingDependencyBranches(
  dependency: JsonSchema,
  trigger: string,
  value: unknown,
  forbiddenTriggers: ReadonlySet<string>,
): JsonSchemaObject[] {
  if (typeof dependency === "boolean") return [];
  const { allOf, ...base } = dependency;
  if (allOf) {
    return [base, ...allOf].flatMap((branch) => matchingDependencyBranches(branch, trigger, value, forbiddenTriggers));
  }
  const alternatives = dependency.oneOf ?? dependency.anyOf;
  if (!alternatives) return [dependency];

  const viable = forbiddenTriggers.size > 0
    ? alternatives.filter((branch) => canAvoidForbiddenTriggers(branch, forbiddenTriggers))
    : alternatives;
  const candidates = viable.length > 0 ? viable : alternatives;
  const selected = candidates.find((branch) => {
    if (typeof branch !== "object" || branch === null) return false;
    const constraint = branch.properties?.[trigger];
    if (constraint && matchesConstraint(value, constraint)) return true;
    const notConstraint = (branch.not as JsonSchemaObject | undefined)?.properties?.[trigger];
    return !!notConstraint && !matchesConstraint(value, notConstraint);
  }) ?? candidates[0];
  return typeof selected === "object" && selected !== null
    ? matchingDependencyBranches(selected, trigger, value, forbiddenTriggers)
    : [];
}

function matchingPatternSchemas(key: string, schema: JsonSchemaObject): JsonSchema[] {
  const matchingPatterns: JsonSchema[] = [];
  for (const [pattern, patSchema] of Object.entries(schema.patternProperties ?? {})) {
    try {
      if (compilePattern(pattern).test(key)) {
        matchingPatterns.push(patSchema);
      }
    } catch {
      // Invalid regex pattern, skip
    }
  }
  return matchingPatterns;
}

// Merge a defined property's schema with the patternProperties its key matches
function mergeMatchingPatterns(key: string, propSchema: JsonSchema, schema: JsonSchemaObject): JsonSchema {
  if (typeof propSchema !== "object" || propSchema === null) {
    return propSchema;
  }
  const matchingPatterns = matchingPatternSchemas(key, schema);
  return matchingPatterns.length > 0 ? mergeSchemas([propSchema, ...matchingPatterns]) : propSchema;
}

function isImpossibleSchema(schema: JsonSchema): boolean {
  if (typeof schema === "boolean") {
    return !schema; // false schema = impossible
  }
  if (typeof schema !== "object" || schema === null) {
    return false;
  }
  // not: true or not: {} means nothing can match (impossible)
  if (schema.not === true || (typeof schema.not === "object" && schema.not !== null && Object.keys(schema.not).length === 0)) {
    return true;
  }
  return false;
}

/**
 * Collect (trigger -> required deps) pairs from Draft-07 array-form `dependencies`
 * and Draft 2019-09+ `dependentRequired`.
 */
function getDependentRequiredEntries(schema: JsonSchemaObject): Array<[string, string[]]> {
  const entries: Array<[string, string[]]> = [];

  if (schema.dependentRequired) {
    for (const [trigger, deps] of Object.entries(schema.dependentRequired)) {
      if (Array.isArray(deps)) {
        entries.push([trigger, deps.filter((dep): dep is string => typeof dep === "string")]);
      }
    }
  }

  if (schema.dependencies) {
    for (const [trigger, dependency] of Object.entries(schema.dependencies)) {
      if (Array.isArray(dependency)) {
        entries.push([trigger, dependency.filter((dep): dep is string => typeof dep === "string")]);
      }
    }
  }

  return entries;
}

function expandRequiredDependencies(schema: JsonSchemaObject, required: Set<string>): void {
  const entries = getDependentRequiredEntries(schema);
  let previousSize: number;
  do {
    previousSize = required.size;
    for (const [trigger, deps] of entries) {
      if (required.has(trigger)) {
        for (const dep of deps) required.add(dep);
      }
    }
  } while (required.size > previousSize);
}

// Choose a dependency-closed property set. Prefer existing values, but allow
// unselected candidates when necessary to satisfy both cardinality bounds.
function selectDependencyKeys(
  entries: Array<[string, string[]]>,
  preferred: string[],
  candidates: string[],
  available: Set<string>,
  required: string[],
  min: number,
  max: number,
): Set<string> | undefined {
  const byTrigger = new Map<string, string[]>();
  for (const [trigger, deps] of entries) {
    byTrigger.set(trigger, [...(byTrigger.get(trigger) ?? []), ...deps]);
  }
  const closures = new Map<string, Set<string> | undefined>();
  function closure(key: string): Set<string> | undefined {
    if (closures.has(key)) return closures.get(key);
    const keys = new Set([key]);
    for (const current of keys) {
      if (!available.has(current) || keys.size > max) {
        closures.set(key, undefined);
        return undefined;
      }
      for (const dep of byTrigger.get(current) ?? []) keys.add(dep);
    }
    closures.set(key, keys);
    return keys;
  }

  function add(selected: Set<string>, key: string): Set<string> | undefined {
    if (selected.has(key)) return selected;
    const needed = closure(key);
    if (!needed) return undefined;
    const next = new Set(selected);
    for (const dep of needed) {
      next.add(dep);
      if (next.size > max) return undefined;
    }
    return next;
  }

  let mandatory = new Set<string>();
  for (const key of required) {
    const next = add(mandatory, key);
    if (!next) return undefined;
    mandatory = next;
  }

  let selected = mandatory;
  for (const key of preferred) selected = add(selected, key) ?? selected;
  for (const key of candidates) {
    if (selected.size >= min) break;
    selected = add(selected, key) ?? selected;
  }
  if (selected.size >= min) return selected;

  // Greedy selection can get stuck (e.g. disjoint cycles of sizes 2 and 3
  // with an exact size of 3). Try alternative closed subsets with a bounded
  // search, avoiding unbounded work on an unsatisfiable schema.
  const keys = [...new Set([...preferred, ...candidates])];
  const pending = [{ selected: mandatory, index: 0 }];
  const seen = new Set<string>();
  for (let attempts = 0; pending.length > 0 && attempts < 8192; attempts++) {
    const { selected, index } = pending.pop()!;
    if (selected.size >= min) return selected;
    if (index === keys.length) continue;
    const state = JSON.stringify([index, [...selected].sort()]);
    if (seen.has(state)) continue;
    seen.add(state);
    const next = add(selected, keys[index]);
    if (next === selected) {
      pending.push({ selected, index: index + 1 });
    } else {
      pending.push({ selected, index: index + 1 });
      if (next) pending.push({ selected: next, index: index + 1 });
    }
  }
  return undefined;
}

/**
 * Generate a value for `key` if it's still missing, falling back through
 * patternProperties / additionalProperties the same way the main property
 * loop does. Used to backfill dependentRequired/dependencies-array targets
 * that weren't already produced as required or selected-optional properties.
 */
function* generateMissingProperty(
  schema: JsonSchemaObject,
  inferredProperties: Record<string, JsonSchema>,
  result: Record<string, unknown>,
  definedKeys: Set<string>,
  childCtx: GenerateContext,
  key: string,
  fallback: JsonSchema = { type: "string" }
): Gen<void> {
  if (result[key] !== undefined) {
    return;
  }

  let propSchema: JsonSchema | undefined = inferredProperties[key];

  if (propSchema === undefined && schema.patternProperties) {
    const matchingPatterns: JsonSchema[] = [];
    for (const [pattern, patSchema] of Object.entries(schema.patternProperties)) {
      try {
        if (compilePattern(pattern).test(key)) {
          matchingPatterns.push(patSchema);
        }
      } catch {
        // Invalid regex pattern, skip
      }
    }
    if (matchingPatterns.length > 0) {
      propSchema = matchingPatterns.length === 1 ? matchingPatterns[0] : mergeSchemas(matchingPatterns);
    }
  }

  if (propSchema === undefined) {
    if (schema.additionalProperties === false) {
      return;
    }
    propSchema =
      schema.additionalProperties !== undefined && schema.additionalProperties !== true
        ? schema.additionalProperties
        : fallback;
  }

  if (isImpossibleSchema(propSchema)) {
    return;
  }

  const propCtx = createPropertyContext(childCtx, key);
  const value = yield walkCall(propSchema, propCtx);
  if (value !== undefined) {
    result[key] = value;
    definedKeys.add(key);
  }
}

export function* generateObjectGen(
  schema: JsonSchemaObject,
  ctx: GenerateContext
): Gen<Record<string, unknown>> {
  // Get inferred properties if no explicit properties
  const inferredProperties = getInferredProperties(schema);
  const inferredRequired = getInferredRequired(schema, inferredProperties);
  const schemaDependencies = collectSchemaDependencies(schema);
  const forbiddenTriggers = new Set(
    [...schemaDependencies].filter(([, dependency]) => hasFalseConjunct(dependency)).map(([key]) => key)
  );
  const checkForbiddenTriggers = (keys: Iterable<string>): void => {
    for (const key of keys) {
      if (forbiddenTriggers.has(key)) {
        throw new Error(`Cannot satisfy schema dependency for '${key}' at ${ctx.path}`);
      }
    }
  };

  // When maxDepth is reached, still generate required properties with primitive defaults
  // to avoid producing invalid output that violates schema constraints
  if (ctx.depth >= ctx.maxDepth) {
    const requiredAtBoundary = new Set(inferredRequired);
    expandRequiredDependencies(schema, requiredAtBoundary);
    checkForbiddenTriggers(requiredAtBoundary);

    if (requiredAtBoundary.size === 0) {
      return {};
    }
    // Generate stub values for required properties
    const result: Record<string, unknown> = {};
    for (const key of requiredAtBoundary) {
      const propSchema = inferredProperties[key];
      if (propSchema && typeof propSchema === "object" && propSchema !== null) {
        const schemaObj = propSchema as JsonSchemaObject;
        // Use const/default/enum if available
        if (schemaObj.const !== undefined) {
          result[key] = schemaObj.const;
        } else if (schemaObj.default !== undefined) {
          result[key] = schemaObj.default;
        } else if (schemaObj.enum !== undefined && schemaObj.enum.length > 0) {
          result[key] = schemaObj.enum[0];
        } else {
          // Generate type-appropriate stub value
          result[key] = generateStubValue(schemaObj.type);
        }
      } else {
        result[key] = null;
      }
    }
    return result;
  }

  // Check for contradictory schema: additionalProperties:false but minProperties > available keys
  if (schema.additionalProperties === false) {
    const hasProperties = Object.keys(inferredProperties).length > 0;
    const hasPatternProperties = schema.patternProperties && Object.keys(schema.patternProperties).length > 0;
    const definedKeys = new Set<string>(Object.keys(inferredProperties));
    const required = new Set(inferredRequired);
    const requiredKeys = [...required].filter((k) => !definedKeys.has(k));

    // If minProperties is required but no way to generate them
    if ((schema.minProperties ?? 0) > 0 && !hasProperties && !hasPatternProperties) {
      throw new Error(
        `missing properties for ${schema.minProperties} in ${ctx.path}: additionalProperties is false but no properties or patternProperties defined`
      );
    }

    // If there are required properties not in properties and no patternProperties to match them
    if (requiredKeys.length > 0 && !hasPatternProperties && !hasProperties) {
      throw new Error(
        `missing properties for ${requiredKeys.join(", ")} in ${ctx.path}: additionalProperties is false but required properties not defined in properties`
      );
    }
  }

  const childCtxPath = ctx.path === "/" ? "/properties" : `${ctx.path}/properties`;
  const childCtx: GenerateContext = { ...ctx, depth: ctx.depth + 1, path: childCtxPath };
  const result: Record<string, unknown> = {};
  const definedKeys = new Set<string>();
  // Properties a matched schema dependency forbids, never backfilled
  const forbiddenKeys = new Set(forbiddenTriggers);
  const matchedRequirements: Array<[string, string[]]> = [];

  const required = new Set(inferredRequired);

  // dependentRequired / array-form dependencies: promote deps of an
  // already-required trigger to required too, so they generate alongside it
  expandRequiredDependencies(schema, required);
  checkForbiddenTriggers(required);

  const fillProperties = ctx.fillProperties ?? true;
  const optionalKeys = Object.keys(inferredProperties).filter((key) => !required.has(key));
  const shouldGenerateOptional = createOptionalPropertySelector(ctx, optionalKeys);

  // Generate required properties first
  if (Object.keys(inferredProperties).length > 0) {
    for (const [key, propSchema] of Object.entries(inferredProperties)) {
      // Skip properties with impossible schemas (not: true or not: {})
      if (forbiddenTriggers.has(key) || isImpossibleSchema(propSchema)) {
        continue;
      }
      
      definedKeys.add(key);
      const propCtx = createPropertyContext(childCtx, key);
      
      const isRequired = required.has(key);
      const isObjectType = typeof propSchema === "object" && propSchema !== null && propSchema.type === "object";
      
      const mergedPropSchema = mergeMatchingPatterns(key, propSchema, schema);

      if (isRequired) {
        const value = yield walkCall(mergedPropSchema, propCtx);
        if (value !== undefined) {
          result[key] = value;
        }
      } else if (shouldGenerateOptional(key)) {
        const value = yield walkCall(mergedPropSchema, propCtx);
        if (value !== undefined) {
          result[key] = value;
        }
      } else if (isObjectType && !fillProperties) {
        // fillProperties: false - propagate required nested properties
        const nestedRequired = propSchema.required ?? [];
        if (nestedRequired.length > 0) {
          const nestedResult: Record<string, unknown> = {};
          for (const nestedKey of nestedRequired) {
            const nestedSchema = (propSchema.properties ?? {})[nestedKey] ?? {};
            const nestedCtx = createPropertyContext(propCtx, nestedKey);
            const nestedValue = yield walkCall(nestedSchema, nestedCtx);
            if (nestedValue !== undefined) {
              nestedResult[nestedKey] = nestedValue;
            }
          }
          result[key] = nestedResult;
        }
      }
    }
  }

  // Generate any required properties not yet generated (could come from patternProperties or additionalProperties)
  for (const key of required) {
    if (result[key] !== undefined || definedKeys.has(key)) continue;
    if (schema.patternProperties) {
      // Collect all matching pattern schemas and merge them
      const matchingSchemas: JsonSchema[] = [];
      for (const [pattern, patSchema] of Object.entries(schema.patternProperties)) {
        if (compilePattern(pattern).test(key)) {
          matchingSchemas.push(patSchema);
        }
      }
      
      if (matchingSchemas.length > 0) {
        // Merge all matching pattern schemas
        const mergedSchema = matchingSchemas.length === 1 
          ? matchingSchemas[0] 
          : mergeSchemas(matchingSchemas);
        const propCtx = createPropertyContext(childCtx, key);
        const value = yield walkCall(mergedSchema, propCtx);
        if (value !== undefined) {
          result[key] = value;
        }
        definedKeys.add(key);
      }
    }
    if (!definedKeys.has(key)) {
      const addlSchema = schema.additionalProperties ?? true;
      if (addlSchema !== false) {
        const propCtx = createPropertyContext(childCtx, key);
        const value = yield walkCall(addlSchema === true ? {} : addlSchema, propCtx);
        if (value !== undefined) {
          result[key] = value;
        }
        definedKeys.add(key);
      }
    }
  }

  // Run again after the minProperties backfill, which can add new triggers
  function* applyDependencies(): Gen<void> {
    const sizeBefore = Object.keys(result).length;

    // dependentRequired / array-form dependencies: backfill deps of any trigger
    // that ended up generated but wasn't required (e.g. via alwaysFakeOptionals)
    let addedDependentProperty = true;
    while (addedDependentProperty) {
      addedDependentProperty = false;

      for (const [trigger, deps] of getDependentRequiredEntries(schema)) {
        if (result[trigger] === undefined) continue;

        for (const dep of deps) {
          const before = result[dep];
          yield* generateMissingProperty(schema, inferredProperties, result, definedKeys, childCtx, dep);
          if (before === undefined && result[dep] !== undefined) {
            addedDependentProperty = true;
          }
          // Protect the dependency from later maxProperties trimming -- it's
          // present because `trigger` requires it (whether just backfilled or
          // already generated as a regular optional property), not because it
          // was picked as an optional extra that's safe to drop.
          if (result[dep] !== undefined) {
            required.add(dep);
          }
        }
      }
    }

    // Handle schema dependencies (Draft-07 object-form `dependencies` and
    // Draft 2019-09+ `dependentSchemas`). If a property is present, add
    // properties from the matching branch of the dependency schema.
    {
      for (const [propName, dependency] of schemaDependencies) {
        // Check if the property was generated
        if (result[propName] !== undefined && !definedKeys.has(propName + "_dep")) {
          definedKeys.add(propName + "_dep");

          if (typeof dependency === "boolean") {
            continue;
          }

          const branches = matchingDependencyBranches(dependency, propName, result[propName], forbiddenTriggers);
          const requiredByDependency = new Set<string>();
          const propertiesByDependency = new Map<string, JsonSchema[]>();

          for (const branch of branches) {
            const notSchema = branch.not as JsonSchemaObject | undefined;
            for (const forbiddenProp of notSchema?.required ?? []) {
              delete result[forbiddenProp];
              forbiddenKeys.add(forbiddenProp);
            }
            for (const key of branch.required ?? []) {
              requiredByDependency.add(key);
            }
            for (const [key, property] of Object.entries(branch.properties ?? {})) {
              const constraints = propertiesByDependency.get(key) ?? [];
              constraints.push(property);
              propertiesByDependency.set(key, constraints);
            }
          }

          if (requiredByDependency.size > 0) {
            matchedRequirements.push([propName, [...requiredByDependency]]);
          }
          const propertySchema = (key: string): JsonSchema => {
            const constraints = propertiesByDependency.get(key);
            if (!constraints?.length) return inferredProperties[key] ?? { type: "object" };
            return constraints.length === 1 ? constraints[0] : { allOf: constraints };
          };
          const generatedByRequired = new Set<string>();
          for (const key of requiredByDependency) {
            if (key === propName || result[key] !== undefined) continue;
            generatedByRequired.add(key);
            const value = yield walkCall(propertySchema(key), createPropertyContext(childCtx, key));
            if (value !== undefined) result[key] = value;
          }
          for (const key of propertiesByDependency.keys()) {
            if (key === propName || generatedByRequired.has(key) || forbiddenTriggers.has(key)) continue;
            const value = yield walkCall(propertySchema(key), createPropertyContext(childCtx, key));
            if (value !== undefined) result[key] = value;
          }
        }
      }
    }

    // A schema dependency can add a trigger of another dependency
    if (Object.keys(result).length > sizeBefore) {
      yield* applyDependencies();
    }
  }

  yield* applyDependencies();

  // Respect minProperties
  const minProps = schema.minProperties ?? 0;
  const maxProps = schema.maxProperties;

  function* fillAdditionalProperties(
    target: Record<string, unknown>,
    count: number,
    excluded: Set<string> = new Set(),
  ): Gen<void> {
    const addlSchema = schema.additionalProperties;
    const genSchema: JsonSchema =
      addlSchema === undefined || addlSchema === true ? { type: "string" } : addlSchema;
    const keySchema = schema.propertyNames;

    // With propertyNames, every new key is generated from it, and its value
    // follows the patternProperties it matches or else additionalProperties
    if (typeof keySchema === "object" && keySchema !== null) {
      let attempts = 0;
      const maxAttempts = 1000;
      const isTaken = (key: string) =>
        key in target || key in inferredProperties || forbiddenKeys.has(key) || excluded.has(key);
      const paddable = collectPaddableConstraints(keySchema);
      const canPad = paddable !== null && paddable.patterns.length > 0;
      const isValidPadded = (candidate: string) => {
        const length = [...candidate].length;
        return (
          length >= paddable!.minLength &&
          length <= paddable!.maxLength &&
          paddable!.patterns.every((regex) => regex.test(candidate))
        );
      };
      while (Object.keys(target).length < count && attempts < maxAttempts) {
        attempts++;
        const generated = String(yield walkCall({ allOf: [{ type: "string" }, keySchema] }, childCtx));
        const key = canPad && isTaken(generated)
          ? padTakenKey(generated, ctx, isValidPadded, isTaken)
          : generated;
        // Defined properties were already backfilled above, or are impossible
        if (key === null || isTaken(key)) continue;
        const matchingPatterns = matchingPatternSchemas(key, schema);
        const valueSchema = matchingPatterns.length > 0 ? mergeSchemas(matchingPatterns) : genSchema;
        if (isImpossibleSchema(valueSchema)) continue;
        const propCtx = createPropertyContext(childCtx, key);
        const value = yield walkCall(valueSchema, propCtx);
        if (value !== undefined) {
          target[key] = value;
        }
        definedKeys.add(key);
      }
    }

    // Then try to generate properties matching patternProperties
    if (keySchema === undefined || keySchema === true) {
      if (schema.patternProperties && Object.keys(schema.patternProperties).length > 0) {
        const patterns: Array<[string, RegExp]> = [];
        for (const [pattern, patSchema] of Object.entries(schema.patternProperties)) {
          if (isImpossibleSchema(patSchema)) continue;
          try {
            patterns.push([pattern, compilePattern(pattern)]);
          } catch {
            // Invalid regex pattern, skip
          }
        }

        if (patterns.length > 0) {
          let attempts = 0;
          const maxAttempts = 1000;
          const isTaken = (key: string) =>
            key in target || key in inferredProperties || forbiddenKeys.has(key) || excluded.has(key);

          while (Object.keys(target).length < count && attempts < maxAttempts) {
            attempts++;

            const [pattern, regex] = ctx.random.pick(patterns);
            const key = generateKeyMatchingPattern(pattern, regex, ctx, isTaken);

            if (key === null) continue;

            const matchingPatterns = matchingPatternSchemas(key, schema);
            const valueSchema =
              matchingPatterns.length === 1 ? matchingPatterns[0] : mergeSchemas(matchingPatterns);
            if (isImpossibleSchema(valueSchema)) continue;

            const propCtx = createPropertyContext(childCtx, key);
            const value = yield walkCall(valueSchema, propCtx);
            if (value !== undefined) {
              target[key] = value;
            }
            definedKeys.add(key);
          }
        }
      }

      // Fall back to additionalProperties if still need more
      if (Object.keys(target).length < count && genSchema !== false) {
        let attempts = 0;
        const maxAttempts = 1000;
        while (Object.keys(target).length < count && attempts < maxAttempts) {
          attempts++;
          const key = `prop${ctx.random.int(0, 99999)}`;
          if (!Object.hasOwn(target, key) && !excluded.has(key) && !forbiddenKeys.has(key)) {
            const propCtx = createPropertyContext(childCtx, key);
            const value = yield walkCall(genSchema, propCtx);
            if (value !== undefined) {
              target[key] = value;
            }
            definedKeys.add(key);
          }
        }
      }
    }
  }

  if (Object.keys(result).length < minProps) {
    // Use defined optional properties that were not selected first
    const unselected = ctx.random.shuffle(
      Object.keys(inferredProperties).filter((key) => !(key in result) && !forbiddenKeys.has(key) && !isImpossibleSchema(inferredProperties[key]))
    );
    for (const key of unselected) {
      if (Object.keys(result).length >= minProps) break;
      const propCtx = createPropertyContext(childCtx, key);
      const value = yield walkCall(mergeMatchingPatterns(key, inferredProperties[key], schema), propCtx);
      if (value !== undefined) {
        result[key] = value;
      }
    }

    yield* fillAdditionalProperties(result, minProps);

    yield* applyDependencies();

    // Check if we still can't meet minProperties
    if (Object.keys(result).length < minProps) {
      const definedPropsList = Object.keys(inferredProperties).join(", ");
      const reason = schema.propertyNames !== undefined && schema.propertyNames !== true ? "propertyNames allows too few keys" : "additionalProperties is false";
      throw new Error(`properties '${definedPropsList}' were not found while ${reason} in ${ctx.path}`);
    }
  }

  // Respect maxProperties — trim optional props
  if (maxProps !== undefined && Object.keys(result).length > maxProps) {
    const keys = Object.keys(result);
    const toRemove = keys.filter((k) => !required.has(k));
    ctx.random.shuffle(toRemove);
    const entries = getDependentRequiredEntries(schema);
    if (entries.length === 0 || keys.length - toRemove.length <= maxProps) {
      while (Object.keys(result).length > maxProps && toRemove.length > 0) {
        const key = toRemove.pop()!;
        delete result[key];
      }
    } else {
      // The old trim protected requirements of optional triggers even after
      // removing the trigger. Retry from the original keys, not a partially
      // trimmed object (which may have already lost feasible alternatives).
      const dependencies = [...entries, ...matchedRequirements];
      const schemaTriggers = new Set(schemaDependencies.keys());
      const available = new Set(keys);
      const eligible = (key: string) => {
        if (forbiddenKeys.has(key) || (schemaTriggers.has(key) && !available.has(key))) return false;
        const property = inferredProperties[key];
        const patterns = matchingPatternSchemas(key, schema);
        if (property !== undefined) {
          return !isImpossibleSchema(property) && !patterns.some(isImpossibleSchema);
        }
        return patterns.length > 0
          ? !patterns.some(isImpossibleSchema)
          : schema.additionalProperties !== false && !isImpossibleSchema(schema.additionalProperties ?? true);
      };
      const candidates = Object.keys(inferredProperties).filter(eligible);
      for (const key of candidates) available.add(key);
      for (const [trigger, deps] of dependencies) {
        for (const key of [trigger, ...deps]) {
          if (eligible(key)) available.add(key);
        }
      }
      let selected = selectDependencyKeys(dependencies, keys, candidates, available, inferredRequired, minProps, maxProps);
      const fillers: Record<string, unknown> = {};
      if (!selected && minProps > 0) {
        // A satisfiable schema may need new independent pattern/additional
        // keys instead of the original optional dependency group.
        const excluded = new Set([...available, ...schemaTriggers, ...dependencies.flatMap(([trigger, deps]) => [trigger, ...deps])]);
        yield* fillAdditionalProperties(fillers, minProps, excluded);
        const fillerKeys = Object.keys(fillers);
        for (const key of fillerKeys) available.add(key);
        selected = selectDependencyKeys(dependencies, keys, [...candidates, ...fillerKeys], available, inferredRequired, minProps, maxProps);
      }
      if (!selected) {
        throw new Error(`Cannot satisfy property dependencies with minProperties ${minProps} and maxProperties ${maxProps} at ${ctx.path}`);
      }
      for (const key of selected) {
        if (Object.hasOwn(result, key)) continue;
        if (Object.hasOwn(fillers, key)) {
          result[key] = fillers[key];
        } else if (inferredProperties[key] !== undefined) {
          const propCtx = createPropertyContext(childCtx, key);
          const value = yield walkCall(mergeMatchingPatterns(key, inferredProperties[key], schema), propCtx);
          if (value !== undefined) result[key] = value;
        } else {
          yield* generateMissingProperty(schema, inferredProperties, result, definedKeys, childCtx, key);
        }
        if (!Object.hasOwn(result, key)) {
          throw new Error(`Cannot generate required property '${key}' at ${ctx.path}`);
        }
      }
      for (const key of keys) {
        if (!selected.has(key)) delete result[key];
      }
    }
  }

  // Apply pruneProperties - remove specified properties recursively
  if (ctx.pruneProperties && ctx.pruneProperties.length > 0) {
    pruneObjectProperties(result, ctx.pruneProperties);
  }

  // Resolve template properties - replace #{propName} with generated values
  resolveTemplates(result, inferredProperties);
  checkForbiddenTriggers(Object.keys(result));

  return result;
}

/**
 * Resolve template properties in the generated object.
 * Replaces #{propName} with the generated values.
 */
function resolveTemplates(
  result: Record<string, unknown>,
  properties: Record<string, JsonSchema>
): void {
  for (const [key, propSchema] of Object.entries(properties)) {
    if (typeof propSchema !== "object" || propSchema === null) continue;
    
    const schema = propSchema as JsonSchemaObject;
    if (schema.template === undefined) continue;
    
    const template = schema.template;
    if (typeof template !== "string") continue;
    
    // Replace #{propName} with the generated value
    const resolved = template.replace(/#\{(\w+)\}/g, (_, propName) => {
      const value = result[propName];
      return value !== undefined ? String(value) : "";
    });
    
    result[key] = resolved;
  }
}

const KEY_PADDING_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";

function randomKeyPadding(ctx: GenerateContext): string {
  const len = ctx.random.int(1, 6);
  let out = "";
  for (let i = 0; i < len; i++) {
    out += KEY_PADDING_CHARS[ctx.random.int(0, KEY_PADDING_CHARS.length - 1)];
  }
  return out;
}

const PADDABLE_PROPERTY_NAME_KEYWORDS = new Set([
  "type",
  "pattern",
  "minLength",
  "maxLength",
  "allOf",
]);

function collectPaddableConstraints(
  schema: JsonSchema,
  patterns: RegExp[] = [],
  bounds: { minLength: number; maxLength: number } = { minLength: 0, maxLength: Infinity },
): { patterns: RegExp[]; minLength: number; maxLength: number } | null {
  if (typeof schema !== "object" || schema === null) {
    return null;
  }
  for (const key of Object.keys(schema)) {
    if (!PADDABLE_PROPERTY_NAME_KEYWORDS.has(key)) {
      return null;
    }
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.includes("string")) return null;
  }
  if (schema.pattern !== undefined) {
    try {
      patterns.push(compilePattern(schema.pattern));
    } catch {
      return null;
    }
  }
  if (schema.minLength !== undefined) {
    bounds.minLength = Math.max(bounds.minLength, schema.minLength);
  }
  if (schema.maxLength !== undefined) {
    bounds.maxLength = Math.min(bounds.maxLength, schema.maxLength);
  }
  if (schema.allOf !== undefined) {
    for (const sub of schema.allOf) {
      if (!collectPaddableConstraints(sub, patterns, bounds)) return null;
    }
  }
  return { patterns, minLength: bounds.minLength, maxLength: bounds.maxLength };
}

function padTakenKey(
  key: string,
  ctx: GenerateContext,
  isValid: (candidate: string) => boolean,
  isTaken: (candidate: string) => boolean
): string | null {
  const pad = randomKeyPadding(ctx);
  const suffixed = key + pad;
  if (isValid(suffixed) && !isTaken(suffixed)) {
    return suffixed;
  }
  const prefixed = pad + key;
  if (isValid(prefixed) && !isTaken(prefixed)) {
    return prefixed;
  }
  return null;
}

function generateKeyMatchingPattern(
  pattern: string,
  regex: RegExp,
  ctx: GenerateContext,
  isTaken: (key: string) => boolean
): string | null {
  const key = generateFromRegex(pattern, ctx.random);
  if (!regex.test(key)) {
    return null;
  }
  if (!isTaken(key)) {
    return key;
  }

  return padTakenKey(key, ctx, (candidate) => regex.test(candidate), isTaken);
}

function pruneObjectProperties(obj: unknown, propertiesToPrune: string[]): void {
  if (typeof obj !== "object" || obj === null) {
    return;
  }

  if (Array.isArray(obj)) {
    for (const item of obj) {
      pruneObjectProperties(item, propertiesToPrune);
    }
    return;
  }

  const record = obj as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (propertiesToPrune.includes(key)) {
      delete record[key];
    } else {
      pruneObjectProperties(record[key], propertiesToPrune);
    }
  }
}

/**
 * Generate a stub value for a given JSON Schema type when maxDepth is reached.
 * This ensures required properties still get valid (if minimal) values.
 */
function generateStubValue(type: string | string[] | undefined): unknown {
  const resolvedType = Array.isArray(type) ? type[0] : type;
  switch (resolvedType) {
    case "string":
      return "";
    case "number":
    case "integer":
      return 0;
    case "boolean":
      return false;
    case "null":
      return null;
    case "array":
      return [];
    case "object":
      return {};
    default:
      // If no type specified, default to null
      return null;
  }
}
