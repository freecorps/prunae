/**
 * Outbound webhooks (Epic 8, freecorps/prunae#28) on `@freecorps/ember-webhooks`: Standard Webhooks signatures,
 * retries with backoff, a circuit breaker per endpoint, dead letters and replays. Endpoints and deliveries live in the
 * org shard, so every org manages its own.
 *
 * Events (payloads are small JSON objects; links point back to the dashboard / GitHub):
 *
 * | Event              | When                                                                   |
 * |--------------------|------------------------------------------------------------------------|
 * | `review.completed` | a review finished (any verdict), after its pre-merge checks             |
 * | `finding.critical` | a `critical` finding was posted by that review (one event per finding)  |
 * | `check.failed`     | the Merge Gate of a review blocked the merge                            |
 * | `digest.weekly`    | `digests:publish` generated the org's weekly digest                     |
 *
 * Sends are queued inside the emitting mutation's transaction: no completed review without its webhook.
 */
import { EmberError, v } from "@freecorps/ember-server";
import { Webhooks } from "@freecorps/ember-webhooks";
import type { Doc, Id } from "./_generated/dataModel";
import { components, fromAuth, internalMutation, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";

export const hooks = new Webhooks(components.webhooks);

/**
 * `Webhooks` picks sync vs. async results from the ctx's shape, and Ember's generic `runQuery` signature also matches
 * its async shape. Inside a query or mutation the calls are synchronous at runtime (`"db" in ctx`), so they go through
 * this sync view of the same ctx.
 */
type SyncReadView = { db: unknown; runQuery(fn: unknown, args?: unknown): unknown };
type SyncWriteView = SyncReadView & { runMutation(fn: unknown, args?: unknown): unknown };

export function txView(ctx: MutationCtx): SyncWriteView {
  return ctx as unknown as SyncWriteView;
}

export function readView(ctx: QueryCtx): SyncReadView {
  return ctx as unknown as SyncReadView;
}

export const OUTBOUND_EVENTS = ["review.completed", "finding.critical", "check.failed", "digest.weekly"] as const;
export type OutboundEvent = (typeof OUTBOUND_EVENTS)[number];

const MAX_ENDPOINTS = 20;

function invalid(message: string): never {
  throw new EmberError("ValidationError", message);
}

/** Known events, `*`, or a `prefix.*` pattern that matches at least one known event. */
function cleanEvents(events: readonly string[] | undefined): string[] | undefined {
  if (events === undefined) return undefined;
  const out = [...new Set(events.map((e) => e.trim()).filter((e) => e !== ""))];
  if (out.length === 0) invalid("Subscribe the endpoint to at least one event.");
  for (const event of out) {
    if (event === "*") continue;
    if (event.endsWith(".*") && OUTBOUND_EVENTS.some((known) => known.startsWith(event.slice(0, -1)))) continue;
    if (!(OUTBOUND_EVENTS as readonly string[]).includes(event)) invalid(`Unknown event "${event}". Known events: ${OUTBOUND_EVENTS.join(", ")}.`);
  }
  return out;
}

function cleanUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return invalid("The endpoint URL is not a valid URL.");
  }
  if (parsed.protocol !== "https:") invalid("Webhook endpoints must use https://.");
  if (parsed.username || parsed.password) invalid("Put credentials in the receiver, not in the endpoint URL.");
  return parsed.toString();
}

/** Payload of `review.completed`. */
export function reviewCompletedPayload(review: Doc<"reviews">, repo: Doc<"repositories">) {
  return {
    reviewId: review._id,
    repository: repo.fullName,
    prNumber: review.prNumber,
    prTitle: review.prTitle,
    prUrl: `https://github.com/${repo.fullName}/pull/${review.prNumber}`,
    headSha: review.headSha,
    trigger: review.trigger,
    status: review.status,
    verdict: review.verdict ?? null,
    findingsPosted: review.findingsPosted,
    filesChanged: review.filesChanged,
    filesReviewed: review.filesReviewed,
    estimatedUsd: Math.round(review.estimatedUsd * 1e6) / 1e6,
    completedAt: review.completedAt ?? null,
  };
}

/**
 * Queues `review.completed` and one `finding.critical` per posted critical finding (at most 25) of a review. Called
 * from a journaled workflow step, so a review emits its events once.
 */
export function emitReviewEvents(ctx: MutationCtx, reviewId: Id<"reviews">): { events: string[]; deliveries: number } {
  const review = ctx.db.get(reviewId);
  if (!review) return { events: [], deliveries: 0 };
  const repo = ctx.db.get(review.repoId);
  if (!repo) return { events: [], deliveries: 0 };
  const events: string[] = [];
  let deliveries = 0;
  const sent = hooks.send(txView(ctx), "review.completed", reviewCompletedPayload(review, repo));
  events.push("review.completed");
  deliveries += sent.deliveries.length;
  const critical = ctx.db
    .query("findings")
    .withIndex("by_review", (q) => q.eq("reviewId", reviewId))
    .collect()
    .filter((f) => f.severity === "critical" && f.status === "posted");
  for (const finding of critical.slice(0, 25)) {
    const one = hooks.send(txView(ctx), "finding.critical", {
      findingId: finding._id,
      reviewId,
      repository: repo.fullName,
      prNumber: review.prNumber,
      prUrl: `https://github.com/${repo.fullName}/pull/${review.prNumber}`,
      path: finding.path,
      line: finding.line,
      category: finding.category,
      title: finding.title,
      critiqueGrade: finding.critiqueGrade ?? null,
    });
    events.push("finding.critical");
    deliveries += one.deliveries.length;
  }
  return { events, deliveries };
}

