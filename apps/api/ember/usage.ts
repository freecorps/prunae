/**
 * Usage ledger (`usageLedger`, per-org shard): one row per completed LLM call, plus the reactive meters built on it.
 *
 * - `record` inserts a row and (by default) rolls its tokens and cost up onto the matching `reviews` row.
 * - `summaryByEndpoint` reports a rolling 5-hour window and a 7-day window per endpoint. The 7-day window is aligned
 *   to the endpoint's `planStartedAt` (the plan's weekly allowance cycle) when set, otherwise it is a rolling 7 days.
 * - `byReview` breaks one review's spend down by pipeline stage.
 */
import { v } from "@freecorps/ember-server";
import type { Doc, Id } from "./_generated/dataModel";
import { fromAuth, internalMutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";

export const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export const vUsageRecord = {
  endpointId: v.optional(v.id("llmEndpoints")),
  reviewId: v.optional(v.id("reviews")),
  stage: v.string(),
  model: v.string(),
  inputTokens: v.number(),
  cachedInputTokens: v.number(),
  outputTokens: v.number(),
  reasoningTokens: v.number(),
  estimatedUsd: v.number(),
  estimatedPlanCredits: v.number(),
  durationMs: v.number(),
  /** Defaults to the mutation's time. */
  createdAt: v.optional(v.number()),
  /** Add the call to the review's totals (default true). */
  rollupReview: v.optional(v.boolean()),
};

export interface UsageRecordInput {
  endpointId?: Id<"llmEndpoints">;
  reviewId?: Id<"reviews">;
  stage: string;
  model: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  estimatedUsd: number;
  estimatedPlanCredits: number;
  durationMs: number;
  createdAt?: number;
  rollupReview?: boolean;
}

export interface UsageTotals {
  calls: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  estimatedUsd: number;
  estimatedPlanCredits: number;
}

const nonNegative = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);

export function emptyTotals(): UsageTotals {
  return {
    calls: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    estimatedUsd: 0,
    estimatedPlanCredits: 0,
  };
}

export function addToTotals(totals: UsageTotals, row: Doc<"usageLedger">): UsageTotals {
  totals.calls += 1;
  totals.inputTokens += row.inputTokens;
  totals.cachedInputTokens += row.cachedInputTokens;
  totals.outputTokens += row.outputTokens;
  totals.reasoningTokens += row.reasoningTokens;
  totals.estimatedUsd += row.estimatedUsd;
  totals.estimatedPlanCredits += row.estimatedPlanCredits;
  return totals;
}

/** Inserts a ledger row and optionally rolls it up onto its review. Shared by `record` and other mutations. */
export function recordUsage(ctx: MutationCtx, input: UsageRecordInput): Id<"usageLedger"> {
  const row = {
    ...(input.endpointId !== undefined ? { endpointId: input.endpointId } : {}),
    ...(input.reviewId !== undefined ? { reviewId: input.reviewId } : {}),
    stage: input.stage,
    model: input.model,
    inputTokens: nonNegative(input.inputTokens),
    cachedInputTokens: nonNegative(input.cachedInputTokens),
    outputTokens: nonNegative(input.outputTokens),
    reasoningTokens: nonNegative(input.reasoningTokens),
    estimatedUsd: nonNegative(input.estimatedUsd),
    estimatedPlanCredits: nonNegative(input.estimatedPlanCredits),
    durationMs: nonNegative(input.durationMs),
    createdAt: input.createdAt ?? ctx.now,
  };
  const id = ctx.db.insert("usageLedger", row);

  if (input.reviewId !== undefined && input.rollupReview !== false) {
    const review = ctx.db.get(input.reviewId);
    if (review) {
      ctx.db.patch(review._id, {
        totalInputTokens: review.totalInputTokens + row.inputTokens,
        totalCachedTokens: review.totalCachedTokens + row.cachedInputTokens,
        totalOutputTokens: review.totalOutputTokens + row.outputTokens,
        totalReasoningTokens: review.totalReasoningTokens + row.reasoningTokens,
        estimatedUsd: review.estimatedUsd + row.estimatedUsd,
        estimatedPlanCredits: review.estimatedPlanCredits + row.estimatedPlanCredits,
      });
    }
  }
  return id;
}

