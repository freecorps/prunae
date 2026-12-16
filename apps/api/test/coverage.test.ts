import { expect, it } from "vitest";
import { parseUnifiedDiff } from "@freecorps/prunae-core";
import { reconcileCoverage } from "../src/review/coverage.ts";
import { parsePrunaeMention } from "../src/github/mentions.ts";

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
