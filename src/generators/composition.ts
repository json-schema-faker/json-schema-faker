import type { JsonSchema, JsonSchemaObject, GenerateContext } from "../types.js";
import { type Gen, walkCall } from "../coroutine.js";
import { mergeSchemas } from "../merge.js";
import { resolveRefGen } from "../ref-resolver.js";
import { type Conditional, conditionalBranches } from "./conditional.js";

function* resolveSchemaRefGen(schema: JsonSchema, ctx: GenerateContext): Gen<JsonSchema> {
  if (typeof schema === "boolean" || !schema.$ref) return schema;
  const resolved = yield* resolveRefGen(schema, ctx);
  return resolved.schema;
}

function* resolveAllOfRefsGen(allOf: JsonSchema[], ctx: GenerateContext): Gen<JsonSchemaObject[]> {
  const resolved: JsonSchemaObject[] = [];
  for (const item of allOf) {
    const member = yield* resolveSchemaRefGen(item, ctx);
    if (member === false) {
      throw new Error(`Cannot generate value for 'false' schema at ${ctx.path}`);
    }
    if (member !== true) resolved.push(member);
  }
  return resolved;
}

function possibleBranches(branches: JsonSchema[], ctx: GenerateContext): JsonSchema[] {
  const possible = branches.filter((branch) => branch !== false);
  if (possible.length === 0 && branches.length > 0) {
    throw new Error(`Cannot generate value for 'false' schema at ${ctx.path}`);
  }
  return possible;
}

function hasConditional(schema: JsonSchema): boolean {
  return typeof schema === "object" && schema !== null && schema.if !== undefined;
}

export function* generateCompositionGen(
  schema: JsonSchemaObject,
  ctx: GenerateContext
): Gen<unknown> {
  // Extract non-composition keywords as base schema
  const { allOf, anyOf, oneOf, not, if: ifSchema, then: thenSchema, else: elseSchema, ...base } = schema;

  // mergeSchemas drops if/then/else, and allOf, anyOf and oneOf may constrain the
  // same value. Turn the picked branch into a member of allOf in these cases, so
  // that the remaining keywords are applied too
  function mergeBranch(own: JsonSchemaObject, branch: JsonSchema, others: JsonSchemaObject): JsonSchemaObject {
    if (Object.keys(others).length === 0 && !hasConditional(branch)) return mergeSchemas([own, branch]);
    return { ...own, ...others, allOf: [...(allOf ?? []), branch] };
  }

  const siblings: JsonSchemaObject = {
    ...(allOf && { allOf }),
    ...(not !== undefined && { not }),
    ...(ifSchema !== undefined && { if: ifSchema, then: thenSchema, else: elseSchema }),
  };

  if (allOf && !anyOf && !oneOf) {
    const resolvedRefs = yield* resolveAllOfRefsGen(allOf, ctx);

    // mergeSchemas has no way to combine several if/then/else, so set them
    // aside and apply each one to the merged schema in turn
    const conditionals: Conditional[] = [];
    if (ifSchema !== undefined) {
      conditionals.push({ if: ifSchema, then: thenSchema, else: elseSchema });
    }
    const members = resolvedRefs.map((member) => {
      if (member.if === undefined) return member;
      const { if: memberIf, then: memberThen, else: memberElse, ...rest } = member;
      conditionals.push({ if: memberIf, then: memberThen, else: memberElse });
      return rest;
    });

    const baseWithNot = not !== undefined ? { ...base, not } : base;
    const merged = mergeSchemas([baseWithNot, ...members]);
    if (conditionals.length === 0) {
      return yield walkCall(merged, ctx);
    }

    const resolvedConditionals: Conditional[] = [];
    for (const cond of conditionals) {
      resolvedConditionals.push(yield* resolveConditionalRefsGen(cond, ctx));
    }

    // Try the seeded picks first, then each conditional's other branch, as
    // generateConditionalGen does for a single conditional
    for (const choice of [0, 1]) {
      let candidate = merged;
      for (const cond of resolvedConditionals) {
        const branches = conditionalBranches(candidate, cond, ctx.random);
        const branch = branches[choice] ?? branches[0];
        if (branch) candidate = branch;
      }
      try {
        return yield walkCall(candidate, ctx);
      } catch {
        // Try the other branches
      }
    }
    return yield walkCall(merged, ctx);
  }

  if (oneOf) {
    const possible = possibleBranches(oneOf, ctx);
    const branches = ctx.random.shuffle([...possible]);
    const others: JsonSchemaObject = { ...siblings, ...(anyOf && { anyOf }) };

    // Get required from base schema (from allOf merging)
    const baseRequired = base.required ?? [];

    for (const branch of branches) {
      let branchObj = typeof branch === "object" && branch !== null ? branch : {};

      // Resolve $ref if present to get the actual schema with required properties
      if (branchObj.$ref) {
        const resolved = yield* resolveRefGen(branchObj, ctx);
        branchObj = resolved.schema as JsonSchemaObject;
      }

      const branchRequired = branchObj.required ?? [];
      // Combine base required with branch required (union)
      const combinedRequired = [...new Set([...baseRequired, ...branchRequired])];

      // Build base with properties but with combined required
      // Also set optionalsProbability to 0 to only generate required properties
      const baseWithBranchRequired: JsonSchemaObject = {
        ...base,
        required: combinedRequired
      };

      const merged = mergeBranch(baseWithBranchRequired, branchObj, others);

      // Create context with optionalsProbability: 0 to only generate required properties
      const oneOfCtx: GenerateContext = {
        ...ctx,
        optionalsProbability: 0,
        alwaysFakeOptionals: false,
      };

      try {
        return yield walkCall(merged, oneOfCtx);
      } catch {
        // Try next branch
      }
    }
    // If all fail, try the first one anyway
    const picked = possible[0];
    let pickedObj = typeof picked === "object" && picked !== null ? picked : {};

    // Resolve $ref if present to get the actual schema with required properties
    if (pickedObj.$ref) {
      const resolved = yield* resolveRefGen(pickedObj, ctx);
      pickedObj = resolved.schema as JsonSchemaObject;
    }

    const pickedRequired = pickedObj.required ?? [];
    const combinedRequired = [...new Set([...baseRequired, ...pickedRequired])];
    const baseWithPickedRequired: JsonSchemaObject = {
      ...base,
      required: combinedRequired
    };
    const merged = mergeBranch(baseWithPickedRequired, pickedObj, others);
    const oneOfCtx: GenerateContext = {
      ...ctx,
      optionalsProbability: 0,
      alwaysFakeOptionals: false,
    };
    return yield walkCall(merged, oneOfCtx);
  }

  if (anyOf) {
    // Try each branch until one works
    const possible = possibleBranches(anyOf, ctx);
    const branches = ctx.random.shuffle([...possible]);

    for (const branch of branches) {
      const merged = mergeBranch(base, branch, siblings);
      try {
        return yield walkCall(merged, ctx);
      } catch {
        // Try next branch
      }
    }
    // If all fail, try the first one anyway
    const picked = possible[0];
    const merged = mergeBranch(base, picked, siblings);
    return yield walkCall(merged, ctx);
  }

  if (ifSchema !== undefined) {
    const baseWithNot = not !== undefined ? { ...base, not } : base;
    return yield* generateConditionalGen(baseWithNot, ifSchema, thenSchema, elseSchema, ctx);
  }

  if (not !== undefined) {
    return yield* generateNotGen(base, not, ctx);
  }

  return yield walkCall(base, ctx);
}

