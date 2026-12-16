import { v } from "@freecorps/ember-server";
import { WorkflowManager } from "@freecorps/ember-workflows";
import type { Doc, Id } from "./_generated/dataModel";
import { components, internalMutation, internalQuery, mutation, query, type MutationCtx } from "./_generated/server";
import { ensureInstalledRepository } from "./repos";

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

export const listByRepo = query({
  args: { repoId: v.id("repositories") },
  handler: (ctx, { repoId }) =>
    ctx.db
      .query("reviews")
      .withIndex("by_repo_pr", (q) => q.eq("repoId", repoId))
      .order("desc")
      .take(50),
});

export const get = query({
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
    return { review, parts, findings };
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
    if (ctx.db.get(reviewId)?.status === "canceled") return null;
    const done = TERMINAL_REVIEW_STATUSES.includes(status);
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
};

function startReview(ctx: MutationCtx, args: NewReview) {
  const reviewId = ctx.db.insert("reviews", {
    ...args,
    status: "queued",
    filesChanged: 0,
    filesReviewed: 0,
    filesSkipped: 0,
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

export type WebhookEnqueueSkipReason = "repo_disabled" | "auto_review_off" | "duplicate_head_sha";

export type WebhookEnqueueResult =
  | { status: "enqueued"; repoId: Id<"repositories">; reviewId: Id<"reviews">; workflowId: string }
  | { status: "skipped"; reason: WebhookEnqueueSkipReason; repoId: Id<"repositories">; reviewId?: Id<"reviews"> };

/**
 * Webhook entry point on `org:<key>` (called by `ember/http.ts` through `ctx.onShard`). Creates the repository row
 * if the directory routed an unseen repository here, then applies the review gates:
 * - the repository must be enabled;
 * - automatic triggers (`opened` / `synchronize`) need `autoReview` and skip a `(repoId, headSha)` that already has
 *   an active or completed review;
 * - `mention` (an explicit `@prunae review`) ignores `autoReview` and only skips while a review is still active.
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
  },
  handler: (ctx, { githubRepoId, fullName, defaultBranch, ...pr }): WebhookEnqueueResult => {
    const existing = ctx.db
      .query("repositories")
      .withIndex("by_github_repo_id", (q) => q.eq("githubRepoId", githubRepoId))
      .first();
    if (existing && !existing.enabled) return { status: "skipped", reason: "repo_disabled", repoId: existing._id };

    const repoId = existing
      ? existing._id
      : ensureInstalledRepository(ctx, { githubRepoId, fullName, ...(defaultBranch ? { defaultBranch } : {}) })
          .repoId;
    if (existing && defaultBranch && existing.defaultBranch !== defaultBranch) {
      ctx.db.patch(existing._id, { defaultBranch, updatedAt: ctx.now });
    }

    const automatic = pr.trigger === "opened" || pr.trigger === "synchronize";
    const autoReview = existing?.autoReview ?? true;
    if (automatic && !autoReview) return { status: "skipped", reason: "auto_review_off", repoId };

    const sameHead = ctx.db
      .query("reviews")
      .withIndex("by_repo_sha", (q) => q.eq("repoId", repoId).eq("headSha", pr.headSha))
      .collect();
    const blocking = sameHead.find(
      (r) => ACTIVE_REVIEW_STATUSES.includes(r.status) || (automatic && r.status === "completed"),
    );
    if (blocking) return { status: "skipped", reason: "duplicate_head_sha", repoId, reviewId: blocking._id };

    return { status: "enqueued", repoId, ...startReview(ctx, { ...pr, repoId }) };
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
