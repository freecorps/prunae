import { describe, expect, it } from "vitest";
import {
  alsoAtLocations,
  checkConclusionFor,
  computeVerdict,
  dedupeFindings,
  formatInlineComment,
  formatReviewSummary,
  groupFindings,
  isDuplicateFinding,
  normalizeTitle,
  partitionForPublishing,
  reviewEventFor,
  rootCauseKey,
  verdictTitle,
  type GroupableFinding,
} from "../src/index.ts";

let next = 0;
function finding(overrides: Partial<GroupableFinding> & { path?: string; line?: number } = {}): GroupableFinding {
  next += 1;
  return {
    id: overrides.id ?? `f${String(next).padStart(3, "0")}`,
    path: "src/a.ts",
    line: 10,
    severity: "medium",
    category: "correctness",
    confidence: 0.8,
    title: "Null user dereferenced after lookup",
    ...overrides,
  };
}

describe("dedupeFindings", () => {
  it("merges overlapping findings from different stages, keeping the strongest", () => {
    const fromPart = finding({ id: "part", line: 10, endLine: 12, severity: "medium", confidence: 0.7, title: "User may be null after findUser" });
    const fromSecurity = finding({ id: "sec", line: 12, severity: "high", category: "security", confidence: 0.9, title: "findUser may return a null user" });
    const fromSystem = finding({ id: "sys", line: 14, severity: "medium", confidence: 0.95, title: "Null user from findUser dereferenced" });
    const elsewhere = finding({ id: "far", line: 80, title: "User may be null after findUser" });
    const otherFile = finding({ id: "other", path: "src/b.ts", line: 10, title: "User may be null after findUser" });

    const { findings, duplicates } = dedupeFindings([fromPart, fromSecurity, fromSystem, elsewhere, otherFile]);
    // The part's and the system pass's drafts fold into the security pass's high-severity finding.
    expect(findings.map((f) => f.id)).toEqual(["sec", "far", "other"]);
    expect(duplicates).toEqual([
      { keptId: "sec", droppedId: "sys" },
      { keptId: "sec", droppedId: "part" },
    ]);
  });

  it("prefers a better critique grade, then confidence, at equal severity", () => {
    const likely = finding({ id: "likely", critiqueGrade: "likely", confidence: 0.99 });
    const proven = finding({ id: "proven", critiqueGrade: "proven", confidence: 0.6 });
    expect(dedupeFindings([likely, proven]).findings.map((f) => f.id)).toEqual(["proven"]);
    const lo = finding({ id: "lo", confidence: 0.6 });
    const hi = finding({ id: "hi", confidence: 0.9 });
    expect(dedupeFindings([lo, hi]).findings.map((f) => f.id)).toEqual(["hi"]);
  });

  it("keeps different defects on the same line apart", () => {
    const a = finding({ title: "SQL query built by string concatenation", category: "security" });
    const b = finding({ title: "Connection is never released on error", category: "reliability" });
    expect(isDuplicateFinding(a, b)).toBe(false);
    expect(dedupeFindings([a, b]).findings).toHaveLength(2);
  });

  it("treats ranges more than the line gap apart as distinct", () => {
    const a = finding({ line: 10 });
    const b = finding({ line: 14 });
    const c = finding({ line: 13 });
    expect(isDuplicateFinding(a, b)).toBe(false);
    expect(isDuplicateFinding(a, c)).toBe(true);
    expect(isDuplicateFinding(a, b, { lineGap: 5 })).toBe(true);
  });
});

