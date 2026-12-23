import { expect, it } from "vitest";
import { parseUnifiedDiff } from "@freecorps/prunae-core";
import { reconcileCoverage } from "../src/review/coverage.ts";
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
    { ...file, filename: "a.png" }, { ...file, filename: "x.ts", status: "renamed", changes: 0 }], 4).missing).toEqual(["a.ts", "b.ts"]);
  expect(parsePrunaeMention("@prunae review-rest")).toEqual({ kind: "review", rest: true });
  expect(parsePrunaeMention("@prunae review")).toEqual({ kind: "review" });
});
