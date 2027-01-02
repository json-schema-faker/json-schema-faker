import type { Random } from "../types.js";

/** Characters of a class: listed one by one, or as a range that is never expanded. */
type CharSet = readonly string[] | { start: number; end: number };

type Node =
  | { type: "literal"; value: string }
  | { type: "charClass"; sets: CharSet[]; negated: boolean }
  | { type: "dot" }
  | { type: "sequence"; nodes: Node[] }
  | { type: "alternation"; branches: Node[] }
  | { type: "quantifier"; node: Node; min: number; max: number; usualMax: number }
  | { type: "group"; node: Node }
  | { type: "anchor" };

const WORD_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_";
const DIGIT_CHARS = "0123456789";
const SPACE_CHARS = " \t\n";
const PRINTABLE = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#%&*()-_=+[]{}|;:',.<>/? ";

// Diverse candidate characters used to satisfy `\p{...}` escapes. A candidate is
// only ever emitted for a property escape when it actually matches that property,
// so including unassigned code points in these blocks is harmless. Built lazily
// on first use so importing this module stays cheap for patterns without `\p`.
let unicodeCandidatesCache: string[] | null = null;

function unicodeCandidates(): string[] {
  if (unicodeCandidatesCache) {
    return unicodeCandidatesCache;
  }
  const chars = new Set([...PRINTABLE]);
  const ranges: Array<[number, number]> = [
    [0x00a0, 0x00ff], // Latin-1 supplement (letters, symbols, spaces)
    [0x0100, 0x017f], // Latin Extended-A
    [0x0370, 0x03ff], // Greek
    [0x0400, 0x04ff], // Cyrillic
    [0x0590, 0x05ff], // Hebrew
    [0x0600, 0x06ff], // Arabic
    [0x0900, 0x097f], // Devanagari
    [0x2000, 0x206f], // General punctuation and spaces
    [0x20a0, 0x20bf], // Currency symbols
    [0x2100, 0x214f], // Letterlike symbols
    [0x2460, 0x24ff], // Enclosed alphanumerics
    [0x3000, 0x303f], // CJK punctuation
    [0x3040, 0x309f], // Hiragana
    [0x30a0, 0x30ff], // Katakana
    [0x4e00, 0x4e5f], // CJK ideographs (sample)
    [0xac00, 0xac3f], // Hangul syllables (sample)
    [0xff10, 0xff19], // Fullwidth digits
    [0xff21, 0xff3a], // Fullwidth uppercase letters
    [0xff41, 0xff5a], // Fullwidth lowercase letters
  ];
  for (const [start, end] of ranges) {
    for (let cp = start; cp <= end; cp++) {
      chars.add(String.fromCodePoint(cp));
    }
  }
  for (const extra of ["\u200c", "\u200d", "\ufe0f", "\u{1f600}", "\u{1f602}", "\u{1f680}", "\u2728"]) {
    chars.add(extra);
  }
  unicodeCandidatesCache = [...chars];
  return unicodeCandidatesCache;
}

/**
 * Compile a JSON Schema pattern the way validators do: JSON Schema patterns are
 * ECMA-262 regular expressions evaluated with the `u` flag, so `\p{L}` means
 * "any Unicode letter". Patterns that are only valid without `u` (for example
 * identity escapes such as `\-`) fall back to no flags.
 */
export function compilePattern(pattern: string): RegExp {
  try {
    return new RegExp(pattern, "u");
  } catch {
    return new RegExp(pattern);
  }
}

interface UnicodePropertyChars {
  positive: string[];
  complement: string[];
}

const unicodePropertyCache = new Map<string, UnicodePropertyChars>();

function unicodePropertyChars(spec: string): UnicodePropertyChars {
  const cached = unicodePropertyCache.get(spec);
  if (cached) {
    return cached;
  }

  let regex: RegExp;
  try {
    regex = new RegExp(`\\p{${spec}}`, "u");
  } catch {
    throw new Error(`Unsupported Unicode property escape "\\p{${spec}}"`);
  }

  const positive = unicodeCandidates().filter((c) => regex.test(c));
  if (positive.length === 0) {
    // Rarer properties (e.g. Join_Control) may have no representative in the
    // candidate pool; scan the BMP for a few matching characters.
    for (let cp = 0x20; cp < 0x10000 && positive.length < 24; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) {
        continue;
      }
      const c = String.fromCodePoint(cp);
      if (regex.test(c)) {
        positive.push(c);
      }
    }
  }
  if (positive.length === 0) {
    throw new Error(`Unsupported Unicode property escape "\\p{${spec}}"`);
  }

  const result: UnicodePropertyChars = {
    positive,
    complement: unicodeCandidates().filter((c) => !regex.test(c)),
  };
  unicodePropertyCache.set(spec, result);
  return result;
}

