import { describe, expect, it } from "vitest";
import { assembleFixture, planSnapshot, relativeImports, resolveImport, siblingTests, splitDiffSections, trimDiff } from "../lib/dataset.ts";
import { PLANTED_DIR, loadFixtures, loadLabelFiles } from "../lib/io.ts";
import { anchorableLines, labelInDiff, validateFixture, validateLabelFile, MAX_DESCRIPTION_CHARS } from "../lib/labels.ts";
import { datasetStats } from "../lib/report.ts";
import type { LabelledPr } from "../lib/types.ts";

const SHA = "a".repeat(40);
const BASE = "b".repeat(40);

const DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,3 +1,4 @@",
  " import { b } from \"./b.js\";",
  "+const x = 1;",
  " const y = 2;",
  " export {};",
  "diff --git a/bun.lock b/bun.lock",
  "--- a/bun.lock",
  "+++ b/bun.lock",
  "@@ -1 +1 @@",
  "-old",
  "+new",
  "",
].join("\n");

describe("diff trimming", () => {
  it("splits sections and drops files the pipeline would skip", () => {
    expect(splitDiffSections(DIFF)).toHaveLength(2);
    const trimmed = trimDiff(DIFF);
    expect(trimmed.kept).toEqual(["src/a.ts"]);
    expect(trimmed.dropped).toEqual(["bun.lock"]);
    expect(trimmed.diff).not.toContain("bun.lock");
  });

  it("knows which head lines a finding can anchor on", () => {
    const anchors = anchorableLines(trimDiff(DIFF).diff);
    expect([...(anchors.get("src/a.ts") ?? [])]).toEqual([1, 2, 3, 4]);
    expect(labelInDiff({ path: "src/a.ts", line: 2 }, anchors)).toBe(true);
    expect(labelInDiff({ path: "src/a.ts", line: 9, endLine: 12 }, anchors)).toBe(false);
    expect(labelInDiff({ path: "src/z.ts", line: 1 }, anchors)).toBe(false);
  });
});

describe("snapshot planning", () => {
  const tree = new Map([
    ["src/a.ts", 100],
    ["src/b.ts", 100],
    ["src/c/index.ts", 100],
    ["src/a.test.ts", 100],
    ["src/huge.ts", 10_000_000],
    ["other/test/a.test.ts", 100],
    ["src/test/a.test.ts", 100],
  ]);
  it("finds relative imports and resolves .js specifiers to sources", () => {
    expect(relativeImports(`import { b } from "./b.js";\nimport "./side";\nconst c = await import("./c");\nimport x from "pkg";`).sort()).toEqual(["./b.js", "./c", "./side"]);
    const keys = new Set(tree.keys());
    expect(resolveImport("src/a.ts", "./b.js", keys)).toBe("src/b.ts");
    expect(resolveImport("src/a.ts", "./c", keys)).toBe("src/c/index.ts");
    expect(resolveImport("src/a.ts", "../../escape", keys)).toBeNull();
  });

  it("finds sibling tests inside the same package only", () => {
    expect(siblingTests("src/a.ts", new Set(tree.keys()))).toEqual(["src/a.test.ts", "src/test/a.test.ts"]);
  });

  it("orders labelled files first, then changed files, imports and tests, skipping oversized files", () => {
    const paths = planSnapshot({
      changed: ["src/huge.ts", "src/b.ts", "src/a.ts"],
      labelled: ["src/a.ts"],
      tree,
      contents: new Map([["src/a.ts", `import { c } from "./c";`]]),
    });
    expect(paths).toEqual(["src/a.ts", "src/b.ts", "src/c/index.ts", "src/a.test.ts", "src/test/a.test.ts"]);
  });
});

