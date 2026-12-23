/**
 * Follow-up rounds after the base branch was merged into the pull request: the commits since the last reviewed head
 * then carry the base branch's changes as well. Only what is also part of the pull request's own diff is the author's.
 */
import { diffFilePath, parseUnifiedDiff, type DiffFile, type DiffHunk } from "@freecorps/prunae-core";

/** Head-side spans `[from, to]` a hunk changes; a deletion sits between the two head lines around it. */
function changedSpans(hunk: DiffHunk): [number, number][] {
  const spans: [number, number][] = [];
  let next = hunk.newStart;
  for (const line of hunk.lines) {
    if (line.kind === "context") next = (line.newLine ?? next) + 1;
    else if (line.kind === "add") {
      const at = line.newLine ?? next;
      spans.push([at, at]);
      next = at + 1;
    } else spans.push([next - 1, next]);
  }
  return spans;
}

const overlap = (a: readonly [number, number][], b: readonly [number, number][]) => a.some(([from, to]) => b.some(([f, t]) => from <= t && f <= to));

/**
 * `delta` (last reviewed head to new head) without the hunks and files that `own` (the pull request's diff at the new
 * head) does not change. Both diffs share the new side, so hunks are matched by head lines. Kept hunks stay as they
 * are, line numbers included.
 */
export function restrictDelta(delta: string, own: string): string {
  const ownFiles = new Map<string, DiffFile>(parseUnifiedDiff(own).map((file) => [diffFilePath(file), file]));
  const deltaPaths = new Set(parseUnifiedDiff(delta).map(diffFilePath));
  // A file the base branch renamed and the pull request then deleted is gone under its old path in `delta` and under
  // its new one in `own`. The two cannot be paired, so deletions stay in whenever the pull request has such a file.
  const deletedElsewhere = [...ownFiles].some(([path, file]) => file.status === "deleted" && !deltaPaths.has(path));
  let diff = "";
  for (const section of delta.split(/^(?=diff --git )/m)) {
    const file = parseUnifiedDiff(section)[0];
    if (!file) continue;
    const mine = ownFiles.get(diffFilePath(file));
    if (!mine) {
      if (file.status === "deleted" && deletedElsewhere) diff += section;
      continue;
    }
    // Nothing to compare line by line (a pure rename, a binary or a mode change, a patch GitHub left out): keep it.
    if (file.hunks.length === 0 || mine.hunks.length === 0) {
      diff += section;
      continue;
    }
    const spans = mine.hunks.flatMap(changedSpans);
    const [header = "", ...hunks] = section.split(/^(?=@@ )/m);
    const kept = hunks.filter((_, i) => overlap(changedSpans(file.hunks[i] as DiffHunk), spans));
    if (kept.length === 0) continue;
    diff += header + kept.join("");
  }
  return diff;
}
