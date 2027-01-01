import { intentSummary } from "./intent";
import { packageSummary } from "./packageAlerts";
import { regressionSummary } from "./regressionConsult";
import { repeatSummary } from "./repeats";
import { ciEnabled, currentHead } from "./ci";
import { countFindings } from "../src/overview/pulse.ts";
import { refreshPulse } from "./overview";
import { isBuilding, withLiveUsage } from "./rollups";
import { v } from "@freecorps/ember-server";
import { WorkflowManager } from "@freecorps/ember-workflows";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { components, fromAuth, internalMutation, internalQuery, mutation, query, type DatabaseReader, type MutationCtx } from "./_generated/server";
import { orgAutomation } from "./profiles";
import { ensureInstalledRepository, followRename } from "./repos";
import { SEVERITIES, severityRank } from "@freecorps/prunae-core";
import { vFindingVerifier } from "../src/review/verifierRow.ts";

const workflow = new WorkflowManager(components.workflows);

const vReviewTrigger = v.union(v.literal("opened"), v.literal("synchronize"), v.literal("manual"), v.literal("mention"));
type ReviewTrigger = Doc<"reviews">["trigger"];
type ReviewStatus = Doc<"reviews">["status"];

/** Reviews still in flight: a new one for the same `(repoId, headSha)` would duplicate work. */
export const ACTIVE_REVIEW_STATUSES: readonly ReviewStatus[] = [
  "queued",
  "preparing",
  "reviewing",
  "critiquing",
  "publishing",
];

const TERMINAL_REVIEW_STATUSES: readonly ReviewStatus[] = ["completed", "failed", "canceled"];

/**
 * The repository's most recent reviews, newest `startedAt` first. Like `listRecent`, carries a review's usage once it
 * has ended; `get` has the running totals.
 */
export const listByRepo = query({
  shard: { org: fromAuth("org") },
  args: { repoId: v.id("repositories") },
  handler: (ctx, { repoId }) => {
    const latest = (index: "by_repo_started" | "by_repo_pr") =>
      ctx.db
        .query("reviews")
        .withIndex(index, (q) => q.eq("repoId", repoId))
        .order("desc")
        .take(50);
    try {
      return latest("by_repo_started");
    } catch (error) {
      if (!isBuilding(error)) throw error;
      return latest("by_repo_pr");
    }
  },
});

/** The org's most recent reviews across every repository (newest `startedAt` first), with the repository name. */
export const listRecent = query({
  shard: { org: fromAuth("org") },
  args: { limit: v.optional(v.number()) },
  handler: (ctx, { limit }) => {
    const take = Math.max(1, Math.min(200, Math.floor(limit ?? 50)));
    const reviews = ctx.db.query("reviews").withIndex("by_started").order("desc").take(take);
    const names = new Map<Id<"repositories">, string>();
    return reviews.map((review) => {
      let repoFullName = names.get(review.repoId);
      if (repoFullName === undefined) {
        repoFullName = ctx.db.get(review.repoId)?.fullName ?? "";
        names.set(review.repoId, repoFullName);
      }
      return { ...review, repoFullName };
    });
  },
});

export type BadgeState = "approved" | "changes_requested" | "partial" | "reviewed" | "reviewing" | "ready";

/**
 * What the README badge shows for a repository: the verdict of its most recent completed review, `reviewing` while
 * one is in flight and nothing has completed yet, `ready` when Prunae is installed but has not reviewed anything.
 */
export const badgeStatus = internalQuery({
  args: { fullName: v.string() },
  handler: (ctx, { fullName }) => {
    const repo = ctx.db
      .query("repositories")
      .withIndex("by_full_name", (q) => q.eq("fullName", fullName.toLowerCase()))
      .first();
    if (!repo || !repo.enabled) return null;
    const reviews = ctx.db
      .query("reviews")
      .withIndex("by_repo_pr", (q) => q.eq("repoId", repo._id))
      .collect();
    const completed = reviews
      .filter((r) => r.status === "completed" && r.verdict !== undefined)
      .sort((a, b) => (b.completedAt ?? b.startedAt) - (a.completedAt ?? a.startedAt))[0];
    const active = reviews.some((r) => ACTIVE_REVIEW_STATUSES.includes(r.status));
    const state: BadgeState = completed
      ? completed.verdict === "approve"
        ? "approved"
        : completed.verdict === "request_changes"
          ? "changes_requested"
          : completed.verdict === "partial"
            ? "partial"
            : "reviewed"
      : active
        ? "reviewing"
        : "ready";
    return {
      state,
      reviews: reviews.length,
      ...(completed
        ? {
            prNumber: completed.prNumber,
            filesReviewed: completed.filesReviewed,
            filesChanged: completed.filesChanged,
            completedAt: completed.completedAt ?? completed.startedAt,
          }
        : {}),
    };
  },
});

/** The R2 key of a review's redacted trace (`r2TraceKey`), or `null`. */
export const traceKeyOf = internalQuery({
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) => {
    const review = ctx.db.get(reviewId);
    return review?.r2TraceKey ? { r2TraceKey: review.r2TraceKey, status: review.status } : null;
  },
});

/** Whether `@prunae ignore` muted automatic reviews of a PR. */
export function isPullRequestIgnored(ctx: Pick<MutationCtx, "db">, repoId: Id<"repositories">, prNumber: number): boolean {
  return (
    ctx.db
      .query("pullRequestSettings")
      .withIndex("by_repo_pr", (q) => q.eq("repoId", repoId).eq("prNumber", prNumber))
      .first()?.ignored === true
  );
}