/** `usage:record`: one completed LLM call (called by `llm:executeCompletion`). */
export const record = internalMutation({
  args: vUsageRecord,
  handler: (ctx, args) => recordUsage(ctx, args),
});

// ---------------------------------------------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------------------------------------------

export interface UsageWindow {
  start: number;
  end: number;
}

/**
 * The 7-day allowance window containing `now`: aligned to `planStartedAt` (`[start + k·7d, start + (k+1)·7d)`) when
 * the plan start is known and not in the future, else the rolling `[now - 7d, now]`.
 */
export function sevenDayWindow(now: number, planStartedAt?: number): UsageWindow & { aligned: boolean } {
  if (planStartedAt !== undefined && Number.isFinite(planStartedAt) && planStartedAt <= now) {
    const cycles = Math.floor((now - planStartedAt) / SEVEN_DAYS_MS);
    const start = planStartedAt + cycles * SEVEN_DAYS_MS;
    return { start, end: start + SEVEN_DAYS_MS, aligned: true };
  }
  return { start: now - SEVEN_DAYS_MS, end: now, aligned: false };
}

export function fiveHourWindow(now: number): UsageWindow {
  return { start: now - FIVE_HOURS_MS, end: now };
}

function endpointRowsSince(ctx: QueryCtx, endpointId: Id<"llmEndpoints">, since: number, until: number) {
  return ctx.db
    .query("usageLedger")
    .withIndex("by_endpoint_time", (q) => q.eq("endpointId", endpointId).gte("createdAt", since).lte("createdAt", until))
    .collect();
}

export interface EndpointUsageSummary {
  endpointId: Id<"llmEndpoints">;
  name: string;
  provider: Doc<"llmEndpoints">["provider"];
  planId?: string;
  planStartedAt?: number;
  maxConcurrency: number;
  now: number;
  fiveHour: UsageWindow & UsageTotals;
  sevenDay: UsageWindow & UsageTotals & { aligned: boolean };
}

export function summarizeEndpoint(ctx: QueryCtx, endpoint: Doc<"llmEndpoints">, now: number): EndpointUsageSummary {
  const five = fiveHourWindow(now);
  const seven = sevenDayWindow(now, endpoint.planStartedAt);
  // Only calls that already happened count, even in an aligned window that ends in the future.
  const rows = endpointRowsSince(ctx, endpoint._id, Math.min(five.start, seven.start), now);
  const fiveTotals = emptyTotals();
  const sevenTotals = emptyTotals();
  for (const row of rows) {
    if (row.createdAt >= five.start) addToTotals(fiveTotals, row);
    if (row.createdAt >= seven.start && row.createdAt < seven.end) addToTotals(sevenTotals, row);
  }
  return {
    endpointId: endpoint._id,
    name: endpoint.name,
    provider: endpoint.provider,
    ...(endpoint.planId !== undefined ? { planId: endpoint.planId } : {}),
    ...(endpoint.planStartedAt !== undefined ? { planStartedAt: endpoint.planStartedAt } : {}),
    maxConcurrency: endpoint.maxConcurrency,
    now,
    fiveHour: { ...five, ...fiveTotals },
    sevenDay: { ...seven, ...sevenTotals },
  };
}

/**
 * Rolling 5h and (plan-aligned) 7d usage per endpoint. `endpointId` narrows to one endpoint; `now` pins the clock
 * (defaults to the query time).
 */
