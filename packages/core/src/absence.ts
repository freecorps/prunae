/**
 * Absence claims: a finding that says an identifier, export, import, module or file "does not exist" is checked
 * against the head revision before anyone reads it. When the thing exists, the finding is refuted and the place it
 * exists is recorded as evidence.
 *
 * Only positive evidence refutes. A declaration that is not found (a truncated tree, a scan bound, an unsupported
 * language) never proves the claim: the finding just goes on to verification.
 *
 * Claim extraction is pure. Refutation takes a file reader so the caller decides where head files come from (the R2
 * snapshot cache in the Worker, a fixture in tests).
 */
import { detectLanguage, extractSymbols, maskSource, resolveImports, type SourceLanguage } from "./symbols.ts";

export type AbsenceKind = "symbol" | "export" | "import" | "module" | "path";

export interface AbsenceClaim {
  kind: AbsenceKind;
  /** The identifier, module or path the finding says is missing. */
  name: string;
  /** A file or module the claim is about (`… is not exported from ./runner`). */
  scope?: string;
  /**
   * The claim is about the finding's own file ("not defined", "does not exist in this file", "cannot find name"): only
   * a declaration there, or an import of the name that resolves to an export, refutes it. An export elsewhere does not.
   */
  local?: true;
}

const CODE_TOKEN = String.raw`(?:\x60([^\x60\n]{1,160})\x60|'([^'\s]{1,160})'|"([^"\s]{1,160})"|([A-Za-z_$@][\w$./@-]*))`;
const SCOPE_TOKEN = String.raw`(?:\x60([^\x60\n]{1,200})\x60|'([^'\s]{1,200})'|"([^"\s]{1,200})"|((?:\.{1,2}\/)?[\w@$.-]+(?:\/[\w@$.-]+)*))`;

interface ClaimPattern {
  kind: AbsenceKind;
  re: RegExp;
  /** Without an explicit scope the claim is about the finding's own file ("`x` is not defined", "cannot find name"). */
  local?: true;
  /** Which token group set holds the subject (1 = first token, 2 = second). */
  subject: 1 | 2;
  /** Which token group set holds the scope, when the pattern has one. */
  scope?: 1 | 2;
}

const s = (pattern: string, flags = "iu") => new RegExp(pattern, flags);
/** "in this file", "here", "neste arquivo": the claim is about the finding's own scope. */
const LOCAL_TAIL =
  /^[^.!?]*?(?:\b(?:in|within|inside)\s+(?:this|the current|the same)\s+(?:file|module|scope|function|component|class|block|closure|handler)\b|\bhere\b|\blocally\b|\b(?:neste|nesse)\s+(?:arquivo|m[oó]dulo|escopo|componente)\b|\b(?:nesta|nessa)\s+(?:fun[cç][aã]o|classe)\b|\baqui\b)/i;
/** "does not exist on guests", "is not defined when the flag is off": runtime state, not a missing declaration. */
const RUNTIME_TAIL =
  /\b(?:exist|defined|declared|existe|definid[oa]|declarad[oa])\s+(?:on|for|when|if|until|unless|yet|at runtime|in (?:some|certain|the response|the payload|the request|production|older)|quando|se|para|em tempo)\b/i;
const RUNTIME_GUARD = String.raw`(?!\s+(?:on|for|when|if|until|unless|yet|at runtime|in (?:some|the response|the payload|the request|production)|quando|se|para|em tempo))`;