export const get = query({
  shard: { org: fromAuth("org") },
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) => {
    const review = ctx.db.get(reviewId);
    if (!review) return null;
    const parts = ctx.db
      .query("reviewParts")
      .withIndex("by_review", (q) => q.eq("reviewId", reviewId))
      .collect();
    const findings = ctx.db
      .query("findings")
      .withIndex("by_review", (q) => q.eq("reviewId", reviewId))
      .collect();
    const repo = ctx.db.get(review.repoId);
    const ci = repo && ciEnabled(ctx.db, repo) && currentHead(ctx.db, repo._id, review.prNumber) === review.headSha
      ? ctx.db.query("ciRuns").withIndex("by_workflow", q => q.eq("repoId", review.repoId)
        .eq("prNumber", review.prNumber).eq("headSha", review.headSha)).take(100)
        .flatMap(run => run.diagnosis ? [{ runId: run.runId, attempt: run.attempt, ...run.diagnosis }] : [])
      : [];
    const intent = intentSummary(ctx.db, review);
    const regressions = regressionSummary(ctx.db, review);
    const packages = packageSummary(ctx.db, review);
    const repeats = repeatSummary(ctx.db, review);
    return { review: withLiveUsage(ctx, review), parts, findings, ...(intent.length ? { intent } : {}), ...(regressions ? { regressions } : {}), ...(packages ? { packages } : {}), ...(repeats ? { repeats } : {}), ...(ci.length ? { ci } : {}) };
  },
});

