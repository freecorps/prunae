import { describe, expect, it } from "vitest";
import {
  computePairedBacktestScorecard,
  computePrecisionRecallF1,
  inferPeerSeverity,
  matchFindings,
  percentileOf,
  scorePeerRecall,
  weekStartUtc,
  type PeerComment,
  type QualityFinding,
} from "../src/index.ts";

const nullDeref: QualityFinding = {
  id: "p1",
  path: "src/users.ts",
  line: 12,
  category: "correctness",
  title: "User may be null after findUser",
  body: "findUser returns null for unknown ids and the result is dereferenced.",
  severity: "high",
};

describe("matchFindings", () => {
  it("matches on path, line proximity and wording, one-to-one", () => {
    const reference: QualityFinding[] = [
      { path: "./src/users.ts", line: 14, title: "Null user dereferenced", body: "findUser can return null here" },
      { path: "src/users.ts", line: 80, title: "Null user dereferenced", body: "findUser can return null here" },
    ];
    const result = matchFindings([nullDeref], reference);
    expect(result.matched).toHaveLength(1);
    expect(result.matched[0]!.referenceIndex).toBe(0);
    expect(result.matched[0]!.lineDistance).toBe(2);
    expect(result.missed).toEqual([reference[1]]);
    expect(result.extra).toEqual([]);
  });

  it("rejects other paths, distant lines, and unrelated wording with another category", () => {
    const reference: QualityFinding[] = [
      { path: "src/other.ts", line: 12, title: "User may be null after findUser", category: "correctness" },
      { path: "src/users.ts", line: 30, title: "User may be null after findUser", category: "correctness" },
      { path: "src/users.ts", line: 12, title: "Rename variable for clarity", category: "style" },
    ];
    const result = matchFindings([nullDeref], reference);
    expect(result.matched).toEqual([]);
    expect(result.missed).toHaveLength(3);
    expect(result.extra).toEqual([nullDeref]);
  });

  it("accepts a shared category even when wording differs, and honours lineTolerance", () => {
    const ref: QualityFinding = { path: "src/users.ts", line: 20, category: "Correctness", title: "Guard missing" };
    expect(matchFindings([nullDeref], [ref]).matched).toHaveLength(0); // 8 lines away > 5
    expect(matchFindings([nullDeref], [ref], { lineTolerance: 10 }).matched).toHaveLength(1);
  });

  it("is deterministic and prefers the closest, best-worded pair", () => {
    const predicted: QualityFinding[] = [
      { id: "far", path: "src/a.ts", line: 15, title: "Missing await on save", category: "async" },
      { id: "near", path: "src/a.ts", line: 10, title: "Missing await on save", category: "async" },
    ];
    const reference: QualityFinding[] = [{ path: "src/a.ts", line: 10, title: "save() is not awaited", category: "async" }];
    const first = matchFindings(predicted, reference);
    const second = matchFindings(predicted, reference);
    expect(first.matched[0]!.predicted.id).toBe("near");
    expect(first.extra.map((f) => f.id)).toEqual(["far"]);
    expect(second).toEqual(first);
  });

  it("handles empty inputs", () => {
    expect(matchFindings([], [])).toEqual({ matched: [], missed: [], extra: [] });
    expect(matchFindings([nullDeref], []).extra).toEqual([nullDeref]);
    expect(matchFindings([], [nullDeref]).missed).toEqual([nullDeref]);
  });
});

describe("computePrecisionRecallF1", () => {
  it("computes exact ratios", () => {
    const r = computePrecisionRecallF1(3, 1, 2);
    expect(r.precision).toBe(0.75);
    expect(r.recall).toBe(0.6);
    expect(r.f1).toBeCloseTo((2 * 0.75 * 0.6) / 1.35, 12);
  });

  it("is zero-safe", () => {
    expect(computePrecisionRecallF1(0, 0, 0)).toEqual({ precision: 0, recall: 0, f1: 0 });
    expect(computePrecisionRecallF1(0, 4, 0)).toEqual({ precision: 0, recall: 0, f1: 0 });
    expect(computePrecisionRecallF1(0, 0, 4)).toEqual({ precision: 0, recall: 0, f1: 0 });
    expect(computePrecisionRecallF1(2, 0, 0)).toEqual({ precision: 1, recall: 1, f1: 1 });
  });

  it("nearest-rank percentiles", () => {
    expect(percentileOf([], 50)).toBe(0);
    expect(percentileOf([30, 10, 20, 40], 50)).toBe(20);
    expect(percentileOf([30, 10, 20, 40], 90)).toBe(40);
  });
});

