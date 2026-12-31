/**
 * Lenient repair of almost-JSON tool arguments.
 *
 * Models without constrained decoding emit tool arguments that are JSON in intent but not in fact. Observed on
 * DeepSeek through an OpenAI-compatible gateway (non-thinking, 10 KB of arguments): unescaped double quotes inside
 * string values that quote code, raw newlines inside strings, a sentence after the closing brace, and, when the
 * output cap is reached, a tail cut off mid-value. `repairJson` rewrites such text into valid JSON when the intent
 * is unambiguous, and returns `null` otherwise. It never invents values: a cut-off tail loses its incomplete
 * element instead of having it completed, and an incomplete record in an array (one finding, one grade) is dropped
 * whole rather than kept with some of its fields.
 */

export interface RepairedJson {
  /** Valid JSON text. */
  text: string;
  /** The input was cut off (an open string or bracket had to be closed, or an incomplete element dropped). */
  truncated: boolean;
}

const VALID_ESCAPES = new Set(['"', "\\", "/", "b", "f", "n", "r", "t"]);
const KEY_AHEAD = /^\s*"[^"\\\n]{0,80}"\s*:/;

type Frame = { kind: "{" | "["; expectKey: boolean };

/** Index of the next non-whitespace character at or after `i`, or `text.length`. */
function skipSpace(text: string, i: number): number {
  while (i < text.length && /\s/.test(text[i]!)) i += 1;
  return i;
}

/**
 * Whether the closing brackets at `i` plausibly end structure: they are followed by a comma or the end, or they
 * close the top-level value and prose follows.
 */
function closesCleanly(text: string, i: number, depth: number): boolean {
  let j = i;
  let closes = 0;
  while (j < text.length && (text[j] === "}" || text[j] === "]")) {
    closes += 1;
    j = skipSpace(text, j + 1);
  }
  if (j >= text.length) return true;
  // After the top-level value only prose may follow; a quote or comma there means the string goes on.
  if (closes >= depth) return text[j] !== '"' && text[j] !== ",";
  return text[j] === ",";
}

/**
 * Whether the `"` at `quote` ends the current string rather than being a literal quote the model forgot to escape.
 * Decided by what follows: a key's closing quote is followed by `:`; a value's by `,` + the next key (objects), by
 * `,` (arrays), or by a closing bracket (also after a trailing `,`) that itself closes cleanly.
 */
function endsString(text: string, quote: number, frame: Frame | undefined, depth: number, isKey: boolean): boolean {
  const next = skipSpace(text, quote + 1);
  if (next >= text.length) return true;
  const c = text[next]!;
  if (isKey) return c === ":";
  if (c === "}" || c === "]") return closesCleanly(text, next, depth);
  if (c === ",") {
    if (!frame) return false;
    if (frame.kind === "[") return true;
    const after = skipSpace(text, next + 1);
    // A trailing comma: the record ends here. Read as text, the string would run on into the next record.
    if (text[after] === "}" || text[after] === "]") return closesCleanly(text, after, depth);
    const rest = text.slice(next + 1);
    return rest.trim() === "" || KEY_AHEAD.test(rest);
  }
  return false;
}

interface Cut {
  /** Length of `out` before the comma. */
  at: number;
  /** Open brackets at that point. */
  stack: ("{" | "[")[];
}

function closers(stack: readonly ("{" | "[")[]): string {
  return [...stack].reverse().map((k) => (k === "{" ? "}" : "]")).join("");
}

/**
 * Whether force-closing `stack` would leave an array element (an object inside an array, such as one finding)
 * incomplete. Such records are dropped whole, never kept with some of their fields.
 */
function cutsRecord(stack: readonly ("{" | "[")[]): boolean {
  return stack.some((kind, i) => kind === "{" && stack[i - 1] === "[");
}

function parses(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** `raw` rewritten into valid JSON, or `null` when no unambiguous repair exists. Valid input is returned as is. */
export function repairJson(raw: string): RepairedJson | null {
  let source = raw.trim();
  if (parses(source)) return { text: source, truncated: false };
  // Only the outer fence: a string inside may hold fenced code of its own.
  if (source.startsWith("```")) source = source.replace(/^```[a-zA-Z]*\s*/, "").replace(/\s*```$/, "");
  const start = source.search(/[{[]/);
  if (start === -1) return null;
  source = source.slice(start);

  let out = "";
  const stack: Frame[] = [];
  const cuts: Cut[] = [];
  let inString = false;
  let stringIsKey = false;
  let ended = false;

  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    const frame = stack.at(-1);
    if (inString) {
      if (c === "\\") {
        const n = source[i + 1];
        if (n === undefined) break;
        if (VALID_ESCAPES.has(n)) {
          out += c + n;
          i += 1;
        } else if (n === "u" && /^[0-9a-fA-F]{4}$/.test(source.slice(i + 2, i + 6))) {
          out += source.slice(i, i + 6);
          i += 5;
        } else {
          out += "\\\\"; // a lone backslash (regex, Windows path): keep it literally
        }
      } else if (c === '"') {
        if (endsString(source, i, frame, stack.length, stringIsKey)) {
          out += c;
          inString = false;
          if (frame && stringIsKey) frame.expectKey = false;
        } else {
          out += '\\"';
        }
      } else if (c === "\n") out += "\\n";
      else if (c === "\r") out += "\\r";
      else if (c === "\t") out += "\\t";
      else if (c < " ") out += `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
      else out += c;
      continue;
    }
    if (c === '"') {
      inString = true;
      stringIsKey = frame?.kind === "{" && frame.expectKey;
      out += c;
    } else if (c === "{" || c === "[") {
      stack.push({ kind: c, expectKey: c === "{" });
      out += c;
    } else if (c === "}" || c === "]") {
      if (!frame || (frame.kind === "{") !== (c === "}")) return null;
      out = out.replace(/,\s*$/, "");
      stack.pop();
      out += c;
      if (stack.length === 0) {
        ended = true;
        break; // prose after the top-level value is dropped
      }
    } else if (c === ",") {
      if (frame) {
        cuts.push({ at: out.length, stack: stack.map((f) => f.kind) });
        if (frame.kind === "{") frame.expectKey = true;
      }
      out += c;
    } else if (c === ":") {
      if (frame) frame.expectKey = false;
      out += c;
    } else {
      out += c;
    }
  }

  if (ended) return parses(out) ? { text: out, truncated: false } : null;

  // Cut off: close the open brackets. A value cut mid-string is never completed: the element is dropped instead.
  const open = stack.map((f) => f.kind);
  if (!inString && !cutsRecord(open)) {
    const closed = `${out.replace(/[,\s]+$/, "")}${closers(open)}`;
    if (parses(closed)) return { text: closed, truncated: true };
  }
  for (let k = cuts.length - 1; k >= 0 && k >= cuts.length - 200; k--) {
    const cut = cuts[k]!;
    if (cutsRecord(cut.stack)) continue;
    const candidate = `${out.slice(0, cut.at)}${closers(cut.stack)}`;
    if (parses(candidate)) return { text: candidate, truncated: true };
  }
  return null;
}
