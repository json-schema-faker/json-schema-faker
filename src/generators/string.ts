import type { JsonSchemaObject, GenerateContext } from "../types.js";
import { patternsOf } from "../merge.js";
import { compilePattern, createPatternGenerator, stringLength } from "../pattern/regex-gen.js";

const DEFAULT_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

function canPatternMatchNonEmpty(pattern: string): boolean {
  // Patterns that only match empty string
  if (pattern === "^" || pattern === "$" || pattern === "^$") {
    return false;
  }
  return true;
}

export function generateString(
  schema: JsonSchemaObject,
  ctx: GenerateContext
): string {
  // Check format first
  if (schema.format) {
    // Handle date-time format with min/max constraints
    if (schema.format === "date-time" && (ctx.minDateTime !== undefined || ctx.maxDateTime !== undefined)) {
      return generateDateTimeWithRange(ctx);
    }

    const formatGen = ctx.formatRegistry.get(schema.format);
    if (formatGen) {
      const result = formatGen(ctx.random);
      // Respect length constraints from both schema and context options
      const effectiveMinLength = ctx.minLength ?? schema.minLength;
      const effectiveMaxLength = ctx.maxLength ?? schema.maxLength;
      if (effectiveMinLength !== undefined && result.length < effectiveMinLength) {
        return padString(result, effectiveMinLength, ctx);
      }
      if (effectiveMaxLength !== undefined && result.length > effectiveMaxLength) {
        return result.slice(0, effectiveMaxLength);
      }
      return result;
    }
  }

  // Check pattern
  if (schema.pattern) {
    const effectiveMinLength = ctx.minLength ?? schema.minLength;
    const effectiveMaxLength = ctx.maxLength ?? schema.maxLength;
    const patterns = patternsOf(schema);
    if (patterns.length > 1) {
      return generateMatchingAll(patterns, ctx, effectiveMinLength ?? 0, effectiveMaxLength ?? Infinity);
    }
    const isWithinLength = (value: string) => {
      const length = stringLength(value);
      return length >= (effectiveMinLength ?? 0) && length <= (effectiveMaxLength ?? Infinity);
    };
    const generateMatch = createPatternGenerator(schema.pattern);
    const maxAttempts = 50;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const result = generateMatch(ctx.random);
      if (isWithinLength(result)) {
        return result;
      }
    }
    // Then choose the repetitions of the pattern to fit the length constraints
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const result = generateMatch(ctx.random, {
        min: effectiveMinLength ?? 0,
        max: effectiveMaxLength ?? Infinity,
      });
      if (isWithinLength(result)) {
        return result;
      }
    }
    // Fallback: after max attempts, try to generate valid output
    // If pattern only matches empty string (^, $, ^$), return empty string as last resort
    // Otherwise, pad to meet minLength
    const result = generateMatch(ctx.random);
    
    // Check if pattern can match non-empty strings
    const patternCanMatchNonEmpty = canPatternMatchNonEmpty(schema.pattern);
    
    if (effectiveMinLength !== undefined && stringLength(result) < effectiveMinLength) {
      // Only pad if pattern can match non-empty strings
      if (patternCanMatchNonEmpty) {
        return padStringMatchingPattern(result, effectiveMinLength, schema.pattern, ctx);
      }
      // Pattern only matches empty string, return as-is (may violate minLength)
    }
    if (effectiveMaxLength !== undefined && stringLength(result) > effectiveMaxLength) {
      return [...result].slice(0, effectiveMaxLength).join("");
    }
    return result;
  }

  const minLen = schema.minLength ?? 0;
  const maxLen = schema.maxLength ?? Math.max(minLen + 10, 10);
  const length = ctx.random.int(minLen, maxLen);

  let result = "";
  for (let i = 0; i < length; i++) {
    result += ctx.random.pick([...DEFAULT_CHARS]);
  }

  // Apply context maxLength/minLength as final truncation/padding (not for generation)
  if (ctx.maxLength !== undefined && result.length > ctx.maxLength) {
    result = result.slice(0, ctx.maxLength);
  }
  if (ctx.minLength !== undefined && result.length < ctx.minLength) {
    result = padString(result, ctx.minLength, ctx);
  }

  return result;
}