function parseUnicodePropertyEscape(
  pattern: string,
  pos: number
): { spec: string; pos: number } | null {
  // Under the `u` flag ECMA-262 only allows the `\p{...}` form: a bare `\pL`
  // is a SyntaxError there and means the literal text `pL` without flags, so
  // it must not enter the property path.
  if (pattern[pos] !== "{") {
    return null;
  }
  const end = pattern.indexOf("}", pos);
  if (end === -1) {
    return null;
  }
  return { spec: pattern.slice(pos + 1, end), pos: end + 1 };
}

const CONTROL_ESCAPES: Record<string, string> = { f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };

/**
 * Parse an escape that stands for one specific character: `\n`, `\cJ`, `\0`,
 * `\x41`, `\u0041` and, when the pattern compiles with `u`, `\u{1F600}`.
 * Returns null for any other escape.
 */
function parseCharacterEscape(
  pattern: string,
  pos: number,
  unicode: boolean
): { value: string; pos: number } | null {
  const ch = pattern[pos];
  if (ch in CONTROL_ESCAPES) {
    return { value: CONTROL_ESCAPES[ch], pos: pos + 1 };
  }

  const rest = pattern.slice(pos, pos + 12);
  const control = /^c([a-zA-Z])/.exec(rest);
  if (control) {
    return { value: String.fromCharCode(control[1].charCodeAt(0) % 32), pos: pos + 2 };
  }
  if (/^0(?!\d)/.test(rest)) {
    return { value: "\0", pos: pos + 1 };
  }

  const hex =
    (unicode && /^u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][c-fC-F][0-9a-fA-F]{2})/.exec(rest)) ||
    /^x([0-9a-fA-F]{2})/.exec(rest) ||
    /^u([0-9a-fA-F]{4})/.exec(rest);
  if (hex) {
    const units = hex.slice(1).map((digits) => parseInt(digits, 16));
    return { value: String.fromCharCode(...units), pos: pos + hex[0].length };
  }

  const codePoint = unicode && /^u\{([0-9a-fA-F]+)\}/.exec(pattern.slice(pos));
  if (codePoint) {
    return { value: String.fromCodePoint(parseInt(codePoint[1], 16)), pos: pos + codePoint[0].length };
  }
  return null;
}

/** Length as JSON Schema counts it: in characters, so an emoji counts once. */
export function stringLength(value: string): number {
  return [...value].length;
}

interface LengthRange {
  min: number;
  max: number;
}

/** Generates strings for one pattern. Callers that pass `length` must check the result. */
export type PatternGenerator = (random: Random, length?: LengthRange) => string;

/**
 * Create a generator that parses the pattern once, on first use, however often
 * it is called. With `length`, repetitions are chosen to reach that range where
 * the pattern allows it.
 */
export function createPatternGenerator(pattern: string): PatternGenerator {
  let ast: Node | undefined;
  return (random, length) => {
    ast ??= parsePattern(pattern);
    return length ? generateWithin(ast, random, length) : generate(ast, random);
  };
}

export function generateFromRegex(pattern: string, random: Random): string {
  return createPatternGenerator(pattern)(random);
}

function parsePattern(pattern: string): Node {
  // Interpret `\p{...}` only when the whole pattern compiles with `u`, the
  // same condition compilePattern() uses, so generation and matching always
  // follow the same rules. Patterns that fall back to no flags (e.g. `\-`)
  // treat `\p` as the literal letter `p`.
  let unicode = false;
  try {
    new RegExp(pattern, "u");
    unicode = true;
  } catch {
    unicode = false;
  }
  return parse(pattern, 0, unicode).node;
}

function generate(node: Node, random: Random): string {
  switch (node.type) {
    case "literal":
      return node.value;
    case "dot":
      return random.pick([...PRINTABLE]);
    case "anchor":
      return "";
    case "charClass":
      return generateCharClass(node, random);
    case "sequence":
      return node.nodes.map((n) => generate(n, random)).join("");
    case "alternation":
      return generate(random.pick(node.branches), random);
    case "quantifier": {
      const count = random.int(node.min, node.usualMax);
      return Array.from({ length: count }, () => generate(node.node, random)).join("");
    }
    case "group":
      return generate(node.node, random);
  }
}

function multiply(count: number, length: number): number {
  return count === 0 || length === 0 ? 0 : count * length;
}

