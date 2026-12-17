import { v } from "@freecorps/ember-server";
import { buildPulse, DAY_MS, type PulseFinding, type PulseSpend } from "../src/overview/pulse.ts";
import { fromAuth, query } from "./_generated/server";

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

    const findings: PulseFinding[] = [];
    for (const review of reviews) {
      const rows = ctx.db
        .query("findings")
        .withIndex("by_review", (q) => q.eq("reviewId", review._id))
        .collect();
      for (const finding of rows) {
        findings.push({
          createdAt: review.startedAt,
          status: finding.status,
          ...(finding.feedback !== undefined ? { feedback: finding.feedback } : {}),
          ...(finding.verification !== undefined ? { verification: finding.verification } : {}),
        });
      }
    }

    const spend: PulseSpend[] = [];
    for (const endpoint of ctx.db.query("llmEndpoints").collect()) {
      const rows = ctx.db
        .query("usageLedger")
        .withIndex("by_endpoint_time", (q) => q.eq("endpointId", endpoint._id).gte("createdAt", since).lte("createdAt", at))
        .collect();
      for (const row of rows) spend.push(row);
    }

    return buildPulse({ now: at, days: span, reviews, findings, spend });
  },
});
