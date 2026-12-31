/**
 * Pre-aggregated usage behind the dashboard (docs/ARCHITECTURE.md §5).
 *
 * Two built-in Ember aggregates, moved in the same transaction as the row they count:
 * - `usageLedger.by_hour`: calls, tokens and cost per (UTC hour, endpoint);
 * - `reviews.cost_by_day`: reviews and cost per (UTC day of `startedAt`, repository).
 *
 * They group by a stamped field (`hour`, `startedDay`). Rows from before the stamps sit in the `undefined` group until
 * `backfill` stamps them, which moves each one to its real group. A row is therefore in exactly one group at any time:
 * running a step twice, or beside live inserts, cannot count it twice. While that group has rows (or Ember is still
 * building the aggregate) readers use a bounded scan of the raw rows instead.
 */
import { v } from "@freecorps/ember-server";
import { countFindings } from "../src/overview/pulse.ts";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type Change, type MutationCtx, type QueryCtx } from "./_generated/server";

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

export const hourOf = (at: number) => Math.floor(at / HOUR_MS) * HOUR_MS;
export const dayOf = (at: number) => Math.floor(at / DAY_MS) * DAY_MS;

type ReadCtx = Pick<QueryCtx, "db">;
type WriteCtx = Pick<MutationCtx, "db" | "now" | "scheduler">;

// ---------------------------------------------------------------------------------------------------------------
// Readiness
// ---------------------------------------------------------------------------------------------------------------

type Readiness = "ready" | "unstamped" | "building";

/** Ember builds an index or aggregate added to a table with many rows in the background, and refuses reads until then. */
export const isBuilding = (error: unknown) => (error as { code?: unknown }).code === "IndexNotReady";

function readiness(unstamped: () => readonly unknown[]): Readiness {
  try {
    return unstamped().length > 0 ? "unstamped" : "ready";
  } catch (error) {
    if (isBuilding(error)) return "building";
    throw error;
  }
}

const ledgerState = (ctx: ReadCtx) =>
  readiness(() => ctx.db.aggregate("usageLedger", "by_hour").range((q) => q.eq("hour", undefined), { limit: 1 }));
const reviewsState = (ctx: ReadCtx) =>
  readiness(() => ctx.db.aggregate("reviews", "cost_by_day").range((q) => q.eq("startedDay", undefined), { limit: 1 }));

function readable(ctx: ReadCtx, state: Readiness): boolean {
  if (state === "ready") return true;
  // Subscribes the reader to the end of the backfill: finishing a build is not a write, so nothing else would re-run it.
  ctx.db.query("rollupBackfill").first();
  return false;
}

/** Whether `usageLedger.by_hour` covers every ledger row. */
export const ledgerReady = (ctx: ReadCtx) => readable(ctx, ledgerState(ctx));
/** Whether `reviews.cost_by_day` covers every review. */
export const reviewsReady = (ctx: ReadCtx) => readable(ctx, reviewsState(ctx));

// ---------------------------------------------------------------------------------------------------------------
// Backfill
// ---------------------------------------------------------------------------------------------------------------

/** Rows per step. A review step also reads that review's findings, so it takes fewer. */
const STEP_ROWS = { reviews: 100, usageLedger: 250 } as const;
const BUILDING_RETRY_MS = 2_000;
/** A job this quiet lost its scheduled step: the next write starts it again from its cursor. */
const STALLED_MS = 10 * 60 * 1000;

/** Starts (or revives) the backfill when rows need it. Runs on every recorded call and new review: a few row reads. */
export function ensureBackfill(ctx: WriteCtx): void {
  const job = ctx.db.query("rollupBackfill").first();
  if (job && ctx.now - job.updatedAt < STALLED_MS) return;
  // A stalled job must reach the version check even if an earlier job left a completion marker.
  if (!job && ledgerState(ctx) === "ready" && reviewsState(ctx) === "ready" && ctx.db.query("pulseMigration").first()?.version === 2) return;
  if (job) ctx.db.patch(job._id, { updatedAt: ctx.now });
  else ctx.db.insert("rollupBackfill", { table: "reviews", pulseVersion: 2, cursor: null, updatedAt: ctx.now });
  ctx.scheduler.runAfter(0, internal.rollups.backfill, {});
}

