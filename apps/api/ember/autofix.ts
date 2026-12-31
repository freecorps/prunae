/**
 * `@prunae fix` (Epic 8, freecorps/prunae#28): guarded autofix jobs on the org shard.
 *
 * ```text
 * @prunae fix [suggestion|branch] [instruction]  ─► http.ts ─► autofix:request (job `queued`, idempotent per comment)
 *   target: the finding of the thread the comment replies in, else the PR's most severe posted finding with a
 *           suggestion (else the most severe posted finding)
 * autofix:run ─► 👀 → PR head → runAutofix (path guard, secret guard, minimal patch → R2)
 *             → suggestion comment | fix-branch commit (Git Data API) → job `completed` / `rejected` → 🚀 / reply
 * ```
 */
import { EmberError, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import { endpointModel } from "../src/llm/presets.ts";
import type { Doc, Id } from "./_generated/dataModel";
import { fromAuth, internalAction, internalMutation, internalQuery, mutation, query, type ActionCtx, type MutationCtx } from "./_generated/server";
import { bucketOf, describeError, githubForRepo } from "./githubAccess";
import { estimateCallCost, governedStream, recordCutCall, resolveApiKey } from "./llm";
import { ensureInstalledRepository, followRename } from "./repos";
import { llmFixGenerator, runAutofix, type AutofixOutcome, type GenerateFix } from "../src/autofix/service.ts";
import type { ReactionContent } from "../src/github/types.ts";
import { getReviewRuntime, type ReviewGitHub } from "../src/review/runtime.ts";
import { orgKeyOfShard } from "../src/review/trace.ts";

const vMode = v.union(v.literal("suggestion"), v.literal("branch"));
const vSource = v.union(v.literal("issue_comment"), v.literal("pull_request_review_comment"));
const SEVERITY_RANK: Readonly<Record<Doc<"findings">["severity"], number>> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

export interface AutofixRequestResult {
  status: "queued" | "duplicate" | "repo_disabled";
  jobId?: Id<"autofixJobs">;
  findingId?: Id<"findings">;
}

/** The posted finding a PR-level `@prunae fix` targets: suggestion first, then severity, then newest. */
function bestFinding(ctx: Pick<MutationCtx, "db">, repoId: Id<"repositories">, prNumber: number): Doc<"findings"> | null {
  const open = ctx.db
    .query("findings")
    .withIndex("by_repo_pr", (q) => q.eq("repoId", repoId).eq("prNumber", prNumber))
    .collect()
    .filter((f) => f.status === "posted");
  open.sort(
    (a, b) =>
      Number(b.suggestion !== undefined) - Number(a.suggestion !== undefined) ||
      SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
      b.createdAt - a.createdAt,
  );
  return open[0] ?? null;
}

function insertJob(
  ctx: MutationCtx,
  fields: {
    repo: Doc<"repositories">;
    prNumber: number;
    finding: Doc<"findings"> | null;
    mode: "suggestion" | "branch";
    instruction: string;
    requestedBy: string;
    triggerCommentId?: number;
    triggerSource?: "issue_comment" | "pull_request_review_comment";
  },
): Id<"autofixJobs"> {
  const instruction = fields.instruction.trim().slice(0, 1_000);
  const jobId = ctx.db.insert("autofixJobs", {
    repoId: fields.repo._id,
    prNumber: fields.prNumber,
    ...(fields.finding ? { findingId: fields.finding._id, reviewId: fields.finding.reviewId, path: fields.finding.path } : {}),
    mode: fields.mode,
    status: "queued",
    ...(instruction ? { instruction } : {}),
    requestedBy: fields.requestedBy.slice(0, 100),
    ...(fields.triggerCommentId !== undefined ? { triggerCommentId: fields.triggerCommentId } : {}),
    ...(fields.triggerSource !== undefined ? { triggerSource: fields.triggerSource } : {}),
    createdAt: ctx.now,
  });
  ctx.scheduler.runAfter(0, internal.autofix.run, { jobId });
  return jobId;
}

/** A `@prunae fix` comment, routed to this org shard by the webhook. Idempotent per GitHub comment id. */
export const request = internalMutation({
  args: {
    repository: v.object({ githubRepoId: v.number(), fullName: v.string() }),
    prNumber: v.number(),
    mode: vMode,
    instruction: v.string(),
    requestedBy: v.string(),
    triggerCommentId: v.number(),
    triggerSource: vSource,
    findingId: v.optional(v.id("findings")),
  },
  handler: (ctx, args): AutofixRequestResult => {
    const existing = ctx.db
      .query("repositories")
      .withIndex("by_github_repo_id", (q) => q.eq("githubRepoId", args.repository.githubRepoId))
      .first();
    if (existing && !existing.enabled) return { status: "repo_disabled" };
    if (existing) followRename(ctx, existing, args.repository.fullName);
    const repoId = existing?._id ?? ensureInstalledRepository(ctx, args.repository).repoId;
    const repo = ctx.db.get(repoId);
    if (!repo) return { status: "repo_disabled" };
    const duplicate = ctx.db
      .query("autofixJobs")
      .withIndex("by_trigger_comment", (q) => q.eq("triggerCommentId", args.triggerCommentId))
      .first();
    if (duplicate) return { status: "duplicate", jobId: duplicate._id };
    const threadFinding = args.findingId !== undefined ? ctx.db.get(args.findingId) : null;
    const finding = threadFinding && threadFinding.repoId === repo._id ? threadFinding : bestFinding(ctx, repo._id, args.prNumber);
    const jobId = insertJob(ctx, {
      repo,
      prNumber: args.prNumber,
      finding,
      mode: args.mode,
      instruction: args.instruction,
      requestedBy: args.requestedBy,
      triggerCommentId: args.triggerCommentId,
      triggerSource: args.triggerSource,
    });
    return { status: "queued", jobId, ...(finding ? { findingId: finding._id } : {}) };
  },
});

/** Dashboard identities are not verified GitHub logins. Only authenticated GitHub comments can request writes. */
export const requestForFinding = mutation({
  shard: { org: fromAuth("org") },
  args: { findingId: v.id("findings"), mode: v.optional(vMode), instruction: v.optional(v.string()) },
  handler: (ctx, { findingId, mode, instruction }) => {
    if (mode === "branch") throw new EmberError("ValidationError", "Request branch writes from a GitHub comment so Prunae can verify write access.");
    const finding = ctx.db.get(findingId);
    if (!finding) throw new EmberError("NotFound", "Finding not found.");
    const repo = ctx.db.get(finding.repoId);
    if (!repo || !repo.enabled) throw new EmberError("ValidationError", "The repository is not enabled.");
    const requestedBy = ctx.auth.getUserIdentity()?.subject ?? "dashboard";
    const jobId = insertJob(ctx, { repo, prNumber: finding.prNumber, finding, mode: "suggestion", instruction: instruction ?? "", requestedBy });
    return { jobId };
  },
});

export const runContext = internalQuery({
  args: { jobId: v.id("autofixJobs") },
  handler: (ctx, { jobId }) => {
    const job = ctx.db.get(jobId);
    if (!job) return null;
    const repo = ctx.db.get(job.repoId);
    if (!repo) return null;
    const finding = job.findingId !== undefined ? ctx.db.get(job.findingId) : null;
    // The finding's line numbers belong to the head its review read.
    const reviewedSha = finding ? ctx.db.get(finding.reviewId)?.headSha : undefined;
    const linked = repo.endpointId !== undefined ? ctx.db.get(repo.endpointId) : null;
    const endpoint = linked && linked.enabled ? linked : (ctx.db.query("llmEndpoints").collect().find((e) => e.enabled) ?? null);
    return { job, repo, finding, endpoint, ...(reviewedSha !== undefined ? { reviewedSha } : {}) };
  },
});

export const markRunning = internalMutation({
  args: { jobId: v.id("autofixJobs") },
  handler: (ctx, { jobId }) => {
    const job = ctx.db.get(jobId);
    if (!job || job.status !== "queued") return false;
    ctx.db.patch(jobId, { status: "running" });
    return true;
  },
});

export const complete = internalMutation({
  args: {
    jobId: v.id("autofixJobs"),
    status: v.union(v.literal("completed"), v.literal("rejected"), v.literal("failed")),
    mode: v.optional(vMode),
    path: v.optional(v.string()),
    rejection: v.optional(v.string()),
    headSha: v.optional(v.string()),
    branch: v.optional(v.string()),
    commitSha: v.optional(v.string()),
    githubCommentId: v.optional(v.number()),
    r2PatchKey: v.optional(v.string()),
    linesChanged: v.optional(v.number()),
    error: v.optional(v.string()),
  },
  handler: (ctx, { jobId, ...result }) => {
    if (!ctx.db.get(jobId)) return;
    ctx.db.patch(jobId, { ...result, completedAt: ctx.now });
  },
});

function generator(ctx: ActionCtx, endpoint: Doc<"llmEndpoints"> | null, repo: Doc<"repositories">, reviewId: Id<"reviews"> | undefined): GenerateFix | undefined {
  const model = endpoint && endpointModel(endpoint.provider, repo.mechanicalModel?.trim() || repo.reviewModel?.trim() || "");
  if (!endpoint || !model) return undefined;
  const runtime = getReviewRuntime();
  const apiKey = resolveApiKey(ctx.env, endpoint.secretRef);
  const options = {
    endpoint: {
      provider: endpoint.provider,
      baseUrl: endpoint.baseUrl,
      concurrency: endpoint.maxConcurrency,
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(endpoint.planId !== undefined ? { plan: endpoint.planId } : {}),
    },
    ...(runtime.llmFetch ? { fetch: runtime.llmFetch } : {}),
    ...(runtime.now ? { now: runtime.now } : {}),
  };
  return llmFixGenerator(model, async (request) => {
    const started = Date.now();
    const result = await governedStream(ctx, endpoint._id, options, request).catch(async (error: unknown) => {
      await recordCutCall(ctx, endpoint, error, { stage: "autofix", model: request.model, startedAt: started, ...(reviewId !== undefined ? { reviewId, rollupReview: false } : {}) });
      throw error;
    });
    const used = result.model ?? request.model;
    const cost = estimateCallCost(endpoint, used, result.usage);
    try {
      await ctx.runMutation(internal.usage.record, {
        endpointId: endpoint._id,
        ...(reviewId !== undefined ? { reviewId, rollupReview: false } : {}),
        stage: "autofix",
        model: used,
        inputTokens: result.usage.inputTokens,
        cachedInputTokens: result.usage.cachedInputTokens,
        outputTokens: result.usage.outputTokens,
        reasoningTokens: result.usage.reasoningTokens,
        estimatedUsd: cost.estimatedUsd,
        estimatedPlanCredits: cost.estimatedPlanCredits,
        durationMs: result.latencyMs,
      });
    } catch (error) {
      console.error(`prunae: autofix usage record failed: ${describeError(error)}`);
    }
    return result;
  });
}

type Job = Doc<"autofixJobs">;

async function react(github: ReviewGitHub, repo: Doc<"repositories">, job: Job, content: ReactionContent): Promise<void> {
  if (!github.addReaction || job.triggerCommentId === undefined) return;
  try {
    await github.addReaction(repo.owner, repo.name, { kind: job.triggerSource === "pull_request_review_comment" ? "review_comment" : "issue_comment", id: job.triggerCommentId }, content);
  } catch (error) {
    console.warn(`prunae: autofix reaction failed: ${describeError(error)}`);
  }
}

/** Explains a refusal where the request was made (the inline thread, else the PR conversation). */
async function explain(github: ReviewGitHub, repo: Doc<"repositories">, job: Job, finding: Doc<"findings"> | null, text: string): Promise<number | undefined> {
  const body = `@${job.requestedBy} ${text}`;
  try {
    const root = finding?.githubCommentId;
    if (job.triggerSource === "pull_request_review_comment" && root !== undefined && github.replyToReviewComment) {
      return (await github.replyToReviewComment(repo.owner, repo.name, job.prNumber, root, body)).id;
    }
    if (github.createIssueComment) return (await github.createIssueComment(repo.owner, repo.name, job.prNumber, body)).id;
  } catch (error) {
    console.warn(`prunae: autofix reply on ${repo.fullName}#${job.prNumber} not posted: ${describeError(error)}`);
  }
  return undefined;
}

export interface AutofixRunSummary {
  status: "completed" | "rejected" | "failed" | "missing" | "skipped";
  rejection?: string;
  mode?: "suggestion" | "branch";
  branch?: string;
  commitSha?: string;
  githubCommentId?: number;
  r2PatchKey?: string;
  error?: string;
}

/** Runs one autofix job. Never throws: the outcome is recorded on the job (and explained on GitHub). */
export const run = internalAction({
  args: { jobId: v.id("autofixJobs") },
  handler: async (ctx, { jobId }): Promise<AutofixRunSummary> => {
    const context = await ctx.runQuery(internal.autofix.runContext, { jobId });
    if (!context) return { status: "missing" };
    if (!(await ctx.runMutation(internal.autofix.markRunning, { jobId }))) return { status: "skipped" };
    const { job, repo, finding, endpoint, reviewedSha } = context;
    const github = await githubForRepo(ctx, repo);
    const fail = async (error: string): Promise<AutofixRunSummary> => {
      // A dashboard request has no comment to answer; its status shows there.
      const githubCommentId = github && job.triggerCommentId !== undefined
        ? await explain(github, repo, job, finding, "⚠️ I couldn't finish this fix because of an unexpected error. Please try again.")
        : undefined;
      await ctx.runMutation(internal.autofix.complete, { jobId, status: "failed", error, ...(githubCommentId !== undefined ? { githubCommentId } : {}) });
      return { status: "failed", error };
    };

    const bucket = bucketOf(ctx);
    if (!github) return fail("GitHub is not configured for this repository");
    if (!bucket) return fail("the EMBER_FILES R2 bucket is not bound");
    await react(github, repo, job, "eyes");

    if (!finding) {
      const githubCommentId = await explain(github, repo, job, null, "I couldn't find a posted Prunae finding to fix on this pull request. Reply `@prunae fix` inside a finding's thread.");
      await ctx.runMutation(internal.autofix.complete, { jobId, status: "rejected", rejection: "no_target", ...(githubCommentId !== undefined ? { githubCommentId } : {}) });
      return { status: "rejected", rejection: "no_target" };
    }

    let outcome: AutofixOutcome;
    let headSha: string;
    try {
      const pr = await github.getPullRequest(repo.owner, repo.name, job.prNumber);
      if (pr.state === "closed") {
        const githubCommentId = await explain(github, repo, job, finding, "This pull request is closed, so I didn't prepare a fix.");
        await ctx.runMutation(internal.autofix.complete, { jobId, status: "rejected", rejection: "pr_closed", path: finding.path, ...(githubCommentId !== undefined ? { githubCommentId } : {}) });
        return { status: "rejected", rejection: "pr_closed" };
      }
      headSha = pr.head.sha;
      const generate = generator(ctx, endpoint, repo, finding.reviewId);
      outcome = await runAutofix(
        {
          jobId,
          org: orgKeyOfShard(ctx.shard),
          owner: repo.owner,
          repo: repo.name,
          prNumber: job.prNumber,
          headSha,
          ...(pr.head.ref && pr.head.repoFullName ? { headRef: pr.head.ref, headRepo: pr.head.repoFullName } : {}),
          mode: job.mode,
          target: {
            findingId: finding._id,
            path: finding.path,
            line: finding.line,
            ...(reviewedSha !== undefined ? { reviewedSha } : {}),
            ...(finding.endLine !== undefined ? { endLine: finding.endLine } : {}),
            title: finding.title,
            body: finding.body,
            ...(finding.suggestion !== undefined ? { suggestion: finding.suggestion } : {}),
            ...(finding.githubCommentId !== undefined ? { githubCommentId: finding.githubCommentId } : {}),
          },
          ...(job.instruction ? { instruction: job.instruction } : {}),
          requestedBy: job.requestedBy,
        },
        { github, bucket, ...(generate ? { generate } : {}) },
      );
    } catch (error) {
      return fail(describeError(error));
    }

    if (outcome.status === "rejected") {
      const githubCommentId = await explain(github, repo, job, finding, `⚠️ ${outcome.message}`);
      await ctx.runMutation(internal.autofix.complete, {
        jobId,
        status: "rejected",
        rejection: outcome.rejection,
        path: outcome.path,
        headSha,
        ...(githubCommentId !== undefined ? { githubCommentId } : {}),
      });
      return { status: "rejected", rejection: outcome.rejection };
    }

    await ctx.runMutation(internal.autofix.complete, {
      jobId,
      status: "completed",
      mode: outcome.mode,
      path: outcome.path,
      headSha,
      r2PatchKey: outcome.r2PatchKey,
      linesChanged: outcome.linesChanged,
      ...(outcome.branch !== undefined ? { branch: outcome.branch } : {}),
      ...(outcome.commitSha !== undefined ? { commitSha: outcome.commitSha } : {}),
      ...(outcome.githubCommentId !== undefined ? { githubCommentId: outcome.githubCommentId } : {}),
    });
    await react(github, repo, job, "rocket");
    return {
      status: "completed",
      mode: outcome.mode,
      r2PatchKey: outcome.r2PatchKey,
      ...(outcome.branch !== undefined ? { branch: outcome.branch } : {}),
      ...(outcome.commitSha !== undefined ? { commitSha: outcome.commitSha } : {}),
      ...(outcome.githubCommentId !== undefined ? { githubCommentId: outcome.githubCommentId } : {}),
    };
  },
});

/** Autofix jobs of a review (newest first). */
export const listByReview = query({
  shard: { org: fromAuth("org") },
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) =>
    ctx.db
      .query("autofixJobs")
      .withIndex("by_review", (q) => q.eq("reviewId", reviewId))
      .collect()
      .sort((a, b) => b.createdAt - a.createdAt),
});

/** Autofix jobs of a pull request (newest first). */
export const listByPullRequest = query({
  shard: { org: fromAuth("org") },
  args: { repoId: v.id("repositories"), prNumber: v.number() },
  handler: (ctx, { repoId, prNumber }) =>
    ctx.db
      .query("autofixJobs")
      .withIndex("by_repo_pr", (q) => q.eq("repoId", repoId).eq("prNumber", prNumber))
      .collect()
      .sort((a, b) => b.createdAt - a.createdAt),
});
