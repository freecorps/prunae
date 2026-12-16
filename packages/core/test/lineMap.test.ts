import { describe, expect, it } from "vitest";
import { buildDiffLineIndex, buildFileLineIndex, isCommentable, lookupFile, mapCommentLocation, parseUnifiedDiff } from "../src/index.ts";

// Two hunks in src/auth.ts:
//   hunk 0: RIGHT 10..13, LEFT 10..12
//   hunk 1: RIGHT 41..43, LEFT 40..43 (one deletion, no addition)
const DIFF = [
  "diff --git a/src/auth.ts b/src/auth.ts",
  "--- a/src/auth.ts",
  "+++ b/src/auth.ts",
  "@@ -10,3 +10,4 @@ export function check() {",
  " const ok = verify();",
  "-if (!ok) return false;",
  "+if (!ok) throw new Error('unauthorized');",
  "+logAccess();",
  " return true;",
  "@@ -40,4 +41,3 @@ export function other() {",
  " a();",
  "-b();",
  " c();",
  " d();",
  "diff --git a/src/old-name.ts b/src/new-name.ts",
  "similarity index 80%",
  "rename from src/old-name.ts",
  "rename to src/new-name.ts",
  "--- a/src/old-name.ts",
  "+++ b/src/new-name.ts",
  "@@ -1,2 +1,2 @@",
  " export const x = 1;",
  "-export const y = 2;",
  "+export const y = 3;",
  "diff --git a/src/gone.ts b/src/gone.ts",
  "deleted file mode 100644",
  "--- a/src/gone.ts",
  "+++ /dev/null",
  "@@ -1,3 +0,0 @@",
  "-one",
  "-two",
  "-three",
  "diff --git a/img.png b/img.png",
  "Binary files a/img.png and b/img.png differ",
  "diff --git a/src/fresh.ts b/src/fresh.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/src/fresh.ts",
  "@@ -0,0 +1,2 @@",
  "+export const a = 1;",
  "+export const b = 2;",
].join("\n");

const files = parseUnifiedDiff(DIFF);
const index = buildDiffLineIndex(files);

describe("buildFileLineIndex", () => {
  it("records contiguous commentable intervals per side and hunk", () => {
    const auth = buildFileLineIndex(files[0]!);
    expect(auth.right).toEqual([
      { hunkIndex: 0, start: 10, end: 13 },
      { hunkIndex: 1, start: 41, end: 43 },
    ]);
    expect(auth.left).toEqual([
      { hunkIndex: 0, start: 10, end: 12 },
      { hunkIndex: 1, start: 40, end: 43 },
    ]);
  });

  it("gives deleted files LEFT lines only, new files RIGHT lines only, and binaries nothing", () => {
    expect(lookupFile(index, "src/gone.ts")).toMatchObject({ right: [], left: [{ start: 1, end: 3 }] });
    expect(lookupFile(index, "src/fresh.ts")).toMatchObject({ right: [{ start: 1, end: 2 }], left: [] });
    expect(lookupFile(index, "img.png")).toMatchObject({ right: [], left: [] });
  });

  it("resolves renamed files by old path and tolerates a/ b/ ./ prefixes", () => {
    expect(lookupFile(index, "src/old-name.ts")?.path).toBe("src/new-name.ts");
    expect(lookupFile(index, "b/src/auth.ts")?.path).toBe("src/auth.ts");
    expect(lookupFile(index, "./src/auth.ts")?.path).toBe("src/auth.ts");
    expect(lookupFile(index, "src/missing.ts")).toBeUndefined();
  });
});

describe("isCommentable", () => {
  it("accepts added and context lines on RIGHT and rejects lines outside hunks", () => {
    expect(isCommentable(index, "src/auth.ts", 10)).toBe(true); // context
    expect(isCommentable(index, "src/auth.ts", 11)).toBe(true); // added
    expect(isCommentable(index, "src/auth.ts", 13)).toBe(true);
    expect(isCommentable(index, "src/auth.ts", 14)).toBe(false);
    expect(isCommentable(index, "src/auth.ts", 9)).toBe(false);
    expect(isCommentable(index, "src/auth.ts", 40)).toBe(false);
    expect(isCommentable(index, "src/auth.ts", 41)).toBe(true);
  });

  it("checks LEFT against base line numbers", () => {
    expect(isCommentable(index, "src/auth.ts", 41, "LEFT")).toBe(true); // deleted b()
    expect(isCommentable(index, "src/auth.ts", 13, "LEFT")).toBe(false);
  });

  it("rejects unknown paths and invalid lines", () => {
    expect(isCommentable(index, "nope.ts", 1)).toBe(false);
    expect(isCommentable(index, "src/auth.ts", 0)).toBe(false);
    expect(isCommentable(index, "src/auth.ts", 10.5)).toBe(false);
  });
});

