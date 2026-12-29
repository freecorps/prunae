/** The code a finding points at, cut from the diff its review read (`findings:snippet`, for the dashboard's card). */
import type { DiffFile } from "@freecorps/prunae-core";
import { redactText } from "./trace.ts";

export interface FindingSnippet {
  /** Head-side lines, with credentials redacted. */
  code: string;
  startLine: number;
}

const MARGIN = 4;
/** A range longer than this is cut at its end: the snippet always shows `line`. */
const MAX_LINES = 40;
/** Minified files: a card never needs a whole one-line bundle. */
const MAX_LINE_CHARS = 500;

/**
 * Blanks PEM blocks line by line. It runs on the whole hunk, before the window is cut: a window that starts inside a
 * key does not hold the `BEGIN` line `redactText` looks for. A block with no `END` runs to the end of the hunk, and
 * one with no `BEGIN` covers the key-like lines above its `END`.
 */
function maskPem(lines: readonly string[]): string[] {
  const out = [...lines];
  let open = false;
  lines.forEach((line, i) => {
    const begins = /-----BEGIN [A-Z0-9 ]+-----/.test(line);
    const ends = /-----END [A-Z0-9 ]+-----/.test(line);
    if (ends && !begins && !open) {
      for (let j = i - 1; j >= 0 && /^\W*[A-Za-z0-9+/=]{16,}\W*(?:n\W*)?$/.test(lines[j]!); j--) out[j] = "[REDACTED]";
    }
    if (open || begins || ends) out[i] = "[REDACTED]";
    open = (open || begins) && !ends;
  });
  return out;
}

/** Head-side lines around `[line, endLine]`, within the hunk that holds `line`. `null` when the diff does not show it. */
export function findingSnippet(file: DiffFile | undefined, line: number, endLine = line): FindingSnippet | null {
  for (const hunk of file?.hunks ?? []) {
    const head = hunk.lines.filter((l) => l.newLine !== null);
    if (!head.some((l) => l.newLine === line)) continue;
    const from = line - MARGIN;
    const masked = maskPem(head.map((l) => l.content));
    const shown = head.map((l, i) => ({ newLine: l.newLine!, content: masked[i]! })).filter((l) => l.newLine >= from && l.newLine <= Math.max(line, endLine) + MARGIN).slice(0, MAX_LINES);
    const code = redactText(shown.map((l) => l.content).join("\n"));
    return {
      code: code.split("\n").map((l) => (l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)}…` : l)).join("\n"),
      startLine: shown[0]!.newLine,
    };
  }
  return null;
}
