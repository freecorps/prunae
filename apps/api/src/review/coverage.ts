import { parseUnifiedDiff, classifyDiffFile, diffFilePath, type DiffFile, type FilterOptions } from "@freecorps/prunae-core";
import type { PullRequestFile } from "../github/types.ts";

const EMPTY_GIT_BLOB = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

/** GitHub may zero all three counts when it omits text, including deleted files. */
function metadataOnly(f: PullRequestFile, baseBlobs?: ReadonlyMap<string, string>): boolean {
  return f.changes === 0 && f.additions === 0 && f.deletions === 0 &&
    (f.status === "unchanged" || (f.status === "added" && f.sha === EMPTY_GIT_BLOB) ||
      (f.status === "renamed" && !!f.previousFilename && !!f.sha && baseBlobs?.get(f.previousFilename) === f.sha));
}

/** Compare like intervals only. An omitted patch can still have a complete unified diff. */
export function reconcileCoverage(files: DiffFile[], expected: PullRequestFile[] | null, count: number, filter: FilterOptions = {}) {
  const parsed = new Map(files.map(f => [diffFilePath(f), f]));
  const missing = new Set<string>();
  let unknown = !expected || expected.length !== count;
  for (const entry of expected ?? []) {
    const file = parsed.get(entry.filename);
    if (metadataOnly(entry)) continue;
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

/** Rebuild GitHub's refused diff from /pulls/:number/files. Never synthesize missing hunks.
 * Only metadata-only changes such as pure renames can use a header alone.
 * Bound the workerd parse, even for thousands of individually large patches. */
export function manifestDiff(entries: readonly PullRequestFile[], baseBlobs?: ReadonlyMap<string, string>): string {
  const sections: string[] = [];
  let remaining = 4 * 1024 * 1024;
  let lines = 80_000;
  const encode = new TextEncoder();
  for (const f of entries) {
    const old = f.previousFilename ?? f.filename;
    const a = JSON.stringify("a/" + old);
    const b = JSON.stringify("b/" + f.filename);
    const rename = f.status === "renamed" ? "rename from " + JSON.stringify(old) + "\nrename to " + JSON.stringify(f.filename) + "\n" : "";
    const header = "diff --git " + a + " " + b + "\n" + rename +
      "--- " + (f.status === "added" ? "/dev/null" : a) + "\n+++ " + (f.status === "removed" ? "/dev/null" : b) + "\n";
    const patch = f.patch;
    if ((!patch || (!f.additions && !f.deletions)) && !metadataOnly(f, baseBlobs)) continue;
    if (patch && (!patch.startsWith("@@ ") || /^diff --git /m.test(patch))) continue;
    const section = header + (patch ? patch + (patch.endsWith("\n") ? "" : "\n") : "");
    if (section.length > remaining) continue;
    const bytes = encode.encode(section).length;
    const count = section.split("\n").length;
    if (bytes > remaining || count > lines) continue;
    const [file] = parseUnifiedDiff(section);
    if (!file || (patch && !file.hunks.length) || diffFilePath(file) !== f.filename || file.additions !== f.additions || file.deletions !== f.deletions ||
        file.hunks.some(h => h.lines.filter(l => l.kind !== "add").length !== h.oldCount ||
          h.lines.filter(l => l.kind !== "del").length !== h.newCount)) continue;
    remaining -= bytes;
    lines -= count;
    sections.push(section);
  }
  return sections.join("");
}
