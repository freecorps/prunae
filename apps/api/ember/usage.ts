/**
 * Usage ledger (`usageLedger`, per-org shard): one row per completed LLM call, plus the reactive meters built on it.
 *
 * - `record` inserts a row (which moves the hourly rollup, `rollups.ts`) and by default adds its tokens and cost to the
 *   review it belongs to.
 * - `summaryByEndpoint` reports a rolling 5-hour window and a 7-day window per endpoint. The 7-day window is aligned
 *   to the endpoint's `planStartedAt` (the plan's weekly allowance cycle) when set, otherwise it is a rolling 7 days.
 *   RouterPlus also has a monthly window anchored to the subscription date, or a rolling 30-day estimate.
 *   Whole hours come from the rollup; ledger rows are read only for the hours a window cuts.
 * - `byReview` breaks one review's spend down by pipeline stage.
 */
import { v } from "@freecorps/ember-server";
import type { Doc, Id } from "./_generated/dataModel";
import { fromAuth, internalMutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { addReviewUsage, ensureBackfill, HOUR_MS, hourOf, ledgerReady } from "./rollups";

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

/** Adds one ledger row, or the sums of an hour's `calls`. */
export function addToTotals(totals: UsageTotals, row: Omit<UsageTotals, "calls">, calls = 1): UsageTotals {
  totals.calls += calls;
  totals.inputTokens += row.inputTokens;
  totals.cachedInputTokens += row.cachedInputTokens;
  totals.outputTokens += row.outputTokens;
  totals.reasoningTokens += row.reasoningTokens;
  totals.estimatedUsd += row.estimatedUsd;
  totals.estimatedPlanCredits += row.estimatedPlanCredits;
  return totals;
}

/**
 * Inserts a ledger row and optionally adds it to its review. Shared by `record` and other mutations, and the only place
 * that inserts one: a row without `hour` is missing from the hourly rollup until a backfill stamps it.
 */
export function recordUsage(ctx: MutationCtx, input: UsageRecordInput): Id<"usageLedger"> {
  const createdAt = input.createdAt ?? ctx.now;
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
    createdAt,
    hour: hourOf(createdAt),
  };
  const id = ctx.db.insert("usageLedger", row);

  ensureBackfill(ctx);
  if (input.reviewId !== undefined && input.rollupReview !== false) {
    addReviewUsage(ctx, input.reviewId, {
      totalInputTokens: row.inputTokens,
      totalCachedTokens: row.cachedInputTokens,
      totalOutputTokens: row.outputTokens,
      totalReasoningTokens: row.reasoningTokens,
      estimatedUsd: row.estimatedUsd,
      estimatedPlanCredits: row.estimatedPlanCredits,
    });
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

/** Restore the original renewal day after a shorter month (Jan 31 -> Feb 28 -> Mar 31). */
export function monthlyWindow(now: number, planStartedAt?: number): UsageWindow & { aligned: boolean } {
  if (planStartedAt === undefined || !Number.isFinite(new Date(planStartedAt).getTime()) || planStartedAt > now) {
    return { start: now - 30 * 24 * HOUR_MS, end: now, aligned: false };
  }
  const anchor = new Date(planStartedAt);
  const today = new Date(now);
  const boundary = (offset: number) => {
    const date = new Date(anchor);
    date.setUTCFullYear(today.getUTCFullYear(), today.getUTCMonth() + offset + 1, 0);
    date.setUTCDate(Math.min(anchor.getUTCDate(), date.getUTCDate()));
    return date.getTime();
  };
  const offset = boundary(0) > now ? -1 : 0;
  return { start: boundary(offset), end: boundary(offset + 1), aligned: true };
}

export function fiveHourWindow(now: number): UsageWindow {
  return { start: now - FIVE_HOURS_MS, end: now };
}

/** Ledger rows one query may read for the hours its windows cut. A busier hour than what is left counts whole. */
const EDGE_ROWS = 8_000;
/** Ledger rows one query may read, newest first, while the rollup is not ready. */
const SCAN_ROWS = 8_000;
/** The same for `hourlySpend`, whose caller also reads reviews. */
const SPEND_SCAN_ROWS = 4_000;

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
  monthly?: UsageWindow & UsageTotals & { aligned: boolean };
  /** Older calls are missing: the rollup is still being built and the raw scan hit its bound. */
  partial?: true;
}

/** The usage windows of each endpoint. Only calls that already happened count, even in an aligned window that ends later. */
export function summarizeEndpoints(ctx: QueryCtx, endpoints: readonly Doc<"llmEndpoints">[], now: number): EndpointUsageSummary[] {
  const days = endpoints.some((e) => e.provider === "routerplus") ? 31 : 7;
  const totals = ledgerReady(ctx) ? rollupTotals(ctx, now, days) : scanTotals(ctx, now, Math.floor(SCAN_ROWS / Math.max(1, endpoints.length)));
  return endpoints.map((endpoint) => {
    const five = fiveHourWindow(now);
    const seven = sevenDayWindow(now, endpoint.planStartedAt);
    const month = endpoint.provider === "routerplus" ? monthlyWindow(now, endpoint.planStartedAt) : undefined;
    const [fiveTotals, sevenTotals, partial, monthTotals] = totals(endpoint._id, five.start, seven.start, month?.start);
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
      ...(month && monthTotals ? { monthly: { ...month, ...monthTotals } } : {}),
      ...(partial ? { partial } : {}),
    };
  });
}

