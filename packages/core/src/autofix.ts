/**
 * Pure building blocks of `@prunae fix`: which paths a fix may touch, the fix branch name, secret redaction of a
 * patch, a minimal unified diff, and GitHub committable suggestions.
 *
 * Nothing here performs I/O. The API applies these guards before any GitHub write: a fix never touches VCS metadata,
 * CI workflows (unless explicitly allowed) or secret files, never escapes the repository root, and never commits a
 * credential.
 */

// ---------------------------------------------------------------------------------------------------------------
// Path safety
// ---------------------------------------------------------------------------------------------------------------

export type AutofixPathRejection =
  | "empty"
  | "too_long"
  | "nul_byte"
  | "control_character"
  | "backslash"
  | "absolute"
  | "traversal"
  | "vcs_metadata"
  | "workflow"
  | "secret_file";

export type AutofixPathCheck =
  | { ok: true; path: string }
  | { ok: false; path: string; reason: AutofixPathRejection; message: string };

export interface AutofixPathOptions {
  /** Allow `.github/workflows/**` (default false: CI definitions run with repository secrets). */
  allowWorkflows?: boolean;
  /** Longest accepted path (default 4 096 characters, git's practical limit). */
  maxLength?: number;
}

const VCS_DIRS = new Set([".git", ".hg", ".svn", ".bzr", "_darcs", "cvs"]);

/** File names that hold credentials by convention (matched case-insensitively on the last path segment). */
const SECRET_FILE = new RegExp(
  [
    "^\\.env(?:\\..*)?$", // .env, .env.local, .env.production …
    "^\\.envrc$",
    "^\\.npmrc$",
    "^\\.yarnrc(?:\\.yml)?$",
    "^\\.pypirc$",
    "^\\.netrc$",
    "^_netrc$",
    "^\\.git-credentials$",
    "^\\.dockercfg$",
    "^credentials(?:\\.json)?$",
    "^secrets?\\.(?:json|ya?ml|toml|env)$",
    "^id_(?:rsa|dsa|ecdsa|ed25519)(?:\\.pub)?$",
    "^.*\\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|asc|gpg)$",
    "^service[-_]?account.*\\.json$",
    "^\\.dev\\.vars$",
  ].join("|"),
  "i",
);

function reject(path: string, reason: AutofixPathRejection, message: string): AutofixPathCheck {
  return { ok: false, path, reason, message };
}

/**
 * Validates (and normalizes `./` and duplicate slashes out of) a repository-relative path a fix wants to write.
 * Rejects empty / absolute paths, `..` traversal, NUL and control characters, backslashes, VCS metadata (`.git`,
 * `.hg`, `.svn` at any depth), `.github/workflows/**` (unless `allowWorkflows`) and secret files (`.env*`, keys,
 * `.npmrc`, credentials …).
 */
export function validateAutofixPath(path: string, options: AutofixPathOptions = {}): AutofixPathCheck {
  const maxLength = options.maxLength ?? 4_096;
  if (path.includes("\0")) return reject(path, "nul_byte", "the path contains a NUL byte");
  // eslint-disable-next-line no-control-regex
  if (/[\u0001-\u001f\u007f]/.test(path)) return reject(path, "control_character", "the path contains a control character");
  if (path.trim() === "") return reject(path, "empty", "the path is empty");
  if (path.length > maxLength) return reject(path, "too_long", `the path is longer than ${maxLength} characters`);
  if (path.includes("\\")) return reject(path, "backslash", "backslash separators are not allowed");
  if (path.startsWith("/") || path.startsWith("~") || /^[A-Za-z]:/.test(path)) {
    return reject(path, "absolute", "the path must be relative to the repository root");
  }
  const segments = path.split("/").filter((s) => s !== "" && s !== ".");
  if (segments.length === 0) return reject(path, "empty", "the path names no file");
  if (segments.some((s) => s === "..")) return reject(path, "traversal", "the path escapes the repository root");
  // Trailing dots / spaces are stripped by some filesystems (`.git.` → `.git`).
  if (segments.some((s) => VCS_DIRS.has(s.toLowerCase().replace(/[. ]+$/, "")))) {
    return reject(path, "vcs_metadata", "version-control metadata cannot be modified");
  }
  const normalized = segments.join("/");
  if (!options.allowWorkflows && /^\.github\/workflows(?:\/|$)/i.test(normalized)) {
    return reject(path, "workflow", "CI workflow files cannot be modified by an autofix");
  }
  const name = segments[segments.length - 1] ?? "";
  if (SECRET_FILE.test(name)) return reject(path, "secret_file", "files that hold credentials cannot be modified");
  return { ok: true, path: normalized };
}

