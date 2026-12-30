/**
 * Weekly engineering digest of an org (Epic 8, freecorps/prunae#28): reviews, verdicts, top findings, secret catches,
 * Merge Gate / autofix / visual activity, LLM + OpenDesign spend and peer recall over the last `days` (default 7).
 *
 * `digests:generate` is a reactive query (the dashboard renders it live); `digests:publish` additionally queues it
 * as a `digest.weekly` outbound webhook so an org can forward it to email or chat.
 */
import { v } from "@freecorps/ember-server";
import type { Doc, Id } from "./_generated/dataModel";
import { fromAuth, mutation, query, type QueryCtx } from "./_generated/server";
import { hooks } from "./outboundWebhooks";
import { median, renderDigestHtml, renderDigestMarkdown, type DigestData, type DigestFinding, type DigestSeverity } from "../src/digests/render.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const SECRET_TITLE = /^Hard-coded .+ committed in the diff$/;
const SEVERITY_RANK: Readonly<Record<DigestSeverity, number>> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

function orgNameOf(explicit: string | undefined): string {
  return explicit && explicit.trim() !== "" ? explicit.trim().slice(0, 100) : "your organization";
}

export function buildDigestData(ctx: QueryCtx, options: { now: number; days: number; orgName: string }): DigestData {
  const periodEnd = options.now;
  const periodStart = periodEnd - options.days * DAY_MS;
  const inWindow = (t: number | undefined) => t !== undefined && t >= periodStart && t <= periodEnd;
  const repoNames = new Map<Id<"repositories">, string>();
  const repoName = (id: Id<"repositories">) => {
    let name = repoNames.get(id);
    if (name === undefined) {
      name = ctx.db.get(id)?.fullName ?? "unknown";
      repoNames.set(id, name);
    }
    return name;
  };

  const reviews = ctx.db
    .query("reviews")
    .withIndex("by_started", (q) => q.gte("startedAt", periodStart).lte("startedAt", periodEnd))
    .collect();
  const verdicts = { approve: 0, comment: 0, request_changes: 0, partial: 0 };
  const durations: number[] = [];
  let filesReviewed = 0;
  for (const r of reviews) {
    if (r.status === "completed" && r.verdict) verdicts[r.verdict] += 1;
    if (r.status === "completed" && r.completedAt !== undefined) durations.push(r.completedAt - r.startedAt);
    filesReviewed += r.filesReviewed;
  }

  const findings: Doc<"findings">[] = [];
  for (const r of reviews) {
    findings.push(
      ...ctx.db
        .query("findings")
        .withIndex("by_review", (q) => q.eq("reviewId", r._id))
        .collect(),
    );
  }
  const posted = findings.filter((f) => f.status === "posted" || f.status === "resolved");
  const bySeverity: Record<DigestSeverity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of posted) bySeverity[f.severity] += 1;
  const secrets = posted.filter((f) => f.category === "security" && SECRET_TITLE.test(f.title));
  const top: DigestFinding[] = posted
    .filter((f) => f.severity === "critical" || f.severity === "high")
    .sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || b.confidence - a.confidence || b.createdAt - a.createdAt)
    .slice(0, 10)
    .map((f) => ({ repository: repoName(f.repoId), prNumber: f.prNumber, path: f.path, line: f.line, severity: f.severity, title: f.title }));

  const endpoints = new Map(ctx.db.query("llmEndpoints").collect().map((e) => [e._id, e]));
  const stages = new Map<string, { stage: string; estimatedUsd: number; calls: number }>();
  const spend = { calls: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, estimatedUsd: 0, openDesignCredits: 0, openDesignUsd: 0 };
  for (const endpointId of [...endpoints.keys(), undefined]) {
    const rows = ctx.db
      .query("usageLedger")
      .withIndex("by_endpoint_time", (q) => q.eq("endpointId", endpointId).gte("createdAt", periodStart).lte("createdAt", periodEnd))
      .collect();
    const openDesign = endpointId !== undefined && endpoints.get(endpointId)?.provider === "opendesign";
    for (const row of rows) {
      spend.calls += 1;
      spend.inputTokens += row.inputTokens;
      spend.outputTokens += row.outputTokens;
      spend.reasoningTokens += row.reasoningTokens;
      spend.estimatedUsd += row.estimatedUsd;
      if (openDesign) {
        spend.openDesignCredits += row.estimatedPlanCredits;
        spend.openDesignUsd += row.estimatedUsd;
      }
      const stage = stages.get(row.stage) ?? { stage: row.stage, estimatedUsd: 0, calls: 0 };
      stage.estimatedUsd += row.estimatedUsd;
      stage.calls += 1;
      stages.set(row.stage, stage);
    }
  }

  const evaluations = ctx.db
    .query("peerRecallEvaluations")
    .withIndex("by_evaluated", (q) => q.gte("evaluatedAt", periodStart).lte("evaluatedAt", periodEnd))
    .collect();

  const checkRuns = ctx.db.query("checkRuns").collect().filter((c) => inWindow(c.createdAt));
  const autofix = ctx.db.query("autofixJobs").collect().filter((j) => inWindow(j.createdAt));
  const visual = ctx.db.query("visualChecks").collect().filter((c) => inWindow(c.createdAt));

  return {
    orgName: options.orgName,
    periodStart,
    periodEnd,
    reviews: {
      total: reviews.length,
      completed: reviews.filter((r) => r.status === "completed").length,
      failed: reviews.filter((r) => r.status === "failed").length,
      pullRequests: new Set(reviews.map((r) => `${r.repoId}#${r.prNumber}`)).size,
      repositories: new Set(reviews.map((r) => r.repoId)).size,
      verdicts,
      filesReviewed,
      medianDurationMs: median(durations),
    },
    findings: {
      posted: posted.length,
      bySeverity,
      helpful: findings.filter((f) => f.feedback === "helpful").length,
      dismissed: findings.filter((f) => f.feedback === "dismiss" || (f.status === "dismissed" && !f.dismissedWith)).length,
      top,
    },
    secrets: { caught: secrets.length, repositories: [...new Set(secrets.map((f) => repoName(f.repoId)))].sort() },
    spend: {
      ...spend,
      estimatedUsd: Math.round(spend.estimatedUsd * 1e6) / 1e6,
      openDesignUsd: Math.round(spend.openDesignUsd * 1e6) / 1e6,
      topStages: [...stages.values()].sort((a, b) => b.estimatedUsd - a.estimatedUsd || b.calls - a.calls).slice(0, 5),
    },
    peerRecall: {
      evaluations: evaluations.length,
      issues: evaluations.reduce((n, e) => n + e.issues, 0),
      recalled: evaluations.reduce((n, e) => n + e.recalled, 0),
      prunaeOnly: evaluations.reduce((n, e) => n + e.prunaeOnly, 0),
    },
    checks: {
      runs: checkRuns.length,
      pass: checkRuns.filter((c) => c.decision === "pass").length,
      warn: checkRuns.filter((c) => c.decision === "warn").length,
      block: checkRuns.filter((c) => c.decision === "block").length,
      advisories: checkRuns.reduce((n, c) => n + c.advisories.length, 0),
    },
    autofix: {
      requested: autofix.length,
      completed: autofix.filter((j) => j.status === "completed").length,
      rejected: autofix.filter((j) => j.status === "rejected").length,
    },
    visual: { checks: visual.length, issues: visual.reduce((n, c) => n + c.issueCount, 0) },
  };
}