describe("computePairedBacktestScorecard", () => {
  const truth = {
    fx1: [
      { path: "src/billing/invoice.ts", line: 5, title: "Tax total is not rounded to cents", category: "correctness" },
      { path: "src/api/routes.ts", line: 2, title: "decodeURIComponent throws on malformed input", category: "error-handling" },
    ],
    fx2: [{ path: "src/auth.ts", line: 9, title: "Token compared with == leaks timing", category: "security" }],
  };
  const rounding = { path: "src/billing/invoice.ts", line: 5, title: "Totals are not rounded to cents", category: "correctness", severity: "high" as const };
  const decode = { path: "src/api/routes.ts", line: 2, title: "decodeURIComponent may throw URIError", category: "error-handling", severity: "medium" as const };
  const noise = { path: "src/billing/tax.ts", line: 1, title: "Magic number for the rate", category: "style", severity: "low" as const };
  const timing = { path: "src/auth.ts", line: 9, title: "Timing-unsafe token comparison leaks", category: "security", severity: "critical" as const };

  const armA = {
    label: "Baseline",
    fixtures: [
      { fixtureId: "fx1", findings: [rounding, noise], latencyMs: 1000, usd: 0.01, planCredits: 1 },
      { fixtureId: "fx2", findings: [], latencyMs: 3000, usd: 0.02, planCredits: 2 },
    ],
  };
  const armB = {
    label: "Candidate",
    fixtures: [
      { fixtureId: "fx1", findings: [rounding, decode], latencyMs: 2000, usd: 0.02, planCredits: 2 },
      { fixtureId: "fx2", findings: [timing], latencyMs: 4000, usd: 0.03, planCredits: 3 },
    ],
  };

  it("scores each arm and the paired deltas", () => {
    const card = computePairedBacktestScorecard(armA, armB, truth);
    expect(card.fixturesPaired).toBe(2);
    expect(card.a).toMatchObject({ truePositives: 1, falsePositives: 1, falseNegatives: 2, precision: 0.5, recall: 1 / 3, latencyP50Ms: 1000, latencyP90Ms: 3000 });
    expect(card.a.usd).toBeCloseTo(0.03, 10);
    expect(card.b).toMatchObject({ truePositives: 3, falsePositives: 0, falseNegatives: 0, precision: 1, recall: 1, f1: 1, latencyP50Ms: 2000, latencyP90Ms: 4000, planCredits: 5 });
    expect(card.deltas.recall).toBeCloseTo(2 / 3, 10);
    expect(card.deltas.matrix).toEqual({ matched: { tp: 1, fp: 0 }, new: { tp: 2, fp: 0 }, dropped: { tp: 0, fp: 1 } });
    expect(card.diff.map((r) => `${r.kind}/${r.truth}/${r.path}`)).toEqual([
      "new/tp/src/auth.ts",
      "new/tp/src/api/routes.ts",
      "dropped/fp/src/billing/tax.ts",
      "matched/tp/src/billing/invoice.ts",
    ]);
    expect(card.fixtures.find((f) => f.fixtureId === "fx1")).toEqual({
      fixtureId: "fx1",
      groundTruth: 2,
      a: { found: 2, matched: 1, latencyMs: 1000, usd: 0.01 },
      b: { found: 2, matched: 2, latencyMs: 2000, usd: 0.02 },
    });
    expect(card.verdict).toMatch(/^Candidate beats Baseline on F1 \(\+\d+\.\d pp\)/);
    expect(card.verdict).toContain("2 new true positives, 0 dropped");
    expect(card.verdict).toContain("over 2 fixtures");
    // Deterministic.
    expect(computePairedBacktestScorecard(armA, armB, truth)).toEqual(card);
  });

  it("keeps each failure and its cost when neither arm finishes the fixture", () => {
    const card = computePairedBacktestScorecard(
      { fixtures: [{ ...armA.fixtures[0]!, error: "timeout" }] },
      { fixtures: [{ ...armB.fixtures[0]!, error: "over budget" }] },
      { fx1: truth.fx1 },
    );
    expect(card.fixturesPaired).toBe(0);
    expect(card.fixtures[0]).toMatchObject({
      a: { error: "timeout", found: 0, matched: 0, usd: 0.01, latencyMs: 1000 },
      b: { error: "over budget", found: 0, matched: 0, usd: 0.02, latencyMs: 2000 },
    });
    expect(card.a).toMatchObject({ latencyP50Ms: 0, usd: 0.01 });
    expect(card.b).toMatchObject({ latencyP50Ms: 0, usd: 0.02 });
  });

  it("leaves out fixtures an arm failed and says when nothing pairs", () => {
    const failedB = { fixtures: [{ ...armB.fixtures[0]!, error: "timeout" }, armB.fixtures[1]!] };
    const card = computePairedBacktestScorecard(armA, failedB, truth);
    expect(card.fixturesPaired).toBe(1);
    expect(card.fixturesSkipped).toBe(1);
    expect(card.a.usd).toBeCloseTo(0.03);
    expect(card.b.usd).toBeCloseTo(0.05);
    expect(card.fixtures.find(f => f.fixtureId === "fx1")?.b?.usd).toBeCloseTo(0.02);
    expect(card.fixtures.find((f) => f.fixtureId === "fx1")?.skipped).toBe("B failed: timeout");
    const none = computePairedBacktestScorecard({ fixtures: [] }, { fixtures: [] }, {});
    expect(none.fixturesPaired).toBe(0);
    expect(none.a).toMatchObject({ precision: 0, recall: 0, f1: 0, latencyP50Ms: 0 });
    expect(none.verdict).toContain("nothing to compare");
  });

  it("reads a flat result as a match", () => {
    const card = computePairedBacktestScorecard(armA, { label: "Same", fixtures: armA.fixtures }, truth, { labelA: "Old" });
    expect(card.verdict).toMatch(/^Same matches Old on F1 \(±0\.0 pp\)/);
    expect(card.deltas.matrix.matched.tp + card.deltas.matrix.matched.fp).toBe(2);
  });
});

