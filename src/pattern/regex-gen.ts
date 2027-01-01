import type { Random } from "../types.js";

type Node =
  | { type: "literal"; value: string }
  | { type: "charClass"; chars: string[]; negated: boolean }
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

interface LengthRange {
  min: number;
  max: number;
}

/**
 * Generate a string for the pattern. With `length`, repetitions are chosen to
 * reach that range where the pattern allows it; callers must check the result.
 */
export function generateFromRegex(pattern: string, random: Random, length?: LengthRange): string {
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
  const ast = parse(pattern, 0, unicode);
  return length ? generateWithin(ast.node, random, length) : generate(ast.node, random);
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
    case "literal":
      return { min: node.value.length, max: node.value.length };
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
      node.nodes.forEach((child, i) => {
        restMin -= ranges[i].min;
        const restMax = ranges.slice(i + 1).reduce((sum, range) => sum + range.max, 0);
        result += generateWithin(child, random, {
          min: length.min - result.length - restMax,
          max: length.max - result.length - restMin,
        });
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
      for (let rest = count - 1; rest >= 0; rest--) {
        result += generateWithin(node.node, random, {
          min: length.min - result.length - multiply(rest, inner.max),
          max: length.max - result.length - multiply(rest, inner.min),
        });
      }
      return result;
    }
    case "group":
      return generateWithin(node.node, random, length);
    default:
      return generate(node, random);
  }
}

function generateCharClass(node: { chars: string[]; negated: boolean }, random: Random): string {
  if (!node.negated) {
    return random.pick(node.chars);
  }
  const excluded = new Set(node.chars);
  const allowed = [...PRINTABLE].filter((c) => !excluded.has(c));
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

const CONTROL_ESCAPES: Record<string, string> = {
  n: "\n",
  r: "\r",
  t: "\t",
  f: "\f",
  v: "\v",
  "0": "\0",
};

/**
 * Decode an escape that stands for one character (`\n`, `\x41`, `\u0041`,
 * `\u{1F600}`, `\cJ`), where `pos` points just after the backslash. Returns
 * null for anything else, including incomplete forms such as a lone `\x`.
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

  const rest = pattern.slice(pos);
  const hex =
    rest.match(/^x([0-9a-fA-F]{2})/) ??
    rest.match(/^u([0-9a-fA-F]{4})/) ??
    (unicode ? rest.match(/^u\{([0-9a-fA-F]+)\}/) : null);
  if (hex) {
    return { value: String.fromCodePoint(parseInt(hex[1], 16)), pos: pos + hex[0].length };
  }

  const control = rest.match(/^c([a-zA-Z])/);
  if (control) {
    return { value: String.fromCharCode(control[1].charCodeAt(0) % 32), pos: pos + 2 };
  }

  return null;
}

function parseEscape(pattern: string, pos: number, unicode: boolean): { node: Node; pos: number } {
  const character = parseCharacterEscape(pattern, pos, unicode);
  if (character) {
    return { node: { type: "literal", value: character.value }, pos: character.pos };
  }

  const ch = pattern[pos];
  pos++;

  switch (ch) {
    case "d":
      return { node: { type: "charClass", chars: [...DIGIT_CHARS], negated: false }, pos };
    case "D":
      return { node: { type: "charClass", chars: [...DIGIT_CHARS], negated: true }, pos };
    case "w":
      return { node: { type: "charClass", chars: [...WORD_CHARS], negated: false }, pos };
    case "W":
      return { node: { type: "charClass", chars: [...WORD_CHARS], negated: true }, pos };
    case "s":
      return { node: { type: "charClass", chars: [...SPACE_CHARS], negated: false }, pos };
    case "S":
      return { node: { type: "charClass", chars: [...SPACE_CHARS], negated: true }, pos };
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
          chars: ch === "p" ? entry.positive : entry.complement,
          negated: false,
        },
        pos: parsed.pos,
      };
    }
    default:
      return { node: { type: "literal", value: ch }, pos };
  }
}

type ClassAtom =
  | { value: string; pos: number }
  | { value?: undefined; set: Iterable<string>; pos: number };

/** Read one character, or one class escape such as `\d`, inside `[...]`. */
function parseClassAtom(pattern: string, pos: number, unicode: boolean): ClassAtom {
  if (pattern[pos] !== "\\" || pos + 1 >= pattern.length) {
    return { value: pattern[pos], pos: pos + 1 };
  }

  pos++;
  const ch = pattern[pos];
  if (ch === "p" || ch === "P") {
    const parsed = parseUnicodePropertyEscape(pattern, pos + 1);
    if (parsed) {
      const entry = unicodePropertyChars(parsed.spec);
      if (unicode) {
        return { set: ch === "p" ? entry.positive : entry.complement, pos: parsed.pos };
      }
    }
  }

  const character = parseCharacterEscape(pattern, pos, unicode);
  if (character) {
    return character;
  }

  switch (ch) {
    case "d":
      return { set: DIGIT_CHARS, pos: pos + 1 };
    case "w":
      return { set: WORD_CHARS, pos: pos + 1 };
    case "s":
      return { set: SPACE_CHARS, pos: pos + 1 };
    case "b":
      return { value: "\b", pos: pos + 1 };
    default:
      return { value: ch, pos: pos + 1 };
  }
}

function parseCharClass(pattern: string, pos: number, unicode: boolean): { node: Node; pos: number } {
  pos++; // skip '['
  let negated = false;
  if (pattern[pos] === "^") {
    negated = true;
    pos++;
  }

  const chars: string[] = [];

  while (pos < pattern.length && pattern[pos] !== "]") {
    const atom = parseClassAtom(pattern, pos, unicode);
    pos = atom.pos;

    // Check for range; either end may be written as an escape
    if (atom.value !== undefined && pattern[pos] === "-" && pos + 1 < pattern.length && pattern[pos + 1] !== "]") {
      const last = parseClassAtom(pattern, pos + 1, unicode);
      if (last.value !== undefined) {
        const end = last.value.codePointAt(0)!;
        for (let c = atom.value.codePointAt(0)!; c <= end; c++) {
          chars.push(String.fromCodePoint(c));
        }
        pos = last.pos;
        continue;
      }
    }

    if (atom.value !== undefined) {
      chars.push(atom.value);
    } else {
      for (const c of atom.set) {
        chars.push(c);
      }
    }
  }

  pos++; // skip ']'
  return { node: { type: "charClass", chars, negated }, pos };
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