/** Each pattern has up to two tokens; groups 1-4 are the first token, 5-8 the second. */
const CLAIM_PATTERNS: readonly ClaimPattern[] = [
  // "<scope> does not export <name>", "<scope> has no exported member <name>"
  { kind: "export", re: s(`${SCOPE_TOKEN}\\s+(?:does not|doesn't|do not|don't|no longer)\\s+exports?\\s+(?:a\\s+|any\\s+)?(?:symbol\\s+|function\\s+|member\\s+)?${CODE_TOKEN}`), subject: 2, scope: 1 },
  { kind: "export", re: s(`${SCOPE_TOKEN}\\s+has no exported member(?:\\s+named)?\\s+${CODE_TOKEN}`), subject: 2, scope: 1 },
  { kind: "export", re: s(`no export(?:ed member)?\\s+named\\s+${CODE_TOKEN}(?:\\s+(?:in|from)\\s+${SCOPE_TOKEN})?`), subject: 1, scope: 2 },
  // "<name> is not exported (from <scope>)"
  { kind: "export", re: s(`${CODE_TOKEN}\\s+(?:is|are|was|were)(?:\\s+not|n't)\\s+(?:actually\\s+)?exported(?:\\s+(?:from|by|in)\\s+${SCOPE_TOKEN})?`), subject: 1, scope: 2 },
  { kind: "export", re: s(`${CODE_TOKEN}\\s+n[aã]o\\s+(?:[eé]|est[aá]|foi|s[aã]o)\\s+exportad[oa]s?(?:\\s+(?:de|em|por|pelo|pela)\\s+${SCOPE_TOKEN})?`), subject: 1, scope: 2 },
  // "<name> is not imported (in <scope>)", "missing import of <name>"
  { kind: "import", re: s(`${CODE_TOKEN}\\s+(?:is|are|was|were)(?:\\s+not|n't)\\s+(?:actually\\s+)?imported(?:\\s+(?:in|into|by)\\s+${SCOPE_TOKEN})?`), subject: 1, scope: 2 },
  { kind: "import", re: s(`(?:missing|no)\\s+import\\s+(?:of|for)\\s+${CODE_TOKEN}`), subject: 1 },
  { kind: "import", re: s(`without (?:first\\s+)?importing\\s+${CODE_TOKEN}`), subject: 1 },
  { kind: "import", re: s(`${CODE_TOKEN}\\s+n[aã]o\\s+(?:[eé]|est[aá]|foi|s[aã]o)\\s+importad[oa]s?`), subject: 1 },
  { kind: "import", re: s(`(?:falta|faltando)\\s+(?:importar|o import de|a importa[cç][aã]o de)\\s+${CODE_TOKEN}`), subject: 1 },
  // Modules and packages.
  { kind: "module", re: s(`cannot find (?:module|package)\\s+${CODE_TOKEN}`), subject: 1 },
  { kind: "module", re: s(`(?:module|package|dependency)\\s+${CODE_TOKEN}\\s+(?:is not installed|isn't installed|cannot be (?:found|resolved)|does not exist|doesn't exist|is missing)`), subject: 1 },
  { kind: "module", re: s(`${CODE_TOKEN}\\s+(?:is not|isn't)\\s+(?:installed|a (?:declared\\s+)?dependency|listed in (?:the\\s+)?package\\.json|in (?:the\\s+)?package\\.json|declared in (?:the\\s+)?package\\.json)`), subject: 1 },
  // Existence of an identifier.
  { kind: "symbol", re: s(`cannot find (?:name|symbol)\\s+${CODE_TOKEN}`), subject: 1, local: true },
  { kind: "symbol", re: s(`${CODE_TOKEN}\\s+(?:does not|doesn't|do not|don't)\\s+exist(?:\\s+(?:anywhere\\s+)?in\\s+${SCOPE_TOKEN})?${RUNTIME_GUARD}`), subject: 1, scope: 2 },
  { kind: "symbol", re: s(`${CODE_TOKEN}\\s+(?:is|are)(?:\\s+not|n't)\\s+(?:defined|declared)(?:\\s+(?:anywhere\\s+)?in\\s+${SCOPE_TOKEN})?${RUNTIME_GUARD}`), subject: 1, scope: 2, local: true },
  { kind: "symbol", re: s(`${CODE_TOKEN}\\s+(?:is|are)\\s+undefined\\s+(?:in|anywhere in)\\s+${SCOPE_TOKEN}`), subject: 1, scope: 2 },
  { kind: "symbol", re: s(`${CODE_TOKEN}\\s+n[aã]o\\s+existe(?:\\s+(?:em|no|na)\\s+${SCOPE_TOKEN})?${RUNTIME_GUARD}`), subject: 1, scope: 2 },
  { kind: "symbol", re: s(`${CODE_TOKEN}\\s+n[aã]o\\s+(?:est[aá]|[eé]|foi)\\s+(?:definid|declarad)[oa]s?(?:\\s+(?:em|no|na)\\s+${SCOPE_TOKEN})?${RUNTIME_GUARD}`), subject: 1, scope: 2, local: true },
];

