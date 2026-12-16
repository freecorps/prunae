/**
 * Durable staged review workflow (Epic 4, #16).
 *
 * ```text
 * preparing  prepare: PR metadata + unified diff → R2 (r2DiffKey) → filter → chunk → Context Packs (bounded)
 *            → part inputs, PR map, security digest → R2; reviewParts rows; check run `in_progress`
 * reviewing  Promise.all([part 0..N-1, system_pass (N ≥ 2), security_pass (N ≥ 2)])   ≤ 70% of the budget
 *            each part: Turn 1 → (lookups → Turn 2) → else exactly one degraded call; drafts + metrics persisted
 *            finalizeReviewing: file counts, diagnostics (stage_left_out), full trace → R2 (r2TraceKey)
 * ── seam ──  `afterReviewing`: self-critique, grouping, verdict and publishing land here (#17)
 * ```
 *
 * The handler only sequences steps; every effect is a step. Action steps never retry (`retry` unset), so a part is
 * never re-run from scratch: its own runner already degrades once on failure.
 */
import { v } from "@freecorps/ember-server";
import { WorkflowManager, type WorkflowStep } from "@freecorps/ember-workflows";
import {
  chunkDiffFiles,
  diffFilePath,
  filterDiffFiles,
  parseUnifiedDiff,
  renderReviewPart,
  type ReviewPart,
} from "@freecorps/prunae-core";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { components, internalAction, type ActionCtx } from "./_generated/server";
import { estimateCallCost, resolveApiKey } from "./llm";
import { buildContextPack, renderContextPack, type ContextPackDiagnostics } from "../src/context/contextPack.ts";
import { SnapshotCache, type SnapshotSource } from "../src/context/snapshotCache.ts";
import { getGitHubAppAuth } from "../src/github/auth.ts";
import { createInstallationClient } from "../src/github/client.ts";
import { streamLlm } from "../src/llm/client.ts";
import { LlmError } from "../src/llm/errors.ts";
import type { LlmEndpointConfig } from "../src/llm/presets.ts";
import { BudgetTracker, planReviewBudget, resolveBudgetSettings, type ReviewBudgetPlan } from "../src/review/budget.ts";
import { executeLookups } from "../src/review/lookups.ts";
import { buildPrMap, buildSecurityDigest } from "../src/review/prompts.ts";
import {
  runReviewPart,
  runSidePass,
  type CompleteFn,
  type PartOutcome,
  type SidePassKind,
  type SidePassOutcome,
} from "../src/review/runner.ts";
import { getReviewRuntime, ReviewSetupError, type ReviewGitHub } from "../src/review/runtime.ts";
import {
  diffKey,
  getJson,
  orgKeyOfShard,
  partInputKey,
  partTraceKey,
  passInputKey,
  passTraceKey,
  prepareTraceKey,
  putJson,
  redactText,
  traceKey,
  type ReviewDiagnostics,
  type StageLeftOut,
} from "../src/review/trace.ts";
import type { DraftFinding, PullRequestFacts } from "../src/review/types.ts";

export const workflow = new WorkflowManager(components.workflows);

const GLOBAL_SHARD = "global:main";
/** The R2 bucket type, named through `putJson` so codegen does not need the Workers types. */
type Bucket = Parameters<typeof putJson>[0];
const SIDE_PASSES: readonly SidePassKind[] = ["system_pass", "security_pass"];

// ---------------------------------------------------------------------------------------------------------------
// Step payloads (journaled: keep them small)
// ---------------------------------------------------------------------------------------------------------------

const vPlan = v.object({
  startedAt: v.number(),
  timeBudgetMs: v.number(),
  partsDeadlineAt: v.number(),
  critiqueDeadlineAt: v.number(),
  hardDeadlineAt: v.number(),
  degradedCallMs: v.number(),
  hedgeAfterMs: v.number(),
  contextPackMs: v.number(),
  minThinkingMs: v.number(),
});

const vSidePassKind = v.union(v.literal("system_pass"), v.literal("security_pass"));

export type PrepareResult =
  | {
      kind: "ready";
      plan: ReviewBudgetPlan;
      parts: { partIndex: number; files: number }[];
      sidePasses: SidePassKind[];
    }
  | { kind: "empty"; filesChanged: number; filesExcluded: number }
  | { kind: "failed"; code: string; error: string }
  | { kind: "canceled" };

export interface PartStepSummary {
  partIndex: number;
  status: PartOutcome["status"];
  path: PartOutcome["path"];
  hedged: boolean;
  degraded: boolean;
  lookupCalls: number;
  findingsDrafted: number;
  durationMs: number;
  fallbackReason?: string;
  error?: string;
}

