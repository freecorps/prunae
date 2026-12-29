// Overview pulse: rolling daily buckets, 7-day deltas, finding outcomes and spend, computed on the org shard.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { buildPulse, countFindings, DAY_MS, findingOutcome, median } from "../src/overview/pulse.ts";

const BASE = "http://prunae.test";
const ADMIN = { authorization: "Bearer admin-secret", "content-type": "application/json" };
const userOf = (shard: string) => ({
  authorization: `Bearer user:ana|ana@example.com|Ana|${shard.replace(/^org:/, "")}`,
  "content-type": "application/json",
});

async function insert(shard: string, table: string, doc: Record<string, unknown>): Promise<string> {
  const res = await SELF.fetch(`${BASE}/api/_ember/data/insert`, { method: "POST", headers: ADMIN, body: JSON.stringify({ shard, table, doc }) });
  const body = (await res.json()) as any;
  expect(body.ok, JSON.stringify(body)).toBe(true);
  return typeof body.value === "string" ? body.value : (body.value.id ?? body.value._id);
}

async function query(fn: string, args: unknown, shard: string): Promise<any> {
  const res = await SELF.fetch(`${BASE}/api/query`, { method: "POST", headers: userOf(shard), body: JSON.stringify({ fn, args, shard }) });
  const body = (await res.json()) as any;
  expect(res.status, JSON.stringify(body)).toBe(200);
  return body.value;
}

const NOW = Date.UTC(2026, 11, 16, 12);