export const markStatus = internalMutation({
  args: {
    reviewId: v.id("reviews"),
    status: v.union(
      v.literal("queued"),
      v.literal("preparing"),
      v.literal("reviewing"),
      v.literal("critiquing"),
      v.literal("publishing"),
      v.literal("completed"),
      v.literal("failed"),
      v.literal("canceled"),
    ),
    verdict: v.optional(
      v.union(v.literal("approve"), v.literal("comment"), v.literal("request_changes"), v.literal("partial")),
    ),
    error: v.optional(v.string()),
  },
  handler: (ctx, { reviewId, status, verdict, error }) => {
    // A canceled review (e.g. the PR was closed) stays canceled even if its workflow step was already running.
    const current = ctx.db.get(reviewId);
    if (!current || current.status === "canceled") return null;
    if (status === "completed" && current.status !== "completed" && current.quotaRetryAt !== undefined) {
      ctx.scheduler.runAfter(Math.max(0, current.quotaRetryAt - ctx.now), internal.reviewPipeline.retryQuota, { reviewId });
    }
    const done = TERMINAL_REVIEW_STATUSES.includes(status);
    if (status === "failed" || status === "canceled") ctx.scheduler.runAfter(0, internal.reviewPipeline.closeCheck, { reviewId });
    ctx.db.patch(reviewId, {
      status,
      ...(verdict !== undefined ? { verdict } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(done ? { completedAt: ctx.now } : {}),
    });
    return null;
  },
});

type NewReview = {
  repoId: Id<"repositories">;
  prNumber: number;
  prTitle: string;
  prAuthor: string;
  baseSha: string;
  headSha: string;
  trigger: ReviewTrigger;
  resumeFrom?: Id<"reviews">;
  priorReviewId?: Id<"reviews">;
  priorHeadSha?: string;
};

function startReview(ctx: MutationCtx, args: NewReview) {
  const reviewId = ctx.db.insert("reviews", {
    ...args,
    status: "queued",
    filesChanged: 0,
    filesReviewed: 0,
    filesSkipped: 0,
    pulseCounts: countFindings([]),
    findingsPosted: 0,
    totalInputTokens: 0,
    totalCachedTokens: 0,
    totalOutputTokens: 0,
    totalReasoningTokens: 0,
    estimatedUsd: 0,
    estimatedPlanCredits: 0,
    startedAt: ctx.now,
  });
  const workflowId = workflow.start(ctx, "reviewPipeline:runReview", { reviewId });
  ctx.db.patch(reviewId, { workflowId });
  return { reviewId, workflowId };
}

export const enqueue = mutation({
  shard: { org: fromAuth("org") },
  args: {
    repoId: v.id("repositories"),
    prNumber: v.number(),
    prTitle: v.string(),
    prAuthor: v.string(),
    baseSha: v.string(),
    headSha: v.string(),
    trigger: vReviewTrigger,
  },
  handler: (ctx, args) => startReview(ctx, args),
});

export type WebhookEnqueueSkipReason = "repo_disabled" | "auto_review_off" | "duplicate_head_sha" | "pr_ignored" | "draft";

export type WebhookEnqueueResult =
  | {
      status: "enqueued";
      repoId: Id<"repositories">;
      reviewId: Id<"reviews">;
      workflowId: string;
      /** In-flight reviews of other heads, canceled once `prepare` sees that this push is the PR's current head. */
      superseded: number;
      /** The completed review this follow-up round builds on (incremental diff, carried-forward findings). */
      priorReviewId?: Id<"reviews">;
    }
  | { status: "skipped"; reason: WebhookEnqueueSkipReason; repoId?: Id<"repositories">; reviewId?: Id<"reviews"> };

/**
 * Webhook entry point on `org:<key>` (called by `ember/http.ts` through `ctx.onShard`). Creates the repository row
 * if the directory routed an unseen repository here, then applies the review gates:
 * - the repository must be enabled;
 * - automatic triggers skip a `draft` unless the org reviews drafts (a skipped draft creates no repository row);
 * - automatic triggers (`opened` / `synchronize`) need `autoReview` and skip a `(repoId, headSha)` that already has
 *   an active, completed or failed review (a re-sent event never retries a failed review on its own);
 * - `mention` (an explicit `@prunae review`) ignores `autoReview` and only skips while a review is still active;
 * - automatic triggers skip a PR muted with `@prunae ignore` (`pullRequestSettings.ignored`).
 *
 * On `synchronize` (new commits pushed) the PR's still-active reviews of older heads are superseded, but not here:
 * webhooks can arrive out of order, so `prepare` first checks that this is the PR's current head (`supersedeOlder`,
 * `discardStale`). The new review records the PR's most recent completed review with full
 * coverage (`priorReviewId` / `priorHeadSha`) so `prepare` can review only the commits pushed since.
 */
export const enqueueFromWebhook = internalMutation({
  args: {
    githubRepoId: v.number(),
    fullName: v.string(),
    defaultBranch: v.optional(v.string()),
    prNumber: v.number(),
    prTitle: v.string(),
    prAuthor: v.string(),
    baseSha: v.string(),
    headSha: v.string(),
    trigger: vReviewTrigger,
    draft: v.optional(v.boolean()),
    /** The PR just left draft: a review of the same head that could not approve it then gets to now. */
    ready: v.optional(v.boolean()),
    rest: v.optional(v.boolean()),
  },
  handler: (ctx, { githubRepoId, fullName, defaultBranch, draft, ready, rest, ...pr }): WebhookEnqueueResult => {
    const existing = ctx.db
      .query("repositories")
      .withIndex("by_github_repo_id", (q) => q.eq("githubRepoId", githubRepoId))
      .first();
    if (existing && !existing.enabled) return { status: "skipped", reason: "repo_disabled", repoId: existing._id };
    const automatic = pr.trigger === "opened" || pr.trigger === "synchronize";
    if (automatic && draft && !orgAutomation(ctx).reviewDrafts) return { status: "skipped", reason: "draft" };

    const repoId = existing
      ? existing._id
      : ensureInstalledRepository(ctx, { githubRepoId, fullName, ...(defaultBranch ? { defaultBranch } : {}) })
          .repoId;
    if (existing) followRename(ctx, existing, fullName);
    if (existing && defaultBranch && existing.defaultBranch !== defaultBranch) {
      ctx.db.patch(existing._id, { defaultBranch, updatedAt: ctx.now });
    }

    if (automatic && ctx.db.get(repoId)?.autoReview === false) return { status: "skipped", reason: "auto_review_off", repoId };
    // `@prunae ignore` mutes automatic rounds of this PR; an explicit `@prunae review` still runs.
    if (automatic && isPullRequestIgnored(ctx, repoId, pr.prNumber)) return { status: "skipped", reason: "pr_ignored", repoId };

    const sameHead = ctx.db
      .query("reviews")
      .withIndex("by_repo_sha", (q) => q.eq("repoId", repoId).eq("headSha", pr.headSha))
      .collect();
    const blocking = sameHead.find(
      (r) => r.prNumber === pr.prNumber && r.baseSha === pr.baseSha &&
        (ACTIVE_REVIEW_STATUSES.includes(r.status) || (automatic && (r.status === "completed" || r.status === "failed"))),
    );
    if (blocking) {
      if (ready && blocking.approvalWithheld) ctx.scheduler.runAfter(0, internal.gates.approveWhenReady, { reviewId: blocking._id, attempt: 0 });
      return { status: "skipped", reason: "duplicate_head_sha", repoId, reviewId: blocking._id };
    }

    if (pr.trigger !== "synchronize") {
      const previous = rest ? sameHead.filter((r) => r.prNumber === pr.prNumber && r.baseSha === pr.baseSha && r.status === "completed")
        .sort((a,b) => b.startedAt - a.startedAt)[0] : null;
      // A pending set is valid only on the same PR, head, base and comparison interval.
      const resumeFrom = previous?.verdict === "partial" ? previous._id : null;
      // With the round it was compared to: `prepare` needs that one's base to leave a merged base branch out.
      const { priorHeadSha, priorReviewId } = resumeFrom && previous?.diffMode === "incremental" ? previous : {};
      return { status: "enqueued", repoId, superseded: 0, ...startReview(ctx, { ...pr, repoId, ...(resumeFrom ? { resumeFrom } : {}), ...(priorHeadSha ? { priorHeadSha } : {}), ...(priorReviewId ? { priorReviewId } : {}) }) };
    }

    const ofPr = ctx.db
      .query("reviews")
      .withIndex("by_repo_pr", (q) => q.eq("repoId", repoId).eq("prNumber", pr.prNumber))
      .collect();
    // Never use partial coverage as a baseline, even if the next push touches different files: build on the last round
    // that covered everything, so a round cut short (a spent quota, a failed part) does not cost a full review.
    // `prepare` checks that its head is still an ancestor and what a moved base means.
    // A round without a trace had no eligible file to review: nothing to build on either.
    const prior = ofPr
      .filter((r) => r.status === "completed" && r.headSha !== pr.headSha && r.verdict && r.verdict !== "partial" && !r.error && r.r2TraceKey)
      .sort((a, b) => (b.completedAt ?? b.startedAt) - (a.completedAt ?? a.startedAt) || b.startedAt - a.startedAt)[0];
    const superseded = ofPr.filter((r) => ACTIVE_REVIEW_STATUSES.includes(r.status) && (r.headSha !== pr.headSha || r.baseSha !== pr.baseSha));
    const started = startReview(ctx, {
      ...pr,
      repoId,
      ...(prior ? { priorReviewId: prior._id } : {}),
      ...(prior ? { priorHeadSha: prior.headSha } : {}),
    });
    return {
      status: "enqueued",
      repoId,
      superseded: superseded.length,
      ...(prior ? { priorReviewId: prior._id } : {}),
      ...started,
    };
  },
});

/** The push under review is the PR's current head: cancels the PR's older in-flight reviews of other revisions. */
export const supersedeOlder = internalMutation({
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) => {
    const current = ctx.db.get(reviewId);
    if (!current || !ACTIVE_REVIEW_STATUSES.includes(current.status)) return null;
    const older = ctx.db
      .query("reviews")
      .withIndex("by_repo_pr", (q) => q.eq("repoId", current.repoId).eq("prNumber", current.prNumber))
      .collect()
      .filter((r) => r._id !== reviewId && r.startedAt <= current.startedAt && ACTIVE_REVIEW_STATUSES.includes(r.status) &&
        (r.headSha !== current.headSha || r.baseSha !== current.baseSha));
    for (const review of older) {
      if (review.workflowId) workflow.cancel(ctx, review.workflowId);
      if (review.githubCheckRunId) ctx.scheduler.runAfter(0, internal.reviewPipeline.closeCheck, { reviewId: review._id });
      ctx.db.patch(review._id, {
        status: "canceled",
        completedAt: ctx.now,
        error: `superseded by a push of ${current.headSha.slice(0, 12)}`,
        supersededBy: reviewId,
      });
    }
    return null;
  },
});

