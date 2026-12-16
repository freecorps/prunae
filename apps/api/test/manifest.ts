import { parseUnifiedDiff, diffFilePath } from "@freecorps/prunae-core";
export function manifest(text: string) {
  return parseUnifiedDiff(text).map(f => ({filename: diffFilePath(f), status: "modified", additions: f.additions, deletions: f.deletions, changes: f.additions + f.deletions}));
}