describe("fixture assembly", () => {
  const pr: LabelledPr = {
    pr: 7,
    reviewedSha: SHA,
    labels: [
      { kind: "mustNotPost", path: "src/a.ts", line: 3, description: "Claims y is unused", category: "logic", reason: "misread", sources: [{ bot: "peer", commentId: 2 }] },
      { kind: "mustFind", path: "src/a.ts", line: 2, description: "x shadows the outer constant", category: "logic", sources: [{ bot: "peer", commentId: 1 }] },
    ],
  };
  it("builds a valid fixture whose ground truth mirrors the mustFind labels", () => {
    const fx = assembleFixture({
      repoFullName: "freecorps/demo",
      prUrl: "https://github.com/freecorps/demo/pull/7",
      title: "Demo",
      createdAt: 0,
      pr,
      baseSha: BASE,
      baseStrategy: "merge-base",
      diff: trimDiff(DIFF).diff,
      droppedDiffFiles: 1,
      files: [{ path: "src/a.ts", content: "x" }, { path: ".env", content: "SECRET=1" }],
    });
    expect(validateFixture(fx)).toEqual([]);
    expect(fx.id).toBe("demo#7");
    expect(fx.labels.map((l) => l.id)).toEqual(["n1", "f1"]);
    expect(fx.labels.every((l) => l.inDiff)).toBe(true);
    expect(fx.bundle.groundTruth.map((g) => g.title)).toEqual(["x shadows the outer constant"]);
    expect(fx.bundle.files.map((f) => f.path)).toEqual(["src/a.ts"]);
    expect(fx.bundle.headSha).toBe(SHA);
  });

  it("rejects malformed label files", () => {
    expect(validateLabelFile({ repo: "freecorps/demo", prs: [pr] })).toEqual([]);
    const bad = validateLabelFile({
      repo: "demo",
      prs: [
        { ...pr, reviewedSha: "abc" },
        { ...pr, labels: [{ ...pr.labels[0]!, reason: undefined }, { ...pr.labels[1]!, description: "x".repeat(MAX_DESCRIPTION_CHARS + 1) }] },
      ],
    });
    expect(bad.join("\n")).toMatch(/owner\/name/);
    expect(bad.join("\n")).toMatch(/reviewedSha/);
    expect(bad.join("\n")).toMatch(/duplicate PR/);
    expect(bad.join("\n")).toMatch(/rejection reason/);
    expect(bad.join("\n")).toMatch(/one short plain line/);
  });
});

describe("planted defects", () => {
  const planted = loadFixtures(PLANTED_DIR);

  it("are valid, anchored in their diff and apart from the dataset", () => {
    expect(planted.map((f) => f.id)).toEqual(["planted#1"]);
    for (const fx of planted) {
      expect(validateFixture(fx), fx.id).toEqual([]);
      expect(fx.source.planted, fx.id).toBe(true);
      expect(fx.labels.every((l) => l.inDiff), fx.id).toBe(true);
      // Only a planted fixture may have labels without a source comment.
      const { planted: _planted, ...source } = fx.source;
      for (const flag of [{}, { planted: false }, { planted: "false" }, { planted: 1 }]) {
        expect(validateFixture({ ...fx, source: { ...source, ...flag } }).join("\n"), JSON.stringify(flag)).toMatch(/sources must list/);
      }
    }
    expect(loadFixtures().some((f) => f.source.planted)).toBe(false);
  });

  it("#1 archives the defect and the order of the severities it depends on", () => {
    const files = new Map(planted[0]!.bundle.files.map((f) => [f.path, f.content]));
    const { path, line } = planted[0]!.labels[0]!;
    expect(files.get(path)!.split("\n")[line - 1]).toContain("SEVERITIES.indexOf(finding.severity) >= limit");
    expect(files.get("packages/core/src/types.ts")).toContain('SEVERITIES = ["critical", "high"');
  });
});

describe("committed dataset", () => {
  const labelFiles = loadLabelFiles();
  const fixtures = loadFixtures();

  it("has valid label files covering every freecorps repository", () => {
    expect(labelFiles.map((l) => l.file.repo).sort()).toEqual(["freecorps/brigade", "freecorps/ember", "freecorps/freecorpsNFE", "freecorps/mail", "freecorps/prunae"]);
    for (const { path, file } of labelFiles) expect(validateLabelFile(file), path).toEqual([]);
  });

  it("has one valid fixture per labelled PR with the same labels", () => {
    const labelled = new Map<string, LabelledPr>(labelFiles.flatMap(({ file }) => file.prs.map((pr) => [`${file.repo.split("/")[1]}#${pr.pr}`, pr] as const)));
    expect(fixtures.length).toBe(labelled.size);
    expect(fixtures.length).toBeGreaterThanOrEqual(40);
    for (const fx of fixtures) {
      expect(validateFixture(fx), fx.id).toEqual([]);
      const pr = labelled.get(fx.id);
      expect(pr, fx.id).toBeDefined();
      expect(fx.source.reviewedSha).toBe(pr!.reviewedSha);
      expect(fx.labels.map(({ id: _id, inDiff: _in, ...rest }) => rest)).toEqual(pr!.labels);
      expect(fx.bundle.files.length).toBeGreaterThan(0);
      expect(fx.bundle.files.length).toBeLessThanOrEqual(40);
    }
  });

  it("includes every prunae PR #29–#50 and stays balanced", () => {
    const prunae = fixtures.filter((f) => f.repo === "prunae").map((f) => f.bundle.prNumber);
    expect(prunae).toEqual([29, 30, 31, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50]);
    const stats = datasetStats(fixtures);
    for (const repo of Object.values(stats.byRepo)) expect(repo.fixtures).toBeGreaterThanOrEqual(8);
    expect(stats.mustFind).toBeGreaterThan(150);
    expect(stats.mustNotPost).toBeGreaterThan(50);
  });
});