// ---------------------------------------------------------------------------------------------------------------
// Branch names
// ---------------------------------------------------------------------------------------------------------------

/** FNV-1a 32-bit over the UTF-8 bytes of `text`, as 8 lowercase hex digits. Deterministic, sync, dependency-free. */
export function shortHash(text: string): string {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * Whether `name` is a legal git branch name (`git check-ref-format --branch` rules): no `..`, `@{`, control
 * characters, spaces or `~^:?*[\`; no component starting with `.` or ending with `.lock`; no leading / trailing /
 * doubled `/`; not ending with `.`; not `@`.
 */
export function isValidBranchName(name: string): boolean {
  if (name === "" || name === "@" || name.length > 255) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000- \u007f~^:?*[\\]/.test(name)) return false;
  if (name.includes("..") || name.includes("@{") || name.includes("//")) return false;
  if (name.startsWith("/") || name.endsWith("/") || name.endsWith(".") || name.startsWith("-")) return false;
  return name.split("/").every((c) => c !== "" && !c.startsWith(".") && !c.toLowerCase().endsWith(".lock"));
}

/**
 * The fix branch of a PR: `prunae/fix-pr-<number>-<shortHash>`, where the hash covers `seed` (e.g. the finding id
 * and the PR head SHA) so the same fix of the same head always lands on the same branch.
 */
export function buildAutofixBranchName(prNumber: number, seed: string): string {
  if (!Number.isInteger(prNumber) || prNumber < 1) throw new RangeError(`invalid pull request number: ${prNumber}`);
  const name = `prunae/fix-pr-${prNumber}-${shortHash(seed)}`;
  if (!isValidBranchName(name)) throw new Error(`generated an invalid branch name: ${name}`);
  return name;
}

/** Commit trailer that marks every autofix commit. */
export const AUTOFIX_COMMIT_TRAILER = "Prunae-Autofix: true";

/** `fix: <title>` plus a body and the `Prunae-Autofix: true` trailer (one line per extra trailer). */
export function buildAutofixCommitMessage(input: {
  title: string;
  prNumber: number;
  body?: string;
  trailers?: Readonly<Record<string, string>>;
}): string {
  const subject = `fix: ${input.title.replace(/\s+/g, " ").trim()}`.slice(0, 72).trimEnd();
  const body = input.body?.trim() ? `${input.body.trim()}\n\n` : "";
  const extra = Object.entries(input.trailers ?? {}).map(([k, value]) => `${k.replace(/[^A-Za-z0-9-]/g, "")}: ${value.replace(/\s+/g, " ").trim()}`);
  return `${subject}\n\n${body}Automated fix for pull request #${input.prNumber}.\n\n${[AUTOFIX_COMMIT_TRAILER, ...extra].join("\n")}\n`;
}

// ---------------------------------------------------------------------------------------------------------------
// Secret redaction
// ---------------------------------------------------------------------------------------------------------------

const REDACTED = "[REDACTED]";

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END[^-]*-----|$)/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255})\b/g,
  /\bsk-(?:proj-|ant-|amr-|svcacct-|admin-|live-)?[A-Za-z0-9_-]{20,}/g,
  /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];

