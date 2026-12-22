import { v } from "@freecorps/ember-server";
import { buildPulse, countFindings, DAY_MS, type PulseSpend } from "../src/overview/pulse.ts";
import type { Id } from "./_generated/dataModel";
import { fromAuth, query, type MutationCtx, type QueryCtx } from "./_generated/server";

function countsFor(ctx: QueryCtx | MutationCtx, reviewId: Id<"reviews">) {
  return countFindings(ctx.db.query("findings").withIndex("by_review", q => q.eq("reviewId", reviewId)).collect());
}

/** Refresh once per affected review in the same mutation as status, feedback or verification changes. */
export function refreshPulse(ctx: MutationCtx, reviewId: Id<"reviews">) {
  if (ctx.db.get(reviewId)) ctx.db.patch(reviewId, { pulseCounts: countsFor(ctx, reviewId) });
}

const MAX_DAYS = 60;
const DEFAULT_DAYS = 14;

/**
 * `overview:pulse`: the active organization's last `days` (default 14) as rolling daily buckets — reviews started,
 * median duration of completed reviews, posted findings and their outcomes (helpful / resolved / fix-verified vs.
 * dismissed), and LLM spend from the usage ledger — plus the current and previous 7-day windows for deltas.
 * Findings count on the day of their review's start; spend on the day of each call.
 */
export const pulse = query({
  shard: { org: fromAuth("org") },
  args: { now: v.optional(v.number()), days: v.optional(v.number()) },
  handler: (ctx, { now, days }) => {
    const at = now ?? ctx.now;
    const span = Math.max(DEFAULT_DAYS, Math.min(MAX_DAYS, Math.floor(days ?? DEFAULT_DAYS)));
    const since = at - span * DAY_MS;

    const reviews = ctx.db
      .query("reviews")
      .withIndex("by_started", (q) => q.gte("startedAt", since).lte("startedAt", at))
      .collect();

    // Legacy rows are still exact, and acquire counters on their next finding change.
    for (const review of reviews) {
      review.pulseCounts ??= countsFor(ctx, review._id);
    }

    const spend: PulseSpend[] = [];
    for (const endpoint of ctx.db.query("llmEndpoints").collect()) {
      const rows = ctx.db
        .query("usageLedger")
        .withIndex("by_endpoint_time", (q) => q.eq("endpointId", endpoint._id).gte("createdAt", since).lte("createdAt", at))
        .collect();
      for (const row of rows) spend.push(row);
    }

    return buildPulse({ now: at, days: span, reviews, findings: [], spend });
  },
});

/** Estimated cost of reviews started in the selected window, independent of the per-repo list limit. */
export const repositoryCosts = query({
  shard: { org: fromAuth("org") },
  args: { now: v.optional(v.number()), hours: v.optional(v.number()) },
  handler: (ctx, { now, hours = 30 * 24 }) => {
    const windowHours = Math.max(1, Math.min(90 * 24, Math.floor(hours)));
    const at = now ?? ctx.now;
    const reviews = ctx.db
      .query("reviews")
      .withIndex("by_started", (q) => q.gte("startedAt", at - windowHours * (DAY_MS / 24)).lte("startedAt", at))
      .collect();
    const totals = new Map<Id<"repositories">, number>();
    for (const review of reviews) {
      totals.set(review.repoId, (totals.get(review.repoId) ?? 0) + review.estimatedUsd);
    }
    return Object.fromEntries(totals);
  },
});
