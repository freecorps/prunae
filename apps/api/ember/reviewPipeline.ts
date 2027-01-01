/**
 * Durable staged review workflow (Epic 4, #16 + #17).
 *
 * ```text
 * preparing  prepare: PR metadata + unified diff → R2 (r2DiffKey) → secret scan (proven drafts, no LLM) → filter
 *            → chunk → Context Packs (bounded) → import map (blast radius) → part inputs, PR map, security digest → R2;
 *            reviewParts rows; check run `in_progress`
 *            follow-up round (synchronize after a completed review): `priorHeadSha...headSha` only when the last
 *            reviewed head is an ancestor of the new one and that round was complete (no degraded or failed parts,
 *            no draft left without a verifier answer, no withheld drafts), else the full PR diff (`incrementalFallback`)
 * reviewing  Promise.all([part 0..N-1, system_pass (N ≥ 2), security_pass (N ≥ 2)])   ≤ 90% of the stage budget
 *            each part: generation passes in parallel (concern checklists, intent, fix regression; each up to
 *            `generation.lookup_rounds` lookup rounds) → merged drafts; every pass failed → exactly one degraded call
 *            finalizeReviewing: file counts, diagnostics (stage_left_out), full trace → R2 (r2TraceKey)
 *            gates (ember/gates.ts, no LLM): thread sync; quote → re-anchor, unchanged code, hedging, rejected
 *            memory, refuted absence claims → dropped drafts `dismissed`, outcome per row, counts in the trace
 * critiquing critique: dedupe drafts → one verifier task per draft (fresh context: claim, numbered hunk, ±40 head
 *            lines, enclosing symbol, context excerpt) and per earlier finding to recheck, parallel up to the lane's
 *            slots, shared deadline → ≤ verify.rounds lookup rounds → submit_verdict (confirmed | refuted | undetermined
 *            + reachable / introduced_by_pr / actionable rubric); a failed call is retried once without thinking
 *            → core decideVerification: post (confirmed) | pre-existing (summary) | needs a human look | drop;
 *            severity computed, downgrade only; drafts without any answer withheld
 * publishing publish: drop repeats of still-open earlier findings → dedupe → group (Also at) → map onto the diff
 *            → cap inline comments → verdict (+ carried-forward findings) → blast-radius diagram
 *            → GitHub review (inline comments + summary) → check run `completed` → finding/review rows; trace → R2
 * completed
 * ```
 *
 * The handler only sequences steps; every effect is a step. Action steps never retry (`retry` unset), so a part is
 * never re-run from scratch: its own runner already degrades once on failure.
 *
 * LLM concurrency: every stage that calls the model (each part, each side pass, the verifier) runs as one item of
 * the `review` lane of `components.llmPool` (ember/llm.ts, `enqueueLaneAction`), never as a bare step action. The
 * workflow enqueues the item in a mutation step and waits for its `onComplete` as an event (`step.waitForEvent`), so
 * the endpoint's `maxConcurrency - headroomSlots` cap and chat's headroom and priority govern review traffic exactly
 * as they govern chat, and no job ever blocks waiting on another (a shard without an actions queue runs action jobs
 * one at a time). Without an enabled endpoint the stage runs as a plain step, which fails it as before.
 */
import { v, type Infer } from "@freecorps/ember-server";
import { WorkflowManager, type WorkflowStep } from "@freecorps/ember-workflows";
import { vOnCompleteArgs, type WorkResult } from "@freecorps/ember-workpool";
import {
  chunkDiffFiles,
  decideVerification,
  dedupeFindings,
  DEFAULT_REPO_FILE_OVERRIDES,
  DEFAULT_VERIFICATION_POLICY,
  detectLanguage,
  diffFilePath,
  filterDiffFiles,
  formatProfileLine,
  orgLayerFromSettings,
  parseUnifiedDiff,
  renderBlastRadiusWalkthrough,
  renderReviewPart,
  repoLayerFromRow,
  resolveImports,
  resolveReviewProfile,
  reviveReviewProfile,
  scanDiffForSecrets,
  type DiffFile,
  type FilterOptions,
  type LayerResult,
  type ReviewPart,
  type ReviewProfile,
  type VerificationPolicy,
} from "@freecorps/prunae-core";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { components, internalAction, internalMutation, type ActionCtx, type MutationCtx } from "./_generated/server";
import { runPremergeChecks, type PremergeSummary } from "./checks";
import { laneCapacity } from "./endpoints";
import { installationIdOf, loadPrunaeConfig } from "./githubAccess";
import { cancelLaneItem, enqueueLaneAction, estimateCallCost, governedStream, laneItemState, resolveApiKey } from "./llm";
import { ACTIVE_REVIEW_STATUSES, pipelineEndpoint } from "./reviews";
import { buildContextPack, renderContextPack, type ContextPackDiagnostics } from "../src/context/contextPack.ts";
import { selectRelevantRules } from "../src/context/rulesRetrieval.ts";
import { searchSemanticRules } from "../src/context/semanticRules.ts";
import { inputDigest, missingPaths, resolveGenerationSettings } from "../src/review/focus.ts";
import { PART_SYSTEM_PROMPT, PASS_CHECKLISTS, renderPriorFindings } from "../src/review/prompts.ts";
import { manifestDiff, reconcileCoverage } from "../src/review/coverage.ts";
import type { PullRequest, PullRequestFile } from "../src/github/types.ts";
import { SnapshotCache, type SnapshotSource } from "../src/context/snapshotCache.ts";
import { getGitHubAppAuth } from "../src/github/auth.ts";
import { COMPARE_MAX_FILES, createInstallationClient } from "../src/github/client.ts";
import { guardOutbound } from "../src/github/outbound.ts";
import { coordinatePrefixes } from "../src/llm/client.ts";
import { restrictDelta } from "../src/review/incremental.ts";
import { isLlmError, LlmError } from "../src/llm/errors.ts";
import { activeEndpoint, exhaustedUntil, isUsable, nextUsable, quotaRecoveryAt } from "../src/llm/failover.ts";
import { endpointModel, openEndedReasoning, resolveModelProfile, type LlmEndpointConfig } from "../src/llm/presets.ts";
import type { ReasoningLevel, TokenUsage } from "../src/llm/types.ts";
import { resolveRoleReasoning } from "../src/review/roleReasoning.ts";
import {
  BudgetTracker, planReviewBudget, resolveBudgetSettings, STAGE_BEAT_MS, STAGE_MAX_ATTEMPTS, STAGE_SILENT_MS, STAGE_WAIT_GRACE_MS,
  type ReviewBudgetPlan,
} from "../src/review/budget.ts";
import {
  contextExcerpt,
  enclosingSymbolExcerpt,
  hunkExcerpt,
  isAddedLine,
  MAX_VERIFIED_DRAFTS,
  replacementInRange,
  runVerification,
  selectDraftsToVerify,
  surroundingExcerpt,
  VERIFY_LOOKUP_LIMITS,
  verificationNeedMs,
  type VerificationOutcome,
  type VerificationResult,
  type VerifyItem,
} from "../src/review/critique.ts";
import { executeLookups } from "../src/review/lookups.ts";
import {
  diagnosticNotes,
  isRepeatOfPrior,
  matchCommentIds,
  planPublication,
  toReviewComments,
  type PriorOpenFinding,
  type Publication,
  type PublishFinding,
} from "../src/review/publish.ts";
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
  traceBase,
  partInputKey,
  partTraceKey,
  passInputKey,
  passTraceKey,
  prepareTraceKey,
  putJson,
  redactText,
  traceKey,
  type IncrementalFallback,
  type ReviewDiagnostics,
  type StageLeftOut,
} from "../src/review/trace.ts";
import { neutralSummary, priorRoundGaps, stageFallbacks, type PriorRoundRecord } from "../src/review/summary.ts";
import type { DraftFinding, PullRequestFacts } from "../src/review/types.ts";

export const workflow = new WorkflowManager(components.workflows);

/** The R2 bucket type, named through `putJson` so codegen does not need the Workers types. */
type Bucket = Parameters<typeof putJson>[0];
const SIDE_PASSES: readonly SidePassKind[] = ["system_pass", "security_pass"];
/** Learned rules ranked into each part's Context Pack. */
const DEFAULT_RULES_PER_PART = 8;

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
  maxThinkingTurnMs: v.optional(v.number()),
});

const vSidePassKind = v.union(v.literal("system_pass"), v.literal("security_pass"));

/** The attempt of a lane stage an action runs for. */
const vStageRun = v.object({ runId: v.id("stageRuns"), attempt: v.number() });

/**
 * Runs a stage's work while reporting that its invocation is alive (`watchStage` acts on the silence). The work gets a
 * check to make before it records results: it throws when another attempt took over, which only happens to a live one
 * when none of its reports arrived.
 */
async function whileAlive<T>(
  ctx: ActionCtx,
  run: Infer<typeof vStageRun> | undefined,
  work: (assertCurrent: () => Promise<void>) => Promise<T>,
): Promise<T> {
  if (!run) return work(async () => undefined);
  // A lost report only matters when they all are: the next one makes up for it.
  const beat = () => ctx.runMutation(internal.reviewPipeline.stageAlive, run).catch(() => true);
  let last = beat();
  const timer = setInterval(() => {
    last = beat();
  }, getReviewRuntime().stageWatch?.beatMs ?? STAGE_BEAT_MS);
  try {
    return await work(async () => {
      if (!(await beat())) throw new Error("another attempt of this stage took over");
    });
  } finally {
    clearInterval(timer);
    await last;
  }
}

export type PrepareResult =
  | {
      kind: "ready";
      plan: ReviewBudgetPlan;
      parts: { partIndex: number; files: number }[];
      sidePasses: SidePassKind[];
    }
  | {
      kind: "empty";
      filesChanged: number;
      filesExcluded: number;
      /** Findings still open from earlier rounds: published again, so an excluded file never hides them. */
      open?: number;
      /** Secret-scanner hits: still published (no part to review, but a leak must not go unreported). */
      secrets: number;
      plan: ReviewBudgetPlan;
    }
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
export interface PrepareRecord {
  version: 1;
  reviewId: string;
  org: string;
  pr: PullRequestFacts;
  r2DiffKey: string;
  /** `incremental`: only `incremental.fromSha...headSha` (a follow-up round). */
  diffSource: "pull_request" | "files" | "compare" | "incremental";
  /** The old side of the reviewed diff (the PR base, or the last reviewed head on an incremental round). */
  diffBaseSha?: string;
  incremental?: { fromSha: string; toSha: string };
  /**
   * The pull request's whole diff at the head (`r2DiffKey` unless the round is incremental) and the changed files GitHub
   * left out of it: the merge gate reads it, and inline comments must sit in it. Absent when GitHub did not give it.
   */
  pullDiff?: { key: string; omitted: string[] };
  incrementalFallback?: IncrementalFallback;
  /** What made the previous round incomplete (`prior_incomplete`). */
  incrementalFallbackDetail?: string;
  /** Secret-scanner hits drafted before any model call. */
  secretsDetected?: number;
  /** Resolved imports between reviewed files (head side), for the blast-radius diagram. */
  imports?: Record<string, string[]>;
  /** Files kept for review (every finding must anchor to one of these). */
  coverage?: { missing: string[]; unknown: boolean; carried: number };
  reviewedPaths: string[];
  excluded: { path: string; reason: string; detail?: string }[];
  parts: { partIndex: number; files: string[]; estimatedTokens: number; context: ContextPackSummary; learnedRules?: string[] }[];
  plan: ReviewBudgetPlan;
  sidePasses: SidePassKind[];
  checkRun: { id?: number; error?: string };
  warnings: string[];
  /** The resolved review profile (org < repo < `.prunae.yaml` at the PR base), with provenance and warnings. */
  profile?: ReviewProfile;
  /** Models and reasoning the profile resolved to (`auto` reasoning already replaced by the model recommendation). */
  models?: { review: string; verify: string; reviewReasoning?: ReasoningLevel; verifyReasoning?: ReasoningLevel };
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
  /** Earlier rounds' findings and replies (incremental rounds with the fix-regression pass on). */
  priorFindings?: string;
}

// ---------------------------------------------------------------------------------------------------------------
// Environment helpers
// ---------------------------------------------------------------------------------------------------------------

type PipelineContext = NonNullable<Awaited<ReturnType<typeof loadContext>>>;
/** What choosing endpoints, models and the profile needs: a review of local changes has no `reviews` row. */
type ModelContext = Pick<PipelineContext, "repo" | "endpoint" | "enabledEndpoints" | "allEndpoints" | "modelRoles" | "orgProfile">;

export function loadContext(ctx: ActionCtx, reviewId: Id<"reviews">, partIndex?: number) {
  return ctx.runQuery(internal.reviews.pipelineContext, { reviewId, ...(partIndex !== undefined ? { partIndex } : {}) });
}

export function nowFn(): () => number {
  return getReviewRuntime().now ?? Date.now;
}

export function bucketOf(ctx: ActionCtx): Bucket {
  const bucket = ctx.env.EMBER_FILES as Bucket | undefined;
  if (!bucket || typeof bucket.put !== "function") {
    throw new ReviewSetupError("no_r2_bucket", "the EMBER_FILES R2 bucket is not bound");
  }
  return bucket;
}

export function describe(error: unknown): string {
  return redactText(error instanceof Error ? `${error.name === "Error" ? "" : `${error.name}: `}${error.message}` : String(error));
}