function generateMatchingAll(sources: string[], ctx: GenerateContext, min: number, max: number): string {
  const patterns = sources.flatMap((source) => {
    try {
      return [{ source, expression: compilePattern(source), generateMatch: createPatternGenerator(source) }];
    } catch (err) {
      // As in generateEnumConst, skip syntax from other regex dialects.
      if (!(err instanceof SyntaxError)) throw err;
      return [];
    }
  });
  if (patterns.length < 2) {
    // Use the normal single-pattern or plain string path without the merged patterns.
    return generateString({
      pattern: patterns[0]?.source,
      minLength: min,
      maxLength: Number.isFinite(max) ? max : undefined,
    }, ctx);
  }

  const matches = (value: string) => {
    const length = [...value].length;
    return length >= min && length <= max && patterns.every(({ expression }) => expression.test(value));
  };
  const start = ctx.random.int(0, patterns.length - 1);
  const padding = ctx.random.next();
  const join = (left: string, right: string, attempt: number) => {
    const prefixLength = [...left].length;
    const suffix = [...right];
    const length = prefixLength + suffix.length;
    if (length <= max) {
      // Try padding even before the last fragment, but never keep it unless all patterns match.
      const minGap = Math.max(0, min - length);
      const choices = Math.min(10, max - length - minGap) + 1;
      const round = Math.floor(attempt / patterns.length);
      const gap = minGap + (Math.floor(padding * choices) + round) % choices;
      if (gap > 0) {
        const padded = left + padString("", gap, ctx) + right;
        if (matches(padded)) return padded;
      }
      // A pattern can set its own length even when maxLength is absent.
      if (matches(left + right)) return left + right;
    }
    const required = Math.max(0, length - max);
    const allowed = Math.min(prefixLength, suffix.length, length - min);
    const overlap = allowed > required ? required + (attempt % (allowed - required + 1)) : required;
    return left + suffix.slice(overlap).join("");
  };

  for (let attempt = 0; min <= max && attempt < 50; attempt++) {
    // Rotate the starting pattern so a single matching sample doesn't always win.
    let value = "";
    for (let offset = 0; offset < patterns.length; offset++) {
      const i = (start + attempt + offset) % patterns.length;
      const part = patterns[i].generateMatch(ctx.random, { min: attempt % 2 ? min : 0, max });
      if (matches(part)) return part;
      if (offset === 0) {
        value = part;
        continue;
      }
      if (patterns[i].expression.test(value) && [...value].length >= min) continue;
      const appended = join(value, part, attempt);
      value = patterns[i].expression.test(appended) ? appended : join(part, value, attempt);
      if (matches(value)) return value;
    }
  }
  throw new Error(`Cannot generate a string matching all patterns at ${ctx.path}`);
}

function padString(str: string, targetLength: number, ctx: GenerateContext): string {
  for (let length = stringLength(str); length < targetLength; length++) {
    str += ctx.random.pick([...DEFAULT_CHARS]);
  }
  return str;
}

function padStringMatchingPattern(
  str: string,
  targetLength: number,
  pattern: string,
  ctx: GenerateContext
): string {
  const padding = padString("", targetLength - stringLength(str), ctx);
  const suffixed = str + padding;
  const prefixed = padding + str;
  try {
    const regex = compilePattern(pattern);
    if (!regex.test(suffixed) && regex.test(prefixed)) {
      return prefixed;
    }
  } catch (err) {
    // As in generateEnumConst, accept syntax from other regex dialects.
    if (!(err instanceof SyntaxError)) throw err;
  }
  return suffixed;
}

function generateDateTimeWithRange(ctx: GenerateContext): string {
  const minDt = ctx.minDateTime ? new Date(ctx.minDateTime) : new Date("1970-01-01");
  const maxDt = ctx.maxDateTime ? new Date(ctx.maxDateTime) : new Date();

  const minTime = minDt.getTime();
  const maxTime = maxDt.getTime();
  const randomTime = minTime + ctx.random.next() * (maxTime - minTime);
  return new Date(randomTime).toISOString();
}
