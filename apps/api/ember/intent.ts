import { v } from "@freecorps/ember-server";
import { acceptanceCriteria } from "@freecorps/prunae-core";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type DatabaseReader, type MutationCtx } from "./_generated/server";
import { orgProfileLayer, repoProfileLayer } from "./profiles";
import { githubForRepo } from "./githubAccess";
import { issueSnapshot } from "../src/github/intent.ts";
import { redactText } from "../src/review/trace.ts";

function latest(db: DatabaseReader, repo: Doc<"repositories">, number: number) {
  return db.query("reviews").withIndex("by_repo_pr", q => q.eq("repoId", repo._id).eq("prNumber", number)).order("desc").first();
}

export function intentRepo(db: DatabaseReader, review: Doc<"reviews">) {
  const repo = db.get(review.repoId);
  if (!repo?.enabled || review.status !== "completed") return null;
  const enabled = repoProfileLayer(repo).layer["intent.enabled"] ?? orgProfileLayer(db.query("orgSettings").first() ?? null).layer["intent.enabled"];
  return enabled && latest(db, repo, review.prNumber)?._id === review._id ? repo : null;
}

export function queueIntent(ctx: Pick<MutationCtx, "db" | "scheduler">, review: Doc<"reviews">) {
  if (!intentRepo(ctx.db, review)) return;
  const revision = (review.intentRevision ?? 0) + 1;
  ctx.db.patch(review._id, { intentRevision: revision, intentStatus: "pending" });
  ctx.scheduler.runAfter(0, internal.intent.collect, { reviewId: review._id, revision });
}

export const refresh = internalMutation({
  args: { githubRepoId: v.number(), number: v.number(), issue: v.boolean() },
  handler: (ctx, args) => {
    const repo = ctx.db.query("repositories").withIndex("by_github_repo_id", q => q.eq("githubRepoId", args.githubRepoId)).first();
    if (!repo?.enabled) return;
    if (!args.issue) {
      const review = latest(ctx.db, repo, args.number);
      if (review) queueIntent(ctx, review);
      return;
    }
    const links = ctx.db.query("intentLinks").withIndex("by_issue", q => q.eq("repoId", repo._id).eq("issueNumber", args.number))
      .order("desc").take(50);
    for (const link of links) {
      const review = ctx.db.get(link.reviewId);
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
    return repo ? { repo, review } : null;
  },
});

export const save = internalMutation({
  args: { ...key, issues: v.array(issueSnapshot), unavailable: v.boolean() },
  handler: (ctx, { reviewId, revision, issues, unavailable }) => {
    const review = ctx.db.get(reviewId);
    if (!review || review.intentRevision !== revision || review.intentStatus !== "pending") return;
    // Superseded or disabled while collecting: nothing will run again for this review, so settle it.
    if (!intentRepo(ctx.db, review)) {
      ctx.db.patch(reviewId, { intentStatus: "ignored" });
      return;
    }
    const old = ctx.db.query("intentLinks").withIndex("by_pr", q => q.eq("repoId", review.repoId).eq("prNumber", review.prNumber)).collect();
    const link = { reviewId, repoId: review.repoId, prNumber: review.prNumber };
    for (const row of old) ctx.db.delete(row._id);
    // Retain only routing metadata on a transient failure, so a later edit can recover.
    if (unavailable) {
      for (const row of old) ctx.db.insert("intentLinks", { ...link, issueNumber: row.issueNumber });
    }
    for (const snapshot of issues) {
      ctx.db.insert("intentLinks", { ...link, issueNumber: snapshot.number, snapshot });
    }
    const intentStatus = unavailable ? "unavailable" : issues.some(i => i.items.length) ? "ready" : "ignored";
    ctx.db.patch(reviewId, { intentStatus });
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
    try {
      const route = await ctx.onShard("global:main").runQuery(internal.installations.resolveRepository, { fullName: repo.fullName });
      const github = route && !route.suspended ? await githubForRepo(ctx, repo) : null;
      const linked = await github?.linkedIssues?.(repo.owner, repo.name, review.prNumber, review.headSha);
      if (linked) {
        const issues = linked.map(({ number, version, body }) => ({
          number, version, items: acceptanceCriteria(redactText(body)),
        }));
        await ctx.runMutation(internal.intent.save, { ...args, issues, unavailable: false });
        return;
      }
    } catch {
      // GitHub errors may contain private issue data.
    }
    await ctx.runMutation(internal.intent.save, { ...args, issues: [], unavailable: true });
  },
});
