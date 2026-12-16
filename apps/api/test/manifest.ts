import { parseUnifiedDiff, diffFilePath } from "@freecorps/prunae-core";
export function manifest(text: string) {
  return parseUnifiedDiff(text).map(f => ({filename: diffFilePath(f), status: f.status === "deleted" ? "removed" : f.status, previous_filename: f.status === "renamed" ? f.oldPath : null, additions: f.additions, deletions: f.deletions, changes: f.additions + f.deletions}));
}