function lengthRange(node: Node): LengthRange {
  switch (node.type) {
    case "literal": {
      const length = stringLength(node.value);
      return { min: length, max: length };
    }
    case "dot":
    case "charClass":
      return { min: 1, max: 1 };
    case "anchor":
      return { min: 0, max: 0 };
    case "sequence":
      return node.nodes.map(lengthRange).reduce((a, b) => ({ min: a.min + b.min, max: a.max + b.max }));
    case "alternation":
      return node.branches
        .map(lengthRange)
        .reduce((a, b) => ({ min: Math.min(a.min, b.min), max: Math.max(a.max, b.max) }));
    case "quantifier": {
      const inner = lengthRange(node.node);
      return { min: multiply(node.min, inner.min), max: multiply(node.max, inner.max) };
    }
    case "group":
      return lengthRange(node.node);
  }
}

function generateWithin(node: Node, random: Random, length: LengthRange): string {
  switch (node.type) {
    case "sequence": {
      const ranges = node.nodes.map(lengthRange);
      let restMin = ranges.reduce((sum, range) => sum + range.min, 0);
      let result = "";
      let done = 0;
      node.nodes.forEach((child, i) => {
        restMin -= ranges[i].min;
        const restMax = ranges.slice(i + 1).reduce((sum, range) => sum + range.max, 0);
        const part = generateWithin(child, random, {
          min: length.min - done - restMax,
          max: length.max - done - restMin,
        });
        result += part;
        done += stringLength(part);
      });
      return result;
    }
    case "alternation": {
      const fitting = node.branches.filter((branch) => {
        const range = lengthRange(branch);
        return range.min <= length.max && range.max >= length.min;
      });
      return generateWithin(random.pick(fitting.length > 0 ? fitting : node.branches), random, length);
    }
    case "quantifier": {
      const inner = lengthRange(node.node);
      const needed = length.min > 0 && inner.max > 0 ? Math.max(1, Math.ceil(length.min / inner.max)) : 0;
      const allowed = inner.min > 0 ? Math.max(0, Math.floor(length.max / inner.min)) : Infinity;
      const lo = Math.min(node.max, Math.max(node.min, needed));
      const hi = Math.max(lo, Math.min(node.max, allowed, Math.max(node.usualMax, lo + 5)));
      const count = random.int(lo, hi);
      let result = "";
      let done = 0;
      for (let rest = count - 1; rest >= 0; rest--) {
        const part = generateWithin(node.node, random, {
          min: length.min - done - multiply(rest, inner.max),
          max: length.max - done - multiply(rest, inner.min),
        });
        result += part;
        done += stringLength(part);
      }
      return result;
    }
    case "group":
      return generateWithin(node.node, random, length);
    default:
      return generate(node, random);
  }
}

function setSize(set: CharSet): number {
  return "start" in set ? set.end - set.start + 1 : set.length;
}

function setHas(set: CharSet, char: string): boolean {
  if ("start" in set) {
    const cp = char.codePointAt(0)!;
    return cp >= set.start && cp <= set.end;
  }
  return set.includes(char);
}

function generateCharClass(node: { sets: CharSet[]; negated: boolean }, random: Random): string {
  if (!node.negated) {
    let index = random.int(0, node.sets.reduce((sum, set) => sum + setSize(set), 0) - 1);
    for (const set of node.sets) {
      if (index < setSize(set)) {
        return "start" in set ? String.fromCodePoint(set.start + index) : set[index];
      }
      index -= setSize(set);
    }
    return "";
  }
  const allowed = [...PRINTABLE].filter((c) => !node.sets.some((set) => setHas(set, c)));
  return allowed.length > 0 ? random.pick(allowed) : "a";
}

interface ParseResult {
  node: Node;
  pos: number;
}

