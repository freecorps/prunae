import { expect, it } from "vitest";
import { parseUnifiedDiff } from "@freecorps/prunae-core";
import { manifestDiff, reconcileCoverage } from "../src/review/coverage.ts";
import { parsePrunaeMention } from "../src/github/mentions.ts";

it("matches Git paths with spaces and quoted UTF-8 bytes to the PR manifest", () => {
  const files = parseUnifiedDiff([
    "diff --git a/my file.ts b/my file.ts",
    "--- a/my file.ts\t",
    "+++ b/my file.ts\t",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    'diff --git "a/a\\303\\247\\303\\243o.ts" "b/a\\303\\247\\303\\243o.ts"',
    '--- "a/a\\303\\247\\303\\243o.ts"',
    '+++ "b/a\\303\\247\\303\\243o.ts"',
    "@@ -1 +1 @@",
    "-old",
    "+new",
  ].join("\n"));
  const expected = ["my file.ts", "ação.ts"].map(filename => ({
    filename, status: "modified" as const, changes: 2, additions: 1, deletions: 1,
    patch: null, sha: null, previousFilename: null,
  }));
  expect(reconcileCoverage(files, expected, 2)).toEqual({ missing: [], unknown: false, count: 2 });
});

it("tracks partial text separately from unknown scope, binary files and renames", () => {
  const files = parseUnifiedDiff("diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n");
  const file = { filename: "a.ts", status: "modified" as const, changes: 2, additions: 1, deletions: 1, patch: null, sha: null, previousFilename: null };
  expect(reconcileCoverage(files, [file], 1)).toEqual({ missing: [], unknown: false, count: 1 });
  expect(reconcileCoverage(files, [file], 2).unknown).toBe(true);
  expect(reconcileCoverage(files, [{ ...file, additions: 2 }, { ...file, filename: "b.ts" },
    { ...file, filename: "a.png" }, { ...file, filename: "x.ts", status: "renamed", changes: 0, additions: 0, deletions: 0 }], 4).missing).toEqual(["a.ts", "b.ts", "x.ts"]);
  expect(parsePrunaeMention("@prunae review-rest")).toEqual({ kind: "review", rest: true });
  expect(parsePrunaeMention("@prunae review")).toEqual({ kind: "review" });
});

it("keeps omitted zero-count patches pending unless the manifest proves there is no text to review", () => {
  const zero = { status: "modified" as const, changes: 0, additions: 0, deletions: 0, patch: null, sha: null, previousFilename: null };
  const entries = [
    { ...zero, filename: "deleted.go", status: "removed" as const },
    { ...zero, filename: "modified.go" },
    { ...zero, filename: "new.go", status: "added" as const },
    { ...zero, filename: "unknown.pb" },
    { ...zero, filename: "image.png" },
    { ...zero, filename: "renamed.go", status: "renamed" as const, previousFilename: "old.go" },
    { ...zero, filename: "empty.go", status: "added" as const, sha: "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391" },
    { ...zero, filename: "same.go", status: "unchanged" as const },
  ];
  const files = parseUnifiedDiff(manifestDiff(entries));
  expect(files.map(f => f.newPath)).toEqual(["empty.go", "same.go"]);
  expect(reconcileCoverage(files, entries, entries.length)).toEqual({
    count: entries.length, unknown: false, missing: ["deleted.go", "modified.go", "new.go", "unknown.pb", "renamed.go"],
  });
});

it("accepts only renames whose previous path has the same blob at the merge base", () => {
  const rename = { filename: "new.ts", previousFilename: "old.ts", status: "renamed" as const,
    changes: 0, additions: 0, deletions: 0, patch: null, sha: "head-blob" };
  for (const blobs of [undefined, new Map([["new.ts", "head-blob"]]), new Map([["old.ts", "other-blob"]])]) {
    const files = parseUnifiedDiff(manifestDiff([rename], blobs));
    expect(files).toEqual([]);
    expect(reconcileCoverage(files, [rename], 1).missing).toEqual(["new.ts"]);
  }
  const files = parseUnifiedDiff(manifestDiff([rename], new Map([["old.ts", "head-blob"]])));
  expect(files[0]).toMatchObject({ oldPath: "old.ts", newPath: "new.ts", status: "renamed" });
  expect(reconcileCoverage(files, [rename], 1).missing).toEqual([]);
});

it("rebuilds paginated GitHub patches with exact paths and reports missing or cut patches", () => {
  const file = { filename: "a.ts", status: "modified" as const, changes: 2, additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-a\n+b", sha: null, previousFilename: null };
  const entries = [
    ...Array.from({ length: 350 }, (_, i) => ({ ...file, filename: "folder " + i + "/a.ts" })),
    { ...file, filename: 'ação "x".ts', previousFilename: "old.ts", status: "renamed" as const },
    { ...file, filename: "gone.ts", status: "removed" as const, additions: 0, changes: 1, patch: "@@ -1 +0,0 @@\n-a" },
    { ...file, filename: "new.ts", status: "added" as const, deletions: 0, changes: 1, patch: "@@ -0,0 +1 @@\n+b" },
    { ...file, filename: "missing.ts", patch: null },
    { ...file, filename: "short.ts", patch: "@@ -1,2 +1,2 @@\n-a\n+b" },
  ];
  const files = parseUnifiedDiff(manifestDiff(entries));
  expect(files).toHaveLength(353);
  expect(files[350]).toMatchObject({ status: "renamed", oldPath: "old.ts", newPath: 'ação "x".ts' });
  expect(files[351]?.status).toBe("deleted");
  expect(files[352]?.status).toBe("added");
  expect(reconcileCoverage(files, entries, entries.length)).toEqual({ count: 355, unknown: false, missing: ["missing.ts", "short.ts"] });
  expect(reconcileCoverage(files, entries, 4000).unknown).toBe(true);
});
