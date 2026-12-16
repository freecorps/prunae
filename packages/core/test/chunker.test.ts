import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_PART_TOKENS,
  buildDiffLineIndex,
  chunkDiffFiles,
  estimateTokens,
  formatDiffFile,
  formatHunk,
  isCommentable,
  parseUnifiedDiff,
  renderReviewPart,
  splitHunk,
} from "../src/index.ts";
import type { DiffFile, DiffLine, ReviewPart } from "../src/index.ts";
import { addedLinesFile, multiHunkFile, newFile } from "./helpers.ts";

/** Every (path, kind, oldLine, newLine, content) line across all parts, in part order. */
function linesIn(parts: ReviewPart[]): string[] {
  return parts.flatMap((p) =>
    p.files.flatMap((f) => f.hunks.flatMap((h) => h.lines.map((l) => `${f.path}|${l.kind}|${l.oldLine}|${l.newLine}|${l.content}`))),
  );
}

function linesOf(files: DiffFile[]): string[] {
  return files.flatMap((f) =>
    f.hunks.flatMap((h) => h.lines.map((l: DiffLine) => `${f.status === "deleted" ? f.oldPath : f.newPath}|${l.kind}|${l.oldLine}|${l.newLine}|${l.content}`)),
  );
}

describe("estimateTokens", () => {
  it("is deterministic and zero for empty text", () => {
    expect(estimateTokens("")).toBe(0);
    const text = "export function add(a: number, b: number) {\n  return a + b;\n}\n";
    expect(estimateTokens(text)).toBe(estimateTokens(text));
  });

  it("counts identifiers, punctuation, whitespace and non-ASCII text", () => {
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
    expect(estimateTokens("===")).toBe(2);
    expect(estimateTokens("\n\n")).toBe(2);
    expect(estimateTokens("        ")).toBe(2);
    expect(estimateTokens("日本語")).toBe(3);
    expect(estimateTokens("🚀")).toBe(2);
  });

  it("lands in a realistic range for source code (roughly 3 to 5 characters per token)", () => {
    const code = Array.from({ length: 50 }, (_, i) => `  const result${i} = await client.fetchUser({ id: user${i}.id, includeRoles: true });`).join("\n");
    const ratio = code.length / estimateTokens(code);
    expect(ratio).toBeGreaterThan(2.5);
    expect(ratio).toBeLessThan(5);
  });

  it("is subadditive across newline-terminated pieces", () => {
    const a = "const x = 1;   \n";
    const b = "    return x;\n";
    expect(estimateTokens(a + b)).toBeLessThanOrEqual(estimateTokens(a) + estimateTokens(b));
  });
});

describe("formatHunk / formatDiffFile", () => {
  const [file] = parseUnifiedDiff(
    [
      "diff --git a/src/auth.ts b/src/auth.ts",
      "--- a/src/auth.ts",
      "+++ b/src/auth.ts",
      "@@ -9,3 +9,4 @@ export function check() {",
      " const ok = verify();",
      "-if (!ok) return false;",
      "+if (!ok) throw new Error('unauthorized');",
      "+logAccess();",
      " return true;",
    ].join("\n"),
  );

  it("prints base and head line numbers in aligned columns", () => {
    expect(formatHunk(file!.hunks[0]!)).toBe(
      [
        "@@ -9,3 +9,4 @@ export function check() {",
        " 9  9  const ok = verify();",
        "10    -if (!ok) return false;",
        "   10 +if (!ok) throw new Error('unauthorized');",
        "   11 +logAccess();",
        "11 12  return true;",
        "",
      ].join("\n"),
    );
  });

  it("prefixes a header with status, counts, renames and segments", () => {
    expect(formatDiffFile(file!).split("\n")[0]).toBe("### src/auth.ts (modified, +2 -1)");
    const renamed: DiffFile = { ...file!, status: "renamed", oldPath: "src/old.ts" };
    expect(formatDiffFile(renamed, [], { index: 1, count: 3 })).toBe("### src/auth.ts (renamed from src/old.ts, +2 -1) [segment 2/3]\n");
  });
});

