import { v } from "@freecorps/ember-server";
import { WorkflowManager } from "@freecorps/ember-workflows";
import { components, internalMutation, mutation, query } from "./_generated/server";

const workflow = new WorkflowManager(components.workflows);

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
    const done = status === "completed" || status === "failed" || status === "canceled";
    ctx.db.patch(reviewId, {
      status,
      ...(verdict !== undefined ? { verdict } : {}),
      ...(error !== undefined ? { error } : {}),
      ...(done ? { completedAt: ctx.now } : {}),
    });
    return null;
  },
});

export const enqueue = mutation({
  args: {
    repoId: v.id("repositories"),
    prNumber: v.number(),
    prTitle: v.string(),
    prAuthor: v.string(),
    baseSha: v.string(),
    headSha: v.string(),
    trigger: v.union(v.literal("opened"), v.literal("synchronize"), v.literal("manual"), v.literal("mention")),
  },
  handler: (ctx, args) => {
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
  },
});
