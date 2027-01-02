import type { JsonSchema } from "../types.js";
import { compilePattern } from "../pattern/regex-gen.js";

/**
 * Checks a string or number against the keywords for these types. Returns false
 * when the value is something else, or the schema has a keyword that is not
 * supported here.
 */
export function matchesScalar(value: unknown, schema: JsonSchema): boolean {
  if (typeof value !== "string" && typeof value !== "number") return false;
  if (typeof schema !== "object" || schema === null) return schema === true;

  return Object.entries(schema).every(([keyword, limit]) => {
    if (keyword === "type") {
      const types: unknown[] = Array.isArray(limit) ? limit : [limit];
      return types.includes(typeof value) || (Number.isInteger(value) && types.includes("integer"));
    }
    if (typeof value === "string") {
      switch (keyword) {
        case "pattern": return compilePattern(limit as string).test(value);
        case "minLength": return [...value].length >= (limit as number);
        case "maxLength": return [...value].length <= (limit as number);
      }
      return NUMBER_KEYWORDS.has(keyword);
    }
    switch (keyword) {
      case "minimum": return value >= (limit as number);
      case "maximum": return value <= (limit as number);
      case "exclusiveMinimum": return value > (limit as number);
      case "exclusiveMaximum": return value < (limit as number);
      case "multipleOf": return isMultiple(value, limit as number);
    }
    return STRING_KEYWORDS.has(keyword);
  });
}

// Allows for rounding, as 0.3 / 0.1 is 2.9999999999999996
function isMultiple(value: number, divisor: number): boolean {
  const quotient = value / divisor;
  return Math.abs(quotient - Math.round(quotient)) <= Math.abs(quotient) * 1e-12;
}

// Keywords for the other type have no effect
const STRING_KEYWORDS = new Set(["pattern", "minLength", "maxLength"]);
const NUMBER_KEYWORDS = new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"]);
