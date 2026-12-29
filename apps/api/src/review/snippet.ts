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

/** The last line of a key body, of any length: only base64, maybe a string in code (`key += "…"`) with an escaped newline. */
const LAST_KEY_LINE = /^\s*(?:[^"'`]*["'`])?[A-Za-z0-9+/]+={0,2}(?:\\r)?(?:\\n)?["'`]?\s*[+,;]?\s*$/;
/** Longer lines are not PEM, and matching them could backtrack for a long time. */
const MAX_KEY_LINE_CHARS = 200;
/** Full PEM body lines have 64 to 76 characters; prose and code rarely fill a line with this many. */
const KEY_LINE = /^\W*[A-Za-z0-9+/]{40,}={0,2}\W*(?:n\W*)?$/;

/**
 * The same inside a string that code comes before: `b"…"`, `key += "…"`. The mix of cases and digits keeps lists of
 * hashes and import paths visible.
 */
const CODE_KEY_LINE = /^[^"'`]*["'`](?=[^"'`]*[a-z])(?=[^"'`]*[A-Z])(?=[^"'`]*\d)[A-Za-z0-9+/]{40,}={0,2}(?:\\r)?(?:\\n)?["'`]\W*$/;
/** Key lines joined by escaped newlines (`KEY=MIIE…\nMIIE…`). Each match starts where a run does, so it stays linear. */
const JOINED_KEY = /(?:(?<![A-Za-z0-9+/])|(?<=\\n))(?:[A-Za-z0-9+/]{60,}={0,2}(?:\\r)?\\n)+[A-Za-z0-9+/]*={0,2}/g;
/** How the base64 of a DER or OpenSSH key starts, whatever is around it. Certificates start alike and are hidden too. */
const ENCODED_KEY = /(?<![A-Za-z0-9+/])(?:MI[IG][A-Za-z0-9+/]|MHcC|MC4C|b3BlbnNzaC1rZXk)[A-Za-z0-9+/]{40,}={0,2}/g;

const matches = (pattern: RegExp, line: string | undefined) =>
  line !== undefined && line.length <= MAX_KEY_LINE_CHARS && pattern.test(line);

/**
 * Blanks PEM blocks line by line. It runs on the whole hunk, before the window is cut: a window that starts inside a
 * key does not hold the `BEGIN` line `redactText` looks for. The hunk itself may also start or end inside a key:
 * - no `END`: blank to the end of the hunk;
 * - no `BEGIN`: blank everything above the `END`, back to the previous block;
 * - neither: blank runs of two or more full base64 lines, or a single one when the hunk holds nothing else. The key's
 *   shorter last line can only be the hunk's last one, since `END` follows it.
 */
function maskPem(lines: readonly string[]): string[] {
  const hidden = lines.map(() => false);
  let open = false;
  let blockStart = 0;
  lines.forEach((line, i) => {
    const begins = /-----BEGIN [A-Z0-9 ]+-----/.test(line);
    const ends = /-----END [A-Z0-9 ]+-----/.test(line);
    if (ends && !begins && !open) hidden.fill(true, blockStart, i);
    if (open || begins || ends) hidden[i] = true;
    open = (open || begins) && !ends;
    if (ends) blockStart = i + 1;
  });
  for (let i = 0; i < lines.length; i++) {
    const start = i;
    while (matches(KEY_LINE, lines[i]) || matches(CODE_KEY_LINE, lines[i])) i++;
    if (i === start) continue;
    const end = i === lines.length - 1 && matches(LAST_KEY_LINE, lines[i]) ? i + 1 : i;
    if (i - start >= 2 || (start === 0 && end === lines.length)) hidden.fill(true, start, end);
  }
  return lines.map((line, i) => (hidden[i] ? "[REDACTED]" : line));
}

/** Blanks key material within a line, for keys `maskPem` cannot tell by their lines. */
const maskInlineKeys = (line: string) => line.replace(JOINED_KEY, "[REDACTED]").replace(ENCODED_KEY, "[REDACTED]");

/**
 * Blanks a `BEGIN` mark up to the end of its line. Keys are gone by now (`maskPem`), so what is left is code that only
 * mentions the mark, and `redactText` would hide everything after it.
 */
const maskPemMention = (line: string) => line.replace(/-----BEGIN.*?(?:-----END[^-]*-----|$)/g, "[REDACTED]");

/** Head-side lines around `[line, endLine]`, within the hunk that holds `line`. `null` when the diff does not show it. */
export function findingSnippet(file: DiffFile | undefined, line: number, endLine = line): FindingSnippet | null {
  for (const hunk of file?.hunks ?? []) {
    const head = hunk.lines.filter((l) => l.newLine !== null);
    if (!head.some((l) => l.newLine === line)) continue;
    const from = line - MARGIN;
    const masked = maskPem(head.map((l) => l.content));
    const shown = head.map((l, i) => ({ newLine: l.newLine!, content: masked[i]! })).filter((l) => l.newLine >= from && l.newLine <= Math.max(line, endLine) + MARGIN).slice(0, MAX_LINES);
    const code = redactText(shown.map((l) => maskInlineKeys(maskPemMention(l.content))).join("\n"));
    return {
      code: code.split("\n").map((l) => (l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)}…` : l)).join("\n"),
      startLine: shown[0]!.newLine,
    };
  }
  return null;
}
