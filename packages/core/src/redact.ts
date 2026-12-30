/**
 * Redaction of private keys, and of credentials recognized by the word before them (`Bearer …`, `token …`).
 *
 * Redacted text is still read: a review part goes to the model after it. So only key material is hidden, code that
 * merely mentions a `BEGIN` mark stays, and the text keeps its line count, or every line number after a key would shift.
 *
 * Pure: no I/O.
 */

const REDACTED = "[REDACTED]";

const BEGIN = /-----BEGIN [A-Z0-9 ]+-----/g;
const PRIVATE_BEGIN = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g;
const END = /-----END\b[^-\n]*(?:-----)?/g;

/** Line breaks, real or escaped (`\n` in a string literal, `\\n` in JSON that holds one). */
const LINE_BREAK = /(\r?\n|\r|(?<!\\)\\+r\\+n|(?<!\\)\\+[nr])/;
/** What may stand before key text on a line: line numbers, a diff marker, a comment mark, an opening quote. */
const LEAD = /^(?:\s*\d+(?=[ \t|:]))*[\s|:]*[-+]?\s*(?:(?:\/\/|[#*>])\s+)?(?:\+\s+)?(?:\w{0,2}["'`])?\s*/;
/** One run of base64; an armored PGP key also ends in a `=checksum` line. */
const RUN = /^=?[A-Za-z0-9+/]+={0,2}/;
/** More runs after the first, in a key whose line breaks became spaces. */
const MORE_RUNS = /^(?:[ \t]+[A-Za-z0-9+/]{40,}={0,2})+(?:[ \t]+[A-Za-z0-9+/]+={0,2})?/;
/** What may follow a short run that is still a key's (last) line. */
const RUN_END = /^(?:\\*\s*$|\s*["'`<])/;
/** Key text in a string that code comes before: `key += "MIIE…";`. */
const IN_CODE = /^([^"'`]{0,80}["'`])(=?[A-Za-z0-9+/]+={0,2})(?=["'`\\]|$)/;
/** Nothing on the line but its gutter, quotes and punctuation. */
const NO_TEXT = /^[\s\d|:+\-"'`,;\\()#*>/]*$/;
/** Armor headers, between the mark and the key. */
const ARMOR_HEADER = /^(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset|MessageID)\s*:/;
/** Full PEM lines have 64 to 76 characters; words and paths rarely fill a line with this many. */
const FULL_LINE = 40;

type Range = [start: number, end: number];

/** The key text of one line, or `null`. `min`: the shortest run that counts; `open`: a key is known to run into it. */
function keyText(line: string, min: number, open: boolean): Range | null {
  const start = LEAD.exec(line)?.[0].length ?? 0;
  const run = RUN.exec(line.slice(start))?.[0];
  if (run !== undefined && run.length >= min) {
    const end = start + run.length;
    const rest = line.slice(end);
    if (run.length >= FULL_LINE || RUN_END.test(rest)) return [start, end + (MORE_RUNS.exec(rest)?.[0].length ?? 0)];
  }
  const code = IN_CODE.exec(line);
  const text = code?.[2] ?? "";
  if (!code || (text.length < FULL_LINE && !(open && /^["'`]?\s*[+,;]?\s*$/.test(line.slice(code[0].length))))) return null;
  return [code[1]!.length, code[0].length];
}

const mixed = (text: string) => /[a-z]/.test(text) && /[A-Z]/.test(text) && /\d/.test(text);

function firstMatch(pattern: RegExp, text: string, from: number): Range | null {
  pattern.lastIndex = from;
  const match = pattern.exec(text);
  return match ? [match.index, match.index + match[0].length] : null;
}

/**
 * Replaces PEM blocks (keys, and certificates unless `privateOnly`) with `[REDACTED]`, line by line, in plain text,
 * diffs (`+`, `-`, line numbers), quoted strings and escaped one-line forms. A key cut off before its `END` is hidden
 * as far as it goes, also where it continues after a gap (the next hunk). A mark with no key after it is left alone.
 */
export function redactPem(text: string, options: { privateOnly?: boolean } = {}): { text: string; redactions: number } {
  if (!text.includes("-----BEGIN ")) return { text, redactions: 0 };
  const begin = options.privateOnly ? PRIVATE_BEGIN : BEGIN;
  // Even entries are lines, odd ones the breaks between them, so the text is put together again unchanged.
  const pieces = text.split(LINE_BREAK);
  const hidden = new Map<number, Range[]>();
  const hide = (line: number, range: Range) => hidden.set(line, [...(hidden.get(line) ?? []), range]);
  let redactions = 0;
  // `mark`: a BEGIN was read, but no key text yet. `gap`: the key broke off before its END.
  let state: "none" | "mark" | "open" | "gap" = "none";
  let mark: { line: number; range: Range; min: number } | null = null;
  const opened = () => {
    if (state === "mark" && mark) {
      hide(mark.line, mark.range);
      redactions += 1;
    }
    state = "open";
  };

  for (let i = 0; i < pieces.length; i += 2) {
    const line = pieces[i]!;
    let at = 0;
    if (state !== "none") {
      const end = firstMatch(END, line, 0);
      const next = firstMatch(begin, line, 0);
      if (end && (!next || end[0] < next[0])) {
        // In a new hunk, the key's short last line is only recognizable by the END below it.
        const before = state === "gap" && i >= 2 && !hidden.has(i - 2) ? keyText(pieces[i - 2]!, 1, true) : null;
        if (before) hide(i - 2, before);
        if (state !== "gap" || before) {
          opened();
          hide(i, [Math.min(LEAD.exec(line)![0].length, end[0]), end[1]]);
        }
        state = "none";
        at = end[1];
      } else if (!next) {
        const key = keyText(line, state === "mark" ? mark!.min : state === "gap" ? FULL_LINE : 1, state === "open");
        if (key && (state !== "gap" || mixed(line.slice(...key)))) {
          opened();
          hide(i, key);
        } else if (!NO_TEXT.test(line) && !ARMOR_HEADER.test(line.slice(LEAD.exec(line)![0].length))) {
          state = state === "mark" ? "none" : "gap";
        }
        continue;
      }
    }
    for (let next = firstMatch(begin, line, at); next; next = firstMatch(begin, line, at)) {
      const end = firstMatch(END, line, next[1]);
      if (end) {
        hide(i, [next[0], end[1]]);
        redactions += 1;
        state = "none";
        at = end[1];
        continue;
      }
      const rest = line.slice(next[1]);
      const sameLine = /^(?:\s*=?[A-Za-z0-9+/]{16,}|[\s"'`+,]*[A-Za-z0-9+/]{40,})={0,2}/.exec(rest)?.[0].length;
      if (sameLine !== undefined) {
        hide(i, [next[0], next[1] + sameLine + (MORE_RUNS.exec(rest.slice(sameLine))?.[0].length ?? 0)]);
        redactions += 1;
        state = "open";
      } else {
        // A mark that ends its line opens a key of any length. After a quote it may be a string code compares with.
        mark = { line: i, range: next, min: /^\\*\s*$/.test(rest) ? 1 : FULL_LINE };
        state = "mark";
      }
      at = next[1];
    }
  }

  for (const [i, ranges] of hidden) {
    let out = "";
    let at = 0;
    for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) {
      out += pieces[i]!.slice(at, start) + REDACTED;
      at = end;
    }
    pieces[i] = out + pieces[i]!.slice(at);
  }
  return { text: pieces.join(""), redactions };
}

/** Whether a word after "token" is a credential (random text) rather than prose, a path or an identifier. */
export function looksLikeCredential(value: string): boolean {
  if (value.length < 8) return false;
  return value.split(/[._~+/=-]+/).some((part) => {
    if (part.length < 8) return value.length >= 16 && /[a-z]\d+[a-z]|\d[a-z]+\d/i.test(part);
    if (/^(?=\D*\d)[0-9a-f]+$/i.test(part)) return true;
    // Words may end in a few digits (`sha256`); a credential has them anywhere, or no word that short.
    if (!/^[A-Za-z]{1,20}\d{0,4}$/.test(part)) return true;
    // Random case changes every other letter; `camelCase` does not.
    const humps = part.split(/(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/);
    return part.length / humps.length < 3;
  });
}

/** Words that follow "Bearer" in prose ("Bearer token", "Bearer authentication"). */
const BEARER_PROSE = /^(?:[A-Za-z]{1,7}|[A-Z]?[a-z]{4,14}(?:tions?|ials?|ing|ed|ers?|ments?))?$/;

/** Masks the value of `Bearer <value>`, on one line, unless it is a plain word. */
export function redactBearer(text: string, mask: string): string {
  return text.replace(/\b(Bearer)([ \t]+)([A-Za-z0-9._~+/=-]+)/gi, (match, name: string, space: string, value: string) =>
    BEARER_PROSE.test(value.replace(/^[._~+/=-]+|[._~+/=-]+$/g, "")) ? match : `${name}${space}${mask}`);
}