/** One step: stamps the next rows, newest first so the current windows are right first, then schedules the next. */
export const backfill = internalMutation({
  args: {},
  returns: v.null(),
  handler: (ctx) => {
    const job = ctx.db.query("rollupBackfill").first();
    if (!job) return null;
    // A job started before this deployment may have already passed reviews with old counters.
    if (job.pulseVersion !== 2) {
      ctx.db.patch(job._id, { table: "reviews", cursor: null, pulseVersion: 2, updatedAt: ctx.now });
      ctx.scheduler.runAfter(0, internal.rollups.backfill, {});
      return null;
    }
    const page = { cursor: job.cursor, numItems: STEP_ROWS[job.table] };
    let isDone: boolean;
    let cursor: string | null;
    if (job.table === "reviews") {
      const result = ctx.db.query("reviews").order("desc").paginate(page);
      for (const review of result.page) {
        if (review.startedDay !== undefined && review.pulseCounts?.version === 2) continue;
        ctx.db.patch(review._id, {
          startedDay: dayOf(review.startedAt),
          pulseCounts: review.pulseCounts?.version === 2 ? review.pulseCounts : reviewCounts(ctx, review._id),
        });
      }
      ({ isDone, continueCursor: cursor } = result);
    } else {
      const result = ctx.db.query("usageLedger").order("desc").paginate(page);
      for (const row of result.page) if (row.hour === undefined) ctx.db.patch(row._id, { hour: hourOf(row.createdAt) });
      ({ isDone, continueCursor: cursor } = result);
    }

    if (isDone && job.table === "reviews") {
      const migration = ctx.db.query("pulseMigration").first();
      if (!migration) ctx.db.insert("pulseMigration", { version: 2 });
      else if (migration.version < 2) ctx.db.patch(migration._id, { version: 2 });
      // A dashboard-only upgrade need not page through millions of already stamped calls.
      if (ledgerState(ctx) === "ready" && reviewsState(ctx) === "ready") {
        ctx.db.delete(job._id);
        return null;
      }
    }
    if (isDone && job.table === "usageLedger") {
      // Every row is stamped. The job stays until Ember has built both aggregates, so its end tells readers to switch.
      if (ledgerState(ctx) === "building" || reviewsState(ctx) === "building") {
        ctx.db.patch(job._id, { cursor, updatedAt: ctx.now });
        ctx.scheduler.runAfter(BUILDING_RETRY_MS, internal.rollups.backfill, {});
      } else {
        ctx.db.delete(job._id);
      }
      return null;
    }
    ctx.db.patch(job._id, isDone ? { table: "usageLedger", cursor: null, updatedAt: ctx.now } : { cursor, updatedAt: ctx.now });
    ctx.scheduler.runAfter(0, internal.rollups.backfill, {});
    return null;
  },
});

/** The outcome counters of one review's findings (`reviews.pulseCounts`). */
export function reviewCounts(ctx: ReadCtx, reviewId: Id<"reviews">) {
  return countFindings(ctx.db.query("findings").withIndex("by_review", (q) => q.eq("reviewId", reviewId)).collect());
}

// ---------------------------------------------------------------------------------------------------------------
// Usage of reviews in flight
// ---------------------------------------------------------------------------------------------------------------

const REVIEW_TOTALS = [
  "totalInputTokens",
  "totalCachedTokens",
  "totalOutputTokens",
  "totalReasoningTokens",
  "estimatedUsd",
  "estimatedPlanCredits",
] as const;
export type ReviewTotals = Pick<Doc<"reviews">, (typeof REVIEW_TOTALS)[number]>;

function sumTotals(a: ReviewTotals, b: ReviewTotals): ReviewTotals {
  const sum = {} as ReviewTotals;
  for (const key of REVIEW_TOTALS) sum[key] = a[key] + b[key];
  return sum;
}

const isActive = (status: Doc<"reviews">["status"]) => status !== "completed" && status !== "failed" && status !== "canceled";
const liveUsage = (ctx: ReadCtx, reviewId: Id<"reviews">) =>
  ctx.db.query("reviewUsage").withIndex("by_review", (q) => q.eq("reviewId", reviewId)).first();

/**
 * Adds one call to its review. While the review runs the sum grows in `reviewUsage`, read only by views of that one
 * review, so lists, repository costs and the pulse do not re-run on every LLM call.
 */
export function addReviewUsage(ctx: Pick<MutationCtx, "db">, reviewId: Id<"reviews">, usage: ReviewTotals): void {
  const review = ctx.db.get(reviewId);
  if (!review) return;
  if (!isActive(review.status)) return void ctx.db.patch(reviewId, sumTotals(review, usage));
  const live = liveUsage(ctx, reviewId);
  if (live) ctx.db.patch(live._id, sumTotals(live, usage));
  else ctx.db.insert("reviewUsage", { reviewId, ...usage });
}

/** The review with the usage of its run so far. Its row alone has that only once the review ended. */
export function withLiveUsage(ctx: ReadCtx, review: Doc<"reviews">): Doc<"reviews"> {
  const live = isActive(review.status) ? liveUsage(ctx, review._id) : null;
  return live ? { ...review, ...sumTotals(review, live) } : review;
}

/** `reviews` trigger: stamps `startedDay` with `startedAt` and folds the usage of a review that ended onto its row. */
export function onReviewChange(ctx: WriteCtx, change: Change<"reviews">): void {
  const review = change.newDoc;
  if (!review) return;
  const started = change.oldDoc?.startedAt !== review.startedAt;
  const live = isActive(review.status) ? null : liveUsage(ctx, review._id);
  if (live) {
    ctx.db.delete(live._id);
    snapshotCurrentHour(ctx);
  }
  if (live || started) {
    ctx.db.patch(review._id, { ...(started ? { startedDay: dayOf(review.startedAt) } : {}), ...(live ? sumTotals(review, live) : {}) });
  }
  // After the stamp: a new review is not a row to backfill.
  if (change.operation === "insert" && review.pulseCounts?.version === 2) ensureBackfill(ctx);
}

/**
 * The hour in progress changes on every call, so `overview:pulse` never reads it from the rollup: it shows this copy,
 * taken when a review ends, until the hour is over.
 */
function snapshotCurrentHour(ctx: WriteCtx): void {
  if (ledgerState(ctx) !== "ready") return;
  const hour = hourOf(ctx.now);
  const endpoints = ctx.db
    .aggregate("usageLedger", "by_hour")
    .range((q) => q.eq("hour", hour))
    .flatMap(({ group: [, endpointId], sum }) =>
      endpointId ? [{ endpointId, estimatedUsd: sum.estimatedUsd, estimatedPlanCredits: sum.estimatedPlanCredits }] : [],
    );
  const current = ctx.db.query("currentHourSpend").first();
  if (current) ctx.db.replace(current._id, { hour, endpoints });
  else ctx.db.insert("currentHourSpend", { hour, endpoints });
}
