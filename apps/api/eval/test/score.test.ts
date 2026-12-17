import { describe, expect, it } from "vitest";
import { judgeRequest, parseJudgeVerdict } from "../lib/judge.ts";
import { failureStage, scoreFixture, spread, summarizeRepeat, type FixtureOutput, type Judge, type PostedFinding } from "../lib/score.ts";
import type { EvalLabel, ScoredFixture } from "../lib/types.ts";

const label = (over: Partial<EvalLabel> & Pick<EvalLabel, "id">): EvalLabel => ({
  kind: "mustFind",
  path: "src/a.ts",
  line: 10,
  description: "Token refresh is scheduled in the past",
  category: "logic",
  sources: [{ bot: "peer", commentId: 1 }],
  inDiff: true,
  ...over,
});

const finding = (over: Partial<PostedFinding> & Pick<PostedFinding, "id">): PostedFinding => ({
  path: "src/a.ts",
  line: 10,
  severity: "medium",
  category: "correctness",
  title: "Refresh fires immediately",
  body: "body",
  confidence: 0.9,
  ...over,
});

const output = (findings: PostedFinding[], over: Partial<FixtureOutput> = {}): FixtureOutput => ({
  fixtureId: "repo#1",
  repo: "repo",
  repeat: 0,
  status: "ok",
  findings,
  notes: [],
  calls: [],
  wallMs: 1,
  ...over,
});

const fixture = (labels: EvalLabel[]) => ({ id: "repo#1", repo: "repo", labels });
const yes: Judge = async () => true;

describe("scoreFixture", () => {
  it("matches only on the same path within the line tolerance", async () => {
    const labels = [label({ id: "f1", line: 10 }), label({ id: "f2", path: "src/b.ts", line: 10 }), label({ id: "f3", line: 40 })];
    const score = await scoreFixture(fixture(labels), output([finding({ id: "p1", line: 18 }), finding({ id: "p2", path: "src/c.ts" })]), { judge: yes });
    expect(score.labels.map((l) => [l.labelId, l.hit])).toEqual([["f1", true], ["f2", false], ["f3", false]]);
    expect(score.extras).toEqual(["p2"]);
    expect(score.labels[0]?.distance).toBe(8);
  });

  it("respects a custom tolerance and ranges", async () => {
    const labels = [label({ id: "f1", line: 10, endLine: 20 })];
    expect((await scoreFixture(fixture(labels), output([finding({ id: "p1", line: 23 })]), { judge: yes, tolerance: 2 })).labels[0]?.hit).toBe(false);
    expect((await scoreFixture(fixture(labels), output([finding({ id: "p1", line: 22 })]), { judge: yes, tolerance: 2 })).labels[0]?.hit).toBe(true);
    expect((await scoreFixture(fixture(labels), output([finding({ id: "p1", line: 15 })]), { judge: yes, tolerance: 0 })).labels[0]?.distance).toBe(0);
  });

  it("needs the judge to confirm a candidate, and keeps the finding free when it refuses", async () => {
    const labels = [label({ id: "f1", line: 10, description: "first" }), label({ id: "f2", line: 12, description: "second" })];
    const judge: Judge = async (l) => (l.description === "second" ? true : l.description === "first" ? false : null);
    const score = await scoreFixture(fixture(labels), output([finding({ id: "p1", line: 10 })]), { judge });
    expect(score.labels.map((l) => l.hit)).toEqual([false, true]);
    expect(score.judgeCalls).toBe(2);
    expect(score.extras).toEqual([]);
  });

  it("counts unclear verdicts as no", async () => {
    const score = await scoreFixture(fixture([label({ id: "f1" })]), output([finding({ id: "p1" })]), { judge: async () => null });
    expect(score.labels[0]?.hit).toBe(false);
    expect(score.judgeUnclear).toBe(1);
  });

  it("matches one-to-one, nearest first, mustFind before mustNotPost on ties", async () => {
    const labels = [label({ id: "n1", kind: "mustNotPost", reason: "misread", line: 10 }), label({ id: "f1", line: 10 })];
    const score = await scoreFixture(fixture(labels), output([finding({ id: "p1", line: 10 })]), { judge: yes });
    expect(score.labels.find((l) => l.labelId === "f1")?.hit).toBe(true);
    expect(score.labels.find((l) => l.labelId === "n1")?.hit).toBe(false);

    const two = await scoreFixture(fixture([label({ id: "f1", line: 10 })]), output([finding({ id: "p1", line: 14 }), finding({ id: "p2", line: 11 })]), { judge: yes });
    expect(two.labels[0]?.findingId).toBe("p2");
    expect(two.extras).toEqual(["p1"]);
  });

  it("scores a failed replay as all missed with no comments", async () => {
    const score = await scoreFixture(fixture([label({ id: "f1" })]), output([finding({ id: "p1" })], { status: "failed", error: "Incomplete replay at critique" }), { judge: yes });
    expect(score.labels[0]?.hit).toBe(false);
    expect(score.comments).toBe(0);
    expect(score.status).toBe("failed");
  });
});

