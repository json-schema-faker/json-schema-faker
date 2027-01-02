import type { JsonSchema, JsonSchemaObject, GenerateContext } from "../types.js";
import { type Gen, walkCall } from "../coroutine.js";
import { mergeSchemas } from "../merge.js";
import { resolveRefGen } from "../ref-resolver.js";
import { type Conditional, conditionalBranches } from "./conditional.js";

function refWalkContext(ctx: GenerateContext): GenerateContext {
  const path = ctx.path === "/" ? "/$ref" : `${ctx.path}/$ref`;
  return {
    ...ctx,
    depth: ctx.depth + 1,
    path,
    refDepthReached: ctx.refDepthReached,
  };
}

function* resolveSchemaRefGen(schema: JsonSchema, ctx: GenerateContext): Gen<JsonSchema> {
  if (typeof schema === "boolean" || !schema.$ref) return schema;
  const resolved = yield* resolveRefGen(schema, ctx);
  return resolved.schema;
}

function* resolveAllOfRefsGen(
  allOf: JsonSchema[],
  ctx: GenerateContext
): Gen<{ members: JsonSchemaObject[]; ctx: GenerateContext; cutoff: boolean }> {
  const members: JsonSchemaObject[] = [];
  let refStack = ctx.refStack;
  let refDepth = ctx.refDepth;
  let refDepthReached = ctx.refDepthReached;
  let followedRef = false;

  for (const item of allOf) {
    let member: JsonSchema = item;
    if (typeof item === "object" && item !== null && item.$ref) {
      const resolved = yield* resolveRefGen(item, ctx);
      if (resolved.ctx.refDepth === ctx.refDepth && ctx.refStack.has(item.$ref)) {
        return { members, ctx, cutoff: true };
      }
      member = resolved.schema;
      followedRef = true;
      refStack = new Set([...refStack, ...resolved.ctx.refStack]);
      refDepth = Math.max(refDepth, resolved.ctx.refDepth);
      if (resolved.ctx.refDepthReached) refDepthReached = true;
    }
    if (member === false) {
      throw new Error(`Cannot generate value for 'false' schema at ${ctx.path}`);
    }
    if (member !== true) members.push(member);
  }

  return {
    members,
    ctx: followedRef ? refWalkContext({ ...ctx, refStack, refDepth, refDepthReached }) : ctx,
    cutoff: false,
  };
}

function* resolveOneOfRefGen(
  branchObj: JsonSchemaObject,
  ctx: GenerateContext
): Gen<{ schema: JsonSchemaObject; ctx: GenerateContext; cutoff: boolean }> {
  if (!branchObj.$ref) return { schema: branchObj, ctx, cutoff: false };
  const resolved = yield* resolveRefGen(branchObj, ctx);
  const cutoff = resolved.ctx.refDepth === ctx.refDepth && ctx.refStack.has(branchObj.$ref);
  const schema = typeof resolved.schema === "object" && resolved.schema !== null ? resolved.schema : {};
  return { schema, ctx: cutoff ? ctx : refWalkContext(resolved.ctx), cutoff };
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
    ...(ifSchema !== undefined && { if: ifSchema, then: thenSchema, else: elseSchema }),
  };

  if (allOf && !anyOf && !oneOf) {
    const resolvedAllOf = yield* resolveAllOfRefsGen(allOf, ctx);
    if (resolvedAllOf.cutoff) return null;
    const resolvedRefs = resolvedAllOf.members;
    const allOfCtx = resolvedAllOf.ctx;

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
      return yield walkCall(merged, allOfCtx);
    }

    const resolvedConditionals: Conditional[] = [];
    for (const cond of conditionals) {
      resolvedConditionals.push(yield* resolveConditionalRefsGen(cond, allOfCtx));
    }

    // Try the seeded picks first, then each conditional's other branch, as
    // generateConditionalGen does for a single conditional
    for (const choice of [0, 1]) {
      let candidate = merged;
      for (const cond of resolvedConditionals) {
        const branches = conditionalBranches(candidate, cond, allOfCtx.random);
        const branch = branches[choice] ?? branches[0];
        if (branch) candidate = branch;
      }
      try {
        return yield walkCall(candidate, allOfCtx);
      } catch {
        // Try the other branches
      }
    }
    return yield walkCall(merged, allOfCtx);
  }

  if (oneOf) {
    const possible = possibleBranches(oneOf, ctx);
    const branches = ctx.random.shuffle([...possible]);
    const others: JsonSchemaObject = { ...siblings, ...(anyOf && { anyOf }) };

    // Get required from base schema (from allOf merging)
    const baseRequired = base.required ?? [];

    for (const branch of branches) {
      let branchObj = typeof branch === "object" && branch !== null ? branch : {};
      let branchCtx = ctx;

      // Resolve $ref if present to get the actual schema with required properties
      if (branchObj.$ref) {
        const resolved = yield* resolveOneOfRefGen(branchObj, ctx);
        if (resolved.cutoff) continue;
        branchObj = resolved.schema;
        branchCtx = resolved.ctx;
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
        ...branchCtx,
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
    let pickedCtx = ctx;

    // Resolve $ref if present to get the actual schema with required properties
    if (pickedObj.$ref) {
      const resolved = yield* resolveOneOfRefGen(pickedObj, ctx);
      if (resolved.cutoff) return null;
      pickedObj = resolved.schema;
      pickedCtx = resolved.ctx;
    }

    const pickedRequired = pickedObj.required ?? [];
    const combinedRequired = [...new Set([...baseRequired, ...pickedRequired])];
    const baseWithPickedRequired: JsonSchemaObject = {
      ...base,
      required: combinedRequired
    };
    const merged = mergeBranch(baseWithPickedRequired, pickedObj, others);
    const oneOfCtx: GenerateContext = {
      ...pickedCtx,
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

  // Fallback: generate from base
  return yield walkCall(base, ctx);
}
