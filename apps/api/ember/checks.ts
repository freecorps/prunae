/**
 * Pre-merge checks and the Merge Gate (Epic 8, freecorps/prunae#28), run by the review workflow during publication.
 *
 * ```text
 * checks:runPremerge ─► the PR's whole diff (R2), also on a follow-up round → dependency changes (package.json / pyproject.toml / go.mod / Cargo.toml)
 *                     → OSV querybatch + advisory details
 *                     → .prunae.yaml `checks:` that apply to the changed paths → a mechanical LLM call
 *                     → decideMergeGate(advisories, checks, review verdict) = pass | warn | block
 *                     → GitHub check run `prunae/checks` (success | neutral | failure) → checkRuns row
 *                     → `check.failed` outbound webhook when blocked; full trace → R2
 * ```
 *
 * A PR that changes no manifest in a repository without `.prunae.yaml` checks gets no `prunae/checks` run: the
 * review's own `prunae/review` check already carries its verdict.
 */
import { v } from "@freecorps/ember-server";
import { diffFilePath, extractDependencyChanges, parseUnifiedDiff } from "@freecorps/prunae-core";
import { internal } from "./_generated/api";
import { endpointModel } from "../src/llm/presets.ts";
import type { Doc, Id } from "./_generated/dataModel";
import { fromAuth, internalAction, internalMutation, query, type ActionCtx } from "./_generated/server";
import { bucketOf, describeError, githubForRepo, loadPrunaeConfig } from "./githubAccess";
import { estimateCallCost, governedStream, recordCutCall, resolveApiKey } from "./llm";
import { emitCheckFailed } from "./outboundWebhooks";
import { queryOsvAdvisories, type Advisory } from "../src/checks/osv.ts";
import {
  applicableChecks,
  CHECKS_CHECK_RUN_NAME,
  decideMergeGate,
  evaluateNaturalLanguageChecks,
  renderGateReport,
  type CheckResult,
  type CompleteFn,
} from "../src/checks/runner.ts";
import type { CheckRunAnnotation } from "../src/github/types.ts";
import { getReviewRuntime } from "../src/review/runtime.ts";
import { getJson, orgKeyOfShard, prepareTraceKey, putJson, redactText, traceBase } from "../src/review/trace.ts";
import type { PrepareRecord } from "./reviewPipeline";

const vVerdict = v.union(v.literal("approve"), v.literal("comment"), v.literal("request_changes"), v.literal("partial"));
const vSeverity = v.union(v.literal("critical"), v.literal("high"), v.literal("medium"), v.literal("low"), v.literal("info"));

export const start = internalMutation({
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }): Id<"checkRuns"> | null => {
    const review = ctx.db.get(reviewId);
    if (!review) return null;
    const existing = ctx.db
      .query("checkRuns")
      .withIndex("by_review", (q) => q.eq("reviewId", reviewId))
      .first();
    if (existing) {
      ctx.db.patch(existing._id, { status: "running" });
      return existing._id;
    }
    return ctx.db.insert("checkRuns", {
      reviewId,
      repoId: review.repoId,
      prNumber: review.prNumber,
      headSha: review.headSha,
      status: "running",
      reasons: [],
      dependencies: 0,
      advisories: [],
      checks: [],
      createdAt: ctx.now,
    });
  },
});

export const record = internalMutation({
  args: {
    checkRunId: v.id("checkRuns"),
    status: v.union(v.literal("completed"), v.literal("failed")),
    decision: v.optional(v.union(v.literal("pass"), v.literal("warn"), v.literal("block"))),
    reasons: v.array(v.string()),
    dependencies: v.number(),
    advisories: v.array(
      v.object({
        id: v.string(),
        ecosystem: v.string(),
        package: v.string(),
        version: v.string(),
        severity: v.union(v.literal("critical"), v.literal("high"), v.literal("medium"), v.literal("low"), v.literal("unknown")),
        summary: v.string(),
        fixedVersion: v.optional(v.string()),
        aliases: v.array(v.string()),
        path: v.string(),
        line: v.number(),
      }),
    ),
    checks: v.array(
      v.object({
        name: v.string(),
        severity: vSeverity,
        blocking: v.boolean(),
        outcome: v.union(v.literal("pass"), v.literal("fail"), v.literal("error"), v.literal("skipped")),
        reason: v.string(),
      }),
    ),
    githubCheckRunId: v.optional(v.number()),
    r2TraceKey: v.optional(v.string()),
    error: v.optional(v.string()),
  },
  handler: (ctx, { checkRunId, ...result }) => {
    const run = ctx.db.get(checkRunId);
    if (!run) return { webhooks: 0 };
    ctx.db.patch(checkRunId, {
      ...result,
      reasons: result.reasons.slice(0, 50).map((r) => r.slice(0, 500)),
      advisories: result.advisories.slice(0, 100),
      completedAt: ctx.now,
    });
    // `check.failed` in the same transaction as the blocked decision.
    return { webhooks: result.decision === "block" && run.decision !== "block" ? emitCheckFailed(ctx, checkRunId) : 0 };
  },
});

