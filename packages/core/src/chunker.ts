import { diffFilePath } from "./filter.ts";
import type { DiffFile, DiffHunk, DiffLine } from "./types.ts";

export const DEFAULT_MAX_PART_TOKENS = 24_000;

const WORD_RE = /^[\p{L}\p{N}_]/u;
const RUN_RE = /[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]+/gu;

function countChars(text: string): { ascii: number; wide: number } {
  let ascii = 0;
  let wide = 0;
  for (const ch of text) {
    if ((ch.codePointAt(0) ?? 0) > 0x7f) wide += 1;
    else ascii += 1;
  }
  return { ascii, wide };
}

/**
 * Deterministic, tokenizer-free token estimate tuned to over- rather than under-count source code.
 *
 * - Identifier/number runs: one token per 4 ASCII characters, plus one per non-ASCII character (CJK, accents).
 * - Whitespace: one token per newline, plus one per full 4 spaces/tabs of each line's indentation or padding (a
 *   single separating space is free, as BPE tokenizers fold it into the next word).
 * - Punctuation runs: one token per 2 ASCII characters, plus two per non-ASCII symbol (emoji, box drawing).
 *
 * It never reads a vocabulary, so the same text always costs the same in every runtime. It is additive across
 * newline boundaries, so the estimate of joined newline-terminated pieces never exceeds the sum of their estimates.
 */
export function estimateTokens(text: string): number {
  let tokens = 0;
  for (const match of text.matchAll(RUN_RE)) {
    const run = match[0];
    if (WORD_RE.test(run)) {
      const { ascii, wide } = countChars(run);
      tokens += Math.ceil(ascii / 4) + wide;
    } else if (run.trim() === "") {
      const segments = run.split("\n");
      tokens += segments.length - 1;
      for (const segment of segments) tokens += Math.floor(segment.length / 4);
    } else {
      const { ascii, wide } = countChars(run);
      tokens += Math.ceil(ascii / 2) + wide * 2;
    }
  }
  return tokens;
}

const MARKERS: Record<DiffLine["kind"], string> = { context: " ", add: "+", del: "-" };

/**
 * Serializes a hunk for a model prompt. Each line carries its base (`LEFT`) and head (`RIGHT`) line numbers so the
 * model can cite exact, commentable coordinates:
 *
 * ```text
 * @@ -10,3 +10,4 @@ export function check() {
 * 10 10  const ok = verify();
 * 11    -if (!ok) return false;
 *    11 +if (!ok) throw new Error("unauthorized");
 * ```
 */
export function formatHunk(hunk: DiffHunk): string {
  let width = 1;
  for (const line of hunk.lines) {
    width = Math.max(width, String(line.oldLine ?? "").length, String(line.newLine ?? "").length);
  }
  const out = [hunk.header];
  for (const line of hunk.lines) {
    const oldCol = (line.oldLine === null ? "" : String(line.oldLine)).padStart(width);
    const newCol = (line.newLine === null ? "" : String(line.newLine)).padStart(width);
    out.push(`${oldCol} ${newCol} ${MARKERS[line.kind]}${line.content}`);
  }
  return `${out.join("\n")}\n`;
}

export interface FileSegment {
  index: number;
  count: number;
}

/** File header line for a prompt, e.g. `### src/a.ts (renamed from src/b.ts, +3 -1) [segment 2/3]`. */
export function formatFileHeader(file: DiffFile, segment?: FileSegment): string {
  const path = diffFilePath(file);
  const origin = file.status === "renamed" && file.oldPath !== path ? `renamed from ${file.oldPath}` : file.status;
  const suffix = segment && segment.count > 1 ? ` [segment ${segment.index + 1}/${segment.count}]` : "";
  return `### ${path} (${origin}, +${file.additions} -${file.deletions})${suffix}\n`;
}

/** Serializes a file (or a slice of its hunks) for a model prompt. */
export function formatDiffFile(file: DiffFile, hunks: readonly DiffHunk[] = file.hunks, segment?: FileSegment): string {
  return formatFileHeader(file, segment) + hunks.map(formatHunk).join("");
}

/** One file, or one hunk-aligned segment of a file too large for a single part. */
export interface ReviewPartFile {
  path: string;
  /** The original parsed file, untouched. Map comments against the full diff, never against a slice. */
  file: DiffFile;
  /**
   * The hunks this slice carries. When a single hunk had to be split at line boundaries, these are synthetic
   * sub-hunks whose headers and line numbers still match the original diff.
   */
  hunks: DiffHunk[];
  /** Indices into `file.hunks` that this slice covers (a split hunk appears in each slice that holds a piece of it). */
  hunkIndices: number[];
  /** Present when the file was split: which segment this is. */
  segment?: FileSegment;
  estimatedTokens: number;
}

export interface ReviewPart {
  index: number;
  files: ReviewPartFile[];
  /** Directories touched by this part, sorted. `""` is the repository root. */
  directories: string[];
  estimatedTokens: number;
  /** True only when one indivisible diff line is larger than the budget on its own. */
  overBudget: boolean;
}

