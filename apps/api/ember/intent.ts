import { v } from "@freecorps/ember-server";
import { acceptanceCriteria, reviveReviewProfile } from "@freecorps/prunae-core";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type DatabaseReader, type MutationCtx } from "./_generated/server";
import { orgProfileLayer, repoProfileLayer } from "./profiles";
import { completer } from "./checks";
import { enqueueLaneAction } from "./llm";
import { intentDiff, verifyIntent } from "../src/review/intent.ts";
import { orgKeyOfShard, partInputKey, prepareTraceKey } from "../src/review/trace.ts";
import { bucketOf, githubForRepo } from "./githubAccess";
import { isTransientGitHubError } from "../src/github/client.ts";
import { decision, issueSnapshot } from "../src/github/intent.ts";
import { redactText } from "../src/review/trace.ts";

export function analysisModel(db: DatabaseReader, repo: Doc<"repositories">) {
  const roles = db.query("orgSettings").first()?.modelRoles ?? [];
  const critique = roles.find(r => r.role === "critique");
  const fallback = roles.find(r => r.role === "review");
  const endpointId = critique?.endpointId ?? repo.endpointId ?? fallback?.endpointId;
  const endpoint = endpointId ? db.get(endpointId) : db.query("llmEndpoints").collect().find(e => e.enabled);
  const model = critique?.model || repo.reviewModel || fallback?.model;
  return { endpoint: endpoint?.enabled ? endpoint : null, model };
}

export function latestReview(db: DatabaseReader, repo: Doc<"repositories">, number: number) {
  return db.query("reviews").withIndex("by_repo_pr", q => q.eq("repoId", repo._id).eq("prNumber", number)).order("desc").first();
}

export function intentRepo(db: DatabaseReader, review: Doc<"reviews">) {
  const repo = db.get(review.repoId);
  if (!repo?.enabled || review.status !== "completed") return null;
  const enabled = repoProfileLayer(repo).layer["intent.enabled"] ?? orgProfileLayer(db.query("orgSettings").first() ?? null).layer["intent.enabled"];
  return enabled && latestReview(db, repo, review.prNumber)?._id === review._id ? repo : null;
}

/** `issueNumber` of the link that marks a collection in flight: which issues it will find is not known yet. */
const COLLECTING = 0;

export function queueIntent(ctx: Pick<MutationCtx, "db" | "scheduler">, review: Doc<"reviews">) {
  if (!intentRepo(ctx.db, review)) return;
  const revision = (review.intentRevision ?? 0) + 1;
  ctx.db.patch(review._id, { intentRevision: revision, intentStatus: "pending" });
  const own = ctx.db.query("intentLinks").withIndex("by_review", q => q.eq("reviewId", review._id)).collect();
  if (!own.some(row => row.issueNumber === COLLECTING)) {
    ctx.db.insert("intentLinks", { reviewId: review._id, repoId: review.repoId, prNumber: review.prNumber, issueNumber: COLLECTING });
  }
  ctx.scheduler.runAfter(0, internal.intent.collect, { reviewId: review._id, revision });
}

export const refresh = internalMutation({
  args: { githubRepoId: v.number(), number: v.number(), issue: v.boolean(), removed: v.optional(v.boolean()) },
  handler: (ctx, args) => {
    const repo = ctx.db.query("repositories").withIndex("by_github_repo_id", q => q.eq("githubRepoId", args.githubRepoId)).first();
    if (!repo?.enabled) return;
    if (!args.issue) {
      const review = latestReview(ctx.db, repo, args.number);
      if (review) queueIntent(ctx, review);
      return;
    }
    const linked = (issueNumber: number) => ctx.db.query("intentLinks")
      .withIndex("by_issue", q => q.eq("repoId", repo._id).eq("issueNumber", issueNumber)).order("desc").take(50);
    const links = linked(args.number);
    // A deleted or transferred issue must not survive as kept evidence.
    if (args.removed) for (const link of links) ctx.db.delete(link._id);
    // A collection in flight may have read GitHub before this edit, so it starts over too.
    for (const reviewId of new Set([...links, ...linked(COLLECTING)].map(link => link.reviewId))) {
      const review = ctx.db.get(reviewId);
      if (review) queueIntent(ctx, review);
    }
  },
});

const key = { reviewId: v.id("reviews"), revision: v.number() };