const STOP_SUBJECTS = new Set(
  (
    "it this that these those which what there here function method class module file export import value field " +
    "property variable symbol name code check guard test helper call type key path package dependency one item " +
    "isso isto ele ela essa esse arquivo fun[cç][aã]o m[oó]dulo"
  ).split(" "),
);

function tokenAt(match: RegExpExecArray, set: 1 | 2): { text: string; marked: boolean } | null {
  const base = set === 1 ? 1 : 5;
  for (let i = 0; i < 4; i += 1) {
    const value = match[base + i];
    if (value !== undefined && value !== "") return { text: value, marked: i < 3 };
  }
  return null;
}

/** Bare words count only when they look like code: camelCase, snake_case, dotted, a path, `$` or `@`. */
function codeLike(token: { text: string; marked: boolean }): boolean {
  const t = token.text.trim();
  if (t === "" || STOP_SUBJECTS.has(t.toLowerCase())) return false;
  if (token.marked) return /^[\w$@./:-]+(?:\(\))?$/.test(t);
  return /[a-z][A-Z]|_|\$|\.|\/|@/.test(t) || /^[A-Z][a-z]+[A-Z]/.test(t);
}

function cleanName(raw: string): string {
  return raw.trim().replace(/\(\)$/, "").replace(/[.,;:]+$/, "");
}

function isPathLike(name: string): boolean {
  return name.includes("/") && !name.startsWith("@") ? true : /\.(?:[cm]?[jt]sx?|py|go|rs|java|json|ya?ml|toml|md|css|html?)$/i.test(name);
}

