import {
  detectLanguage,
  estimateTokens,
  extractCalledIdentifiers,
  findEnclosingSymbols,
  findIdentifierLines,
  findRelatedTestPaths,
  isTestPath,
  resolveImports,
  type DiffHunk,
  type ReviewPart,
  type SourceLanguage,
  type SourceSymbol,
} from "@freecorps/prunae-core";
import { resolveInstructions, type InstructionFile, type LearnedRuleInput } from "./instructions.ts";
import type { SnapshotCache, SnapshotCacheStats, SnapshotTree } from "./snapshotCache.ts";

/**
 * Deterministic, token-budgeted Context Pack for one review part, assembled before any thinking model call.
 *
 * Sections, in priority order (earlier sections are filled first and never displaced by later ones):
 * 1. `instructions` — hierarchical instruction files (root first) and active learned rules matching the part's paths.
 * 2. `enclosing` — the full enclosing function/type around every changed hunk, with head line numbers.
 * 3. `references` — definitions of identifiers the change references and call sites of the symbols it changes, found
 *    in the part's own files, the files they import and same-directory siblings (all through the R2 snapshot cache).
 * 4. `tests` — related test files the PR does not touch.
 *
 * Every block is rendered whole or not at all; an oversized block degrades to an excerpt (or is cut at a line
 * boundary with an explicit marker) before it is dropped, so the rendered pack is always well-formed and its
 * `estimateTokens` never exceeds `maxTokens`.
 */

export const DEFAULT_CONTEXT_PACK_TOKENS = 16_000;

/** Budget lower-priority material by the size and spread of the actual slices, not the full PR. */
export function contextTarget(part: ReviewPart, ceiling: number): number {
  if (part.overBudget || part.files.some(f => f.segment || /auth|permission|security|migration|billing|payment|crypto/i.test(f.path))) return ceiling;
  const hunks = part.files.reduce((sum, file) => sum + file.hunks.length, 0);
  const units = Math.floor(part.estimatedTokens / 1_000) + Math.max(0, hunks - 1) + 2 * Math.max(0, part.files.length - 1);
  return Math.max(1, Math.floor(ceiling * Math.min(16, 8 + units) / 16));
}

export const CONTEXT_SECTION_KINDS = ["instructions", "enclosing", "references", "tests"] as const;
export type ContextSectionKind = (typeof CONTEXT_SECTION_KINDS)[number];

export type ContextBlockKind = "instruction_file" | "learned_rule" | "enclosing" | "definition" | "call_site" | "test";

export interface ContextBlock {
  ruleId?: string;
  kind: ContextBlockKind;
  title: string;
  path?: string;
  startLine?: number;
  endLine?: number;
  /** True when only part of the underlying unit is shown (excerpt or line-boundary cut). */
  excerpt: boolean;
  /** The exact rendered text, newline-terminated. */
  text: string;
  tokens: number;
}

export interface ContextSection {
  kind: ContextSectionKind;
  title: string;
  /** Rendered section heading, newline-terminated; charged once when the first block is kept. */
  header: string;
  blocks: ContextBlock[];
  /** Candidate blocks dropped because they did not fit. */
  omittedBlocks: number;
}

export interface ContextPackDiagnostics {
  targetTokens?: number;
  maxTokens: number;
  /** `estimateTokens(renderContextPack(pack))`. Always `<= maxTokens`. */
  budgetUsed: number;
  /** Sections where a block was dropped, excerpted or cut to respect the budget. */
  truncatedSections: ContextSectionKind[];
  omittedBlocks: number;
  /** R2 + in-memory snapshot hits during this build. */
  cacheHits: number;
  r2Hits: number;
  memoryHits: number;
  /** GitHub API reads during this build. */
  githubFetches: number;
  filesRead: number;
  /** Non-fatal problems (e.g. the repo tree could not be read). */
  warnings: string[];
}

export interface ContextPack {
  partIndex: number;
  headSha: string;
  /** Rendered pack preamble, newline-terminated. */
  preamble: string;
  sections: ContextSection[];
  diagnostics: ContextPackDiagnostics;
}

export interface ContextPackInput {
  cache: Pick<SnapshotCache, "getFile" | "getFiles" | "getTree" | "getText" | "getSymbols" | "stats">;
  headSha: string;
  /** Lets deleted files contribute their enclosing blocks from the base revision. */
  baseSha?: string;
  /** Policy stays on the PR base even when comparing against a previous head. */
  policySha?: string;
  part: ReviewPart;
  /** Every path the PR touches. Related tests among them are skipped. Defaults to the part's paths. */
  touchedPaths?: readonly string[];
  learnedRules?: readonly LearnedRuleInput[];
  repoId?: string;
  /** Default 16 000 (`contextPackTokens`). */
  maxTokens?: number;
  /** Apply a softer target to references and tests while preserving instructions and enclosing scopes. */
  adaptiveBudget?: boolean;
  /** Call sites shown per changed symbol. Default 3. */
  maxCallersPerSymbol?: number;
  /** Definitions shown for referenced identifiers. Default 8. */
  maxDefinitions?: number;
  /** Related test files. Default 3. */
  maxRelatedTests?: number;
  /** Import/sibling files scanned for definitions and call sites, beyond the part's own files. Default 16. */
  maxSearchFiles?: number;
  /** Files larger than this (bytes, from the tree) are not scanned. Default 200 000. */
  maxSearchFileBytes?: number;
}

