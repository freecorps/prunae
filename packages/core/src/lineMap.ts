import { diffFilePath } from "./filter.ts";
import type { DiffFile } from "./types.ts";

/** GitHub's review-comment sides: `RIGHT` is the PR head (added and context lines), `LEFT` the base (deleted and context). */
export type DiffSide = "RIGHT" | "LEFT";

/** A contiguous run of commentable line numbers on one side, inside one hunk. */
export interface LineInterval {
  hunkIndex: number;
  start: number;
  end: number;
}

export interface FileLineIndex {
  /** The path GitHub expects in a review comment for this file. */
  path: string;
  oldPath: string;
  status: DiffFile["status"];
  /** Sorted by `start`; intervals never overlap. */
  right: LineInterval[];
  left: LineInterval[];
}

export interface DiffLineIndex {
  files: Map<string, FileLineIndex>;
  /** Old paths of renamed files, pointing at the canonical path, so a finding that cites the old name still maps. */
  aliases: Map<string, string>;
}

export interface CommentTarget {
  path: string;
  /** For a range, the first line; for a single line, the line itself. */
  line: number;
  /** Last line of a multi-line range (inclusive). Omit for a single-line comment. */
  endLine?: number;
  /** Defaults to `RIGHT`, or `LEFT` for a file the PR deletes. */
  side?: DiffSide;
}

export interface LineMapOptions {
  /** How many lines away from a hunk a single line (or a range that misses every hunk) may be snapped. Default 3; 0 disables snapping. */
  tolerance?: number;
}

/**
 * A location GitHub accepts. Post it as `{ path, side, line, start_line?, start_side? }`: `line` is the last line of the
 * range and `startLine` (present only for a multi-line range) the first.
 */
export interface MappedLocation {
  path: string;
  side: DiffSide;
  line: number;
  startLine?: number;
  hunkIndex: number;
}

export type UnmappedReason =
  /** The path is not part of this diff (or was filtered away before indexing). */
  | "unknown_path"
  /** The file has no commentable lines on the requested side (binary, pure rename, `RIGHT` of a deletion, ...). */
  | "no_lines_on_side"
  /** `line`/`endLine` are not positive integers. */
  | "invalid_line"
  /** Further than `tolerance` lines from every hunk. */
  | "outside_diff";

export type LineMapResult =
  | ({ status: "exact" } & MappedLocation)
  | ({ status: "snapped"; requested: { line: number; endLine?: number }; distance: number } & MappedLocation)
  | { status: "unmapped"; path: string; side: DiffSide; reason: UnmappedReason };

export const DEFAULT_SNAP_TOLERANCE = 3;

function intervalsFor(file: DiffFile, side: DiffSide): LineInterval[] {
  const intervals: LineInterval[] = [];
  file.hunks.forEach((hunk, hunkIndex) => {
    const nums: number[] = [];
    for (const line of hunk.lines) {
      const n = side === "RIGHT" ? line.newLine : line.oldLine;
      if (n !== null && n > 0) nums.push(n);
    }
    nums.sort((a, b) => a - b);
    let current: LineInterval | null = null;
    for (const n of nums) {
      if (current && n <= current.end + 1) {
        if (n > current.end) current.end = n;
        continue;
      }
      current = { hunkIndex, start: n, end: n };
      intervals.push(current);
    }
  });
  return intervals.sort((a, b) => a.start - b.start || a.hunkIndex - b.hunkIndex);
}

/** Indexes which lines of one file GitHub will accept review comments on, per side. */
export function buildFileLineIndex(file: DiffFile): FileLineIndex {
  return {
    path: diffFilePath(file),
    oldPath: file.oldPath,
    status: file.status,
    right: file.isBinary ? [] : intervalsFor(file, "RIGHT"),
    left: file.isBinary ? [] : intervalsFor(file, "LEFT"),
  };
}

/** Indexes every file of a diff. Use the unfiltered file list so findings on any reviewed file can be mapped. */
export function buildDiffLineIndex(files: readonly DiffFile[]): DiffLineIndex {
  const index: DiffLineIndex = { files: new Map(), aliases: new Map() };
  for (const file of files) {
    const fileIndex = buildFileLineIndex(file);
    index.files.set(fileIndex.path, fileIndex);
  }
  for (const fileIndex of index.files.values()) {
    if (fileIndex.status === "renamed" && fileIndex.oldPath !== fileIndex.path && !index.files.has(fileIndex.oldPath)) {
      index.aliases.set(fileIndex.oldPath, fileIndex.path);
    }
  }
  return index;
}