/** `scheme://user:password@host` keeps everything but the password. */
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^:\s/@'"`]+:)([^@\s'"`]{3,})(@)/gi;
/** `password = "…"`, `apiKey: '…'`, `"client_secret": "…"`: a quoted literal assigned to a secret-named key. */
const ASSIGNMENT = /\b((?:[A-Za-z0-9_]*?)(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret)[A-Za-z0-9_]*["']?\s*[:=]\s*)(["'`])([^\s"'`]{8,})\2/gi;

export interface RedactionResult {
  text: string;
  /** How many secrets were replaced. */
  redactions: number;
}

function placeholder(value: string): boolean {
  return /^(?:\$\{?[A-Z_][A-Z0-9_]*\}?|process\.env\.|os\.environ|env\(|<[^>]+>|\*+|x+|\.\.\.|changeme|example|placeholder|redacted|\[REDACTED\])/i.test(value);
}

/**
 * Replaces credentials in `text` with `[REDACTED]`: provider tokens and keys, PEM private keys, JWTs, passwords
 * embedded in URLs, and literal values assigned to secret-named keys (`password = "…"`). Environment lookups and
 * obvious placeholders are left alone.
 */
export function redactAutofixSecrets(text: string): RedactionResult {
  let redactions = 0;
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, () => {
      redactions += 1;
      return REDACTED;
    });
  }
  out = out.replace(URL_PASSWORD, (match, head: string, password: string, at: string) => {
    if (placeholder(password)) return match;
    redactions += 1;
    return `${head}${REDACTED}${at}`;
  });
  out = out.replace(ASSIGNMENT, (match, head: string, quote: string, value: string) => {
    if (placeholder(value) || value === REDACTED) return match;
    redactions += 1;
    return `${head}${quote}${REDACTED}${quote}`;
  });
  return { text: out, redactions };
}

// ---------------------------------------------------------------------------------------------------------------
// Patches
// ---------------------------------------------------------------------------------------------------------------

function splitLines(text: string): { lines: string[]; trailingNewline: boolean } {
  if (text === "") return { lines: [], trailingNewline: false };
  const trailingNewline = text.endsWith("\n");
  const lines = (trailingNewline ? text.slice(0, -1) : text).split("\n");
  return { lines, trailingNewline };
}

/**
 * Replaces lines `startLine..endLine` (1-based, inclusive) of `original` with `replacement`. An empty replacement
 * deletes the range. Every untouched line keeps its own ending, and an inserted line takes the ending of the line it
 * replaces (the last replaced one when it has none of its own). Throws `RangeError` for a range outside the file.
 */
export function applyLineReplacement(original: string, startLine: number, endLine: number, replacement: string): string {
  const lines = original === "" ? [] : original.split(/(?<=\n)/);
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine || endLine > lines.length) {
    throw new RangeError(`lines ${startLine}-${endLine} are outside the file (${lines.length} lines)`);
  }
  const normalized = replacement.replace(/\r\n/g, "\n").replace(/\n$/, "");
  const inserted = replacement === "" ? [] : normalized.split("\n");
  const ending = (line: string | undefined) => /\r?\n$/.exec(line ?? "")?.[0];
  const endings = lines.slice(startLine - 1, endLine).map((line) => ending(line) ?? ending(lines[startLine - 2]) ?? "\n");
  const next = [
    ...lines.slice(0, startLine - 1),
    ...inserted.map((line, i) => line + (endings[i] ?? endings.at(-1))),
    ...lines.slice(endLine),
  ].join("");
  return original.endsWith("\n") ? next : next.replace(/\r?\n$/, "");
}

type Op = { kind: " " | "-" | "+"; text: string };

/** Line edit script: common prefix/suffix trimmed, LCS over the (small) middle. */
function editScript(a: readonly string[], b: readonly string[]): Op[] {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1;
  const am = a.slice(prefix, a.length - suffix);
  const bm = b.slice(prefix, b.length - suffix);
  const ops: Op[] = a.slice(0, prefix).map((text) => ({ kind: " ", text }));
  if (am.length * bm.length > 4_000_000) {
    // Too large for a table: a plain replace block is still a correct diff.
    for (const text of am) ops.push({ kind: "-", text });
    for (const text of bm) ops.push({ kind: "+", text });
  } else {
    const n = am.length;
    const m = bm.length;
    const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      const row = lcs[i] as Uint32Array;
      const below = lcs[i + 1] as Uint32Array;
      for (let j = m - 1; j >= 0; j -= 1) {
        row[j] = am[i] === bm[j] ? (below[j + 1] as number) + 1 : Math.max(below[j] as number, row[j + 1] as number);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && am[i] === bm[j]) {
        ops.push({ kind: " ", text: am[i] as string });
        i += 1;
        j += 1;
      } else if (i < n && (j === m || ((lcs[i + 1] as Uint32Array)[j] as number) >= ((lcs[i] as Uint32Array)[j + 1] as number))) {
        // Deletions before insertions, as git prints them.
        ops.push({ kind: "-", text: am[i] as string });
        i += 1;
      } else {
        ops.push({ kind: "+", text: bm[j] as string });
        j += 1;
      }
    }
  }
  for (const text of a.slice(a.length - suffix)) ops.push({ kind: " ", text });
  return ops;
}

/**
 * A minimal git-style unified diff of one file (`--- a/<path>` / `+++ b/<path>`, `context` lines around each change,
 * default 3). Returns `""` when nothing changed.
 */
export function buildUnifiedDiff(path: string, original: string, updated: string, options: { context?: number } = {}): string {
  const context = Math.max(0, options.context ?? 3);
  const a = splitLines(original.replace(/\r\n/g, "\n"));
  const b = splitLines(updated.replace(/\r\n/g, "\n"));
  if (a.lines.join("\n") === b.lines.join("\n") && a.trailingNewline === b.trailingNewline) return "";
  const ops = editScript(a.lines, b.lines);
  const changed = ops.map((op, k) => (op.kind !== " " ? k : -1)).filter((k) => k >= 0);
  const out = [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`];
  if (changed.length === 0) {
    // Only the final newline differs.
    out.push(`@@ -${a.lines.length},1 +${b.lines.length},1 @@`);
    out.push(`-${a.lines.at(-1) ?? ""}`);
    if (!a.trailingNewline) out.push("\\ No newline at end of file");
    out.push(`+${b.lines.at(-1) ?? ""}`);
    if (!b.trailingNewline) out.push("\\ No newline at end of file");
    return `${out.join("\n")}\n`;
  }
  // Group changes whose context windows touch into hunks.
  const groups: [number, number][] = [];
  for (const k of changed) {
    const last = groups[groups.length - 1];
    if (last && k - last[1] <= context * 2) last[1] = k;
    else groups.push([k, k]);
  }
  // Old / new line numbers before each op.
  const oldAt: number[] = [];
  const newAt: number[] = [];
  let o = 1;
  let n = 1;
  for (const op of ops) {
    oldAt.push(o);
    newAt.push(n);
    if (op.kind !== "+") o += 1;
    if (op.kind !== "-") n += 1;
  }
  for (const [first, last] of groups) {
    const start = Math.max(0, first - context);
    const end = Math.min(ops.length - 1, last + context);
    const slice = ops.slice(start, end + 1);
    const oldCount = slice.filter((op) => op.kind !== "+").length;
    const newCount = slice.filter((op) => op.kind !== "-").length;
    const oldStart = oldCount === 0 ? (oldAt[start] as number) - 1 : (oldAt[start] as number);
    const newStart = newCount === 0 ? (newAt[start] as number) - 1 : (newAt[start] as number);
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    slice.forEach((op, k) => {
      out.push(`${op.kind}${op.text}`);
      const index = start + k;
      const lastOld = op.kind !== "+" && (oldAt[index] as number) === a.lines.length;
      const lastNew = op.kind !== "-" && (newAt[index] as number) === b.lines.length;
      if ((lastOld && !a.trailingNewline && op.kind === "-") || (lastNew && !b.trailingNewline && op.kind === "+")) {
        out.push("\\ No newline at end of file");
      } else if (op.kind === " " && lastOld && lastNew && !a.trailingNewline && !b.trailingNewline) {
        out.push("\\ No newline at end of file");
      }
    });
  }
  return `${out.join("\n")}\n`;
}

/**
 * Wraps replacement code in a GitHub committable ```` ```suggestion ```` block, with a fence longer than any backtick
 * run inside the code. An empty replacement suggests deleting the commented lines.
 */
export function formatGitHubSuggestion(replacement: string): string {
  const longestRun = Math.max(0, ...Array.from(replacement.matchAll(/`+/g), (m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  const body = replacement === "" || replacement.endsWith("\n") ? replacement : `${replacement}\n`;
  return `${fence}suggestion\n${body}${fence}`;
}