function* generateConditionalGen(
  base: JsonSchemaObject,
  ifSchema: JsonSchema,
  thenSchema: JsonSchema | undefined,
  elseSchema: JsonSchema | undefined,
  ctx: GenerateContext
): Gen<unknown> {
  const cond = yield* resolveConditionalRefsGen({ if: ifSchema, then: thenSchema, else: elseSchema }, ctx);
  for (const branch of conditionalBranches(base, cond, ctx.random)) {
    try {
      return yield walkCall(branch, ctx);
    } catch {
      // Try the other branch
    }
  }

  // Fallback: just try base schema
  return yield walkCall(base, ctx);
}

// A branch whose $ref cannot be resolved is marked unusable (false) instead of
// failing generation, so the other branch can still apply. An unresolvable
// `if` can never be satisfied, so only `else` applies.
function* resolveConditionalRefsGen(cond: Conditional, ctx: GenerateContext): Gen<Conditional> {
  const resolved: Conditional = { ...cond };
  for (const key of ["if", "then", "else"] as const) {
    const schema = cond[key];
    if (typeof schema === "object" && schema !== null) {
      try {
        resolved[key] = yield* resolveSchemaRefGen(schema, ctx);
      } catch {
        resolved[key] = false;
      }
    }
  }
  return resolved;
}

function matchesExcludedType(value: unknown, excluded: Set<string>): boolean {
  if (value === null) return excluded.has("null");
  if (Array.isArray(value)) return excluded.has("array");
  if (typeof value === "number") {
    return excluded.has("number") || (Number.isInteger(value) && excluded.has("integer"));
  }
  return excluded.has(typeof value);
}

function* collectNotSchemasGen(
  schema: JsonSchema,
  ctx: GenerateContext,
  seen = new Set<string>()
): Gen<JsonSchema[]> {
  let resolved = schema;
  if (typeof schema === "object" && schema !== null && schema.$ref) {
    if (seen.has(schema.$ref)) return [schema];
    seen.add(schema.$ref);
    resolved = yield* resolveSchemaRefGen(schema, ctx);
  }
  if (
    typeof resolved === "object" &&
    resolved !== null &&
    Array.isArray(resolved.anyOf) &&
    Object.keys(resolved).length === 1
  ) {
    const flat: JsonSchema[] = [];
    for (const branch of resolved.anyOf) {
      flat.push(...(yield* collectNotSchemasGen(branch, ctx, seen)));
    }
    return flat;
  }
  return [resolved];
}