/** Totals from each window start through now, and whether the raw scan left rows out. */
type WindowTotals = (
  endpointId: Id<"llmEndpoints">, fiveStart: number, sevenStart: number, monthStart?: number,
) => [five: UsageTotals, seven: UsageTotals, partial: boolean, monthly: UsageTotals | undefined];

function endpointRows(ctx: QueryCtx, endpointId: Id<"llmEndpoints">, from: number, to: number) {
  return ctx.db
    .query("usageLedger")
    .withIndex("by_endpoint_time", (q) => q.eq("endpointId", endpointId).gte("createdAt", from).lte("createdAt", to))
    .order("desc");
}

function rollupTotals(ctx: QueryCtx, now: number, days: number): WindowTotals {
  const currentHour = hourOf(now);
  // One aggregate scan covers all windows, including calendar months for Pass endpoints.
  const hours = ctx.db
    .aggregate("usageLedger", "by_hour")
    .range((q) => q.gte("hour", hourOf(now - days * 24 * HOUR_MS)).lte("hour", currentHour));
  let edgeRows = EDGE_ROWS;

  return (endpointId, fiveStart, sevenStart, monthStart) => {
    // `now` cuts its hour only when a call is dated after it (a pinned clock).
    const later = ctx.db
      .query("usageLedger")
      .withIndex("by_endpoint_time", (q) => q.eq("endpointId", endpointId).gt("createdAt", now).lt("createdAt", currentHour + HOUR_MS))
      .first();
    const sumFrom = (start: number) => {
      const totals = emptyTotals();
      for (const { group: [hour, id], count, sum } of hours) {
        if (id !== endpointId || hour === undefined || hour + HOUR_MS <= start) continue;
        const cut = hour < start || (hour === currentHour && later !== null);
        if (!cut || count > edgeRows) {
          addToTotals(totals, sum, count);
          continue;
        }
        edgeRows -= count;
        const rows = endpointRows(ctx, endpointId, Math.max(hour, start), Math.min(hour + HOUR_MS, now)).collect();
        for (const row of rows) if (row.createdAt < hour + HOUR_MS) addToTotals(totals, row);
      }
      return totals;
    };
    return [sumFrom(fiveStart), sumFrom(sevenStart), false, monthStart === undefined ? undefined : sumFrom(monthStart)];
  };
}

function scanTotals(ctx: QueryCtx, now: number, limit: number): WindowTotals {
  return (endpointId, fiveStart, sevenStart, monthStart) => {
    const five = emptyTotals();
    const seven = emptyTotals();
    const month = emptyTotals();
    const rows = endpointRows(ctx, endpointId, Math.min(fiveStart, sevenStart, monthStart ?? now), now).take(limit);
    for (const row of rows) {
      if (row.createdAt >= fiveStart) addToTotals(five, row);
      if (row.createdAt >= sevenStart) addToTotals(seven, row);
      if (monthStart !== undefined && row.createdAt >= monthStart) addToTotals(month, row);
    }
    return [five, seven, rows.length === limit, month];
  };
}

export interface HourSpend {
  createdAt: number;
  estimatedUsd: number;
  estimatedPlanCredits: number;
}

/**
 * Spend of the given endpoints since `since`, one entry per hour dated at its start. The hour in progress is as of the
 * last finished review (`currentHourSpend`), so a subscriber does not re-run on every call.
 */
export function hourlySpend(ctx: QueryCtx, endpointIds: readonly Id<"llmEndpoints">[], since: number, now: number): { spend: HourSpend[]; partial: boolean } {
  if (!ledgerReady(ctx)) {
    const limit = Math.floor(SPEND_SCAN_ROWS / Math.max(1, endpointIds.length));
    const scans = endpointIds.map((id) => endpointRows(ctx, id, since, now).take(limit));
    return { spend: scans.flat(), partial: scans.some((rows) => rows.length === limit) };
  }
  const known = new Set(endpointIds);
  const currentHour = hourOf(ctx.now);
  const spend: HourSpend[] = ctx.db
    .aggregate("usageLedger", "by_hour")
    .range((q) => q.gte("hour", since).lt("hour", Math.min(currentHour, now + 1)))
    .flatMap(({ group: [hour, id], sum }) =>
      hour !== undefined && id && known.has(id)
        ? [{ createdAt: hour, estimatedUsd: sum.estimatedUsd, estimatedPlanCredits: sum.estimatedPlanCredits }]
        : [],
    );
  const current = ctx.db.query("currentHourSpend").first();
  if (current?.hour === currentHour && currentHour <= now) {
    for (const { endpointId, ...cost } of current.endpoints) if (known.has(endpointId)) spend.push({ createdAt: currentHour, ...cost });
  }
  return { spend, partial: false };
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
    return summarizeEndpoints(ctx, endpoints, at);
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