function normalizePath(path: string): string {
  return path.trim().replace(/^\.?\/+/, "").replace(/^[ab]\//, "");
}

/** Finds a file's index by its PR path, its old path when renamed, or a `a/`/`b/`/`./`-prefixed spelling of either. */
export function lookupFile(index: DiffLineIndex, path: string): FileLineIndex | undefined {
  for (const candidate of [path, normalizePath(path)]) {
    const direct = index.files.get(candidate);
    if (direct) return direct;
    const alias = index.aliases.get(candidate);
    if (alias !== undefined) return index.files.get(alias);
  }
  return undefined;
}

function intervalContaining(intervals: readonly LineInterval[], line: number): LineInterval | undefined {
  let lo = 0;
  let hi = intervals.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const iv = intervals[mid] as LineInterval;
    if (line < iv.start) hi = mid - 1;
    else if (line > iv.end) lo = mid + 1;
    else return iv;
  }
  return undefined;
}

/** True when GitHub accepts a single-line review comment at `(path, line)` on `side`. */
export function isCommentable(index: DiffLineIndex, path: string, line: number, side: DiffSide = "RIGHT"): boolean {
  const file = lookupFile(index, path);
  if (!file || !Number.isInteger(line) || line <= 0) return false;
  return intervalContaining(side === "RIGHT" ? file.right : file.left, line) !== undefined;
}

function located(path: string, side: DiffSide, start: number, end: number, hunkIndex: number): MappedLocation {
  return start === end ? { path, side, line: end, hunkIndex } : { path, side, line: end, startLine: start, hunkIndex };
}

/**
 * Maps a finding's `(path, line, endLine?)` onto a location GitHub will accept in a PR review.
 *
 * - Every line of the range inside one hunk: `exact`.
 * - A range that crosses hunk boundaries or runs past a hunk edge: clamped to the hunk it overlaps most (ties go to
 *   the earlier hunk) and reported `snapped`, since GitHub rejects ranges that leave a hunk.
 * - A line or range that misses every hunk: snapped to the nearest hunk edge if it is at most `tolerance` lines
 *   away (ties go to the earlier line), otherwise `unmapped` with `outside_diff`.
 */
export function mapCommentLocation(
  index: DiffLineIndex,
  target: CommentTarget,
  options: LineMapOptions = {},
): LineMapResult {
  const file = lookupFile(index, target.path);
  const side: DiffSide = target.side ?? (file?.status === "deleted" ? "LEFT" : "RIGHT");
  if (!file) return { status: "unmapped", path: target.path, side, reason: "unknown_path" };

  const { path } = file;
  const endLine = target.endLine ?? target.line;
  if (!Number.isInteger(target.line) || !Number.isInteger(endLine) || target.line <= 0 || endLine <= 0) {
    return { status: "unmapped", path, side, reason: "invalid_line" };
  }

  const intervals = side === "RIGHT" ? file.right : file.left;
  if (intervals.length === 0) return { status: "unmapped", path, side, reason: "no_lines_on_side" };

  const start = Math.min(target.line, endLine);
  const end = Math.max(target.line, endLine);
  const requested = target.endLine === undefined ? { line: target.line } : { line: target.line, endLine: target.endLine };

  // Overlap: clamp the range to the interval it shares the most lines with.
  let best: { iv: LineInterval; from: number; to: number } | undefined;
  for (const iv of intervals) {
    const from = Math.max(start, iv.start);
    const to = Math.min(end, iv.end);
    if (from > to) continue;
    if (!best || to - from > best.to - best.from) best = { iv, from, to };
  }
  if (best) {
    const location = located(path, side, best.from, best.to, best.iv.hunkIndex);
    if (best.from === start && best.to === end) return { status: "exact", ...location };
    const distance = Math.max(best.from - start, end - best.to);
    return { status: "snapped", requested, distance, ...location };
  }

  // No overlap: snap to the closest hunk edge within tolerance.
  const tolerance = Math.max(0, Math.floor(options.tolerance ?? DEFAULT_SNAP_TOLERANCE));
  let nearest: { line: number; distance: number; hunkIndex: number } | undefined;
  for (const iv of intervals) {
    const candidate = iv.end < start ? { line: iv.end, distance: start - iv.end } : { line: iv.start, distance: iv.start - end };
    if (!nearest || candidate.distance < nearest.distance) nearest = { ...candidate, hunkIndex: iv.hunkIndex };
  }
  if (!nearest || nearest.distance > tolerance) return { status: "unmapped", path, side, reason: "outside_diff" };
  return {
    status: "snapped",
    requested,
    distance: nearest.distance,
    ...located(path, side, nearest.line, nearest.line, nearest.hunkIndex),
  };
}
