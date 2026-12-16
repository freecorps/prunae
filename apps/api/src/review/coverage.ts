import { classifyDiffFile, diffFilePath, type DiffFile, type FilterOptions } from "@freecorps/prunae-core";
import type { PullRequestFile } from "../github/types.ts";

/** Compare like intervals only. An omitted patch can still have a complete unified diff. */
export function reconcileCoverage(files: DiffFile[], expected: PullRequestFile[] | null, count: number, filter: FilterOptions = {}) {
  const parsed = new Map(files.map(f => [diffFilePath(f), f]));
  const missing = new Set<string>();
  let unknown = !expected || expected.length !== count;
  for (const entry of expected ?? []) {
    const file = parsed.get(entry.filename);
    if (entry.changes === 0 && (entry.status === "renamed" || entry.status === "unchanged" || file)) continue;
    const candidate = file ?? {
      oldPath: entry.previousFilename ?? entry.filename, newPath: entry.filename,
      status: entry.status === "removed" ? "deleted" : "modified",
      additions: 0, deletions: 0, hunks: [], isBinary: false,
    } satisfies DiffFile;
    // Run path filters even when GitHub supplied no hunks.
    const reason = classifyDiffFile(candidate, filter, false);
    if (reason) continue;
    if (!file || file.additions !== entry.additions || file.deletions !== entry.deletions) missing.add(entry.filename);
  }
  const listed = new Set(expected?.map(e => e.filename));
  if (listed.size !== count || files.some(f => !listed.has(diffFilePath(f)))) unknown = true;
  return { missing: [...missing], unknown, count: new Set([...listed, ...parsed.keys()]).size };
}
