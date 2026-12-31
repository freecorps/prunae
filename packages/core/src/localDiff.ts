/**
 * Diffs of local changes: what a client may send for review before a push, and how the changed files are rebuilt from
 * their base revision. Shared by the API (which never trusts the client) and the CLI. Pure.
 */
import { parseUnifiedDiff } from "./diff.ts";
import { classifyDiffFile, diffFilePath } from "./filter.ts";
import { isSecretScanExempt, isTemplatePath, scanDiffForSecrets, type SecretFinding } from "./secrets.ts";
import { detectLanguage } from "./symbols.ts";
import type { DiffFile, DiffHunk } from "./types.ts";

export const LOCAL_DIFF_MAX_BYTES = 512 * 1024;
export const LOCAL_DIFF_MAX_FILES = 3_000;

const CREDENTIAL_PATH = /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|id_rsa|credentials(?:\..*)?)$|\.(?:pem|key|p12|pfx)$/i;

/** Whether a path usually holds credentials. */
export function isCredentialPath(path: string): boolean {
  return CREDENTIAL_PATH.test(path);
}

/** Refused by name. In a test folder only source code (`test/credentials.ts`) is let through: a `.env` there can be real. */
function isRefusedByName(path: string): boolean {
  return isCredentialPath(path) && !isTemplatePath(path) && !(isSecretScanExempt(path) && detectLanguage(path) !== "unknown");
}

export type LocalDiffErrorCode = "empty_diff" | "invalid_diff" | "invalid_path" | "too_large" | "nothing_to_review" | "secrets_detected";

export interface LocalDiffSecret {
  path: string;
  /** Head line, or the base line of a removed line. Absent when the whole file is refused for its name. */
  line?: number;
  /** What was found. Never the value. */
  what: string;
}

export type LocalDiffCheck =
  | { ok: true; files: DiffFile[] }
  | { ok: false; code: LocalDiffErrorCode; message: string; secrets?: LocalDiffSecret[] };

/** Relative, inside the repository and outside `.git`. */
export function isSafeRepoPath(path: string): boolean {
  if (path === "" || path.length > 1_000 || /[\0\r\n\\]/.test(path) || /^(?:\/|[A-Za-z]:)/.test(path)) return false;
  return path.split("/").every(segment => segment !== "" && segment !== "." && segment !== ".." && segment.toLowerCase() !== ".git");
}

/**
 * The files of a local diff. Git writes a change of type (a file that became a symlink, or the reverse) as a deletion
 * and an addition of the same path: they become one modified file, so each path is there once.
 */
export function parseLocalDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  for (const file of parseUnifiedDiff(diff)) {
    const last = files[files.length - 1];
    if (last?.status !== "deleted" || file.status !== "added" || last.oldPath !== file.newPath) {
      files.push(file);
      continue;
    }
    const [before, after] = [last.hunks[0], file.hunks[0]];
    const [oldCount, newCount] = [before?.oldCount ?? 0, after?.newCount ?? 0];
    const hunk: DiffHunk = {
      header: `@@ -${before?.oldStart ?? 0},${oldCount} +${after?.newStart ?? 0},${newCount} @@`,
      oldStart: before?.oldStart ?? 0, oldCount, newStart: after?.newStart ?? 0, newCount,
      lines: [...last.hunks, ...file.hunks].flatMap(h => h.lines),
    };
    files[files.length - 1] = {
      ...file, oldPath: last.oldPath, status: "modified", isBinary: last.isBinary || file.isBinary,
      ...(last.baseIsSymlink ? { baseIsSymlink: true } : {}), additions: file.additions, deletions: last.deletions, hunks: before || after ? [hunk] : [],
    };
  }
  return files;
}

/** Every hunk holds as many lines as its header says: a diff cut short does not pass as a complete one. */
function isComplete(file: DiffFile): boolean {
  return file.hunks.every(hunk =>
    hunk.lines.filter(l => l.kind !== "add").length === hunk.oldCount && hunk.lines.filter(l => l.kind !== "del").length === hunk.newCount);
}

/**
 * Credentials anywhere in the text that would be sent: added, removed and context lines, hunk headers (Git copies a
 * line of code into them), and every file, tests included.
 */