/** Every absence claim in a finding's title and body (at most `limit`, in order of appearance). */
export function absenceClaims(text: string, limit = 3): AbsenceClaim[] {
  const out: AbsenceClaim[] = [];
  const seen = new Set<string>();
  const prose = text.replace(/```[\s\S]*?```/g, " ");
  for (const sentence of prose.split(/(?<=[.!?])\s+|\n+/)) {
    for (const pattern of CLAIM_PATTERNS) {
      const match = pattern.re.exec(sentence);
      if (!match) continue;
      // A conditional or negated claim ("if `x` does not exist", "it is not true that …") is not an assertion.
      const before = sentence.slice(0, match.index);
      if (/\b(?:if|whether|unless|in case|not true that|caso|se)\s+(?:\S+\s+){0,2}$/i.test(before)) continue;
      const subject = tokenAt(match, pattern.subject);
      if (!subject || !codeLike(subject)) continue;
      let name = cleanName(subject.text);
      let kind = pattern.kind;
      if (kind === "symbol" && isPathLike(name)) kind = "path";
      if (kind === "path") name = name.replace(/^\.\//, "");
      if (kind === "symbol" && RUNTIME_TAIL.test(sentence.slice(match.index))) continue;
      // `user.profile` does not exist: a member at runtime, not a declaration.
      if (kind === "symbol" && /[.#]/.test(name)) continue;
      if (kind !== "module" && kind !== "path") name = name.split(/[.#:]+/).filter(Boolean).pop() ?? name;
      if (kind !== "module" && kind !== "path" && !/^[A-Za-z_$][\w$]*$/.test(name)) continue;
      if (kind === "module" && (/^node:/.test(name) || !/^(?:@[\w.-]+\/)?[\w.-]+(?:\/[\w.-]+)*$/.test(name))) continue;
      const claim: AbsenceClaim = { kind, name };
      const scopeToken = pattern.scope !== undefined ? tokenAt(match, pattern.scope) : null;
      if (scopeToken && (scopeToken.marked || codeLike(scopeToken) || /\.[a-z]{1,4}$/i.test(scopeToken.text))) {
        const scope = cleanName(scopeToken.text);
        if (scope !== name && !STOP_SUBJECTS.has(scope.toLowerCase())) claim.scope = scope;
      }
      if (kind === "symbol" && claim.scope === undefined && (pattern.local || LOCAL_TAIL.test(sentence.slice(match.index)))) {
        claim.local = true;
      }
      const key = `${claim.kind}:${claim.name}:${claim.scope ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(claim);
      break;
    }
    if (out.length >= limit) break;
  }
  return out.slice(0, limit);
}

// ---------------------------------------------------------------------------------------------------------------
// Declarations, exports and imports in one file
// ---------------------------------------------------------------------------------------------------------------

type Family = "js" | "py" | "go" | "rs" | "java" | "unknown";

function familyOf(language: SourceLanguage): Family {
  if (language === "ts" || language === "tsx" || language === "js" || language === "jsx") return "js";
  return language === "py" || language === "go" || language === "rs" || language === "java" ? language : "unknown";
}

function esc(name: string): string {
  return name.replace(/[$]/g, "\\$");
}

/** First line (1-based) whose masked text matches `re` (multiline, global). */
function firstLine(masked: string, re: RegExp): number | null {
  re.lastIndex = 0;
  const m = re.exec(masked);
  if (!m) return null;
  return masked.slice(0, m.index + (m[0].length - m[0].trimStart().length)).split("\n").length;
}

/** Names listed in `{ … }` export/import clauses, with `a as b` read as `b` (or `a` when `useSource`). */
function braceNames(clause: string, useSource: boolean): string[] {
  return clause
    .split(",")
    .map((part) => part.trim().replace(/^type\s+/, ""))
    .filter(Boolean)
    .map((part) => {
      const [left, right] = part.split(/\s+as\s+/);
      return ((useSource ? left : right ?? left) ?? "").trim();
    });
}

export interface FoundAt {
  line: number;
  /** `export * from` specifiers the export may come through (JS/TS only), when no direct export was found. */
  starSpecifiers?: string[];
}

/** Where `name` is exported from a file (an export declaration, an export list, CommonJS, Python/Go/Rust/Java public). */
export function findExport(source: string, path: string, name: string): FoundAt | null {
  const language = detectLanguage(path);
  const family = familyOf(language);
  if (family === "unknown" || !source.includes(name)) {
    return family === "js" ? starsOnly(source, language) : null;
  }
  const src = source.replace(/\r\n?/g, "\n");
  const masked = maskSource(src, language);
  const n = esc(name);
  if (family === "js") {
    const direct = firstLine(
      masked,
      new RegExp(
        String.raw`^[ \t]*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum|namespace|module)\s+${n}(?![\w$])` +
          String.raw`|(?:^|[;\s])export\s+\*\s+as\s+${n}(?![\w$])` +
          String.raw`|(?:module\.)?exports\.${n}\s*=` +
          String.raw`|^[ \t]*export\s+default\s+${n}\s*;?\s*$`,
        "gm",
      ),
    );
    if (direct !== null) return { line: direct };
    for (const m of masked.matchAll(/(?:^|[;\s])export\s+(?:type\s+)?\{([^}]*)\}/g)) {
      if (braceNames(m[1] ?? "", false).includes(name)) return { line: masked.slice(0, (m.index ?? 0) + 1).split("\n").length };
    }
    for (const m of masked.matchAll(/module\.exports\s*=\s*\{([^}]*)\}/g)) {
      const names = (m[1] ?? "").split(",").map((p) => p.split(":")[0]?.trim() ?? "");
      if (names.includes(name)) return { line: masked.slice(0, m.index ?? 0).split("\n").length };
    }
    return starsOnly(source, language);
  }
  const patterns: Record<Exclude<Family, "js" | "unknown">, RegExp> = {
    py: new RegExp(String.raw`^(?:async\s+)?def\s+${n}\b|^class\s+${n}\b|^${n}\s*(?::[^=\n]*)?=(?!=)|^from\s+\S+\s+import\s+[^\n]*\b${n}\b`, "gm"),
    go: /^[A-Z]/.test(name)
      ? new RegExp(String.raw`^(?:func|type|var|const)\s+(?:\([^)]*\)\s*)?${n}\b|^\t+${n}\s+(?:=|[\w.*\[])`, "gm")
      : /$^/g,
    rs: new RegExp(String.raw`\bpub(?:\([^)]*\))?\s+(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|type|const|static|mod|union|macro)\s+${n}\b|\bpub(?:\([^)]*\))?\s+use\s+[^;]*\b${n}\b`, "gm"),
    java: new RegExp(String.raw`\bpublic\b[^;{=\n]*\b(?:class|interface|enum|record)\s+${n}\b|\bpublic\b[^;{=(\n]*\s${n}\s*\(`, "gm"),
  };
  const line = firstLine(masked, patterns[family]);
  return line !== null ? { line } : null;
}

function starsOnly(source: string, language: SourceLanguage): FoundAt | null {
  const src = source.replace(/\r\n?/g, "\n");
  const masked = maskSource(src, language);
  const stars: string[] = [];
  for (const m of src.matchAll(/(?:^|[;\s])export\s+\*\s+from\s+["']([^"'\n]+)["']/g)) {
    const at = (m.index ?? 0) + m[0].indexOf("export");
    if (masked[at] === "e") stars.push(m[1] ?? "");
  }
  return stars.length > 0 ? { line: 0, starSpecifiers: stars } : null;
}

/** Where `name` is declared in a file, exported or not (functions, classes, variables, types, methods). */
export function findDeclaration(source: string, path: string, name: string): number | null {
  if (!source.includes(name)) return null;
  const exported = findExport(source, path, name);
  if (exported && exported.line > 0) return exported.line;
  const language = detectLanguage(path);
  const family = familyOf(language);
  if (family === "unknown") return null;
  const src = source.replace(/\r\n?/g, "\n");
  const masked = maskSource(src, language);
  const n = esc(name);
  const patterns: Record<Exclude<Family, "unknown">, RegExp> = {
    js: new RegExp(
      String.raw`(?<![\w$.])(?:function\*?|class|const|let|var|interface|type|enum|namespace)\s+${n}(?![\w$])` +
        String.raw`|^[ \t]*(?:(?:public|private|protected|static|readonly|async|override|get|set)\s+)*${n}\s*(?:<[^>\n]*>)?\([^)\n]*\)\s*(?::[^{;\n]+)?\{`,
      "gm",
    ),
    py: new RegExp(String.raw`\bdef\s+${n}\b|\bclass\s+${n}\b|^[ \t]*${n}\s*(?::[^=\n]*)?=(?!=)`, "gm"),
    go: new RegExp(String.raw`\bfunc\s+(?:\([^)]*\)\s*)?${n}\b|\b(?:type|var|const)\s+${n}\b|\b${n}\s*:=`, "gm"),
    rs: new RegExp(String.raw`\b(?:fn|struct|enum|trait|type|const|static|mod|let(?:\s+mut)?)\s+${n}\b|\bmacro_rules!\s*${n}\b`, "gm"),
    java: new RegExp(String.raw`\b(?:class|interface|enum|record)\s+${n}\b|\b[\w<>\[\],]+\s+${n}\s*\([^)\n]*\)\s*(?:throws[^{\n]*)?\{`, "gm"),
  };
  const line = firstLine(masked, patterns[family]);
  if (line !== null) return line;
  const symbol = extractSymbols(src, path, language).find((sym) => sym.name === name);
  return symbol ? symbol.startLine : null;
}

/** Where `name` is imported into a file (ES modules, CommonJS, Python, Go aliases, Rust `use`, Java). */
export function findImport(source: string, path: string, name: string): number | null {
  if (!source.includes(name)) return null;
  const language = detectLanguage(path);
  const family = familyOf(language);
  const src = source.replace(/\r\n?/g, "\n");
  const masked = maskSource(src, language);
  const n = esc(name);
  if (family === "js") {
    const direct = firstLine(
      masked,
      new RegExp(
        String.raw`(?<![\w$.])import\s+(?:type\s+)?${n}\s*(?:,|from\b)` +
          String.raw`|(?<![\w$.])import\s+\*\s+as\s+${n}(?![\w$])` +
          String.raw`|(?<![\w$.])(?:const|let|var)\s+${n}\s*=\s*(?:await\s+)?(?:require|import)\s*\(`,
        "gm",
      ),
    );
    if (direct !== null) return direct;
    for (const m of masked.matchAll(/(?<![\w$.])import\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{([^}]*)\}/g)) {
      if (braceNames(m[1] ?? "", false).includes(name)) return masked.slice(0, m.index ?? 0).split("\n").length;
    }
    for (const m of masked.matchAll(/(?<![\w$.])(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(?:await\s+)?(?:require|import)\s*\(/g)) {
      const names = (m[1] ?? "").split(",").map((p) => (p.split(":")[1] ?? p.split(":")[0] ?? "").trim());
      if (names.includes(name)) return masked.slice(0, m.index ?? 0).split("\n").length;
    }
    return null;
  }
  const patterns: Partial<Record<Family, RegExp>> = {
    py: new RegExp(String.raw`^\s*from\s+\S+\s+import\s+[^\n]*\b${n}\b|^\s*import\s+[^\n]*\b${n}\b`, "gm"),
    go: new RegExp(String.raw`^\s*(?:import\s+)?${n}\s+"|"[^"\n]*/${n}"`, "gm"),
    rs: new RegExp(String.raw`\buse\s+[^;]*\b${n}\b`, "gm"),
    java: new RegExp(String.raw`^\s*import\s+(?:static\s+)?[\w.]*\.${n}\s*;`, "gm"),
  };
  const re = patterns[family];
  // Go import paths live in strings, which masking blanks: search the raw text for those.
  return re ? firstLine(family === "go" ? src : masked, re) : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Refutation against the head revision
// ---------------------------------------------------------------------------------------------------------------

export interface AbsenceEvidence {
  path: string;
  /** 1-based; absent for a path or a package.json entry. */
  line?: number;
  /** What was found, e.g. `export function emptyConfig(` or `dependencies.zod`. */
  text: string;
}

export interface AbsenceRefutation {
  claim: AbsenceClaim;
  evidence: AbsenceEvidence;
}

export interface AbsenceSource {
  /** Every file path of the head tree. */
  tree: readonly string[];
  /** Head file text, `null` when unreadable. */
  read: (path: string) => Promise<string | null>;
  /** Paths changed by the PR: scanned early. */
  priorityPaths?: readonly string[];
  /** Files read by a tree scan for one claim. Default 60. */
  maxScanFiles?: number;
  /** Distinct files read for one finding, across all its claims. Default 80. */
  maxReads?: number;
}

const DEFAULT_MAX_READS = 80;

const SCAN_EXT = /\.(?:[cm]?[jt]sx?|py|pyi|go|rs|java)$/i;
const PACKAGE_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;

function dirOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

function lineText(source: string, line: number): string {
  return (source.replace(/\r\n?/g, "\n").split("\n")[line - 1] ?? "").trim().slice(0, 160);
}

/** A file or module a claim names, resolved against the tree (exact path, unique basename, or an import specifier). */
export function resolveScope(scope: string, fromPath: string, tree: readonly string[]): string | null {
  const clean = scope.replace(/^\.\/(?=[^.])/, "");
  const set = new Set(tree);
  if (set.has(clean)) return clean;
  if (/^\.{1,2}\//.test(scope) || /^[@\w][\w./@-]*$/.test(scope)) {
    const language = detectLanguage(fromPath);
    if (familyOf(language) === "js" && /^\.{1,2}\//.test(scope)) {
      const hit = resolveImports(`import x from ${JSON.stringify(scope)};\n`, fromPath, set)[0];
      if (hit) return hit;
    }
  }
  if (!clean.includes("/") || /\.[a-z]{1,4}$/i.test(clean)) {
    const tail = `/${clean.replace(/^\/+/, "")}`;
    const hits = tree.filter((p) => p.endsWith(tail) || p === clean);
    if (hits.length === 1) return hits[0] ?? null;
    if (!/\.[a-z]{1,4}$/i.test(clean)) {
      const withExt = tree.filter((p) => SCAN_EXT.test(p) && (p.replace(SCAN_EXT, "") === clean || p.replace(SCAN_EXT, "").endsWith(tail)));
      if (withExt.length === 1) return withExt[0] ?? null;
    }
  }
  return null;
}

async function refutePath(claim: AbsenceClaim, source: AbsenceSource): Promise<AbsenceEvidence | null> {
  const name = claim.name.replace(/^\/+/, "");
  const hit = source.tree.find((p) => p === name) ??
    source.tree.find((p) => SCAN_EXT.test(p) && p.replace(SCAN_EXT, "") === name) ??
    source.tree.find((p) => p.startsWith(`${name}/`));
  return hit ? { path: hit, text: hit === name ? "file exists at head" : `exists at head as ${hit}` } : null;
}

async function refuteModule(claim: AbsenceClaim, findingPath: string, source: AbsenceSource): Promise<AbsenceEvidence | null> {
  const manifests = source.tree.filter((p) => p === "package.json" || p.endsWith("/package.json"));
  const ancestors = new Set<string>();
  for (let dir = dirOf(findingPath); ; dir = dirOf(dir)) {
    ancestors.add(dir === "" ? "package.json" : `${dir}/package.json`);
    if (dir === "") break;
  }
  const ordered = [...manifests.filter((p) => ancestors.has(p)), ...manifests.filter((p) => !ancestors.has(p))].slice(0, 30);
  const root = claim.name.startsWith("@") ? claim.name.split("/").slice(0, 2).join("/") : (claim.name.split("/")[0] ?? claim.name);
  for (const path of ordered) {
    const text = await source.read(path);
    if (!text) continue;
    let pkg: unknown;
    try {
      pkg = JSON.parse(text);
    } catch {
      continue;
    }
    if (typeof pkg !== "object" || pkg === null) continue;
    const record = pkg as Record<string, unknown>;
    if (record.name === root) return { path, text: `workspace package "${root}"` };
    // Another workspace's dependency does not resolve from the finding's file: only a manifest above it declares one.
    if (!ancestors.has(path)) continue;
    for (const field of PACKAGE_FIELDS) {
      const deps = record[field];
      if (typeof deps === "object" && deps !== null && Object.prototype.hasOwnProperty.call(deps, root)) {
        return { path, text: `${field}.${root}` };
      }
    }
  }
  return null;
}

/** Files worth scanning for a declaration of `name`, most likely first. */
function scanOrder(name: string, findingPath: string, source: AbsenceSource, exclude: ReadonlySet<string>): string[] {
  const lower = name.toLowerCase();
  const priority = new Set(source.priorityPaths ?? []);
  const dir = dirOf(findingPath);
  const rank = (p: string) => {
    const base = p.slice(p.lastIndexOf("/") + 1).replace(SCAN_EXT, "").toLowerCase();
    if (base === lower) return 0;
    if (base.includes(lower) || (lower.includes(base) && base.length >= 4)) return 1;
    if (priority.has(p)) return 2;
    if (dirOf(p) === dir) return 3;
    if (/(?:^|\/)(?:index|mod|__init__|lib|main)\.[a-z]+$/i.test(p)) return 4;
    return 5;
  };
  return source.tree
    .filter((p) => SCAN_EXT.test(p) && !exclude.has(p) && !/(?:^|\/)(?:node_modules|vendor|dist|build)\//.test(p))
    .map((p) => [p, rank(p)] as const)
    .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([p]) => p);
}

/** An export of `name` from `path`, following `export * from` up to `depth` levels. */
async function exportThrough(path: string, name: string, source: AbsenceSource, depth: number, seen: Set<string>): Promise<AbsenceEvidence | null> {
  if (seen.has(path) || seen.size > 12) return null;
  seen.add(path);
  const text = await source.read(path);
  if (text === null) return null;
  const found = findExport(text, path, name);
  if (!found) return null;
  if (found.line > 0) return { path, line: found.line, text: lineText(text, found.line) };
  if (depth <= 0) return null;
  const tree = new Set(source.tree);
  for (const spec of found.starSpecifiers ?? []) {
    const target = resolveImports(`export * from ${JSON.stringify(spec)};\n`, path, tree)[0];
    if (!target) continue;
    const hit = await exportThrough(target, name, source, depth - 1, seen);
    if (hit) return hit;
  }
  return null;
}

async function refuteIdentifier(claim: AbsenceClaim, findingPath: string, source: AbsenceSource): Promise<AbsenceEvidence | null> {
  const scope = claim.scope !== undefined ? resolveScope(claim.scope, findingPath, source.tree) : null;
  const name = claim.name;
  if (claim.kind === "export") {
    if (scope) return exportThrough(scope, name, source, 2, new Set());
  }
  if (claim.kind === "import") {
    const target = scope ?? findingPath;
    const text = await source.read(target);
    if (text === null) return null;
    const line = findImport(text, target, name) ?? findDeclaration(text, target, name);
    return line !== null ? { path: target, line, text: lineText(text, line) } : null;
  }
  if (claim.kind === "symbol" && scope) {
    const text = await source.read(scope);
    if (text === null) return null;
    const line = findDeclaration(text, scope, name);
    return line !== null ? { path: scope, line, text: lineText(text, line) } : null;
  }
  // Unscoped: a declaration in the finding's own file, or an export behind an import of the name there. A local
  // claim stops here; a general one ("`x` does not exist") is also refuted by an export anywhere in the tree.
  const read = new Set<string>();
  const own = await source.read(findingPath);
  read.add(findingPath);
  if (own !== null) {
    if (claim.kind === "symbol") {
      const line = findDeclaration(own, findingPath, name);
      if (line !== null) return { path: findingPath, line, text: lineText(own, line) };
    }
    // An import alone proves nothing (the module may not export the name), and a module the file imports for other
    // names proves nothing either: follow imports only when the file imports this name.
    if (findImport(own, findingPath, name) !== null) {
      for (const dep of resolveImports(own, findingPath, new Set(source.tree)).slice(0, 20)) {
        const hit = await exportThrough(dep, name, source, 1, new Set());
        read.add(dep);
        if (hit) return hit;
      }
    }
  }
  if (claim.local) return null;
  const budget = source.maxScanFiles ?? 60;
  let scanned = 0;
  for (const path of scanOrder(name, findingPath, source, read)) {
    if (scanned >= budget) break;
    scanned += 1;
    const text = await source.read(path);
    if (text === null || !text.includes(name)) continue;
    const found = findExport(text, path, name);
    if (found && found.line > 0) return { path, line: found.line, text: lineText(text, found.line) };
  }
  return null;
}

/**
 * The first claim of a finding that the head revision refutes, with where the thing exists. `null` when no claim is
 * refuted (which proves nothing about the finding).
 */
export async function refuteAbsence(claims: readonly AbsenceClaim[], findingPath: string, input: AbsenceSource): Promise<AbsenceRefutation | null> {
  // One read budget for the whole finding (scoped files, followed imports, re-exports and the scan), each path once.
  const limit = input.maxReads ?? DEFAULT_MAX_READS;
  const reads = new Map<string, Promise<string | null>>();
  const source: AbsenceSource = {
    ...input,
    read: (path) => {
      const known = reads.get(path);
      if (known) return known;
      if (reads.size >= limit) return Promise.resolve(null);
      const pending = input.read(path);
      reads.set(path, pending);
      return pending;
    },
  };
  for (const claim of claims) {
    let evidence: AbsenceEvidence | null = null;
    if (claim.kind === "path") evidence = await refutePath(claim, source);
    else if (claim.kind === "module") evidence = await refuteModule(claim, findingPath, source);
    else evidence = await refuteIdentifier(claim, findingPath, source);
    if (evidence) return { claim, evidence };
  }
  return null;
}

/** `path:line: text` for traces and diagnostics. */
export function formatAbsenceEvidence(evidence: AbsenceEvidence): string {
  return `${evidence.path}${evidence.line !== undefined ? `:${evidence.line}` : ""}: ${evidence.text}`;
}