describe("splitHunk", () => {
  it("returns the hunk untouched when it fits", () => {
    const hunk = newFile("a.ts", 5).hunks[0]!;
    expect(splitHunk(hunk, 10_000)).toEqual([hunk]);
  });

  it("splits at line boundaries with faithful headers and no lost lines", () => {
    const [file] = parseUnifiedDiff(
      [
        "diff --git a/m.ts b/m.ts",
        "--- a/m.ts",
        "+++ b/m.ts",
        "@@ -100,6 +100,7 @@ class M {",
        ...Array.from({ length: 4 }, (_, i) => ` keep${i}()`),
        "-removed()",
        "+addedOne()",
        "+addedTwo()",
        " tail()",
      ].join("\n"),
    );
    const hunk = file!.hunks[0]!;
    const budget = estimateTokens(formatHunk({ ...hunk, lines: hunk.lines.slice(0, 3) }));
    const pieces = splitHunk(hunk, budget);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.flatMap((p) => p.lines)).toEqual(hunk.lines);
    for (const piece of pieces) {
      expect(estimateTokens(formatHunk(piece))).toBeLessThanOrEqual(budget);
      expect(piece.header).toBe(`@@ -${piece.oldStart},${piece.oldCount} +${piece.newStart},${piece.newCount} @@ class M {`);
      const firstOld = piece.lines.find((l) => l.oldLine !== null)?.oldLine;
      const firstNew = piece.lines.find((l) => l.newLine !== null)?.newLine;
      if (firstOld !== undefined && firstOld !== null) expect(piece.oldStart).toBe(firstOld);
      if (firstNew !== undefined && firstNew !== null) expect(piece.newStart).toBe(firstNew);
      expect(piece.oldCount).toBe(piece.lines.filter((l) => l.kind !== "add").length);
      expect(piece.newCount).toBe(piece.lines.filter((l) => l.kind !== "del").length);
    }
  });

  it("uses the unified-diff zero-count convention for pieces with no base lines", () => {
    const hunk = newFile("n.ts", 40).hunks[0]!;
    const pieces = splitHunk(hunk, 200);
    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) {
      expect(piece.oldCount).toBe(0);
      expect(piece.oldStart).toBe(0);
      expect(piece.header.startsWith("@@ -0,0 +")).toBe(true);
    }
    expect(pieces[1]!.newStart).toBe(pieces[0]!.newStart + pieces[0]!.newCount);
  });

  it("puts a single line larger than the budget in a piece of its own", () => {
    const hunk = newFile("huge.ts", 3, (i) => (i === 1 ? "x".repeat(4_000) : `small${i}`)).hunks[0]!;
    const pieces = splitHunk(hunk, 100);
    expect(pieces.map((p) => p.lines.length)).toEqual([1, 1, 1]);
  });
});