export interface SidePassStepSummary {
  kind: SidePassKind;
  status: SidePassOutcome["status"];
  reason?: string;
  hedged: boolean;
  findingsDrafted: number;
}

/** What the reviewing stage hands to the #17 seam. */
export interface ReviewingResult {
  totalParts: number;
  failedParts: number;
  degradedParts: number;
  hedgedParts: number;
  lookupCalls: number;
  filesReviewed: number;
  filesSkipped: number;
  findingsDrafted: number;
  stageLeftOut: StageLeftOut[];
  r2TraceKey: string;
}

/** What `prepare` archives for the later steps (`traces/<org>/<reviewId>/prepare.json`). */
interface PrepareRecord {
  version: 1;
  reviewId: string;
  org: string;
  pr: PullRequestFacts;
  r2DiffKey: string;
  diffSource: "pull_request" | "compare";
  /** Files kept for review (every finding must anchor to one of these). */
  reviewedPaths: string[];
  excluded: { path: string; reason: string; detail?: string }[];
  parts: { partIndex: number; files: string[]; estimatedTokens: number; context: ContextPackSummary }[];
  plan: ReviewBudgetPlan;
  sidePasses: SidePassKind[];
  checkRun: { id?: number; error?: string };
  warnings: string[];
}

interface ContextPackSummary {
  ok: boolean;
  tokens: number;
  timedOut: boolean;
  error?: string;
  diagnostics?: ContextPackDiagnostics;
}

interface PartInputRecord {
  partIndex: number;
  totalParts: number;
  files: string[];
  diff: string;
  context: string;
}

// ---------------------------------------------------------------------------------------------------------------
// Environment helpers
// ---------------------------------------------------------------------------------------------------------------

type PipelineContext = NonNullable<Awaited<ReturnType<typeof loadContext>>>;

function loadContext(ctx: ActionCtx, reviewId: Id<"reviews">, partIndex?: number) {
  return ctx.runQuery(internal.reviews.pipelineContext, { reviewId, ...(partIndex !== undefined ? { partIndex } : {}) });
}

function nowFn(): () => number {
  return getReviewRuntime().now ?? Date.now;
}

function bucketOf(ctx: ActionCtx): Bucket {
  const bucket = ctx.env.EMBER_FILES as Bucket | undefined;
  if (!bucket || typeof bucket.put !== "function") {
    throw new ReviewSetupError("no_r2_bucket", "the EMBER_FILES R2 bucket is not bound");
  }
  return bucket;
}

function describe(error: unknown): string {
  return redactText(error instanceof Error ? `${error.name === "Error" ? "" : `${error.name}: `}${error.message}` : String(error));
}

async function installationIdOf(ctx: ActionCtx, fullName: string): Promise<number | null> {
  try {
    const route = await ctx.onShard(GLOBAL_SHARD).runQuery(internal.installations.resolveRepoRoute, { fullName });
    return route?.githubInstallationId ?? null;
  } catch {
    return null;
  }
}

/** The repository's GitHub adapter: the runtime override, else the App installation client. */
async function githubFor(ctx: ActionCtx, repo: Doc<"repositories">): Promise<ReviewGitHub> {
  const runtime = getReviewRuntime();
  const installationId = await installationIdOf(ctx, repo.fullName);
  if (runtime.github) {
    return runtime.github({ owner: repo.owner, repo: repo.name, installationId, env: ctx.env });
  }
  const appId = typeof ctx.env.GITHUB_APP_ID === "string" ? ctx.env.GITHUB_APP_ID : undefined;
  const privateKey = typeof ctx.env.GITHUB_APP_PRIVATE_KEY === "string" ? ctx.env.GITHUB_APP_PRIVATE_KEY : undefined;
  if (!appId || !privateKey) {
    throw new ReviewSetupError("github_not_configured", "GitHub App credentials (GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY) are not configured");
  }
  if (installationId === null) {
    throw new ReviewSetupError("github_not_installed", `no GitHub App installation is routed for ${repo.fullName}`);
  }
  const auth = getGitHubAppAuth({ GITHUB_APP_ID: appId, GITHUB_APP_PRIVATE_KEY: privateKey });
  return createInstallationClient(auth, installationId);
}

function endpointConfig(endpoint: Doc<"llmEndpoints">, apiKey: string | undefined): LlmEndpointConfig {
  return {
    provider: endpoint.provider,
    baseUrl: endpoint.baseUrl,
    concurrency: endpoint.maxConcurrency,
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(endpoint.planId !== undefined ? { plan: endpoint.planId } : {}),
  };
}

