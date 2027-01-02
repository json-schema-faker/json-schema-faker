import type { JsonSchema, JsonSchemaObject, GenerateContext, RootAnchors } from "./types.js";
import { mergeRefSiblings } from "./merge.js";
import { resolveFragment } from "./remote-resolver.js";
import { type Gen, isPromiseLike } from "./coroutine.js";
import { SUBSCHEMA_KEYWORDS, SUBSCHEMA_MAP_KEYWORDS } from "./utils/schema-keywords.js";

function* callRefResolverGen(ref: string, ctx: GenerateContext): Gen<JsonSchema> {
  ctx.anchors.onlyResource = false;
  const raw = ctx.refResolver!(ref);
  if (ctx.__sync && isPromiseLike(raw)) {
    // Swallow the rejection so it doesn't surface as an unhandled promise
    // rejection after we throw synchronously below.
    Promise.resolve(raw).catch(() => {});
    throw new Error(`Cannot use async refResolver in generateSync(): resolving '${ref}' returned a Promise`);
  }
  return (yield raw) as JsonSchema;
}

export function buildRefRegistry(schema: JsonSchema): Map<string, JsonSchema> {
  const registry = new Map<string, JsonSchema>();

  if (typeof schema === "boolean") return registry;

  // Register $id (Draft 2019-09+ style - also used in properties)
  if (schema.$id && typeof schema === "object") {
    const schemaObj = schema as JsonSchemaObject;
    const $id = schemaObj.$id!;
    const { $id: _, ...schemaWithoutId } = schemaObj;
    registry.set($id, schemaWithoutId);
  }

  // Register $defs
  if (schema.$defs) {
    for (const [name, def] of Object.entries(schema.$defs)) {
      registry.set(`#/$defs/${name}`, def);
    }
  }

  return registry;
}

export interface ResolvedRef {
  schema: JsonSchema;
  ctx: GenerateContext;
}

export function* resolveRefGen(
  schema: JsonSchemaObject,
  ctx: GenerateContext
): Gen<ResolvedRef> {
  const ref = schema.$ref;
  if (!ref) return { schema, ctx };

  // Check if next ref depth would exceed max
  const nextRefDepth = ctx.refDepth + 1;
  if (ctx.refDepthMax !== undefined && nextRefDepth >= ctx.refDepthMax) {
    // Return empty schema - walk will pick a random type and generate something.
    // The array generator will check refDepthReached and return empty array.
    return { schema: {}, ctx: { ...ctx, refDepthReached: true } };
  }

  // Check cycle detection - when refDepthMax is set, ignore maxDepth for $ref resolution
  if (ctx.refStack.has(ref)) {
    if (ctx.refDepthMax !== undefined) {
      // With refDepthMax set, use >= to stop at exactly the max depth
      if (ctx.refDepth >= ctx.refDepthMax) {
        // Return empty schema - array generator will check refDepthReached
        return { schema: {}, ctx: { ...ctx, refDepthReached: true } };
      }
    } else if (ctx.depth >= ctx.maxDepth) {
      return { schema: { type: "null" }, ctx };
    }
  }

  let resolved: JsonSchema | undefined;
  let baseSchema: JsonSchema | undefined;

  if (ref.startsWith("#/")) {
    resolved = ctx.refRegistry.get(ref);
    // Fallback: JSON pointer walk against the root schema.
    // Handles any arbitrary path (#/definitions/…, #/components/schemas/…, etc.)
    // without enumerating every possible keyword upfront.
    // Guard: skip bare "#/" — resolveJsonPointer treats "/" as root, which would
    // silently self-reference instead of throwing "Unresolved $ref".
    if (resolved === undefined && ref.length > 2) {
      const root = ctx.refRegistry.get("#");
      if (root !== undefined && typeof root === "object") {
        try { resolved = resolveFragment(root, ref.slice(1)); } catch { /* unresolvable */ }
      }
    }
    // If still not found, try refResolver (e.g. for OpenAPI-style #/components/schemas/... refs)
    if (resolved === undefined && ctx.refResolver) {
      resolved = yield* callRefResolverGen(ref, ctx);
      if (resolved !== undefined) {
        ctx.refRegistry.set(ref, resolved);
      }
    }
  } else if (ref === "#") {
    resolved = ctx.refRegistry.get("#") ?? {};
  } else {
    // Check registry first for non-fragment refs
    resolved = ctx.refRegistry.get(ref) ?? resolveAnchor(schema, ctx.anchors);

    // If not in registry and we have a refResolver, try that
    if (resolved === undefined && ctx.refResolver) {
      baseSchema = yield* callRefResolverGen(ref, ctx);

      // Extract the fragment from the full schema if the ref has a fragment
      const hashIndex = ref.indexOf("#");
      if (hashIndex !== -1) {
        const fragment = ref.slice(hashIndex + 1);
        if (fragment) {
          resolved = resolveFragment(baseSchema, fragment);
        } else {
          resolved = baseSchema;
        }
      } else {
        resolved = baseSchema;
      }

      // Register the remote schema's $defs in the registry
      if (baseSchema && typeof baseSchema === "object" && baseSchema !== null) {
        const fetchedSchema = baseSchema as JsonSchemaObject;
        if (fetchedSchema.$defs) {
          for (const [name, def] of Object.entries(fetchedSchema.$defs)) {
            ctx.refRegistry.set(`#/$defs/${name}`, def);
          }
        }
      }
    } else if (resolved === undefined && ctx.__sync) {
      // Sync mode can't fetch remote refs — give a precise, actionable error
      // instead of falling through to the generic "Unresolved $ref" below.
      throw new Error(`Remote $ref '${ref}' cannot be resolved in generateSync(); pre-resolve refs or use generate()`);
    }
  }

  if (resolved === undefined) {
    throw new Error(`Unresolved $ref: ${ref}`);
  }

  // Merge sibling keywords with resolved ref (Draft 2020-12 behavior)
  // Strip pure annotation keywords — they must not override the resolved schema or leak as properties
  const ANNOTATION_KEYWORDS = new Set(['description', 'title', '$comment', 'readOnly', 'writeOnly', 'deprecated']);
  const { $ref, ...siblings } = schema;
  const generativeSiblings = Object.fromEntries(
    Object.entries(siblings).filter(([k]) => !ANNOTATION_KEYWORDS.has(k))
  );
  if (Object.keys(generativeSiblings).length > 0 && typeof resolved === "object" && resolved !== null) {
    resolved = mergeRefSiblings(resolved as JsonSchemaObject, generativeSiblings);
  }

  const newCtx: GenerateContext = {
    ...ctx,
    refStack: new Set([...ctx.refStack, ref]),
    refDepth: ctx.refDepth + 1,
  };

  return { schema: resolved, ctx: newCtx };
}