describe("findings that only look alike", () => {
  const titles = ["空の配列で例外が発生する", "トークンが検証されない", "Гонка при записи в кэш", "Утечка соединения", "`load()`", "`save()`", "404"];

  it("keeps titles of any script, and titles that are only code, apart", () => {
    const all = titles.map((title) => finding({ title }));
    expect(dedupeFindings(all).findings).toHaveLength(titles.length);
    expect(groupFindings(all)).toHaveLength(titles.length);
    expect(groupFindings([finding({ title: titles[2]! }), finding({ title: `${titles[2]} line 9`, path: "src/b.ts" })])).toHaveLength(1);
    expect(normalizeTitle("Condição não é tratada na linha 12")).toBe("condição não é tratada na linha");
  });

  it("never merges two secrets of one round, and still merges one secret found twice", () => {
    const secret = (line: number, key = `secret:src/a.ts:${line}`) => finding({ title: "Hard-coded GitHub token committed in the diff", category: "security", line, groupKey: key });
    expect(dedupeFindings([secret(10), secret(11), secret(12)]).findings).toHaveLength(3);
    expect(dedupeFindings([secret(10), secret(11)], { compareText: true }).findings).toHaveLength(2);
    expect(dedupeFindings([secret(10), secret(10)]).findings).toHaveLength(1);
    // A model's own finding about the leaked token is not another secret.
    expect(dedupeFindings([secret(10), finding({ title: "Hard-coded GitHub token committed", category: "security", line: 11 })]).findings).toHaveLength(1);
    // Across rounds the key moves with the line.
    expect(isDuplicateFinding(secret(10), secret(11))).toBe(true);
  });

  it("keeps top-level folders named a and b apart", () => {
    const [inA, inB] = [finding({ path: "a/x.ts" }), finding({ path: "b/x.ts" })];
    expect(dedupeFindings([inA, inB]).findings).toHaveLength(2);
    expect(alsoAtLocations(groupFindings([inA, inB])[0]!)).toHaveLength(1);
    expect(dedupeFindings([finding({ path: "./src/a.ts" }), finding({ path: "src/a.ts" })]).findings).toHaveLength(1);
  });
});

describe("dedupeFindings with compareText", () => {
  // As posted on pilot PR #109: two defects on one line, each reported twice in other words.
  const proven = (overrides: Parameters<typeof finding>[0]) => finding({ critiqueGrade: "proven", ...overrides });
  const typeA = proven({
    id: "typeA", line: 6, severity: "high", category: "api-contract", title: "Function does not typecheck: number assigned to string",
    body: "The `minutes` binding is annotated `string` but `Math.floor(seconds / 60)` yields a `number`, so `bun run typecheck` over `packages/core` fails with a TS2322 error on this line and the package cannot be built or tested.\n\n**Suggested fix** Change the annotation to `number`.",
  });
  const typeB = proven({
    id: "typeB", line: 6, title: "Type annotation on minutes fails strict TypeScript build",
    body: "`Math.floor(seconds / 60)` returns a number, but the line declares `const minutes: string`. With strict typecheck (`bun run typecheck` as required by AGENTS.md), `pilotDuration` fails to compile, so the new module breaks the build.\n\n**Suggested fix** Declare `minutes` as a number.",
  });
  const hoursA = proven({
    id: "hoursA", line: 6, severity: "low", category: "api-contract", title: "Duration over 60 minutes is reported in raw minutes only",
    body: "For an input such as 7_200_000 ms (two hours), `pilotDuration` returns `120m 0s` instead of `2h 0m 0s`, so any caller formatting long reviews, chunks or",
  });
  const hoursB = proven({
    id: "hoursB", line: 6, severity: "low", confidence: 0.5, title: "Minutes are not capped so long durations never roll into hours or days",
    body: 'For any input at or above 3600000 ms the function returns an unbounded minute count such as "60m 0s" or "1440m 0s" rather than hours or days, and the',
  });
  const merge = (...findings: GroupableFinding[]) => dedupeFindings(findings, { compareText: true });

  it("merges reworded repeats and keeps the two defects of the line apart", () => {
    const { findings, duplicates } = merge(typeB, hoursB, typeA, hoursA);
    expect(findings.map((f) => f.id)).toEqual(["typeA", "hoursA"]);
    expect(duplicates).toEqual([{ keptId: "typeA", droppedId: "typeB" }, { keptId: "hoursA", droppedId: "hoursB" }]);
    // Before verification only titles are compared, so every draft is still checked.
    expect(dedupeFindings([typeA, typeB, hoursA, hoursB]).findings).toHaveLength(4);
  });

  it("merges the same replacement of the same lines, whatever the texts say", () => {
    const a = proven({ title: "Retry loop spins forever", body: "The counter is reset.", suggestion: "  attempts += 1;\n" });
    const b = proven({ title: "Limit has no effect", body: "Nothing reaches the maximum.", suggestion: "  attempts += 1;" });
    expect(merge(a, b).findings).toHaveLength(1);
    expect(merge(a, { ...b, suggestion: "  attempts += 2;" }).findings).toHaveLength(2);
    expect(merge(a, { ...b, endLine: 11 }).findings).toHaveLength(2);
    expect(merge({ ...a, suggestion: "" }, { ...b, suggestion: "" }).findings).toHaveLength(2);
  });

  it("never drops a finding the verifier did not confirm for its wording", () => {
    const { critiqueGrade: _, ...ungraded } = typeB;
    expect(merge(typeA, ungraded).findings).toHaveLength(2);
    expect(merge(typeA, { ...typeB, critiqueGrade: "likely" }).findings).toHaveLength(2);
    expect(merge({ ...typeA, critiqueGrade: "likely" }, typeB).findings).toHaveLength(2);
  });

  it("never merges by text across lines or across explicit root causes", () => {
    expect(merge(typeA, { ...typeB, line: 7 }).findings).toHaveLength(2);
    expect(merge({ ...typeA, groupKey: "secret:one" }, { ...typeB, groupKey: "secret:two" }).findings).toHaveLength(2);
  });
});