describe("pulse aggregation", () => {
  it("classifies finding outcomes: acted on, dismissed, unrated", () => {
    expect(findingOutcome({ createdAt: 0, status: "draft", feedback: "helpful" })).toBe("draft");
    expect(findingOutcome({ createdAt: 0, status: "posted" })).toBe("open");
    expect(findingOutcome({ createdAt: 0, status: "posted", feedback: "helpful" })).toBe("accepted");
    expect(findingOutcome({ createdAt: 0, status: "resolved" })).toBe("open");
    expect(findingOutcome({ createdAt: 0, status: "posted", verification: "fixed" })).toBe("open");
    expect(findingOutcome({ createdAt: 0, status: "dismissed" })).toBe("draft");
    expect(findingOutcome({ createdAt: 0, status: "posted", feedback: "dismiss" })).toBe("rejected");
    // A retraction is a negative vote even when an older verifier called it fixed.
    expect(findingOutcome({ createdAt: 0, status: "dismissed", publication: "inline", feedback: "dismiss", verification: "fixed" })).toBe("rejected");
  });

  it("excludes both legacy and explicit retractions from verified fixes", () => {
    const legacy = { createdAt: NOW, status: "dismissed", feedback: "dismiss", githubCommentId: 7, verification: "fixed" } as const;
    expect(countFindings([legacy])).toMatchObject({ posted: 1, rejected: 1, fixed: 0 });
    const retracted = { createdAt: NOW, status: "resolved", verification: "fixed", retracted: true } as const;
    expect(countFindings([retracted])).toMatchObject({ posted: 1, rejected: 0, fixed: 0 });
    expect(countFindings([{ ...retracted, retracted: false }]).fixed).toBe(1);
  });

  it("ignores internal drops and counts fixes independently of votes", () => {
    const findings = [
      ...Array.from({ length: 100 }, () => ({ createdAt: NOW, status: "dismissed" as const })),
      { createdAt: NOW, status: "posted", feedback: "helpful" },
      { createdAt: NOW, status: "dismissed", feedback: "dismiss", githubCommentId: 7, verification: "fixed" },
      { createdAt: NOW, status: "resolved", verification: "fixed" },
      { createdAt: NOW, status: "resolved" },
    ] as const;
    const pulse = buildPulse({ now: NOW, days: 14, reviews: [], findings, spend: [] });
    expect(pulse.current).toMatchObject({ posted: 4, accepted: 1, rejected: 1, fixed: 1, precision: 0.5 });
  });

  it("counts retries once per repository and rolling window, excluding canceled rounds", () => {
    const base = { repoId: "a", prNumber: 42, startedAt: NOW, status: "completed", filesReviewed: 0 } as const;
    const pulse = buildPulse({ now: NOW, days: 14, findings: [], spend: [], reviews: [
      base, { ...base, filesReviewed: 1 }, { ...base, filesReviewed: 2 },
      { ...base, repoId: "b", status: "failed" }, { ...base, prNumber: 99, status: "canceled" },
      { ...base, startedAt: NOW - 7 * DAY_MS - 1 }, { ...base, startedAt: NOW - 7 * DAY_MS, prNumber: 44 },
    ] });
    expect(pulse.current).toMatchObject({ pullRequests: 3, coveredPullRequests: 1 });
    expect(pulse.previous).toMatchObject({ pullRequests: 1, coveredPullRequests: 0 });
  });

  it("takes the median of odd and even samples", () => {
    expect(median([])).toBeNull();
    expect(median([30, 10, 20])).toBe(20);
    expect(median([40, 10, 20, 30])).toBe(25);
  });

  it("buckets by rolling days and compares the last 7 days with the 7 before", () => {
    const at = (daysAgo: number) => NOW - daysAgo * DAY_MS + 1000;
    const pulse = buildPulse({
      now: NOW,
      days: 14,
      reviews: [
        { startedAt: at(1), completedAt: at(1) + 60_000, status: "completed" },
        { startedAt: at(1), completedAt: at(1) + 180_000, status: "completed" },
        { startedAt: at(3), status: "reviewing" },
        { startedAt: at(9), completedAt: at(9) + 120_000, status: "completed" },
        { startedAt: at(20), completedAt: at(20) + 1, status: "completed" }, // outside the span
      ],
      findings: [
        { createdAt: at(1), status: "posted", feedback: "helpful" },
        { createdAt: at(1), status: "posted" },
        { createdAt: at(2), status: "dismissed", publication: "summary", feedback: "dismiss" },
        { createdAt: at(2), status: "draft" },
        { createdAt: at(10), status: "resolved" },
      ],
      spend: [
        { createdAt: at(0.5), estimatedUsd: 1.5, estimatedPlanCredits: 0.5 },
        { createdAt: at(8), estimatedUsd: 2, estimatedPlanCredits: 1 },
      ],
    });

    expect(pulse.days).toHaveLength(14);
    expect(pulse.days[13]?.start).toBe(NOW - DAY_MS);
    expect(pulse.current).toMatchObject({
      start: NOW - 7 * DAY_MS,
      end: NOW,
      reviews: 3,
      completed: 2,
      medianDurationMs: 120_000,
      posted: 3,
      accepted: 1,
      rejected: 1,
      spendUsd: 1.5,
      spendCredits: 0.5,
      precision: 0.5,
    });
    expect(pulse.previous).toMatchObject({ reviews: 1, medianDurationMs: 120_000, posted: 1, accepted: 0, precision: null, spendUsd: 2 });
    expect(pulse.days.reduce((sum, d) => sum + d.reviews, 0)).toBe(4);
  });

  it("reports no precision until a finding has an outcome", () => {
    const pulse = buildPulse({ now: NOW, days: 14, reviews: [], findings: [{ createdAt: NOW - 1000, status: "posted" }], spend: [] });
    expect(pulse.current.posted).toBe(1);
    expect(pulse.current.precision).toBeNull();
    expect(pulse.current.medianDurationMs).toBeNull();
  });
});

