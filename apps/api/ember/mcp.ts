/**
 * Read models behind the `POST /mcp` coding-agent tools (`src/mcp/server.ts`). Internal queries on the caller's org
 * shard; results are compact JSON (no R2 keys, no workflow ids, no secrets).
 */
import { v } from "@freecorps/ember-server";
import type { Doc, Id } from "./_generated/dataModel";
import { internalQuery, type QueryCtx } from "./_generated/server";
import { withLiveUsage } from "./rollups";
import { ruleStatus } from "./rules";
import { summarizeEndpoints } from "./usage";

const SEVERITY_RANK: Readonly<Record<Doc<"findings">["severity"], number>> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

function repoByName(ctx: QueryCtx, fullName: string): Doc<"repositories"> | null {
  return (
    ctx.db
      .query("repositories")
      .withIndex("by_full_name", (q) => q.eq("fullName", fullName.toLowerCase()))
      .first() ?? null
  );
}

function reviewSummary(review: Doc<"reviews">, repoFullName: string) {
  return {
    reviewId: review._id,
    repository: repoFullName,
    prNumber: review.prNumber,
    prTitle: review.prTitle,
    prAuthor: review.prAuthor,
    headSha: review.headSha,
    trigger: review.trigger,
    status: review.status,
    verdict: review.verdict ?? null,
    findingsPosted: review.findingsPosted,
    filesChanged: review.filesChanged,
    filesReviewed: review.filesReviewed,
    estimatedUsd: Math.round(review.estimatedUsd * 1e6) / 1e6,
    startedAt: new Date(review.startedAt).toISOString(),
    completedAt: review.completedAt !== undefined ? new Date(review.completedAt).toISOString() : null,
    ...(review.error !== undefined ? { error: review.error.slice(0, 300) } : {}),
  };
}

function findingSummary(f: Doc<"findings">) {
  return {
    findingId: f._id,
    reviewId: f.reviewId,
    prNumber: f.prNumber,
    path: f.path,
    line: f.line,
    ...(f.endLine !== undefined ? { endLine: f.endLine } : {}),
    severity: f.severity,
    category: f.category,
    confidence: f.confidence,
    title: f.title,
    body: f.body.slice(0, 4_000),
    ...(f.suggestion !== undefined ? { suggestion: f.suggestion.slice(0, 4_000) } : {}),
    status: f.status,
    critiqueGrade: f.critiqueGrade ?? null,
    feedback: f.feedback ?? null,
  };
}

export const listReviews = internalQuery({
  args: { repository: v.optional(v.string()), prNumber: v.optional(v.number()), limit: v.number() },
  handler: (ctx, { repository, prNumber, limit }) => {
    const take = Math.max(1, Math.min(100, Math.floor(limit)));
    if (repository !== undefined) {
      const repo = repoByName(ctx, repository);
      if (!repo) return { reviews: [], note: `repository ${repository} is not installed in this organization` };
      const reviews = ctx.db
        .query("reviews")
        .withIndex("by_repo_pr", (q) => (prNumber !== undefined ? q.eq("repoId", repo._id).eq("prNumber", prNumber) : q.eq("repoId", repo._id)))
        .collect()
        .sort((a, b) => b.startedAt - a.startedAt)
        .slice(0, take);
      return { reviews: reviews.map((r) => reviewSummary(withLiveUsage(ctx, r), repo.fullName)) };
    }
    const names = new Map<Id<"repositories">, string>();
    const reviews = ctx.db.query("reviews").withIndex("by_started").order("desc").take(take);
    return {
      reviews: reviews.map((r) => {
        let name = names.get(r.repoId);
        if (name === undefined) {
          name = ctx.db.get(r.repoId)?.fullName ?? "";
          names.set(r.repoId, name);
        }
        return reviewSummary(withLiveUsage(ctx, r), name);
      }),
    };
  },
});

export const getReview = internalQuery({
  args: { reviewId: v.string() },
  handler: (ctx, { reviewId }) => {
    const id = ctx.db.normalizeId("reviews", reviewId);
    const review = id ? ctx.db.get(id) : null;
    if (!review) return null;
    const repo = ctx.db.get(review.repoId);
    const parts = ctx.db
      .query("reviewParts")
      .withIndex("by_review", (q) => q.eq("reviewId", review._id))
      .collect()
      .map((p) => ({ partIndex: p.partIndex, files: p.files, status: p.status, hedged: p.hedged, degraded: p.degraded, findingsDrafted: p.findingsDrafted }));
    const findings = ctx.db
      .query("findings")
      .withIndex("by_review", (q) => q.eq("reviewId", review._id))
      .collect()
      .filter((f) => f.status !== "draft")
      .sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.path.localeCompare(b.path) || a.line - b.line)
      .map(findingSummary);
    const checks = ctx.db
      .query("checkRuns")
      .withIndex("by_review", (q) => q.eq("reviewId", review._id))
      .collect()
      .map((c) => ({ status: c.status, decision: c.decision ?? null, reasons: c.reasons, advisories: c.advisories.length, checks: c.checks }));
    return { review: reviewSummary(withLiveUsage(ctx, review), repo?.fullName ?? ""), parts, findings, checks };
  },
});