function parse(pattern: string, pos: number, unicode: boolean): ParseResult {
  const branches: Node[] = [];
  let current: Node[] = [];

  while (pos < pattern.length) {
    const ch = pattern[pos];

    if (ch === ")") break;

    if (ch === "|") {
      branches.push(seq(current));
      current = [];
      pos++;
      continue;
    }

    if (ch === "(") {
      // Skip group modifiers like (?:, (?=, etc.
      let groupStart = pos + 1;
      if (pattern[groupStart] === "?") {
        if (pattern[groupStart + 1] === ":") {
          groupStart += 2;
        } else if (pattern[groupStart + 1] === "=" || pattern[groupStart + 1] === "!") {
          // Lookahead — skip the entire group
          let depth = 1;
          let p = groupStart;
          while (p < pattern.length && depth > 0) {
            p++;
            if (pattern[p] === "(") depth++;
            if (pattern[p] === ")") depth--;
          }
          pos = p + 1;
          continue;
        } else {
          groupStart += 2; // (?<name> etc — just skip modifier
          while (groupStart < pattern.length && pattern[groupStart] !== ">") groupStart++;
          groupStart++;
        }
      }
      const inner = parse(pattern, groupStart, unicode);
      const groupNode: Node = { type: "group", node: inner.node };
      pos = inner.pos + 1; // skip ')'
      const qResult = tryQuantifier(pattern, pos, groupNode);
      current.push(qResult.node);
      pos = qResult.pos;
      continue;
    }

    if (ch === "[") {
      const ccResult = parseCharClass(pattern, pos, unicode);
      const qResult = tryQuantifier(pattern, ccResult.pos, ccResult.node);
      current.push(qResult.node);
      pos = qResult.pos;
      continue;
    }

    if (ch === "." ) {
      const dotNode: Node = { type: "dot" };
      pos++;
      const qResult = tryQuantifier(pattern, pos, dotNode);
      current.push(qResult.node);
      pos = qResult.pos;
      continue;
    }

    if (ch === "^" || ch === "$") {
      current.push({ type: "anchor" });
      pos++;
      continue;
    }

    if (ch === "\\") {
      pos++;
      const escaped = parseEscape(pattern, pos, unicode);
      pos = escaped.pos;
      const qResult = tryQuantifier(pattern, pos, escaped.node);
      current.push(qResult.node);
      pos = qResult.pos;
      continue;
    }

    // Literal character
    const litNode: Node = { type: "literal", value: ch };
    pos++;
    const qResult = tryQuantifier(pattern, pos, litNode);
    current.push(qResult.node);
    pos = qResult.pos;
  }

  branches.push(seq(current));

  const node: Node = branches.length === 1 ? branches[0] : { type: "alternation", branches };
  return { node, pos };
}

function seq(nodes: Node[]): Node {
  if (nodes.length === 0) return { type: "literal", value: "" };
  if (nodes.length === 1) return nodes[0];
  return { type: "sequence", nodes };
}

function parseEscape(pattern: string, pos: number, unicode: boolean): { node: Node; pos: number } {
  const ch = pattern[pos];
  pos++;

  switch (ch) {
    case "d":
      return { node: { type: "charClass", sets: [[...DIGIT_CHARS]], negated: false }, pos };
    case "D":
      return { node: { type: "charClass", sets: [[...DIGIT_CHARS]], negated: true }, pos };
    case "w":
      return { node: { type: "charClass", sets: [[...WORD_CHARS]], negated: false }, pos };
    case "W":
      return { node: { type: "charClass", sets: [[...WORD_CHARS]], negated: true }, pos };
    case "s":
      return { node: { type: "charClass", sets: [[...SPACE_CHARS]], negated: false }, pos };
    case "S":
      return { node: { type: "charClass", sets: [[...SPACE_CHARS]], negated: true }, pos };
    case "b":
    case "B":
      return { node: { type: "anchor" }, pos };
    case "p":
    case "P": {
      const parsed = parseUnicodePropertyEscape(pattern, pos);
      if (!parsed) {
        return { node: { type: "literal", value: ch }, pos };
      }
      // Validate the spec even when the whole pattern is not valid under `u`
      // (for example `^\p{NotAProperty}$`), so unknown properties throw
      // instead of silently generating literal text.
      const entry = unicodePropertyChars(parsed.spec);
      if (!unicode) {
        return { node: { type: "literal", value: ch }, pos };
      }
      return {
        node: {
          type: "charClass",
          // For `\P{...}` emit the complement directly: negating the positive
          // set over PRINTABLE would wrongly produce matching characters
          // whenever the property covers ASCII (e.g. `\P{ASCII}` -> "a").
          sets: [ch === "p" ? entry.positive : entry.complement],
          negated: false,
        },
        pos: parsed.pos,
      };
    }
    default: {
      const character = parseCharacterEscape(pattern, pos - 1, unicode);
      if (character) {
        return { node: { type: "literal", value: character.value }, pos: character.pos };
      }
      return { node: { type: "literal", value: ch }, pos };
    }
  }
}

function printableExcept(excluded: string): string[] {
  return [...PRINTABLE].filter((c) => !excluded.includes(c));
}

function parseClassCharacter(
  pattern: string,
  pos: number,
  unicode: boolean
): { value: string; pos: number } {
  if (pattern[pos] === "\\" && pos + 1 < pattern.length) {
    if (pattern[pos + 1] === "b") {
      return { value: "\b", pos: pos + 2 };
    }
    return (
      parseCharacterEscape(pattern, pos + 1, unicode) ?? { value: pattern[pos + 1], pos: pos + 2 }
    );
  }
  const value = unicode ? String.fromCodePoint(pattern.codePointAt(pos)!) : pattern[pos];
  return { value, pos: pos + value.length };
}

