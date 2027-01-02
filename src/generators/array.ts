import type { JsonSchema, JsonSchemaObject, NormalizedSchemaObject, GenerateContext } from "../types.js";
import { type Gen, walkCall } from "../coroutine.js";
import { mergeSchemas, tupleToPrefixItems } from "../merge.js";
import { resolveRefGen } from "../ref-resolver.js";
import { valueMatchesSchema } from "../utils/schema-match.js";

export function* generateArrayGen(
  input: JsonSchemaObject,
  ctx: GenerateContext
): Gen<unknown[]> {
  const schema = tupleToPrefixItems(input);

  if (ctx.depth >= ctx.maxDepth) {
    const needed = schema.minItems ?? 0;
    return needed > 0 ? Array.from({ length: needed }, () => null) : [];
  }

  // Check if refDepth max was reached - generate stub array respecting minItems
  if (ctx.refDepthReached) {
    const needed = schema.minItems ?? 0;
    return needed > 0 ? Array.from({ length: needed }, () => null) : [];
  }

  // A false prefix item, or items: false after the prefix, ends the valid length
  const prefixItemCount = schema.prefixItems?.length ?? 0;
  const falseAt = schema.prefixItems?.indexOf(false) ?? -1;
  const lengthLimit = falseAt >= 0 ? falseAt : schema.items === false ? prefixItemCount : Infinity;
  if ((schema.minItems ?? 0) > lengthLimit) {
    const reason = falseAt >= 0 ? `prefix item ${falseAt} is false` : `items is false after ${prefixItemCount} prefix items`;
    throw new Error(
      `missing items for ${schema.minItems} in ${ctx.path}: minItems (${schema.minItems}) exceeds the ${lengthLimit} items allowed, ${reason}`
    );
  }

  const childCtxPath = ctx.path === "/" ? "/items" : `${ctx.path}/items`;
  const childCtx: GenerateContext = { ...ctx, depth: ctx.depth + 1, path: childCtxPath };
  const result: unknown[] = [];
  
  // Track if we've hit the ref depth limit
  const maxRefDepth = ctx.refDepthMax;

  // Compute effective min/max. Schema constraints are hard bounds.
  let minItems = ctx.minItems ?? schema.minItems ?? 0;
  let maxItems = ctx.maxItems ?? schema.maxItems ?? Math.max(minItems, ctx.maxDefaultItems);

  // schema.maxItems is a hard upper bound — no output may exceed it
  if (schema.maxItems !== undefined && maxItems > schema.maxItems) {
    maxItems = schema.maxItems;
  }

  // schema.minItems is a hard lower bound — no output may go below it;
  // it overrides ctx.maxItems if necessary to keep the output schema-valid
  if (schema.minItems !== undefined && minItems < schema.minItems) {
    minItems = schema.minItems;
  }

  // Ensure range is valid. When schema.maxItems is set it is the absolute ceiling.
  // When it is not set, schema.minItems drives the floor upward.
  if (maxItems < minItems) {
    if (schema.maxItems !== undefined) {
      // schema.maxItems is the hard cap — clamp minItems down to it
      minItems = maxItems;
    } else {
      // No schema upper bound — let schema.minItems drive maxItems up
      maxItems = minItems;
    }
  }

  if (maxItems > lengthLimit) maxItems = lengthLimit;
  if (minItems > maxItems) minItems = maxItems;

  // When alwaysFakeOptionals is true, use maxItems as the target
  if (ctx.alwaysFakeOptionals) {
    maxItems = Math.max(minItems, maxItems);
  }

  // Track seen values for uniqueItems
  const seen = schema.uniqueItems ? new Set<string>() : null;

  // Helper to add item with uniqueness check
  function* addItemGen(itemSchema: JsonSchema, itemCtx: GenerateContext): Gen<"added" | "omitted" | "failed"> {
    let item = yield walkCall(itemSchema, itemCtx);
    if (item === undefined) {
      return "omitted";
    }

    if (seen) {
      const key = JSON.stringify(item);
      if (seen.has(key)) {
        // Try to generate a unique item (limited attempts)
        for (let attempts = 0; attempts < 50; attempts++) {
          item = yield walkCall(itemSchema, createItemContext(childCtx, result.length));
          if (item === undefined) {
            continue;
          }
          const newKey = JSON.stringify(item);
          if (!seen.has(newKey)) {
            seen.add(newKey);
            result.push(item);
            return "added";
          }
        }
        return "failed"; // Could not generate unique item
      }
      seen.add(key);
    }

    result.push(item);
    return "added";
  }

  // Handle prefixItems (Draft 2020-12 tuple syntax)
  if (schema.prefixItems) {
    for (let i = 0; i < schema.prefixItems.length && result.length < maxItems; i++) {
      const itemCtx = createItemContext(childCtx, i);
      const status = yield* addItemGen(schema.prefixItems[i], itemCtx);
      if (status === "failed") break;
    }
  }

  // Determine target length
  let targetLen: number;
  
  // If refDepth has reached maxRefDepth - 1, don't generate items beyond what minItems requires
  if (maxRefDepth !== undefined && ctx.refDepth >= maxRefDepth - 1) {
    const needed = schema.minItems ?? 0;
    return needed > 0 ? Array.from({ length: needed }, () => null) : [];
  }
  
  const alwaysFakeOptionals = ctx.alwaysFakeOptionals ?? false;
  const useFixedProbabilities = ctx.fixedProbabilities ?? false;
  const optionalsProbability = ctx.optionalsProbability ?? 0.5;

  if (alwaysFakeOptionals) {
    // alwaysFakeOptionals overrides probabilities - generate maximum items
    targetLen = maxItems;
  } else if (useFixedProbabilities) {
    // When using fixed probabilities, deterministically calculate target length
    // based on the probability and the available range
    const availableRange = maxItems - Math.max(minItems, result.length);
    const additionalItems = Math.round(availableRange * optionalsProbability);
    targetLen = Math.max(minItems, result.length) + additionalItems;
  } else {
    targetLen = ctx.random.int(Math.max(minItems, result.length), maxItems);
  }

  // Fill remaining with items schema (items: false means no additional items allowed)
  // Without items, any value is valid; add only what minItems requires
  const additionalItemSchema = schema.items;
  if (additionalItemSchema !== false) {
    const itemSchema: JsonSchema = additionalItemSchema ?? {};
    const fillTo = additionalItemSchema === undefined ? minItems : targetLen;
    let attempts = 0;
    const maxAttempts = Math.max(fillTo * 20, 50);
    while (result.length < fillTo) {
      const status = yield* addItemGen(itemSchema, createItemContext(childCtx, result.length));
      if (status === "added") {
        attempts = 0;
        continue;
      }
      attempts++;
      if (status === "failed" || attempts >= maxAttempts) break;
    }
  }

  function positionSchemaAt(pos: number): JsonSchema | undefined {
    if (pos < prefixItemCount) return schema.prefixItems?.[pos];
    return additionalItemSchema;
  }

  function canPlaceAt(pos: number): boolean {
    return pos < lengthLimit && positionSchemaAt(pos) !== false;
  }

  // Merge the schema of a position (prefix item or additional items) with every
  // contains constraint that has to be satisfied at that position.
  function* mergeAtPosition(
    positionSchema: JsonSchema | undefined,
    containsSchemas: JsonSchema[]
  ): Gen<JsonSchema> {
    let merged: JsonSchema = positionSchema ?? true;
    for (const containsSchema of containsSchemas) {
      merged = yield* mergeSchemaPair(merged, containsSchema);
      if (merged === false) return false;
    }
    return merged;
  }

  function* mergeSchemaPair(positionSchema: JsonSchema, containsSchema: JsonSchema): Gen<JsonSchema> {
    if (positionSchema === false || containsSchema === false) return false;
    if (positionSchema === true) return containsSchema;
    if (containsSchema === true) return positionSchema;
    if (typeof positionSchema !== "object" || positionSchema === null ||
        typeof containsSchema !== "object" || containsSchema === null) {
      return containsSchema;
    }

    const item = yield* resolveRefGen(positionSchema, ctx);
    const own = yield* resolveRefGen(containsSchema, ctx);
    // Past refDepthMax a ref resolves to a {} stub, keep the original schema
    if (item.ctx.refDepthReached || own.ctx.refDepthReached) return containsSchema;
    const itemSchema = item.schema;
    const ownSchema = own.schema;
    if (typeof itemSchema === "boolean" || typeof ownSchema === "boolean") {
      if (!itemSchema || !ownSchema) return false;
      return typeof itemSchema === "object" && typeof ownSchema === "object" ? yield* mergeSchemaPair(itemSchema, ownSchema) : ownSchema;
    }
    const merged: Record<string, unknown> = mergeSchemas([itemSchema, ownSchema]);
    // mergeSchemas drops keywords it does not know (not, if/then/else, extensions), keep them
    for (const [key, value] of Object.entries(ownSchema)) {
      if (!(key in merged)) merged[key] = value;
    }
    for (const [key, value] of Object.entries(itemSchema)) {
      if (!(key in merged)) merged[key] = value;
    }
    return merged as JsonSchemaObject;
  }

  function* tryPlaceAt(
    pos: number,
    insert: boolean,
    containsSchemas: JsonSchema[],
    claimedAt: Map<number, JsonSchema[]>,
    allowShareClaimed: boolean
  ): Gen<boolean> {
    if (!canPlaceAt(pos)) return false;
    if (!insert && claimedAt.has(pos) && !allowShareClaimed) return false;

    const positionSchema = positionSchemaAt(pos);
    const constraints = !insert && claimedAt.has(pos)
      ? [...claimedAt.get(pos)!, ...containsSchemas]
      : containsSchemas;
    const mergedSchema = yield* mergeAtPosition(positionSchema, constraints);
    if (mergedSchema === false) return false;

    const oldKey = !insert && seen ? JSON.stringify(result[pos]) : undefined;
    for (let attempt = 0; attempt < 20; attempt++) {
      const item = yield walkCall(mergedSchema, createItemContext(childCtx, pos));
      if (item === undefined) continue;
      if (!valueMatchesSchema(item, positionSchema, ctx)) continue;
      if (!constraints.every((constraint) => valueMatchesSchema(item, constraint, ctx))) continue;

      const newKey = seen ? JSON.stringify(item) : undefined;
      if (seen && newKey !== undefined && newKey !== oldKey && seen.has(newKey)) continue;

      if (insert) {
        result.splice(pos, 0, item);
        if (seen && newKey !== undefined) seen.add(newKey);
        const shifted = new Map<number, JsonSchema[]>();
        for (const [p, list] of claimedAt) shifted.set(p >= pos ? p + 1 : p, list);
        claimedAt.clear();
        for (const [p, list] of shifted) claimedAt.set(p, list);
        claimedAt.set(pos, containsSchemas);
      } else {
        result[pos] = item;
        if (seen && newKey !== undefined) {
          if (oldKey !== undefined && oldKey !== newKey) seen.delete(oldKey);
          seen.add(newKey);
        }
        claimedAt.set(pos, constraints);
      }
      return true;
    }
    return false;
  }

  function* placeContains(
    rawContains: JsonSchema,
    requestedCount: number,
    distinct: boolean,
    claimedAt: Map<number, JsonSchema[]>
  ): Gen<void> {
    let existingMatches = 0;
    for (let i = 0; i < result.length; i++) {
      if (!valueMatchesSchema(result[i], rawContains, ctx)) continue;
      existingMatches++;
      if (distinct) {
        if (!claimedAt.has(i)) claimedAt.set(i, [rawContains]);
      } else if (!claimedAt.get(i)?.includes(rawContains)) {
        claimedAt.set(i, [...(claimedAt.get(i) ?? []), rawContains]);
      }
    }
    const needed = distinct ? Math.max(0, requestedCount - existingMatches) : existingMatches > 0 ? 0 : 1;

    for (let placedCount = 0; placedCount < needed; placedCount++) {
      let placed = false;
      if (result.length >= prefixItemCount && result.length < maxItems && additionalItemSchema !== false) {
        const pos = ctx.random.int(prefixItemCount, result.length);
        placed = yield* tryPlaceAt(pos, true, [rawContains], claimedAt, !distinct);
      }
      if (!placed) {
        const additionalPositions: number[] = [];
        const prefixPositions: number[] = [];
        for (let i = 0; i < result.length; i++) {
          if (!canPlaceAt(i)) continue;
          if (i >= prefixItemCount) additionalPositions.push(i);
          else prefixPositions.push(i);
        }
        const positions = [...ctx.random.shuffle(additionalPositions), ...ctx.random.shuffle(prefixPositions)];
        for (const pos of positions) {
          placed = yield* tryPlaceAt(pos, false, [rawContains], claimedAt, !distinct);
          if (placed) break;
        }
      }
      if (!placed) break;
    }
  }

  const containsClaimed = new Map<number, JsonSchema[]>();

  // Handle contains
  if (schema.contains) {
    const minContains = schema.minContains ?? 1;
    const maxContains = schema.maxContains ?? Math.max(minContains, 1);
    const containsCount = ctx.random.int(minContains, maxContains);
    yield* placeContains(schema.contains, containsCount, true, containsClaimed);
  }

  // Handle containsAll: multiple contains constraints collected from allOf merging
  if (schema.containsAll) {
    for (const containsAllSchema of schema.containsAll) {
      yield* placeContains(containsAllSchema, 1, false, containsClaimed);
    }
  }

  // Handle uniqueItems - fill up to minItems if needed
  if (schema.uniqueItems && result.length > 0) {
    return yield* fillUniqueItemsGen(result, schema, childCtx, minItems, maxItems, seen!);
  }

  return result;
}

function* fillUniqueItemsGen(
  arr: unknown[],
  schema: NormalizedSchemaObject,
  ctx: GenerateContext,
  minItems: number,
  maxItems: number,
  seen: Set<string>
): Gen<unknown[]> {
  const itemSchema: JsonSchema = schema.items ?? {};

  // Try to fill up to minItems with unique values
  let attempts = 0;
  const maxAttempts = 100;

  while (arr.length < minItems && attempts < maxAttempts) {
    attempts++;
    const item = yield walkCall(itemSchema, createItemContext(ctx, arr.length));
    if (item === undefined) {
      continue;
    }
    const key = JSON.stringify(item);

    if (!seen.has(key)) {
      seen.add(key);
      arr.push(item);
    }
  }

  // Trim to maxItems if needed
  while (arr.length > maxItems) {
    arr.pop();
  }

  return arr;
}

function createItemContext(ctx: GenerateContext, index: number): GenerateContext {
  const outputPath = ctx.outputPath === "/" ? `/${index}` : `${ctx.outputPath}/${index}`;

  return {
    ...ctx,
    path: `${ctx.path}/${index}`,
    outputPath,
  };
}