describe("groupFindings", () => {
  it("groups one root cause across locations with the strongest occurrence as primary and lists Also at", () => {
    const a = finding({ id: "a", path: "src/orders.ts", line: 12, title: "Missing await on `saveOrder()`", severity: "medium" });
    const b = finding({ id: "b", path: "src/users.ts", line: 40, title: "Missing await on `saveUser()` at line 40", severity: "high" });
    const c = finding({ id: "c", path: "src/carts.ts", line: 7, endLine: 9, title: "Missing await on saveCart()", severity: "medium" });
    const lone = finding({ id: "lone", path: "src/x.ts", line: 3, title: "Off-by-one in pagination", severity: "low" });

    const groups = groupFindings([a, lone, b, c]);
    expect(groups).toHaveLength(2);
    const [group, single] = groups;
    expect(group!.primary.id).toBe("b");
    expect(group!.others.map((f) => f.id)).toEqual(["c", "a"]);
    expect(group!.key).toBe("correctness:missing-await-on");
    expect(alsoAtLocations(group!)).toEqual([
      { path: "src/carts.ts", line: 7, endLine: 9 },
      { path: "src/orders.ts", line: 12 },
    ]);
    expect(single!.primary.id).toBe("lone");
    expect(single!.others).toEqual([]);

    const comment = formatInlineComment({ ...group!.primary, body: "The promise is dropped.", alsoAt: alsoAtLocations(group!) });
    expect(comment).toContain("Also at: `src/carts.ts:7-9`, `src/orders.ts:12`");
  });

  it("honors an explicit groupKey over differing titles", () => {
    const a = finding({ id: "a", groupKey: "unchecked-input", title: "Body not validated", line: 5 });
    const b = finding({ id: "b", groupKey: "unchecked-input", title: "Query string trusted", path: "src/b.ts", line: 9 });
    const groups = groupFindings([a, b]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.key).toBe("unchecked-input");
    expect(rootCauseKey({ category: "Security", title: "Token compared with `===` at line 4" })).toBe("security:token-compared-with");
    expect(normalizeTitle('Use "strict" mode 3 times')).toBe("use mode times");
  });
});