describe("chunkDiffFiles", () => {
  it("defaults to a 24k token budget and keeps a small PR in one part", () => {
    expect(DEFAULT_MAX_PART_TOKENS).toBe(24_000);
    const files = [addedLinesFile("src/a.ts", 10, 3), addedLinesFile("src/b.ts", 10, 3)];
    const parts = chunkDiffFiles(files);
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ index: 0, directories: ["src"], overBudget: false });
    expect(parts[0]!.files.map((f) => f.path)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(parts[0]!.files[0]).not.toHaveProperty("segment");
    expect(parts[0]!.files[0]!.hunkIndices).toEqual([0]);
  });

  it("returns no parts for no files and rejects a non-positive budget", () => {
    expect(chunkDiffFiles([])).toEqual([]);
    expect(() => chunkDiffFiles([], { maxPartTokens: 0 })).toThrow(RangeError);
    expect(() => chunkDiffFiles([], { maxPartTokens: Number.NaN })).toThrow(RangeError);
  });

  it("keeps each directory together when it fits and separates directories that do not fit together", () => {
    const files = [
      addedLinesFile("apps/web/src/b.tsx", 1, 30),
      addedLinesFile("packages/core/src/x.ts", 1, 30),
      addedLinesFile("apps/api/src/a.ts", 1, 30),
      addedLinesFile("apps/web/src/a.tsx", 1, 30),
      addedLinesFile("packages/core/src/y.ts", 1, 30),
      addedLinesFile("apps/api/src/b.ts", 1, 30),
    ];
    const perFile = chunkDiffFiles([files[0]!])[0]!.estimatedTokens;
    const parts = chunkDiffFiles(files, { maxPartTokens: perFile * 2 + 5 });
    expect(parts.map((p) => p.files.map((f) => f.path))).toEqual([
      ["apps/api/src/a.ts", "apps/api/src/b.ts"],
      ["apps/web/src/a.tsx", "apps/web/src/b.tsx"],
      ["packages/core/src/x.ts", "packages/core/src/y.ts"],
    ]);
    expect(parts.map((p) => p.directories)).toEqual([["apps/api/src"], ["apps/web/src"], ["packages/core/src"]]);
    expect(parts.map((p) => p.index)).toEqual([0, 1, 2]);
  });

  it("merges neighbouring small directories into one part when there is room", () => {
    const files = [addedLinesFile("lib/a/one.ts", 1, 5), addedLinesFile("lib/b/two.ts", 1, 5), addedLinesFile("lib/c/big.ts", 1, 200)];
    const big = chunkDiffFiles([files[2]!])[0]!.estimatedTokens;
    const parts = chunkDiffFiles(files, { maxPartTokens: big + 1 });
    expect(parts.map((p) => p.files.map((f) => f.path))).toEqual([["lib/a/one.ts", "lib/b/two.ts"], ["lib/c/big.ts"]]);
    expect(parts[0]!.directories).toEqual(["lib/a", "lib/b"]);
  });

  it("puts a directory's own files before its subdirectories", () => {
    const parts = chunkDiffFiles([
      addedLinesFile("src/z/inner.ts", 1, 2),
      addedLinesFile("src/top.ts", 1, 2),
      addedLinesFile("README.md", 1, 2),
    ]);
    expect(parts[0]!.files.map((f) => f.path)).toEqual(["README.md", "src/top.ts", "src/z/inner.ts"]);
    expect(parts[0]!.directories).toEqual(["", "src", "src/z"]);
  });

  it("is independent of input order", () => {
    const files = [
      addedLinesFile("b/x.ts", 1, 40),
      addedLinesFile("a/y.ts", 1, 40),
      addedLinesFile("a/x.ts", 1, 40),
      addedLinesFile("c/z.ts", 1, 40),
    ];
    const budget = 900;
    const forward = chunkDiffFiles(files, { maxPartTokens: budget });
    const backward = chunkDiffFiles([...files].reverse(), { maxPartTokens: budget });
    expect(backward.map((p) => p.files.map((f) => f.path))).toEqual(forward.map((p) => p.files.map((f) => f.path)));
  });

  it("splits an oversized multi-hunk file across hunk boundaries in order, without dropping hunks", () => {
    const file = multiHunkFile("src/big.ts", 6, 20);
    const oneHunk = estimateTokens(formatHunk(file.hunks[0]!));
    const budget = oneHunk * 2 + 60;
    const parts = chunkDiffFiles([file], { maxPartTokens: budget });
    const slices = parts.flatMap((p) => p.files);
    expect(slices.length).toBeGreaterThan(1);
    expect(slices.map((s) => s.segment)).toEqual(slices.map((_, index) => ({ index, count: slices.length })));
    expect(slices.flatMap((s) => s.hunkIndices)).toEqual([0, 1, 2, 3, 4, 5]);
    // Hunks are whole: no hunk had to be cut when each fits the budget on its own.
    expect(slices.flatMap((s) => s.hunks)).toEqual(file.hunks);
    for (const slice of slices) expect(slice.file).toBe(file);
    for (const part of parts) {
      expect(part.overBudget).toBe(false);
      expect(part.estimatedTokens).toBeLessThanOrEqual(budget);
    }
    expect(renderReviewPart(parts[1]!)).toContain(`[segment 2/${slices.length}]`);
  });

  it("splits a single giant hunk (e.g. a large new file) across line boundaries", () => {
    const file = newFile("src/generated-by-hand.ts", 2_000);
    const parts = chunkDiffFiles([file], { maxPartTokens: 4_000 });
    expect(parts.length).toBeGreaterThan(5);
    expect(linesIn(parts)).toEqual(linesOf([file]));
    for (const part of parts) {
      expect(part.estimatedTokens).toBeLessThanOrEqual(4_000);
      expect(part.overBudget).toBe(false);
      for (const slice of part.files) expect(slice.hunkIndices).toEqual([0]);
    }
  });

  it("flags a part that holds one indivisible line larger than the budget", () => {
    const file = newFile("min/blob.ts", 3, (i) => (i === 1 ? "q".repeat(8_000) : `ok${i}`));
    const parts = chunkDiffFiles([file], { maxPartTokens: 500 });
    expect(linesIn(parts)).toEqual(linesOf([file]));
    expect(parts.filter((p) => p.overBudget)).toHaveLength(1);
  });

  it("packs a split file's tail together with following small files from the same directory", () => {
    const big = multiHunkFile("src/a-big.ts", 3, 30);
    const small = addedLinesFile("src/b-small.ts", 1, 2);
    const oneHunk = estimateTokens(formatHunk(big.hunks[0]!));
    const parts = chunkDiffFiles([small, big], { maxPartTokens: oneHunk * 2 + 120 });
    const last = parts[parts.length - 1]!;
    expect(last.files.map((f) => f.path)).toEqual(["src/a-big.ts", "src/b-small.ts"]);
  });

  it("keeps renamed and deleted files, keyed by the path GitHub uses", () => {
    const files = parseUnifiedDiff(
      [
        "diff --git a/old/a.ts b/new/a.ts",
        "rename from old/a.ts",
        "rename to new/a.ts",
        "--- a/old/a.ts",
        "+++ b/new/a.ts",
        "@@ -1 +1 @@",
        "-x",
        "+y",
        "diff --git a/gone/b.ts b/gone/b.ts",
        "deleted file mode 100644",
        "--- a/gone/b.ts",
        "+++ /dev/null",
        "@@ -1,2 +0,0 @@",
        "-p",
        "-q",
      ].join("\n"),
    );
    const parts = chunkDiffFiles(files);
    expect(parts[0]!.files.map((f) => f.path)).toEqual(["gone/b.ts", "new/a.ts"]);
    const text = renderReviewPart(parts[0]!);
    expect(text).toContain("### new/a.ts (renamed from old/a.ts, +1 -1)");
    expect(text).toContain("### gone/b.ts (deleted, +0 -2)");
  });

  it("covers every input line exactly once and stays within budget on a mixed PR", () => {
    const files = [
      newFile("apps/api/src/review.ts", 600),
      multiHunkFile("apps/api/src/github/client.ts", 8, 25),
      addedLinesFile("apps/web/src/App.tsx", 1, 10),
      addedLinesFile("apps/web/src/routes/index.tsx", 1, 80),
      addedLinesFile("packages/core/src/diff.ts", 1, 15),
      addedLinesFile("README.md", 1, 3),
    ];
    const budget = 3_000;
    const parts = chunkDiffFiles(files, { maxPartTokens: budget });
    const expected = linesOf(files).sort();
    expect(linesIn(parts).sort()).toEqual(expected);

    const index = buildDiffLineIndex(files);
    for (const part of parts) {
      expect(part.overBudget).toBe(false);
      expect(part.estimatedTokens).toBeLessThanOrEqual(budget);
      expect(part.estimatedTokens).toBe(part.files.reduce((sum, f) => sum + f.estimatedTokens, 0));
      expect(estimateTokens(renderReviewPart(part))).toBeLessThanOrEqual(part.estimatedTokens);
      // Every RIGHT line a part shows is commentable against the full diff.
      for (const slice of part.files) {
        for (const hunk of slice.hunks) {
          for (const line of hunk.lines) {
            if (line.newLine !== null) expect(isCommentable(index, slice.path, line.newLine)).toBe(true);
          }
        }
      }
    }
  });

  it("handles a large PR quickly", () => {
    const files = Array.from({ length: 200 }, (_, i) => addedLinesFile(`pkg${i % 12}/mod${i % 5}/file${i}.ts`, 1, 50));
    files.push(newFile("pkg0/huge.ts", 20_000));
    const started = Date.now();
    const parts = chunkDiffFiles(files);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(linesIn(parts).length).toBe(linesOf(files).length);
    for (const part of parts) expect(part.estimatedTokens).toBeLessThanOrEqual(DEFAULT_MAX_PART_TOKENS);
  });
});