function* generateNotGen(
  base: JsonSchemaObject,
  not: JsonSchema,
  ctx: GenerateContext
): Gen<unknown> {
  const forbidden = (yield* collectNotSchemasGen(not, ctx)).filter((item) => item !== false);
  if (forbidden.includes(true)) {
    throw new Error(`Cannot generate value for 'not: true' at ${ctx.path}`);
  }
  if (forbidden.length === 0) {
    return yield walkCall(base, ctx);
  }

  const allTypes = ["string", "number", "integer", "boolean", "null", "object", "array"];
  const pureExcludedTypes = new Set<string>();
  const allExcludedTypes = new Set<string>();
  const addTypes = (set: Set<string>, type: string | string[]) => {
    for (const t of Array.isArray(type) ? type : [type]) {
      set.add(t);
      if (t === "number") set.add("integer");
    }
  };

  const excludedValues: unknown[] = [];
  for (const item of forbidden) {
    if (typeof item !== "object" || item === null) continue;
    if (item.type && !item.enum && !item.const) {
      addTypes(allExcludedTypes, item.type);
      if (Object.keys(item).every((key) => key === "type")) {
        addTypes(pureExcludedTypes, item.type);
      }
    }
    if (item.const !== undefined || item.enum !== undefined) {
      if (item.enum !== undefined) excludedValues.push(...item.enum);
      else excludedValues.push(item.const);
    }
  }

  let effectiveBase = base;

  if (pureExcludedTypes.size > 0) {
    if (effectiveBase.const !== undefined && matchesExcludedType(effectiveBase.const, pureExcludedTypes)) {
      throw new Error(
        `Cannot generate value for 'not' excluding const ${JSON.stringify(effectiveBase.const)} at ${ctx.path}`
      );
    }
    if (effectiveBase.enum !== undefined) {
      const remaining = effectiveBase.enum.filter((v) => !matchesExcludedType(v, pureExcludedTypes));
      if (remaining.length === 0) {
        throw new Error(`Cannot generate value for 'not' excluding all enum values at ${ctx.path}`);
      }
      effectiveBase = { ...effectiveBase, enum: remaining };
    }
  }

  if (allExcludedTypes.size > 0 && effectiveBase.const === undefined && effectiveBase.enum === undefined) {
    const candidates =
      effectiveBase.type === undefined
        ? allTypes
        : Array.isArray(effectiveBase.type)
          ? effectiveBase.type
          : [effectiveBase.type];
    const preferredAllowed = candidates.filter((t) => !allExcludedTypes.has(t));
    const strictlyAllowed = candidates.filter((t) => !pureExcludedTypes.has(t));

    if (strictlyAllowed.length === 0) {
      const forbiddenTypes = [...pureExcludedTypes];
      throw new Error(
        `Cannot generate value for 'not: { type: ${JSON.stringify(
          forbiddenTypes.length === 1 ? forbiddenTypes[0] : forbiddenTypes
        )} }' with type ${JSON.stringify(effectiveBase.type)} at ${ctx.path}`
      );
    }

    const allowed = preferredAllowed.length > 0 ? preferredAllowed : strictlyAllowed;
    if (allowed.length < candidates.length || effectiveBase.type === undefined) {
      const narrowedType =
        excludedValues.length > 0 && allowed.length > 1 ? allowed : ctx.random.pick(allowed);
      effectiveBase = mergeSchemas([effectiveBase, { type: narrowedType }]);
    }
  }

  if (excludedValues.length > 0) {
    const excludedSet = new Set(excludedValues.map((v) => JSON.stringify(v)));
    if (effectiveBase.const !== undefined && excludedSet.has(JSON.stringify(effectiveBase.const))) {
      throw new Error(
        `Cannot generate value for 'not' excluding const ${JSON.stringify(effectiveBase.const)} at ${ctx.path}`
      );
    }
    if (effectiveBase.enum !== undefined) {
      const remaining = effectiveBase.enum.filter((v) => !excludedSet.has(JSON.stringify(v)));
      if (remaining.length === 0) {
        throw new Error(`Cannot generate value for 'not' excluding all enum values at ${ctx.path}`);
      }
      return yield walkCall({ ...effectiveBase, enum: remaining }, ctx);
    }
    for (let i = 0; i < 20; i++) {
      const value = yield walkCall(effectiveBase, ctx);
      if (!excludedSet.has(JSON.stringify(value))) {
        return value;
      }
    }
  }

  // Fallback: generate from base
  return yield walkCall(effectiveBase, ctx);
}
