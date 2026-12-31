import type { DiffLine } from "./types.ts";

/**
 * Zero-dependency structural symbol extraction for the Context Pack.
 *
 * Nothing here parses a full grammar. Every language is first run through a small lexer that blanks out comments,
 * string/char/template/regex literals (keeping every newline, so offsets and line numbers never move). Structure is
 * then read from that masked text: brace matching for JS/TS/Go/Rust/Java, indentation for Python. The result is
 * deterministic, allocation-light and runs unchanged in `workerd`, Node and Bun.
 */

// ---------------------------------------------------------------------------------------------------------------
// Languages
// ---------------------------------------------------------------------------------------------------------------

export const SOURCE_LANGUAGES = ["ts", "tsx", "js", "jsx", "py", "go", "rs", "java", "unknown"] as const;
export type SourceLanguage = (typeof SOURCE_LANGUAGES)[number];

const EXTENSION_LANGUAGES: Readonly<Record<string, SourceLanguage>> = {
  ts: "ts",
  mts: "ts",
  cts: "ts",
  tsx: "tsx",
  js: "js",
  mjs: "js",
  cjs: "js",
  jsx: "jsx",
  py: "py",
  pyi: "py",
  go: "go",
  rs: "rs",
  java: "java",
};

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function dirname(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

/** Language of a repository path, from its extension. */
export function detectLanguage(path: string): SourceLanguage {
  const base = basename(path);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "unknown";
  return EXTENSION_LANGUAGES[base.slice(dot + 1).toLowerCase()] ?? "unknown";
}

type Family = "js" | "py" | "go" | "rs" | "java" | "unknown";

function familyOf(language: SourceLanguage): Family {
  switch (language) {
    case "ts":
    case "tsx":
    case "js":
    case "jsx":
      return "js";
    default:
      return language;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Masking lexer
// ---------------------------------------------------------------------------------------------------------------

const NON_NEWLINE = /[^\n]/g;

function blankRanges(src: string, ranges: ReadonlyArray<readonly [number, number]>): string {
  if (ranges.length === 0) return src;
  let out = "";
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (end <= start || start < cursor) continue;
    out += src.slice(cursor, start) + src.slice(start, end).replace(NON_NEWLINE, " ");
    cursor = end;
  }
  return out + src.slice(cursor);
}

function isIdentChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36 ||
    code > 0x7f
  );
}

function isSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v";
}

/** Scans a quoted literal opened at `start`; returns the index just past it (or the line end when unterminated). */
function scanQuoted(src: string, start: number, quote: string, multiline: boolean): number {
  let j = start + 1;
  while (j < src.length) {
    const ch = src[j];
    if (ch === "\\") {
      j += 2;
      continue;
    }
    if (ch === quote) return j + 1;
    if (ch === "\n" && !multiline) return j;
    j += 1;
  }
  return src.length;
}

interface CLikeOptions {
  /** JS template literals with `${}` expressions. */
  templates: boolean;
  /** JS regex literals. */
  regex: boolean;
  /** Go raw strings in backticks. */
  rawBacktick: boolean;
  /** Java `"""` text blocks. */
  textBlocks: boolean;
  /** Rust: nested block comments, multi-line strings, raw strings, lifetimes. */
  rust: boolean;
}