function requireModels(context: PipelineContext): { endpoint: Doc<"llmEndpoints">; review: string; degraded: string } {
  if (!context.endpoint) throw new ReviewSetupError("no_llm_endpoint", "no enabled LLM endpoint is configured for this repository");
  const review = context.repo.reviewModel?.trim();
  if (!review) throw new ReviewSetupError("no_review_model", "the repository has no review model configured");
  // The degraded call is the same judgement model with thinking switched off: cheaper and faster, not dumber.
  return { endpoint: context.endpoint, review, degraded: review };
}

/**
 * `CompleteFn` over the streaming client: one call, then a usage-ledger row rolled up onto the review. A ledger
 * failure never fails the call.
 */
function completer(ctx: ActionCtx, endpoint: Doc<"llmEndpoints">, reviewId: Id<"reviews">): CompleteFn {
  const runtime = getReviewRuntime();
  const apiKey = resolveApiKey(ctx.env, endpoint.secretRef);
  const options = {
    endpoint: endpointConfig(endpoint, apiKey),
    ...(runtime.llmFetch ? { fetch: runtime.llmFetch } : {}),
    ...(runtime.now ? { now: runtime.now } : {}),
  };
  return async (request, meta) => {
    const result = await streamLlm(options, request);
    const model = result.model ?? request.model;
    const cost = estimateCallCost(endpoint, model, result.usage);
    try {
      await ctx.runMutation(internal.usage.record, {
        endpointId: endpoint._id,
        reviewId,
        stage: meta.stage,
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
      console.error(`prunae: usage record for ${meta.label} failed: ${describe(error)}`);
    }
    return result;
  };
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<{ ok: true; value: T } | { ok: false; timedOut: boolean; error: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), Math.max(0, ms));
  });
  try {
    const winner = await Promise.race([work.then((value) => ({ value })), timeout]);
    if (winner === "timeout") return { ok: false, timedOut: true, error: `timed out after ${ms} ms` };
    return { ok: true, value: winner.value };
  } catch (error) {
    return { ok: false, timedOut: false, error: describe(error) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function toSnapshotSource(github: ReviewGitHub): SnapshotSource {
  return {
    getFileContent: (owner, repo, path, ref) => github.getFileContent(owner, repo, path, ref),
    getRepoTree: (owner, repo, sha, recursive) => github.getRepoTree(owner, repo, sha, recursive),
  };
}

/** A snapshot source for lookups when GitHub cannot be reached: R2 hits still work, misses report the error. */
function unavailableSource(reason: string): SnapshotSource {
  const fail = () => Promise.reject(new Error(`GitHub unavailable: ${reason}`));
  return { getFileContent: fail, getRepoTree: fail };
}

// ---------------------------------------------------------------------------------------------------------------
// Stage 1: prepare
// ---------------------------------------------------------------------------------------------------------------

async function prepareReview(ctx: ActionCtx, reviewId: Id<"reviews">): Promise<PrepareResult> {
  const runtime = getReviewRuntime();
  const now = nowFn();
  const context = await loadContext(ctx, reviewId);
  if (!context) return { kind: "failed", code: "not_found", error: "review or repository not found" };
  if (context.review.status === "canceled") return { kind: "canceled" };
  const { review, repo } = context;
  const bucket = bucketOf(ctx);
  // Fail before any GitHub or LLM traffic when the endpoint cannot be called at all.
  const { endpoint } = requireModels(context);
  resolveApiKey(ctx.env, endpoint.secretRef);
  const github = await githubFor(ctx, repo);
  const warnings: string[] = [];

  // PR metadata + diff at exactly the reviewed head.
  const pull = await github.getPullRequest(repo.owner, repo.name, review.prNumber);
  let diff: string;
  let diffSource: PrepareRecord["diffSource"] = "pull_request";
  if (pull.head.sha !== review.headSha && github.compareCommitsDiff) {
    diff = await github.compareCommitsDiff(repo.owner, repo.name, review.baseSha, review.headSha);
    diffSource = "compare";
  } else {
    if (pull.head.sha !== review.headSha) warnings.push(`PR head moved to ${pull.head.sha}; reviewing the current PR diff`);
    diff = await github.getPullRequestDiff(repo.owner, repo.name, review.prNumber);
  }
  const org = orgKeyOfShard(ctx.shard);
  const r2DiffKey = diffKey(org, repo.name, review.prNumber, review.headSha);
  await bucket.put(r2DiffKey, diff, {
    httpMetadata: { contentType: "text/x-diff; charset=utf-8" },
    customMetadata: { reviewId, headSha: review.headSha, baseSha: review.baseSha },
  });

  const files = parseUnifiedDiff(diff);
  const { kept, skipped } = filterDiffFiles(files, runtime.filter ?? {});
  const parts: ReviewPart[] = kept.length > 0 ? chunkDiffFiles(kept, runtime.chunk ?? {}) : [];
  const reviewedPaths = [...new Set(kept.map(diffFilePath))];
  const excluded = skipped.map((s) => ({ path: diffFilePath(s.file), reason: s.reason, ...(s.detail ? { detail: s.detail } : {}) }));
  const plan = planReviewBudget(review.startedAt, resolveBudgetSettings({ timeBudgetSeconds: repo.timeBudgetSeconds }, runtime.budget));
  const pr: PullRequestFacts = {
    owner: repo.owner,
    repo: repo.name,
    number: review.prNumber,
    title: pull.title || review.prTitle,
    author: pull.author?.login ?? review.prAuthor,
    description: pull.body ?? "",
    baseSha: review.baseSha,
    headSha: review.headSha,
  };

  // Context Packs, all parts concurrently, each bounded by `contextPackSeconds`. A pack that fails or times out
  // leaves its part with the diff alone (recorded in the trace) — it never blocks the review.
  const cache = new SnapshotCache({ bucket, github: toSnapshotSource(github), owner: repo.owner, repo: repo.name });
  const learnedRules = context.learnedRules.map((r) => ({
    id: r._id,
    ...(r.repoId !== undefined ? { repoId: r.repoId } : {}),
    ...(r.pathGlob !== undefined ? { pathGlob: r.pathGlob } : {}),
    rule: r.rule,
    ...(r.rationale !== undefined ? { rationale: r.rationale } : {}),
    source: r.source,
    active: r.active,
    hitCount: r.hitCount,
  }));
  const packs = await Promise.all(
    parts.map(async (part) => {
      const built = await withTimeout(
        buildContextPack({
          cache,
          headSha: review.headSha,
          baseSha: review.baseSha,
          part,
          touchedPaths: reviewedPaths,
          learnedRules,
          repoId: repo._id,
          ...(runtime.contextPackTokens !== undefined ? { maxTokens: runtime.contextPackTokens } : {}),
        }),
        plan.contextPackMs,
      );
      if (built.ok) {
        const text = renderContextPack(built.value);
        const summary: ContextPackSummary = { ok: true, tokens: built.value.diagnostics.budgetUsed, timedOut: false, diagnostics: built.value.diagnostics };
        return { text, summary };
      }
      return { text: "", summary: { ok: false, tokens: 0, timedOut: built.timedOut, error: built.error } satisfies ContextPackSummary };
    }),
  );

  await Promise.all(
    parts.map((part, i) =>
      putJson(bucket, partInputKey(org, reviewId, part.index), {
        partIndex: part.index,
        totalParts: parts.length,
        files: [...new Set(part.files.map((f) => f.path))],
        diff: renderReviewPart(part),
        context: packs[i]?.text ?? "",
      } satisfies PartInputRecord),
    ),
  );

  const sidePasses: SidePassKind[] = parts.length >= 2 ? [...SIDE_PASSES] : [];
  if (sidePasses.includes("system_pass")) {
    await putJson(bucket, passInputKey(org, reviewId, "system_pass"), { material: buildPrMap(kept, skipped) });
  }
  if (sidePasses.includes("security_pass")) {
    await putJson(bucket, passInputKey(org, reviewId, "security_pass"), { material: buildSecurityDigest(kept) });
  }

  // Check run: best effort, only with an adapter that can create one.
  const checkRun: PrepareRecord["checkRun"] = {};
  if (github.createCheckRun && parts.length > 0) {
    try {
      const run = await github.createCheckRun(repo.owner, repo.name, {
        headSha: review.headSha,
        status: "in_progress",
        externalId: reviewId,
        startedAt: new Date(now()).toISOString(),
        output: {
          title: "Prunae is reviewing",
          summary: `Reviewing ${reviewedPaths.length} file(s) in ${parts.length} part(s).`,
        },
      });
      checkRun.id = run.id;
    } catch (error) {
      checkRun.error = describe(error);
      warnings.push(`check run not created: ${checkRun.error}`);
    }
  }

  const record: PrepareRecord = {
    version: 1,
    reviewId,
    org,
    pr,
    r2DiffKey,
    diffSource,
    reviewedPaths,
    excluded,
    parts: parts.map((part, i) => ({
      partIndex: part.index,
      files: [...new Set(part.files.map((f) => f.path))],
      estimatedTokens: part.estimatedTokens,
      context: packs[i]?.summary ?? { ok: false, tokens: 0, timedOut: false },
    })),
    plan,
    sidePasses,
    checkRun,
    warnings,
  };
  await putJson(bucket, prepareTraceKey(org, reviewId), record);

  await ctx.runMutation(internal.reviews.recordPrepared, {
    reviewId,
    r2DiffKey,
    filesChanged: files.length,
    parts: record.parts.map((p) => ({ partIndex: p.partIndex, files: p.files })),
    ...(checkRun.id !== undefined ? { githubCheckRunId: checkRun.id } : {}),
    ...(pr.title !== review.prTitle ? { prTitle: pr.title } : {}),
  });

  if (parts.length === 0) return { kind: "empty", filesChanged: files.length, filesExcluded: skipped.length };
  return {
    kind: "ready",
    plan,
    parts: record.parts.map((p) => ({ partIndex: p.partIndex, files: p.files.length })),
    sidePasses,
  };
}

export const prepare = internalAction({
  args: { reviewId: v.id("reviews") },
  handler: async (ctx, { reviewId }): Promise<PrepareResult> => {
    try {
      return await prepareReview(ctx, reviewId);
    } catch (error) {
      const code =
        error instanceof ReviewSetupError ? error.code : error instanceof LlmError ? `llm_${error.category}` : "prepare_failed";
      return { kind: "failed", code, error: describe(error) };
    }
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Stage 2: reviewing
// ---------------------------------------------------------------------------------------------------------------

async function loadPrepareRecord(ctx: ActionCtx, bucket: Bucket, reviewId: Id<"reviews">): Promise<PrepareRecord> {
  const record = await getJson<PrepareRecord>(bucket, prepareTraceKey(orgKeyOfShard(ctx.shard), reviewId));
  if (!record) throw new Error("prepare record missing from R2");
  return record;
}

function failedOutcome(partIndex: number, error: string, durationMs: number): PartOutcome {
  return {
    partIndex,
    status: "failed",
    path: "failed",
    hedged: false,
    degraded: false,
    lookupCalls: 0,
    findings: [],
    durationMs,
    error,
    warnings: [],
    calls: [],
    lookups: [],
  };
}

function findingArgs(findings: readonly DraftFinding[]) {
  return findings.map((f) => ({
    path: f.path,
    line: f.line,
    ...(f.endLine !== undefined ? { endLine: f.endLine } : {}),
    severity: f.severity,
    category: f.category,
    confidence: f.confidence,
    title: f.title,
    body: f.body,
    ...(f.suggestion !== undefined ? { suggestion: f.suggestion } : {}),
    ...(f.evidence !== undefined ? { evidence: f.evidence } : {}),
    source: f.source,
    ...(f.partIndex !== undefined ? { partIndex: f.partIndex } : {}),
  }));
}

export const reviewPart = internalAction({
  args: { reviewId: v.id("reviews"), partIndex: v.number(), plan: vPlan },
  handler: async (ctx, { reviewId, partIndex, plan }): Promise<PartStepSummary> => {
    const now = nowFn();
    const started = now();
    const runtime = getReviewRuntime();
    const org = orgKeyOfShard(ctx.shard);
    let outcome: PartOutcome;
    let files: string[] = [];
    try {
      const context = await loadContext(ctx, reviewId, partIndex);
      if (!context) throw new Error("review not found");
      files = context.part?.files ?? [];
      if (context.review.status === "canceled") {
        outcome = failedOutcome(partIndex, "review canceled", now() - started);
      } else {
        const bucket = bucketOf(ctx);
        const models = requireModels(context);
        const record = await loadPrepareRecord(ctx, bucket, reviewId);
        const input = await getJson<PartInputRecord>(bucket, partInputKey(org, reviewId, partIndex));
        if (!input) throw new Error(`part ${partIndex} input missing from R2`);
        files = input.files;
        await ctx.runMutation(internal.reviews.markPartRunning, { reviewId, partIndex });

        let source: SnapshotSource;
        try {
          source = toSnapshotSource(await githubFor(ctx, context.repo));
        } catch (error) {
          source = unavailableSource(describe(error));
        }
        const cache = new SnapshotCache({ bucket, github: source, owner: context.repo.owner, repo: context.repo.name });
        outcome = await runReviewPart(
          { ...input, pr: record.pr, allowedPaths: new Set(record.reviewedPaths) },
          {
            complete: completer(ctx, models.endpoint, reviewId),
            budget: new BudgetTracker(plan, now),
            models: { review: models.review, degraded: models.degraded },
            lookups: (calls) =>
              executeLookups(
                calls,
                {
                  source: cache,
                  headSha: record.pr.headSha,
                  baseSha: record.pr.baseSha,
                  priorityPaths: record.reviewedPaths,
                  ...(runtime.lookupLimits ? { limits: runtime.lookupLimits } : {}),
                },
                now,
              ),
            ...(runtime.maxOutputTokens !== undefined ? { maxOutputTokens: runtime.maxOutputTokens } : {}),
            ...(runtime.sleep ? { sleep: runtime.sleep } : {}),
          },
        );
      }
    } catch (error) {
      outcome = failedOutcome(partIndex, describe(error), now() - started);
    }

    const evidenceKey = partTraceKey(org, reviewId, partIndex);
    try {
      await putJson(bucketOf(ctx), evidenceKey, { files, outcome });
    } catch (error) {
      outcome.warnings.push(`part trace not archived: ${describe(error)}`);
    }
    const error =
      outcome.status === "failed"
        ? (outcome.error ?? "part failed")
        : outcome.fallbackReason !== undefined
          ? `degraded after ${outcome.fallbackReason}`
          : undefined;
    await ctx.runMutation(internal.reviews.recordPartOutcome, {
      reviewId,
      partIndex,
      status: outcome.status,
      hedged: outcome.hedged,
      degraded: outcome.degraded,
      lookupCalls: outcome.lookupCalls,
      durationMs: outcome.durationMs,
      ...(error !== undefined ? { error: error.slice(0, 1_000) } : {}),
      findings: findingArgs(outcome.findings),
      r2EvidenceKey: evidenceKey,
    });

    const summary: PartStepSummary = {
      partIndex,
      status: outcome.status,
      path: outcome.path,
      hedged: outcome.hedged,
      degraded: outcome.degraded,
      lookupCalls: outcome.lookupCalls,
      findingsDrafted: outcome.status === "failed" ? 0 : outcome.findings.length,
      durationMs: outcome.durationMs,
    };
    if (outcome.fallbackReason !== undefined) summary.fallbackReason = outcome.fallbackReason;
    if (outcome.error !== undefined) summary.error = outcome.error.slice(0, 500);
    return summary;
  },
});

export const sidePass = internalAction({
  args: { reviewId: v.id("reviews"), kind: vSidePassKind, plan: vPlan },
  handler: async (ctx, { reviewId, kind, plan }): Promise<SidePassStepSummary> => {
    const now = nowFn();
    const started = now();
    const runtime = getReviewRuntime();
    const org = orgKeyOfShard(ctx.shard);
    let outcome: SidePassOutcome;
    try {
      const context = await loadContext(ctx, reviewId);
      if (!context) throw new Error("review not found");
      if (context.review.status === "canceled") throw new Error("review canceled");
      const bucket = bucketOf(ctx);
      const models = requireModels(context);
      const record = await loadPrepareRecord(ctx, bucket, reviewId);
      const input = await getJson<{ material: string }>(bucket, passInputKey(org, reviewId, kind));
      if (!input) throw new Error(`${kind} input missing from R2`);
      outcome = await runSidePass(
        { kind, pr: record.pr, material: input.material, allowedPaths: new Set(record.reviewedPaths) },
        {
          complete: completer(ctx, models.endpoint, reviewId),
          budget: new BudgetTracker(plan, now),
          models: { review: models.review, degraded: models.degraded },
          ...(runtime.maxOutputTokens !== undefined ? { maxOutputTokens: runtime.maxOutputTokens } : {}),
          ...(runtime.sleep ? { sleep: runtime.sleep } : {}),
        },
      );
    } catch (error) {
      outcome = { kind, status: "left_out", reason: describe(error), hedged: false, findings: [], durationMs: now() - started, warnings: [], calls: [] };
    }

    const evidenceKey = passTraceKey(org, reviewId, kind);
    try {
      await putJson(bucketOf(ctx), evidenceKey, { outcome });
    } catch (error) {
      outcome.warnings.push(`pass trace not archived: ${describe(error)}`);
    }
    let drafted = 0;
    if (outcome.status === "completed" && outcome.findings.length > 0) {
      drafted = await ctx.runMutation(internal.reviews.recordDraftFindings, {
        reviewId,
        findings: findingArgs(outcome.findings),
        r2EvidenceKey: evidenceKey,
      });
    }
    const summary: SidePassStepSummary = { kind, status: outcome.status, hedged: outcome.hedged, findingsDrafted: drafted };
    if (outcome.reason !== undefined) summary.reason = outcome.reason.slice(0, 500);
    return summary;
  },
});

/**
 * Closes the reviewing stage: file counts from the part rows, diagnostics, and the whole redacted stage trace
 * (prepare record + every part and side-pass trace) archived to R2 as `r2TraceKey`.
 */
export const finalizeReviewing = internalAction({
  args: {
    reviewId: v.id("reviews"),
    sidePasses: v.array(
      v.object({ kind: vSidePassKind, status: v.union(v.literal("completed"), v.literal("left_out")), reason: v.optional(v.string()) }),
    ),
  },
  handler: async (ctx, { reviewId, sidePasses }): Promise<ReviewingResult> => {
    const org = orgKeyOfShard(ctx.shard);
    const bucket = bucketOf(ctx);
    const counts = await ctx.runMutation(internal.reviews.recordReviewingDone, { reviewId });
    const record = await getJson<PrepareRecord>(bucket, prepareTraceKey(org, reviewId));
    const parts = await Promise.all(
      (record?.parts ?? []).map((p) => getJson<{ files: string[]; outcome: PartOutcome }>(bucket, partTraceKey(org, reviewId, p.partIndex))),
    );
    const passes = await Promise.all(
      sidePasses.map((p) => getJson<{ outcome: SidePassOutcome }>(bucket, passTraceKey(org, reviewId, p.kind))),
    );

    const stageLeftOut: StageLeftOut[] = sidePasses
      .filter((p) => p.status === "left_out")
      .map((p) => ({ code: "stage_left_out", stage: p.kind, reason: p.reason ?? "unknown" }));
    const lookupTokens = parts.reduce(
      (n, p) => n + (p?.outcome.lookups ?? []).reduce((m, l) => m + (l.ok ? l.tokens : 0), 0),
      0,
    );
    const diagnostics: ReviewDiagnostics = {
      parts: {
        total: counts.totalParts,
        completed: counts.totalParts - counts.failedParts - counts.degradedParts,
        degraded: counts.degradedParts,
        failed: counts.failedParts,
        hedged: counts.hedgedParts,
      },
      lookups: { calls: counts.lookupCalls, tokens: lookupTokens },
      findingsDrafted: counts.findingsDrafted,
      filesChanged: (record?.reviewedPaths.length ?? 0) + (record?.excluded.length ?? 0),
      filesReviewed: counts.filesReviewed,
      filesSkipped: counts.filesSkipped,
      filesExcluded: (record?.excluded ?? []).map((e) => ({ path: e.path, reason: e.reason })),
      stageLeftOut,
      sidePasses: SIDE_PASSES.map((stage) => {
        const ran = sidePasses.find((p) => p.kind === stage);
        if (!ran) return { stage, status: "not_run" as const, reason: "fewer than 2 parts" };
        return { stage, status: ran.status, ...(ran.reason !== undefined ? { reason: ran.reason } : {}) };
      }),
      warnings: [...(record?.warnings ?? []), ...parts.flatMap((p) => p?.outcome.warnings ?? [])],
    };

    const key = traceKey(org, reviewId);
    await putJson(bucket, key, {
      version: 1,
      reviewId,
      org,
      archivedAt: new Date(nowFn()()).toISOString(),
      prepare: record,
      parts: parts.map((p, i) => p ?? { missing: true, partIndex: record?.parts[i]?.partIndex ?? i }),
      sidePasses: passes.map((p, i) => p?.outcome ?? { kind: sidePasses[i]?.kind, missing: true }),
      diagnostics,
    });
    await ctx.runMutation(internal.reviews.recordTraceKey, { reviewId, r2TraceKey: key });

    return {
      totalParts: counts.totalParts,
      failedParts: counts.failedParts,
      degradedParts: counts.degradedParts,
      hedgedParts: counts.hedgedParts,
      lookupCalls: counts.lookupCalls,
      filesReviewed: counts.filesReviewed,
      filesSkipped: counts.filesSkipped,
      findingsDrafted: counts.findingsDrafted,
      stageLeftOut,
      r2TraceKey: key,
    };
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Seam for Epic 4 / #17 (self-critique → grouping → verdict → publish)
// ---------------------------------------------------------------------------------------------------------------

/**
 * Interim conclusion until publishing lands: closes the `in_progress` check run as `neutral` so it never dangles.
 * #17 replaces this with the real verdict, summary and annotations.
 */
export const concludeInterim = internalAction({
  args: { reviewId: v.id("reviews"), partial: v.boolean(), findingsDrafted: v.number(), filesSkipped: v.number() },
  handler: async (ctx, { reviewId, partial, findingsDrafted, filesSkipped }) => {
    try {
      const context = await loadContext(ctx, reviewId);
      const checkRunId = context?.review.githubCheckRunId;
      if (!context || checkRunId === undefined) return { checkRun: "none" as const };
      const github = await githubFor(ctx, context.repo);
      if (!github.updateCheckRun) return { checkRun: "none" as const };
      await github.updateCheckRun(context.repo.owner, context.repo.name, checkRunId, {
        status: "completed",
        conclusion: "neutral",
        completedAt: new Date(nowFn()()).toISOString(),
        output: {
          title: partial ? "Prunae review drafted (partial)" : "Prunae review drafted",
          summary:
            `${findingsDrafted} draft finding(s) await verification.` +
            (filesSkipped > 0 ? ` ${filesSkipped} file(s) could not be reviewed in time.` : ""),
        },
      });
      return { checkRun: "updated" as const };
    } catch (error) {
      return { checkRun: "error" as const, error: describe(error) };
    }
  },
});

/**
 * Everything after the reviewing stage. Today: conclude, `completed` with verdict `partial` when a part failed.
 * #17 inserts `critiquing` (parallel self-critique batches until 90% of the budget) and `publishing` (dedupe, group,
 * verdict, GitHub review + check run) here, reading the `draft` findings and `reviewed.r2TraceKey`.
 */
async function afterReviewing(step: WorkflowStep, reviewId: Id<"reviews">, reviewed: ReviewingResult) {
  const partial = reviewed.failedParts > 0;
  await step.runAction(
    internal.reviewPipeline.concludeInterim,
    { reviewId, partial, findingsDrafted: reviewed.findingsDrafted, filesSkipped: reviewed.filesSkipped },
    { name: "conclude" },
  );
  await step.runMutation(internal.reviews.markStatus, {
    reviewId,
    status: "completed",
    verdict: partial ? "partial" : "comment",
  });
  return { status: "completed" as const, partial, reviewed };
}

// ---------------------------------------------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------------------------------------------

export type ReviewWorkflowResult =
  | { status: "completed"; partial: boolean; reviewed: ReviewingResult | null }
  | { status: "failed"; code: string; error: string }
  | { status: "canceled" };

export const runReview = workflow.define({
  args: { reviewId: v.id("reviews") },
  handler: async (step, { reviewId }): Promise<ReviewWorkflowResult> => {
    await step.runMutation(internal.reviews.markStatus, { reviewId, status: "preparing" });
    const prepared = await step.runAction(internal.reviewPipeline.prepare, { reviewId }, { name: "prepare" });

    if (prepared.kind === "canceled") return { status: "canceled" };
    if (prepared.kind === "failed") {
      await step.runMutation(internal.reviews.markStatus, { reviewId, status: "failed", error: `${prepared.code}: ${prepared.error}` });
      return { status: "failed", code: prepared.code, error: prepared.error };
    }
    if (prepared.kind === "empty") {
      await step.runMutation(internal.reviews.markStatus, { reviewId, status: "completed", verdict: "comment" });
      return { status: "completed", partial: false, reviewed: null };
    }

    // Stage 2: every part and side pass in one parallel batch.
    const { plan } = prepared;
    const partSteps = prepared.parts.map((part) =>
      step.runAction(internal.reviewPipeline.reviewPart, { reviewId, partIndex: part.partIndex, plan }, { name: `part-${part.partIndex}` }),
    );
    const passSteps = prepared.sidePasses.map((kind) =>
      step
        .runAction(internal.reviewPipeline.sidePass, { reviewId, kind, plan }, { name: kind })
        .catch((error: unknown) => ({
          kind,
          status: "left_out" as const,
          reason: error instanceof Error ? error.message : String(error),
          hedged: false,
          findingsDrafted: 0,
        })),
    );
    // A crashed part step is settled as failed by `finalizeReviewing` (its row never left `running`).
    await Promise.all(partSteps.map((p) => p.catch(() => null)));
    const passes = await Promise.all(passSteps);

    let reviewed: ReviewingResult;
    try {
      reviewed = await step.runAction(
        internal.reviewPipeline.finalizeReviewing,
        {
          reviewId,
          sidePasses: passes.map((p) => ({ kind: p.kind, status: p.status, ...(p.reason !== undefined ? { reason: p.reason } : {}) })),
        },
        { name: "finalize-reviewing" },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await step.runMutation(internal.reviews.markStatus, { reviewId, status: "failed", error: `finalize_failed: ${message}` });
      return { status: "failed", code: "finalize_failed", error: message };
    }
    return afterReviewing(step, reviewId, reviewed);
  },
});

