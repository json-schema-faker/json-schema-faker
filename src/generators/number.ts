import type { JsonSchemaObject, GenerateContext } from "../types.js";

const DEFAULT_LIMIT = 1000;

export function generateNumber(
  schema: JsonSchemaObject,
  ctx: GenerateContext,
  asInteger = false
): number {
  let min = -DEFAULT_LIMIT;
  let max = DEFAULT_LIMIT;
  let exclusiveMin = false;
  let exclusiveMax = false;

  if (schema.minimum !== undefined) min = schema.minimum;
  if (schema.maximum !== undefined) max = schema.maximum;

  if (schema.exclusiveMinimum !== undefined && schema.exclusiveMinimum >= (schema.minimum ?? -Infinity)) {
    min = schema.exclusiveMinimum;
    exclusiveMin = true;
  }
  if (schema.exclusiveMaximum !== undefined && schema.exclusiveMaximum <= (schema.maximum ?? Infinity)) {
    max = schema.exclusiveMaximum;
    exclusiveMax = true;
  }

  const hasMin = schema.minimum !== undefined || exclusiveMin;
  const hasMax = schema.maximum !== undefined || exclusiveMax;
  const isEmpty = exclusiveMin || exclusiveMax ? min >= max : min > max;
  if (isEmpty && !hasMax && schema.multipleOf === undefined) max = min + DEFAULT_LIMIT;
  if (isEmpty && !hasMin) min = max - DEFAULT_LIMIT;

  if (schema.multipleOf !== undefined) {
    return generateMultipleOf(schema.multipleOf, min, max, exclusiveMin, exclusiveMax, ctx);
  }

  if (asInteger) {
    const lo = exclusiveMin ? Math.floor(min) + 1 : Math.ceil(min);
    const hi = exclusiveMax ? Math.ceil(max) - 1 : Math.floor(max);
    return ctx.random.int(lo, hi);
  }

  const lo = exclusiveMin ? min + Number.EPSILON : min;
  const hi = exclusiveMax ? max - Number.EPSILON : max;
  return lo + ctx.random.next() * (hi - lo);
}

function generateMultipleOf(
  multipleOf: number,
  min: number,
  max: number,
  exclusiveMin: boolean,
  exclusiveMax: boolean,
  ctx: GenerateContext
): number {
  let lo = Math.ceil(min / multipleOf);
  let hi = Math.floor(max / multipleOf);

  if (exclusiveMin && lo * multipleOf === min) lo++;
  if (exclusiveMax && hi * multipleOf === max) hi--;

  if (lo > hi) return lo * multipleOf; // fallback
  const factor = ctx.random.int(lo, hi);
  return factor * multipleOf;
}