export interface ChunkOptions {
  /** Upper bound on each part's estimated tokens. Default 24 000. */
  maxPartTokens?: number;
}

/** Renders a part as the diff text a model sees. Its estimate never exceeds `part.estimatedTokens`. */
export function renderReviewPart(part: ReviewPart): string {
  return part.files.map((slice) => formatDiffFile(slice.file, slice.hunks, slice.segment)).join("");
}

interface Unit {
  path: string;
  file: DiffFile;
  pieces: Array<{ hunk: DiffHunk; hunkIndex: number }>;
  segment?: FileSegment;
  tokens: number;
}

interface Group {
  units: Unit[];
  tokens: number;
}

function sectionOf(header: string): string {
  const m = /^@@ [^@]*@@(.*)$/.exec(header);
  return m?.[1] ?? "";
}

/**
 * Splits one hunk at line boundaries into sub-hunks whose formatted size fits `budget`. Sub-hunk headers and line
 * numbers stay faithful to the original diff. A single line larger than the budget still goes alone.
 */
export function splitHunk(hunk: DiffHunk, budget: number): DiffHunk[] {
  if (hunk.lines.length <= 1 || estimateTokens(formatHunk(hunk)) <= budget) return [hunk];

  const section = sectionOf(hunk.header);
  // Formatting each line with the whole hunk's column width over-counts a sub-hunk's padding, and the estimator is
  // subadditive across newlines, so header + sum(line costs) bounds every sub-hunk's real estimate from above.
  let width = 1;
  for (const line of hunk.lines) {
    width = Math.max(width, String(line.oldLine ?? "").length, String(line.newLine ?? "").length);
  }
  const lineCost = (line: DiffLine): number => {
    const oldCol = (line.oldLine === null ? "" : String(line.oldLine)).padStart(width);
    const newCol = (line.newLine === null ? "" : String(line.newLine)).padStart(width);
    return estimateTokens(`${oldCol} ${newCol} ${MARKERS[line.kind]}${line.content}\n`);
  };
  const widest = 10 ** Math.max(width, 9) - 1;
  const headerCost = estimateTokens(`@@ -${widest},${widest} +${widest},${widest} @@${section}\n`);

  const make = (chunk: DiffLine[], oldStart: number, newStart: number): DiffHunk => {
    let oldCount = 0;
    let newCount = 0;
    for (const l of chunk) {
      if (l.kind !== "add") oldCount += 1;
      if (l.kind !== "del") newCount += 1;
    }
    const os = oldCount === 0 ? Math.max(0, oldStart - 1) : oldStart;
    const ns = newCount === 0 ? Math.max(0, newStart - 1) : newStart;
    return {
      header: `@@ -${os},${oldCount} +${ns},${newCount} @@${section}`,
      oldStart: os,
      oldCount,
      newStart: ns,
      newCount,
      lines: chunk,
    };
  };

  const pieces: DiffHunk[] = [];
  let oldCursor = hunk.oldStart;
  let newCursor = hunk.newStart;
  let pieceOld = oldCursor;
  let pieceNew = newCursor;
  let lines: DiffLine[] = [];
  let used = headerCost;
  for (const line of hunk.lines) {
    const cost = lineCost(line);
    if (lines.length > 0 && used + cost > budget) {
      pieces.push(make(lines, pieceOld, pieceNew));
      lines = [];
      used = headerCost;
      pieceOld = oldCursor;
      pieceNew = newCursor;
    }
    lines.push(line);
    used += cost;
    if (line.kind !== "add") oldCursor += 1;
    if (line.kind !== "del") newCursor += 1;
  }
  if (lines.length > 0) pieces.push(make(lines, pieceOld, pieceNew));
  return pieces;
}

function unitTokens(unit: Omit<Unit, "tokens">): number {
  return estimateTokens(formatDiffFile(unit.file, unit.pieces.map((p) => p.hunk), unit.segment));
}

/** Breaks a file into hunk-aligned units that each fit `budget`, never dropping or reordering a hunk. */
function unitsForFile(file: DiffFile, budget: number): Unit[] {
  const path = diffFilePath(file);
  const whole: Omit<Unit, "tokens"> = { path, file, pieces: file.hunks.map((hunk, hunkIndex) => ({ hunk, hunkIndex })) };
  const wholeTokens = unitTokens(whole);
  if (wholeTokens <= budget) return [{ ...whole, tokens: wholeTokens }];

  // Reserve room for the widest possible segment header so every segment's real size stays within budget.
  const headerReserve = estimateTokens(formatFileHeader(file, { index: 99_998, count: 99_999 }));
  const hunkBudget = Math.max(1, budget - headerReserve);

  const pieces: Array<{ hunk: DiffHunk; hunkIndex: number; tokens: number }> = [];
  file.hunks.forEach((original, hunkIndex) => {
    for (const hunk of splitHunk(original, hunkBudget)) {
      pieces.push({ hunk, hunkIndex, tokens: estimateTokens(formatHunk(hunk)) });
    }
  });

  const segments: Array<Array<{ hunk: DiffHunk; hunkIndex: number }>> = [];
  let current: Array<{ hunk: DiffHunk; hunkIndex: number }> = [];
  let used = 0;
  for (const piece of pieces) {
    if (current.length > 0 && used + piece.tokens > hunkBudget) {
      segments.push(current);
      current = [];
      used = 0;
    }
    current.push({ hunk: piece.hunk, hunkIndex: piece.hunkIndex });
    used += piece.tokens;
  }
  if (current.length > 0) segments.push(current);

  return segments.map((segmentPieces, index) => {
    const unit: Omit<Unit, "tokens"> = { path, file, pieces: segmentPieces, segment: { index, count: segments.length } };
    return { ...unit, tokens: unitTokens(unit) };
  });
}