const REGEX_PREV = new Set(["", "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);
const REGEX_KEYWORDS = new Set([
  "return",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "case",
  "do",
  "else",
  "yield",
  "await",
]);

function maskCLike(src: string, o: CLikeOptions): string {
  const ranges: Array<[number, number]> = [];
  const n = src.length;
  const templateDepths: number[] = [];
  let prevSig = "";
  let prevWord = "";
  let i = 0;

  const scanTemplate = (from: number): { end: number; expr: boolean } => {
    let j = from;
    while (j < n) {
      const ch = src[j];
      if (ch === "\\") {
        j += 2;
        continue;
      }
      if (ch === "`") return { end: j + 1, expr: false };
      if (ch === "$" && src[j + 1] === "{") return { end: j + 2, expr: true };
      j += 1;
    }
    return { end: n, expr: false };
  };

  const template = (start: number, from: number): void => {
    const chunk = scanTemplate(from);
    ranges.push([start, chunk.end]);
    if (chunk.expr) templateDepths.push(0);
    i = chunk.end;
    prevSig = chunk.expr ? "(" : ")";
    prevWord = "";
  };

  while (i < n) {
    const c = src[i] as string;
    const next = src[i + 1];

    if (c === "/" && next === "/") {
      const nl = src.indexOf("\n", i);
      const end = nl === -1 ? n : nl;
      ranges.push([i, end]);
      i = end;
      continue;
    }
    if (c === "/" && next === "*") {
      let end: number;
      if (o.rust) {
        let depth = 1;
        let j = i + 2;
        while (j < n && depth > 0) {
          if (src[j] === "/" && src[j + 1] === "*") {
            depth += 1;
            j += 2;
          } else if (src[j] === "*" && src[j + 1] === "/") {
            depth -= 1;
            j += 2;
          } else j += 1;
        }
        end = j;
      } else {
        const close = src.indexOf("*/", i + 2);
        end = close === -1 ? n : close + 2;
      }
      ranges.push([i, end]);
      i = end;
      continue;
    }

    if (o.rust && (c === "r" || c === "b") && (i === 0 || !isIdentChar(src.charCodeAt(i - 1)))) {
      const raw = /(?:br|rb|r)(#*)"/y;
      raw.lastIndex = i;
      const m = raw.exec(src);
      if (m) {
        const closing = `"${m[1] ?? ""}`;
        const close = src.indexOf(closing, i + m[0].length);
        const end = close === -1 ? n : close + closing.length;
        ranges.push([i, end]);
        i = end;
        prevSig = ")";
        prevWord = "";
        continue;
      }
      if (c === "b" && (next === '"' || next === "'")) {
        i += 1;
        continue;
      }
    }

    if (c === '"') {
      let end: number;
      if (o.textBlocks && src.startsWith('"""', i)) {
        const close = src.indexOf('"""', i + 3);
        end = close === -1 ? n : close + 3;
      } else {
        end = scanQuoted(src, i, '"', o.rust);
      }
      ranges.push([i, end]);
      i = end;
      prevSig = ")";
      prevWord = "";
      continue;
    }

    if (c === "'") {
      if (o.rust) {
        if (next === "\\") {
          const close = src.indexOf("'", i + 2);
          if (close !== -1 && close - i <= 12) {
            ranges.push([i, close + 1]);
            i = close + 1;
            prevSig = ")";
            continue;
          }
        } else if (next !== undefined && next !== "\n") {
          const cp = src.codePointAt(i + 1) ?? 0;
          const len = cp > 0xffff ? 2 : 1;
          if (src[i + 1 + len] === "'") {
            ranges.push([i, i + 2 + len]);
            i += 2 + len;
            prevSig = ")";
            continue;
          }
        }
        // A lifetime (`'a`): not a literal.
        i += 1;
        prevSig = "'";
        continue;
      }
      const end = scanQuoted(src, i, "'", false);
      ranges.push([i, end]);
      i = end;
      prevSig = ")";
      prevWord = "";
      continue;
    }

    if (c === "`") {
      if (o.templates) {
        template(i, i + 1);
        continue;
      }
      if (o.rawBacktick) {
        const close = src.indexOf("`", i + 1);
        const end = close === -1 ? n : close + 1;
        ranges.push([i, end]);
        i = end;
        prevSig = ")";
        continue;
      }
    }

    if (
      o.regex &&
      c === "/" &&
      src[i - 1] !== "<" &&
      next !== ">" &&
      (REGEX_PREV.has(prevSig) || (prevSig === "a" && REGEX_KEYWORDS.has(prevWord)))
    ) {
      let j = i + 1;
      let inClass = false;
      let end = -1;
      while (j < n) {
        const ch = src[j];
        if (ch === "\n") break;
        if (ch === "\\") {
          j += 2;
          continue;
        }
        if (ch === "[") inClass = true;
        else if (ch === "]") inClass = false;
        else if (ch === "/" && !inClass) {
          j += 1;
          while (j < n && isIdentChar(src.charCodeAt(j))) j += 1;
          end = j;
          break;
        }
        j += 1;
      }
      if (end !== -1 && end - i > 2) {
        ranges.push([i, end]);
        i = end;
        prevSig = ")";
        prevWord = "";
        continue;
      }
    }

    if (templateDepths.length > 0) {
      const top = templateDepths.length - 1;
      if (c === "{") templateDepths[top] = (templateDepths[top] ?? 0) + 1;
      else if (c === "}") {
        if ((templateDepths[top] ?? 0) === 0) {
          templateDepths.pop();
          template(i, i + 1);
          continue;
        }
        templateDepths[top] = (templateDepths[top] ?? 0) - 1;
      }
    }

    const code = src.charCodeAt(i);
    if (isIdentChar(code)) {
      let j = i + 1;
      while (j < n && isIdentChar(src.charCodeAt(j))) j += 1;
      prevWord = src.slice(i, j);
      prevSig = "a";
      i = j;
      continue;
    }
    if (!isSpace(c)) {
      prevSig = c;
      prevWord = "";
    }
    i += 1;
  }
  return blankRanges(src, ranges);
}

function maskPython(src: string): string {
  const ranges: Array<[number, number]> = [];
  const n = src.length;
  let i = 0;
  while (i < n) {
    const c = src[i];
    if (c === "#") {
      const nl = src.indexOf("\n", i);
      const end = nl === -1 ? n : nl;
      ranges.push([i, end]);
      i = end;
      continue;
    }
    if (c === '"' || c === "'") {
      const triple = c.repeat(3);
      let end: number;
      if (src.startsWith(triple, i)) {
        let j = i + 3;
        end = n;
        while (j < n) {
          if (src[j] === "\\") {
            j += 2;
            continue;
          }
          if (src.startsWith(triple, j)) {
            end = j + 3;
            break;
          }
          j += 1;
        }
      } else {
        end = scanQuoted(src, i, c, false);
      }
      ranges.push([i, end]);
      i = end;
      continue;
    }
    i += 1;
  }
  return blankRanges(src, ranges);
}

const MASK_OPTIONS: Readonly<Record<Exclude<Family, "py">, CLikeOptions>> = {
  js: { templates: true, regex: true, rawBacktick: false, textBlocks: false, rust: false },
  go: { templates: false, regex: false, rawBacktick: true, textBlocks: false, rust: false },
  rs: { templates: false, regex: false, rawBacktick: false, textBlocks: false, rust: true },
  java: { templates: false, regex: false, rawBacktick: false, textBlocks: true, rust: false },
  unknown: { templates: false, regex: false, rawBacktick: false, textBlocks: false, rust: false },
};

/**
 * Replaces comments and string/char/template/regex literal contents with spaces. The result has exactly the same
 * length and the same newlines as the (CRLF-normalized) input, so offsets and line numbers line up 1:1.
 */
export function maskSource(source: string, language: SourceLanguage): string {
  const src = source.replace(/\r\n?/g, "\n");
  const family = familyOf(language);
  return family === "py" ? maskPython(src) : maskCLike(src, MASK_OPTIONS[family]);
}

// ---------------------------------------------------------------------------------------------------------------
// Symbols
// ---------------------------------------------------------------------------------------------------------------

export const SYMBOL_KINDS = [
  "function",
  "method",
  "class",
  "interface",
  "type",
  "enum",
  "struct",
  "trait",
  "impl",
  "module",
  "macro",
] as const;
export type SymbolKind = (typeof SYMBOL_KINDS)[number];

export interface SourceSymbol {
  name: string;
  kind: SymbolKind;
  /** 1-based, inclusive. Includes decorator/annotation/attribute lines directly above the declaration. */
  startLine: number;
  /** 1-based, inclusive. */
  endLine: number;
  /** The declaration header, whitespace-collapsed (up to the body brace or Python colon). */
  signature: string;
  /** The enclosing symbol's name, or a Go method's receiver type. */
  parent?: string;
  /** 0 for top-level declarations. */
  depth: number;
}

export interface EnclosingSymbol extends SourceSymbol {
  /** The requested changed lines this block covers, sorted. */
  changedLines: number[];
  /** Source lines `startLine..endLine`, joined with `\n`. */
  text: string;
}

const METHOD_PARENTS = new Set<SymbolKind>(["class", "interface", "struct", "trait", "impl", "enum"]);
const MAX_SIGNATURE_CHARS = 240;
const MAX_HEADER_SCAN = 4_000;

interface Draft {
  name: string;
  kind: SymbolKind;
  headerLine: number;
  startLine: number;
  endLine: number;
  matchOffset: number;
  bodyOpen: number | null;
  endOffset: number;
  signature: string;
  parentHint?: string;
}

interface Ctx {
  src: string;
  masked: string;
  lines: string[];
  maskedLines: string[];
  lineStarts: number[];
  depths: number[];
  parens: number[];
}

function buildCtx(source: string, language: SourceLanguage): Ctx {
  const src = source.replace(/\r\n?/g, "\n");
  const masked = maskSource(src, language);
  const lines = src.split("\n");
  const maskedLines = masked.split("\n");
  const lineStarts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineStarts.push(offset);
    offset += line.length + 1;
  }
  const depths: number[] = [];
  const parens: number[] = [];
  let depth = 0;
  let paren = 0;
  for (const line of maskedLines) {
    depths.push(depth);
    parens.push(paren);
    for (let k = 0; k < line.length; k += 1) {
      const ch = line[k];
      if (ch === "{") depth += 1;
      else if (ch === "}") depth = Math.max(0, depth - 1);
      else if (ch === "(" || ch === "[") paren += 1;
      else if (ch === ")" || ch === "]") paren = Math.max(0, paren - 1);
    }
  }
  return { src, masked, lines, maskedLines, lineStarts, depths, parens };
}

/** 0-based line index of an offset. */
function lineOf(ctx: Ctx, offset: number): number {
  let lo = 0;
  let hi = ctx.lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((ctx.lineStarts[mid] ?? 0) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function lineEnd(ctx: Ctx, line: number): number {
  return (ctx.lineStarts[line] ?? 0) + (ctx.lines[line]?.length ?? 0);
}

function trimBack(m: string, idx: number, floor: number): number {
  let j = idx;
  while (j > floor && isSpace(m[j])) j -= 1;
  return Math.max(j, floor);
}

function matchBrace(m: string, open: number): number {
  let depth = 0;
  for (let j = open; j < m.length; j += 1) {
    const ch = m[j];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return j;
    }
  }
  return m.length - 1;
}

/** `{` after one of these opens a type literal (`): { a: T } {`, `<T = { a: T }>`), not a body. */
const TYPE_LITERAL_PREV = new Set([":", "|", "&", ",", "<", "?", "="]);
/** The same after a type operator: `<T extends { a: T }>`, `x is { a: T }`. */
const TYPE_OPERATOR_PREV = /\b(?:extends|is|keyof|readonly)\s*$/;

/** Finds a declaration's body (`{ … }`) or its bodiless end (`;`). */
function scanBlock(ctx: Ctx, from: number): { end: number; bodyOpen: number | null } {
  const m = ctx.masked;
  const limit = Math.min(m.length, from + MAX_HEADER_SCAN);
  let paren = 0;
  let last = "";
  for (let j = from; j < limit; j += 1) {
    const ch = m[j] as string;
    if (isSpace(ch) && !isSpace(ctx.src[j])) {
      // Masked: a comment is nothing, but a literal type (`): "a" | "b" {`) ends the type before a body.
      const start = j;
      while (j + 1 < limit && isSpace(m[j + 1])) j += 1;
      if (/["'`]/.test(ctx.src.slice(start, j + 1).replace(/\/\/.*|\/\*[\s\S]*?(?:\*\/|$)/g, ""))) last = '"';
      continue;
    }
    if (ch === "(" || ch === "[") paren += 1;
    else if (ch === ")" || ch === "]") {
      if (paren === 0) return { end: trimBack(m, j - 1, from), bodyOpen: null };
      paren -= 1;
    } else if (paren === 0) {
      if (ch === ";") return { end: j, bodyOpen: null };
      if (ch === "}") return { end: trimBack(m, j - 1, from), bodyOpen: null };
      if (ch === "{") {
        const close = matchBrace(m, j);
        if (TYPE_LITERAL_PREV.has(last) || TYPE_OPERATOR_PREV.test(m.slice(Math.max(from, j - 40), j))) {
          j = close;
          last = "}";
          continue;
        }
        return { end: close, bodyOpen: j };
      }
    }
    if (!isSpace(ch)) last = ch;
  }
  return { end: lineEnd(ctx, lineOf(ctx, from)), bodyOpen: null };
}

const CONTINUES_AFTER = /(?:=>|[=|&,(<?:+\-*/.%^!~]|\b(?:extends|keyof|typeof|as|in|of|new|return|await|satisfies))\s*$/;
const CONTINUES_BEFORE = /^(?:\||&|\.|\?|:|=>|=|\+|-|\*|\/|%|extends\b|as\b|satisfies\b|<)/;

/** Finds the end of a declaration statement (`type X = …`, `const f = () => …`). */
function scanStatement(ctx: Ctx, from: number): number {
  const m = ctx.masked;
  let depth = 0;
  for (let j = from; j < m.length; j += 1) {
    const ch = m[j] as string;
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0) return trimBack(m, j - 1, from);
      depth -= 1;
    } else if (depth === 0 && ch === ";") return j;
    else if (depth === 0 && ch === "\n") {
      const line = lineOf(ctx, j);
      const before = m.slice(Math.max(from, ctx.lineStarts[line] ?? 0), j);
      if (CONTINUES_AFTER.test(before)) continue;
      let k = line + 1;
      while (k < ctx.maskedLines.length && (ctx.maskedLines[k] ?? "").trim() === "") k += 1;
      const nextText = (ctx.maskedLines[k] ?? "").trim();
      if (k < ctx.maskedLines.length && CONTINUES_BEFORE.test(nextText)) continue;
      return trimBack(m, j - 1, from);
    }
  }
  return trimBack(m, m.length - 1, from);
}

function collapse(text: string): string {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length > MAX_SIGNATURE_CHARS ? `${s.slice(0, MAX_SIGNATURE_CHARS - 1)}…` : s;
}

/** Extends a declaration upward over decorator/annotation/attribute lines. */
function decoratedStart(ctx: Ctx, headerLine: number, marker: RegExp): number {
  let start = headerLine;
  while (start > 0 && marker.test((ctx.maskedLines[start - 1] ?? "").trimStart())) start -= 1;
  return start;
}

type RuleMode = "block" | "statement";

interface DeclRule {
  re: RegExp;
  kind: SymbolKind | ((m: RegExpExecArray) => SymbolKind);
  mode: RuleMode;
  name?: (m: RegExpExecArray, ctx: Ctx, draft: { matchOffset: number; bodyOpen: number | null; endOffset: number }) => string | null;
  /** Rejects a statement-mode match whose full masked text is not what the rule wants. */
  validate?: (statement: string, m: RegExpExecArray) => boolean;
}

const ID = "[A-Za-z_$][\\w$]*";
const DECORATORS = "(?:@[\\w$.]+(?:\\([^)]*\\))?\\s+)*";
const NOISE_NAMES = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "function",
  "new",
  "throw",
  "else",
  "do",
  "try",
  "super",
  "this",
  "typeof",
  "await",
  "yield",
  "case",
  "synchronized",
]);

const isFunctionValue = (statement: string): boolean => /=>|\bfunction\b|\bclass\b/.test(statement);

const JS_RULES: DeclRule[] = [
  {
    re: new RegExp(`^\\s*(?:export\\s+(?<def>default\\s+)?)?(?:declare\\s+)?(?:async\\s+)?function\\b\\s*\\*?\\s*(?<name>${ID})?`),
    kind: "function",
    mode: "block",
    name: (m) => m.groups?.name ?? (m.groups?.def ? "default" : null),
  },
  {
    re: new RegExp(`^\\s*${DECORATORS}(?:export\\s+(?:default\\s+)?)?(?:declare\\s+)?(?:abstract\\s+)?class\\s+(?<name>${ID})`),
    kind: "class",
    mode: "block",
  },
  {
    re: new RegExp(`^\\s*(?:export\\s+(?:default\\s+)?)?(?:declare\\s+)?interface\\s+(?<name>${ID})`),
    kind: "interface",
    mode: "block",
  },
  { re: new RegExp(`^\\s*(?:export\\s+)?(?:declare\\s+)?(?:const\\s+)?enum\\s+(?<name>${ID})`), kind: "enum", mode: "block" },
  {
    re: new RegExp(`^\\s*(?:export\\s+)?(?:declare\\s+)?(?:namespace|module)\\s+(?<name>${ID}(?:\\.${ID})*)\\s*\\{`),
    kind: "module",
    mode: "block",
  },
  { re: new RegExp(`^\\s*(?:export\\s+)?(?:declare\\s+)?type\\s+(?<name>${ID})\\s*[<=]`), kind: "type", mode: "statement" },
  {
    re: new RegExp(
      `^\\s*(?:export\\s+)?(?:declare\\s+)?(?:const|let|var)\\s+(?<name>${ID})\\s*(?::[^=]*)?=\\s*(?<rest>(?:[\\w$.]+\\(\\s*)*(?:async\\s+)?(?:function\\b|class\\b|\\(|<|${ID}\\s*=>))`,
    ),
    kind: (m) => (/^(?:[\w$.]+\(\s*)*class\b/.test(m.groups?.rest ?? "") ? "class" : "function"),
    mode: "statement",
    validate: isFunctionValue,
  },
];

const JS_MODS = "(?:(?:public|private|protected|static|readonly|abstract|override|declare|async|accessor)\\s+)*";
const JS_MEMBER_RULES: DeclRule[] = [
  {
    re: new RegExp(
      `^\\s*${DECORATORS}${JS_MODS}(?:(?:get|set)\\s+(?=[#\\w$\\[]))?\\*?\\s*(?<name>#?${ID}|\\[[^\\]]+\\])\\s*[?!]?\\s*(?:<[^(]*>)?\\s*\\(`,
    ),
    kind: "method",
    mode: "block",
  },
  {
    re: new RegExp(`^\\s*${DECORATORS}${JS_MODS}(?<name>#?${ID})\\s*[?!]?\\s*(?::[^=]*)?=\\s*(?:async\\s+)?(?:function\\b|\\(|<|${ID}\\s*=>)`),
    kind: "method",
    mode: "statement",
    validate: isFunctionValue,
  },
];

const GO_ID = "[A-Za-z_]\\w*";
const GO_RULES: DeclRule[] = [
  {
    re: new RegExp(`^func\\s*\\(\\s*(?:${GO_ID}\\s+)?\\*?\\s*(?<recv>${GO_ID})(?:\\[[^\\]]*\\])?\\s*\\)\\s*(?<name>${GO_ID})`),
    kind: "method",
    mode: "block",
  },
  { re: new RegExp(`^func\\s+(?<name>${GO_ID})`), kind: "function", mode: "block" },
  { re: new RegExp(`^type\\s+(?<name>${GO_ID})(?:\\[[^\\]]*\\])?\\s+struct\\b`), kind: "struct", mode: "block" },
  { re: new RegExp(`^type\\s+(?<name>${GO_ID})(?:\\[[^\\]]*\\])?\\s+interface\\b`), kind: "interface", mode: "block" },
  { re: new RegExp(`^type\\s+(?<name>${GO_ID})\\b`), kind: "type", mode: "statement" },
];

function stripGenerics(text: string): string {
  let s = text;
  for (let k = 0; k < 8 && /<[^<>]*>/.test(s); k += 1) s = s.replace(/<[^<>]*>/g, "");
  return s;
}

function rustImplName(m: RegExpExecArray, ctx: Ctx, draft: { matchOffset: number; bodyOpen: number | null; endOffset: number }): string {
  const end = draft.bodyOpen ?? draft.endOffset + 1;
  let header = ctx.masked.slice(draft.matchOffset, end).replace(/^\s*(?:unsafe\s+)?impl\s*/, "");
  if (header.startsWith("<")) {
    let depth = 0;
    let k = 0;
    for (; k < header.length; k += 1) {
      if (header[k] === "<") depth += 1;
      else if (header[k] === ">" && header[k - 1] !== "-") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    header = header.slice(k + 1);
  }
  header = header.replace(/\bwhere\b[\s\S]*$/, "");
  const name = collapse(stripGenerics(header)).replace(/[;{]\s*$/, "").trim();
  return name || (m[0].trim() || "impl");
}

const RS_VIS = "(?:pub(?:\\s*\\([^)]*\\))?\\s+)?";
const RS_RULES: DeclRule[] = [
  {
    re: new RegExp(`^\\s*${RS_VIS}(?:default\\s+)?(?:const\\s+)?(?:async\\s+)?(?:unsafe\\s+)?(?:extern\\s+)?fn\\s+(?<name>\\w+)`),
    kind: "function",
    mode: "block",
  },
  { re: new RegExp(`^\\s*${RS_VIS}(?:struct|union)\\s+(?<name>\\w+)`), kind: "struct", mode: "block" },
  { re: new RegExp(`^\\s*${RS_VIS}enum\\s+(?<name>\\w+)`), kind: "enum", mode: "block" },
  { re: new RegExp(`^\\s*${RS_VIS}(?:unsafe\\s+)?(?:auto\\s+)?trait\\s+(?<name>\\w+)`), kind: "trait", mode: "block" },
  { re: /^\s*(?:unsafe\s+)?impl\b/, kind: "impl", mode: "block", name: rustImplName },
  { re: new RegExp(`^\\s*${RS_VIS}mod\\s+(?<name>\\w+)\\s*\\{`), kind: "module", mode: "block" },
  { re: new RegExp(`^\\s*${RS_VIS}type\\s+(?<name>\\w+)`), kind: "type", mode: "statement" },
  { re: /^\s*macro_rules!\s*(?<name>\w+)/, kind: "macro", mode: "block" },
];

const JAVA_ANNOTATIONS = "(?:@[\\w.]+(?:\\([^)]*\\))?\\s+)*";
const JAVA_RULES: DeclRule[] = [
  {
    re: new RegExp(
      `^\\s*${JAVA_ANNOTATIONS}(?:(?:public|protected|private|static|final|abstract|sealed|non-sealed|strictfp)\\s+)*(?<kw>class|interface|enum|record|@interface)\\s+(?<name>\\w+)`,
    ),
    kind: (m) => {
      const kw = m.groups?.kw;
      return kw === "interface" || kw === "@interface" ? "interface" : kw === "enum" ? "enum" : "class";
    },
    mode: "block",
  },
];
const JAVA_MEMBER_RULES: DeclRule[] = [
  {
    re: new RegExp(
      `^\\s*${JAVA_ANNOTATIONS}(?:(?:public|protected|private|static|final|abstract|synchronized|native|default|strictfp)\\s+)*(?:<[^>]*>\\s+)?(?:(?<type>[\\w$.]+(?:<[^;(){}=]*>)?(?:\\[\\])*)\\s+)?(?<name>[A-Za-z_$][\\w$]*)\\s*\\(`,
    ),
    kind: "method",
    mode: "block",
    name: (m) => {
      const name = m.groups?.name ?? null;
      const type = m.groups?.type;
      if (name === null || NOISE_NAMES.has(name) || (type !== undefined && NOISE_NAMES.has(type))) return null;
      return name;
    },
  },
];

interface LanguageSpec {
  rules: DeclRule[];
  memberRules: DeclRule[];
  memberContainers: ReadonlySet<SymbolKind>;
  decorator: RegExp;
}

const SPECS: Readonly<Record<"js" | "go" | "rs" | "java", LanguageSpec>> = {
  js: { rules: JS_RULES, memberRules: JS_MEMBER_RULES, memberContainers: new Set(["class"]), decorator: /^@[\w$.]+(?:\(.*\))?\s*$/ },
  go: { rules: GO_RULES, memberRules: [], memberContainers: new Set(), decorator: /^$a/ },
  rs: { rules: RS_RULES, memberRules: [], memberContainers: new Set(), decorator: /^#!?\[/ },
  java: {
    rules: JAVA_RULES,
    memberRules: JAVA_MEMBER_RULES,
    memberContainers: new Set(["class", "interface", "enum"]),
    decorator: /^@(?!interface\b)[\w.]+(?:\(.*\))?\s*$/,
  },
};

function applyRule(ctx: Ctx, rule: DeclRule, line: number, m: RegExpExecArray, decorator: RegExp): Draft | null {
  const masked = ctx.maskedLines[line] ?? "";
  const indent = masked.length - masked.trimStart().length;
  const matchOffset = (ctx.lineStarts[line] ?? 0) + indent;
  let bodyOpen: number | null = null;
  let endOffset: number;
  if (rule.mode === "block") {
    const r = scanBlock(ctx, matchOffset);
    bodyOpen = r.bodyOpen;
    endOffset = r.end;
  } else {
    endOffset = scanStatement(ctx, matchOffset);
    if (rule.validate && !rule.validate(ctx.masked.slice(matchOffset, endOffset + 1), m)) return null;
  }
  const name = rule.name ? rule.name(m, ctx, { matchOffset, bodyOpen, endOffset }) : (m.groups?.name ?? null);
  if (!name) return null;
  const kind = typeof rule.kind === "function" ? rule.kind(m) : rule.kind;
  const sigEnd = bodyOpen ?? Math.min(endOffset + 1, lineEnd(ctx, line));
  const draft: Draft = {
    name,
    kind,
    headerLine: line,
    startLine: decoratedStart(ctx, line, decorator),
    endLine: Math.max(line, lineOf(ctx, endOffset)),
    matchOffset,
    bodyOpen,
    endOffset,
    signature: collapse(ctx.src.slice(matchOffset, sigEnd)),
  };
  const recv = m.groups?.recv;
  if (recv) draft.parentHint = recv;
  return draft;
}

function braceDepthBefore(ctx: Ctx, offset: number): { depth: number; paren: number } {
  const line = lineOf(ctx, offset);
  let depth = ctx.depths[line] ?? 0;
  let paren = ctx.parens[line] ?? 0;
  for (let j = ctx.lineStarts[line] ?? 0; j < offset; j += 1) {
    const ch = ctx.masked[j];
    if (ch === "{") depth += 1;
    else if (ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "(" || ch === "[") paren += 1;
    else if (ch === ")" || ch === "]") paren = Math.max(0, paren - 1);
  }
  return { depth, paren };
}

function extractBraceDrafts(ctx: Ctx, spec: LanguageSpec): Draft[] {
  const drafts: Draft[] = [];
  const headers = new Set<number>();
  for (let line = 0; line < ctx.maskedLines.length; line += 1) {
    const text = ctx.maskedLines[line] ?? "";
    if (text.trim() === "") continue;
    for (const rule of spec.rules) {
      const m = rule.re.exec(text);
      if (!m) continue;
      const draft = applyRule(ctx, rule, line, m, spec.decorator);
      if (draft) {
        drafts.push(draft);
        headers.add(line);
      }
      break;
    }
  }

  if (spec.memberRules.length === 0) return drafts;
  const containers = drafts
    .filter((d) => d.bodyOpen !== null && spec.memberContainers.has(d.kind))
    .map((d) => {
      const at = braceDepthBefore(ctx, d.bodyOpen as number);
      return { draft: d, bodyLine: lineOf(ctx, d.bodyOpen as number), depth: at.depth + 1, paren: at.paren };
    });
  if (containers.length === 0) return drafts;

  for (let line = 0; line < ctx.maskedLines.length; line += 1) {
    if (headers.has(line)) continue;
    const text = ctx.maskedLines[line] ?? "";
    if (text.trim() === "") continue;
    let container: (typeof containers)[number] | undefined;
    for (const c of containers) {
      if (line > c.bodyLine && line <= c.draft.endLine && (!container || c.bodyLine > container.bodyLine)) container = c;
    }
    if (!container || ctx.depths[line] !== container.depth || ctx.parens[line] !== container.paren) continue;
    for (const rule of spec.memberRules) {
      const m = rule.re.exec(text);
      if (!m) continue;
      const name = m.groups?.name ?? "";
      if (NOISE_NAMES.has(name)) break;
      if (container.draft.kind === "enum" && !m.groups?.type && /^[A-Z][A-Z0-9_]*$/.test(name)) break;
      const draft = applyRule(ctx, rule, line, m, spec.decorator);
      if (draft) drafts.push(draft);
      break;
    }
  }
  return drafts;
}

function indentWidth(text: string): number {
  let w = 0;
  for (const ch of text) {
    if (ch === " ") w += 1;
    else if (ch === "\t") w += 4;
    else break;
  }
  return w;
}

const PY_DECL = /^([ \t]*)(?:async[ \t]+)?(def|class)[ \t]+([A-Za-z_]\w*)/;

function extractPythonDrafts(ctx: Ctx): Draft[] {
  const drafts: Draft[] = [];
  const count = ctx.maskedLines.length;
  for (let line = 0; line < count; line += 1) {
    const text = ctx.maskedLines[line] ?? "";
    const m = PY_DECL.exec(text);
    if (!m) continue;
    const indent = indentWidth(m[1] ?? "");
    const matchOffset = (ctx.lineStarts[line] ?? 0) + (m[1] ?? "").length;
    let colon = -1;
    let depth = 0;
    const limit = Math.min(ctx.masked.length, matchOffset + MAX_HEADER_SCAN);
    for (let j = matchOffset; j < limit; j += 1) {
      const ch = ctx.masked[j];
      if (ch === "(" || ch === "[" || ch === "{") depth += 1;
      else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
      else if (ch === ":" && depth === 0) {
        colon = j;
        break;
      }
    }
    const headerEnd = colon === -1 ? lineEnd(ctx, line) : colon;
    const headerLine = lineOf(ctx, headerEnd);
    let endLine = headerLine;
    const after = colon === -1 ? "" : ctx.masked.slice(colon + 1, lineEnd(ctx, headerLine));
    if (after.trim() === "") {
      for (let k = headerLine + 1; k < count; k += 1) {
        const body = ctx.maskedLines[k] ?? "";
        if (body.trim() === "") continue;
        if (indentWidth(body) <= indent) break;
        endLine = k;
      }
    }
    let start = line;
    while (start > 0) {
      const prev = ctx.maskedLines[start - 1] ?? "";
      if (!prev.trimStart().startsWith("@") || indentWidth(prev) !== indent) break;
      start -= 1;
    }
    drafts.push({
      name: m[3] ?? "",
      kind: m[2] === "class" ? "class" : "function",
      headerLine: line,
      startLine: start,
      endLine,
      matchOffset,
      bodyOpen: null,
      endOffset: lineEnd(ctx, endLine),
      signature: collapse(ctx.src.slice(matchOffset, colon === -1 ? headerEnd : colon + 1)),
    });
  }
  return drafts;
}

function finalize(drafts: Draft[]): SourceSymbol[] {
  const sorted = [...drafts].sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine || a.headerLine - b.headerLine);
  const out: SourceSymbol[] = [];
  const stack: SourceSymbol[] = [];
  const seen = new Set<string>();
  for (const d of sorted) {
    const key = `${d.startLine}:${d.endLine}:${d.name}:${d.kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const startLine = d.startLine + 1;
    const endLine = d.endLine + 1;
    while (stack.length > 0) {
      const top = stack[stack.length - 1] as SourceSymbol;
      if (top.startLine <= startLine && endLine <= top.endLine) break;
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    const kind: SymbolKind = d.kind === "function" && parent && METHOD_PARENTS.has(parent.kind) ? "method" : d.kind;
    const symbol: SourceSymbol = { name: d.name, kind, startLine, endLine, signature: d.signature, depth: stack.length };
    const parentName = d.parentHint ?? parent?.name;
    if (parentName !== undefined) symbol.parent = parentName;
    out.push(symbol);
    stack.push(symbol);
  }
  return out;
}

/**
 * Extracts declarations (functions, methods, classes, interfaces, types, enums, structs, traits, impls, modules) with
 * exact 1-based line ranges, sorted by `startLine` (outer before inner). Unknown languages yield `[]`.
 */
export function extractSymbols(source: string, path: string, language: SourceLanguage = detectLanguage(path)): SourceSymbol[] {
  const family = familyOf(language);
  if (family === "unknown") return [];
  const ctx = buildCtx(source, language);
  const drafts = family === "py" ? extractPythonDrafts(ctx) : extractBraceDrafts(ctx, SPECS[family]);
  return finalize(drafts);
}

/** Lines `start..end` (1-based, inclusive) of `source`. */
export function sliceLines(source: string, startLine: number, endLine: number): string {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  return lines.slice(Math.max(0, startLine - 1), Math.max(0, endLine)).join("\n");
}

export interface EnclosingOptions {
  language?: SourceLanguage;
  /** Already-extracted symbols for `source`, to skip a second parse. */
  symbols?: readonly SourceSymbol[];
}

/**
 * The innermost declaration around each changed line, deduplicated. When both a symbol and one of its ancestors are
 * selected, only the ancestor is kept (it already contains the inner block). Lines outside every declaration are
 * ignored. Sorted by `startLine`.
 */
export function findEnclosingSymbols(
  source: string,
  path: string,
  changedLines: Iterable<number>,
  options: EnclosingOptions = {},
): EnclosingSymbol[] {
  const symbols = options.symbols ?? extractSymbols(source, path, options.language ?? detectLanguage(path));
  if (symbols.length === 0) return [];
  const selected = new Map<SourceSymbol, Set<number>>();
  for (const line of changedLines) {
    let best: SourceSymbol | undefined;
    for (const s of symbols) {
      if (s.startLine <= line && line <= s.endLine && (!best || s.endLine - s.startLine < best.endLine - best.startLine)) best = s;
    }
    if (!best) continue;
    let set = selected.get(best);
    if (!set) {
      set = new Set();
      selected.set(best, set);
    }
    set.add(line);
  }
  const chosen = [...selected.keys()];
  const kept = chosen.filter(
    (s) => !chosen.some((o) => o !== s && o.startLine <= s.startLine && s.endLine <= o.endLine && o.endLine - o.startLine > s.endLine - s.startLine),
  );
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  return kept
    .map((s): EnclosingSymbol => {
      const covered = new Set<number>();
      for (const [inner, set] of selected) {
        if (s.startLine <= inner.startLine && inner.endLine <= s.endLine) for (const l of set) covered.add(l);
      }
      return {
        ...s,
        changedLines: [...covered].sort((a, b) => a - b),
        text: lines.slice(s.startLine - 1, s.endLine).join("\n"),
      };
    })
    .sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine);
}

// ---------------------------------------------------------------------------------------------------------------
// Identifiers
// ---------------------------------------------------------------------------------------------------------------

const KEYWORDS = new Set(
  (
    "abstract any as assert async await bool boolean break byte case catch char class const constructor continue crate " +
    "debugger declare def default defer del delete do double dyn elif else enum except export extends extern false final " +
    "finally float fn for from func function get global go goto if impl implements import in instanceof int interface " +
    "is keyof lambda let long loop map match mod module move mut namespace native never new nil nonlocal not null number " +
    "object of or package pass private protected pub public raise readonly record ref return satisfies select self Self " +
    "set short static str string struct super switch symbol synchronized this throw throws trait transient true try type " +
    "typeof uint undefined union unknown unsafe use var void volatile where while with yield chan fallthrough range " +
    "elseif None True False async await"
  ).split(" "),
);

const NOISE_IDENTIFIERS = new Set(
  (
    "console log warn error info debug push pop shift unshift slice splice concat join split map filter reduce forEach " +
    "find findIndex some every includes indexOf keys values entries then catch finally resolve reject toString valueOf " +
    "length String Number Object Array Promise JSON Math Error Date Map Set Boolean Symbol RegExp parse stringify " +
    "print len range str int dict list tuple isinstance super make append fmt Println Printf Sprintf Errorf Ok Err Some " +
    "Vec Box Option Result unwrap expect clone into iter collect format assert assertEquals require describe test " +
    "trim replace startsWith endsWith toLowerCase toUpperCase has get set add delete clear call apply bind from of"
  ).split(" "),
);

export interface IdentifierOptions {
  language?: SourceLanguage;
  /** Default 32. */
  max?: number;
  /** Identifiers shorter than this are dropped. Default 3. */
  minLength?: number;
}

const CALL_RE = /(?<![\w$])([A-Za-z_$][\w$]*)\s*(?:<[\w$.,\s<>[\]]*>)?\s*\(/g;
const TYPE_RE = /(?<![\w$])([A-Z][\w$]*[a-z][\w$]*)(?![\w$])/g;

/**
 * Candidate function, method and type names referenced by added lines (strings, comments, keywords, common
 * built-ins and short tokens removed), most frequent first. Accepts diff lines (only `add` lines count) or raw strings.
 */
export function extractCalledIdentifiers(lines: ReadonlyArray<DiffLine | string>, options: IdentifierOptions = {}): string[] {
  const text = lines
    .filter((l) => typeof l === "string" || l.kind === "add")
    .map((l) => (typeof l === "string" ? l : l.content))
    .join("\n");
  const masked = maskSource(text, options.language ?? "ts");
  const minLength = options.minLength ?? 3;
  const counts = new Map<string, { count: number; first: number }>();
  const seen = new Set<number>();
  const add = (name: string, index: number): void => {
    if (seen.has(index)) return;
    seen.add(index);
    if (name.length < minLength || KEYWORDS.has(name) || NOISE_IDENTIFIERS.has(name) || /^_+$/.test(name)) return;
    const entry = counts.get(name);
    if (entry) entry.count += 1;
    else counts.set(name, { count: 1, first: index });
  };
  for (const m of masked.matchAll(CALL_RE)) add(m[1] ?? "", m.index ?? 0);
  for (const m of masked.matchAll(TYPE_RE)) add(m[1] ?? "", m.index ?? 0);
  return [...counts.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[1].first - b[1].first)
    .slice(0, options.max ?? 32)
    .map(([name]) => name);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 1-based lines where each name appears as a whole identifier in code (never inside strings or comments).
 * Names that never appear are absent from the map.
 */
export function findIdentifierLines(
  source: string,
  path: string,
  names: readonly string[],
  language: SourceLanguage = detectLanguage(path),
): Map<string, number[]> {
  const result = new Map<string, number[]>();
  const valid = [...new Set(names)].filter((n) => /^[A-Za-z_$][\w$]*$/.test(n));
  if (valid.length === 0) return result;
  const re = new RegExp(`(?<![\\w$])(${valid.map(escapeRegExp).join("|")})(?![\\w$])`, "g");
  const lines = maskSource(source, language).split("\n");
  lines.forEach((line, index) => {
    for (const m of line.matchAll(re)) {
      const name = m[1] as string;
      const list = result.get(name) ?? [];
      if (list[list.length - 1] !== index + 1) list.push(index + 1);
      result.set(name, list);
    }
  });
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------------------------------------------

function normalizePath(path: string): string | null {
  const out: string[] = [];
  for (const seg of path.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(seg);
  }
  return out.join("/");
}

const JS_EXTENSIONS = [".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];

/** The repository file a relative JS/TS import names, if the tree has it. */
export function resolveJsModule(fromPath: string, spec: string, tree: ReadonlySet<string>): string[] {
  if (!spec.startsWith(".")) return [];
  const base = normalizePath(`${dirname(fromPath)}/${spec}`);
  if (base === null) return [];
  const candidates = [base];
  const stripped = base.replace(/\.(?:[cm]?js|jsx)$/, "");
  for (const ext of JS_EXTENSIONS) candidates.push(stripped + ext);
  for (const ext of JS_EXTENSIONS) candidates.push(`${base}/index${ext}`);
  const hit = candidates.find((c) => tree.has(c));
  return hit === undefined ? [] : [hit];
}

function resolvePython(fromPath: string, spec: string, tree: ReadonlySet<string>): string[] {
  const dots = /^\.*/.exec(spec)?.[0].length ?? 0;
  const rest = spec.slice(dots).replace(/\./g, "/");
  const roots: string[] = [];
  if (dots > 0) {
    let dir = dirname(fromPath);
    for (let k = 1; k < dots; k += 1) dir = dirname(dir);
    roots.push(dir);
  } else {
    roots.push("", "src");
  }
  for (const root of roots) {
    const base = [root, rest].filter(Boolean).join("/");
    if (!base) continue;
    for (const c of [`${base}.py`, `${base}/__init__.py`]) if (tree.has(c)) return [c];
  }
  return [];
}

function resolveJava(spec: string, tree: ReadonlySet<string>): string[] {
  if (spec.endsWith(".*")) return [];
  const suffix = `/${spec.replace(/\./g, "/")}.java`;
  for (const path of tree) if (path.endsWith(suffix) || path === suffix.slice(1)) return [path];
  return [];
}

function resolveRust(fromPath: string, spec: string, tree: ReadonlySet<string>): string[] {
  if (spec.startsWith("mod:")) {
    const name = spec.slice(4);
    const dir = dirname(fromPath);
    const base = basename(fromPath);
    const own = base === "mod.rs" || base === "lib.rs" || base === "main.rs" ? dir : `${dir}/${base.replace(/\.rs$/, "")}`;
    for (const c of [`${own}/${name}.rs`, `${own}/${name}/mod.rs`]) {
      const p = normalizePath(c);
      if (p !== null && tree.has(p)) return [p];
    }
    return [];
  }
  const srcAt = fromPath.lastIndexOf("src/");
  if (srcAt === -1 || !spec.startsWith("crate::")) return [];
  const root = fromPath.slice(0, srcAt + 3);
  const segs = spec.slice("crate::".length).split("::").filter((s) => /^\w+$/.test(s));
  for (let len = segs.length; len > 0; len -= 1) {
    const base = `${root}/${segs.slice(0, len).join("/")}`;
    for (const c of [`${base}.rs`, `${base}/mod.rs`]) if (tree.has(c)) return [c];
  }
  return [];
}

function goPackages(tree: ReadonlySet<string>): Map<string, string[]> {
  const dirs = new Map<string, string[]>();
  for (const p of tree) {
    if (!p.endsWith(".go") || p.endsWith("_test.go")) continue;
    const dir = dirname(p);
    const list = dirs.get(dir) ?? [];
    list.push(p);
    dirs.set(dir, list);
  }
  for (const list of dirs.values()) list.sort();
  return dirs;
}

function resolveGo(spec: string, packages: ReadonlyMap<string, string[]>): string[] {
  const segs = spec.split("/");
  for (let start = 0; start < segs.length; start += 1) {
    const files = packages.get(segs.slice(start).join("/"));
    if (files && files.length > 0) return files;
  }
  return [];
}

/** Module specifiers imported by a source file (relative or absolute, as written). */
export function extractImportSpecifiers(source: string, path: string, language: SourceLanguage = detectLanguage(path)): string[] {
  const family = familyOf(language);
  const src = source.replace(/\r\n?/g, "\n");
  const masked = maskSource(src, language);
  const out: string[] = [];
  const live = (index: number): boolean => masked[index] === src[index];
  if (family === "js") {
    const patterns = [
      /(?<![\w$.])(?:import|export)\s+(?:type\s+)?(?:[\w$*{}\s,]+?\s+from\s+)?["']([^"'\n]+)["']/g,
      /(?<![\w$.])(?:require|import)\s*\(\s*["']([^"'\n]+)["']\s*\)/g,
    ];
    for (const re of patterns) for (const m of src.matchAll(re)) if (live(m.index ?? 0)) out.push(m[1] ?? "");
  } else if (family === "py") {
    for (const line of masked.split("\n")) {
      const from = /^\s*from\s+(\.*[\w.]*)\s+import\s+\(?([\w\s,*]+)/.exec(line);
      if (from) {
        const mod = from[1] ?? "";
        out.push(mod);
        for (const name of (from[2] ?? "").split(",")) {
          const n = name.trim().split(/\s+/)[0] ?? "";
          if (/^\w+$/.test(n)) out.push(mod.endsWith(".") ? `${mod}${n}` : `${mod}.${n}`);
        }
        continue;
      }
      const imp = /^\s*import\s+([\w.]+(?:\s*,\s*[\w.]+)*)/.exec(line);
      if (imp) for (const name of (imp[1] ?? "").split(",")) out.push(name.trim());
    }
  } else if (family === "go") {
    const block = /(?<![\w$])import\s*(?:\(([^)]*)\)|([\w.]+\s+)?"([^"\n]+)")/g;
    for (const m of src.matchAll(block)) {
      if (!live(m.index ?? 0)) continue;
      if (m[3]) out.push(m[3]);
      else for (const s of (m[1] ?? "").matchAll(/"([^"\n]+)"/g)) out.push(s[1] ?? "");
    }
  } else if (family === "java") {
    for (const m of masked.matchAll(/^\s*import\s+(?:static\s+)?([\w.]+(?:\.\*)?)\s*;/gm)) out.push(m[1] ?? "");
  } else if (family === "rs") {
    for (const m of masked.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;/gm)) out.push(`mod:${m[1] ?? ""}`);
    for (const m of masked.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+(crate::[\w:]+)/gm)) out.push(m[1] ?? "");
  }
  return [...new Set(out.filter(Boolean))];
}

/**
 * Repository paths a file imports, resolved against the repo tree (relative JS/TS imports, Python modules, Java
 * imports, Go packages, Rust `mod`/`use crate::`). Package imports that do not live in the tree are ignored.
 */
export function resolveImports(source: string, path: string, treePaths: Iterable<string>): string[] {
  const tree = treePaths instanceof Set ? (treePaths as ReadonlySet<string>) : new Set(treePaths);
  const language = detectLanguage(path);
  const family = familyOf(language);
  const out: string[] = [];
  let packages: Map<string, string[]> | undefined;
  for (const spec of extractImportSpecifiers(source, path, language)) {
    let hits: string[] = [];
    if (family === "js") hits = resolveJsModule(path, spec, tree);
    else if (family === "py") hits = resolvePython(path, spec, tree);
    else if (family === "java") hits = resolveJava(spec, tree);
    else if (family === "rs") hits = resolveRust(path, spec, tree);
    else if (family === "go") hits = resolveGo(spec, (packages ??= goPackages(tree)));
    for (const h of hits) if (h !== path && !out.includes(h)) out.push(h);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Related tests
// ---------------------------------------------------------------------------------------------------------------

const TEST_DIR_SEGMENTS = new Set(["test", "tests", "__tests__", "__test__", "spec", "specs", "testing", "e2e"]);
const NEUTRAL_DIR_SEGMENTS = new Set(["src", "lib", "main", "java", "kotlin", "source", "sources"]);
const GENERIC_STEMS = new Set(["index", "main", "mod", "lib", "__init__", "utils", "util", "helpers", "types", "constants", "config"]);
const ALIAS_STEMS = new Set(["index", "mod", "__init__", "main", "lib"]);

/** The subject stem of a test file (`foo` for `foo.test.ts`, `test_foo.py`, `FooTest.java`, …), or `null`. */
export function testSubject(path: string): string | null {
  const base = basename(path);
  const segments = dirname(path).split("/");
  const patterns: RegExp[] = [
    /^(.+?)\.(?:test|spec|e2e|unit|int)\.[cm]?[jt]sx?$/,
    /^(.+)_test\.go$/,
    /^test_(.+)\.pyi?$/,
    /^(.+)_tests?\.py$/,
    /^(.+?)(?:Tests?|IT|Spec)\.(?:java|kt)$/,
  ];
  for (const re of patterns) {
    const m = re.exec(base);
    if (m?.[1]) return m[1];
  }
  if (segments.includes("__tests__")) {
    const m = /^(.+?)\.[cm]?[jt]sx?$/.exec(base);
    if (m?.[1]) return m[1];
  }
  if (segments.includes("tests") && base.endsWith(".rs")) return base.replace(/(?:_tests?)?\.rs$/, "");
  return null;
}

/** True for test files and anything under a test directory. */
export function isTestPath(path: string): boolean {
  return testSubject(path) !== null || dirname(path).split("/").some((s) => TEST_DIR_SEGMENTS.has(s));
}

function normalizedDir(path: string): string[] {
  return dirname(path)
    .split("/")
    .filter((s) => s !== "" && !TEST_DIR_SEGMENTS.has(s) && !NEUTRAL_DIR_SEGMENTS.has(s));
}

function isSuffix(short: readonly string[], long: readonly string[]): boolean {
  if (short.length > long.length) return false;
  return short.every((seg, k) => long[long.length - short.length + k] === seg);
}

export interface RelatedTestOptions {
  /** Default 5. */
  max?: number;
  /** Paths to leave out, e.g. every file the PR touches. */
  exclude?: Iterable<string>;
}

/**
 * Test files in the repository tree that most likely exercise `changedPath` — siblings (`foo.test.ts`,
 * `foo_test.go`, `test_foo.py`), `__tests__/` folders and mirrored test trees (`src/a/foo.ts` → `test/a/foo.test.ts`,
 * `src/main/java/x/Foo.java` → `src/test/java/x/FooTest.java`). Ranked by path proximity, then path. A test file
 * itself has no related tests.
 */
export function findRelatedTestPaths(changedPath: string, repoTreePaths: Iterable<string>, options: RelatedTestOptions = {}): string[] {
  if (testSubject(changedPath) !== null) return [];
  const language = detectLanguage(changedPath);
  const family = familyOf(language);
  if (family === "unknown") return [];
  const base = basename(changedPath);
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const stems = new Set([stem]);
  const parentName = basename(dirname(changedPath));
  if (ALIAS_STEMS.has(stem) && parentName) stems.add(parentName);
  const generic = GENERIC_STEMS.has(stem);
  const exclude = new Set(options.exclude ?? []);
  const srcDir = dirname(changedPath);
  const srcNorm = normalizedDir(changedPath);

  const scored: Array<{ path: string; score: number }> = [];
  for (const candidate of repoTreePaths) {
    if (candidate === changedPath || exclude.has(candidate)) continue;
    const subject = testSubject(candidate);
    if (subject === null || !stems.has(subject)) continue;
    if (familyOf(detectLanguage(candidate)) !== family) continue;
    const testDir = dirname(candidate);
    const testNorm = normalizedDir(candidate);
    let score: number;
    if (testDir === srcDir) score = 100;
    else if (testNorm.length === srcNorm.length && isSuffix(testNorm, srcNorm)) score = 80;
    else if (isSuffix(testNorm, srcNorm) || isSuffix(srcNorm, testNorm)) score = 60;
    else {
      let common = 0;
      while (common < srcNorm.length && srcNorm[common] === testNorm[common]) common += 1;
      score = 20 + common;
    }
    if (subject !== stem) score -= 5;
    if (generic && testDir !== srcDir && dirname(testDir) !== dirname(srcDir) && testDir !== `${srcDir}/__tests__`) continue;
    const distance = Math.abs(testNorm.length - srcNorm.length);
    scored.push({ path: candidate, score: score - Math.min(distance, 9) / 10 });
  }
  scored.sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return scored.slice(0, options.max ?? 5).map((s) => s.path);
}