export interface PremergeSummary {
  status: "completed" | "failed" | "skipped" | "missing";
  reason?: string;
  decision?: "pass" | "warn" | "block";
  dependencies?: number;
  advisories?: number;
  checks?: number;
  githubCheckRunId?: number;
  webhooks?: number;
  error?: string;
}

export function completer(ctx: ActionCtx, endpoint: Doc<"llmEndpoints">, reviewId: Id<"reviews">, stage = "premerge_checks"): CompleteFn {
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
  return async (request) => {
    const started = Date.now();
    const result = await governedStream(ctx, endpoint._id, options, request).catch(async (error: unknown) => {
      await recordCutCall(ctx, endpoint, error, { stage, model: request.model, startedAt: started, reviewId });
      throw error;
    });
    const model = result.model ?? request.model;
    const cost = estimateCallCost(endpoint, model, result.usage);
    try {
      await ctx.runMutation(internal.usage.record, {
        endpointId: endpoint._id,
        reviewId,
        stage,
        model,
        inputTokens: result.usage.inputTokens,
        cachedInputTokens: result.usage.cachedInputTokens,
        outputTokens: result.usage.outputTokens,
        reasoningTokens: result.usage.reasoningTokens,
        estimatedUsd: cost.estimatedUsd,
        estimatedPlanCredits: cost.estimatedPlanCredits,
        durationMs: result.latencyMs,
      });
    } catch (error) {
      console.error(`prunae: premerge usage record failed: ${describeError(error)}`);
    }
    return result;
  };
}

/** One annotation per advisory, on the manifest line that pins the vulnerable version. */
function annotations(advisories: readonly Advisory[]): CheckRunAnnotation[] {
  return advisories.slice(0, 40).map((a) => ({
    path: a.path,
    startLine: a.line,
    endLine: a.line,
    annotationLevel: a.severity === "critical" || a.severity === "high" ? "failure" : "warning",
    title: `${a.id} (${a.severity}) in ${a.package}@${a.version}`.slice(0, 255),
    message: `${a.summary}${a.fixedVersion ? `\nFixed in ${a.fixedVersion}.` : ""}`,
  }));
}