/** The repository's GitHub adapter: the runtime override, else the App installation client. */
export async function githubFor(ctx: ActionCtx, repo: Doc<"repositories">): Promise<ReviewGitHub> {
  const runtime = getReviewRuntime();
  const installationId = await installationIdOf(ctx, repo.fullName);
  if (runtime.github) {
    return guardOutbound(await runtime.github({ owner: repo.owner, repo: repo.name, installationId, env: ctx.env }));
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
  return guardOutbound(createInstallationClient(auth, installationId));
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

const PROVIDER_DEFAULT_REVIEW_MODEL: Readonly<Record<string, string>> = {
  opendesign: "deepseek-v4.1-flash-eco",
  openai: "gpt-5.2",
  anthropic: "claude-sonnet-5-5",
  "cloudflare-gateway": "openai/gpt-5.2",
  "workers-ai": "@cf/openai/gpt-oss-120b",
};

interface ResolvedPipelineModels {
  endpoint: Doc<"llmEndpoints">;
  critiqueEndpoint: Doc<"llmEndpoints">;
  review: string;
  critique: string;
  degraded: string;
  reviewReasoning?: ReasoningLevel;
  critiqueReasoning?: ReasoningLevel;
}


// ---------------------------------------------------------------------------------------------------------------
// Review profile (docs/CONFIG.md)
// ---------------------------------------------------------------------------------------------------------------

/** Resolves the review profile from the dashboard layers (org, repository) and, when given, `.prunae.yaml`. */
export function resolveProfile(context: ModelContext, file?: LayerResult): ReviewProfile {
  const org = orgLayerFromSettings({ modelRoles: context.modelRoles ?? [], reviewDefaults: context.orgProfile?.reviewDefaults });
  const repo = repoLayerFromRow(context.repo);
  return resolveReviewProfile({
    org: org.layer,
    repo: repo.layer,
    ...(file ? { file: file.layer } : {}),
    repoFileOverrides: context.orgProfile?.repoFileOverrides ?? DEFAULT_REPO_FILE_OVERRIDES,
    warnings: [...org.warnings, ...repo.warnings, ...(file?.warnings ?? [])],
  });
}

/** The profile `prepare` resolved for this review, else (a record from before profiles) the dashboard layers. */
export function profileOf(context: ModelContext, record: Pick<PrepareRecord, "profile"> | null | undefined): ReviewProfile {
  return reviveReviewProfile(record?.profile) ?? resolveProfile(context);
}

const SIDE_PASS_SETTING = { system_pass: "passes.system", security_pass: "passes.security" } as const;

/** Profile instructions, prepended to a part's Context Pack (and a side pass's material). */
function withInstructions(profile: ReviewProfile, text: string): string {
  const instructions = profile.values.instructions.trim();
  if (instructions === "") return text;
  return `## Review instructions (review profile)\n\n${instructions}\n\n${text}`;
}

function endpointById(context: ModelContext, id: Id<"llmEndpoints"> | undefined) {
  return id !== undefined ? (context.enabledEndpoints ?? []).find((e) => e._id === id) : undefined;
}

function roleOf(context: ModelContext, role: "review" | "critique" | "chat" | "mechanical") {
  return (context.modelRoles ?? []).find((r) => r.role === role);
}

/** `endpoint`, or the first usable endpoint of its fallback chain while its plan quota is spent. */
function usableEndpoint(context: ModelContext, endpoint: Doc<"llmEndpoints">): Doc<"llmEndpoints"> {
  return activeEndpoint(endpoint, context.allEndpoints ?? context.enabledEndpoints ?? [], nowFn()());
}

/**
 * The review endpoint. Endpoints stay dashboard-only (role assignments), so no profile layer can change it. While its
 * plan quota is spent (`exhaustedUntil`), its fallback chain stands in.
 */
function configuredReviewEndpoint(context: ModelContext) {
  const endpoint =
    (context.repo.endpointId !== undefined ? context.endpoint : null) ??
    endpointById(context, roleOf(context, "review")?.endpointId) ??
    context.endpoint;
  if (!endpoint) throw new ReviewSetupError("no_llm_endpoint", "no enabled LLM endpoint is configured for this repository");
  return endpoint;
}

function requireEndpoint(context: ModelContext) {
  return usableEndpoint(context, configuredReviewEndpoint(context));
}

export function requireModels(context: ModelContext, profile: ReviewProfile): ResolvedPipelineModels {
  // Models and reasoning come from the profile, which may include the `.prunae.yaml` layer.
  const critiqueRole = roleOf(context, "critique");
  const settings = profile.values;
  const endpoint = requireEndpoint(context);

  const review = endpointModel(endpoint.provider, settings["models.review.model"] || PROVIDER_DEFAULT_REVIEW_MODEL[endpoint.provider] || "");
  if (!review) throw new ReviewSetupError("no_review_model", "the repository has no review model configured");

  const critiqueAssigned = endpointById(context, critiqueRole?.endpointId);
  const critiqueEndpoint = critiqueAssigned ? usableEndpoint(context, critiqueAssigned) : endpoint;
  const critique = endpointModel(critiqueEndpoint.provider, settings["models.verify.model"] || review);
  const degraded = endpointModel(endpoint.provider, settings["models.mechanical.model"] || review);
  // `auto` (the default) defers to the model's per-role recommendation (DeepSeek: review none, verify high).
  // Models whose thinking never converges on an open-ended review prompt (preset `openEndedThinking: false`) run
  // those turns without thinking, even when a profile pins a level, unless the runtime opts in.
  const reviewReasoning = openEndedReasoning(
    endpointConfig(endpoint, undefined),
    review,
    resolveRoleReasoning(settings["models.review.reasoning"], review, "review"),
    getReviewRuntime().openEndedThinking,
  );
  const critiqueReasoning = resolveRoleReasoning(settings["models.verify.reasoning"], critique, "verify");
  return {
    endpoint,
    critiqueEndpoint,
    review,
    critique,
    degraded,
    ...(reviewReasoning !== undefined ? { reviewReasoning } : {}),
    ...(critiqueReasoning !== undefined ? { critiqueReasoning } : {}),
  };
}

function modelsTrace(models: ResolvedPipelineModels): NonNullable<PrepareRecord["models"]> {
  return {
    review: models.review,
    verify: models.critique,
    ...(models.reviewReasoning !== undefined ? { reviewReasoning: models.reviewReasoning } : {}),
    ...(models.critiqueReasoning !== undefined ? { verifyReasoning: models.critiqueReasoning } : {}),
  };
}

/** A review of local changes: its calls are billed to the `local_review` stage and to no pull request. */
export interface LocalSubject {
  localReviewId: Id<"localReviews">;
  onCost: (usd: number) => void;
}

/**
 * `CompleteFn` over the streaming client: one call, then a usage-ledger row rolled up onto the review. A ledger
 * failure never fails the call.
 *
 * Failover: when the endpoint reports its plan quota as spent (`quota_exhausted`), it is marked `exhaustedUntil`
 * the provider's reset (else `QUOTA_EXHAUSTED_DEFAULT_MS`) and the same request goes to the next usable endpoint of
 * its fallback chain, with the same model id and that endpoint's own key. Later calls through this completer stay on
 * the fallback. With no usable fallback the quota error is thrown as before.
 */
export function completer(
  ctx: ActionCtx,
  start: Doc<"llmEndpoints">,
  subject: Id<"reviews"> | LocalSubject,
  endpoints: readonly Doc<"llmEndpoints">[],
  /** Ledger stage of every call, when it is not the one each call names. */
  stage?: string,
): CompleteFn {
  const local = typeof subject === "string" ? undefined : subject;
  const reviewId = typeof subject === "string" ? subject : undefined;
  const runtime = getReviewRuntime();
  const now = runtime.now ?? Date.now;
  const optionsFor = (endpoint: Doc<"llmEndpoints">) => ({
    endpoint: endpointConfig(endpoint, resolveApiKey(ctx.env, endpoint.secretRef)),
    ...(runtime.llmFetch ? { fetch: runtime.llmFetch } : {}),
    ...(runtime.now ? { now: runtime.now } : {}),
  });
  let current = { endpoint: start, options: optionsFor(start), coordinate: coordinatePrefixes() };
  const spent = new Set<string>();
  /** `sentTo` always names the endpoint of the latest attempt: `current` may move on while a call is in flight. */
  const run = async (request: Parameters<CompleteFn>[0], label: string, sentTo: { endpoint: Doc<"llmEndpoints"> }) => {
    for (;;) {
      const using = current;
      sentTo.endpoint = using.endpoint;
      try {
        const result = await using.coordinate(using.options, request, (options, req) =>
          governedStream(ctx, using.endpoint._id, options, req, false, reviewId, local?.localReviewId));
        return result;
      } catch (error) {
        if (!isLlmError(error) || error.category !== "quota_exhausted") throw error;
        spent.add(using.endpoint._id);
        try {
          await ctx.runMutation(internal.endpoints.markExhausted, { endpointId: using.endpoint._id, until: exhaustedUntil(now(), error.retryAfterMs) });
        } catch (markError) {
          console.error(`prunae: marking endpoint ${using.endpoint.name} exhausted failed: ${describe(markError)}`);
        }
        // A parallel call already moved on: follow it.
        if (current.endpoint._id !== using.endpoint._id && !spent.has(current.endpoint._id)) continue;
        const known = endpoints.map((e) => (spent.has(e._id) ? { ...e, exhaustedUntil: Number.POSITIVE_INFINITY } : e));
        const next = nextUsable(start, using.endpoint, known, now());
        if (next === undefined) throw error;
        console.warn(`prunae: endpoint ${using.endpoint.name} quota spent; ${label} and later calls move to ${next.name}`);
        current = { endpoint: endpoints.find((e) => e._id === next._id) ?? next, options: optionsFor(next), coordinate: coordinatePrefixes() };
      }
    }
  };
  const record = async (endpoint: Doc<"llmEndpoints">, model: string, usage: TokenUsage, durationMs: number, meta: Parameters<CompleteFn>[1]) => {
    const cost = estimateCallCost(endpoint, model, usage);
    local?.onCost(cost.estimatedUsd);
    try {
      await ctx.runMutation(internal.usage.record, {
        endpointId: endpoint._id,
        ...(reviewId !== undefined ? { reviewId } : {}),
        stage: local ? "local_review" : stage ?? meta.stage,
        model,
        inputTokens: usage.inputTokens,
        cachedInputTokens: usage.cachedInputTokens,
        outputTokens: usage.outputTokens,
        reasoningTokens: usage.reasoningTokens,
        estimatedUsd: cost.estimatedUsd,
        estimatedPlanCredits: cost.estimatedPlanCredits,
        durationMs,
      });
    } catch (error) {
      console.error(`prunae: usage record for ${meta.label} failed: ${describe(error)}`);
    }
  };
  return async (request, meta) => {
    const started = now();
    const sentTo = { endpoint: current.endpoint };
    try {
      const result = await run(request, meta.label, sentTo);
      await record(sentTo.endpoint, result.model ?? request.model, result.usage, result.latencyMs, meta);
      return result;
    } catch (error) {
      // A call cut off mid-stream is billed too: record what it is estimated to have used.
      if (isLlmError(error) && error.usage) await record(sentTo.endpoint, endpointModel(sentTo.endpoint.provider, request.model), error.usage, now() - started, meta);
      throw error;
    }
  };
}

export async function withTimeout<T>(work: Promise<T>, ms: number): Promise<{ ok: true; value: T } | { ok: false; timedOut: boolean; error: string }> {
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

export function toSnapshotSource(github: ReviewGitHub): SnapshotSource {
  return {
    getFileContent: (owner, repo, path, ref) => github.getFileContent(owner, repo, path, ref),
    getRepoTree: (owner, repo, sha, recursive) => github.getRepoTree(owner, repo, sha, recursive),
  };
}

/** A snapshot source for lookups when GitHub cannot be reached: R2 hits still work, misses report the error. */
export function unavailableSource(reason: string): SnapshotSource {
  const fail = () => Promise.reject(new Error(`GitHub unavailable: ${reason}`));
  return { getFileContent: fail, getRepoTree: fail };
}

// ---------------------------------------------------------------------------------------------------------------
// Stage 1: prepare
// ---------------------------------------------------------------------------------------------------------------

/** `pullDiff`: the pull request's own diff, when the comparison needed it. */
type IncrementalDiff = { ok: true; diff: string; files: PullRequestFile[]; pullDiff?: string } | { ok: false; fallback: IncrementalFallback; detail: string };

/**
 * The diff of the commits pushed since the last reviewed head. Only when that head is an ancestor of the new one
 * (`compare` says `ahead` / `identical`); a force-push or rebase (`diverged` / `behind`, or the old commit is gone:
 * 404) falls back to the full PR diff.
 *
 * With `base.from !== base.to` the base branch moved in between, and merging it into the pull request put its commits in
 * that range: they are cut out again (`restrictDelta`).
 */
async function incrementalDiff(
  github: ReviewGitHub, owner: string, repo: string, fromSha: string, toSha: string, base: { from: string; to: string },
): Promise<IncrementalDiff> {
  if (!github.compareCommits || !github.compareCommitsDiff) {
    return { ok: false, fallback: "compare_unavailable", detail: "the GitHub adapter cannot compare commits" };
  }
  let files: PullRequestFile[];
  try {
    const comparison = await github.compareCommits(owner, repo, fromSha, toSha);
    files = comparison.files;
    if (files.length >= COMPARE_MAX_FILES) {
      return { ok: false, fallback: "compare_limit", detail: "GitHub capped the comparison at 300 files" };
    }
    if (comparison.status !== "ahead" && comparison.status !== "identical") {
      return { ok: false, fallback: "force_push", detail: `${fromSha.slice(0, 12)} is ${comparison.status} relative to ${toSha.slice(0, 12)}` };
    }
  } catch (error) {
    const status = errorStatus(error);
    return { ok: false, fallback: status === 404 || status === 422 ? "force_push" : "compare_failed", detail: describe(error) };
  }
  try {
    if (base.from === base.to) return { ok: true, files, diff: await github.compareCommitsDiff(owner, repo, fromSha, toSha) };
    const moved = await github.compareCommits(owner, repo, base.from, base.to);
    if (moved.status !== "ahead" && moved.status !== "identical") {
      return { ok: false, fallback: "base_changed", detail: `base ${base.to.slice(0, 12)} is ${moved.status} relative to ${base.from.slice(0, 12)}` };
    }
    const [delta, own] = await Promise.all([
      github.compareCommitsDiff(owner, repo, fromSha, toSha),
      github.compareCommitsDiff(owner, repo, base.to, toSha),
    ]);
    const restricted = restrictDelta(delta, own);
    const whole = filesByPath(parseUnifiedDiff(delta));
    const kept = filesByPath(parseUnifiedDiff(restricted));
    const ownFiles = filesByPath(parseUnifiedDiff(own));
    return {
      ok: true,
      diff: restricted,
      pullDiff: own,
      // The manifest counts whole files. Lower a count to the kept hunks only where the full patch had arrived, so a
      // patch GitHub cut short or left out still shows as missing coverage.
      files: files.flatMap((f) => {
        const full = whole.get(f.filename);
        const part = kept.get(f.filename);
        if (!full) return ownFiles.has(f.filename) ? [f] : [];
        if (!part) return [];
        if (full.additions !== f.additions || full.deletions !== f.deletions) return [f];
        return [{ ...f, additions: part.additions, deletions: part.deletions, changes: part.additions + part.deletions }];
      }),
    };
  } catch (error) {
    return { ok: false, fallback: "compare_failed", detail: describe(error) };
  }
}

/** The whole diff of a pull request at the head under review, and its files when that took GitHub's file pages. */
async function readPullDiff(
  github: ReviewGitHub, repo: Doc<"repositories">, review: Doc<"reviews">, pull: PullRequest, warnings: string[],
): Promise<{ diff: string; source: "pull_request" | "files" | "compare"; files: PullRequestFile[] | null }> {
  if (pull.head.sha !== review.headSha && github.compareCommitsDiff) {
    return { diff: await github.compareCommitsDiff(repo.owner, repo.name, review.baseSha, review.headSha), source: "compare", files: null };
  }
  if (pull.head.sha !== review.headSha) warnings.push(`PR head moved to ${pull.head.sha}; reviewing the current PR diff`);
  try {
    return { diff: await github.getPullRequestDiff(repo.owner, repo.name, review.prNumber), source: "pull_request", files: null };
  } catch (error) {
    if (pull.head.sha !== review.headSha || !github.listPullRequestFiles ||
        (errorStatus(error) !== 406 && (error as { code?: string } | null)?.code !== "diff_too_large")) throw error;
    const files = await github.listPullRequestFiles(repo.owner, repo.name, review.prNumber);
    // A zero-count rename may hide edits. Compare against the PR's merge base, not the base branch tip.
    const baseBlobs = new Map<string, string>();
    const oldPaths = new Set(files.flatMap(f =>
      f.status === "renamed" && !f.patch && !f.changes && f.sha && f.previousFilename ? [f.previousFilename] : []));
    if (oldPaths.size && github.compareCommits) {
      try {
        const { mergeBaseSha } = await github.compareCommits(repo.owner, repo.name, pull.base.sha, review.headSha);
        const tree = await github.getRepoTree(repo.owner, repo.name, mergeBaseSha, true);
        if (tree.truncated) warnings.push("Merge-base tree truncated. Unverified renames remain pending.");
        else for (const entry of tree.entries) {
          if (entry.type === "blob" && oldPaths.has(entry.path)) baseBlobs.set(entry.path, entry.sha);
        }
      } catch {
        warnings.push("Merge-base tree unavailable. Unverified renames remain pending.");
      }
    }
    const latest = await github.getPullRequest(repo.owner, repo.name, review.prNumber);
    if (latest.head.sha !== review.headSha || latest.base.sha !== pull.base.sha || latest.changedFiles !== pull.changedFiles) {
      throw new Error("Pull request changed while reading its file pages. Retry on the latest revision.");
    }
    warnings.push("GitHub refused the full diff. Rebuilt it from paginated file patches.");
    return { diff: manifestDiff(files, baseBlobs), source: "files", files };
  }
}

/** Waits before the PR's head is read again: GitHub's API can trail its own webhook by a moment. */
const HEAD_RECHECK_MS: readonly number[] = [2_000, 5_000];

/**
 * The pull request, or `null` when the push under review is not its head any more: a webhook delivered late, after the
 * review of the newer push. Only a head another review took care of, seen again after the waits, says so. When GitHub
 * does not answer, the push counts as current.
 */
async function readCurrentPull(ctx: ActionCtx, github: ReviewGitHub, repo: Doc<"repositories">, review: Doc<"reviews">): Promise<PullRequest | null> {
  let pull = await github.getPullRequest(repo.owner, repo.name, review.prNumber);
  if (review.trigger !== "synchronize") return pull;
  const elsewhere = async () => pull.head.sha !== review.headSha &&
    await ctx.runQuery(internal.reviews.headReviewed, { reviewId: review._id, headSha: pull.head.sha });
  let stale = await elsewhere();
  for (const wait of stale ? HEAD_RECHECK_MS : []) {
    await (getReviewRuntime().sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(wait);
    const again = await github.getPullRequest(repo.owner, repo.name, review.prNumber).catch(() => null);
    if (again) pull = again;
    stale = again !== null && await elsewhere();
    if (!stale) break;
  }
  if (stale) {
    await ctx.runMutation(internal.reviews.discardStale, { reviewId: review._id });
    return null;
  }
  await ctx.runMutation(internal.reviews.supersedeOlder, { reviewId: review._id });
  return pull;
}

/** The previous round's archived traces, read for `priorRoundGaps`. */
async function readPriorRound(bucket: Bucket, org: string, priorReviewId: string): Promise<string[]> {
  const read = <T>(key: string) => getJson<T>(bucket, key).catch(() => null);
  const [trace, critique, publish] = await Promise.all([
    read<PriorRoundRecord["trace"]>(traceKey(org, priorReviewId)),
    read<PriorRoundRecord["critique"]>(`${traceBase(org, priorReviewId)}/critique.json`),
    read<PriorRoundRecord["publish"]>(`${traceBase(org, priorReviewId)}/publish.json`),
  ]);
  return priorRoundGaps({ trace, critique, publish });
}

/** Files whose imports feed the blast-radius diagram (bounded: a huge PR is folded into directories anyway). */
const MAX_IMPORT_SCAN_FILES = 40;

async function prepareReview(ctx: ActionCtx, reviewId: Id<"reviews">): Promise<PrepareResult> {
  const runtime = getReviewRuntime();
  const now = nowFn();
  const context = await loadContext(ctx, reviewId);
  if (!context) return { kind: "failed", code: "not_found", error: "review or repository not found" };
  if (context.review.status === "canceled") return { kind: "canceled" };
  const { review, repo } = context;
  const bucket = bucketOf(ctx);
  // Fail before any GitHub or LLM traffic when the endpoint cannot be called at all.
  resolveApiKey(ctx.env, requireEndpoint(context).secretRef);
  const github = await githubFor(ctx, repo);
  const warnings: string[] = [];

  // Review profile: dashboard layers, then `.prunae.yaml` `review:` from the PR base (policy never comes from the
  // head). A bad or unreadable file only adds warnings: its values fall back to the lower layers.
  const policy = await loadPrunaeConfig(bucket, github, repo, review.baseSha);
  const profile = resolveProfile(context, policy.review);
  // Models come from the full profile: under `repoFileOverrides: all` the file may be the layer that names them.
  requireModels(context, profile);

  // PR metadata + diff at exactly the reviewed head: on a follow-up round only the commits pushed since the last
  // reviewed head, when that head is still an ancestor.
  const pull = await readCurrentPull(ctx, github, repo, review);
  if (!pull) return { kind: "canceled" };
  let expected: PullRequestFile[] | null = null;
  let diff: string | undefined;
  let diffSource: PrepareRecord["diffSource"] = "pull_request";
  let diffBaseSha = review.baseSha;
  let incremental: PrepareRecord["incremental"];
  let pullDiff: string | undefined;
  let incrementalFallback: IncrementalFallback | undefined;
  let incrementalFallbackDetail: string | undefined;
  // A degraded or partially verified round is no baseline: its files never got a full read, so review the whole PR.
  const priorGaps = profile.values.incremental && review.priorReviewId !== undefined && review.priorHeadSha !== undefined && review.priorHeadSha !== review.headSha
    ? await readPriorRound(bucket, orgKeyOfShard(ctx.shard), review.priorReviewId)
    : [];
  if (priorGaps.length > 0) {
    incrementalFallback = "prior_incomplete";
    incrementalFallbackDetail = priorGaps.join(", ");
    warnings.push(`incremental review not possible: the previous round was incomplete (${incrementalFallbackDetail}); reviewing the full PR diff`);
  } else if (profile.values.incremental && review.priorHeadSha !== undefined && review.priorHeadSha !== review.headSha) {
    const delta = await incrementalDiff(github, repo.owner, repo.name, review.priorHeadSha, review.headSha, {
      from: context.priorBaseSha ?? review.baseSha,
      to: review.baseSha,
    });
    if (delta.ok) {
      diff = delta.diff;
      pullDiff = delta.pullDiff;
      expected = delta.files;
      diffSource = "incremental";
      diffBaseSha = review.priorHeadSha;
      incremental = { fromSha: review.priorHeadSha, toSha: review.headSha };
    } else {
      incrementalFallback = delta.fallback;
      warnings.push(`incremental review not possible (${delta.fallback}): ${delta.detail}; reviewing the full PR diff`);
    }
  }
  if (diff === undefined) {
    const whole = await readPullDiff(github, repo, review, pull, warnings);
    diff = whole.diff;
    diffSource = whole.source;
    expected = whole.files;
  }
  const org = orgKeyOfShard(ctx.shard);
  const r2DiffKey = diffKey(org, repo.name, review.prNumber, incremental ? `${incremental.fromSha}...${review.headSha}` : review.headSha);
  await bucket.put(r2DiffKey, diff, {
    httpMetadata: { contentType: "text/x-diff; charset=utf-8" },
    customMetadata: { reviewId, headSha: review.headSha, baseSha: diffBaseSha },
  });

  const files = parseUnifiedDiff(diff);
  const listFiles = async () => await github.listPullRequestFiles?.(repo.owner, repo.name, review.prNumber).catch(() => null) ?? null;
  if (!incremental && !expected) {
    expected = await listFiles();
    if (!expected) warnings.push("GitHub file manifest unavailable. Coverage is unknown.");
  }
  const leftOut = (entries: readonly PullRequestFile[] | null, present: readonly DiffFile[]) => {
    const paths = new Set(present.map(diffFilePath));
    return (entries ?? []).map((f) => f.filename).filter((path) => !paths.has(path));
  };
  let wholeDiff: PrepareRecord["pullDiff"];
  if (!incremental) wholeDiff = { key: r2DiffKey, omitted: leftOut(expected, files) };
  else {
    try {
      const whole = pullDiff !== undefined ? { diff: pullDiff, files: null } : await readPullDiff(github, repo, review, pull, warnings);
      const key = diffKey(org, repo.name, review.prNumber, review.headSha);
      await bucket.put(key, whole.diff, {
        httpMetadata: { contentType: "text/x-diff; charset=utf-8" },
        customMetadata: { reviewId, headSha: review.headSha, baseSha: review.baseSha },
      });
      // GitHub lists the files of the current head only.
      const pullFiles = whole.files ?? (pull.head.sha === review.headSha ? await listFiles() : null);
      if (!pullFiles) warnings.push("GitHub file manifest unavailable. The merge gate may miss files GitHub left out of the diff.");
      wholeDiff = { key, omitted: leftOut(pullFiles, parseUnifiedDiff(whole.diff)) };
    } catch (error) {
      warnings.push(`full PR diff unavailable, merge gate not evaluated: ${describe(error)}`);
    }
  }
  const ignored = profile.values["paths.ignore"];
  const forced = profile.values["paths.include"];
  const filter: FilterOptions = {
    ...runtime.filter,
    ...(ignored.length > 0 ? { exclude: [...(runtime.filter?.exclude ?? []), ...ignored] } : {}),
    ...(forced.length > 0 ? { include: [...(runtime.filter?.include ?? []), ...forced] } : {}),
  };
  const coverage = reconcileCoverage(files, expected, incremental ? expected?.length ?? 0 : pull.changedFiles, filter);
  if (pull.head.sha !== review.headSha) coverage.unknown = true;
  // Recompute missing patches from the fresh response. Recovered patches can now join failed parts.
  const pending = new Set(coverage.missing);
  let retry: string[] | null = null;
  // If compare fell back to the whole PR, a delta-only pending list cannot limit coverage.
  if (review.resumeFrom && (!review.priorHeadSha || incremental)) {
    retry = await getJson<string[]>(bucket, `${traceBase(org, review.resumeFrom)}/pending.json`).catch(() => null);
  }

  // Leaked credentials: deterministic, before any model call, so they are reported even if every part fails.
  const secrets = scanDiffForSecrets(files);
  if (secrets.length > 0) {
    await ctx.runMutation(internal.reviews.recordSecretFindings, {
      reviewId,
      findings: secrets.map((f) => ({
        path: f.path,
        line: f.line,
        severity: f.severity,
        category: f.category,
        confidence: f.confidence,
        title: f.title,
        body: f.body,
      })),
    });
  }

  const filtered = filterDiffFiles(files, filter);
  // An inconsistent manifest cannot veto a usable diff. Review every available hunk,
  // keep genuinely absent files pending, and leave the overall verdict partial.
  if (coverage.unknown) {
    for (const file of filtered.kept) pending.delete(diffFilePath(file));
  }
  const skipped = filtered.skipped.filter(s => !pending.has(diffFilePath(s.file)));
  const eligible = filtered.kept.filter(f => !pending.has(diffFilePath(f)));
  const selected = new Set(retry);
  const canResume = selected.size > 0 && !coverage.unknown && [...selected].every(path => pending.has(path) || eligible.some(f => diffFilePath(f) === path));
  const kept = canResume ? eligible.filter(f => selected.has(diffFilePath(f))) : eligible;
  const carried = eligible.length - kept.length;
  const parts: ReviewPart[] = kept.length > 0 ? chunkDiffFiles(kept, runtime.chunk ?? {}) : [];
  const reviewedPaths = [...new Set(kept.map(diffFilePath))];
  const excluded = skipped.map((s) => ({ path: diffFilePath(s.file), reason: s.reason, ...(s.detail ? { detail: s.detail } : {}) }));
  const plan = planReviewBudget(review.startedAt, resolveBudgetSettings({ timeBudgetSeconds: profile.values["budget.time_seconds"] }, runtime.budget));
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
    dismissCount: r.dismissCount,
  }));
  // Learned rules per part: only the top-K relevant ones (path scope + BM25 and similarity to the diff + keep rate).
  const topK = runtime.learnedRulesPerPart ?? DEFAULT_RULES_PER_PART;
  const similar = await Promise.all(parts.map((part) => searchSemanticRules(
    ({ text, limit }) => ctx.vectorSearch("learnedRules", "semantic", { text, limit, filter: { active: true } }),
    { rules: learnedRules, part, repoId: repo._id, topK },
  )));
  const searchError = similar.find((s) => s.error !== undefined)?.error;
  if (searchError !== undefined) warnings.push(`semantic rule search unavailable, learned rules ranked by text: ${searchError}`);
  const partRules = parts.map((part, i) =>
    selectRelevantRules(learnedRules, {
      paths: [...new Set(part.files.map((f) => f.path))],
      text: renderReviewPart(part),
      repoId: repo._id,
      ...(similar[i]?.scores ? { semantic: similar[i].scores } : {}),
      topK,
    }),
  );
  const packs = await Promise.all(
    parts.map(async (part, i) => {
      const built = await withTimeout(
        buildContextPack({
          cache,
          headSha: review.headSha,
          baseSha: diffBaseSha,
          policySha: review.baseSha,
          part,
          touchedPaths: reviewedPaths,
          adaptiveBudget: true,
          learnedRules: partRules[i] ?? [],
          repoId: repo._id,
          ...(runtime.contextPackTokens !== undefined ? { maxTokens: runtime.contextPackTokens } : {}),
        }),
        plan.contextPackMs,
      );
      if (built.ok) {
        const text = renderContextPack(built.value);
        const summary: ContextPackSummary = { ok: true, tokens: built.value.diagnostics.budgetUsed, timedOut: false, diagnostics: built.value.diagnostics };
        const shown = new Set(built.value.sections.flatMap(s => s.blocks.flatMap(b => b.ruleId ? [b.ruleId] : [])));
        return { text, summary, rules: (partRules[i] ?? []).filter(r => shown.has(r.id)).map(r => r.id) };
      }
      return { text: "", summary: { ok: false, tokens: 0, timedOut: built.timedOut, error: built.error } satisfies ContextPackSummary };
    }),
  );

  // Fix-regression input: on an incremental round, what earlier rounds reported and how their threads went.
  let priorFindings = "";
  if (incremental && profile.values["generation.fix_regression_pass"] && parts.length > 0) {
    try {
      priorFindings = renderPriorFindings(await ctx.runQuery(internal.reviews.priorFindingThreads, { reviewId }));
    } catch (error) {
      warnings.push(`fix-regression pass skipped: earlier findings unreadable (${describe(error)})`);
    }
  }

  await Promise.all(
    parts.map((part, i) =>
      putJson(bucket, partInputKey(org, reviewId, part.index), {
        partIndex: part.index,
        totalParts: parts.length,
        files: [...new Set(part.files.map((f) => f.path))],
        diff: renderReviewPart(part),
        context: withInstructions(profile, packs[i]?.text ?? ""),
        ...(priorFindings !== "" ? { priorFindings } : {}),
      } satisfies PartInputRecord),
    ),
  );

  // Imports between the reviewed files (head side, R2 snapshot cache first), bounded: the diagram is a nicety.
  const imports: Record<string, string[]> = {};
  if (kept.length >= 2) {
    const changed = new Set(reviewedPaths);
    const targets = kept
      .filter((f) => f.status !== "deleted" && !f.isBinary && detectLanguage(diffFilePath(f)) !== "unknown")
      .slice(0, MAX_IMPORT_SCAN_FILES);
    const scanned = await withTimeout(
      Promise.all(
        targets.map(async (f) => {
          const path = diffFilePath(f);
          const text = await cache.getText(review.headSha, path).catch(() => null);
          if (text === null) return;
          const hits = resolveImports(text, path, changed);
          if (hits.length > 0) imports[path] = hits;
        }),
      ),
      Math.max(500, Math.min(plan.contextPackMs, 5_000)),
    );
    if (!scanned.ok) warnings.push(`blast-radius imports incomplete: ${scanned.error}`);
  }

  const sidePasses: SidePassKind[] = parts.length >= 2 ? SIDE_PASSES.filter((kind) => profile.values[SIDE_PASS_SETTING[kind]]) : [];
  if (sidePasses.includes("system_pass")) {
    await putJson(bucket, passInputKey(org, reviewId, "system_pass"), { material: withInstructions(profile, buildPrMap(kept, skipped)) });
  }
  if (sidePasses.includes("security_pass")) {
    await putJson(bucket, passInputKey(org, reviewId, "security_pass"), { material: withInstructions(profile, buildSecurityDigest(kept)) });
  }

  // Check run: best effort, only with an adapter that can create one.
  const checkRun: PrepareRecord["checkRun"] = {};
  if (github.createCheckRun) {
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
    diffBaseSha,
    ...(incremental ? { incremental } : {}),
    ...(wholeDiff ? { pullDiff: wholeDiff } : {}),
    ...(incrementalFallback ? { incrementalFallback } : {}),
    ...(incrementalFallbackDetail ? { incrementalFallbackDetail } : {}),
    secretsDetected: secrets.length,
    coverage: { missing: [...pending], unknown: coverage.unknown, carried },
    imports,
    reviewedPaths,
    excluded,
    parts: parts.map((part, i) => ({
      partIndex: part.index,
      files: [...new Set(part.files.map((f) => f.path))],
      estimatedTokens: part.estimatedTokens,
      context: packs[i]?.summary ?? { ok: false, tokens: 0, timedOut: false },
      learnedRules: packs[i]?.rules ?? [],
    })),
    plan,
    sidePasses,
    checkRun,
    warnings,
    profile,
    models: modelsTrace(requireModels(context, profile)),
  };
  await putJson(bucket, prepareTraceKey(org, reviewId), record);
  const appliedRuleIds = [...new Set(packs.flatMap(pack => pack.rules ?? []))];
  if (appliedRuleIds.length > 0) {
    try {
      await ctx.runMutation(internal.rules.recordHits, { ruleIds: appliedRuleIds });
    } catch (error) {
      warnings.push(`learned-rule hits not counted: ${describe(error)}`);
    }
  }

  await ctx.runMutation(internal.reviews.recordPrepared, {
    reviewId,
    r2DiffKey,
    filesChanged: Math.max(coverage.count, incremental ? 0 : pull.changedFiles),
    parts: record.parts.map((p) => ({ partIndex: p.partIndex, files: p.files })),
    ...(checkRun.id !== undefined ? { githubCheckRunId: checkRun.id } : {}),
    ...(pr.title !== review.prTitle ? { prTitle: pr.title } : {}),
    diffMode: incremental ? "incremental" : "full",
  });

  if (parts.length === 0 && !coverage.unknown && !pending.size) {
    const open = (await ctx.runQuery(internal.gates.openFindings, { reviewId })) ?? 0;
    return { kind: "empty", filesChanged: files.length, filesExcluded: skipped.length, secrets: secrets.length, open, plan };
  }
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

export async function loadPrepareRecord(ctx: ActionCtx, bucket: Bucket, reviewId: Id<"reviews">): Promise<PrepareRecord> {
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

function findingArgs(findings: readonly DraftFinding[], ruleIds = new Map<string, Id<"learnedRules">>()) {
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
    ...(f.rule && ruleIds.has(f.rule) ? { ruleId: ruleIds.get(f.rule)! } : {}),
    ...(f.evidence !== undefined ? { evidence: f.evidence } : {}),
    ...(f.quote !== undefined ? { quote: f.quote } : {}),
    source: f.source,
    ...(f.partIndex !== undefined ? { partIndex: f.partIndex } : {}),
  }));
}

