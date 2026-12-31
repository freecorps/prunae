/**
 * Verbatim quotes: where a finding's quoted code really is in the head file, and whether that place is part of the
 * change.
 *
 * Small models quote the right code and then count lines wrong. The quote is the stronger signal, so a finding is
 * re-anchored to where its quote occurs (the occurrence nearest the model's line). A quote that occurs nowhere in the
 * file is evidence the model did not read the code it describes.
 *
 * Matching is tolerant of what models do to copied code and nothing else: indentation and runs of whitespace,
 * trailing spaces, CRLF, diff markers and line-number gutters copied from the prompt, a line cut short with `…` or
 * `...`, and a `…` line standing for skipped lines. Characters inside the code are never rewritten.
 *
 * Pure: no I/O.
 */
import type { DiffFile } from "./types.ts";

/** Lines within this distance of a changed line count as part of the change. */
export const DEFAULT_CHANGE_SLACK = 3;
/** Lines a `…` line in a quote may stand for. */
const MAX_ELLIPSIS_GAP = 40;
/** A quote needs this many non-space characters to identify code. */
const MIN_QUOTE_CHARS = 4;
/** Part of a line needs this many characters to identify it; a shorter quote counts only as a whole line. */
const MIN_FRAGMENT_CHARS = 8;

export interface QuoteLocation {
  line: number;
  endLine: number;
}

