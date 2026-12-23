import { v } from "@freecorps/ember-server";
import { diagnoseCi } from "@freecorps/prunae-core";
import { internal } from "./_generated/api";
import { githubForRepo } from "./githubAccess";
import { ciDiagnosis } from "../src/github/ciDiagnosis.ts";
import { redactText } from "../src/review/trace.ts";
import { internalAction, internalQuery, internalMutation, type DatabaseReader } from "./_generated/server";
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
    const id = prior?._id ?? ctx.db.insert("ciRuns", row);
    if (prior) ctx.db.replace(id, row);
    if (run.conclusion !== "success") {
      ctx.scheduler.runAfter(0, internal.ci.analyze, { id, runId: run.runId, attempt: run.attempt });
    }
    return "recorded";
  },
});

const identity = { id: v.id("ciRuns"), runId: v.number(), attempt: v.number() };
type Identity = { id: Doc<"ciRuns">["_id"]; runId: number; attempt: number };

function pending(db: DatabaseReader, key: Identity) {
  const run = db.get(key.id);
  if (!run || run.runId !== key.runId || run.attempt !== key.attempt || run.conclusion === "success" || run.diagnosis) return null;
  const repo = db.get(run.repoId);
  if (!repo || !ciEnabled(db, repo) || currentHead(db, repo._id, run.prNumber) !== run.headSha) return null;
  return { repo, run };
}

export const context = internalQuery({
  args: identity,
  handler: (ctx, key) => pending(ctx.db, key),
});

export const finish = internalMutation({
  args: { ...identity, diagnosis: ciDiagnosis },
  handler: (ctx, { diagnosis, ...key }) => {
    if (pending(ctx.db, key)) ctx.db.patch(key.id, { diagnosis, finishedAt: ctx.now });
  },
});

export const analyze = internalAction({
  args: identity,
  handler: async (ctx, key): Promise<void> => {
    const data = await ctx.runQuery(internal.ci.context, key);
    if (!data) return;
    const { repo, run } = data;
    const { owner, name, fullName } = repo;
    const active = async () => {
      const route = await ctx.onShard("global:main").runQuery(internal.installations.resolveRepository, { fullName });
      return route && !route.suspended && route.githubInstallationId === run.installationId;
    };
    if (!await active()) return;
    const github = await githubForRepo(ctx, repo);
    let diagnosis: NonNullable<Doc<"ciRuns">["diagnosis"]> = { state: "unavailable", kind: "job" };
    try {
      if (github?.failedWorkflowJob && github.jobLog) {
        const current = async () => {
          const pr = await github.getPullRequest(owner, name, run.prNumber);
          return pr.state === "open" && pr.head.sha === run.headSha;
        };
        if (!await current()) return;
        const job = await github.failedWorkflowJob(owner, name, run.runId, run.attempt);
        if (job) {
          const jobInfo = { jobId: job.id, ...(job.step === null ? {} : { step: job.step }) };
          diagnosis = { ...diagnosis, ...jobInfo };
          const log = redactText(await github.jobLog(owner, name, job.id));
          const diff = await github.getPullRequestDiff(owner, name, run.prNumber).catch(() => "");
          const evidence = diagnoseCi(log, diff.length <= 2_000_000 ? diff : "");
          diagnosis = {
            ...jobInfo, ...evidence,
            state: evidence.location || evidence.kind === "infrastructure" ? "completed" : "partial",
          };
        }
        if (!await current()) return;
      }
    } catch {
      // Signed log URLs and error bodies must never enter scheduler logs or storage.
      diagnosis = { state: "unavailable", kind: "job",
        ...(diagnosis.jobId ? { jobId: diagnosis.jobId } : {}), ...(diagnosis.step ? { step: diagnosis.step } : {}) };
    }
    if (await active()) await ctx.runMutation(internal.ci.finish, { ...key, diagnosis });
  },
});