/** Whether another review of this PR already took care of `headSha`. */
export const headReviewed = internalQuery({
  args: { reviewId: v.id("reviews"), headSha: v.string() },
  handler: (ctx, { reviewId, headSha }) => {
    const review = ctx.db.get(reviewId);
    return !!review && ctx.db
      .query("reviews")
      .withIndex("by_repo_sha", (q) => q.eq("repoId", review.repoId).eq("headSha", headSha))
      .collect()
      .some((r) => r._id !== reviewId && r.prNumber === review.prNumber && r.status !== "canceled");
  },
});

/**
 * The webhook of an older push arrived late. Its review goes away as if never enqueued: as the PR's latest row it would
 * stand for the current head (approval, CI diagnosis, quota recovery). It has drafted and published nothing yet.
 */
export const discardStale = internalMutation({
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) => {
    if (ctx.db.get(reviewId)?.status === "preparing") ctx.db.delete(reviewId);
    return null;
  },
});

/** Status of a review's workflow (`running` / `completed` / `failed` / `canceled`), or `null` when it has none. */
export const workflowState = internalQuery({
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) => {
    const review = ctx.db.get(reviewId);
    if (!review?.workflowId) return null;
    return workflow.status(ctx, review.workflowId)?.status ?? null;
  },
});

/** `pull_request.closed` on `org:<key>`: cancels the PR's in-flight reviews and their workflows. */
export const cancelActiveForPullRequest = internalMutation({
  args: { githubRepoId: v.number(), prNumber: v.number() },
  handler: (ctx, { githubRepoId, prNumber }) => {
    const repo = ctx.db
      .query("repositories")
      .withIndex("by_github_repo_id", (q) => q.eq("githubRepoId", githubRepoId))
      .first();
    if (!repo) return { canceled: 0 };

    const active = ctx.db
      .query("reviews")
      .withIndex("by_repo_pr", (q) => q.eq("repoId", repo._id).eq("prNumber", prNumber))
      .collect()
      .filter((r) => ACTIVE_REVIEW_STATUSES.includes(r.status));
    for (const review of active) {
      if (review.workflowId) workflow.cancel(ctx, review.workflowId);
      if (review.githubCheckRunId) ctx.scheduler.runAfter(0, internal.reviewPipeline.closeCheck, { reviewId: review._id });
      ctx.db.patch(review._id, { status: "canceled", completedAt: ctx.now });
    }
    return { canceled: active.length };
  },
});

/**
 * Whether a review comment id belongs to a Prunae finding of this PR, i.e. a reply to it is a reply in a
 * `prunae[bot]` review thread (routed to the chat seam, Epic 5 / #19).
 */