export function outgoingSecrets(files: readonly DiffFile[]): LocalDiffSecret[] {
  const found: LocalDiffSecret[] = [];
  for (const file of files) {
    const path = diffFilePath(file);
    // Both names: a rename out of a credential file still carries its lines.
    const credential = [file.newPath, file.oldPath].find(isRefusedByName);
    if (credential !== undefined) {
      found.push({ path: credential, what: "credential file" });
      continue;
    }
    const lines = file.hunks.flatMap(hunk => [
      { kind: "add" as const, content: hunk.header, oldLine: null, newLine: hunk.newStart },
      ...hunk.lines.map(line => ({ kind: "add" as const, content: line.content, oldLine: null, newLine: line.newLine ?? line.oldLine })),
    ]);
    const probe: DiffFile = { ...file, newPath: path, status: "modified", hunks: [{ header: "", oldStart: 1, oldCount: 0, newStart: 1, newCount: lines.length, lines }] };
    const hits: SecretFinding[] = scanDiffForSecrets([probe], { includeTestFiles: true, maxLineLength: Number.POSITIVE_INFINITY, skipPlaceholderLines: false, passwords: true });
    for (const hit of hits) found.push({ path, line: hit.line, what: hit.title.replace(/^Hard-coded /, "").replace(/ committed in the diff$/, "") });
  }
  return found;
}

/** Checks a diff before it is sent (client) and before it is stored (API). */
export function checkLocalDiff(diff: string): LocalDiffCheck {
  const refuse = (code: LocalDiffErrorCode, message: string, secrets?: LocalDiffSecret[]): LocalDiffCheck =>
    ({ ok: false, code, message, ...(secrets ? { secrets } : {}) });
  if (diff.trim() === "") return refuse("empty_diff", "There are no changes to review.");
  if (new TextEncoder().encode(diff).length > LOCAL_DIFF_MAX_BYTES) {
    return refuse("too_large", `The diff is larger than ${LOCAL_DIFF_MAX_BYTES / 1024} KB. Review fewer files at a time.`);
  }
  if (!diff.startsWith("diff --git ")) return refuse("invalid_diff", "Expected the output of `git diff`.");
  const files = parseLocalDiff(diff);
  if (files.length > LOCAL_DIFF_MAX_FILES) return refuse("too_large", `The diff changes more than ${LOCAL_DIFF_MAX_FILES} files.`);
  if (files.some(file => !isSafeRepoPath(file.oldPath) || !isSafeRepoPath(file.newPath))) {
    return refuse("invalid_path", "The diff names a path outside the repository.");
  }
  if (new Set(files.map(diffFilePath)).size !== files.length) return refuse("invalid_diff", "The diff lists the same file twice.");
  if (!files.every(isComplete)) return refuse("invalid_diff", "The diff is cut short: a hunk has fewer or more lines than its header says.");
  const secrets = outgoingSecrets(files);
  if (secrets.length > 0) return refuse("secrets_detected", "The diff may contain credentials.", secrets);
  if (files.every(file => classifyDiffFile(file))) return refuse("nothing_to_review", "Only binary, generated or empty files changed.");
  return { ok: true, files };
}

const withoutMark = (text: string) => text.replace(/^\uFEFF/, "");

/**
 * The file as the diff leaves it, or `null` when `base` is not the text the diff was taken from. `base` is `null` for a
 * new file. Line endings are normalized to LF, as `parseUnifiedDiff` does, and a byte order mark is dropped: the text
 * read from GitHub has none, while a diff keeps it on the first line.
 */
export function applyFileDiff(base: string | null, file: DiffFile): string | null {
  if (file.status === "added") return withoutMark(file.hunks.flatMap(h => h.lines.map(l => l.content)).join("\n")) + (file.hunks.length > 0 ? "\n" : "");
  if (base === null || file.isBinary) return null;
  const lines = withoutMark(base).replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let at = 0;
  for (const hunk of file.hunks) {
    // A hunk without old lines inserts after `oldStart`.
    const start = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
    if (start < at || start > lines.length) return null;
    out.push(...lines.slice(at, start));
    at = start;
    for (const line of hunk.lines) {
      const content = line.oldLine === 1 || line.newLine === 1 ? withoutMark(line.content) : line.content;
      if (line.kind === "add") {
        out.push(content);
        continue;
      }
      if (lines[at] !== content) return null;
      if (line.kind === "context") out.push(content);
      at += 1;
    }
  }
  out.push(...lines.slice(at));
  return out.join("\n");
}
