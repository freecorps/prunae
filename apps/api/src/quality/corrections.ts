import { diffFilePath, isTestPath, type DiffFile, type DiffLine } from "@freecorps/prunae-core";
import { isCommentLine } from "../review/commentLine.ts";

/** Explicit commit links only. These nominate a review for human labelling and never assert a defect. */
export function correctionLink(message: string, sha: string) {
  if (!/^[a-f0-9]{40}$/i.test(sha)) return null;
  const match = /^(This reverts commit |(?:Hotfix|Fixes|Reverts):[ \t]+)([0-9a-f]{40})(?:[.,]?|, reversing.*)[ \t]*$/im.exec(message.slice(0, 8192));
  if (!match || !match[1] || !match[2] || match[2].toLowerCase() === sha.toLowerCase()) return null;
  return { original: match[2].toLowerCase(), sha: sha.toLowerCase(), kind: /revert/i.test(match[1]) ? "revert" as const : "fix" as const };
}

export interface CorrectionRef {
  sha: string;
  /** Head of the push that brought it, unless that head is a correction of its own. A merge commit and the commits it merges tell the same correction. */
  push?: string;
}

/** Whether two leads are one correction, told by a pull request and again by its own commits. */
export function isSameCorrection(a: CorrectionRef, b: CorrectionRef): boolean {
  return a.sha === b.sha || a.sha === b.push || b.sha === a.push;
}

/** Shorter lines (`return;`, `} else {`) are everywhere and identify nothing. */
const MIN_LINE_CHARS = 8;

/** Whether a line can be recognized in a later diff. `before` holds the lines above it. */
export function isTellingLine(path: string, line: string, before: readonly string[]): boolean {
  return line.replace(/\s/g, "").length >= MIN_LINE_CHARS && /[\p{L}\p{N}]/u.test(line) && !isCommentLine(path, line, before);
}

/** Longest block offered as one choice: a longer one is split, so a memory always points at a readable excerpt. */
export const MAX_CHANGE_LINES = 20;

/** Consecutive lines a correction added (head coordinates) or removed (parent coordinates). */
export interface CorrectionChange {
  path: string;
  change: "added" | "removed";
  line: number;
  endLine: number;
  code: string;
}

/**
 * The blocks of implementation code a correction changed. Tests and comments prove no protection, and a block with only
 * short lines could never be recognized when it is undone.
 */
export function correctionChanges(files: readonly DiffFile[]): CorrectionChange[] {
  const changes: CorrectionChange[] = [];
  for (const file of files) {
    const path = diffFilePath(file);
    if (isTestPath(path)) continue;
    for (const hunk of file.hunks) {
      let block: DiffLine[] = [];
      const flush = () => {
        const lines = block;
        block = [];
        const first = lines[0];
        if (!first) return;
        const added = first.kind === "add";
        const at = (line: DiffLine) => (added ? line.newLine : line.oldLine) ?? 0;
        const before = hunk.lines.slice(0, hunk.lines.indexOf(first)).filter(l => l.kind !== (added ? "del" : "add")).map(l => l.content);
        const code = lines.some((line, i) => isTellingLine(path, line.content, [...before, ...lines.slice(0, i).map(l => l.content)]));
        if (!code) return;
        changes.push({ path, change: added ? "added" : "removed", line: at(first), endLine: at(lines[lines.length - 1] ?? first),
          code: lines.map(l => l.content).join("\n") });
      };
      for (const line of hunk.lines) {
        if (block.length === MAX_CHANGE_LINES || (block[0] && block[0].kind !== line.kind)) flush();
        if (line.kind !== "context") block.push(line);
      }
      flush();
    }
  }
  return changes;
}

/** Test files a correction added or changed. */
export function correctionTests(files: readonly DiffFile[]): string[] {
  return files.filter(file => file.status !== "deleted" && isTestPath(file.newPath)).map(file => file.newPath);
}
