import type { JsonSchema, JsonSchemaObject, GenerateContext } from "../types.js";
import { type Gen, walkCall } from "../coroutine.js";
import { mergeSchemas } from "../merge.js";
import { resolveRefGen } from "../ref-resolver.js";
import { type Conditional, conditionalBranches, elseBranch } from "./conditional.js";
import { matchesScalar } from "../utils/scalar-match.js";

function* resolveSchemaRefGen(schema: JsonSchemaObject, ctx: GenerateContext): Gen<JsonSchemaObject> {
  if (!schema.$ref) return schema;
  const resolved = yield* resolveRefGen(schema, ctx);
  return resolved.schema as JsonSchemaObject;
}

function* resolveAllOfRefsGen(allOf: JsonSchema[], ctx: GenerateContext): Gen<JsonSchemaObject[]> {
  const resolved: JsonSchemaObject[] = [];
  for (const item of allOf) {
    if (typeof item === "object" && item !== null && "$ref" in item) {
      const res = yield* resolveSchemaRefGen(item as JsonSchemaObject, ctx);
      resolved.push(res);
    } else if (typeof item === "object" && item !== null) {
      resolved.push(item as JsonSchemaObject);
    }
  }
  return resolved;
}

export function* generateCompositionGen(
  schema: JsonSchemaObject,
  ctx: GenerateContext
): Gen<unknown> {
  // Extract non-composition keywords as base schema
  const { allOf, anyOf, oneOf, not, if: ifSchema, then: thenSchema, else: elseSchema, ...base } = schema;

  if (allOf) {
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

    const merged = mergeSchemas([base, ...members]);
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
    const branches = ctx.random.shuffle([...oneOf]);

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

      const merged = mergeSchemas([baseWithBranchRequired, branchObj]);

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
    const picked = oneOf[0];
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
    const merged = mergeSchemas([baseWithPickedRequired, pickedObj]);
    const oneOfCtx: GenerateContext = {
      ...ctx,
      optionalsProbability: 0,
      alwaysFakeOptionals: false,
    };
    return yield walkCall(merged, oneOfCtx);
  }

  if (anyOf) {
    // Try each branch until one works
    const branches = ctx.random.shuffle([...anyOf]);

    for (const branch of branches) {
      const merged = mergeSchemas([base, branch]);
      try {
        return yield walkCall(merged, ctx);
      } catch {
        // Try next branch
      }
    }
    // If all fail, try the first one anyway
    const picked = anyOf[0];
    const merged = mergeSchemas([base, picked]);
    return yield walkCall(merged, ctx);
  }

  if (ifSchema !== undefined) {
    return yield* generateConditionalGen(base, ifSchema, thenSchema, elseSchema, ctx);
  }

  if (not) {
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

function* generateNotGen(
  base: JsonSchemaObject,
  not: JsonSchema,
  ctx: GenerateContext
): Gen<unknown> {
  if (typeof not === "boolean") {
    if (not === true) {
      // not true = nothing is valid — shouldn't happen
      throw new Error(`Cannot generate value for 'not: true' at ${ctx.path}`);
    }
    // not false = everything is valid
    return yield walkCall(base, ctx);
  }

  // Simple type avoidance
  if (not.type && !not.enum && !not.const) {
    const excludedTypes = Array.isArray(not.type) ? [...not.type] : [not.type];
    // Every integer is also a number
    if (excludedTypes.includes("number")) excludedTypes.push("integer");
    const allTypes = ["string", "number", "integer", "boolean", "null", "object", "array"];
    const candidates = base.type === undefined ? allTypes : Array.isArray(base.type) ? base.type : [base.type];
    const allowed = candidates.filter((t) => !excludedTypes.includes(t));

    if (allowed.length > 0) {
      const type = ctx.random.pick(allowed);
      const merged = mergeSchemas([base, { type }]);
      return yield walkCall(merged, ctx);
    }
    // With other keywords in `not`, a value of an excluded type can still fail them
    if (Object.keys(not).every((key) => key === "type")) {
      throw new Error(`Cannot generate value for 'not: { type: ${JSON.stringify(not.type)} }' with type ${JSON.stringify(base.type)} at ${ctx.path}`);
    }
  }

  // Enum exclusion: if not has enum, generate base and hope it doesn't match
  // For const exclusion, generate and retry
  if (not.const !== undefined || not.enum !== undefined) {
    const excluded = not.enum ?? [not.const];
    const excludedSet = new Set(excluded.map((v) => JSON.stringify(v)));
    for (let i = 0; i < 20; i++) {
      const value = yield walkCall(base, ctx);
      if (!excludedSet.has(JSON.stringify(value))) {
        return value;
      }
    }
  }

  // None of the schemas in anyOf may match
  const excluded = Object.keys(not).length === 1 && not.anyOf ? not.anyOf : [not];

  // Exclude a property or its value, as if `not` was an `if` that must fail.
  // The random picks for one schema can rule out all options for the next one
  for (let i = 0; i < (excluded.length > 1 ? 10 : 1); i++) {
    let negated: JsonSchemaObject | undefined = base;
    for (const schema of excluded) {
      negated = negated && elseBranch(negated, { if: schema }, ctx.random);
    }
    if (!negated) continue;
    try {
      return yield walkCall(negated, ctx);
    } catch {
      // Try other picks, or fall back to the base schema
    }
  }

  // Retry strings and numbers that match. Other values are not checked
  let value: unknown;
  for (let i = 0; i < 100; i++) {
    value = yield walkCall(base, ctx);
    if (!excluded.some((schema) => matchesScalar(value, schema))) break;
  }
  return value;
}
