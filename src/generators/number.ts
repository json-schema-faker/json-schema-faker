import type { JsonSchemaObject, GenerateContext } from "../types.js";

const DEFAULT_LIMIT = 1000;
const MAX_ATTEMPTS = 100;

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
    return generateMultipleOf(schema.multipleOf, min, max, exclusiveMin, exclusiveMax, hasMin, ctx);
  }

  if (asInteger) {
    const lo = exclusiveMin ? Math.floor(min) + 1 : Math.ceil(min);
    const hi = exclusiveMax ? Math.ceil(max) - 1 : Math.floor(max);
    return ctx.random.int(lo, hi);
  }

  // Rounding can give an excluded bound, so pick again in this case
  for (let attempts = 0; attempts < MAX_ATTEMPTS; attempts++) {
    const value = min + ctx.random.next() * (max - min);
    if ((!exclusiveMin || value > min) && (!exclusiveMax || value < max)) return value;
  }
  return min + (max - min) / 2;
}

function countDecimals(value: number): number {
  const [digits, exponent = "0"] = String(value).split("e");
  return Math.max(0, (digits.split(".")[1]?.length ?? 0) - Number(exponent));
}

function generateMultipleOf(
  multipleOf: number,
  min: number,
  max: number,
  exclusiveMin: boolean,
  exclusiveMax: boolean,
  hasMin: boolean,
  ctx: GenerateContext
): number {
  // 3 * 0.1 is 0.30000000000000004, so round to the decimals of multipleOf
  const decimals = Math.min(countDecimals(multipleOf), 100);
  const multiple = (factor: number) =>
    decimals === 0 ? factor * multipleOf : Number((factor * multipleOf).toFixed(decimals));

  // The divisions are not exact either
  let lo = Math.ceil(min / multipleOf);
  let hi = Math.floor(max / multipleOf);
  if (multiple(lo - 1) >= min) lo--;
  if (multiple(hi + 1) <= max) hi++;

  if (exclusiveMin && multiple(lo) === min) lo++;
  if (exclusiveMax && multiple(hi) === max) hi--;

  if (lo > hi) lo = hi = hasMin ? lo : hi; // fallback

  // Many validators check that value / multipleOf is an integer, which fails
  // for some valid values (0.3 / 0.1 is 2.9999999999999996), so avoid these
  let factor = ctx.random.int(lo, hi);
  for (let attempts = 0; attempts < MAX_ATTEMPTS && lo < hi; attempts++) {
    if (Number.isInteger(multiple(factor) / multipleOf)) break;
    factor = ctx.random.int(lo, hi);
  }
  const value = multiple(factor);
  return Number.isInteger(value / multipleOf) ? value : factor * multipleOf;
}