describe("mapCommentLocation", () => {
  it("returns exact single-line locations without startLine", () => {
    const res = mapCommentLocation(index, { path: "src/auth.ts", line: 12 });
    expect(res).toEqual({ status: "exact", path: "src/auth.ts", side: "RIGHT", line: 12, hunkIndex: 0 });
    expect(res).not.toHaveProperty("startLine");
  });

  it("returns exact multi-line ranges with startLine and line as the range end", () => {
    expect(mapCommentLocation(index, { path: "src/auth.ts", line: 10, endLine: 13 })).toEqual({
      status: "exact",
      path: "src/auth.ts",
      side: "RIGHT",
      line: 13,
      startLine: 10,
      hunkIndex: 0,
    });
  });

  it("normalises reversed ranges", () => {
    expect(mapCommentLocation(index, { path: "src/auth.ts", line: 13, endLine: 11 })).toMatchObject({
      status: "exact",
      startLine: 11,
      line: 13,
    });
  });

  it("collapses a one-line range to a single-line comment", () => {
    const res = mapCommentLocation(index, { path: "src/auth.ts", line: 11, endLine: 11 });
    expect(res).toMatchObject({ status: "exact", line: 11 });
    expect(res).not.toHaveProperty("startLine");
  });

  it("snaps a line just past a hunk to its edge within tolerance", () => {
    expect(mapCommentLocation(index, { path: "src/auth.ts", line: 15 })).toEqual({
      status: "snapped",
      requested: { line: 15 },
      distance: 2,
      path: "src/auth.ts",
      side: "RIGHT",
      line: 13,
      hunkIndex: 0,
    });
    expect(mapCommentLocation(index, { path: "src/auth.ts", line: 38 })).toMatchObject({ status: "snapped", line: 41, distance: 3, hunkIndex: 1 });
  });

  it("reports unmapped outside tolerance, and respects a custom or zero tolerance", () => {
    expect(mapCommentLocation(index, { path: "src/auth.ts", line: 25 })).toEqual({
      status: "unmapped",
      path: "src/auth.ts",
      side: "RIGHT",
      reason: "outside_diff",
    });
    expect(mapCommentLocation(index, { path: "src/auth.ts", line: 25 }, { tolerance: 12 })).toMatchObject({ status: "snapped", line: 13 });
    expect(mapCommentLocation(index, { path: "src/auth.ts", line: 14 }, { tolerance: 0 })).toMatchObject({ status: "unmapped", reason: "outside_diff" });
  });

  it("breaks snapping ties toward the earlier line", () => {
    // Line 27 is 14 away from 13 (hunk 0 end) and 14 away from 41 (hunk 1 start).
    expect(mapCommentLocation(index, { path: "src/auth.ts", line: 27 }, { tolerance: 20 })).toMatchObject({ line: 13, hunkIndex: 0 });
  });

  it("clamps a range that runs past a hunk edge", () => {
    expect(mapCommentLocation(index, { path: "src/auth.ts", line: 8, endLine: 12 })).toEqual({
      status: "snapped",
      requested: { line: 8, endLine: 12 },
      distance: 2,
      path: "src/auth.ts",
      side: "RIGHT",
      line: 12,
      startLine: 10,
      hunkIndex: 0,
    });
  });

  it("clamps a range spanning two hunks to the one it overlaps most, since GitHub rejects cross-hunk ranges", () => {
    // 12..42 overlaps hunk 0 on 12..13 (2 lines) and hunk 1 on 41..42 (2 lines): tie goes to the earlier hunk.
    expect(mapCommentLocation(index, { path: "src/auth.ts", line: 12, endLine: 42 })).toMatchObject({
      status: "snapped",
      startLine: 12,
      line: 13,
      hunkIndex: 0,
    });
    // 13..43 overlaps hunk 1 more.
    expect(mapCommentLocation(index, { path: "src/auth.ts", line: 13, endLine: 43 })).toMatchObject({
      status: "snapped",
      startLine: 41,
      line: 43,
      hunkIndex: 1,
    });
  });

  it("snaps a range that misses every hunk to the nearest edge as a single line", () => {
    const res = mapCommentLocation(index, { path: "src/auth.ts", line: 15, endLine: 16 });
    expect(res).toMatchObject({ status: "snapped", line: 13, distance: 2, requested: { line: 15, endLine: 16 } });
    expect(res).not.toHaveProperty("startLine");
  });

  it("maps LEFT-side coordinates when asked", () => {
    expect(mapCommentLocation(index, { path: "src/auth.ts", line: 41, side: "LEFT" })).toMatchObject({ status: "exact", side: "LEFT", line: 41, hunkIndex: 1 });
  });

  it("defaults deleted files to LEFT and rejects RIGHT on them", () => {
    expect(mapCommentLocation(index, { path: "src/gone.ts", line: 2 })).toMatchObject({ status: "exact", side: "LEFT", line: 2 });
    expect(mapCommentLocation(index, { path: "src/gone.ts", line: 2, side: "RIGHT" })).toEqual({
      status: "unmapped",
      path: "src/gone.ts",
      side: "RIGHT",
      reason: "no_lines_on_side",
    });
  });

  it("maps renamed files under their new path even when cited by the old one", () => {
    expect(mapCommentLocation(index, { path: "src/old-name.ts", line: 2 })).toMatchObject({ status: "exact", path: "src/new-name.ts", line: 2 });
  });

  it("reports unknown paths, binaries and invalid lines as unmapped", () => {
    expect(mapCommentLocation(index, { path: "src/missing.ts", line: 1 })).toMatchObject({ status: "unmapped", reason: "unknown_path", path: "src/missing.ts" });
    expect(mapCommentLocation(index, { path: "img.png", line: 1 })).toMatchObject({ status: "unmapped", reason: "no_lines_on_side" });
    expect(mapCommentLocation(index, { path: "src/auth.ts", line: 0 })).toMatchObject({ status: "unmapped", reason: "invalid_line" });
    expect(mapCommentLocation(index, { path: "src/auth.ts", line: 11, endLine: -1 })).toMatchObject({ status: "unmapped", reason: "invalid_line" });
    expect(mapCommentLocation(index, { path: "src/auth.ts", line: Number.NaN })).toMatchObject({ status: "unmapped", reason: "invalid_line" });
  });

  it("maps lines of a brand-new file and snaps past its end", () => {
    expect(mapCommentLocation(index, { path: "src/fresh.ts", line: 1, endLine: 2 })).toMatchObject({ status: "exact", startLine: 1, line: 2 });
    expect(mapCommentLocation(index, { path: "src/fresh.ts", line: 4 })).toMatchObject({ status: "snapped", line: 2, distance: 2 });
  });
});