interface Row {
  /** Head line number; `null` for unnumbered text and omission markers. */
  n: number | null;
  text: string;
}

interface Variant {
  heading: string;
  lang: string;
  rows: Row[];
  fenced: boolean;
  excerpt: boolean;
}

interface Candidate {
  ruleId?: string;
  section: ContextSectionKind;
  kind: ContextBlockKind;
  title: string;
  path?: string;
  startLine?: number;
  endLine?: number;
  /** Most complete first. The last one may be cut at a line boundary when `trimmable`. */
  variants: Variant[];
  trimmable: boolean;
  /** Upper bound for this block, as a fraction of `maxTokens`. */
  share: number;
}

const SECTION_TITLES: Readonly<Record<ContextSectionKind, string>> = {
  instructions: "Repository instructions",
  enclosing: "Enclosing definitions of changed code",
  references: "Related definitions and call sites",
  tests: "Related tests (not modified by this PR)",
};

const SECTION_NOTES: Readonly<Record<ContextSectionKind, string>> = {
  instructions: "Files are listed root first; deeper files are more specific and take precedence. Learned rules come from past reviews.",
  enclosing: "Full functions/types around each changed hunk, and changed documents with their other sections, numbered with head line numbers.",
  references: "Definitions of identifiers the change uses and places that use the symbols it changes.",
  tests: "Existing tests that likely exercise the changed files.",
};

/** Per-block ceilings, as fractions of the whole budget. */
const SHARES: Readonly<Record<ContextBlockKind, number>> = {
  instruction_file: 0.2,
  learned_rule: 0.05,
  enclosing: 0.25,
  definition: 0.08,
  call_site: 0.03,
  test: 0.15,
};
const INSTRUCTIONS_SECTION_SHARE = 0.4;