export const summaryByEndpoint = query({
  shard: { org: fromAuth("org") },
  args: { endpointId: v.optional(v.id("llmEndpoints")), now: v.optional(v.number()) },
  handler: (ctx, { endpointId, now }) => {
    const at = now ?? ctx.now;
    const endpoints =
      endpointId !== undefined
        ? [ctx.db.get(endpointId)].filter((e): e is Doc<"llmEndpoints"> => e !== null)
        : ctx.db.query("llmEndpoints").collect();
    return endpoints.map((endpoint) => summarizeEndpoint(ctx, endpoint, at));
  },
});

export interface StageUsage extends UsageTotals {
  stage: string;
  models: string[];
  durationMs: number;
  firstAt: number;
  lastAt: number;
}

/** Per-stage token and cost breakdown of one review, in the order stages first ran. */
export const byReview = query({
  shard: { org: fromAuth("org") },
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) => {
    const rows = ctx.db.query("usageLedger").withIndex("by_review", q => q.eq("reviewId", reviewId)).collect();
    return reviewUsage(rows, reviewId);
  },
});

/** The Costs view follows at most the 20 most recent reviews in one subscription. */
export const byReviews = query({
  shard: { org: fromAuth("org") },
  args: { reviewIds: v.array(v.id("reviews")) },
  handler: (ctx, { reviewIds }) => {
    if (reviewIds.length > 20) throw new RangeError("At most 20 reviews per usage query");
    const ids = [...new Set(reviewIds)];
    if (!ids.length) return [];
    // Do not range-scan random review IDs. One bounded time range covers the current dashboard.
    const groups = new Map<Id<"reviews">, Doc<"usageLedger">[]>();
    // Ledger entries are inserted after the review. Use the immutable insertion time, since
    // callers may backdate createdAt. Limit the scan even if the organization was idle for months.
    const recent = ctx.db.query("reviews").withIndex("by_started").order("desc").take(20)
      .filter(review => ids.includes(review._id));
    if (recent.length) {
      const earliest = Math.min(...recent.map(review => review._creationTime));
      const scanLimit = 4096;
      const rows = ctx.db.query("usageLedger")
        .withIndex("by_creation_time", q => q.gte("_creationTime", earliest))
        .order("desc").take(scanLimit);
      const boundary = rows.length === scanLimit ? rows[rows.length - 1]!._creationTime : -Infinity;
      for (const review of recent) if (review._creationTime > boundary) groups.set(review._id, []);
      for (const row of rows.reverse()) if (row.reviewId) groups.get(row.reviewId)?.push(row);
    }
    return ids.map(reviewId => {
      // Reviews outside the complete batch and stale selections still have the exact per-review index.
      const rows = groups.get(reviewId) ?? ctx.db.query("usageLedger").withIndex("by_review", q => q.eq("reviewId", reviewId)).collect();
      return { reviewId, stages: reviewUsage(rows, reviewId).stages };
    });
  },
});

function reviewUsage(rows: Doc<"usageLedger">[], reviewId: Id<"reviews">) {
  const stages = new Map<string, StageUsage>();
  const totals = emptyTotals();
  let durationMs = 0;
  for (const row of rows) {
    addToTotals(totals, row);
    durationMs += row.durationMs;
    let stage = stages.get(row.stage);
    if (!stage) {
      stage = { stage: row.stage, ...emptyTotals(), models: [], durationMs: 0, firstAt: row.createdAt, lastAt: row.createdAt };
      stages.set(row.stage, stage);
    }
    addToTotals(stage, row);
    stage.durationMs += row.durationMs;
    stage.firstAt = Math.min(stage.firstAt, row.createdAt);
    stage.lastAt = Math.max(stage.lastAt, row.createdAt);
    if (!stage.models.includes(row.model)) stage.models.push(row.model);
  }
  return {
    reviewId,
    totals: { ...totals, durationMs },
    stages: [...stages.values()].sort((a, b) => a.firstAt - b.firstAt || a.stage.localeCompare(b.stage)),
  };
}