/** Add the character or range that starts at `pos` to `sets`, return the position after it. */
function parseClassCharacters(pattern: string, pos: number, unicode: boolean, sets: CharSet[]): number {
  const start = parseClassCharacter(pattern, pos, unicode);
  const next = pattern.slice(start.pos, start.pos + 3);
  // A class escape such as `\d` after the hyphen does not end a range
  if (!/^-[^\]]/.test(next) || /^-\\[dDwWsSpP]/.test(next)) {
    sets.push([start.value]);
    return start.pos;
  }

  const end = parseClassCharacter(pattern, start.pos + 1, unicode);
  const first = start.value.codePointAt(0)!;
  const last = end.value.codePointAt(0)!;
  // Under `u` a lone surrogate is not a character of its own
  const ranges = unicode
    ? [
        { start: first, end: Math.min(last, 0xd7ff) },
        { start: Math.max(first, 0xe000), end: last },
      ]
    : [{ start: first, end: last }];
  sets.push(...ranges.filter((range) => range.start <= range.end));
  return end.pos;
}

function parseCharClass(pattern: string, pos: number, unicode: boolean): { node: Node; pos: number } {
  pos++; // skip '['
  let negated = false;
  if (pattern[pos] === "^") {
    negated = true;
    pos++;
  }

  const sets: CharSet[] = [];

  while (pos < pattern.length && pattern[pos] !== "]") {
    if (pattern[pos] === "\\" && pos + 1 < pattern.length) {
      pos++;
      const ch = pattern[pos];
      if (ch === "p" || ch === "P") {
        const parsed = parseUnicodePropertyEscape(pattern, pos + 1);
        if (parsed) {
          const entry = unicodePropertyChars(parsed.spec);
          if (unicode) {
            sets.push(ch === "p" ? entry.positive : entry.complement);
            pos = parsed.pos;
            continue;
          }
        }
      }
      switch (ch) {
        case "d":
          sets.push([...DIGIT_CHARS]);
          break;
        case "w":
          sets.push([...WORD_CHARS]);
          break;
        case "s":
          sets.push([...SPACE_CHARS]);
          break;
        case "D":
          sets.push(printableExcept(DIGIT_CHARS));
          break;
        case "W":
          sets.push(printableExcept(WORD_CHARS));
          break;
        case "S":
          sets.push(printableExcept(SPACE_CHARS));
          break;
        default:
          pos = parseClassCharacters(pattern, pos - 1, unicode, sets);
          continue;
      }
      pos++;
      continue;
    }

    pos = parseClassCharacters(pattern, pos, unicode, sets);
  }

  pos++; // skip ']'
  return { node: { type: "charClass", sets, negated }, pos };
}

function tryQuantifier(
  pattern: string,
  pos: number,
  node: Node
): { node: Node; pos: number } {
  if (pos >= pattern.length) return { node, pos };

  const ch = pattern[pos];

  let min: number;
  let max: number;
  let usualMax: number;

  switch (ch) {
    case "*":
      min = 0;
      max = Infinity;
      usualMax = 5;
      pos++;
      break;
    case "+":
      min = 1;
      max = Infinity;
      usualMax = 5;
      pos++;
      break;
    case "?":
      min = 0;
      max = 1;
      usualMax = 1;
      pos++;
      break;
    case "{": {
      const result = parseBraceQuantifier(pattern, pos);
      if (result) {
        min = result.min;
        max = result.max;
        usualMax = Math.min(max, min + 5);
        pos = result.pos;
      } else {
        return { node, pos };
      }
      break;
    }
    default:
      return { node, pos };
  }

  // Handle lazy/possessive modifiers
  if (pos < pattern.length && (pattern[pos] === "?" || pattern[pos] === "+")) {
    pos++;
  }

  return { node: { type: "quantifier", node, min, max, usualMax }, pos };
}

function parseBraceQuantifier(
  pattern: string,
  pos: number
): { min: number; max: number; pos: number } | null {
  const match = pattern.slice(pos).match(/^\{(\d+)(?:,(\d*))?\}/);
  if (!match) return null;

  const min = parseInt(match[1], 10);
  let max: number;

  if (match[2] === undefined) {
    // {n} — exact
    max = min;
  } else if (match[2] === "") {
    // {n,} — unbounded
    max = Infinity;
  } else {
    max = parseInt(match[2], 10);
  }

  return { min, max, pos: pos + match[0].length };
}
