import { describe, expect, it } from "vitest";
import { estimateUsage, parseUnifiedDiff } from "../src/index.ts";

describe("parseUnifiedDiff", () => {
  it("keeps header-like edits inside the hunk and advances both coordinates", () => {
    const [file] = parseUnifiedDiff([
      "diff --git a/script.sql b/script.sql",
      "--- a/script.sql",
      "+++ b/script.sql",
      "@@ -5,2 +7,2 @@",
      "--- obsolete",
      "+++ new",
      " SELECT 1;",
    ].join("\n"));
    expect(file).toMatchObject({ oldPath: "script.sql", newPath: "script.sql", additions: 1, deletions: 1 });
    expect(file?.hunks[0]?.lines).toEqual([
      { kind: "del", content: "-- obsolete", oldLine: 5, newLine: null },
      { kind: "add", content: "++ new", oldLine: null, newLine: 7 },
      { kind: "context", content: "SELECT 1;", oldLine: 6, newLine: 8 },
    ]);
  });

  it("decodes quoted paths even for binary files and pure renames", () => {
    const files = parseUnifiedDiff([
      'diff --git "a/ol\\303\\241.png" "b/ol\\303\\241.png"',
      "GIT binary patch",
      'diff --git a/old.ts "b/a/new\\tfile.ts"',
      "rename from old.ts",
      'rename to "a/new\\tfile.ts"',
    ].join("\n"));
    expect(files[0]).toMatchObject({ oldPath: "olá.png", newPath: "olá.png", isBinary: true });
    expect(files[1]).toMatchObject({ oldPath: "old.ts", newPath: "a/new\tfile.ts", status: "renamed" });
  });

  it("parses modified and added files with accurate line numbers", () => {
    const sample = [
      "diff --git a/src/auth.ts b/src/auth.ts",
      "--- a/src/auth.ts",
      "+++ b/src/auth.ts",
      "@@ -10,3 +10,4 @@ export function check() {",
      " const ok = verify();",
      "-if (!ok) return false;",
      "+if (!ok) throw new Error('unauthorized');",
      "+logAccess();",
      " return true;",
      "diff --git a/src/new.ts b/src/new.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/new.ts",
      "@@ -0,0 +1,2 @@",
      "+export const answer = 42;",
      "+export const ok = true;",
    ].join("\n");

    const files = parseUnifiedDiff(sample);
    expect(files).toHaveLength(2);

    const auth = files[0]!;
    expect(auth.status).toBe("modified");
    expect(auth.additions).toBe(2);
    expect(auth.deletions).toBe(1);
    expect(auth.hunks[0]?.lines.map((l) => [l.kind, l.oldLine, l.newLine])).toEqual([
      ["context", 10, 10],
      ["del", 11, null],
      ["add", null, 11],
      ["add", null, 12],
      ["context", 12, 13],
    ]);

    const added = files[1]!;
    expect(added.status).toBe("added");
    expect(added.newPath).toBe("src/new.ts");
    expect(added.additions).toBe(2);
  });
});

describe("estimateUsage", () => {
  it("applies cached input pricing and coding-plan multipliers", () => {
    const res = estimateUsage(
      { inputTokens: 1_000_000, cachedInputTokens: 600_000, outputTokens: 100_000, reasoningTokens: 40_000 },
      { inputUsdPerMillion: 1.0, cachedInputUsdPerMillion: 0.1, outputUsdPerMillion: 2.0, planMultiplier: 0.27 },
    );
    // Uncached: 0.4M * $1 = $0.40; cached: 0.6M * $0.10 = $0.06; output: 0.1M * $2 = $0.20 => $0.66
    expect(res.usd).toBeCloseTo(0.66, 6);
    expect(res.planCredits).toBeCloseTo(0.66 * 0.27, 6);
  });
});

it("bills cache writes separately from cache hits without changing token counts", () => {
  const cost = estimateUsage(
    { inputTokens: 1050, cachedInputTokens: 900, cacheWritePremiumTokens: 12.5, outputTokens: 0, reasoningTokens: 0 },
    { inputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.1, outputUsdPerMillion: 4, planMultiplier: 2 },
  );
  expect(cost.usd).toBeCloseTo(252.5 / 1_000_000, 10);
  expect(cost.planCredits).toBeCloseTo(505 / 1_000_000, 10);
});