export const context = internalQuery({
  args: key,
  handler: (ctx, { reviewId, revision }) => {
    const review = ctx.db.get(reviewId);
    if (!review || review.intentRevision !== revision) return null;
    const repo = intentRepo(ctx.db, review);
    if (!repo) return null;
    const parts = ctx.db.query("reviewParts").withIndex("by_review", q => q.eq("reviewId", reviewId)).take(4).map(p => p.partIndex);
    return { repo, review, parts, criteria: intentSummary(ctx.db, review), endpoint: analysisModel(ctx.db, repo).endpoint };
  },
});

export const save = internalMutation({
  args: { ...key, issues: v.array(issueSnapshot), unavailable: v.boolean(), keep: v.optional(v.boolean()) },
  handler: (ctx, { reviewId, revision, issues, unavailable, keep }) => {
    const review = ctx.db.get(reviewId);
    if (!review || review.intentRevision !== revision || review.intentStatus !== "pending") return;
    const marker = ctx.db.query("intentLinks").withIndex("by_review", q => q.eq("reviewId", reviewId)).collect()
      .find(row => row.issueNumber === COLLECTING);
    if (marker) ctx.db.delete(marker._id);
    // Superseded or disabled while collecting: nothing will run again for this review, so settle it.
    if (!intentRepo(ctx.db, review)) {
      ctx.db.patch(reviewId, { intentStatus: "ignored" });
      return;
    }
    const old = ctx.db.query("intentLinks").withIndex("by_pr", q => q.eq("repoId", review.repoId).eq("prNumber", review.prNumber)).collect();
    // Only this review's own snapshots: an older round's evidence belongs to another head.
    const kept = unavailable && keep ? old.filter(row => row.reviewId === reviewId && row.snapshot) : [];
    if (kept.length) {
      ctx.db.patch(reviewId, { intentStatus: kept.some(row => row.snapshot?.items.length) ? "ready" : "ignored" });
      return;
    }
    const repo = ctx.db.get(review.repoId);
    // Issue revisions are scoped to a review (and thus its head). Replayed edits need no model call.
    if (!unavailable && issues.length && old.length === issues.length && issues.every(issue =>
      old.some(row => row.reviewId === reviewId && row.decisions && row.issueNumber === issue.number &&
        row.snapshot?.version === issue.version && JSON.stringify(row.snapshot.items) === JSON.stringify(issue.items)))) {
      ctx.db.patch(reviewId, { intentStatus: "ready" });
      return;
    }
    const link = { reviewId, repoId: review.repoId, prNumber: review.prNumber };
    for (const row of old) ctx.db.delete(row._id);
    // Retain only routing metadata on a transient failure, so a later edit can recover.
    if (unavailable) {
      for (const row of old) if (row.issueNumber !== COLLECTING) ctx.db.insert("intentLinks", { ...link, issueNumber: row.issueNumber });
    }
    for (const snapshot of issues) {
      ctx.db.insert("intentLinks", { ...link, issueNumber: snapshot.number, snapshot });
    }
    const intentStatus = unavailable ? "unavailable" : issues.some(i => i.items.length) ? "ready" : "ignored";
    ctx.db.patch(reviewId, { intentStatus });
    if (intentStatus === "ready" && repo) {
      const { endpoint, model } = analysisModel(ctx.db, repo);
      if (endpoint && model) enqueueLaneAction(ctx, {
        endpointId: endpoint._id, stage: "intent", lane: "background", fn: internal.intent.evaluate,
        args: { reviewId, revision, endpointId: endpoint._id, model },
      });
    }
  },
});

export const collect = internalAction({
  args: key,
  handler: async (ctx, args): Promise<void> => {
    const data = await ctx.runQuery(internal.intent.context, args);
    if (!data) {
      // `save` drops stale revisions and settles a review that stopped being eligible before collection began.
      await ctx.runMutation(internal.intent.save, { ...args, issues: [], unavailable: true });
      return;
    }
    if (data.review.intentStatus !== "pending") return;
    const { repo, review } = data;
    let keep = false;
    try {
      const route = await ctx.onShard("global:main").runQuery(internal.installations.resolveRepository, { fullName: repo.fullName });
      const github = route && !route.suspended ? await githubForRepo(ctx, repo) : null;
      const linked = await github?.linkedIssues?.(repo.owner, repo.name, review.prNumber, review.headSha);
      if (linked === "closed") keep = true;
      else if (linked) {
        const issues = linked.map(({ number, version, body }) => ({
          number, version, items: acceptanceCriteria(redactText(body)),
        }));
        await ctx.runMutation(internal.intent.save, { ...args, issues, unavailable: false });
        return;
      }
    } catch (error) {
      // GitHub errors may contain private issue data, so only their class is used.
      keep = isTransientGitHubError(error);
    }
    await ctx.runMutation(internal.intent.save, { ...args, issues: [], unavailable: true, keep });
  },
});

