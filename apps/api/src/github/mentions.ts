/**
 * `@prunae` mention detection and command parsing for GitHub comment bodies.
 *
 * Pure and runtime-agnostic: no I/O, no Ember imports. Markdown code never triggers Prunae, so fenced code blocks
 * (``` / ~~~), inline code spans and quoted reply lines (`> ...`) are blanked before matching. A mention is the
 * literal `@prunae` (any case) not glued to a preceding word character (so `me@prunae.dev` is not one) and not
 * followed by another login character (so `@prunae-bot` / `@prunaebot` are not one). `@prunae[bot]` counts.
 */

/** GitHub login of the Prunae App's bot user. */
export const PRUNAE_BOT_LOGIN = "prunae[bot]";

/** `true` when `login` is Prunae's own bot account (case-insensitive). */
export function isPrunaeBot(login: string | null | undefined): boolean {
  return typeof login === "string" && login.toLowerCase() === PRUNAE_BOT_LOGIN;
}

/** What a comment asks Prunae to do. */
export type PrunaeCommand =
  /** `@prunae review`: (re-)review the pull request at its current head. */
  | { kind: "review"; rest?: boolean }
  | { kind: "help" }
  | { kind: "resume" }
  /** `@prunae ignore [reason]`: stop / dismiss (semantics owned by the chat seam, Epic 5). */
  | { kind: "ignore"; reason: string }
  /**
   * `@prunae fix [suggestion|branch] [instruction]`: a guarded minimal patch for the thread's finding (or the PR's most
   * severe fixable finding), as a committable suggestion (default) or a commit on a fix branch (`branch` / `commit`).
   */
  | { kind: "fix"; mode: "suggestion" | "branch"; instruction: string }
  /** Anything else: free-form chat addressed to Prunae (`instruction` may be empty for a bare mention). */
  | { kind: "chat"; instruction: string };

export type PrunaeCommandKind = PrunaeCommand["kind"];

/** Replaces every character of `s` except newlines with a space, so offsets and line structure survive. */
function blank(s: string): string {
  return s.replace(/[^\n]/g, " ");
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** Blanks fenced code blocks (CommonMark: an unclosed fence runs to the end of the document). */
function blankFencedBlocks(text: string): string {
  const lines = text.split("\n");
  let fence: { char: string; length: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      const marker = close?.[1];
      if (marker && marker[0] === fence.char && marker.length >= fence.length) fence = null;
      lines[i] = blank(line);
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    const marker = open?.[1];
    // A backtick fence's info string may not contain backticks (it would be an inline code span).
    if (marker && !(marker[0] === "`" && (open?.[2] ?? "").includes("`"))) {
      fence = { char: marker[0] ?? "`", length: marker.length };
      lines[i] = blank(line);
    }
  }
  return lines.join("\n");
}

/** Blanks inline code spans: a run of N backticks up to the next run of exactly N backticks. */
function blankInlineCode(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "`") {
      out += text[i];
      i++;
      continue;
    }
    let runEnd = i;
    while (text[runEnd] === "`") runEnd++;
    const runLength = runEnd - i;
    // Look for a closing run of exactly the same length.
    let search = runEnd;
    let closeAt = -1;
    while (search < text.length) {
      const next = text.indexOf("`", search);
      if (next === -1) break;
      let nextEnd = next;
      while (text[nextEnd] === "`") nextEnd++;
      if (nextEnd - next === runLength) {
        closeAt = next;
        break;
      }
      search = nextEnd;
    }
    if (closeAt === -1) {
      // Unmatched backticks are literal text.
      out += text.slice(i, runEnd);
      i = runEnd;
      continue;
    }
    const end = closeAt + runLength;
    out += blank(text.slice(i, end));
    i = end;
  }
  return out;
}

/** Blanks quoted reply lines (`> quoted`), so quoting an earlier `@prunae review` does not re-trigger it. */
function blankQuotes(text: string): string {
  return text
    .split("\n")
    .map((line) => (/^ {0,3}>/.test(line) ? blank(line) : line))
    .join("\n");
}

/**
 * The comment body with fenced code blocks, inline code spans and quoted lines replaced by spaces (same length, same
 * line breaks), i.e. only the prose a mention may appear in.
 */
export function stripMarkdownCode(body: string): string {
  const normalized = body.replace(/\r\n?/g, "\n");
  return blankQuotes(blankInlineCode(blankFencedBlocks(normalized)));
}

// Not preceded by a login/email character; not followed by one (an optional `[bot]` suffix is part of the mention).
const MENTION = /(?<![A-Za-z0-9_.+\-/@])@prunae(?:\[bot\])?(?![A-Za-z0-9_\-[])/i;

/** `true` when `body` mentions `@prunae` outside of code and quotes. */
export function hasPrunaeMention(body: string): boolean {
  return MENTION.test(stripMarkdownCode(body));
}

/**
 * Parses the first `@prunae` mention of a comment into a command, or `null` when Prunae is not mentioned.
 *
 * The command is the first word after the mention: `review` (also `re-review`), `ignore` or `fix` (also `autofix`);
 * anything else is chat.
 */
export function parsePrunaeMention(body: string): PrunaeCommand | null {
  const prose = stripMarkdownCode(body);
  const match = MENTION.exec(prose);
  if (!match) return null;

  const rest = prose
    .slice(match.index + match[0].length)
    .replace(/^[\s,:;-]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  const firstWord = /^([A-Za-z][A-Za-z-]*)(?=$|[\s.!?,;:])/.exec(rest);
  const verb = firstWord?.[1]?.toLowerCase();
  const tail = firstWord ? rest.slice(firstWord[0].length).replace(/^[\s.!?,;:]+/, "").trim() : rest;

  if (verb === "review-rest") return { kind: "review", rest: true };
  if (verb === "help" || verb === "resume") return { kind: verb };
  if (verb === "review" || verb === "re-review") return { kind: "review" };
  if (verb === "ignore") return { kind: "ignore", reason: tail };
  if (verb === "fix" || verb === "autofix") {
    const modeWord = /^([A-Za-z]+)(?=$|[\s.!?,;:])/.exec(tail);
    const word = modeWord?.[1]?.toLowerCase();
    const branch = word === "branch" || word === "commit" || word === "push";
    const suggestion = word === "suggestion" || word === "suggest" || word === "inline";
    const instruction = branch || suggestion ? tail.slice(modeWord?.[0].length ?? 0).replace(/^[\s.!?,;:]+/, "").trim() : tail;
    return { kind: "fix", mode: branch ? "branch" : "suggestion", instruction };
  }
  return { kind: "chat", instruction: rest };
}
