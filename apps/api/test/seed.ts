// Test-only functions of the test Worker (`test/worker.ts`): bulk rows and counters the public API does not offer.
import { v } from "@freecorps/ember-server";
import { internalAction, internalMutation, internalQuery } from "../ember/_generated/server";

const call = { stage: "review_part", model: "m", inputTokens: 10, cachedInputTokens: 0, outputTokens: 1, reasoningTokens: 0, durationMs: 1 };

/** `count` ledger rows from before the hourly rollup (no `hour`), `stepMs` apart, the oldest at `from`. $0.25 each. */
export const oldLedger = internalMutation({
  args: { endpointId: v.id("llmEndpoints"), from: v.number(), stepMs: v.number(), count: v.number() },
  handler: (ctx, { endpointId, from, stepMs, count }) => {
    for (let i = 0; i < count; i++) {
      ctx.db.insert("usageLedger", { ...call, endpointId, estimatedUsd: 0.25, estimatedPlanCredits: 0.5, createdAt: from + i * stepMs });
    }
    return null;
  },
});

export const endpoint = internalMutation({
  args: { name: v.string(), planStartedAt: v.optional(v.number()) },
  handler: (ctx, args) =>
    ctx.db.insert("llmEndpoints", {
      ...args, provider: "openai", baseUrl: "https://example.test/v1", secretRef: "OPENAI_API_KEY", maxConcurrency: 4, headroomSlots: 1,
      costScale: 1, enabled: true, updatedAt: 0,
    }),
});

/** `endpoints:remove` for an endpoint nothing refers to. */
export const removeEndpoint = internalMutation({
  args: { endpointId: v.id("llmEndpoints") },
  handler: (ctx, { endpointId }) => void ctx.db.delete(endpointId),
});

export const repository = internalMutation({
  args: { name: v.string() },
  handler: (ctx, { name }) =>
    ctx.db.insert("repositories", {
      githubRepoId: 1, owner: "acme", name, fullName: `acme/${name}`, defaultBranch: "main", enabled: true, autoReview: true, timeBudgetSeconds: 300,
      updatedAt: 0,
    }),
});

/** A review as inserted before the rollups: no counters, with `posted` posted findings. */
export const review = internalMutation({
  args: { repoId: v.id("repositories"), startedAt: v.number(), usd: v.number(), posted: v.number(), active: v.optional(v.boolean()) },
  handler: (ctx, { repoId, startedAt, usd, posted, active }) => {
    const reviewId = ctx.db.insert("reviews", {
      repoId, prNumber: 1, prTitle: "t", prAuthor: "dev", baseSha: "a", headSha: "b", trigger: "opened",
      ...(active ? { status: "reviewing" as const } : { status: "completed" as const, completedAt: startedAt + 60_000 }),
      filesChanged: 1, filesReviewed: 1, filesSkipped: 0, findingsPosted: posted, totalInputTokens: 0, totalCachedTokens: 0, totalOutputTokens: 0,
      totalReasoningTokens: 0, estimatedUsd: usd, estimatedPlanCredits: 0, startedAt,
    });
    for (let i = 0; i < posted; i++) {
      ctx.db.insert("findings", {
        reviewId, repoId, prNumber: 1, path: "a.ts", line: i + 1, severity: "low", category: "c", confidence: 1, title: "t", body: "b", status: "posted",
        createdAt: startedAt,
      });
    }
    return reviewId;
  },
});

export const finish = internalMutation({
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) => ctx.db.patch(reviewId, { status: "completed", completedAt: ctx.now }),
});

/** Exercise the scheduled callback without waiting for the real provider reset. */
export const makeRetryDue = internalMutation({
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) => ctx.db.patch(reviewId, { quotaRetryAt: ctx.now - 1 }),
});

/** An interrupted pre-upgrade job already passed the review and moved on to the ledger. */
export const legacyLedgerJob = internalMutation({
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) => {
    ctx.db.patch(reviewId, { pulseCounts: { posted: 100, accepted: 1, rejected: 99 } });
    ctx.db.insert("rollupBackfill", { table: "usageLedger", cursor: "legacy-ledger-cursor", updatedAt: ctx.now });
  },
});

export const pulseState = internalQuery({
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) => ({
    job: ctx.db.query("rollupBackfill").first(),
    counts: ctx.db.get(reviewId)?.pulseCounts,
    migration: ctx.db.query("pulseMigration").first(),
  }),
});

/** Makes the next step scan every row again. */
export const restartBackfill = internalMutation({
  args: {},
  handler: (ctx) => void ctx.db.insert("rollupBackfill", { table: "reviews", cursor: null, updatedAt: ctx.now }),
});

/** Calls and cost of the hourly rollup beside the ledger's own, and how far the backfill is. */
export const audit = internalQuery({
  args: {},
  handler: (ctx) => {
    const groups = ctx.db.aggregate("usageLedger", "by_hour").range();
    const hours = ctx.db.sql(v.object({ hour: v.number(), calls: v.number(), usd: v.number() }))`
      SELECT CAST("createdAt" / 3600000 AS INTEGER) * 3600000 AS hour, count(*) AS calls, sum("estimatedUsd") AS usd
      FROM "usageLedger" GROUP BY 1 ORDER BY 1`;
    const rollup = new Map<number | undefined, { calls: number; usd: number }>();
    for (const { group: [hour], count, sum } of groups) {
      const total = rollup.get(hour) ?? { calls: 0, usd: 0 };
      rollup.set(hour, { calls: total.calls + count, usd: total.usd + sum.estimatedUsd });
    }
    return {
      ledger: hours,
      rollup: [...rollup].filter(([hour]) => hour !== undefined).map(([hour, total]) => ({ hour, ...total })),
      unstamped: rollup.get(undefined)?.calls ?? 0,
      running: ctx.db.query("rollupBackfill").first() !== null,
      reviewsInFlight: ctx.db.query("reviewUsage").collect().length,
    };
  },
});

/** Ids of the active rules the vector index returns for a text, closest first. */
export const similarRules = internalAction({
  args: { text: v.string() },
  handler: async (ctx, { text }): Promise<string[]> =>
    (await ctx.vectorSearch("learnedRules", "semantic", { text, limit: 100, filter: { active: true } })).map((hit) => hit._id),
});

/** The only `codeIndexes` row of the shard. */
export const codeIndex = internalQuery({ args: {}, handler: ctx => ctx.db.query("codeIndexes").first() ?? null });