describe("summarizeRepeat", () => {
  it("aggregates recall, mustNotPost hits, extras, cost and stages", async () => {
    const fx = (id: string, repo: string, labels: EvalLabel[]): ScoredFixture => ({ id, repo, labels });
    const fixtures = [
      fx("a#1", "a", [label({ id: "f1", category: "logic" }), label({ id: "f2", line: 50, category: "docs", inDiff: false }), label({ id: "n1", kind: "mustNotPost", reason: "intended", line: 90 })]),
      fx("b#2", "b", [label({ id: "f1", category: "logic" }), label({ id: "n1", kind: "mustNotPost", reason: "speculative", line: 90 })]),
    ];
    const outA = output([finding({ id: "p1" }), finding({ id: "p2", line: 90 }), finding({ id: "p3", line: 200 })], {
      fixtureId: "a#1",
      repo: "a",
      notes: ["part=0 path=two_turn lookups=1", "part=1 path=degraded lookups=0"],
      calls: [
        { stage: "review_part", label: "t1", model: "m", cached: false, latencyMs: 1000, usage: { inputTokens: 100, cachedInputTokens: 10, outputTokens: 20, reasoningTokens: 5 }, usd: 0.01, planCredits: 0.005, invalidToolArgs: 1 },
        { stage: "critique", label: "c", model: "m", cached: true, latencyMs: 3000, usage: { inputTokens: 50, cachedInputTokens: 0, outputTokens: 10, reasoningTokens: 0 }, usd: 0.02, planCredits: 0.01, truncated: true },
      ],
    });
    const outB = output([], { fixtureId: "b#2", repo: "b", status: "failed", error: "Incomplete replay at part 0" });
    const scores = [await scoreFixture(fixtures[0]!, outA, { judge: yes }), await scoreFixture(fixtures[1]!, outB, { judge: yes })];
    const s = summarizeRepeat(0, fixtures, [outA, outB], scores);
    expect(s.recall).toEqual({ hit: 1, total: 3, rate: 1 / 3 });
    expect(s.recallInDiff).toEqual({ hit: 1, total: 2, rate: 0.5 });
    expect(s.recallCompleted).toEqual({ hit: 1, total: 2, rate: 0.5 });
    expect(s.recallByRepo.b).toEqual({ hit: 0, total: 1, rate: 0 });
    expect(s.recallByCategory.docs).toEqual({ hit: 0, total: 1, rate: 0 });
    // b#2 failed, so its mustNotPost label stays out of the rate instead of counting as clean.
    expect(s.mustNotPost).toEqual({ hit: 1, total: 1, rate: 1 });
    expect(s.mustNotPostByReason.speculative).toBeUndefined();
    expect(s.mustNotPostByReason.intended?.hit).toBe(1);
    expect(s.extras).toBe(1);
    expect(s.comments).toBe(3);
    expect(s.failed).toBe(1);
    expect(s.cost.usd).toBeCloseTo(0.03);
    expect(s.cost.cachedCalls).toBe(1);
    expect(s.stages.parts).toEqual({ two_turn: 1, degraded: 1 });
    expect(s.stages.callsByStage).toEqual({ review_part: 1, critique: 1 });
    expect(s.stages.invalidToolArgs).toBe(1);
    expect(s.stages.truncatedCalls).toBe(1);
    expect(s.stages.failures).toEqual({ part: 1 });
    expect(s.latency.maxMs).toBe(4000);
  });

  it("spread reports mean and sample stdev", () => {
    expect(spread([1, 3])).toEqual({ mean: 2, stdev: Math.SQRT2, min: 1, max: 3 });
    expect(spread([])).toEqual({ mean: 0, stdev: 0, min: 0, max: 0 });
  });

  it("failureStage names the stage that stopped a replay", () => {
    expect(failureStage("Incomplete replay at security_pass")).toBe("security_pass");
    expect(failureStage("fixture budget exhausted after 60 live calls")).toBe("eval budget");
    expect(failureStage(undefined)).toBe("unknown");
  });
});