/** Prose documents whose edits are shown with the rest of the document (see "Changed documents"). */
const DOC_FILE = /\.(?:md|mdx|markdown|rst|adoc|txt)$/i;
/** Markdown ATX titles (`## Title`). */
const MD_PREFIX_HEADING = /^\s{0,3}#{1,6}\s+\S/;
/** Markdown setext underlines (`===` / `---` under a paragraph line). */
const MD_UNDERLINE = /^\s{0,3}(?:=+|-{2,})\s*$/;
/** Markdown code fences: nothing inside one is a title. */
const MD_FENCE = /^\s{0,3}(`{3,}|~{3,})/;
/** A closing fence carries no info string (CommonMark). */
const MD_FENCE_CLOSE = /^\s{0,3}(`{3,}|~{3,})\s*$/;
/** AsciiDoc titles (`== Title`). Its `====` lines delimit blocks, so underlines are not titles there. */
const ADOC_PREFIX_HEADING = /^={1,6}\s+\S/;
/** reStructuredText title underlines: one punctuation character repeated. */
const RST_UNDERLINE = /^([=\-~^"'`#*+:.])\1{2,}\s*$/;

/**
 * Head lines (1-based) of a document's section titles, as `[title, underline]` ranges, by format: Markdown ATX and
 * setext titles outside code fences, AsciiDoc `=` titles, reStructuredText underlined titles. Plain text has none.
 */
export function documentHeadings(lines: readonly string[], path: string): Array<[number, number]> {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  const out: Array<[number, number]> = [];
  const underlined = (k: number, rule: RegExp) => {
    const above = (lines[k - 1] ?? "").trim();
    // An underline titles the non-empty line above it; a lone rule (after a blank line or another rule) does not.
    return k > 0 && rule.test(lines[k] ?? "") && above !== "" && !rule.test(above);
  };
  if (ext === "adoc") {
    lines.forEach((line, k) => ADOC_PREFIX_HEADING.test(line) && out.push([k + 1, k + 1]));
  } else if (ext === "rst") {
    lines.forEach((_, k) => underlined(k, RST_UNDERLINE) && out.push([k, k + 1]));
  } else if (ext !== "txt") {
    let fence: string | null = null;
    lines.forEach((line, k) => {
      const marker = (fence === null ? MD_FENCE : MD_FENCE_CLOSE).exec(line)?.[1];
      if (marker !== undefined && (fence === null || (marker[0] === fence[0] && marker.length >= fence.length))) {
        fence = fence === null ? marker : null;
        return;
      }
      if (fence !== null) return;
      if (MD_PREFIX_HEADING.test(line)) out.push([k + 1, k + 1]);
      // Under a fence or an ATX title, `---` is a rule, not a setext underline.
      else if (underlined(k, MD_UNDERLINE) && !MD_FENCE.test(lines[k - 1] ?? "") && !MD_PREFIX_HEADING.test(lines[k - 1] ?? "")) out.push([k, k + 1]);
    });
  }
  return out;
}

/** Fence language of a document, by extension. */
function documentLang(path: string): string {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return ext === "rst" ? "rst" : ext === "adoc" ? "asciidoc" : ext === "txt" ? "text" : "markdown";
}
/** Longer documents are left to lookups: the outline alone would crowd out code context. */
const MAX_DOC_LINES = 2_000;

/** `3-5, 9, 12-14`: a sorted list of line numbers as ranges. */
function compactLines(lines: readonly number[]): string {
  const out: string[] = [];
  let start: number | undefined;
  let prev: number | undefined;
  for (const n of [...new Set(lines)].sort((a, b) => a - b)) {
    if (start !== undefined && prev !== undefined && n === prev + 1) {
      prev = n;
      continue;
    }
    if (start !== undefined && prev !== undefined) out.push(start === prev ? `${start}` : `${start}-${prev}`);
    start = n;
    prev = n;
  }
  if (start !== undefined && prev !== undefined) out.push(start === prev ? `${start}` : `${start}-${prev}`);
  return out.join(", ");
}

const FENCE_LANG: Readonly<Record<SourceLanguage, string>> = {
  ts: "ts",
  tsx: "tsx",
  js: "js",
  jsx: "jsx",
  py: "python",
  go: "go",
  rs: "rust",
  java: "java",
  unknown: "",
};

const GENERIC_SYMBOL_NAMES = new Set([
  "constructor",
  "default",
  "render",
  "main",
  "init",
  "__init__",
  "new",
  "toString",
  "get",
  "set",
  "run",
  "call",
  "apply",
  "fmt",
  "from",
  "into",
  "clone",
]);

const IMPORT_LINE = /^\s*(?:import\b|from\s+\S+\s+import\b|use\s|export\s*(?:\*|\{[^}]*\})\s*from\b|package\b|#include\b|.*\brequire\s*\()/;
const TEST_DECL_LINE =
  /^\s*(?:(?:describe|it|test|suite|context)(?:\.\w+)*\s*\(|(?:async\s+)?def\s+test|class\s+Test|func\s+(?:Test|Benchmark|Fuzz)\w*|@Test\b|@ParameterizedTest\b|#\[(?:tokio::)?test\]|fn\s+test_)/;

function dirname(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

function sortedUnique(values: Iterable<number>): number[] {
  return [...new Set(values)].sort((a, b) => a - b);
}

function fenceFor(body: readonly string[]): string {
  let longest = 0;
  for (const line of body) for (const m of line.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return "`".repeat(Math.max(3, longest + 1));
}

function renderVariant(v: Variant): string {
  const body = v.rows.map((r) => (r.n === null ? r.text : `${r.n} ${r.text}`));
  if (!v.fenced) return `${v.heading ? `${v.heading}\n` : ""}${body.join("\n")}\n`;
  const fence = fenceFor(body);
  return `${v.heading}\n${fence}${v.lang}\n${body.length > 0 ? `${body.join("\n")}\n` : ""}${fence}\n`;
}

function numberedRows(lines: readonly string[], start: number, end: number): Row[] {
  const rows: Row[] = [];
  for (let n = start; n <= end; n += 1) rows.push({ n, text: lines[n - 1] ?? "" });
  return rows;
}

/** Rows for `keep` ranges (1-based, inclusive) of `lines`, with explicit omission markers in the gaps. */
function excerptRows(lines: readonly string[], start: number, end: number, keep: ReadonlyArray<readonly [number, number]>): Row[] {
  const ranges = keep
    .map(([a, b]) => [Math.max(start, a), Math.min(end, b)] as [number, number])
    .filter(([a, b]) => a <= b)
    .sort((x, y) => x[0] - y[0]);
  const merged: Array<[number, number]> = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1] + 2) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  const rows: Row[] = [];
  let cursor = start;
  for (const [a, b] of merged) {
    if (a > cursor) rows.push({ n: null, text: `… (lines ${cursor}-${a - 1} omitted)` });
    rows.push(...numberedRows(lines, a, b));
    cursor = b + 1;
  }
  if (cursor <= end) rows.push({ n: null, text: `… (lines ${cursor}-${end} omitted)` });
  return rows;
}

/** Keeps the longest prefix of `v.rows` (plus a cut marker) whose rendering fits `budget`. */
function trimVariant(v: Variant, budget: number): Variant | null {
  const total = v.rows.length;
  const make = (k: number): Variant => {
    const dropped = v.rows.slice(k);
    const firstDropped = dropped.find((r) => r.n !== null)?.n;
    const lastDropped = [...dropped].reverse().find((r) => r.n !== null)?.n;
    const marker =
      firstDropped !== undefined && lastDropped !== undefined
        ? `… (cut to fit the context budget: lines ${firstDropped}-${lastDropped} not shown)`
        : `… (cut to fit the context budget: ${dropped.length} more lines not shown)`;
    return { ...v, excerpt: true, rows: [...v.rows.slice(0, k), { n: null, text: marker }] };
  };
  let lo = 1;
  let hi = total - 1;
  let best: Variant | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = make(mid);
    if (estimateTokens(renderVariant(candidate)) <= budget) {
      best = candidate;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return best;
}

interface Chosen {
  variant: Variant;
  text: string;
  tokens: number;
  degraded: boolean;
}

function choose(candidate: Candidate, budget: number): Chosen | null {
  if (budget <= 0) return null;
  for (let k = 0; k < candidate.variants.length; k += 1) {
    const variant = candidate.variants[k] as Variant;
    const text = renderVariant(variant);
    const tokens = estimateTokens(text);
    if (tokens <= budget) return { variant, text, tokens, degraded: k > 0 };
  }
  const last = candidate.variants[candidate.variants.length - 1];
  if (!candidate.trimmable || !last || last.rows.length < 2) return null;
  const trimmed = trimVariant(last, budget);
  if (!trimmed) return null;
  const text = renderVariant(trimmed);
  return { variant: trimmed, text, tokens: estimateTokens(text), degraded: true };
}

// ---------------------------------------------------------------------------------------------------------------
// Gathering
// ---------------------------------------------------------------------------------------------------------------

interface PartFileInfo {
  path: string;
  status: string;
  /** Changed lines, in the revision `text` is from. */
  changed: number[];
  addedLines: string[];
  text: string | null;
  fromBase: boolean;
  lines: string[];
  symbols: SourceSymbol[];
}

export function changedLinesOf(hunks: readonly DiffHunk[], side: "new" | "old"): number[] {
  const out: number[] = [];
  for (const hunk of hunks) {
    let previous: number | null = null;
    let pendingRemoval = false;
    for (const line of hunk.lines) {
      if (side === "old") {
        if (line.kind === "del" && line.oldLine !== null) out.push(line.oldLine);
      } else if (line.kind === "del") {
        pendingRemoval = true;
      } else if (line.newLine !== null) {
        // All deletions in a run share the next surviving line, or the previous one at EOF.
        if (pendingRemoval || line.kind === "add") out.push(line.newLine);
        previous = line.newLine;
        pendingRemoval = false;
      }
    }
    if (pendingRemoval && previous !== null) out.push(previous);
  }
  return sortedUnique(out);
}

function splitLines(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n");
}

function innermost(symbols: readonly SourceSymbol[], line: number): SourceSymbol | undefined {
  let best: SourceSymbol | undefined;
  for (const s of symbols) {
    if (s.startLine <= line && line <= s.endLine && (!best || s.endLine - s.startLine <= best.endLine - best.startLine)) best = s;
  }
  return best;
}

function sliceTitle(path: string, start: number, end: number): string {
  return start === end ? `${path}:${start}` : `${path}:${start}-${end}`;
}

/** Assembles the Context Pack for `input.part`. Reads only through the snapshot cache. */
export async function buildContextPack(input: ContextPackInput): Promise<ContextPack> {
  const maxTokens = Math.floor(input.maxTokens ?? DEFAULT_CONTEXT_PACK_TOKENS);
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) throw new RangeError(`maxTokens must be a positive number, got ${input.maxTokens}`);
  const maxCallers = input.maxCallersPerSymbol ?? 3;
  const maxDefinitions = input.maxDefinitions ?? 8;
  const maxTests = input.maxRelatedTests ?? 3;
  const maxSearchFiles = input.maxSearchFiles ?? 16;
  const maxSearchBytes = input.maxSearchFileBytes ?? 200_000;
  const { cache, headSha, part } = input;
  const before = cache.stats();
  const warnings: string[] = [];
  let filesRead = 0;

  const partPaths = [...new Set(part.files.map((f) => f.path))];
  const touched = new Set([...(input.touchedPaths ?? []), ...partPaths]);

  let tree: SnapshotTree | null = null;
  try {
    tree = await cache.getTree(headSha);
    if (tree.truncated) warnings.push("repository tree is truncated; related files may be incomplete");
  } catch (error) {
    warnings.push(`repository tree unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  const treePaths = tree ? tree.files.map((f) => f.path) : [];
  const treeSet = new Set(treePaths);
  const treeSizes = new Map(tree ? tree.files.map((f) => [f.path, f.size] as const) : []);

  // 1. Instructions & learned rules.
  const policySha = input.policySha ?? input.baseSha ?? headSha;
  const policyTree = policySha === headSha ? tree : await cache.getTree(policySha).catch(() => null);
  if (policySha !== headSha && (!policyTree || policyTree.truncated)) warnings.push("base instruction tree unavailable or truncated");
  const instructions = await resolveInstructions(cache, policySha, partPaths, input.learnedRules ?? [], {
    ...(policyTree ? { tree: policyTree } : {}),
    ...(input.repoId !== undefined ? { repoId: input.repoId } : {}),
  });
  filesRead += instructions.files.length;

  // Part files at head (or base, for deleted files).
  const partFiles: PartFileInfo[] = [];
  const bySlicePath = new Map<string, { status: string; hunks: DiffHunk[] }>();
  for (const slice of part.files) {
    const entry = bySlicePath.get(slice.path) ?? { status: slice.file.status, hunks: [] };
    entry.hunks.push(...slice.hunks);
    bySlicePath.set(slice.path, entry);
  }
  await Promise.all(
    [...bySlicePath.entries()].map(async ([path, { status, hunks }], order) => {
      const deleted = status === "deleted";
      const sha = deleted ? input.baseSha : headSha;
      let text: string | null = null;
      if (sha !== undefined) {
        try {
          text = await cache.getText(sha, path);
          if (text !== null) filesRead += 1;
        } catch (error) {
          warnings.push(`could not read ${path}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const lines = text === null ? [] : splitLines(text);
      partFiles[order] = {
        path,
        status,
        changed: changedLinesOf(hunks, deleted ? "old" : "new"),
        addedLines: hunks.flatMap((h) => h.lines.filter((l) => l.kind === "add").map((l) => l.content)),
        text,
        fromBase: deleted,
        lines,
        symbols: text === null ? [] : await cache.getSymbols(path, text),
      };
    }),
  );

  const candidates: Candidate[] = [];

  for (const file of instructions.files) {
    candidates.push(instructionCandidate(file));
  }
  for (const rule of instructions.rules) {
    const scope = rule.pathGlob ? ` (applies to \`${rule.pathGlob}\`)` : "";
    const why = rule.rationale ? ` — ${rule.rationale.replace(/\s+/g, " ").trim()}` : "";
    candidates.push({
      section: "instructions",
      kind: "learned_rule",
      title: rule.rule,
      ...(rule.id ? { ruleId: rule.id } : {}),
      variants: [{ heading: "", lang: "", fenced: false, excerpt: false, rows: [{ n: null, text: `- Learned rule${scope}: ${rule.rule.replace(/\s+/g, " ").trim()}${why}` }] }],
      trimmable: false,
      share: SHARES.learned_rule,
    });
  }

  // 2. Enclosing definitions.
  const shownRanges = new Map<string, Array<[number, number]>>();
  const changedSymbols: Array<{ path: string; symbol: SourceSymbol }> = [];
  for (const file of partFiles) {
    if (!file.text || file.changed.length === 0) continue;
    const lang = FENCE_LANG[detectLanguage(file.path)];
    const blocks = findEnclosingSymbols(file.text, file.path, file.changed, { symbols: file.symbols });
    for (const block of blocks) {
      const ranges = shownRanges.get(file.path) ?? [];
      ranges.push([block.startLine, block.endLine]);
      shownRanges.set(file.path, ranges);
      changedSymbols.push({ path: file.path, symbol: block });
      for (const inner of file.symbols) {
        const nested = !(inner.startLine === block.startLine && inner.endLine === block.endLine) && block.startLine <= inner.startLine && inner.endLine <= block.endLine;
        if (nested && block.changedLines.some((l) => inner.startLine <= l && l <= inner.endLine)) changedSymbols.push({ path: file.path, symbol: inner });
      }
      const where = file.fromBase ? " (base revision; file deleted)" : "";
      const heading = `### ${block.kind} \`${block.name}\` — ${sliceTitle(file.path, block.startLine, block.endLine)}${where}`;
      const full: Variant = { heading, lang, fenced: true, excerpt: false, rows: numberedRows(file.lines, block.startLine, block.endLine) };
      const keep: Array<[number, number]> = [[block.startLine, block.startLine + 1]];
      for (const l of block.changedLines) keep.push([l - 6, l + 6]);
      keep.push([block.endLine, block.endLine]);
      const excerpt: Variant = { ...full, excerpt: true, rows: excerptRows(file.lines, block.startLine, block.endLine, keep) };
      const tight: Variant = {
        ...full,
        excerpt: true,
        rows: excerptRows(file.lines, block.startLine, block.endLine, [[block.startLine, block.startLine], ...block.changedLines.map((l) => [l - 2, l + 2] as [number, number])]),
      };
      candidates.push({
        section: "enclosing",
        kind: "enclosing",
        title: `${block.kind} ${block.name}`,
        path: file.path,
        startLine: block.startLine,
        endLine: block.endLine,
        variants: [full, excerpt, tight],
        trimmable: true,
        share: SHARES.enclosing,
      });
    }
  }

  // 2b. Changed documents. Prose has no symbols, so without this the model sees a doc edit through three lines of
  // diff context and cannot notice the edit contradicting another section of the same document. A doc the PR
  // edits (not one it adds: the diff already holds all of it) is shown whole, or as its outline plus the changed
  // sections when the budget is short.
  for (const file of partFiles) {
    if (!file.text || file.fromBase || file.changed.length === 0 || file.status === "added" || !DOC_FILE.test(file.path)) continue;
    const lines = file.lines;
    const end = lines.length;
    if (end === 0 || end > MAX_DOC_LINES) continue;
    const headings = documentHeadings(lines, file.path);
    const heading = `### document \`${file.path}\` (${end} lines; changed lines ${compactLines(file.changed)})`;
    const full: Variant = { heading, lang: documentLang(file.path), fenced: true, excerpt: false, rows: numberedRows(lines, 1, end) };
    const around = (pad: number): Array<[number, number]> => [...headings, ...file.changed.map((l) => [l - pad, l + pad] as [number, number])];
    candidates.push({
      section: "enclosing",
      kind: "enclosing",
      title: `document ${file.path}`,
      path: file.path,
      startLine: 1,
      endLine: end,
      // Never cut from the top: a prefix of a long document can lose the very sections that changed. When not even the
      // changed lines alone fit, the document is left out.
      variants: [
        full,
        { ...full, excerpt: true, rows: excerptRows(lines, 1, end, around(12)) },
        { ...full, excerpt: true, rows: excerptRows(lines, 1, end, around(3)) },
        { ...full, excerpt: true, rows: excerptRows(lines, 1, end, file.changed.map((l) => [l - 2, l + 2] as [number, number])) },
      ],
      trimmable: false,
      share: SHARES.enclosing,
    });
  }

  // 3. References: definitions of referenced identifiers and call sites of changed symbols.
  const identifiers: string[] = [];
  for (const file of partFiles) {
    for (const id of extractCalledIdentifiers(file.addedLines, { language: detectLanguage(file.path) })) {
      if (!identifiers.includes(id)) identifiers.push(id);
    }
  }
  const searchPaths: string[] = [];
  const pushSearch = (path: string): void => {
    if (searchPaths.length >= maxSearchFiles || searchPaths.includes(path) || bySlicePath.has(path)) return;
    if (isTestPath(path) || detectLanguage(path) === "unknown") return;
    const size = treeSizes.get(path);
    if (size !== undefined && size !== null && size > maxSearchBytes) return;
    searchPaths.push(path);
  };
  if (tree) {
    for (const file of partFiles) if (file.text && !file.fromBase) for (const p of resolveImports(file.text, file.path, treeSet)) pushSearch(p);
    for (const file of partFiles) {
      const dir = dirname(file.path);
      const lang = detectLanguage(file.path);
      const family = lang === "ts" || lang === "tsx" || lang === "js" || lang === "jsx" ? "js" : lang;
      for (const p of treePaths) {
        if (dirname(p) !== dir) continue;
        const pl = detectLanguage(p);
        const pf = pl === "ts" || pl === "tsx" || pl === "js" || pl === "jsx" ? "js" : pl;
        if (pf === family) pushSearch(p);
      }
    }
  }
  const searchFiles = (
    await Promise.all(
      searchPaths.map(async (path) => {
        try {
          const text = await cache.getText(headSha, path);
          return text === null ? null : { path, text, symbols: await cache.getSymbols(path, text) };
        } catch (error) {
          warnings.push(`could not read ${path}: ${error instanceof Error ? error.message : String(error)}`);
          return null;
        }
      }),
    )
  ).filter((f): f is { path: string; text: string; symbols: SourceSymbol[] } => f !== null);
  filesRead += searchFiles.length;

  interface Searchable {
    path: string;
    text: string;
    lines: string[];
    symbols: SourceSymbol[];
  }
  const searchable: Searchable[] = [
    ...partFiles.filter((f) => f.text !== null && !f.fromBase).map((f) => ({ path: f.path, text: f.text as string, lines: f.lines, symbols: f.symbols })),
    ...searchFiles.map((f) => ({ path: f.path, text: f.text, lines: splitLines(f.text), symbols: f.symbols })),
  ];
  const isShown = (path: string, start: number, end: number): boolean =>
    (shownRanges.get(path) ?? []).some(([a, b]) => a <= start && end <= b);
  const overlapsShown = (path: string, start: number, end: number): boolean =>
    (shownRanges.get(path) ?? []).some(([a, b]) => start <= b && a <= end);

  const changedNames = new Set(changedSymbols.map((c) => c.symbol.name));
  let definitions = 0;
  for (const id of identifiers) {
    if (definitions >= maxDefinitions) break;
    if (changedNames.has(id)) continue;
    let found: { file: Searchable; symbol: SourceSymbol } | undefined;
    for (const file of searchable) {
      const symbol = file.symbols.find((s) => s.name === id && !overlapsShown(file.path, s.startLine, s.endLine));
      if (symbol) {
        found = { file, symbol };
        break;
      }
      if (file.symbols.some((s) => s.name === id)) break;
    }
    if (!found) continue;
    definitions += 1;
    const { file, symbol } = found;
    const lang = FENCE_LANG[detectLanguage(file.path)];
    const heading = `### definition of \`${id}\` (${symbol.kind}) — ${sliceTitle(file.path, symbol.startLine, symbol.endLine)}`;
    const full: Variant = { heading, lang, fenced: true, excerpt: false, rows: numberedRows(file.lines, symbol.startLine, symbol.endLine) };
    const head: Variant = {
      ...full,
      excerpt: true,
      rows: excerptRows(file.lines, symbol.startLine, symbol.endLine, [[symbol.startLine, symbol.startLine + 11]]),
    };
    const sig: Variant = { ...full, excerpt: symbol.endLine > symbol.startLine, rows: [{ n: symbol.startLine, text: symbol.signature }] };
    candidates.push({
      section: "references",
      kind: "definition",
      title: `definition of ${id}`,
      path: file.path,
      startLine: symbol.startLine,
      endLine: symbol.endLine,
      variants: [full, head, sig],
      trimmable: false,
      share: SHARES.definition,
    });
  }

  const callerTargets = [...new Map(changedSymbols.map((c) => [c.symbol.name, c] as const)).values()].filter(
    (c) => c.symbol.name.length >= 3 && !GENERIC_SYMBOL_NAMES.has(c.symbol.name) && /^[A-Za-z_$][\w$]*$/.test(c.symbol.name),
  );
  if (callerTargets.length > 0 && maxCallers > 0) {
    const names = callerTargets.map((c) => c.symbol.name);
    const perName = new Map<string, number>();
    for (const file of searchable) {
      const hits = findIdentifierLines(file.text, file.path, names);
      for (const target of callerTargets) {
        const name = target.symbol.name;
        for (const line of hits.get(name) ?? []) {
          if ((perName.get(name) ?? 0) >= maxCallers) break;
          if (file.path === target.path && target.symbol.startLine <= line && line <= target.symbol.endLine) continue;
          if (isShown(file.path, line, line)) continue;
          if (IMPORT_LINE.test(file.lines[line - 1] ?? "")) continue;
          const own = file.symbols.find((s) => s.name === name && s.startLine <= line && line <= s.endLine && s.startLine === line);
          if (own) continue;
          perName.set(name, (perName.get(name) ?? 0) + 1);
          const inside = innermost(file.symbols, line);
          const where = inside ? ` in ${inside.kind} \`${inside.name}\`` : "";
          const start = Math.max(1, line - 2);
          const end = Math.min(file.lines.length, line + 2);
          candidates.push({
            section: "references",
            kind: "call_site",
            title: `use of ${name}`,
            path: file.path,
            startLine: start,
            endLine: end,
            variants: [
              { heading: `### use of \`${name}\` — ${file.path}:${line}${where}`, lang: FENCE_LANG[detectLanguage(file.path)], fenced: true, excerpt: false, rows: numberedRows(file.lines, start, end) },
              { heading: `### use of \`${name}\` — ${file.path}:${line}${where}`, lang: FENCE_LANG[detectLanguage(file.path)], fenced: true, excerpt: true, rows: numberedRows(file.lines, line, line) },
            ],
            trimmable: false,
            share: SHARES.call_site,
          });
        }
      }
    }
  }

  // 4. Related tests the PR does not touch.
  const testPaths: string[] = [];
  if (tree && maxTests > 0) {
    for (const file of partFiles) {
      if (file.fromBase) continue;
      for (const p of findRelatedTestPaths(file.path, treePaths, { exclude: touched, max: maxTests })) {
        if (testPaths.length < maxTests && !testPaths.includes(p)) testPaths.push(p);
      }
    }
  }
  const testFiles = await Promise.all(
    testPaths.map(async (path) => {
      try {
        return { path, text: await cache.getText(headSha, path) };
      } catch (error) {
        warnings.push(`could not read ${path}: ${error instanceof Error ? error.message : String(error)}`);
        return { path, text: null };
      }
    }),
  );
  for (const { path, text } of testFiles) {
    if (text === null) continue;
    filesRead += 1;
    const lines = splitLines(text);
    while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    const lang = FENCE_LANG[detectLanguage(path)];
    const heading = `### ${path} (${lines.length} lines)`;
    const full: Variant = { heading, lang, fenced: true, excerpt: false, rows: numberedRows(lines, 1, lines.length) };
    const keep: Array<[number, number]> = [];
    lines.forEach((line, k) => {
      if (TEST_DECL_LINE.test(line) || IMPORT_LINE.test(line)) keep.push([k + 1, k + 1]);
    });
    const variants = [full];
    if (keep.length > 0) variants.push({ ...full, heading: `${heading} — outline`, excerpt: true, rows: excerptRows(lines, 1, lines.length, keep) });
    candidates.push({ section: "tests", kind: "test", title: path, path, startLine: 1, endLine: lines.length, variants, trimmable: true, share: SHARES.test });
  }

  // Budgeting.
  const targetTokens = input.adaptiveBudget ? contextTarget(part, maxTokens) : maxTokens;
  const preamble = `# Context pack — review part ${part.index + 1} at ${headSha.slice(0, 12)}\nSupporting context gathered before review. Line numbers are head-revision line numbers unless noted.\n`;
  const sections: ContextSection[] = CONTEXT_SECTION_KINDS.map((kind) => ({
    kind,
    title: SECTION_TITLES[kind],
    header: `\n## ${SECTION_TITLES[kind]}\n${SECTION_NOTES[kind]}\n\n`,
    blocks: [],
    omittedBlocks: 0,
  }));
  const sectionOf = new Map(sections.map((s) => [s.kind, s] as const));
  const headerCost = new Map(sections.map((s) => [s.kind, estimateTokens(s.header)] as const));
  const slots: Array<{ candidate: Candidate; chosen: Chosen | null }> = candidates.map((candidate) => ({ candidate, chosen: null }));
  const live = new Map<ContextSectionKind, number>(sections.map((s) => [s.kind, 0] as const));
  let used = estimateTokens(preamble);
  const fitsAtAll = used <= maxTokens;
  let instructionsUsed = 0;

  const place = (slot: (typeof slots)[number], capped: boolean): void => {
    const { candidate } = slot;
    const section = candidate.section;
    const current = slot.chosen?.tokens ?? 0;
    const header = (live.get(section) ?? 0) === 0 ? (headerCost.get(section) ?? 0) : 0;
    const ceiling = section === "references" || section === "tests" ? targetTokens : maxTokens;
    let room = ceiling - used + current - header;
    if (capped) {
      room = Math.min(room, Math.floor(maxTokens * candidate.share));
      if (section === "instructions") room = Math.min(room, Math.floor(maxTokens * INSTRUCTIONS_SECTION_SHARE) - instructionsUsed - header);
    }
    const next = choose(candidate, room);
    if (!next || (slot.chosen && next.tokens <= slot.chosen.tokens)) return;
    used += next.tokens - current + header;
    if (section === "instructions") instructionsUsed += next.tokens - current + header;
    if (!slot.chosen) live.set(section, (live.get(section) ?? 0) + 1);
    slot.chosen = next;
  };

  if (fitsAtAll) {
    // Pass 1: priority order under per-block shares, so one huge block cannot starve every later section.
    for (const slot of slots) place(slot, true);
    // Pass 2: spend what is left, still in priority order, on blocks that were cut or dropped.
    for (const slot of slots) if (!slot.chosen || slot.chosen.degraded) place(slot, false);
  }

  const truncated = new Set<ContextSectionKind>();
  for (const { candidate, chosen } of slots) {
    const section = sectionOf.get(candidate.section) as ContextSection;
    if (!chosen) {
      section.omittedBlocks += 1;
      truncated.add(section.kind);
      continue;
    }
    if (chosen.degraded) truncated.add(section.kind);
    const block: ContextBlock = { ...(candidate.ruleId ? { ruleId: candidate.ruleId } : {}), kind: candidate.kind, title: candidate.title, excerpt: chosen.variant.excerpt, text: chosen.text, tokens: chosen.tokens };
    if (candidate.path !== undefined) block.path = candidate.path;
    if (candidate.startLine !== undefined) block.startLine = candidate.startLine;
    if (candidate.endLine !== undefined) block.endLine = candidate.endLine;
    section.blocks.push(block);
  }

  const pack: ContextPack = {
    partIndex: part.index,
    headSha,
    preamble: fitsAtAll ? preamble : "",
    sections,
    diagnostics: {
      maxTokens,
      ...(input.adaptiveBudget ? { targetTokens } : {}),
      budgetUsed: 0,
      truncatedSections: CONTEXT_SECTION_KINDS.filter((k) => truncated.has(k)),
      omittedBlocks: 0,
      cacheHits: 0,
      r2Hits: 0,
      memoryHits: 0,
      githubFetches: 0,
      filesRead,
      warnings,
    },
  };

  // The estimator is subadditive across newline-terminated pieces, so this never fires; it guards the invariant.
  let rendered = renderContextPack(pack);
  while (estimateTokens(rendered) > maxTokens) {
    const last = [...sections].reverse().find((s) => s.blocks.length > 0);
    if (!last) break;
    last.blocks.pop();
    last.omittedBlocks += 1;
    if (!pack.diagnostics.truncatedSections.includes(last.kind)) pack.diagnostics.truncatedSections.push(last.kind);
    rendered = renderContextPack(pack);
  }

  const after = cache.stats();
  const delta = (k: keyof SnapshotCacheStats): number => after[k] - before[k];
  pack.diagnostics.budgetUsed = estimateTokens(rendered);
  pack.diagnostics.omittedBlocks = sections.reduce((n, s) => n + s.omittedBlocks, 0);
  pack.diagnostics.r2Hits = delta("r2Hits");
  pack.diagnostics.memoryHits = delta("memoryHits");
  pack.diagnostics.cacheHits = delta("r2Hits") + delta("memoryHits");
  pack.diagnostics.githubFetches = delta("githubFetches");
  return pack;
}

function instructionCandidate(file: InstructionFile): Candidate {
  const lines = splitLines(file.text);
  while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const lang = file.name.endsWith(".md") ? "markdown" : "yaml";
  const scope = file.dir === "" ? "repository root" : `applies to \`${file.dir}/\``;
  return {
    section: "instructions",
    kind: "instruction_file",
    title: file.path,
    path: file.path,
    startLine: 1,
    endLine: lines.length,
    variants: [{ heading: `### ${file.path} (${scope})`, lang, fenced: true, excerpt: false, rows: lines.map((text) => ({ n: null, text })) }],
    trimmable: true,
    share: SHARES.instruction_file,
  };
}

/** The pack as prompt text. `estimateTokens` of the result is exactly `pack.diagnostics.budgetUsed`. */
export function renderContextPack(pack: ContextPack): string {
  let out = pack.preamble;
  for (const section of pack.sections) {
    if (section.blocks.length === 0) continue;
    out += section.header;
    for (const block of section.blocks) out += block.text;
  }
  return out;
}