export const listFindings = internalQuery({
  args: {
    reviewId: v.optional(v.string()),
    repository: v.optional(v.string()),
    prNumber: v.optional(v.number()),
    severity: v.optional(v.string()),
    limit: v.number(),
  },
  handler: (ctx, { reviewId, repository, prNumber, severity, limit }) => {
    let rows: Doc<"findings">[] = [];
    if (reviewId !== undefined) {
      const id = ctx.db.normalizeId("reviews", reviewId);
      if (!id) return { findings: [], note: "unknown reviewId" };
      rows = ctx.db
        .query("findings")
        .withIndex("by_review", (q) => q.eq("reviewId", id))
        .collect();
    } else if (repository !== undefined && prNumber !== undefined) {
      const repo = repoByName(ctx, repository);
      if (!repo) return { findings: [], note: `repository ${repository} is not installed in this organization` };
      rows = ctx.db
        .query("findings")
        .withIndex("by_repo_pr", (q) => q.eq("repoId", repo._id).eq("prNumber", prNumber))
        .collect();
    }
    const findings = rows
      .filter((f) => f.status !== "draft" && (severity === undefined || f.severity === severity))
      .sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || b.createdAt - a.createdAt)
      .slice(0, Math.max(1, Math.min(100, Math.floor(limit))))
      .map(findingSummary);
    return { findings };
  },
});

export const listRules = internalQuery({
  args: { repository: v.optional(v.string()), includeInactive: v.boolean() },
  handler: (ctx, { repository, includeInactive }) => {
    const repo = repository !== undefined ? repoByName(ctx, repository) : null;
    if (repository !== undefined && !repo) return { rules: [], note: `repository ${repository} is not installed in this organization` };
    const rules = ctx.db
      .query("learnedRules")
      .collect()
      .map((rule) => ({ rule, status: ruleStatus(rule) }))
      .filter(({ rule, status }) => (includeInactive ? status !== "rejected" : status === "active") && (!repo || rule.repoId === undefined || rule.repoId === repo._id))
      .sort((a, b) => b.rule.hitCount - a.rule.hitCount || b.rule.createdAt - a.rule.createdAt)
      .slice(0, 200)
      .map(({ rule, status }) => ({
        ruleId: rule._id,
        rule: rule.rule,
        ...(rule.rationale !== undefined ? { rationale: rule.rationale } : {}),
        ...(rule.pathGlob !== undefined ? { pathGlob: rule.pathGlob } : {}),
        scope: rule.repoId === undefined ? "organization" : "repository",
        source: rule.source,
        status,
        hitCount: rule.hitCount,
      }));
    return { rules };
  },
});

export const usageSummary = internalQuery({
  args: {},
  handler: (ctx) => {
    const endpoints = ctx.db.query("llmEndpoints").collect();
    return {
      now: new Date(ctx.now).toISOString(),
      endpoints: summarizeEndpoints(ctx, endpoints, ctx.now).map((s, i) => {
        const window = (w: typeof s.fiveHour) => ({
          start: new Date(w.start).toISOString(),
          end: new Date(w.end).toISOString(),
          calls: w.calls,
          inputTokens: w.inputTokens,
          cachedInputTokens: w.cachedInputTokens,
          outputTokens: w.outputTokens,
          reasoningTokens: w.reasoningTokens,
          estimatedUsd: Math.round(w.estimatedUsd * 1e6) / 1e6,
          estimatedPlanCredits: Math.round(w.estimatedPlanCredits * 1e4) / 1e4,
        });
        return {
          name: s.name,
          provider: s.provider,
          ...(s.planId !== undefined ? { planId: s.planId } : {}),
          enabled: endpoints[i]!.enabled,
          maxConcurrency: s.maxConcurrency,
          fiveHour: window(s.fiveHour),
          sevenDay: window(s.sevenDay),
        };
      }),
    };
  },
});