describe("draft recall", () => {
  it("scores pre-critique drafts with the same matcher, apart from the posted findings", async () => {
    const labels = [label({ id: "f1", line: 10 }), label({ id: "f2", line: 60 }), label({ id: "n1", kind: "mustNotPost", line: 90, reason: "intended" })];
    const drafts = [finding({ id: "d0", line: 11, pass: "logic" }), finding({ id: "d1", line: 61, pass: "state" }), finding({ id: "d2", line: 90, pass: "state" }), finding({ id: "d3", line: 200 })];
    const out = output([finding({ id: "p1", line: 11 })], { drafts });
    const score = await scoreFixture(fixture(labels), out, { judge: yes });
    expect(score.labels.filter((l) => l.hit).map((l) => l.labelId)).toEqual(["f1"]);
    expect(score.drafts).toMatchObject({ count: 4, extras: 1 });
    expect(score.drafts?.labels.map((l) => [l.labelId, l.hit])).toEqual([["f1", true], ["f2", true], ["n1", true]]);

    const s = summarizeRepeat(0, [fixture(labels)], [out], [score]);
    expect(s.recall).toMatchObject({ hit: 1, total: 2 });
    expect(s.drafts).toMatchObject({ recall: { hit: 2, total: 2 }, mustNotPost: { hit: 1, total: 1 }, count: 4, perPr: 4, extras: 1 });
    expect(s.drafts?.byPass).toEqual({ logic: { drafts: 1, mustFind: 1 }, state: { drafts: 2, mustFind: 1 }, side_pass: { drafts: 1, mustFind: 0 } });
  });

  it("scores drafts of a replay that failed after the reviewing stage, and leaves draft metrics out of older runs", async () => {
    const labels = [label({ id: "f1", line: 10 })];
    const failed = output([], { status: "failed", error: "Incomplete replay at critique", drafts: [finding({ id: "d0", line: 10 })] });
    const score = await scoreFixture(fixture(labels), failed, { judge: yes });
    expect(score.labels[0]?.hit).toBe(false);
    expect(score.drafts?.labels[0]?.hit).toBe(true);
    const old = await scoreFixture(fixture(labels), output([]), { judge: yes });
    expect(old.drafts).toBeUndefined();
    expect(summarizeRepeat(0, [fixture(labels)], [output([])], [old]).drafts).toBeNull();
  });
});

describe("judge", () => {
  it("asks a non-thinking yes/no question with both notes", () => {
    const req = judgeRequest("m", { path: "a.ts", line: 3, text: "label text" }, { path: "a.ts", line: 4, endLine: 6, text: "finding text" });
    expect(req.reasoningMode).toBe("none");
    expect(req.temperature).toBe(0);
    expect(req.tools).toBeUndefined();
    const user = req.messages[1]?.content ?? "";
    expect(user).toContain("Note A (line 3):\nlabel text");
    expect(user).toContain("Note B (lines 4-6):\nfinding text");
  });

  it("parses verdicts", () => {
    expect(parseJudgeVerdict("yes")).toBe(true);
    expect(parseJudgeVerdict("**No**.")).toBe(false);
    expect(parseJudgeVerdict("  Yes, same root cause")).toBe(true);
    expect(parseJudgeVerdict("maybe")).toBeNull();
    expect(parseJudgeVerdict("")).toBeNull();
  });
});