export async function runPremergeChecks(ctx: ActionCtx, reviewId: Id<"reviews">, verdict: Doc<"reviews">["verdict"]): Promise<PremergeSummary> {
  const context = await ctx.runQuery(internal.reviews.pipelineContext, { reviewId });
  if (!context) return { status: "missing" };
  const { review, repo, endpoint } = context;
  const bucket = bucketOf(ctx);
  if (!bucket || !review.r2DiffKey) return { status: "skipped", reason: "no_diff" };
  // The gate answers for the pull request. A follow-up round's own diff holds only the last commits.
  const prepared = await getJson<PrepareRecord>(bucket, prepareTraceKey(orgKeyOfShard(ctx.shard), reviewId)).catch(() => null);
  const diffKey = review.diffMode === "incremental" ? prepared?.pullDiff?.key : review.r2DiffKey;
  const omitted = prepared?.pullDiff?.omitted ?? [];
  const diffObject = diffKey === undefined ? null : await bucket.get(diffKey);
  if (!diffObject) {
    if (review.diffMode !== "incremental") return { status: "skipped", reason: "no_diff" };
    const error = "the pull request's full diff is unavailable";
    const failedRun = await ctx.runMutation(internal.checks.start, { reviewId });
    if (failedRun) await ctx.runMutation(internal.checks.record, { checkRunId: failedRun, status: "failed", reasons: [], dependencies: 0, advisories: [], checks: [], error });
    return { status: "failed", error };
  }
  const diff = await diffObject.text();
  const files = parseUnifiedDiff(diff);
  const dependencies = extractDependencyChanges(files);
  const github = await githubForRepo(ctx, repo);
  const config = await loadPrunaeConfig(bucket, github, repo, review.baseSha);
  const applicable = applicableChecks(config.checks, [...files.map(diffFilePath), ...omitted]);
  if (!config.error && !config.warnings.length && dependencies.length === 0 && applicable.length === 0) return { status: "skipped", reason: "nothing_to_check" };

  const checkRunId = await ctx.runMutation(internal.checks.start, { reviewId });
  if (!checkRunId) return { status: "missing" };
  const runtime = getReviewRuntime();
  const now = runtime.now ?? Date.now;
  const warnings = config.warnings.map(warning => describeError(warning));

  try {
    if (config.error) throw new Error(`Unable to validate base configuration: ${config.error}`);
    let advisories: Advisory[] = [];
    let osvError: string | undefined;
    if (dependencies.length > 0) {
      try {
        advisories = await queryOsvAdvisories(dependencies, runtime.osvFetch ? { fetch: runtime.osvFetch } : {});
      } catch (error) {
        osvError = describeError(error);
      }
    }

    const skipped: CheckResult[] = config.checks
      .filter((c) => !applicable.includes(c))
      .map((c) => ({ name: c.name, severity: c.severity, blocking: c.blocking, outcome: "skipped", reason: "no changed file matches its paths" }));
    let evaluated: CheckResult[] = [];
    let prompt = "";
    if (applicable.length > 0) {
      const model = endpoint && endpointModel(endpoint.provider, repo.mechanicalModel?.trim() || repo.reviewModel?.trim() || "");
      if (!endpoint || !model) {
        evaluated = applicable.map((c) => ({ name: c.name, severity: c.severity, blocking: c.blocking, outcome: "error", reason: "no LLM endpoint or model is configured" }));
      } else {
        const outcome = await evaluateNaturalLanguageChecks({
          title: review.prTitle,
          checks: applicable,
          diff,
          omitted,
          model,
          complete: completer(ctx, endpoint, reviewId),
          deadlineMs: 120_000,
        });
        evaluated = outcome.results;
        prompt = outcome.prompt;
      }
    }
    const checks = [...evaluated, ...skipped];
    const gate = decideMergeGate({
      advisories,
      checks,
      ...(verdict !== undefined ? { verdict } : {}),
      ...(osvError !== undefined ? { osvError } : {}),
      policy: config.mergeGate,
    });
    if (warnings.length && gate.decision === "pass") {
      gate.decision = "warn";
      gate.conclusion = "neutral";
      gate.reasons.push("Some repository checks could not be validated");
    }
    const report = renderGateReport({ gate, advisories, checks, dependencies: dependencies.length, warnings });

    let githubCheckRunId: number | undefined;
    if (github?.createCheckRun) {
      try {
        const created = await github.createCheckRun(repo.owner, repo.name, {
          name: CHECKS_CHECK_RUN_NAME,
          headSha: review.headSha,
          status: "completed",
          conclusion: gate.conclusion,
          completedAt: new Date(now()).toISOString(),
          externalId: String(reviewId),
          output: { title: report.title, summary: redactText(report.summary), annotations: annotations(advisories) },
        });
        githubCheckRunId = created.id;
      } catch (error) {
        warnings.push(`check run not created: ${describeError(error)}`);
      }
    }

    const traceKey = `${traceBase(orgKeyOfShard(ctx.shard), reviewId)}/checks.json`;
    try {
      await putJson(bucket, traceKey, { version: 1, reviewId, dependencies, advisories, checks, gate, prompt, warnings, osvError });
    } catch (error) {
      warnings.push(`checks trace not archived: ${describeError(error)}`);
    }

    const { webhooks } = await ctx.runMutation(internal.checks.record, {
      checkRunId,
      status: "completed",
      decision: gate.decision,
      reasons: gate.reasons,
      dependencies: dependencies.length,
      advisories: advisories.map((a) => ({ ...a, summary: a.summary.slice(0, 300) })),
      checks,
      ...(githubCheckRunId !== undefined ? { githubCheckRunId } : {}),
      r2TraceKey: traceKey,
    });
    return {
      status: "completed",
      decision: gate.decision,
      dependencies: dependencies.length,
      advisories: advisories.length,
      checks: checks.length,
      ...(githubCheckRunId !== undefined ? { githubCheckRunId } : {}),
      webhooks,
    };
  } catch (error) {
    const message = describeError(error);
    await ctx.runMutation(internal.checks.record, { checkRunId, status: "failed", reasons: [], dependencies: dependencies.length, advisories: [], checks: [], error: message });
    return { status: "failed", error: message };
  }
}

/** Workflow step after `publish`. Never throws for a check problem (it is recorded on the `checkRuns` row). */
export const runPremerge = internalAction({
  args: { reviewId: v.id("reviews"), verdict: v.optional(vVerdict) },
  handler: (ctx, { reviewId, verdict }): Promise<PremergeSummary> => runPremergeChecks(ctx, reviewId, verdict),
});

/** Pre-merge check runs of a review (newest first). */
export const listByReview = query({
  shard: { org: fromAuth("org") },
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) =>
    ctx.db
      .query("checkRuns")
      .withIndex("by_review", (q) => q.eq("reviewId", reviewId))
      .collect()
      .sort((a, b) => b.createdAt - a.createdAt),
});