describe("partitionForPublishing", () => {
  it("caps inline comments and moves the overflow and unanchored groups to the summary", () => {
    const groups = Array.from({ length: 20 }, (_, i) => ({ id: i, anchored: i !== 3 }));
    const { inline, overflow, unanchored } = partitionForPublishing(groups, { isAnchored: (g) => g.anchored });
    expect(inline).toHaveLength(15);
    expect(inline.map((g) => g.id)).toEqual([0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    expect(overflow.map((g) => g.id)).toEqual([16, 17, 18, 19]);
    expect(unanchored.map((g) => g.id)).toEqual([3]);
    expect(partitionForPublishing(groups, { isAnchored: () => true, maxInlineComments: 2 }).overflow).toHaveLength(18);
  });
});

describe("computeVerdict", () => {
  it("requests changes for any critical or high finding", () => {
    const result = computeVerdict({ findings: [{ severity: "low" }, { severity: "high" }], filesSkipped: 0 });
    expect(result).toEqual({ verdict: "request_changes", blocking: 1, total: 2, counts: { critical: 0, high: 1, medium: 0, low: 1, info: 0 } });
    expect(reviewEventFor(result.verdict)).toBe("REQUEST_CHANGES");
    expect(checkConclusionFor(result)).toBe("failure");
    expect(verdictTitle(result)).toBe("Changes requested · 2 findings (1 high, 1 low)");
  });

  it.each(["info", "low", "medium"] as const)("fails the check but only comments on a single %s finding", severity => {
    const result = computeVerdict({ findings: [{ severity }], filesSkipped: 0 });
    expect(result.blocking).toBe(0);
    expect(result.verdict).toBe("comment");
    expect(reviewEventFor(result.verdict)).toBe("COMMENT");
    expect(checkConclusionFor(result)).toBe("failure");
  });

  it("keeps the check red for open findings on partial and incremental reviews", () => {
    for (const filesSkipped of [0, 1]) {
      const prior = computeVerdict({ findings: [], carriedForward: [{ severity: "low" }], filesSkipped });
      const current = computeVerdict({ findings: [{ severity: "info" }], filesSkipped });
      expect(prior.verdict).toBe(filesSkipped ? "partial" : "comment");
      expect(current.verdict).toBe(filesSkipped ? "partial" : "comment");
      expect(checkConclusionFor(prior)).toBe("failure");
      expect(checkConclusionFor(current)).toBe("failure");
      expect(reviewEventFor(prior.verdict)).toBe("COMMENT");
    }
  });

  it("approves only a clean review with every file read", () => {
    const result = computeVerdict({ findings: [], filesSkipped: 0 });
    expect(result.verdict).toBe("approve");
    expect(reviewEventFor(result.verdict)).toBe("APPROVE");
    expect(checkConclusionFor(result)).toBe("success");
    expect(verdictTitle(result)).toBe("No issues found");
  });

  it("is partial whenever a file went unread, never approve, and posts as a comment", () => {
    const incomplete = computeVerdict({ findings: [], filesSkipped: 1 });
    expect(incomplete.verdict).toBe("partial");
    expect(reviewEventFor(incomplete.verdict)).toBe("COMMENT");
    expect(checkConclusionFor(incomplete)).toBe("neutral");
    const blocking = computeVerdict({ findings: [{ severity: "critical" }], filesSkipped: 2 });
    expect(blocking.verdict).toBe("partial");
    expect(checkConclusionFor(blocking)).toBe("failure");
  });
});

describe("Markdown formatting", () => {
  it("formats a low-noise inline comment with a committable suggestion", () => {
    const text = formatInlineComment({
      severity: "high",
      category: "correctness",
      critiqueGrade: "proven",
      title: "Total ignores the discount",
      body: "`applyDiscount` returns a new value that is never used, so customers are overcharged.",
      suggestion: "  const total = applyDiscount(amount);",
    });
    expect(text).toBe(
      [
        "🔴 **Total ignores the discount**",
        "<sub>High · correctness · verified</sub>",
        "`applyDiscount` returns a new value that is never used, so customers are overcharged.",
        "```suggestion\n  const total = applyDiscount(amount);\n```",
      ].join("\n\n"),
    );
  });

  it("keeps model HTML out of the comment structure and preserves committable code", () => {
    const text = formatInlineComment({
      severity: "high", category: "billing</sub>", title: "Unexpected <details>",
      body: "The total is negative when `x < y`.</details>\n\n**Suggested  fix** Remove <summary>.",
      suggestion: "return <summary>{total}</summary>;",
    });
    expect(text).toContain("Unexpected &lt;details>");
    expect(text).toContain("<sub>High · billing&lt;/sub></sub>");
    expect(text).toContain("`x < y`.&lt;/details>");
    expect(text).toContain("**Suggested fix** Remove &lt;summary>.");
    expect(text).toContain("```suggestion\nreturn <summary>{total}</summary>;\n```");
  });

  it("escapes prose around inline generics, JSX and fenced code without rewriting code", () => {
    const code = "````tsx\nconst example = ```;\nreturn <Panel />;\n````\n~~~html\n<details>\n~~~";
    const text = formatInlineComment({
      severity: "medium", category: "types", title: "Use `Map<string, number>` here",
      body: "Render ``<Box id=`x` />`` before <details>.\n\n" + code + "\n\nUnmatched ` before </sub>.",
    });
    expect(text).toContain("Use `Map<string, number>` here");
    expect(text).toContain("Render ``<Box id=`x` />`` before &lt;details>.");
    expect(text).toContain(code);
    expect(text).toContain("Unmatched ` before &lt;/sub>.");
  });

  it("folds a long explanation without hiding the repair", () => {
    const lead = "A retry after the first write charges the invoice twice.";
    const comment = formatInlineComment({ severity: "high", category: "billing", title: "Deduplicate invoice writes",
      body: lead + " " + "A second request arrives. ".repeat(24) + "\n\n**Suggested fix** Use the invoice ID as the key." });
    expect(comment).toContain(lead + "\n\n<details>");
    expect(comment).toContain("</details>\n\n**Suggested fix** Use the invoice ID as the key.");
  });

  it("preserves abbreviations, code spans and single-newline repairs", () => {
    for (const start of ["The names are separated by periods e.g. London", "Consider the literal `a very long sentence. Next word`"]) {
      const body = start + " " + "detail ".repeat(70) + "\n**Suggested fix** Use a stable identifier.";
      const text = formatInlineComment({ severity: "medium", category: "bug", title: "Fix the key", body });
      expect(text).not.toContain("<details>");
      expect(text).toContain("\n\n**Suggested fix** Use a stable identifier.");
    }
  });

  it("shows a suggestion as plain code when it cannot be committed, with a longer fence for backticks", () => {
    const text = formatInlineComment(
      { severity: "low", category: "maintainability", title: "t", body: "b", suggestion: "const s = ```x```;" },
      { committableSuggestion: false },
    );
    expect(text).toContain("Suggested change:\n\n````\nconst s = ```x```;\n````");
    expect(text).not.toContain("suggestion\n");
  });

  it("lists at most maxAlsoAt locations", () => {
    const alsoAt = Array.from({ length: 5 }, (_, i) => ({ path: "src/a.ts", line: i + 1 }));
    const text = formatInlineComment({ severity: "medium", category: "c", title: "t", body: "b", alsoAt }, { maxAlsoAt: 2 });
    expect(text).toContain("Also at: `src/a.ts:1`, `src/a.ts:2`, and 3 more");
  });

  it("formats the review summary with coverage, overflow, unanchored findings, skipped files and diagnostics", () => {
    const verdict = computeVerdict({ findings: [{ severity: "high" }, { severity: "medium" }, { severity: "low" }], filesSkipped: 1 });
    const text = formatReviewSummary({
      verdict,
      filesChanged: 4,
      filesReviewed: 2,
      filesSkipped: 1,
      filesExcluded: 1,
      inlineCount: 1,
      overflow: [{ severity: "medium", path: "src/b.ts", line: 3, title: "Race on cache fill", body: "Two requests  fill\nthe cache.", moreLocations: 2 }],
      unanchored: [{ severity: "low", path: "src/c.ts", line: 99, endLine: 101, title: "Stale comment" }],
      skippedFiles: ["src/big.ts"],
      walkthrough: "Adds a cache in front of the user service.",
      diagnostics: ["security_pass left out: timeout", "self-critique: 1 batch ran out of time; 2 drafts kept ungraded"],
    });
    expect(text).toContain("## Prunae review: Partial review");
    expect(text).toContain("Partial review: 1 of 4 changed files could not be reviewed. This review is not an approval.");
    expect(text).toContain("**Coverage:** 2/4 files reviewed · 1 not reviewed · 1 excluded by filters");
    expect(text).toContain("**Findings:** 3 (1 high, 1 medium, 1 low), 1 as inline comment");
    expect(text).toContain("### More findings\n\n- **🟠 Medium** `src/b.ts:3` — Race on cache fill (+2 more locations)\n  Two requests fill the cache.");
    expect(text).toContain("### Outside the diff\n\n- **🟡 Low** `src/c.ts:99-101` — Stale comment");
    expect(text).toContain("### Not reviewed\n\n- `src/big.ts`");
    expect(text).toContain("<summary>Diagnostics</summary>");
    expect(text).toContain("- security_pass left out: timeout");
  });

  it("lists pre-existing issues and drafts for a human without counting them", () => {
    const text = formatReviewSummary({
      verdict: computeVerdict({ findings: [], filesSkipped: 0 }),
      filesChanged: 1,
      filesReviewed: 1,
      filesSkipped: 0,
      inlineCount: 0,
      needsHumanLook: [{ severity: "high", path: "src/a.ts", line: 4, title: "Token may leak into logs" }],
      preExisting: [{ severity: "medium", path: "src/b.ts", line: 9, title: "Retry loop never backs off" }],
    });
    expect(text).toContain("**Findings:** none");
    expect(text).toContain(
      "### Needs a human look\n\nThe verifier could not confirm or refute these drafts, so they are not posted as comments. Please check them by hand.\n\n- **🔴 High** `src/a.ts:4` — Token may leak into logs",
    );
    expect(text).toContain(
      "### Pre-existing issues\n\nConfirmed in code this pull request did not introduce. Not counted in the verdict.\n\n- **🟠 Medium** `src/b.ts:9` — Retry loop never backs off",
    );
  });

  it("keeps a clean summary short", () => {
    const text = formatReviewSummary({ verdict: computeVerdict({ findings: [], filesSkipped: 0 }), filesChanged: 2, filesReviewed: 2, filesSkipped: 0, inlineCount: 0 });
    expect(text).toBe("## Prunae review: No issues found\n\n**Coverage:** 2/2 files reviewed\n**Findings:** none");
  });
});