export const findPostedFinding = internalQuery({
  args: { githubRepoId: v.number(), prNumber: v.number(), githubCommentId: v.number() },
  handler: (ctx, { githubRepoId, prNumber, githubCommentId }) => {
    const repo = ctx.db
      .query("repositories")
      .withIndex("by_github_repo_id", (q) => q.eq("githubRepoId", githubRepoId))
      .first();
    if (!repo) return null;
    const finding = ctx.db
      .query("findings")
      .withIndex("by_repo_pr", (q) => q.eq("repoId", repo._id).eq("prNumber", prNumber))
      .collect()
      .find((f) => f.githubCommentId === githubCommentId);
    return finding ? { findingId: finding._id, reviewId: finding.reviewId, repoId: repo._id } : null;
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Staged review pipeline bookkeeping (`ember/reviewPipeline.ts`, Epic 4 / #16)
// ---------------------------------------------------------------------------------------------------------------

const vSeverity = v.union(v.literal("critical"), v.literal("high"), v.literal("medium"), v.literal("low"), v.literal("info"));

/** A draft finding as the reviewing stage reports it (`src/review/types.ts` `DraftFinding`). */
export const vDraftFinding = v.object({
  ruleId: v.optional(v.id("learnedRules")),
  path: v.string(),
  line: v.number(),
  endLine: v.optional(v.number()),
  severity: vSeverity,
  category: v.string(),
  confidence: v.number(),
  title: v.string(),
  body: v.string(),
  suggestion: v.optional(v.string()),
  evidence: v.optional(v.string()),
  quote: v.optional(v.string()),
  source: v.union(v.literal("review_part"), v.literal("system_pass"), v.literal("security_pass")),
  partIndex: v.optional(v.number()),
});

const ACTIVE_PART_STATUSES: readonly Doc<"reviewParts">["status"][] = ["pending", "running"];

function partsOf(ctx: { db: Pick<MutationCtx["db"], "query"> }, reviewId: Id<"reviews">) {
  return ctx.db
    .query("reviewParts")
    .withIndex("by_review", (q) => q.eq("reviewId", reviewId))
    .collect();
}

/** The LLM endpoint a repository's reviews run on: its own when enabled, else the first enabled one (or null). */
export function pipelineEndpoint(ctx: { db: DatabaseReader }, repo: Doc<"repositories">): Doc<"llmEndpoints"> | null {
  const linked = repo.endpointId !== undefined ? ctx.db.get(repo.endpointId) : null;
  return linked && linked.enabled ? linked : (ctx.db.query("llmEndpoints").collect().find((e) => e.enabled) ?? null);
}

/** The endpoints, model roles, org profile and active learned rules a review of this repository runs with. */
export function repoContext(ctx: { db: DatabaseReader }, repo: Doc<"repositories">) {
  const endpoint = pipelineEndpoint(ctx, repo);
  const settings = ctx.db.query("orgSettings").first();
  const modelRoles = settings?.modelRoles ?? [];
  // The org layer of the review profile (models and reasoning come from `modelRoles`).
  const orgProfile = { reviewDefaults: settings?.reviewDefaults ?? null, repoFileOverrides: settings?.repoFileOverrides ?? null };
  // Every endpoint, for fallback chains (a disabled link is skipped, not the end of the chain).
  const allEndpoints = ctx.db.query("llmEndpoints").collect();
  const enabledEndpoints = allEndpoints.filter((e) => e.enabled);
  const learnedRules = [
    ...ctx.db
      .query("learnedRules")
      .withIndex("by_repo_active", (q) => q.eq("repoId", repo._id).eq("active", true))
      .collect(),
    ...ctx.db
      .query("learnedRules")
      .withIndex("by_active", (q) => q.eq("active", true))
      .collect()
      .filter((r) => r.repoId === undefined),
  ];
  return { repo, endpoint, enabledEndpoints, allEndpoints, modelRoles, orgProfile, learnedRules };
}

/**
 * Everything a pipeline step needs about one review: the review, its repository, the LLM endpoint it runs on (the
 * repository's, else the first enabled one), active learned rules for the repository, and optionally one part.
 */
export const pipelineContext = internalQuery({
  args: { reviewId: v.id("reviews"), partIndex: v.optional(v.number()) },
  handler: (ctx, { reviewId, partIndex }) => {
    const review = ctx.db.get(reviewId);
    if (!review) return null;
    const repo = ctx.db.get(review.repoId);
    if (!repo) return null;
    const part =
      partIndex === undefined
        ? null
        : (ctx.db
            .query("reviewParts")
            .withIndex("by_review", (q) => q.eq("reviewId", reviewId).eq("partIndex", partIndex))
            .first() ?? null);
    const priorBaseSha = review.priorReviewId ? ctx.db.get(review.priorReviewId)?.baseSha : undefined;
    return { review, ...(priorBaseSha ? { priorBaseSha } : {}), ...repoContext(ctx, repo), part };
  },
});

/**
 * `prepare` finished: stores the R2 diff key, file counts and check run, and (re)creates the review's part rows as
 * `pending`. Idempotent for a re-run `prepare` action step.
 */
export const recordPrepared = internalMutation({
  args: {
    reviewId: v.id("reviews"),
    r2DiffKey: v.string(),
    filesChanged: v.number(),
    parts: v.array(v.object({ partIndex: v.number(), files: v.array(v.string()) })),
    githubCheckRunId: v.optional(v.number()),
    prTitle: v.optional(v.string()),
    diffMode: v.optional(v.union(v.literal("full"), v.literal("incremental"))),
  },
  handler: (ctx, { reviewId, r2DiffKey, filesChanged, parts, githubCheckRunId, prTitle, diffMode }) => {
    const review = ctx.db.get(reviewId);
    if (!review) return null;
    if (review.status === "canceled" && githubCheckRunId) ctx.scheduler.runAfter(0, internal.reviewPipeline.closeCheck, { reviewId });
    for (const part of partsOf(ctx, reviewId)) ctx.db.delete(part._id);
    for (const part of parts) {
      ctx.db.insert("reviewParts", {
        reviewId,
        partIndex: part.partIndex,
        files: part.files,
        status: "pending",
        hedged: false,
        degraded: false,
        lookupCalls: 0,
        findingsDrafted: 0,
      });
    }
    ctx.db.patch(reviewId, {
      r2DiffKey,
      filesChanged,
      filesReviewed: 0,
      filesSkipped: 0,
      ...(githubCheckRunId !== undefined ? { githubCheckRunId } : {}),
      ...(prTitle !== undefined && prTitle !== review.prTitle ? { prTitle } : {}),
      ...(diffMode !== undefined ? { diffMode } : {}),
      ...(review.status !== "canceled" ? { status: "reviewing" as const } : {}),
    });
    return null;
  },
});

export const markPartRunning = internalMutation({
  args: { reviewId: v.id("reviews"), partIndex: v.number() },
  handler: (ctx, { reviewId, partIndex }) => {
    const part = ctx.db
      .query("reviewParts")
      .withIndex("by_review", (q) => q.eq("reviewId", reviewId).eq("partIndex", partIndex))
      .first();
    if (part && part.status === "pending") ctx.db.patch(part._id, { status: "running" });
    return null;
  },
});

type DraftFindingArg = {
  ruleId?: Id<"learnedRules">;
  path: string;
  line: number;
  endLine?: number;
  severity: Doc<"findings">["severity"];
  category: string;
  confidence: number;
  title: string;
  body: string;
  suggestion?: string;
  quote?: string;
};

function insertDrafts(
  ctx: MutationCtx,
  review: Doc<"reviews">,
  findings: readonly DraftFindingArg[],
  r2EvidenceKey: string | undefined,
): number {
  for (const f of findings) {
    ctx.db.insert("findings", {
      reviewId: review._id,
      repoId: review.repoId,
      prNumber: review.prNumber,
      path: f.path,
      line: f.line,
      ...(f.endLine !== undefined ? { endLine: f.endLine } : {}),
      severity: f.severity,
      category: f.category,
      confidence: f.confidence,
      title: f.title,
      body: f.body,
      ...(f.ruleId ? { ruleId: f.ruleId } : {}),
      ...(f.suggestion !== undefined ? { suggestion: f.suggestion } : {}),
      ...(f.quote !== undefined ? { quote: f.quote } : {}),
      status: "draft",
      ...(r2EvidenceKey !== undefined ? { r2EvidenceKey } : {}),
      createdAt: ctx.now,
    });
  }
  return findings.length;
}

/** One part reached its final outcome: metrics on its row, its findings as `draft` rows. */
export const recordPartOutcome = internalMutation({
  args: {
    reviewId: v.id("reviews"),
    partIndex: v.number(),
    status: v.union(v.literal("completed"), v.literal("degraded"), v.literal("failed")),
    hedged: v.boolean(),
    degraded: v.boolean(),
    lookupCalls: v.number(),
    durationMs: v.number(),
    error: v.optional(v.string()),
    findings: v.array(vDraftFinding),
    r2EvidenceKey: v.optional(v.string()),
  },
  handler: (ctx, args) => {
    const review = ctx.db.get(args.reviewId);
    if (!review) return null;
    const part = ctx.db
      .query("reviewParts")
      .withIndex("by_review", (q) => q.eq("reviewId", args.reviewId).eq("partIndex", args.partIndex))
      .first();
    if (!part) return null;
    // An action step that ran twice must not draft its findings twice.
    if (!ACTIVE_PART_STATUSES.includes(part.status)) return null;
    const drafted = args.status === "failed" ? 0 : insertDrafts(ctx, review, args.findings, args.r2EvidenceKey);
    ctx.db.patch(part._id, {
      status: args.status,
      hedged: args.hedged,
      degraded: args.degraded,
      lookupCalls: args.lookupCalls,
      findingsDrafted: drafted,
      durationMs: args.durationMs,
      ...(args.error !== undefined ? { error: args.error } : {}),
    });
    return null;
  },
});

/** Draft findings of a side pass (whole-PR system pass, security pass). */
export const recordDraftFindings = internalMutation({
  args: { reviewId: v.id("reviews"), findings: v.array(vDraftFinding), r2EvidenceKey: v.optional(v.string()) },
  handler: (ctx, { reviewId, findings, r2EvidenceKey }) => {
    const review = ctx.db.get(reviewId);
    if (!review) return 0;
    return insertDrafts(ctx, review, findings, r2EvidenceKey);
  },
});

/**
 * Deterministic secret-scanner hits (`@freecorps/prunae-core` `scanDiffForSecrets`), drafted before any LLM call and
 * pre-graded `proven` so self-critique leaves them alone. Idempotent: a re-run `prepare` never drafts a hit twice.
 */
export const recordSecretFindings = internalMutation({
  args: {
    reviewId: v.id("reviews"),
    findings: v.array(
      v.object({
        path: v.string(),
        line: v.number(),
        severity: vSeverity,
        category: v.string(),
        confidence: v.number(),
        title: v.string(),
        body: v.string(),
      }),
    ),
  },
  handler: (ctx, { reviewId, findings }) => {
    const review = ctx.db.get(reviewId);
    if (!review) return 0;
    const existing = findingsOf(ctx, reviewId);
    let inserted = 0;
    for (const f of findings) {
      if (existing.some((e) => e.path === f.path && e.line === f.line && e.title === f.title)) continue;
      ctx.db.insert("findings", {
        reviewId,
        repoId: review.repoId,
        prNumber: review.prNumber,
        path: f.path,
        line: f.line,
        severity: f.severity,
        category: f.category,
        confidence: f.confidence,
        title: f.title,
        body: f.body,
        critiqueGrade: "proven",
        groupKey: `secret:${f.path}:${f.line}`,
        status: "draft",
        createdAt: ctx.now,
      });
      inserted += 1;
    }
    return inserted;
  },
});

/**
 * The reviewing stage is over: parts that never reported (a crashed step) are failed, and the review's file counts
 * are derived from its parts. A file is skipped when any part holding it failed, reviewed otherwise.
 */
export const recordReviewingDone = internalMutation({
  args: { reviewId: v.id("reviews"), missing: v.optional(v.number()), carried: v.optional(v.number()) },
  handler: (ctx, { reviewId, missing = 0, carried = 0 }) => {
    const parts = partsOf(ctx, reviewId);
    for (const part of parts) {
      if (ACTIVE_PART_STATUSES.includes(part.status)) {
        ctx.db.patch(part._id, { status: "failed", error: part.error ?? "part step did not report an outcome" });
        part.status = "failed";
      }
    }
    const skipped = new Set(parts.filter((p) => p.status === "failed").flatMap((p) => p.files));
    const reviewed = new Set(parts.filter((p) => p.status !== "failed").flatMap((p) => p.files).filter((f) => !skipped.has(f)));
    const findingsDrafted = ctx.db
      .query("findings")
      .withIndex("by_review", (q) => q.eq("reviewId", reviewId))
      .collect()
      .filter((f) => f.status === "draft").length;
    if (ctx.db.get(reviewId)) ctx.db.patch(reviewId, { filesReviewed: reviewed.size + carried, filesSkipped: skipped.size + missing });
    return {
      totalParts: parts.length,
      failedParts: parts.filter((p) => p.status === "failed").length,
      degradedParts: parts.filter((p) => p.status === "degraded").length,
      hedgedParts: parts.filter((p) => p.hedged).length,
      lookupCalls: parts.reduce((n, p) => n + p.lookupCalls, 0),
      filesReviewed: reviewed.size + carried,
      filesSkipped: skipped.size + missing,
      findingsDrafted,
    };
  },
});

export const recordTraceKey = internalMutation({
  args: { reviewId: v.id("reviews"), r2TraceKey: v.string() },
  handler: (ctx, { reviewId, r2TraceKey }) => {
    if (ctx.db.get(reviewId)) ctx.db.patch(reviewId, { r2TraceKey });
    return null;
  },
});

/**
 * Review settings the pipeline reads (endpoint, models, budget). Internal until the dashboard's repository settings
 * (Epic 6) expose them.
 */
export const configurePipeline = internalMutation({
  args: {
    repoId: v.id("repositories"),
    endpointId: v.optional(v.id("llmEndpoints")),
    reviewModel: v.optional(v.string()),
    mechanicalModel: v.optional(v.string()),
    timeBudgetSeconds: v.optional(v.number()),
  },
  handler: (ctx, { repoId, ...settings }) => {
    if (!ctx.db.get(repoId)) return null;
    ctx.db.patch(repoId, {
      ...(settings.endpointId !== undefined ? { endpointId: settings.endpointId } : {}),
      ...(settings.reviewModel !== undefined ? { reviewModel: settings.reviewModel } : {}),
      ...(settings.mechanicalModel !== undefined ? { mechanicalModel: settings.mechanicalModel } : {}),
      ...(settings.timeBudgetSeconds !== undefined ? { timeBudgetSeconds: settings.timeBudgetSeconds } : {}),
      updatedAt: ctx.now,
    });
    return null;
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Self-critique and publishing (`ember/reviewPipeline.ts`, Epic 4 / #17)
// ---------------------------------------------------------------------------------------------------------------

const vCritiqueGrade = v.union(v.literal("proven"), v.literal("likely"), v.literal("unverified"), v.literal("dismissed"));

function findingsOf(ctx: { db: Pick<MutationCtx["db"], "query"> }, reviewId: Id<"reviews">) {
  return ctx.db
    .query("findings")
    .withIndex("by_review", (q) => q.eq("reviewId", reviewId))
    .collect();
}

/** The review's findings still in `draft` (not yet critiqued away or posted). */
export const draftFindings = internalQuery({
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) => findingsOf(ctx, reviewId).filter((f) => f.status === "draft"),
});

/**
 * Findings earlier rounds of the same PR posted (still open or since resolved), newest first, each with the last
 * replies of its review thread: the fix-regression pass of an incremental round checks them against the new commits.
 */
export const priorFindingThreads = internalQuery({
  args: { reviewId: v.id("reviews"), limit: v.optional(v.number()) },
  handler: (ctx, { reviewId, limit }) => {
    const review = ctx.db.get(reviewId);
    if (!review) return [];
    const findings = ctx.db
      .query("findings")
      .withIndex("by_repo_pr", (q) => q.eq("repoId", review.repoId).eq("prNumber", review.prNumber))
      .collect()
      .filter((f) => f.reviewId !== reviewId && (f.status === "posted" || f.status === "resolved"))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, Math.max(1, Math.min(limit ?? 20, 50)));
    if (findings.length === 0) return [];
    const threadByFinding = new Map(
      ctx.db
        .query("chatThreads")
        .withIndex("by_repo_pr", (q) => q.eq("repoId", review.repoId).eq("prNumber", review.prNumber))
        .collect()
        .filter((t) => t.findingId !== undefined)
        .map((t) => [t.findingId, t] as const),
    );
    return findings.map((f) => {
      const thread = threadByFinding.get(f._id);
      const replies = thread
        ? ctx.db
            .query("chatMessages")
            .withIndex("by_thread", (q) => q.eq("threadId", thread._id))
            .collect()
            .filter((m) => m.status === "done")
            .slice(-6)
            .map((m) => ({ role: m.role, ...(m.author !== undefined ? { author: m.author } : {}), text: m.text.slice(0, 600) }))
        : [];
      return {
        path: f.path,
        line: f.line,
        ...(f.endLine !== undefined ? { endLine: f.endLine } : {}),
        severity: f.severity,
        title: f.title,
        body: f.body.slice(0, 600),
        status: f.status,
        ...(f.verification !== undefined ? { verification: f.verification } : {}),
        replies,
      };
    });
  },
});

/**
 * What the publishing step reads: the review, its parts, its surviving `draft` findings and the PR's findings still
 * open from earlier rounds (`posted` by another review of the same PR; `resolved` / `dismissed` ones are closed).
 */
export const publishInputs = internalQuery({
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) => {
    const review = ctx.db.get(reviewId);
    if (!review) return null;
    const priorOpen = ctx.db
      .query("findings")
      .withIndex("by_repo_pr", (q) => q.eq("repoId", review.repoId).eq("prNumber", review.prNumber))
      .collect()
      .filter((f) => f.reviewId !== reviewId && f.status === "posted");
    return {
      review,
      parts: partsOf(ctx, reviewId),
      findings: findingsOf(ctx, reviewId).filter((f) => f.status === "draft"),
      priorOpen,
    };
  },
});

/** Closes open findings of a PR. Returns the review comments that none of its open findings needs any more. */
function closeFindings(
  ctx: MutationCtx,
  { repoId, prNumber }: Pick<Doc<"reviews">, "repoId" | "prNumber">,
  ids: readonly Id<"findings">[],
  patch: Pick<Doc<"findings">, "verification"> = {},
): number[] {
  // Snapshot the whole PR before patching so a second finding in the same thread
  // keeps it open even when it came from a different review.
  const open = ctx.db.query("findings").withIndex("by_repo_pr", q => q.eq("repoId", repoId).eq("prNumber", prNumber))
    .collect().filter(f => f.status === "posted");
  const closed = open.filter(f => ids.includes(f._id));
  for (const f of closed) ctx.db.patch(f._id, { ...patch, status: "resolved", resolvedAt: ctx.now });
  for (const reviewId of new Set(closed.map(f => f.reviewId))) refreshPulse(ctx, reviewId);
  // Grouped findings share one comment. Its thread closes only when none of them stays open.
  const stillOpen = new Set(open.filter(f => !closed.includes(f)).map(f => f.githubCommentId));
  return [...new Set(closed.flatMap(f => f.githubCommentId !== undefined && !stillOpen.has(f.githubCommentId) ? [f.githubCommentId] : []))];
}

/** Earlier findings whose file the pull request deleted. */
export const resolveDeleted = internalMutation({
  args: { reviewId: v.id("reviews"), ids: v.array(v.id("findings")) },
  handler: (ctx, { reviewId, ids }) => {
    const review = ctx.db.get(reviewId);
    return review && review.status !== "canceled" ? closeFindings(ctx, review, ids) : [];
  },
});

/**
 * Close only direct predecessors verified at the current incremental head. Never teach rules from a code fix.
 */
export const resolveRechecked = internalMutation({
  args: { reviewId: v.id("reviews"), ids: v.array(v.id("findings")) },
  handler: (ctx, { reviewId, ids }) => {
    const review = ctx.db.get(reviewId);
    if (!review?.priorReviewId || review.status !== "critiquing" || review.diffMode !== "incremental") return [];
    const direct = ids.slice(0, 3).filter(id => ctx.db.get(id)?.reviewId === review.priorReviewId);
    return closeFindings(ctx, review, direct, { verification: "fixed" });
  },
});

/**
 * Verification results: the grade, computed severity and verifier answer of every verified draft, and `dismissed` for
 * drafts the verification policy does not post. Only drafts are touched, so a re-run step never resurrects or
 * re-grades a posted finding. Severity only ever goes down here (the policy computes it; see `decideVerification`).
 */
export const recordCritique = internalMutation({
  args: {
    reviewId: v.id("reviews"),
    results: v.array(
      v.object({
        findingId: v.id("findings"),
        critiqueGrade: v.optional(vCritiqueGrade),
        keep: v.boolean(),
        severity: v.optional(vSeverity),
        verifier: v.optional(vFindingVerifier),
      }),
    ),
  },
  handler: (ctx, { reviewId, results }) => {
    let dismissed = 0;
    for (const r of results) {
      const finding = ctx.db.get(r.findingId);
      if (!finding || finding.reviewId !== reviewId || finding.status !== "draft") continue;
      const lower = r.severity !== undefined && SEVERITIES.indexOf(r.severity) > SEVERITIES.indexOf(finding.severity);
      ctx.db.patch(r.findingId, {
        ...(r.critiqueGrade !== undefined ? { critiqueGrade: r.critiqueGrade } : {}),
        ...(lower ? { severity: r.severity } : {}),
        ...(r.verifier !== undefined ? { verifier: r.verifier } : {}),
        ...(r.keep ? {} : { status: "dismissed" as const }),
      });
      if (!r.keep) dismissed += 1;
    }
    if (dismissed) refreshPulse(ctx, reviewId);
    return { dismissed };
  },
});

/** Waits between looks at the required checks of a clean review: one hour in all. */
export const APPROVAL_RETRY_MS: readonly number[] = [1, 2, 4, 8, 15, 30].map((minutes) => minutes * 60_000);

/** The approval is on GitHub: no later look at the checks repeats it. */
export const recordApproval = internalMutation({
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) => {
    if (ctx.db.get(reviewId)) ctx.db.patch(reviewId, { approvalWithheld: false, approvedOnGitHub: true });
    return null;
  },
});

/**
 * Publication outcome: per-finding status, root-cause group and GitHub comment id, then the review's GitHub review id,
 * posted count and verdict. `status` is omitted for findings whose review could not be submitted (they stay drafts).
 */
export const recordPublication = internalMutation({
  args: {
    reviewId: v.id("reviews"),
    verdict: v.union(v.literal("approve"), v.literal("comment"), v.literal("request_changes"), v.literal("partial")),
    githubReviewId: v.optional(v.number()),
    /** Only required checks still running kept this review from approving: `gates:approveWhenReady` asks again. */
    approveLater: v.optional(v.boolean()),
    /** The review is clean and its checks passed, but GitHub did not allow an approval at that moment. */
    approvalWithheld: v.optional(v.boolean()),
    /** The review went out as an approval, not as a comment. */
    approved: v.optional(v.boolean()),
    quotaRetryAt: v.optional(v.number()),
    updates: v.array(
      v.object({
        findingId: v.id("findings"),
        status: v.optional(v.union(v.literal("posted"), v.literal("dismissed"))),
        publication: v.optional(v.union(v.literal("inline"), v.literal("summary"))),
        groupKey: v.optional(v.string()),
        githubCommentId: v.optional(v.number()),
      }),
    ),
    /** Open findings of earlier rounds of the PR that this one rated higher. */
    raised: v.optional(v.array(v.object({ findingId: v.id("findings"), severity: vSeverity }))),
  },
  handler: (ctx, { reviewId, verdict, githubReviewId, approveLater, approvalWithheld, approved = false, quotaRetryAt, updates, raised = [] }) => {
    const review = ctx.db.get(reviewId);
    if (!review) return { findingsPosted: 0 };
    for (const u of updates) {
      const finding = ctx.db.get(u.findingId);
      if (!finding || finding.reviewId !== reviewId) continue;
      ctx.db.patch(u.findingId, {
        ...(u.status !== undefined ? { status: u.status } : {}),
        ...(u.status === "posted" && !finding.publication ? { publication: u.publication ?? "unknown" as const } : {}),
        ...(u.groupKey !== undefined ? { groupKey: u.groupKey } : {}),
        ...(u.githubCommentId !== undefined ? { githubCommentId: u.githubCommentId } : {}),
      });
    }
    for (const { findingId, severity } of raised) {
      const finding = ctx.db.get(findingId);
      if (finding?.status !== "posted" || finding.repoId !== review.repoId || finding.prNumber !== review.prNumber) continue;
      if (severityRank(severity) > severityRank(finding.severity)) ctx.db.patch(findingId, { severity });
    }
    const findings = findingsOf(ctx, reviewId);
    const findingsPosted = findings.filter((f) => f.status === "posted").length;
    ctx.db.patch(reviewId, {
      pulseCounts: countFindings(findings),
      verdict,
      findingsPosted,
      ...(githubReviewId !== undefined ? { githubReviewId } : {}),
      ...(approvalWithheld ? { approvalWithheld } : {}),
      ...(verdict === "approve" ? { approvedOnGitHub: approved } : {}),
      ...(quotaRetryAt !== undefined ? { quotaRetryAt } : {}),
    });
    if (approveLater) ctx.scheduler.runAfter(APPROVAL_RETRY_MS[0]!, internal.gates.approveWhenReady, { reviewId, attempt: 0 });
    return { findingsPosted };
  },
});

/** Recheck eligibility atomically after the action confirmed the PR is still open at this revision. */
export const resumeQuota = internalMutation({
  args: { reviewId: v.id("reviews"), draft: v.boolean() },
  handler: (ctx, { reviewId, draft }) => {
    const review = ctx.db.get(reviewId);
    if (!review || review.status !== "completed" || review.verdict !== "partial" ||
        !review.quotaRetryAt || ctx.now < review.quotaRetryAt || review.resumeFrom ||
        (review.trigger !== "opened" && review.trigger !== "synchronize")) return null;
    const { repoId, prNumber, headSha, baseSha, prTitle, prAuthor } = review;
    const repo = ctx.db.get(repoId);
    if (!repo?.enabled || !repo.autoReview || (draft && !orgAutomation(ctx).reviewDrafts) ||
        isPullRequestIgnored(ctx, repoId, prNumber)) return null;
    const latest = ctx.db.query("reviews").withIndex("by_repo_pr", q => q.eq("repoId", repoId)
      .eq("prNumber", prNumber)).order("desc").first();
    if (latest?._id !== reviewId) return null;
    ctx.db.patch(reviewId, { quotaRetryAt: undefined });
    return startReview(ctx, { repoId, prNumber, baseSha, headSha, prTitle, prAuthor,
      trigger: review.trigger, resumeFrom: reviewId,
      ...(review.diffMode === "incremental" && review.priorHeadSha ? { priorHeadSha: review.priorHeadSha } : {}),
      ...(review.priorReviewId ? { priorReviewId: review.priorReviewId } : {}),
    });
  },
});