describe("scorePeerRecall", () => {
  const prunae: QualityFinding[] = [
    { id: "f1", path: "src/billing/invoice.ts", line: 5, title: "Tax total not rounded to cents", category: "correctness" },
    { id: "f2", path: "src/log.ts", line: 3, title: "Logs the full request body", category: "privacy" },
  ];
  const comments: PeerComment[] = [
    { id: "c1", source: "coderabbitai[bot]", sourceKind: "bot", path: "src/billing/invoice.ts", line: 6, body: "The tax total is never rounded to cents.", ledToCodeChange: true },
    { id: "c2", source: "coderabbitai[bot]", sourceKind: "bot", path: "src/api/routes.ts", line: 2, body: "decodeURIComponent throws on malformed input; this crashes the handler.", ledToCodeChange: true },
    { id: "c3", source: "octo", sourceKind: "human", author: "octo", path: "src/auth.ts", line: 9, body: "SQL injection: the id is concatenated into the query.", ledToCodeChange: true },
    { id: "c4", source: "octo", sourceKind: "human", author: "octo", path: "src/a.ts", line: 1, body: "nit: rename", ledToCodeChange: false },
  ];

  it("finds genuine misses with severity and attribution", () => {
    const score = scorePeerRecall(prunae, comments);
    expect(score.issues).toBe(3);
    expect(score.recalled).toBe(1);
    expect(score.recall).toBeCloseTo(1 / 3, 10);
    expect(score.ignored).toBe(1);
    expect(score.matched.map((m) => [m.comment.id, m.finding.id])).toEqual([["c1", "f1"]]);
    expect(score.misses.map((m) => [m.comment.id, m.source, m.sourceKind, m.severity, m.author])).toEqual([
      ["c3", "octo", "human", "critical", "octo"],
      ["c2", "coderabbitai[bot]", "bot", "medium", undefined],
    ]);
    expect(score.prunaeOnly.map((f) => f.id)).toEqual(["f2"]);
    expect(score.bySource).toEqual([
      { source: "coderabbitai[bot]", kind: "bot", issues: 2, recalledByPrunae: 1, prunaeOnly: 1, recall: 0.5 },
      { source: "octo", kind: "human", issues: 1, recalledByPrunae: 0, prunaeOnly: 2, recall: 0 },
    ]);
  });

  it("has null recall before any accepted issue", () => {
    const score = scorePeerRecall(prunae, [comments[3]!]);
    expect(score.issues).toBe(0);
    expect(score.recall).toBeNull();
    expect(score.bySource[0]!.recall).toBeNull();
  });

  it("infers severity from wording unless stated", () => {
    expect(inferPeerSeverity({ body: "possible race condition on the cache" })).toBe("high");
    expect(inferPeerSeverity({ body: "nit: typo" })).toBe("info");
    expect(inferPeerSeverity({ body: "consider extracting a helper" })).toBe("low");
    expect(inferPeerSeverity({ body: "nit", severity: "high" })).toBe("high");
  });

  it("buckets weeks on Monday UTC", () => {
    const wed = Date.UTC(2026, 11, 16, 15, 30);
    expect(weekStartUtc(wed)).toBe(Date.UTC(2026, 11, 14));
    expect(weekStartUtc(Date.UTC(2026, 11, 14))).toBe(Date.UTC(2026, 11, 14));
    expect(weekStartUtc(Date.UTC(2026, 11, 20, 23))).toBe(Date.UTC(2026, 11, 14));
  });
});