const ELLIPSIS_ONLY = /^(?:…|\.\.\.|\/\/\s*(?:…|\.\.\.)|#\s*(?:…|\.\.\.)|\/\*\s*(?:…|\.\.\.)\s*\*\/)$/;

/** Whitespace-collapsed, trimmed. */
export function normalizeCodeLine(line: string): string {
  return line.replace(/\s+/g, " ").trim();
}

/** Prompt artefacts a model may copy with the code: `+`/`-` diff markers and `12 | `, `12: `, `10 12 + ` gutters. */
function stripGutter(line: string): string {
  const numbered = /^\s*(?:\d+\s+){1,2}[+\- ]|^\s*\d+\s*[|:]\s?/.exec(line);
  if (numbered) return line.slice(numbered[0].length);
  const marker = /^[+-](?![-+=>])/.exec(line);
  return marker ? line.slice(1) : line;
}

interface QuoteLine {
  /** The line as written, normalized: `...args,` is a spread before it is a cut. */
  whole: string;
  /** Normalized text; `null` for a `…` line (a gap). */
  text: string | null;
  /** The line was cut short: match a prefix. */
  truncatedEnd: boolean;
  /** The line starts mid-code: match a suffix. */
  truncatedStart: boolean;
}

function readQuote(quote: string, stripped: boolean): QuoteLine[] {
  const lines = quote.replace(/\r\n?/g, "\n").replace(/^\s*```[\w-]*\s*\n|\n\s*```\s*$/g, "\n").split("\n");
  const out: QuoteLine[] = [];
  for (const raw of lines) {
    const line = normalizeCodeLine(stripped ? stripGutter(raw) : raw);
    if (line === "" || line === "```") continue;
    if (ELLIPSIS_ONLY.test(line)) {
      if (out.length > 0 && out[out.length - 1]?.text !== null) out.push({ whole: line, text: null, truncatedEnd: false, truncatedStart: false });
      continue;
    }
    let text = line;
    let truncatedEnd = false;
    let truncatedStart = false;
    const end = /\s*(?:…|\.\.\.)$/.exec(text);
    if (end && text.length - end[0].length >= MIN_QUOTE_CHARS) {
      text = text.slice(0, text.length - end[0].length);
      truncatedEnd = true;
    }
    const start = /^(?:…|\.\.\.)\s*/.exec(text);
    if (start && text.length - start[0].length >= MIN_QUOTE_CHARS) {
      text = text.slice(start[0].length);
      truncatedStart = true;
    }
    out.push({ whole: line, text, truncatedEnd, truncatedStart });
  }
  while (out.length > 0 && out[out.length - 1]?.text === null) out.pop();
  return out;
}

function lineMatches(fileLine: string, q: QuoteLine, single: boolean): boolean {
  const text = q.text as string;
  if (fileLine === text || fileLine === q.whole) return true;
  // A single-line quote may be a fragment of a longer line (an expression inside a statement).
  if (single) return text.length >= MIN_FRAGMENT_CHARS && fileLine.includes(text);
  if (q.truncatedEnd && q.truncatedStart) return fileLine.includes(text);
  if (q.truncatedEnd) return fileLine.startsWith(text);
  if (q.truncatedStart) return fileLine.endsWith(text);
  return false;
}

/** Every place the quote lines occur in order (gaps allowed only where the quote had a `…` line). */
function occurrences(fileLines: readonly string[], quote: readonly QuoteLine[]): QuoteLocation[] {
  const found: QuoteLocation[] = [];
  const first = quote[0];
  if (!first || first.text === null) return found;
  const single = quote.length === 1;
  const multiLooseEnds = (q: QuoteLine, index: number): QuoteLine =>
    // The first and last line of a multi-line quote are often copied partially.
    index === 0 ? { ...q, truncatedStart: true } : index === quote.length - 1 ? { ...q, truncatedEnd: true } : q;
  for (let start = 0; start < fileLines.length; start += 1) {
    if (!lineMatches(fileLines[start] as string, single ? first : multiLooseEnds(first, 0), single)) continue;
    let at = start;
    let ok = true;
    for (let qi = 1; qi < quote.length && ok; qi += 1) {
      const q = quote[qi] as QuoteLine;
      if (q.text === null) continue;
      const next = quote[qi - 1]?.text === null;
      const want = multiLooseEnds(q, qi);
      if (next) {
        let hit = -1;
        for (let k = at + 1; k < fileLines.length && k <= at + 1 + MAX_ELLIPSIS_GAP; k += 1) {
          if (lineMatches(fileLines[k] as string, want, false)) {
            hit = k;
            break;
          }
        }
        if (hit === -1) ok = false;
        else at = hit;
      } else {
        // Blank lines in the file are skipped, like in the quote.
        let k = at + 1;
        while (k < fileLines.length && fileLines[k] === "") k += 1;
        if (k < fileLines.length && lineMatches(fileLines[k] as string, want, false)) at = k;
        else ok = false;
      }
    }
    if (ok) found.push({ line: start + 1, endLine: at + 1 });
  }
  return found;
}

export type QuoteMatch =
  | { status: "found"; location: QuoteLocation; occurrences: number }
  | { status: "not_found" }
  /** Too short or empty to identify code. */
  | { status: "unusable" };

/**
 * Locates `quote` in `fileText` (head side). With several occurrences, the one nearest `nearLine` wins (ties: the
 * earlier one). Tries the quote as written first, then with diff markers and line-number gutters removed.
 */
export function locateQuote(fileText: string, quote: string, nearLine: number): QuoteMatch {
  const fileLines = fileText.replace(/\r\n?/g, "\n").split("\n").map(normalizeCodeLine);
  let usable = false;
  for (const stripped of [false, true]) {
    const lines = readQuote(quote, stripped);
    const chars = lines.reduce((n, l) => n + (l.text?.replace(/\s/g, "").length ?? 0), 0);
    // The stripped reading decides: a marker does not make `});` identify code.
    usable = lines.length > 0 && chars >= MIN_QUOTE_CHARS;
    if (!usable) continue;
    const hits = occurrences(fileLines, lines);
    if (hits.length === 0) {
      // Not a whole line, and too short to look for inside one: that proves nothing.
      if (lines.length === 1 && (lines[0]?.text?.length ?? 0) < MIN_FRAGMENT_CHARS) usable = false;
      continue;
    }
    const distance = (h: QuoteLocation) => (nearLine < h.line ? h.line - nearLine : nearLine > h.endLine ? nearLine - h.endLine : 0);
    const best = hits.reduce((a, b) => (distance(b) < distance(a) ? b : a));
    return { status: "found", location: best, occurrences: hits.length };
  }
  return usable ? { status: "not_found" } : { status: "unusable" };
}

/**
 * Head-side lines the PR changed in one file: added lines, plus the head position of every deletion (the line that
 * now follows the removed ones), so a finding about removed code still counts as on the change.
 */
export function changedHeadLines(file: DiffFile): number[] {
  const lines = new Set<number>();
  for (const hunk of file.hunks) {
    let lastNew = hunk.newStart - 1;
    let pendingDeletion = false;
    for (const l of hunk.lines) {
      if (l.kind === "del") {
        pendingDeletion = true;
        continue;
      }
      if (l.newLine !== null) {
        if (l.kind === "add") lines.add(l.newLine);
        if (pendingDeletion) lines.add(l.newLine);
        pendingDeletion = false;
        lastNew = l.newLine;
      }
    }
    if (pendingDeletion) lines.add(Math.max(1, lastNew));
  }
  return [...lines].sort((a, b) => a - b);
}

/** Whether `line..endLine` touches a changed line, allowing `slack` lines on either side. */
export function touchesChange(changed: readonly number[], line: number, endLine: number = line, slack = DEFAULT_CHANGE_SLACK): boolean {
  const lo = Math.min(line, endLine) - slack;
  const hi = Math.max(line, endLine) + slack;
  return changed.some((c) => c >= lo && c <= hi);
}