function dirname(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

interface DirNode {
  files: Array<{ name: string; units: Unit[] }>;
  dirs: Map<string, DirNode>;
}

function newDir(): DirNode {
  return { files: [], dirs: new Map() };
}

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function subtreeTokens(node: DirNode): number {
  let total = 0;
  for (const f of node.files) for (const u of f.units) total += u.tokens;
  for (const child of node.dirs.values()) total += subtreeTokens(child);
  return total;
}

function subtreeUnits(node: DirNode): Unit[] {
  const units: Unit[] = [];
  for (const f of [...node.files].sort((a, b) => byCodeUnit(a.name, b.name))) units.push(...f.units);
  for (const name of [...node.dirs.keys()].sort(byCodeUnit)) units.push(...subtreeUnits(node.dirs.get(name) as DirNode));
  return units;
}

function mergeAdjacent(groups: readonly Group[], budget: number): Group[] {
  const merged: Group[] = [];
  for (const group of groups) {
    const last = merged[merged.length - 1];
    if (last && last.tokens + group.tokens <= budget) {
      last.units.push(...group.units);
      last.tokens += group.tokens;
    } else {
      merged.push({ units: [...group.units], tokens: group.tokens });
    }
  }
  return merged;
}

/**
 * Keeps a whole directory subtree in one group when it fits; otherwise packs its direct files together, then each
 * subdirectory, and greedily merges neighbours so siblings share a part whenever the budget allows.
 */
function packDir(node: DirNode, budget: number): Group[] {
  const total = subtreeTokens(node);
  if (total <= budget) {
    const units = subtreeUnits(node);
    return units.length === 0 ? [] : [{ units, tokens: total }];
  }
  const groups: Group[] = [];
  for (const f of [...node.files].sort((a, b) => byCodeUnit(a.name, b.name))) {
    for (const unit of f.units) groups.push({ units: [unit], tokens: unit.tokens });
  }
  for (const name of [...node.dirs.keys()].sort(byCodeUnit)) {
    groups.push(...packDir(node.dirs.get(name) as DirNode, budget));
  }
  return mergeAdjacent(groups, budget);
}

/**
 * Groups filtered diff files into review parts bounded by `maxPartTokens` estimated tokens.
 *
 * Files in the same directory subtree stay together whenever the subtree fits; neighbouring directories share a part
 * when there is room. A file too large for one part is split across hunk boundaries (and a single giant hunk across
 * line boundaries) into consecutive segments. Every hunk line of every input file appears in exactly one part.
 * Output is deterministic for a given input, independent of input order.
 */
export function chunkDiffFiles(files: readonly DiffFile[], options: ChunkOptions = {}): ReviewPart[] {
  const budget = Math.floor(options.maxPartTokens ?? DEFAULT_MAX_PART_TOKENS);
  if (!Number.isFinite(budget) || budget <= 0) throw new RangeError(`maxPartTokens must be a positive number, got ${options.maxPartTokens}`);

  const root = newDir();
  for (const file of files) {
    const path = diffFilePath(file);
    const segments = path.split("/");
    const name = segments.pop() ?? path;
    let node = root;
    for (const segment of segments) {
      let child = node.dirs.get(segment);
      if (!child) {
        child = newDir();
        node.dirs.set(segment, child);
      }
      node = child;
    }
    node.files.push({ name, units: unitsForFile(file, budget) });
  }

  return packDir(root, budget).map((group, index) => {
    const directories = [...new Set(group.units.map((u) => dirname(u.path)))].sort(byCodeUnit);
    const partFiles = group.units.map((unit): ReviewPartFile => {
      const slice: ReviewPartFile = {
        path: unit.path,
        file: unit.file,
        hunks: unit.pieces.map((p) => p.hunk),
        hunkIndices: [...new Set(unit.pieces.map((p) => p.hunkIndex))],
        estimatedTokens: unit.tokens,
      };
      if (unit.segment) slice.segment = unit.segment;
      return slice;
    });
    return { index, files: partFiles, directories, estimatedTokens: group.tokens, overBudget: group.tokens > budget };
  });
}