describe("overview:pulse", () => {
  it("aggregates the caller's org shard only", async () => {
    const shard = "org:pulse-alpha";
    const repoId = await insert(shard, "repositories", {
      githubRepoId: 77_001,
      owner: "pulse-alpha",
      name: "svc",
      fullName: "pulse-alpha/svc",
      defaultBranch: "main",
      enabled: true,
      autoReview: true,
      timeBudgetSeconds: 300,
      updatedAt: NOW,
    });
    const review = (startedAt: number, completedAt?: number) => ({
      repoId,
      prNumber: 1,
      prTitle: "change",
      prAuthor: "dev",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      trigger: "opened",
      status: completedAt === undefined ? "reviewing" : "completed",
      ...(completedAt === undefined ? {} : { completedAt, verdict: "comment" }),
      filesChanged: 1,
      filesReviewed: 1,
      filesSkipped: 0,
      findingsPosted: 1,
      totalInputTokens: 0,
      totalCachedTokens: 0,
      totalOutputTokens: 0,
      totalReasoningTokens: 0,
      estimatedUsd: 0,
      estimatedPlanCredits: 0,
      startedAt,
    });
    const recent = await insert(shard, "reviews", { ...review(NOW - 2 * DAY_MS, NOW - 2 * DAY_MS + 90_000), pulseCounts: { posted: 100, rejected: 99, accepted: 1 } });
    await insert(shard, "reviews", review(NOW - DAY_MS));
    const finding = (status: string, extra: Record<string, unknown> = {}) => ({
      reviewId: recent,
      repoId,
      prNumber: 1,
      path: "src/a.ts",
      line: 1,
      severity: "medium",
      category: "correctness",
      confidence: 0.8,
      title: "t",
      body: "b",
      status,
      createdAt: NOW - 2 * DAY_MS,
      ...extra,
    });
    await insert(shard, "findings", finding("posted", { feedback: "helpful" }));
    await insert(shard, "findings", finding("posted", { feedback: "dismiss" }));
    const unrated = await insert(shard, "findings", finding("posted", { publication: "summary" }));
    const endpointId = await insert(shard, "llmEndpoints", {
      name: "od",
      provider: "opendesign",
      baseUrl: "https://example.test/v1",
      secretRef: "OPENDESIGN_API_KEY",
      maxConcurrency: 10,
      headroomSlots: 2,
      costScale: 1,
      enabled: true,
      updatedAt: NOW,
    });
    await insert(shard, "usageLedger", {
        endpointId,
        stage: "review_part",
        model: "m",
        inputTokens: 1,
        cachedInputTokens: 0,
        outputTokens: 1,
        reasoningTokens: 0,
        estimatedUsd: 0.25,
        estimatedPlanCredits: 0.1,
        durationMs: 1,
        createdAt: NOW - 3 * DAY_MS,
    });

    const pulse = await query("overview:pulse", { now: NOW }, shard);
    expect(pulse.days).toHaveLength(14);
    expect(pulse.current).toMatchObject({ reviews: 2, completed: 1, pullRequests: 1, coveredPullRequests: 1, medianDurationMs: 90_000, posted: 3, accepted: 1, rejected: 1, precision: 0.5 });
    expect(pulse.current.spendUsd).toBeCloseTo(0.25, 10);
    expect(pulse.previous.reviews).toBe(0);

    // Legacy reviews acquire counters on feedback, and subsequent changes replace the previous outcome.
    for (const feedback of ["dismiss", "helpful"]) {
      const response = await SELF.fetch(`${BASE}/api/mutation`, {
        method: "POST", headers: userOf(shard),
        body: JSON.stringify({ fn: "findings:feedback", args: { findingId: unrated, feedback }, shard }),
      });
      expect(response.status).toBe(200);
      const updated = await query("overview:pulse", { now: NOW }, shard);
      expect(updated.current).toMatchObject({
        posted: 3, accepted: feedback === "helpful" ? 2 : 1, rejected: feedback === "dismiss" ? 2 : 1,
      });
    }

    // A second org with its own review sees only that one, and alpha's numbers are untouched by it.
    await insert("org:pulse-beta", "reviews", review(NOW - 3 * DAY_MS));
    const other = await query("overview:pulse", { now: NOW }, "org:pulse-beta");
    expect(other.current).toMatchObject({ reviews: 1, completed: 0, posted: 0 });
    expect(other.current.spendUsd).toBe(0);
    const again = await query("overview:pulse", { now: NOW }, shard);
    expect(again.current.reviews).toBe(2);

    await insert(shard, "reviews", { ...review(NOW - 30 * DAY_MS), estimatedUsd: 0.25 });
    await insert(shard, "reviews", { ...review(NOW - DAY_MS), estimatedUsd: 0.5 });
    await insert(shard, "reviews", { ...review(NOW - 31 * DAY_MS), estimatedUsd: 10 });
    expect(await query("overview:repositoryCosts", { now: NOW }, shard)).toEqual({ [repoId]: 0.75 });
    expect(await query("overview:repositoryCosts", { now: NOW, hours: 24 }, shard)).toEqual({ [repoId]: 0.5 });
    expect(await query("overview:repositoryCosts", { now: NOW, hours: 90 * 24 }, shard)).toEqual({ [repoId]: 10.75 });
    expect(await query("overview:repositoryCosts", { now: NOW }, "org:pulse-beta")).toEqual({ [repoId]: 0 });
  });
});