const vDigestArgs = { now: v.optional(v.number()), days: v.optional(v.number()), orgName: v.optional(v.string()) };

function windowDays(days: number | undefined): number {
  return Math.max(1, Math.min(31, Math.floor(days ?? 7)));
}

/** The digest (data, Markdown and HTML) of the last `days` (default 7) ending at `now` (default: query time). */
export const generate = query({
  shard: { org: fromAuth("org") },
  args: vDigestArgs,
  handler: (ctx, { now, days, orgName }) => {
    const data = buildDigestData(ctx, { now: now ?? ctx.now, days: windowDays(days), orgName: orgNameOf(orgName) });
    return { data, markdown: renderDigestMarkdown(data), html: renderDigestHtml(data) };
  },
});

/** Generates the digest and queues it as a `digest.weekly` outbound webhook (endpoints subscribed to it or `*`). */
export const publish = mutation({
  shard: { org: fromAuth("org") },
  args: vDigestArgs,
  handler: (ctx, { now, days, orgName }) => {
    const data = buildDigestData(ctx, { now: now ?? ctx.now, days: windowDays(days), orgName: orgNameOf(orgName) });
    const markdown = renderDigestMarkdown(data);
    const sent = hooks.send(ctx, "digest.weekly", { data, markdown });
    return { data, markdown, deliveries: sent.deliveries.length };
  },
});
