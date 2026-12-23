import { v } from "@freecorps/ember-server";
import { internalMutation, type DatabaseReader } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { orgProfileLayer, repoProfileLayer } from "./profiles";

export function ciEnabled(db: DatabaseReader, repo: Doc<"repositories">): boolean {
  return repo.enabled && (repoProfileLayer(repo).layer["ci.enabled"]
    ?? orgProfileLayer(db.query("orgSettings").first() ?? null).layer["ci.enabled"] ?? false);
}

export function currentHead(db: DatabaseReader, repoId: Doc<"repositories">["_id"], prNumber: number) {
  return db.query("reviews").withIndex("by_repo_pr", q => q.eq("repoId", repoId).eq("prNumber", prNumber))
    .order("desc").first()?.headSha;
}

// Keep a high-water mark per workflow, including successful reruns. Late failures cannot reopen them.
export const record = internalMutation({
  args: {
    githubRepoId: v.number(), fullName: v.string(), installationId: v.number(),
    prNumber: v.number(), headSha: v.string(), workflowId: v.number(), runId: v.number(),
    attempt: v.number(), conclusion: v.union(v.literal("failure"), v.literal("timed_out"),
      v.literal("startup_failure"), v.literal("success")),
  },
  handler: (ctx, { githubRepoId, fullName, ...run }) => {
    const repo = ctx.db.query("repositories").withIndex("by_github_repo_id", q => q.eq("githubRepoId", githubRepoId)).first();
    if (!repo || repo.fullName.toLowerCase() !== fullName.toLowerCase() || !ciEnabled(ctx.db, repo)) return "disabled";
    if (currentHead(ctx.db, repo._id, run.prNumber) !== run.headSha) return "unmatched";
    const prior = ctx.db.query("ciRuns").withIndex("by_workflow", q => q.eq("repoId", repo._id)
      .eq("prNumber", run.prNumber).eq("headSha", run.headSha).eq("workflowId", run.workflowId)).first();
    if (prior && (prior.runId > run.runId || (prior.runId === run.runId && prior.attempt >= run.attempt))) return "stale";
    const row = { ...run, repoId: repo._id, receivedAt: ctx.now };
    if (prior) ctx.db.patch(prior._id, row);
    else ctx.db.insert("ciRuns", row);
    return "recorded";
  },
});