/** Queues `check.failed` for a blocked Merge Gate. */
export function emitCheckFailed(ctx: MutationCtx, checkRunId: Id<"checkRuns">): number {
  const run = ctx.db.get(checkRunId);
  if (!run || run.decision !== "block") return 0;
  const repo = ctx.db.get(run.repoId);
  const sent = hooks.send(txView(ctx), "check.failed", {
    checkRunId,
    reviewId: run.reviewId,
    repository: repo?.fullName ?? null,
    prNumber: run.prNumber,
    headSha: run.headSha,
    decision: run.decision,
    reasons: run.reasons.slice(0, 20),
    advisories: run.advisories.slice(0, 20).map((a) => ({ id: a.id, package: a.package, version: a.version, severity: a.severity, fixedVersion: a.fixedVersion ?? null })),
    failedChecks: run.checks.filter((c) => c.outcome === "fail").map((c) => c.name),
  });
  return sent.deliveries.length;
}

/** Workflow step after a review completed. */
export const emitReviewCompleted = internalMutation({
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) => emitReviewEvents(ctx, reviewId),
});

// ---------------------------------------------------------------------------------------------------------------
// Endpoint management (dashboard / API)
// ---------------------------------------------------------------------------------------------------------------

/** Adds an endpoint. Returns its id and signing secret (shown once). */
export const createEndpoint = mutation({
  shard: { org: fromAuth("org") },
  args: { url: v.string(), events: v.optional(v.array(v.string())), description: v.optional(v.string()) },
  handler: (ctx, args) => {
    if (hooks.endpoints(readView(ctx)).length >= MAX_ENDPOINTS) invalid(`An organization can have at most ${MAX_ENDPOINTS} webhook endpoints.`);
    const events = cleanEvents(args.events) ?? [...OUTBOUND_EVENTS];
    const description = args.description?.trim().slice(0, 200);
    return hooks.createEndpoint(txView(ctx), { url: cleanUrl(args.url), events, ...(description ? { description } : {}) });
  },
});

export const updateEndpoint = mutation({
  shard: { org: fromAuth("org") },
  args: { endpointId: v.string(), url: v.optional(v.string()), events: v.optional(v.array(v.string())), description: v.optional(v.string()) },
  handler: (ctx, args) => {
    const events = cleanEvents(args.events);
    return hooks.updateEndpoint(txView(ctx), args.endpointId, {
      ...(args.url !== undefined ? { url: cleanUrl(args.url) } : {}),
      ...(events !== undefined ? { events } : {}),
      ...(args.description !== undefined ? { description: args.description.trim().slice(0, 200) } : {}),
    });
  },
});

export const setEndpointEnabled = mutation({
  shard: { org: fromAuth("org") },
  args: { endpointId: v.string(), enabled: v.boolean() },
  handler: (ctx, { endpointId, enabled }) => hooks.setEnabled(txView(ctx), endpointId, enabled),
});

/** Every endpoint of the org (secrets never leave the component). */
export const listEndpoints = query({
  shard: { org: fromAuth("org") },
  args: {},
  handler: (ctx) => hooks.endpoints(readView(ctx)),
});

/** A new signing secret (shown once); the previous one keeps signing for `graceMs` (default 24 h). */
export const rotateSecret = mutation({
  shard: { org: fromAuth("org") },
  args: { endpointId: v.string(), graceMs: v.optional(v.number()) },
  handler: (ctx, { endpointId, graceMs }) => hooks.rotateSecret(txView(ctx), endpointId, graceMs !== undefined ? { graceMs: Math.max(0, graceMs) } : {}),
});

export const deleteEndpoint = mutation({
  shard: { org: fromAuth("org") },
  args: { endpointId: v.string() },
  handler: (ctx, { endpointId }) => hooks.deleteEndpoint(txView(ctx), endpointId),
});

/** Deliveries newest first (all, by status, or of one endpoint). */
export const listDeliveries = query({
  shard: { org: fromAuth("org") },
  args: {
    endpointId: v.optional(v.string()),
    status: v.optional(v.union(v.literal("pending"), v.literal("delivered"), v.literal("failed"), v.literal("dead"))),
    limit: v.optional(v.number()),
  },
  handler: (ctx, { endpointId, status, limit }) =>
    hooks.deliveries(readView(ctx), {
      ...(endpointId !== undefined ? { endpointId } : {}),
      ...(status !== undefined ? { status } : {}),
      paginationOpts: { cursor: null, numItems: Math.max(1, Math.min(100, Math.floor(limit ?? 50))) },
    }).page,
});

export const replayDelivery = mutation({
  shard: { org: fromAuth("org") },
  args: { deliveryId: v.string() },
  handler: (ctx, { deliveryId }) => hooks.replay(txView(ctx), deliveryId),
});