export function registerRootSchema(
  schema: JsonSchema,
  registry: Map<string, JsonSchema>
): void {
  if (typeof schema === "boolean") return;
  registry.set("#", schema);
  scanDefs(schema, "#", registry);
}

function scanDefs(
  schema: JsonSchemaObject,
  basePath: string,
  registry: Map<string, JsonSchema>
): void {
  // Register $id if present (for inner references) - check BEFORE processing children
  if (schema.$id) {
    const { $id, ...schemaWithoutId } = schema;
    registry.set($id, schemaWithoutId);
  }

  if (schema.$defs) {
    for (const [name, def] of Object.entries(schema.$defs)) {
      const path = `${basePath}/$defs/${name}`;
      registry.set(path, def);
      if (typeof def === "object" && def !== null) {
        scanDefs(def as JsonSchemaObject, path, registry);
      }
    }
  }
  if (schema.properties) {
    for (const [name, prop] of Object.entries(schema.properties)) {
      if (typeof prop === "object" && prop !== null) {
        scanDefs(prop as JsonSchemaObject, `${basePath}/properties/${name}`, registry);
      }
    }
  }
}

function resolveAnchor(schema: JsonSchemaObject, anchors: RootAnchors): JsonSchema | undefined {
  // Merging copies a $ref out of its resource, so an unknown $ref is safe only without other resources
  if (!anchors.onlyResource && !anchors.refs.has(schema)) return undefined;
  return anchors.targets.get(schema.$ref!);
}

// A draft-07 $id of the form "#name" is an anchor and does not start a resource
function startsResource(schema: JsonSchemaObject): boolean {
  return typeof schema.$id === "string" && !schema.$id.startsWith("#");
}

export function collectRootAnchors(root: JsonSchema): RootAnchors {
  const anchors: RootAnchors = { targets: new Map(), refs: new Set(), onlyResource: true };
  const seen = new Set<unknown>();
  const schemas: unknown[] = [root];
  const others: unknown[] = [];

  for (const value of schemas) {
    if (typeof value !== "object" || value === null || seen.has(value)) continue;
    seen.add(value);

    const schema = value as JsonSchemaObject;
    if (schema !== root && startsResource(schema)) {
      anchors.onlyResource = false;
      continue;
    }
    if (typeof schema.$anchor === "string") anchors.targets.set(`#${schema.$anchor}`, schema);
    if (schema.$ref) anchors.refs.add(schema);

    for (const [keyword, child] of Object.entries(schema)) {
      if (SUBSCHEMA_KEYWORDS.has(keyword)) {
        for (const item of Array.isArray(child) ? child : [child]) schemas.push(item);
      } else if (SUBSCHEMA_MAP_KEYWORDS.has(keyword) && typeof child === "object" && child !== null) {
        for (const item of Object.values(child)) schemas.push(item);
      } else {
        others.push(child);
      }
    }
  }

  // JSON pointers reach schemas under any key, such as #/components/schemas/…
  if (anchors.targets.size === 0) return anchors;
  for (const value of others) {
    if (typeof value !== "object" || value === null || seen.has(value)) continue;
    seen.add(value);
    if (startsResource(value as JsonSchemaObject)) anchors.onlyResource = false;
    for (const child of Object.values(value)) others.push(child);
  }
  return anchors;
}