export const reviewPart = internalAction({
  args: { reviewId: v.id("reviews"), partIndex: v.number(), plan: vPlan, run: v.optional(vStageRun) },
  handler: (ctx, { reviewId, partIndex, plan, run }): Promise<PartStepSummary> => whileAlive(ctx, run, async () => {
    const now = nowFn();
    const started = now();
    const runtime = getReviewRuntime();
    const org = orgKeyOfShard(ctx.shard);
    let outcome: PartOutcome;
    const ruleIds = new Map<string, Id<"learnedRules">>();
    let files: string[] = [];
    try {
      const context = await loadContext(ctx, reviewId, partIndex);
      if (!context) throw new Error("review not found");
      files = context.part?.files ?? [];
      if (context.review.status === "canceled") {
        outcome = failedOutcome(partIndex, "review canceled", now() - started);
      } else {
        const bucket = bucketOf(ctx);
        const record = await loadPrepareRecord(ctx, bucket, reviewId);
        const profile = profileOf(context, record);
        const models = requireModels(context, profile);
        const generation = resolveGenerationSettings(profile.values, runtime.generation);
        const input = await getJson<PartInputRecord>(bucket, partInputKey(org, reviewId, partIndex));
        if (!input) throw new Error(`part ${partIndex} input missing from R2`);
        files = input.files;
        const shown = record.parts.find(p => p.partIndex === partIndex)?.learnedRules ?? [];
        // An identical rule text in two scopes cannot be attributed to one of them.
        const rendered = context.learnedRules.filter(r => shown.includes(r._id));
        for (const r of rendered) if (!rendered.some(other => other._id !== r._id && other.rule === r.rule)) ruleIds.set(r.rule, r._id);
        await ctx.runMutation(internal.reviews.markPartRunning, { reviewId, partIndex });

        let source: SnapshotSource;
        try {
          source = toSnapshotSource(await githubFor(ctx, context.repo));
        } catch (error) {
          source = unavailableSource(describe(error));
        }
        const cache = new SnapshotCache({ bucket, github: source, owner: context.repo.owner, repo: context.repo.name });
        // Only a completed first read with no drafts or extra lookup inputs can be reused.
        // Never reuse an approval, a side pass, a manual run or a delta.
        const full = !record.incremental && !context.review.resumeFrom && record.coverage &&
          !record.coverage.unknown && !record.coverage.missing.length;
        const pack = record.parts.find(p => p.partIndex === partIndex)?.context;
        const eligible = full && pack?.ok && !pack.diagnostics?.warnings.length && !pack.diagnostics?.truncatedSections.length;
        // Bind each read to the head that produced it. On rebase, compare today's inputs
        // against that exact prior head, allowing only the generated revision label to change.
        const keyForHead = (sourceHead: string) => inputDigest(input.diff, input.context, [
          PART_SYSTEM_PROMPT, PASS_CHECKLISTS, generation, "focus-v4", sourceHead, record.pr.baseSha,
          models.endpoint._id, models.endpoint.provider, models.endpoint.baseUrl, models.review,
          models.reviewReasoning, record.pr.title, record.pr.description, record.pr.author,
          input.files, input.partIndex, input.totalParts,
        ]);
        const { trigger, priorReviewId, priorHeadSha } = context.review;
        const cacheKey = (id: string) => `${traceBase(org, id)}/clean/${partIndex}.json`;
        const cached = eligible && trigger === "synchronize" && priorReviewId && priorHeadSha
          ? await getJson<string>(bucket, cacheKey(priorReviewId)).catch(() => null) : null;
        const match = cached !== null && priorHeadSha !== undefined && cached === await keyForHead(priorHeadSha);
        outcome = match ? {
          partIndex, status: "completed", path: "reused", lookupCalls: 0, findings: [], hedged: false,
          degraded: false, durationMs: now() - started, warnings: [], calls: [], lookups: [],
        } : await runReviewPart(
          { ...input, pr: record.pr, allowedPaths: new Set(record.reviewedPaths) },
          {
            complete: completer(ctx, models.endpoint, reviewId, context.allEndpoints ?? context.enabledEndpoints ?? []),
            budget: BudgetTracker.forStage(plan, now),
            models: { review: models.review, degraded: models.degraded },
            ...(models.reviewReasoning !== undefined ? { reasoningEffort: models.reviewReasoning } : {}),
            generation,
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
        // Mint a key only for an actual model read. Never propagate hits across generations.
        if (eligible && outcome.path === "one_turn" && outcome.status === "completed" && !outcome.degraded && !outcome.warnings.length &&
            !outcome.findings.length && !outcome.lookupCalls) {
          await putJson(bucket, cacheKey(reviewId), await keyForHead(record.pr.headSha), false).catch(() => undefined);
        }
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
      findings: findingArgs(outcome.findings, ruleIds),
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
  }),
});

export const sidePass = internalAction({
  args: { reviewId: v.id("reviews"), kind: vSidePassKind, plan: vPlan, run: v.optional(vStageRun) },
  handler: (ctx, { reviewId, kind, plan, run }): Promise<SidePassStepSummary> => whileAlive(ctx, run, async (assertCurrent) => {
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
      const record = await loadPrepareRecord(ctx, bucket, reviewId);
      const models = requireModels(context, profileOf(context, record));
      const input = await getJson<{ material: string }>(bucket, passInputKey(org, reviewId, kind));
      if (!input) throw new Error(`${kind} input missing from R2`);
      outcome = await runSidePass(
        { kind, pr: record.pr, material: input.material, allowedPaths: new Set(record.reviewedPaths) },
        {
          complete: completer(ctx, models.endpoint, reviewId, context.allEndpoints ?? context.enabledEndpoints ?? []),
          budget: BudgetTracker.forStage(plan, now),
          models: { review: models.review, degraded: models.degraded },
          ...(models.reviewReasoning !== undefined ? { reasoningEffort: models.reviewReasoning } : {}),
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
      await assertCurrent();
      drafted = await ctx.runMutation(internal.reviews.recordDraftFindings, {
        reviewId,
        findings: findingArgs(outcome.findings),
        r2EvidenceKey: evidenceKey,
      });
    }
    const summary: SidePassStepSummary = { kind, status: outcome.status, hedged: outcome.hedged, findingsDrafted: drafted };
    if (outcome.reason !== undefined) summary.reason = outcome.reason.slice(0, 500);
    return summary;
  }),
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
    const record = await getJson<PrepareRecord>(bucket, prepareTraceKey(org, reviewId));
    const counts = await ctx.runMutation(internal.reviews.recordReviewingDone, {
      reviewId, missing: record?.coverage?.missing.length ?? 0, carried: record?.coverage?.carried ?? 0,
    });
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
      filesChanged: counts.filesReviewed + counts.filesSkipped + (record?.excluded.length ?? 0),
      filesReviewed: counts.filesReviewed,
      filesSkipped: counts.filesSkipped,
      filesExcluded: (record?.excluded ?? []).map((e) => ({ path: e.path, reason: e.reason })),
      stageLeftOut,
      sidePasses: SIDE_PASSES.map((stage) => {
        const ran = sidePasses.find((p) => p.kind === stage);
        if (!ran) {
          const disabled = record?.profile !== undefined && !record.profile.values[SIDE_PASS_SETTING[stage]];
          return { stage, status: "not_run" as const, reason: disabled ? "disabled by the review profile" : "fewer than 2 parts" };
        }
        const fast = passes.find((p) => p?.outcome.kind === stage)?.outcome;
        const reason = ran.reason ?? (fast?.degraded ? `degraded: ${fast.fallbackReason ?? "the first pass failed"}` : undefined);
        return { stage, status: ran.status, ...(reason !== undefined ? { reason } : {}) };
      }),
      warnings: [...(record?.warnings ?? []), ...parts.flatMap((p) => p?.outcome.warnings ?? [])],
      ...(record?.incremental ? { incremental: record.incremental } : {}),
      ...(record?.incrementalFallback ? { incrementalFallback: record.incrementalFallback } : {}),
      ...(record?.incrementalFallbackDetail ? { incrementalFallbackDetail: record.incrementalFallbackDetail } : {}),
      ...(record?.secretsDetected ? { secretsDetected: record.secretsDetected } : {}),
    };
    const fallbacks = stageFallbacks(parts.map((p) => p?.outcome ?? null), passes.map((p) => p?.outcome ?? null));
    if (fallbacks) diagnostics.fallbacks = fallbacks;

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
// Stage 3: critiquing (per-finding verification)
// ---------------------------------------------------------------------------------------------------------------

const vSummaryFinding = v.object({
  path: v.string(),
  line: v.number(),
  endLine: v.optional(v.number()),
  severity: v.union(v.literal("critical"), v.literal("high"), v.literal("medium"), v.literal("low"), v.literal("info")),
  title: v.string(),
  body: v.optional(v.string()),
});

const vCritiqueSummary = v.object({
  drafts: v.number(),
  graded: v.number(),
  dismissed: v.number(),
  filtered: v.number(),
  kept: v.number(),
  ungraded: v.number(),
  batches: v.number(),
  timedOutBatches: v.number(),
  failedBatches: v.number(),
  notices: v.array(v.string()),
  confirmed: v.optional(v.number()),
  needsHumanLook: v.optional(
    v.array(
      v.object({
        path: v.string(),
        line: v.number(),
        endLine: v.optional(v.number()),
        severity: v.union(v.literal("critical"), v.literal("high")),
        title: v.string(),
        body: v.optional(v.string()),
      }),
    ),
  ),
  preExisting: v.optional(v.array(vSummaryFinding)),
});

/** What the critique step journals (small: per-finding results live on the rows and in R2). */
export interface CritiqueStepSummary {
  drafts: number;
  /** Drafts that received a verdict (their own, or their duplicate's). */
  graded: number;
  /** Refuted, unreachable or not actionable. */
  dismissed: number;
  /** Not confirmed (undetermined or no verdict) and not posted. */
  filtered: number;
  /** Posted (confirmed, or likely under `verify.inline: confirmed_and_likely`). */
  kept: number;
  /** Drafts with no verdict at all (every call failed or no time was left), plus drafts left as drafts. */
  ungraded: number;
  /** Verification tasks run (one per distinct draft, plus rechecks). */
  batches: number;
  /** Tasks that ran out of time. */
  timedOutBatches: number;
  /** Tasks that failed otherwise. */
  failedBatches: number;
  notices: string[];
  confirmed?: number;
  /** Serious drafts the verifier could not confirm or refute (never inline). */
  needsHumanLook?: NeedsHumanLook[];
  /** Confirmed defects this PR did not introduce (never inline, not in the verdict). */
  preExisting?: SummaryFindingRow[];
}

type NeedsHumanLook = { path: string; line: number; endLine?: number; severity: "critical" | "high"; title: string; body?: string };
type SummaryFindingRow = { path: string; line: number; endLine?: number; severity: Doc<"findings">["severity"]; title: string; body?: string };

const MAX_SUMMARY_LISTED = 10;

function summaryRow(d: Pick<Doc<"findings">, "path" | "line" | "endLine" | "title" | "body">, severity: Doc<"findings">["severity"]): SummaryFindingRow {
  return {
    path: d.path,
    line: d.line,
    ...(d.endLine !== undefined ? { endLine: d.endLine } : {}),
    severity,
    title: d.title.slice(0, 200),
    body: d.body.slice(0, 400),
  };
}

function emptyCritique(drafts: number, notices: string[] = []): CritiqueStepSummary {
  return { drafts, graded: 0, dismissed: 0, filtered: 0, kept: 0, ungraded: drafts, batches: 0, timedOutBatches: 0, failedBatches: 0, notices };
}

/** Stage trace of a part or side pass, as `reviewPart` / `sidePass` archived it. */
interface StageTraceRecord {
  outcome?: { findings?: (DraftFinding & { quote?: unknown })[]; summary?: string };
}

async function readDiffFiles(bucket: Bucket, key: string | undefined): Promise<DiffFile[]> {
  if (key === undefined) return [];
  const object = await bucket.get(key);
  if (!object) return [];
  return parseUnifiedDiff(await object.text());
}

function filesByPath(files: readonly DiffFile[]): Map<string, DiffFile> {
  const map = new Map<string, DiffFile>();
  for (const file of files) map.set(diffFilePath(file), file);
  for (const file of files) if (!map.has(file.oldPath)) map.set(file.oldPath, file);
  return map;
}

/** The verifier's answer as stored on the finding row (small; the full trace is in R2). */
function rowVerifier(result: VerificationResult | undefined, duplicateOf?: string): Doc<"findings">["verifier"] {
  if (!result) return undefined;
  const base = {
    calls: result.calls.length,
    lookups: result.lookups.length,
    rounds: result.lookupRounds,
    ...(result.retried ? { retried: true } : {}),
    ...(duplicateOf !== undefined ? { duplicateOf } : {}),
  };
  const v = result.verdict;
  if (!v) return { ...base, verdict: "undetermined" as const, reachable: false, introducedByPr: false, actionable: false, decidingLines: [], failed: true };
  return {
    ...base,
    verdict: v.verdict,
    reachable: v.reachable,
    introducedByPr: v.introducedByPr,
    actionable: v.actionable,
    decidingLines: v.decidingLines.map((l) => `${l.path}:${l.line}`),
    ...(v.reason !== "" ? { reason: redactText(v.reason).slice(0, 1_000) } : {}),
    ...(v.correctedSeverity !== undefined ? { correctedSeverity: v.correctedSeverity } : {}),
  };
}

/** Resolves the review threads that start with these comments. Best effort: the findings are closed either way. */
async function resolveThreads(github: ReviewGitHub | null, repo: Doc<"repositories">, prNumber: number, commentIds: readonly number[]): Promise<void> {
  if (!commentIds.length || !github?.listReviewThreads || !github.resolveReviewThread) return;
  const threads = await github.listReviewThreads(repo.owner, repo.name, prNumber).catch(() => []);
  for (const t of threads) {
    const root = t.comments[0]?.databaseId;
    if (!t.isResolved && root && commentIds.includes(root)) await github.resolveReviewThread(t.id).catch(() => null);
  }
}

async function critiqueReview(
  ctx: ActionCtx,
  reviewId: Id<"reviews">,
  plan: ReviewBudgetPlan,
  assertCurrent: () => Promise<void>,
): Promise<CritiqueStepSummary> {
  const now = nowFn();
  const runtime = getReviewRuntime();
  const context = await loadContext(ctx, reviewId);
  if (!context) throw new Error("review not found");
  if (context.review.status === "canceled") return emptyCritique(0, ["review canceled"]);
  // Deterministic drafts (secret scanner) arrive already graded `proven`: nothing for the verifier to judge.
  const drafts = (await ctx.runQuery(internal.reviews.draftFindings, { reviewId })).filter((d) => d.critiqueGrade === undefined);
  const previous = context.review.diffMode === "incremental" && context.review.priorReviewId
    ? (await ctx.runQuery(internal.reviews.publishInputs, { reviewId }))?.priorOpen.filter(f => f.reviewId === context.review.priorReviewId) ?? []
    : [];
  if (!drafts.length && !previous.length) return emptyCritique(0);

  const org = orgKeyOfShard(ctx.shard);
  const bucket = bucketOf(ctx);
  const record = await loadPrepareRecord(ctx, bucket, reviewId);
  const profile = profileOf(context, record);
  const models = requireModels(context, profile);
  // Near-duplicates (same place, same defect) are verified once; the others inherit the verdict.
  const { findings: distinct, duplicates } = dedupeFindings(drafts.map((d) => ({
    id: d._id as string, path: d.path, line: d.line, ...(d.endLine !== undefined ? { endLine: d.endLine } : {}),
    severity: d.severity, category: d.category, confidence: d.confidence, title: d.title,
    ...(d.groupKey !== undefined ? { groupKey: d.groupKey } : {}),
  })));
  const duplicateOf = new Map(duplicates.map((l) => [l.droppedId, l.keptId]));
  const byId = new Map(drafts.map((d) => [d._id as string, d]));

  // Cap distinct drafts verified per review so giant PRs don't explode into hundreds of verifier calls; keep the
  // highest-severity, highest-confidence drafts and cleanly dismiss the overflow without marking the review partial.
  const verificationCap = runtime.maxVerifiedDrafts ?? MAX_VERIFIED_DRAFTS;
  const { kept: toVerify, skipped: capped } = selectDraftsToVerify(distinct, verificationCap);
  const cappedIds = new Set(capped.map((d) => d.id));
  const selectedDrafts = toVerify.map(({ id }) => byId.get(id) as Doc<"findings">);

  // The critique holds one review-lane slot; its verifications never run more calls at once than the lane allows.
  // Start the stage clock once at admission using the capped draft count so preparation time counts against it.
  const concurrency = laneCapacity(models.critiqueEndpoint, now()).review;
  const budget = BudgetTracker.forStage(plan, now, verificationNeedMs(toVerify.length, concurrency));
  const diffFiles = filesByPath(await readDiffFiles(bucket, context.review.r2DiffKey));

  // Only exact replacements of a previously reported line (or of one line of a short reported range) in a directly
  // comparable delta are eligible. A new draft that re-reports the same defect keeps the earlier finding open: the
  // round would otherwise judge it twice, once as fixed and once as still there.
  const rechecks = previous.flatMap(f => {
    const file = diffFiles.get(f.path);
    if (!file || file.status !== "modified") return [];
    const replacement = replacementInRange(file, f.line, f.endLine ?? f.line);
    if (!replacement) return [];
    // Drafts sit on head lines; the finding was posted on the earlier revision's. Match either place, each on its own
    // (their union could span unrelated code when later commits moved lines).
    const repeatsAt = (line: number, endLine: number) => drafts.some(d => isRepeatOfPrior({
      id: d._id, path: d.path, line: d.line, ...(d.endLine !== undefined ? { endLine: d.endLine } : {}),
      severity: d.severity, category: d.category, confidence: d.confidence, title: d.title,
    }, { id: f._id as string, path: f.path, line, ...(endLine > line ? { endLine } : {}), severity: f.severity, category: f.category, confidence: f.confidence, title: f.title }));
    const repeated = repeatsAt(f.line, f.endLine ?? f.line) || repeatsAt(replacement.line, replacement.line);
    return repeated ? [] : [{ f, ...replacement }];
  }).slice(0, 3);
  if (!drafts.length && !rechecks.length) return emptyCritique(0);

  // What the reviewing stage recorded with each selected draft: its quoted code, evidence, source and part.
  const traceKeys = [...new Set(selectedDrafts.flatMap((d) => (d.r2EvidenceKey !== undefined ? [d.r2EvidenceKey] : [])))];
  const traces = new Map<string, StageTraceRecord | null>();
  await Promise.all(
    traceKeys.map(async (key) => {
      try {
        traces.set(key, await getJson<StageTraceRecord>(bucket, key));
      } catch {
        traces.set(key, null);
      }
    }),
  );

  // Head-side files and part inputs (R2 snapshot cache first, GitHub on a miss), bounded so a slow source never eats
  // the verification time.
  let source: SnapshotSource;
  let github: ReviewGitHub | null = null;
  try {
    github = await githubFor(ctx, context.repo);
    source = toSnapshotSource(github);
  } catch (error) {
    source = unavailableSource(describe(error));
  }
  const cache = new SnapshotCache({ bucket, github: source, owner: context.repo.owner, repo: context.repo.name });
  const excerptMs = Math.min(5_000, Math.max(500, budget.critiqueRemainingMs() / 4));
  const texts = new Map<string, string | null>();
  await Promise.all(
    [...new Set([...selectedDrafts.map(d => d.path), ...rechecks.map(r => r.f.path)])].map(async (path) => {
      const read = await withTimeout(cache.getText(record.pr.headSha, path), excerptMs);
      texts.set(path, read.ok ? read.value : null);
    }),
  );
  const drafted = new Map(selectedDrafts.map((d) => {
    const trace = d.r2EvidenceKey !== undefined ? traces.get(d.r2EvidenceKey) : undefined;
    return [d._id, trace?.outcome?.findings?.find((f) => f.path === d.path && f.line === d.line && f.title === d.title)] as const;
  }));
  const partIndexes = [...new Set([...drafted.values()].flatMap((f) => (f?.partIndex !== undefined ? [f.partIndex] : [])))];
  const packs = new Map<number, string>();
  await withTimeout(
    Promise.all(partIndexes.map(async (index) => {
      const input = await getJson<PartInputRecord>(bucket, partInputKey(org, reviewId, index)).catch(() => null);
      if (input?.context) packs.set(index, input.context);
    })),
    excerptMs,
  );

  const items: VerifyItem[] = toVerify.map(({ id }) => {
    const d = byId.get(id) as Doc<"findings">;
    const stage = drafted.get(d._id);
    const draft: VerifyItem["draft"] = {
      id: d._id,
      path: d.path,
      line: d.line,
      severity: d.severity,
      category: d.category,
      confidence: d.confidence,
      title: d.title,
      body: d.body,
    };
    if (d.endLine !== undefined) draft.endLine = d.endLine;
    if (d.suggestion !== undefined) draft.suggestion = d.suggestion;
    const quote = d.quote ?? (typeof stage?.quote === "string" ? stage.quote : undefined);
    if (quote !== undefined && quote.trim() !== "") draft.quote = quote;
    if (d.gateOutcome === "unanchored") draft.unanchored = true;
    if (stage?.evidence !== undefined) draft.evidence = stage.evidence;
    if (stage?.source !== undefined) draft.source = stage.source;
    if (stage?.partIndex !== undefined) draft.partIndex = stage.partIndex;
    const text = texts.get(d.path) ?? null;
    const symbol = enclosingSymbolExcerpt(text, d.path, d.line, d.endLine);
    const pack = stage?.partIndex !== undefined ? packs.get(stage.partIndex) : undefined;
    const symbolName = /^\S+ ([\w$]+)/.exec(symbol)?.[1];
    const contextText = pack ? contextExcerpt(pack, { path: d.path, ...(symbolName ? { symbol: symbolName } : {}) }) : "";
    return {
      draft,
      material: {
        hunk: hunkExcerpt(diffFiles.get(d.path), d.line, d.endLine, 12),
        surrounding: surroundingExcerpt(text, d.line, d.endLine),
        ...(symbol !== "" ? { symbol } : {}),
        ...(contextText !== "" ? { context: contextText } : {}),
      },
    };
  });

  let skippedRechecks = 0;
  for (const { f, line, content } of rechecks) {
    const text = texts.get(f.path);
    if (!text) {
      skippedRechecks++;
      continue;
    }
    const symbol = enclosingSymbolExcerpt(text, f.path, line, undefined);
    items.push({
      recheck: { originalLine: f.line, ...(f.endLine !== undefined ? { originalEndLine: f.endLine } : {}), line, content },
      draft: { id: f._id, path: f.path, line, severity: f.severity, category: f.category, confidence: f.confidence, title: f.title, body: f.body },
      material: {
        hunk: hunkExcerpt(diffFiles.get(f.path), line, undefined, 12),
        surrounding: surroundingExcerpt(text, line, undefined),
        ...(symbol !== "" ? { symbol } : {}),
      },
    });
  }
  const notices = [
    ...(cappedIds.size > 0
      ? [`verifier: capped at ${toVerify.length} of ${distinct.length} distinct draft(s) (${cappedIds.size} lower-priority draft(s) skipped)`]
      : []),
    ...(skippedRechecks
      ? [`Kept ${skippedRechecks} previous finding${skippedRechecks === 1 ? "" : "s"} open because the head file was unavailable.`]
      : []),
  ];
  if (!items.length && cappedIds.size === 0) return emptyCritique(0, notices);

  const outcome: VerificationOutcome = items.length > 0
    ? await runVerification(record.pr, items, {
      complete: completer(ctx, models.critiqueEndpoint, reviewId, context.allEndpoints ?? context.enabledEndpoints ?? []),
      budget,
      model: models.critique,
      ...(models.critiqueReasoning !== undefined ? { reasoningEffort: models.critiqueReasoning } : {}),
      rounds: profile.values["verify.rounds"],
      lookups: (calls) =>
        executeLookups(
          calls,
          {
            source: cache,
            headSha: record.pr.headSha,
            baseSha: record.pr.baseSha,
            priorityPaths: record.reviewedPaths,
            limits: { ...VERIFY_LOOKUP_LIMITS, ...runtime.lookupLimits },
          },
          now,
        ),
      concurrency,
      ...(runtime.maxOutputTokens !== undefined ? { maxOutputTokens: runtime.maxOutputTokens } : {}),
    })
    : { results: [], failedIds: [], notices: [], durationMs: 0 };
  outcome.notices.push(...notices);
  await assertCurrent();
  const results = new Map(outcome.results.map((r) => [r.findingId, r]));

  // A recheck closes a finding only when the verifier names an added line of this diff as the fix, and the replaced
  // line still reads as it did when the diff was taken.
  const fixed = rechecks.filter(({ f, line, content }) => {
    const answer = results.get(f._id)?.fixVerdict;
    if (answer?.verdict !== "fixed" || !answer.reason) return false;
    if (!answer.decidingLines.some((l) => isAddedLine(diffFiles, l.path, l.line))) return false;
    // Unified diffs are one-based. Only normalize CRLF, since indentation can be semantic.
    return content === texts.get(f.path)?.split(/\r?\n/)[line - 1];
  });
  const unproven = rechecks.filter(({ f }) => results.get(f._id)?.fixVerdict?.verdict === "fixed" && !fixed.some((x) => x.f._id === f._id)).length;
  if (unproven) outcome.notices.push(`verifier: ${unproven} claimed fix(es) kept open: no added line of this diff was named as the fix`);
  if (fixed.length) {
    const { owner, name } = context.repo;
    const pr = await github?.getPullRequest(owner, name, context.review.prNumber).catch(() => null);
    if (pr?.state === "open" && pr.head.sha === context.review.headSha && pr.base.sha === context.review.baseSha) {
      const closed = await ctx.runMutation(internal.reviews.resolveRechecked, { reviewId, ids: fixed.map(r => r.f._id) });
      await resolveThreads(github, context.repo, context.review.prNumber, closed);
    }
  }

  const policy: VerificationPolicy = {
    ...DEFAULT_VERIFICATION_POLICY,
    inline: profile.values["verify.inline"],
    likelyMinConfidence: profile.values["verify.min_confidence"],
    ...runtime.verificationPolicy,
  };
  const absentClaims = drafts.map(d => missingPaths(d.title + "\n" + d.body));
  const tree = absentClaims.some(paths => paths.length) ? await withTimeout(cache.getTree(record.pr.headSha), excerptMs) : null;
  const present = new Set(tree?.ok ? tree.value.files.map(file => file.path) : []);
  const failed = new Set(outcome.failedIds);
  const decisions = drafts.map((d, index) => {
    const claims = absentClaims[index] ?? [];
    const disproved = claims.some(path => present.has(path));
    const keeper = duplicateOf.get(d._id);
    if (!disproved && cappedIds.has(keeper ?? d._id)) {
      return {
        findingId: d._id,
        deferred: false as const,
        decision: { disposition: "drop" as const, grade: "dismissed" as const, severity: d.severity, why: "budget_capped" as const },
        ...(keeper !== undefined ? { duplicateOf: keeper } : {}),
        explanation: `Skipped: exceeded per-review verification cap (${toVerify.length})`,
        verifier: undefined,
        noVerdict: false,
      };
    }
    const unknown = claims.length > 0 && !disproved && (!tree?.ok || tree.value.truncated);
    if (unknown) {
      // Leave the draft as a draft. Publication excludes it and reports partial coverage.
      return { findingId: d._id, deferred: true as const, explanation: "Incomplete head tree; file absence unverified" };
    }
    const result = results.get(keeper ?? d._id);
    const answer = result?.verdict;
    const rubric = disproved
      ? { verdict: "refuted" as const, reachable: false, introducedByPr: false, actionable: false }
      : answer
        ? { ...answer, decidesInChange: answer.decidingLines.some((l) => isAddedLine(diffFiles, l.path, l.line)) }
        : null;
    const decision = decideVerification({ ...d, unanchored: d.gateOutcome === "unanchored" }, rubric, policy);
    return {
      findingId: d._id,
      deferred: false as const,
      decision,
      ...(keeper !== undefined ? { duplicateOf: keeper } : {}),
      explanation: disproved ? "The head tree contains the cited file" : result?.verdict?.reason,
      verifier: rowVerifier(result, keeper),
      noVerdict: !disproved && failed.has(keeper ?? d._id),
    };
  });
  const decided = decisions.filter((r) => !r.deferred);
  const deferred = decisions.length - decided.length;
  if (deferred) outcome.notices.push(`Withheld ${deferred} draft${deferred === 1 ? "" : "s"} because the head tree could not confirm file absence. Run @prunae review to retry.`);
  await ctx.runMutation(internal.reviews.recordCritique, {
    reviewId,
    results: decided.map((r) => ({
      findingId: r.findingId,
      keep: r.decision.disposition === "post",
      critiqueGrade: r.decision.grade,
      severity: r.decision.severity,
      ...(r.verifier !== undefined ? { verifier: r.verifier } : {}),
    })),
  });

  try {
    await putJson(bucket, `${traceBase(org, reviewId)}/critique.json`, {
      version: 2,
      reviewId,
      policy,
      rounds: profile.values["verify.rounds"],
      decisions: decisions.map((r) => (r.deferred ? r : { ...r, reason: r.explanation })),
      outcome: { verifications: outcome.results, ungradedIds: [...decided.filter((r) => r.noVerdict).map((r) => r.findingId), ...decisions.filter((r) => r.deferred).map((r) => r.findingId)], notices: outcome.notices, durationMs: outcome.durationMs },
    });
  } catch (error) {
    outcome.notices.push(`critique trace not archived: ${describe(error)}`);
  }

  const draftOf = (id: Id<"findings">) => byId.get(id) as Doc<"findings">;
  const forHuman: NeedsHumanLook[] = decided
    .filter((r) => r.decision.disposition === "human_look" && (r.decision.severity === "critical" || r.decision.severity === "high"))
    .slice(0, MAX_SUMMARY_LISTED)
    .map((r) => summaryRow(draftOf(r.findingId), r.decision.severity) as NeedsHumanLook);
  const preExisting = decided
    .filter((r) => r.decision.disposition === "pre_existing" && r.duplicateOf === undefined)
    .slice(0, MAX_SUMMARY_LISTED)
    .map((r) => summaryRow(draftOf(r.findingId), r.decision.severity));
  const findingTasks = outcome.results.filter((r) => r.kind === "finding");
  const noVerdict = decided.filter((r) => r.noVerdict).length;
  return {
    ...(forHuman.length > 0 ? { needsHumanLook: forHuman } : {}),
    ...(preExisting.length > 0 ? { preExisting } : {}),
    drafts: drafts.length,
    graded: decided.filter((r) => !r.noVerdict && r.decision.why !== "budget_capped").length,
    confirmed: decided.filter((r) => r.decision.why === "confirmed" || r.decision.why === "pre_existing").length,
    dismissed: decided.filter((r) => r.decision.grade === "dismissed").length,
    filtered: decided.filter((r) => r.decision.disposition !== "post" && r.decision.grade !== "dismissed").length,
    kept: decided.filter((r) => r.decision.disposition === "post").length,
    ungraded: noVerdict + deferred,
    batches: findingTasks.length,
    timedOutBatches: findingTasks.filter((r) => r.status === "skipped" || r.code === "timeout" || r.code === "budget").length,
    failedBatches: findingTasks.filter((r) => r.status === "failed" && r.code !== "timeout" && r.code !== "budget").length,
    notices: outcome.notices,
  };
}

export const critique = internalAction({
  args: { reviewId: v.id("reviews"), plan: vPlan, run: v.optional(vStageRun) },
  handler: (ctx, { reviewId, plan, run }): Promise<CritiqueStepSummary> => whileAlive(ctx, run, async (assertCurrent) => {
    try {
      return await critiqueReview(ctx, reviewId, plan, assertCurrent);
    } catch (error) {
      // Critique never sinks a review: publication withholds ungraded drafts.
      let drafts = 0;
      try {
        drafts = (await ctx.runQuery(internal.reviews.draftFindings, { reviewId })).length;
      } catch {
        // keep 0
      }
      return emptyCritique(drafts, [`verifier did not run: ${describe(error)}`]);
    }
  }),
});

// ---------------------------------------------------------------------------------------------------------------
// Stage 4: publishing
// ---------------------------------------------------------------------------------------------------------------

export interface PublishStepSummary {
  checks?: PremergeSummary;
  canceled: boolean;
  verdict: Verdict;
  findingsPosted: number;
  inlineComments: number;
  reviewPosted: boolean;
  githubReviewId?: number;
  checkRun: "updated" | "none" | "error";
  error?: string;
  warnings: string[];
}

type Verdict = Publication["verdict"]["verdict"];

interface ArchivedTrace {
  diagnostics?: ReviewDiagnostics;
  parts?: ({ outcome?: { summary?: string; path?: string } } | { missing: true })[];
  sidePasses?: ({ kind?: string; status?: string; summary?: string } | { missing: true })[];
}

/** A short walkthrough: the whole-PR pass summary, else the parts' summaries (neutral sentences only). */
function walkthroughOf(trace: ArchivedTrace | null): string | undefined {
  if (!trace) return undefined;
  const system = (trace.sidePasses ?? []).find(
    (p): p is { kind?: string; status?: string; summary?: string } => "kind" in p && p.kind === "system_pass" && p.status === "completed",
  );
  const pick = (text: string) => (text.length > 700 ? `${text.slice(0, 699)}…` : text);
  // Model summaries are published even when critique drops the findings they mention: keep neutral sentences only.
  const whole = neutralSummary(system?.summary ?? "");
  if (whole !== "") return pick(whole);
  const parts = (trace.parts ?? [])
    .map((p) => ("outcome" in p ? neutralSummary(p.outcome?.summary ?? "") : ""))
    .filter((t) => t !== "");
  if (parts.length === 0) return undefined;
  return pick(parts.slice(0, 3).join(" "));
}

function errorStatus(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : null;
}

const APPROVAL_PENDING = "\n\nApproval pending. Required checks are still running; Prunae approves this revision if they pass within an hour.";
const APPROVAL_WITHHELD = "\n\nApproval withheld. Required checks, review state or the current revision could not be confirmed.";

async function publishReview(ctx: ActionCtx, reviewId: Id<"reviews">, critiqued: CritiqueStepSummary): Promise<PublishStepSummary> {
  const runtime = getReviewRuntime();
  const now = nowFn();
  const org = orgKeyOfShard(ctx.shard);
  const context = await loadContext(ctx, reviewId);
  const inputs = await ctx.runQuery(internal.reviews.publishInputs, { reviewId });
  if (!context || !inputs) throw new Error("review not found");
  const { review, repo } = context;
  const base = { inlineComments: 0, reviewPosted: false, checkRun: "none" as const, warnings: [] as string[] };
  if (review.status === "canceled") return { ...base, canceled: true, verdict: "partial", findingsPosted: 0 };

  const bucket = bucketOf(ctx);
  const warnings: string[] = [];
  const files = await readDiffFiles(bucket, review.r2DiffKey);
  const trace = review.r2TraceKey !== undefined ? await getJson<ArchivedTrace>(bucket, review.r2TraceKey).catch(() => null) : null;
  const prepared = await getJson<PrepareRecord>(bucket, prepareTraceKey(org, reviewId)).catch(() => null);

  const failedFiles = new Set(inputs.parts.filter((p) => p.status === "failed").flatMap((p) => p.files));
  for (const path of prepared?.coverage?.missing ?? []) failedFiles.add(path);
  const unknown = !prepared || prepared.coverage?.unknown;
  const quotaFailures = trace?.diagnostics?.fallbacks?.partsFailed.quota_exhausted ?? 0;
  let quotaRetryAt: number | undefined;
  if (quotaFailures && failedFiles.size && !unknown && !critiqued.ungraded && !review.resumeFrom &&
      (review.trigger === "opened" || review.trigger === "synchronize") && repo.autoReview && context.endpoint) {
    quotaRetryAt = quotaRecoveryAt(configuredReviewEndpoint(context), context.allEndpoints, now());
  }
  if (!unknown && failedFiles.size && !critiqued.ungraded) {
    await putJson(bucket, `${traceBase(org, reviewId)}/pending.json`, [...failedFiles]);
  }
  const findings: PublishFinding[] = inputs.findings.filter((f) => f.critiqueGrade !== undefined).map((f) => {
    const out: PublishFinding = {
      id: f._id,
      path: f.path,
      line: f.line,
      severity: f.severity,
      category: f.category,
      confidence: f.confidence,
      title: f.title,
      body: f.body,
    };
    if (f.endLine !== undefined) out.endLine = f.endLine;
    if (f.suggestion !== undefined) out.suggestion = f.suggestion;
    if (f.critiqueGrade !== undefined) out.critiqueGrade = f.critiqueGrade;
    if (f.groupKey !== undefined) out.groupKey = f.groupKey;
    return out;
  });
  const priorOpen: PriorOpenFinding[] = inputs.priorOpen.map((f) => {
    const out: PriorOpenFinding = {
      id: f._id,
      path: f.path,
      line: f.line,
      severity: f.severity,
      category: f.category,
      confidence: f.confidence,
      title: f.title,
      body: f.body,
    };
    if (f.endLine !== undefined) out.endLine = f.endLine;
    if (f.critiqueGrade !== undefined) out.critiqueGrade = f.critiqueGrade;
    if (f.groupKey !== undefined) out.groupKey = f.groupKey;
    if (f.suggestion !== undefined) out.suggestion = f.suggestion;
    if (f.githubCommentId !== undefined) out.threaded = true;
    return out;
  });
  const profile = profileOf(context, prepared);
  const reused = trace?.parts?.filter(p => "outcome" in p && p.outcome?.path === "reused").length ?? 0;
  const walkthrough = walkthroughOf(trace);
  const filesExcluded = prepared?.excluded.length ?? 0;
  const reviewedPaths = new Set(prepared?.reviewedPaths ?? []);
  const reviewedFiles = files.filter((f) => reviewedPaths.has(diffFilePath(f)));
  const blastRadius = reviewedFiles.length >= 2 ? renderBlastRadiusWalkthrough(reviewedFiles, { imports: prepared?.imports ?? {} }) : "";
  // The whole diff at this head, when this round reviewed only a part of it.
  const pullFiles = prepared?.incremental && prepared.pullDiff ? await readDiffFiles(bucket, prepared.pullDiff.key) : undefined;
  // A resumed round reads only the files the first one could not: what that one left to a human still stands.
  const resumed = review.resumeFrom && prepared?.coverage?.carried
    ? await getJson<{ needsHumanLook?: NeedsHumanLook[] }>(bucket, `${traceBase(org, review.resumeFrom)}/publish.json`).catch(() => null)
    : undefined;
  const needsHumanLook = [...(critiqued.needsHumanLook ?? []), ...(resumed?.needsHumanLook ?? []).filter((f) => !reviewedPaths.has(f.path))];
  const publication = planPublication({
    incomplete: !!unknown || (resumed !== undefined && !resumed?.needsHumanLook) || critiqued.ungraded > 0 || findings.length !== inputs.findings.length,
    findings,
    files,
    ...(pullFiles ? { pullFiles } : {}),
    priorOpen,
    ...(needsHumanLook.length > 0 ? { needsHumanLook } : {}),
    ...(critiqued.preExisting?.length ? { preExisting: critiqued.preExisting } : {}),
    ...(blastRadius !== "" ? { blastRadius } : {}),
    ...(prepared?.incremental ? { incremental: prepared.incremental } : {}),
    filesChanged: review.filesChanged,
    filesReviewed: review.filesReviewed,
    filesSkipped: review.filesSkipped,
    filesExcluded,
    skippedFiles: [...failedFiles].sort(),
    ...(walkthrough !== undefined ? { walkthrough } : {}),
    diagnostics: [
      formatProfileLine(profile),
      ...(prepared?.diffSource === "files" ? ["Large PR reviewed from GitHub file pages. Missing or truncated patches count as skipped."] : []),
      ...profile.warnings.map((w) => `review profile: ${w}`),
      ...(reused ? [`${reused} clean part(s) reused after checking the diff and context. Checks ran for this commit.`] : []),
      ...(unknown ? ["GitHub file coverage could not be confirmed. Run @prunae review."] : []),
      ...(quotaFailures ? [quotaRetryAt
        ? "Model quota exhausted. One retry is scheduled after " + new Date(quotaRetryAt).toISOString() + " if this revision is still current."
        : "Model quota exhausted. Check endpoint credits and fallback availability."] : []),
      ...(!unknown && failedFiles.size ? ["Run @prunae review-rest to retry incomplete coverage."] : []),
      ...(prepared?.coverage?.carried ? [`${prepared.coverage.carried} file(s) already reviewed at this revision.`] : []),
      ...(files.some((file) => /(^|\/)(AGENTS\.md|REVIEW\.md|\.prunae\.ya?ml)$/.test(diffFilePath(file)))
        ? ["Policy changes apply after merge. This review uses instructions from the PR base."] : []),
      ...diagnosticNotes(trace?.diagnostics ?? null, {
      critiqueNotices: critiqued.notices,
      critique: {
        graded: critiqued.graded,
        dismissed: critiqued.dismissed,
        filtered: critiqued.filtered,
        ...(critiqued.confirmed !== undefined ? { confirmed: critiqued.confirmed } : {}),
      },
    })],
    maxInlineComments: runtime.maxInlineComments ?? profile.values["comments.max_inline"],
    minInlineSeverity: profile.values["comments.min_severity"],
    nits: profile.values["comments.nits"],
  });
  if (publication.duplicates.length > 0) warnings.push(`${publication.duplicates.length} duplicate draft(s) merged`);
  if (publication.repeats.length > 0) warnings.push(`${publication.repeats.length} finding(s) already open from an earlier round not re-posted`);

  let github: ReviewGitHub | null = null;
  try {
    github = await githubFor(ctx, repo);
  } catch (error) {
    warnings.push(`GitHub unavailable: ${describe(error)}`);
  }

  let checks: PremergeSummary;
  try {
    checks = await runPremergeChecks(ctx, reviewId, publication.verdict.verdict);
  } catch (error) {
    checks = { status: "failed", error: describe(error) };
  }
  // Drafts withheld without a grade mean the review is unverified: never an approval.
  if (publication.event === "APPROVE" && critiqued.ungraded > 0) {
    publication.event = "COMMENT";
  }
  let approveLater = false;
  let approvalWithheld = false;
  if (publication.event === "APPROVE") {
    const passed = (checks.status === "completed" && checks.decision === "pass") ||
      (checks.status === "skipped" && checks.reason === "nothing_to_check");
    const state = passed ? await github?.approvalState?.(repo.owner, repo.name, review.prNumber,
      review.baseSha, review.headSha, review.githubCheckRunId).catch(() => undefined) : undefined;
    if (state !== "ready") {
      publication.event = "COMMENT";
      approveLater = state === "pending";
      approvalWithheld = passed;
      const notice = approveLater ? APPROVAL_PENDING : APPROVAL_WITHHELD;
      publication.body += notice;
      publication.fallbackBody += notice;
      publication.checkRun.summary += notice;
    }
  }
  if ((await loadContext(ctx, reviewId))?.review.status === "canceled") {
    return { ...base, canceled: true, verdict: "partial", findingsPosted: 0 };
  }
  // Review: inline comments first; if GitHub rejects them (a line moved, a self-review event), everything folds into
  // the summary and the review is posted as a plain comment.
  let githubReviewId: number | undefined;
  let postedWithComments = false;
  let approved = false;
  let publishError: string | undefined;
  if (github?.submitPullRequestReview) {
    const attempts: { event: Publication["event"]; body: string; withComments: boolean }[] = [];
    if (publication.comments.length > 0) attempts.push({ event: publication.event, body: publication.body, withComments: true });
    else attempts.push({ event: publication.event, body: publication.body, withComments: false });
    if (publication.comments.length > 0 || publication.event !== "COMMENT") {
      attempts.push({ event: "COMMENT", body: publication.fallbackBody, withComments: false });
    }
    for (const attempt of attempts) {
      try {
        const posted = await github.submitPullRequestReview(repo.owner, repo.name, review.prNumber, {
          event: attempt.event,
          body: attempt.body,
          commitId: review.headSha,
          ...(attempt.withComments ? { comments: toReviewComments(publication.comments) } : {}),
        });
        githubReviewId = posted.id;
        postedWithComments = attempt.withComments;
        approved = attempt.event === "APPROVE";
        publishError = undefined;
        break;
      } catch (error) {
        publishError = describe(error);
        warnings.push(`review ${attempt.withComments ? "with inline comments" : attempt.event} rejected: ${publishError}`);
        const status = errorStatus(error);
        // Only a rejected payload is worth a simpler retry; auth/network failures would fail the same way.
        if (status !== null && status !== 0 && status !== 422 && status !== 400) break;
      }
    }
  } else if (github) {
    publishError = "the GitHub adapter cannot submit reviews";
    warnings.push(publishError);
  } else {
    publishError = "GitHub unavailable";
  }
  const reviewPosted = githubReviewId !== undefined;

  // GitHub keeps an earlier request for changes in force after a comment, so with only low findings left Prunae
  // withdraws its own. From `medium` up it stands.
  if (reviewPosted && publication.withdrawRequest && github?.withdrawChangeRequests) {
    try {
      await github.withdrawChangeRequests(repo.owner, repo.name, review.prNumber, review.headSha,
        `Only low-severity findings are still open at ${review.headSha.slice(0, 7)}, so Prunae no longer requests changes.`);
    } catch (error) {
      warnings.push(`earlier request for changes not withdrawn: ${describe(error)}`);
    }
  }

  // Comment ids, so replies in a thread route back to the finding (`findPostedFinding`).
  const commentIds = new Map<string, number>();
  if (reviewPosted && postedWithComments && github?.listPullRequestReviewComments) {
    try {
      const listed = await github.listPullRequestReviewComments(repo.owner, repo.name, review.prNumber, githubReviewId as number);
      matchCommentIds(publication.comments, listed).forEach((id, i) => {
        const comment = publication.comments[i];
        if (id === undefined || !comment) return;
        for (const findingId of comment.findingIds) commentIds.set(findingId, id);
      });
    } catch (error) {
      warnings.push(`review comment ids not read: ${describe(error)}`);
    }
  }

  // Check run: completed with the verdict, coverage and annotations.
  let checkRun: PublishStepSummary["checkRun"] = "none";
  if (review.githubCheckRunId !== undefined && github?.updateCheckRun) {
    try {
      const summary = reviewPosted
        ? publication.checkRun.summary
        // Nothing looks at the checks again for a review that is not on the pull request.
        : `${publication.checkRun.summary.replace(APPROVAL_PENDING, APPROVAL_WITHHELD)}\n\n> [!CAUTION]\n> The review could not be posted to the pull request: ${publishError ?? "unknown error"}`;
      await github.updateCheckRun(repo.owner, repo.name, review.githubCheckRunId, {
        status: "completed",
        conclusion: reviewPosted ? publication.checkRun.conclusion : "failure",
        completedAt: new Date(now()).toISOString(),
        output: { title: reviewPosted ? publication.checkRun.title : "Review could not be posted", summary: redactText(summary), annotations: publication.checkRun.annotations },
      });
      checkRun = "updated";
    } catch (error) {
      checkRun = "error";
      warnings.push(`check run not finalized: ${describe(error)}`);
    }
  }

  if (publication.deletedPriorIds.length > 0) {
    const closed = await ctx.runMutation(internal.reviews.resolveDeleted, { reviewId, ids: publication.deletedPriorIds as Id<"findings">[] });
    await resolveThreads(github, repo, review.prNumber, closed);
  }

  const inlineIds = new Set(postedWithComments ? publication.comments.flatMap(c => c.findingIds) : []);
  const { findingsPosted } = await ctx.runMutation(internal.reviews.recordPublication, {
    reviewId,
    verdict: publication.verdict.verdict,
    ...(reviewPosted && quotaRetryAt !== undefined ? { quotaRetryAt } : {}),
    ...(githubReviewId !== undefined ? { githubReviewId, approveLater, approvalWithheld, approved } : {}),
    updates: publication.updates.map((u) => {
      const commentId = commentIds.get(u.findingId);
      const status = u.status === "dismissed" || reviewPosted ? u.status : undefined;
      return {
        findingId: u.findingId as Id<"findings">,
        groupKey: u.groupKey,
        ...(status === "posted" ? { publication: inlineIds.has(u.findingId) ? "inline" as const : "summary" as const } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(commentId !== undefined ? { githubCommentId: commentId } : {}),
      };
    }),
    ...(reviewPosted ? { raised: publication.raised.map((r) => ({ findingId: r.priorId as Id<"findings">, severity: r.severity })) } : {}),
  });

  try {
    await putJson(bucket, `${traceBase(org, reviewId)}/publish.json`, {
      version: 1,
      reviewId,
      verdict: publication.verdict,
      event: publication.event,
      counts: publication.counts,
      duplicates: publication.duplicates,
      repeats: publication.repeats,
      raised: publication.raised,
      needsHumanLook,
      body: publication.body,
      comments: publication.comments.map((c) => ({ ...c, githubCommentId: commentIds.get(c.primaryId) })),
      githubReviewId,
      postedWithComments,
      checkRun,
      warnings,
    });
  } catch (error) {
    warnings.push(`publish trace not archived: ${describe(error)}`);
  }

  const result: PublishStepSummary = {
    checks,
    canceled: false,
    verdict: publication.verdict.verdict,
    findingsPosted,
    inlineComments: postedWithComments ? publication.comments.length : 0,
    reviewPosted,
    checkRun,
    warnings: warnings.map((w) => w.slice(0, 500)),
  };
  if (githubReviewId !== undefined) result.githubReviewId = githubReviewId;
  if (!reviewPosted && publishError !== undefined) result.error = publishError.slice(0, 1_000);
  return result;
}

export const publish = internalAction({
  args: { reviewId: v.id("reviews"), critique: vCritiqueSummary },
  handler: (ctx, { reviewId, critique: critiqued }): Promise<PublishStepSummary> => publishReview(ctx, reviewId, critiqued),
});

/** Stages 3 and 4. A failed critique step withholds ungraded drafts; a failed publish step fails the review. */
async function afterReviewing(
  step: WorkflowStep,
  reviewId: Id<"reviews">,
  plan: ReviewBudgetPlan,
  reviewed: ReviewingResult,
): Promise<ReviewWorkflowResult> {
  // Evidence gates (ember/gates.ts): deterministic checks between the drafts and critique. Never fails the review.
  // `gates.run` reports its own failures as notices; this only catches the step itself failing (e.g. infrastructure).
  await step.runAction(internal.gates.run, { reviewId }, { name: "gates" }).catch((error: unknown) => {
    console.error(`prunae: evidence gates step of review ${reviewId} failed, drafts go to critique ungated: ${describe(error)}`);
    return null;
  });
  await step.runMutation(internal.reviews.markStatus, { reviewId, status: "critiquing" });
  let critiqued: CritiqueStepSummary;
  try {
    critiqued = await runLaneStage<CritiqueStepSummary>(step, reviewId, { kind: "critique" }, plan, () =>
      step.runAction(internal.reviewPipeline.critique, { reviewId, plan }, { name: "critique" }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    critiqued = emptyCritique(reviewed.findingsDrafted, [`verifier step failed: ${message}`.slice(0, 500)]);
  }

  await step.runMutation(internal.reviews.markStatus, { reviewId, status: "publishing" });
  let published: PublishStepSummary;
  try {
    published = await step.runAction(internal.reviewPipeline.publish, { reviewId, critique: critiqued }, { name: "publish" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await step.runMutation(internal.reviews.markStatus, { reviewId, status: "failed", error: `publish_failed: ${message}` });
    return { status: "failed", code: "publish_failed", error: message };
  }
  if (published.canceled) return { status: "canceled" };

  const checks = published.checks;
  await step.runMutation(internal.reviews.markStatus, {
    reviewId,
    status: "completed",
    verdict: published.verdict,
    ...(published.error !== undefined ? { error: `publish: ${published.error}` } : {}),
  });
  // `review.completed` / `finding.critical` outbound webhooks (queued in the mutation's transaction).
  let webhooks: { events: string[]; deliveries: number } | undefined;
  try {
    webhooks = await step.runMutation(internal.outboundWebhooks.emitReviewCompleted, { reviewId });
  } catch (error) {
    console.error(`prunae: outbound webhooks of review ${reviewId} not queued: ${error instanceof Error ? error.message : String(error)}`);
  }
  return {
    status: "completed",
    partial: published.verdict === "partial",
    reviewed,
    verdict: published.verdict,
    findingsPosted: published.findingsPosted,
    critique: critiqued,
    ...(checks ? { checks } : {}),
    ...(webhooks !== undefined ? { webhooks } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------------------------------------------

export type ReviewWorkflowResult =
  | {
      status: "completed";
      partial: boolean;
      reviewed: ReviewingResult | null;
      verdict?: Verdict;
      findingsPosted?: number;
      critique?: CritiqueStepSummary;
      checks?: PremergeSummary;
      webhooks?: { events: string[]; deliveries: number };
    }
  | { status: "failed"; code: string; error: string }
  | { status: "canceled" };

// ---------------------------------------------------------------------------------------------------------------
// The review lane: each LLM stage is one `components.llmPool` item the workflow awaits
// ---------------------------------------------------------------------------------------------------------------

const vLaneStage = v.union(
  v.object({ kind: v.literal("part"), partIndex: v.number() }),
  v.object({ kind: v.literal("side_pass"), pass: vSidePassKind }),
  v.object({ kind: v.literal("critique") }),
);
type LaneStage = Infer<typeof vLaneStage>;

function laneStageLabel(stage: LaneStage): string {
  return stage.kind === "part" ? `part-${stage.partIndex}` : stage.kind === "side_pass" ? stage.pass : "critique";
}

export type StageTicket = { enqueued: true; workId: string; event: string; runId?: Id<"stageRuns"> } | { enqueued: false; reason: string };

/** The endpoint whose lane a stage waits in: its role's, the repository's, or the default. */
function stageEndpoint(ctx: MutationCtx, repo: Doc<"repositories">, stage: LaneStage): Doc<"llmEndpoints"> | null {
  const roles = ctx.db.query("orgSettings").first()?.modelRoles ?? [];
  const assigned = (role: string) => {
    const id = roles.find(r => r.role === role)?.endpointId;
    const endpoint = id ? ctx.db.get(id) : null;
    return endpoint?.enabled ? endpoint : null;
  };
  return (stage.kind === "critique" ? assigned("critique") : null) ??
    (!repo.endpointId ? assigned("review") : null) ?? pipelineEndpoint(ctx, repo) ?? null;
}

/** Puts one attempt of a stage on the lane and starts its watch. */
function startStage(ctx: MutationCtx, runId: Id<"stageRuns">, endpoint: Doc<"llmEndpoints">, stage: LaneStage, plan: ReviewBudgetPlan): string {
  const { reviewId, workflowId, event, attempt } = ctx.db.get(runId)!;
  const run = { runId, attempt };
  const item = {
    endpointId: endpoint._id,
    lane: "review" as const,
    onComplete: internal.reviewPipeline.stageSettled,
    context: { workflowId, event, ...run },
  };
  const { workId } =
    stage.kind === "part"
      ? enqueueLaneAction(ctx, { ...item, stage: "review_part", fn: internal.reviewPipeline.reviewPart, args: { reviewId, partIndex: stage.partIndex, plan, run } })
      : stage.kind === "side_pass"
        ? enqueueLaneAction(ctx, { ...item, stage: stage.pass, fn: internal.reviewPipeline.sidePass, args: { reviewId, kind: stage.pass, plan, run } })
        : enqueueLaneAction(ctx, { ...item, stage: "critique", fn: internal.reviewPipeline.critique, args: { reviewId, plan, run } });
  ctx.db.patch(runId, { workId });
  ctx.scheduler.runAfter(stageSilentMs(), internal.reviewPipeline.watchStage, { ...run, stage, plan });
  return workId;
}

const stageSilentMs = () => getReviewRuntime().stageWatch?.silentMs ?? STAGE_SILENT_MS;

/**
 * Enqueues one LLM stage of a review on `llmPool`'s `review` lane (atomic with the workflow's journal entry). Its
 * result comes back to the workflow as the event `ticket.event` (`stageSettled`).
 */
export const enqueueStage = internalMutation({
  args: { reviewId: v.id("reviews"), workflowId: v.string(), stage: vLaneStage, plan: vPlan },
  handler: (ctx, { reviewId, workflowId, stage, plan }): StageTicket => {
    const review = ctx.db.get(reviewId);
    const repo = review ? ctx.db.get(review.repoId) : null;
    if (!review || !repo) return { enqueued: false, reason: "review or repository not found" };
    const endpoint = stageEndpoint(ctx, repo, stage);
    if (!endpoint) return { enqueued: false, reason: "no enabled LLM endpoint" };
    const event = `llm:${laneStageLabel(stage)}`;
    const runId = ctx.db.insert("stageRuns", { reviewId, workflowId, event, workId: "", attempt: 1 });
    return { enqueued: true, workId: startStage(ctx, runId, endpoint, stage, plan), event, runId };
  },
});

/** A running stage's report that its invocation is alive. False when the attempt was replaced or is over. */
export const stageAlive = internalMutation({
  args: { runId: v.id("stageRuns"), attempt: v.number() },
  handler: (ctx, { runId, attempt }): boolean => {
    if (ctx.db.get(runId)?.attempt !== attempt) return false;
    ctx.db.patch(runId, { aliveAt: ctx.now });
    return true;
  },
});

/**
 * The invocation that runs a stage can be killed (CPU limit, eviction) with nothing left to report it: the queue only
 * gives its job back after 15 minutes, longer than the workflow waits, and the review ended partial. When a started
 * stage goes silent, this puts it on the lane again, once; a second silence fails the stage at once. The killed item
 * keeps its slot until its lease ends and then finishes as canceled, without running.
 */
export const watchStage = internalMutation({
  args: { runId: v.id("stageRuns"), attempt: v.number(), stage: vLaneStage, plan: vPlan },
  handler: (ctx, args) => {
    const { runId, attempt, stage, plan } = args;
    const run = ctx.db.get(runId);
    if (!run || run.attempt !== attempt) return null;
    const review = ctx.db.get(run.reviewId);
    const state = laneItemState(ctx, run.workId);
    if (state === "over" || !review || !ACTIVE_REVIEW_STATUSES.includes(review.status)) {
      // The row goes first: what the item still reports is then ignored.
      ctx.db.delete(runId);
      cancelLaneItem(ctx, run.workId);
      return null;
    }
    const again = (ms: number) => {
      ctx.scheduler.runAfter(ms, internal.reviewPipeline.watchStage, args);
      return null;
    };
    if (state === "pending") return again(stageSilentMs());
    if (run.aliveAt === undefined) {
      // Handed to the queue but not heard from yet: its silence counts from now.
      ctx.db.patch(runId, { aliveAt: ctx.now });
      return again(stageSilentMs());
    }
    const left = run.aliveAt + stageSilentMs() - ctx.now;
    if (left > 0) return again(left);

    const label = laneStageLabel(stage);
    const repo = ctx.db.get(review.repoId);
    const endpoint = attempt < STAGE_MAX_ATTEMPTS && repo ? stageEndpoint(ctx, repo, stage) : null;
    if (endpoint) {
      console.warn(`prunae: ${label} of review ${run.reviewId} went silent; running it again`);
      ctx.db.patch(runId, { attempt: attempt + 1, aliveAt: undefined });
      cancelLaneItem(ctx, run.workId);
      startStage(ctx, runId, endpoint, stage, plan);
    } else {
      console.error(`prunae: ${label} of review ${run.reviewId} went silent on attempt ${attempt}; giving up`);
      ctx.db.delete(runId);
      cancelLaneItem(ctx, run.workId);
      deliverStage(ctx, run.workflowId, run.event, { kind: "failed", error: `${label} stopped responding (${attempt} attempts)` });
    }
    return null;
  },
});

function deliverStage(ctx: MutationCtx, workflowId: string, event: string, result: WorkResult): void {
  try {
    // False when the workflow is no longer running (a superseded review was canceled): nothing waits for it.
    workflow.sendEvent(ctx, workflowId, event, result);
  } catch (error) {
    console.error(`prunae: ${event} of workflow ${workflowId} not delivered: ${describe(error)}`);
  }
}

/** `onComplete` of a stage item (forwarded by `llm:completionSettled`): hands its result to the waiting workflow. */
export const stageSettled = internalMutation({
  args: vOnCompleteArgs,
  handler: (ctx, { context, result }) => {
    const { workflowId, event, runId, attempt } = (context ?? {}) as {
      workflowId?: string; event?: string; runId?: Id<"stageRuns">; attempt?: number;
    };
    if (typeof workflowId !== "string" || typeof event !== "string") return null;
    if (runId !== undefined) {
      // An attempt that was replaced or given up on has nothing to say.
      if (ctx.db.get(runId)?.attempt !== attempt) return null;
      ctx.db.delete(runId);
    }
    deliverStage(ctx, workflowId, event, result);
    return null;
  },
});

/** The workflow stopped waiting for a stage (its wait timed out): the queued or running item is cancelled. */
export const cancelStage = internalMutation({
  args: { workId: v.string(), runId: v.optional(v.id("stageRuns")) },
  handler: (ctx, { workId, runId }) => {
    const run = runId ? ctx.db.get(runId) : null;
    if (run) ctx.db.delete(run._id);
    return cancelLaneItem(ctx, run?.workId ?? workId);
  },
});

/**
 * Runs one LLM stage on the review lane and returns its action's result: enqueue (a mutation step), then wait for the
 * settle event. A failed or cancelled item rejects, as a failed step would. `direct` runs it as a plain action step
 * when it cannot be enqueued (no enabled endpoint: the stage fails on its own, with the setup error).
 */
async function runLaneStage<R>(
  step: WorkflowStep,
  reviewId: Id<"reviews">,
  stage: LaneStage,
  plan: ReviewBudgetPlan,
  direct: () => Promise<R>,
): Promise<R> {
  const label = laneStageLabel(stage);
  const ticket = await step.runMutation(
    internal.reviewPipeline.enqueueStage,
    { reviewId, workflowId: step.workflowId, stage, plan },
    { name: `enqueue-${label}` },
  );
  if (!ticket.enqueued) return direct();
  let result: WorkResult;
  try {
    result = await step.waitForEvent<WorkResult>(ticket.event, { timeoutMs: plan.timeBudgetMs + STAGE_WAIT_GRACE_MS, name: label });
  } catch (error) {
    await step.runMutation(internal.reviewPipeline.cancelStage, { workId: ticket.workId, ...(ticket.runId ? { runId: ticket.runId } : {}) }, { name: `cancel-${label}` });
    throw error;
  }
  if (result.kind === "success") return result.returnValue as R;
  throw new Error(result.kind === "failed" ? result.error : `${label} was canceled`);
}

/** Cancellation bypasses publish. Close just this review's check, including late registrations. */
export const closeCheck = internalAction({
  args: { reviewId: v.id("reviews") },
  handler: async (ctx, { reviewId }): Promise<null> => {
    const context = await loadContext(ctx, reviewId);
    if (!context?.review.githubCheckRunId) return null;
    const { repo, review } = context;
    const github = await githubFor(ctx, repo).catch(() => null);
    await github?.updateCheckRun?.(repo.owner, repo.name, context.review.githubCheckRunId, {
      status: "completed", conclusion: "neutral", completedAt: new Date().toISOString(),
      output: { title: review.status === "completed" ? "No eligible files" : "Review " + review.status,
        summary: "No approval was issued. Use @prunae review to request a full review." },
    }).catch(() => console.warn("prunae: could not close the check for review", reviewId));
    return null;
  },
});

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
      if (prepared.secrets === 0 && !prepared.open) {
        // The merge gate answers for the whole pull request, whatever this round had to review.
        await step.runAction(internal.checks.runPremerge, { reviewId }, { name: "premerge-checks" }).catch((error: unknown) => {
          console.error(`prunae: merge gate of review ${reviewId} did not run: ${describe(error)}`);
        });
        await step.runMutation(internal.reviews.markStatus, { reviewId, status: "completed", verdict: "comment" });
        await step.runAction(internal.reviewPipeline.closeCheck, { reviewId });
        return { status: "completed", partial: false, reviewed: null };
      }
      // Nothing to review with a model, but a leaked credential or a finding still open is still published.
      let reviewedEmpty: ReviewingResult;
      try {
        reviewedEmpty = await step.runAction(internal.reviewPipeline.finalizeReviewing, { reviewId, sidePasses: [] }, { name: "finalize-reviewing" });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await step.runMutation(internal.reviews.markStatus, { reviewId, status: "failed", error: `finalize_failed: ${message}` });
        return { status: "failed", code: "finalize_failed", error: message };
      }
      return afterReviewing(step, reviewId, prepared.plan, reviewedEmpty);
    }

    // Stage 2: every part and side pass in one parallel batch.
    const { plan } = prepared;
    const partSteps = prepared.parts.map((part) =>
      runLaneStage<PartStepSummary>(step, reviewId, { kind: "part", partIndex: part.partIndex }, plan, () =>
        step.runAction(internal.reviewPipeline.reviewPart, { reviewId, partIndex: part.partIndex, plan }, { name: `part-${part.partIndex}` }),
      ),
    );
    const passSteps = prepared.sidePasses.map((kind) =>
      runLaneStage<SidePassStepSummary>(step, reviewId, { kind: "side_pass", pass: kind }, plan, () =>
        step.runAction(internal.reviewPipeline.sidePass, { reviewId, kind, plan }, { name: kind }),
      )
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
    return afterReviewing(step, reviewId, plan, reviewed);
  },
});


/** Never post an automatic follow-up to a closed PR, a moved head or a changed base. */
export const retryQuota = internalAction({
  args: { reviewId: v.id("reviews") },
  handler: async (ctx, { reviewId }): Promise<void> => {
    const context = await loadContext(ctx, reviewId);
    if (!context?.review.quotaRetryAt || !context.repo.enabled || !context.repo.autoReview) return;
    const { repo, review } = context;
    if (!context.endpoint || !isUsable(requireEndpoint(context), nowFn()())) {
      console.warn("prunae: quota recovery skipped, no available model endpoint for review", reviewId);
      return;
    }
    let pull;
    try {
      const github = await githubFor(ctx, repo);
      pull = await github.getPullRequest(repo.owner, repo.name, review.prNumber);
    } catch (error) {
      console.warn("prunae: quota recovery could not check GitHub for review", reviewId, errorStatus(error) ?? "network error");
      return;
    }
    if (pull.state !== "open" || pull.merged || pull.head.sha !== review.headSha || pull.base.sha !== review.baseSha) return;
    await ctx.runMutation(internal.reviews.resumeQuota, { reviewId, draft: pull.draft });
  },
});