export function intentSummary(db: DatabaseReader, review: Doc<"reviews">) {
  if (review.intentStatus !== "ready" || !intentRepo(db, review)) return [];
  return db.query("intentLinks").withIndex("by_review", q => q.eq("reviewId", review._id)).collect()
    .flatMap(link => link.snapshot?.items.map(item => {
      const id = `${link.issueNumber}:${item.line}`;
      const result = link.decisions?.find(d => d.id === id);
      return { id, issue: link.issueNumber, ...item, status: result?.status ?? "inconclusive" as const,
        ...(result ? { path: result.path, codeLine: result.line } : {}) };
    }) ?? []);
}

export const finish = internalMutation({
  args: { ...key, decisions: v.array(decision) },
  handler: (ctx, { reviewId, revision, decisions }) => {
    const review = ctx.db.get(reviewId);
    if (!review || review.intentRevision !== revision || review.intentStatus !== "ready" || !intentRepo(ctx.db, review)) return;
    for (const link of ctx.db.query("intentLinks").withIndex("by_review", q => q.eq("reviewId", reviewId)).collect()) {
      ctx.db.patch(link._id, { decisions: decisions.filter(d => d.id.startsWith(link.issueNumber + ":")) });
    }
  },
});

export const evaluate = internalAction({
  args: { ...key, endpointId: v.id("llmEndpoints"), model: v.string() },
  handler: async (ctx, { reviewId, revision, endpointId, model }): Promise<void> => {
    const key = { reviewId, revision };
    const data = await ctx.runQuery(internal.intent.context, key);
    if (!data || data.review.intentStatus !== "ready" || !data.criteria.length) return;
    const { repo, review } = data;
    try {
      const route = await ctx.onShard("global:main").runQuery(internal.installations.resolveRepository, { fullName: repo.fullName });
      if (!route || route.suspended) return;
      const github = await githubForRepo(ctx, repo);
      if (!github) return;
      const current = async () => {
        const pr = await github.getPullRequest(repo.owner, repo.name, review.prNumber);
        return pr.state === "open" && pr.head.sha === review.headSha;
      };
      if (!await current()) return;
      // The stored review diff may contain only the incremental round.
      const rawDiff = await github.getPullRequestDiff(repo.owner, repo.name, review.prNumber);
      const bucket = bucketOf(ctx);
      const prepared = await bucket?.get(prepareTraceKey(orgKeyOfShard(ctx.shard), reviewId));
      const profile = prepared ? reviveReviewProfile((await prepared.json() as { profile?: unknown }).profile) : null;
      if (!profile && review.r2DiffKey) return;
      const diff = intentDiff(rawDiff, profile?.values["paths.ignore"] ?? []);
      const packs: string[] = [];
      if (bucket) {
        for (const index of data.parts) {
          const object = await bucket.get(partInputKey(orgKeyOfShard(ctx.shard), reviewId, index));
          if (!object) continue;
          const part = await object.json() as { context?: string };
          if (part.context) packs.push(part.context.slice(0, 6000));
        }
      }
      const fresh = await ctx.runQuery(internal.intent.context, key);
      if (!fresh || fresh.endpoint?._id !== endpointId || !fresh.endpoint.enabled || !await current()) return;
      const criteria = data.criteria.slice(0, 12).map(({ id, text }) => ({ id, text }));
      const decisions = await verifyIntent(completer(ctx, fresh.endpoint, reviewId, "intent"), model, criteria, diff, packs);
      if (await current()) await ctx.runMutation(internal.intent.finish, { ...key, decisions });
    } catch {
      // Missing GitHub, context or model evidence leaves every criterion inconclusive.
    }
  },
});
