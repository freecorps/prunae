import { v } from "@freecorps/ember-server";
import { buildPulse, countFindings } from "../src/overview/pulse.ts";
import type { Id } from "./_generated/dataModel";
import { fromAuth, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { DAY_MS, dayOf, HOUR_MS, reviewCounts, reviewsReady } from "./rollups";
import { hourlySpend } from "./usage";

/** Refresh once per affected review in the same mutation as status, feedback or verification changes. */
export function refreshPulse(ctx: MutationCtx, reviewId: Id<"reviews">) {
  const review = ctx.db.get(reviewId);
  if (!review) return;
  const counts = reviewCounts(ctx, reviewId);
  const old = review.pulseCounts;
  // An unchanged review is not written: every list of reviews would re-run.
  if (old?.version === 2 && old.fixed === counts.fixed && old.posted === counts.posted && old.accepted === counts.accepted && old.rejected === counts.rejected) return;
  ctx.db.patch(reviewId, { pulseCounts: counts });
}

const MAX_DAYS = 60;
const DEFAULT_DAYS = 14;
/** Reviews one dashboard query reads, newest first: with the bounds below, always under Ember's 16,384 documents. */
const MAX_REVIEWS = 8_000;
/** `pulse` stops counting reviews that have no counters yet once it has read this many findings. */
const MAX_LEGACY_FINDINGS = 4_000;

/** Reviews started in `[from, to]`, newest first. */
function reviewsStarted(ctx: QueryCtx, from: number, to: number) {
  return ctx.db
    .query("reviews")
    .withIndex("by_started", (q) => q.gte("startedAt", from).lte("startedAt", to))
    .order("desc")
    .take(MAX_REVIEWS);
}

/**
 * `overview:pulse`: the active organization's last `days` (default 14) as rolling daily buckets — reviews started,
 * median duration of completed reviews, published findings, explicit votes and verified fixes, and LLM spend from the usage ledger — plus the current and previous 7-day windows for deltas.
 * Findings count on the day of their review's start.
 *
 * Spend has hour granularity: an hour counts on the day its start falls in, so a call can land one slice early, and
 * the part of the oldest hour inside the span is left out. The hour in progress is as of the last finished review.
 * `spendPartial` is set while the hourly rollup is being built and older spend is missing.
 */
export const pulse = query({
  shard: { org: fromAuth("org") },
  args: { now: v.optional(v.number()), days: v.optional(v.number()) },
  handler: (ctx, { now, days }) => {
    const at = now ?? ctx.now;
    const span = Math.max(DEFAULT_DAYS, Math.min(MAX_DAYS, Math.floor(days ?? DEFAULT_DAYS)));
    const since = at - span * DAY_MS;

    const reviews = reviewsStarted(ctx, since, at);
    // Reviews start with counters. Rows from before them are counted here until the rollup backfill reaches them.
    let left = MAX_LEGACY_FINDINGS;
    let feedbackPartial = reviews.length === MAX_REVIEWS;
    for (const review of reviews) {
      if (review.pulseCounts?.version === 2) continue;
      if (left <= 0) {
        feedbackPartial = true;
        break;
      }
      const findings = ctx.db.query("findings").withIndex("by_review", (q) => q.eq("reviewId", review._id)).take(left + 1);
      if (findings.length > left) {
        feedbackPartial = true;
        break;
      }
      left -= findings.length;
      review.pulseCounts = countFindings(findings);
    }

    const endpoints = ctx.db.query("llmEndpoints").collect();
    const { spend, partial } = hourlySpend(ctx, endpoints.map((endpoint) => endpoint._id), since, at);
    return { ...buildPulse({ now: at, days: span, reviews, findings: [], spend }), ...(feedbackPartial ? { feedbackPartial: true as const } : {}), ...(partial ? { spendPartial: true as const } : {}) };
  },
});

/**
 * Estimated cost of reviews started in the selected window (1 hour to 90 days), independent of the per-repo list
 * limit. A review's cost joins when the review ends, so this re-runs per review and not per LLM call.
 *
 * Whole UTC days come from the daily rollup and the days the window cuts from their reviews, so both edges are exact.
 */
export const repositoryCosts = query({
  shard: { org: fromAuth("org") },
  args: { now: v.optional(v.number()), hours: v.optional(v.number()) },
  handler: (ctx, { now, hours = 30 * 24 }) => {
    const at = now ?? ctx.now;
    const since = at - Math.max(1, Math.min(90 * 24, Math.floor(hours))) * HOUR_MS;
    const totals = new Map<Id<"repositories">, number>();
    const add = (repoId: Id<"repositories">, usd: number) => totals.set(repoId, (totals.get(repoId) ?? 0) + usd);
    const addReviews = (from: number, to: number) => {
      for (const review of reviewsStarted(ctx, from, to)) add(review.repoId, review.estimatedUsd);
    };

    const firstWholeDay = Math.ceil(since / DAY_MS) * DAY_MS;
    const today = dayOf(at);
    if (firstWholeDay > today || !reviewsReady(ctx)) {
      addReviews(since, at);
    } else {
      if (since < firstWholeDay) addReviews(since, firstWholeDay - 1);
      // `at` cuts its day only when a review started after it (a pinned clock).
      const cut = ctx.db
        .query("reviews")
        .withIndex("by_started", (q) => q.gt("startedAt", at).lt("startedAt", today + DAY_MS))
        .first();
      if (cut) addReviews(today, at);
      const days = ctx.db
        .aggregate("reviews", "cost_by_day")
        .range((q) => q.gte("startedDay", firstWholeDay).lte("startedDay", cut ? today - DAY_MS : today));
      for (const { group: [, repoId], sum } of days) add(repoId, sum.estimatedUsd);
    }
    return Object.fromEntries(totals);
  },
});
