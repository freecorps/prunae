import { wasPublished } from "../src/overview/pulse.ts";
/**
 * Quality Lab (`quality:*`, per-org shard; Epic 7: freecorps/prunae#25, #26).
 *
 * Peer recall (#25)
 * ```text
 * pull_request.closed (merged) ─▶ schedulePeerRecall ─▶ runPeerRecall workflow
 *     sleep(delay) → collectPeerComments (GitHub inline comments of other reviewers → peerRecallEntries)
 *     → evaluatePeerRecallInternal: scorePeerRecall(Prunae findings, issues that led to a code change)
 *       → entries matched / missed → peerRecallEvaluations (per-PR scorecard, bucketed by week)
 *       → misses ─▶ pending positive learnedRules (source `peer-recall`), audited, LLM-rewritten when a model exists
 * recordPeerComments / evaluatePeerRecall: the same, driven by tooling (post-merge bugfix hunks, imports) or a human.
 * listPeerRecall: the dashboard report (sources, misses, proposals, weekly per-repo scorecards).
 * ```
 *
 * Paired A/B backtests (#26)
 * ```text
 * archiveFixture (action): sanitize → R2 fixtures/<org>/<fixtureId>/fixture.json → backtestFixtures row
 * startBacktest: validate arms + fixtures → backtestRuns row → runBacktest workflow
 *     beginBacktest: 2 × N arm items on llmPool's background lane (priority 1), one per (fixture, arm)
 *       runBacktestArm (lane action): fixture from R2 → arm runner → arms/<fixture>/<arm>.json → summary
 *       armSettled: per-fixture result on the row (completedFixtures, live) → workflow event
 *     waitForEvent × 2N → finalizeBacktest: paired scorecard (core) → R2 report.json (r2ReportKey) → row
 * listBacktests / listFixtures: the dashboard (live progress, paired scorecards, findings diff matrix).
 * ```
 */
import { EmberError, v, type Infer } from "@freecorps/ember-server";
import { WorkflowManager } from "@freecorps/ember-workflows";
import { vOnCompleteArgs } from "@freecorps/ember-workpool";
import {
  ROUTERPLUS_MODEL,
  diffFilePath,
  computePairedBacktestScorecard,
  computePrecisionRecallF1,
  matchFindings,
  parseUnifiedDiff,
  percentileOf,
  scorePeerRecall,
  severityRank,
  weekStartUtc,
  type BacktestArmFixtureRun,
  type PeerComment,
  type QualityFinding,
} from "@freecorps/prunae-core";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, components, fromAuth, internalAction, internalMutation, internalQuery, mutation, query, type ActionCtx, type MutationCtx, type QueryCtx } from "./_generated/server";
import { enqueueLaneAction, estimateCallCost, governedStream, recordCutCall, resolveApiKey, scheduleCompletion } from "./llm";
import { auditLog, ruleStatus } from "./rules";
import { getGitHubAppAuth } from "../src/github/auth.ts";
import { createInstallationClient } from "../src/github/client.ts";
import { coordinatePrefixes, type LlmRequest } from "../src/llm/client.ts";
import type { LlmEndpointConfig } from "../src/llm/presets.ts";
import {
  armEventName,
  armResultKey,
  backtestReportKey,
  defaultArmRunner,
  fixtureKey,
  FixtureValidationError,
  getQualityRuntime,
  sameArmConfig,
  sanitizeFixture,
  type ArmResultRecord,
  type ArmSummary,
  type BacktestArmConfig,
  type BacktestFixtureBundle,
} from "../src/quality/backtest.ts";
import { vBacktestConfig } from "../src/quality/config.ts";
import { isSameCorrection } from "../src/quality/corrections.ts";
import { stagedArmRunner } from "../src/quality/staged.ts";
import {
  BUGFIX_SOURCE,
  deterministicPeerRuleDraft,
  HUMAN_SOURCE,
  peerCommentsFromGitHub,
  peerRuleDraftMessages,
  peerSeverity,
  proposalScope,
  proposesRule,
  sourceId,
  type PeerMissForRule,
} from "../src/quality/peerRecall.ts";
import { getReviewRuntime, type ReviewGitHub } from "../src/review/runtime.ts";
import { getJson, orgKeyOfShard, putJson } from "../src/review/trace.ts";

export const workflow = new WorkflowManager(components.workflows);

const GLOBAL_SHARD = "global:main";
type Bucket = Parameters<typeof putJson>[0];

/** Fixtures one run may replay (two arm items each). */
export const MAX_FIXTURES_PER_RUN = 50;
const DEFAULT_ARM_TIMEOUT_MS = 30 * 60_000;
/** How long after a merge peer recall waits (late bot comments, the last push's outdated markers). */
export const PEER_RECALL_DELAY_MS = 15 * 60_000;
const PEER_RECALL_WINDOW_MS = 30 * 86_400_000;
const DIFF_ROWS_ON_ROW = 300;

function invalid(message: string): never {
  throw new EmberError("ValidationError", message);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function bucketOf(ctx: ActionCtx): Bucket {
  const bucket = ctx.env.EMBER_FILES as Bucket | undefined;
  if (!bucket) throw new Error("the EMBER_FILES R2 bucket is not bound");
  return bucket;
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

/** The endpoint a mechanical call of this repository runs on: its own, else the first enabled one. */
function endpointFor(ctx: Pick<MutationCtx, "db">, repo: Doc<"repositories"> | null): Doc<"llmEndpoints"> | null {
  const linked = repo?.endpointId !== undefined ? ctx.db.get(repo.endpointId) : null;
  if (linked && linked.enabled) return linked;
  return (
    ctx.db
      .query("llmEndpoints")
      .collect()
      .filter((e) => e.enabled)
      .sort((a, b) => a._creationTime - b._creationTime)[0] ?? null
  );
}

// ===============================================================================================================
// Peer recall (#25)
// ===============================================================================================================

const vSeverity = v.union(v.literal("critical"), v.literal("high"), v.literal("medium"), v.literal("low"), v.literal("info"));
const vPeerSourceKind = v.union(v.literal("bot"), v.literal("human"), v.literal("bugfix"));

export const vPeerCommentInput = v.object({
  source: v.string(),
  sourceKind: vPeerSourceKind,
  sourceCommentId: v.string(),
  author: v.optional(v.string()),
  path: v.string(),
  line: v.number(),
  summary: v.string(),
  severity: v.optional(vSeverity),
  category: v.optional(v.string()),
  ledToCodeChange: v.boolean(),
});
type PeerCommentArg = Infer<typeof vPeerCommentInput>;

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Upserts peer issues of one PR by `sourceCommentId`. An already-evaluated entry keeps its links. */
function recordComments(ctx: MutationCtx, repoId: Id<"repositories">, prNumber: number, comments: readonly PeerCommentArg[]) {
  if (!ctx.db.get(repoId)) throw new EmberError("NotFound", "Repository not found.");
  if (!Number.isInteger(prNumber) || prNumber <= 0) invalid("prNumber must be a positive integer.");
  if (comments.length > 500) invalid("Record at most 500 peer comments per call.");
  const existing = ctx.db
    .query("peerRecallEntries")
    .withIndex("by_repo_pr", (q) => q.eq("repoId", repoId).eq("prNumber", prNumber))
    .collect();
  const byComment = new Map(existing.map((e) => [e.sourceCommentId, e]));
  let inserted = 0;
  let updated = 0;
  for (const c of comments) {
    const source = c.source.trim() || (c.sourceKind === "bugfix" ? BUGFIX_SOURCE : c.sourceKind === "human" ? HUMAN_SOURCE : "");
    if (source === "") invalid("Every peer comment needs a source.");
    const path = c.path.trim().replace(/^\.?\/+/, "");
    if (path === "") invalid("Every peer comment needs a path.");
    if (!Number.isInteger(c.line) || c.line <= 0) invalid("Every peer comment needs a positive line.");
    const summary = clip(c.summary, 1_000);
    if (summary === "") invalid("Every peer comment needs a summary.");
    const fields = {
      sourceBot: source.slice(0, 120),
      sourceKind: c.sourceKind,
      ...(c.author?.trim() ? { author: c.author.trim().slice(0, 120) } : {}),
      path,
      line: c.line,
      summary,
      ...(c.severity !== undefined ? { severity: c.severity } : {}),
      ...(c.category?.trim() ? { category: c.category.trim().toLowerCase().slice(0, 60) } : {}),
      ledToCodeChange: c.ledToCodeChange,
    };
    const id = c.sourceCommentId.trim().slice(0, 200);
    if (id === "") invalid("Every peer comment needs a sourceCommentId.");
    const prior = byComment.get(id);
    if (prior) {
      ctx.db.patch(prior._id, fields);
      updated += 1;
    } else {
      const entryId = ctx.db.insert("peerRecallEntries", { repoId, prNumber, sourceCommentId: id, ...fields, createdAt: ctx.now });
      byComment.set(id, { _id: entryId } as Doc<"peerRecallEntries">);
      inserted += 1;
    }
  }
  return { inserted, updated };
}

/** Peer recall measures what actually reached the PR. */
function raisedByPrunae(f: Doc<"findings">): boolean {
  return wasPublished(f) && f.feedback !== "dismiss" && !f.retracted;
}

export interface PeerRecallOutcome {
  issues: number;
  recalled: number;
  recall: number | null;
  misses: number;
  prunaeFindings: number;
  proposalsCreated: Id<"learnedRules">[];
  proposalsLinked: Id<"learnedRules">[];
}

/** What peer-recall proposals are grouped by: the miss's directory glob, or `*` for the repository root. */
const scopeKey = (path: string) => proposalScope(path) ?? "*";

/** The scope of a proposal from before `proposalScope` was stored: that of the first miss linked to it. */
function firstEvidenceScope(ctx: MutationCtx, ruleId: Id<"learnedRules">): string | undefined {
  const entry = ctx.db.query("peerRecallEntries").withIndex("by_rule", (q) => q.eq("ruleProposalId", ruleId)).first();
  return entry ? scopeKey(entry.path) : undefined;
}

/** Scores one PR, links misses to positive rule proposals and stores the PR's scorecard. */
function evaluatePullRequest(ctx: MutationCtx, repoId: Id<"repositories">, prNumber: number): PeerRecallOutcome {
  const repo = ctx.db.get(repoId);
  if (!repo) throw new EmberError("NotFound", "Repository not found.");
  const entries = ctx.db
    .query("peerRecallEntries")
    .withIndex("by_repo_pr", (q) => q.eq("repoId", repoId).eq("prNumber", prNumber))
    .collect();
  const findings = ctx.db
    .query("findings")
    .withIndex("by_repo_pr", (q) => q.eq("repoId", repoId).eq("prNumber", prNumber))
    .collect()
    .filter(raisedByPrunae);

  const comments: PeerComment[] = entries.map((e) => ({
    id: e._id,
    source: e.sourceBot,
    sourceKind: e.sourceKind,
    ...(e.author !== undefined ? { author: e.author } : {}),
    path: e.path,
    line: e.line,
    body: e.summary,
    ...(e.category !== undefined ? { category: e.category } : {}),
    severity: peerSeverity(e),
    ledToCodeChange: e.ledToCodeChange,
  }));
  const predicted: QualityFinding[] = findings.map((f) => ({
    id: f._id,
    path: f.path,
    line: f.line,
    ...(f.endLine !== undefined ? { endLine: f.endLine } : {}),
    category: f.category,
    title: f.title,
    body: f.body,
    severity: f.severity,
  }));
  const score = scorePeerRecall(predicted, comments);
  const matchedBy = new Map(score.matched.map((m) => [m.comment.id, m.finding.id as Id<"findings">]));
  const entryById = new Map(entries.map((e) => [e._id as string, e]));

  for (const entry of entries) {
    const matched = matchedBy.get(entry._id);
    ctx.db.patch(entry._id, { matchedFindingId: matched, evaluatedAt: ctx.now, severity: peerSeverity(entry) });
  }

  // Misses → positive rule proposals, one per (repository, scope); an existing peer-recall rule of the same scope
  // collects the evidence instead (pending first, so a rejected proposal is never re-proposed).
  const peerRules = ctx.db
    .query("learnedRules")
    .collect()
    .filter((r) => r.source === "peer-recall" && r.repoId === repoId);
  const groups = new Map<string, PeerMissForRule[]>();
  const groupEntries = new Map<string, Id<"peerRecallEntries">[]>();
  for (const miss of score.misses) {
    const entry = entryById.get(miss.comment.id);
    if (!entry || entry.ruleProposalId !== undefined || !proposesRule(miss.severity)) continue;
    const key = scopeKey(entry.path);
    const list = groups.get(key) ?? [];
    list.push({
      path: entry.path,
      line: entry.line,
      summary: entry.summary,
      source: entry.sourceBot,
      sourceKind: entry.sourceKind,
      severity: miss.severity,
      ...(entry.category !== undefined ? { category: entry.category } : {}),
    });
    groups.set(key, list);
    groupEntries.set(key, [...(groupEntries.get(key) ?? []), entry._id]);
  }

  const created: Id<"learnedRules">[] = [];
  const linked: Id<"learnedRules">[] = [];
  const origin = `${repo.fullName}#${prNumber}`;
  for (const [key, misses] of groups) {
    const glob = key === "*" ? undefined : key;
    // The model rewrite or a person may have changed the rule's glob since: the scope it was proposed for still counts.
    const sameScope = peerRules.filter((r) => r.pathGlob === glob || (r.proposalScope ?? firstEvidenceScope(ctx, r._id)) === key);
    const existing = sameScope.find((r) => ruleStatus(r) === "pending") ?? sameScope[0];
    let ruleId: Id<"learnedRules">;
    if (existing) {
      ruleId = existing._id;
      linked.push(ruleId);
    } else {
      const draft = deterministicPeerRuleDraft(misses[0]!, repo.fullName, prNumber);
      ruleId = ctx.db.insert("learnedRules", {
        repoId,
        ...(draft.pathGlob !== undefined ? { pathGlob: draft.pathGlob } : {}),
        rule: draft.rule,
        ...(draft.rationale !== undefined ? { rationale: draft.rationale } : {}),
        source: "peer-recall",
        proposalScope: key,
        active: false,
        status: "pending",
        origin,
        hitCount: 0,
        dismissCount: 0,
        createdAt: ctx.now,
        updatedAt: ctx.now,
      });
      auditLog.log(ctx, {
        action: "rule.proposed",
        target: ruleId,
        actor: "system",
        data: {
          source: "peer-recall",
          origin,
          rule: draft.rule,
          misses: misses.length,
          severities: misses.map((m) => m.severity),
          sources: [...new Set(misses.map((m) => m.source))],
          ...(draft.pathGlob ? { pathGlob: draft.pathGlob } : {}),
        },
      });
      peerRules.push(ctx.db.get(ruleId)!);
      created.push(ruleId);
      scheduleRuleRewrite(ctx, repo, ruleId, misses);
    }
    for (const entryId of groupEntries.get(key) ?? []) ctx.db.patch(entryId, { ruleProposalId: ruleId });
  }

  const evaluation = {
    repoId,
    prNumber,
    weekStart: weekStartUtc(ctx.now),
    issues: score.issues,
    recalled: score.recalled,
    misses: score.misses.length,
    prunaeFindings: predicted.length,
    prunaeOnly: score.prunaeOnly.length,
    sources: score.bySource.map((s) => ({ source: s.source, kind: s.kind, issues: s.issues, recalled: s.recalledByPrunae, prunaeOnly: s.prunaeOnly })),
    evaluatedAt: ctx.now,
  };
  const prior = ctx.db
    .query("peerRecallEvaluations")
    .withIndex("by_repo_pr", (q) => q.eq("repoId", repoId).eq("prNumber", prNumber))
    .first();
  if (prior) ctx.db.patch(prior._id, evaluation);
  else ctx.db.insert("peerRecallEvaluations", evaluation);

  return {
    issues: score.issues,
    recalled: score.recalled,
    recall: score.recall,
    misses: score.misses.length,
    prunaeFindings: predicted.length,
    proposalsCreated: created,
    proposalsLinked: [...new Set(linked)],
  };
}

/** A non-thinking rewrite of a new proposal's deterministic draft, when the repository has a model. */
function scheduleRuleRewrite(ctx: MutationCtx, repo: Doc<"repositories">, ruleId: Id<"learnedRules">, misses: readonly PeerMissForRule[]): void {
  const model = (repo.mechanicalModel ?? repo.reviewModel)?.trim();
  const endpoint = endpointFor(ctx, repo);
  if (!model || !endpoint) return;
  try {
    scheduleCompletion(ctx, {
      endpointId: endpoint._id,
      stage: "rule_extraction",
      request: { model, messages: peerRuleDraftMessages(misses), reasoningMode: "none", maxOutputTokens: 400, temperature: 0 },
      onComplete: internal.rules.proposalDrafted,
      context: { ruleId },
    });
  } catch (error) {
    console.warn(`prunae: peer-recall rule draft for ${ruleId} not scheduled: ${describe(error)}`);
  }
}

/** Records peer issues of a PR (bot / human comments, post-merge bugfix hunks). */
export const recordPeerComments = mutation({
  shard: { org: fromAuth("org") },
  args: { repoId: v.id("repositories"), prNumber: v.number(), comments: v.array(vPeerCommentInput) },
  handler: (ctx, { repoId, prNumber, comments }) => recordComments(ctx, repoId, prNumber, comments),
});

/** The collector's write (`collectPeerComments`). */
export const recordCollectedPeerComments = internalMutation({
  args: { repoId: v.id("repositories"), prNumber: v.number(), comments: v.array(vPeerCommentInput) },
  handler: (ctx, { repoId, prNumber, comments }) => recordComments(ctx, repoId, prNumber, comments),
});

/** Scores a PR's recorded peer issues against Prunae's findings now; misses become pending rule proposals. */
export const evaluatePeerRecall = mutation({
  shard: { org: fromAuth("org") },
  args: { repoId: v.id("repositories"), prNumber: v.number() },
  handler: (ctx, { repoId, prNumber }): PeerRecallOutcome => evaluatePullRequest(ctx, repoId, prNumber),
});

export const evaluatePeerRecallInternal = internalMutation({
  args: { repoId: v.id("repositories"), prNumber: v.number() },
  handler: (ctx, { repoId, prNumber }): PeerRecallOutcome => evaluatePullRequest(ctx, repoId, prNumber),
});

/**
 * `pull_request.closed` with `merged: true`: schedules the PR's peer-recall job when Prunae reviewed it (there is
 * nothing to compare otherwise).
 */
export const schedulePeerRecall = internalMutation({
  args: { githubRepoId: v.number(), prNumber: v.number(), mergeCommitSha: v.optional(v.string()), headSha: v.optional(v.string()), delayMs: v.optional(v.number()) },
  handler: (ctx, { githubRepoId, prNumber, mergeCommitSha, headSha, delayMs }): { scheduled: boolean; workflowId?: string } => {
    const repo = ctx.db
      .query("repositories")
      .withIndex("by_github_repo_id", (q) => q.eq("githubRepoId", githubRepoId))
      .first();
    if (!repo) return { scheduled: false };
    const reviewed = ctx.db
      .query("reviews")
      .withIndex("by_repo_pr", (q) => q.eq("repoId", repo._id).eq("prNumber", prNumber))
      .collect()
      .filter((r) => r.status === "completed");
    if (!reviewed.length) return { scheduled: false };
    // Only a complete snapshot of the exact merged head is eligible for replay.
    if (repo.enabled && mergeCommitSha && /^[a-f0-9]{40}$/i.test(mergeCommitSha)) {
      const source = reviewed.filter(r => r.headSha === headSha && r.r2DiffKey && r.diffMode === "full" && r.verdict && r.verdict !== "partial" && !r.resumeFrom)
        .sort((a, b) => b.startedAt - a.startedAt)[0];
      if (source) ctx.db.patch(source._id, { mergeCommitSha: mergeCommitSha.toLowerCase() });
    }
    const workflowId = workflow.start(ctx, "quality:runPeerRecall", {
      repoId: repo._id,
      prNumber,
      delayMs: Math.max(0, delayMs ?? PEER_RECALL_DELAY_MS),
    });
    return { scheduled: true, workflowId };
  },
});

const MAX_MORE_CORRECTIONS = 20;

/** A correction is a lead for a person. Never count it as a miss or train a rule automatically. */
export const recordCorrections = internalMutation({
  args: { githubRepoId: v.number(), links: v.array(v.object({
    original: v.string(), sha: v.string(), kind: v.union(v.literal("revert"), v.literal("fix")), push: v.optional(v.string()),
  })) },
  handler: (ctx, { githubRepoId, links }) => {
    const repo = ctx.db.query("repositories").withIndex("by_github_repo_id", q => q.eq("githubRepoId", githubRepoId)).first();
    if (!repo?.enabled) return 0;
    let recorded = 0;
    for (const { original, ...correction } of links.slice(0, 10)) {
      const review = ctx.db.query("reviews").withIndex("by_merge", q => q.eq("repoId", repo._id).eq("mergeCommitSha", original)).first();
      if (!review?.r2DiffKey) continue;
      const more = review.moreCorrections ?? [];
      if (!review.correction) ctx.db.patch(review._id, { correction, correctionPending: true });
      else if (more.length < MAX_MORE_CORRECTIONS && ![review.correction, ...more].some(known => isSameCorrection(known, correction))) {
        ctx.db.patch(review._id, { moreCorrections: [...more, correction] });
      } else continue;
      recorded++;
    }
    return recorded;
  },
});

export const listCorrections = query({
  shard: { org: fromAuth("org") },
  args: {},
  handler: ctx => ctx.db.query("reviews").withIndex("by_correction", q => q.eq("correctionPending", true)).order("desc").take(100)
    .map(r => ({ reviewId: r._id, repo: ctx.db.get(r.repoId)?.fullName, prNumber: r.prNumber, headSha: r.headSha,
      mergeCommitSha: r.mergeCommitSha, correction: r.correction })),
});

/** Without `fixSha`, the first correction of the review. */
export const dismissCorrection = mutation({
  shard: { org: fromAuth("org") },
  args: { reviewId: v.id("reviews"), fixSha: v.optional(v.string()) },
  handler: (ctx, { reviewId, fixSha }) => {
    const review = ctx.db.get(reviewId);
    if (!review) return null;
    if (fixSha === undefined || fixSha === review.correction?.sha) {
      if (review.correctionPending) ctx.db.patch(reviewId, { correctionPending: false });
    } else if (review.moreCorrections?.some(c => c.sha === fixSha)) {
      ctx.db.patch(reviewId, { moreCorrections: review.moreCorrections.map(c => (c.sha === fixSha ? { ...c, dismissed: true } : c)) });
    }
    return null;
  },
});

export const peerRecallRepo = internalQuery({
  args: { repoId: v.id("repositories") },
  handler: (ctx, { repoId }): Doc<"repositories"> | null => ctx.db.get(repoId),
});

async function installationIdOf(ctx: ActionCtx, fullName: string): Promise<number | null> {
  try {
    const route = await ctx.onShard(GLOBAL_SHARD).runQuery(internal.installations.resolveRepoRoute, { fullName });
    return route?.githubInstallationId ?? null;
  } catch {
    return null;
  }
}

async function githubFor(ctx: ActionCtx, repo: Doc<"repositories">): Promise<ReviewGitHub | null> {
  const runtime = getReviewRuntime();
  const installationId = await installationIdOf(ctx, repo.fullName);
  if (runtime.github) return runtime.github({ owner: repo.owner, repo: repo.name, installationId, env: ctx.env });
  const appId = typeof ctx.env.GITHUB_APP_ID === "string" ? ctx.env.GITHUB_APP_ID : undefined;
  const privateKey = typeof ctx.env.GITHUB_APP_PRIVATE_KEY === "string" ? ctx.env.GITHUB_APP_PRIVATE_KEY : undefined;
  if (!appId || !privateKey || installationId === null) return null;
  return createInstallationClient(getGitHubAppAuth({ GITHUB_APP_ID: appId, GITHUB_APP_PRIVATE_KEY: privateKey }), installationId);
}

/** Reads every reviewer's inline comments of a merged PR from GitHub into `peerRecallEntries`. */
export const collectPeerComments = internalAction({
  args: { repoId: v.id("repositories"), prNumber: v.number() },
  handler: async (ctx, { repoId, prNumber }): Promise<{ collected: number; skipped?: string }> => {
    const repo = await ctx.runQuery(internal.quality.peerRecallRepo, { repoId });
    if (!repo) return { collected: 0, skipped: "repository_removed" };
    const github = await githubFor(ctx, repo);
    if (!github?.listPullRequestComments) return { collected: 0, skipped: "github_unavailable" };
    const comments = peerCommentsFromGitHub(await github.listPullRequestComments(repo.owner, repo.name, prNumber));
    if (comments.length > 0) {
      await ctx.runMutation(internal.quality.recordCollectedPeerComments, { repoId, prNumber, comments: comments.slice(0, 500) });
    }
    return { collected: comments.length };
  },
});

/** The scheduled post-merge job: wait, collect, evaluate. A failed collection still evaluates what is recorded. */
export const runPeerRecall = workflow.define({
  args: { repoId: v.id("repositories"), prNumber: v.number(), delayMs: v.number() },
  handler: async (step, { repoId, prNumber, delayMs }): Promise<{ collected: number; outcome: PeerRecallOutcome }> => {
    if (delayMs > 0) await step.sleep(delayMs);
    const collected = await step
      .runAction(internal.quality.collectPeerComments, { repoId, prNumber }, { name: "collect" })
      .catch(() => ({ collected: 0 }));
    const outcome = await step.runMutation(internal.quality.evaluatePeerRecallInternal, { repoId, prNumber });
    return { collected: collected.collected, outcome };
  },
});

function proposalStatus(rule: Doc<"learnedRules">): "pending" | "approved" | "rejected" {
  const status = ruleStatus(rule);
  return status === "pending" ? "pending" : status === "rejected" ? "rejected" : "approved";
}

function sourceLabel(source: string, kind: "bot" | "human" | "bugfix"): string {
  return kind === "bugfix" ? BUGFIX_SOURCE : kind === "human" ? HUMAN_SOURCE : source;
}

/** The dashboard's peer-recall report over the 30 days before the latest evaluation; `null` before any. */
export const listPeerRecall = query({
  shard: { org: fromAuth("org") },
  args: { repoId: v.optional(v.id("repositories")) },
  handler: (ctx, { repoId }) => peerRecallReport(ctx, repoId),
});

function peerRecallReport(ctx: QueryCtx, repoId: Id<"repositories"> | undefined) {
  const evaluations = ctx.db
    .query("peerRecallEvaluations")
    .withIndex("by_evaluated")
    .order("desc")
    .take(2_000)
    .filter((e) => repoId === undefined || e.repoId === repoId);
  const latest = evaluations[0];
  if (!latest) return null;
  const since = latest.evaluatedAt - PEER_RECALL_WINDOW_MS;
  const inWindow = evaluations.filter((e) => e.evaluatedAt >= since);
  const repoNames = new Map<string, string>();
  const repoName = (id: Id<"repositories">) => {
    if (!repoNames.has(id)) repoNames.set(id, ctx.db.get(id)?.fullName ?? "");
    return repoNames.get(id) || undefined;
  };

  const sources = new Map<string, { id: string; label: string; kind: "bot" | "bugfix"; reviewerKind: "bot" | "human" | "bugfix"; issues: number; recalledByPrunae: number; prunaeOnly: number }>();
  for (const e of inWindow) {
    for (const s of e.sources) {
      const id = sourceId(s.source, s.kind);
      const row = sources.get(id) ?? {
        id,
        label: sourceLabel(s.source, s.kind),
        // The dashboard draws reviewers (bots and humans) one way and post-merge bugfixes another.
        kind: s.kind === "bugfix" ? ("bugfix" as const) : ("bot" as const),
        reviewerKind: s.kind,
        issues: 0,
        recalledByPrunae: 0,
        prunaeOnly: 0,
      };
      row.issues += s.issues;
      row.recalledByPrunae += s.recalled;
      row.prunaeOnly += s.prunaeOnly;
      sources.set(id, row);
    }
  }

  const entries = ctx.db
    .query("peerRecallEntries")
    .withIndex("by_evaluated", (q) => q.gte("evaluatedAt", since))
    .collect()
    .filter((e) => repoId === undefined || e.repoId === repoId);
  const issues = inWindow.reduce((sum, e) => sum + e.issues, 0);
  const recalled = inWindow.reduce((sum, e) => sum + e.recalled, 0);
  const misses = entries
    .filter((e) => e.ledToCodeChange && e.matchedFindingId === undefined)
    .map((e) => ({ entry: e, severity: peerSeverity(e) }))
    .sort((a, b) => severityRank(b.severity) - severityRank(a.severity) || (b.entry.evaluatedAt ?? 0) - (a.entry.evaluatedAt ?? 0) || (a.entry._id < b.entry._id ? -1 : 1))
    .slice(0, 50)
    .map(({ entry, severity }) => ({
      id: entry._id,
      sourceId: sourceId(entry.sourceBot, entry.sourceKind),
      repoFullName: repoName(entry.repoId) ?? "",
      prNumber: entry.prNumber,
      path: entry.path,
      line: entry.line,
      severity,
      summary: entry.summary,
      ...(entry.author !== undefined ? { author: entry.author } : {}),
      ...(entry.ruleProposalId !== undefined ? { proposalId: entry.ruleProposalId } : {}),
    }));

  const proposals = ctx.db
    .query("learnedRules")
    .collect()
    .filter((r) => r.source === "peer-recall" && (repoId === undefined || r.repoId === repoId))
    .sort((a, b) => b.createdAt - a.createdAt || (a._id < b._id ? -1 : 1))
    .slice(0, 50)
    .map((rule) => {
      const evidence = ctx.db
        .query("peerRecallEntries")
        .withIndex("by_rule", (q) => q.eq("ruleProposalId", rule._id))
        .collect();
      const recent = evidence.filter((e) => (e.evaluatedAt ?? 0) >= since).length;
      return {
        id: rule._id,
        rule: rule.rule,
        ...(rule.pathGlob !== undefined ? { pathGlob: rule.pathGlob } : {}),
        ...(rule.repoId !== undefined && repoName(rule.repoId) ? { repoFullName: repoName(rule.repoId)! } : {}),
        evidence: evidence.length,
        projectedRecallGain: issues > 0 ? recent / issues : 0,
        status: proposalStatus(rule),
      };
    });

  const weekly = new Map<string, { weekStart: number; repoFullName: string; prs: number; issues: number; recalled: number; recall: number | null }>();
  for (const e of evaluations) {
    const key = `${e.weekStart}:${e.repoId}`;
    const row = weekly.get(key) ?? { weekStart: e.weekStart, repoFullName: repoName(e.repoId) ?? "", prs: 0, issues: 0, recalled: 0, recall: null };
    row.prs += 1;
    row.issues += e.issues;
    row.recalled += e.recalled;
    row.recall = row.issues > 0 ? row.recalled / row.issues : null;
    weekly.set(key, row);
  }

  const prs = inWindow.length;
  return {
    windowLabel: `Last 30 days · ${prs} merged PR${prs === 1 ? "" : "s"}`,
    generatedAt: latest.evaluatedAt,
    sources: [...sources.values()].sort((a, b) => b.issues - a.issues || (a.id < b.id ? -1 : 1)),
    misses,
    proposals,
    totals: { prs, issues, recalled, recall: issues > 0 ? recalled / issues : null },
    weekly: [...weekly.values()].sort((a, b) => b.weekStart - a.weekStart || (a.repoFullName < b.repoFullName ? -1 : 1)).slice(0, 104),
  };
}

// ===============================================================================================================
// Paired A/B backtests (#26)
// ===============================================================================================================



const vGroundTruthInput = v.object({
  path: v.string(),
  line: v.number(),
  endLine: v.optional(v.number()),
  severity: v.optional(v.string()),
  category: v.optional(v.string()),
  title: v.string(),
  body: v.optional(v.string()),
});

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const recordFixture = internalMutation({
  args: {
    correctionReviewId: v.optional(v.id("reviews")),
    fixtureId: v.string(),
    name: v.string(),
    repoFullName: v.string(),
    prNumber: v.number(),
    title: v.string(),
    headSha: v.string(),
    r2FixtureKey: v.string(),
    sizeBytes: v.number(),
    groundTruthCount: v.number(),
    filesCount: v.number(),
  },
  handler: (ctx, args): Id<"backtestFixtures"> | null => {
    const { correctionReviewId, ...fields } = args;
    if (correctionReviewId && !ctx.db.get(correctionReviewId)?.correctionPending) return null;
    const id = ctx.db.insert("backtestFixtures", { ...fields, createdAt: ctx.now });
    if (correctionReviewId) ctx.db.patch(correctionReviewId, { correctionPending: false, correctionFixture: id });
    auditLog.log(ctx, { action: "quality.fixture_archived", target: id, data: { r2FixtureKey: args.r2FixtureKey, repoFullName: args.repoFullName, prNumber: args.prNumber, groundTruth: args.groundTruthCount } });
    return id;
  },
});

/**
 * Archives a sanitized PR fixture to R2 (`fixtures/<org>/<fixtureId>/fixture.json`): the diff, a subset of file
 * snapshots and the labelled ground-truth findings, every text redacted. Returns the metadata row.
 */
export const archiveFixture = action({
  shard: { org: fromAuth("org") },
  args: {
    name: v.optional(v.string()),
    repoFullName: v.string(),
    prNumber: v.number(),
    title: v.optional(v.string()),
    headSha: v.string(),
    baseSha: v.optional(v.string()),
    diff: v.string(),
    files: v.optional(v.array(v.object({ path: v.string(), content: v.string() }))),
    groundTruth: v.array(vGroundTruthInput),
  },
  handler: async (ctx, args): Promise<{ id: Id<"backtestFixtures">; fixtureId: string; r2Key: string; sizeBytes: number; notes: string[] }> => {
    const fixtureId = `fx_${randomHex(8)}`;
    let bundle: BacktestFixtureBundle;
    try {
      bundle = sanitizeFixture(
        {
          repoFullName: args.repoFullName,
          prNumber: args.prNumber,
          headSha: args.headSha,
          diff: args.diff,
          groundTruth: args.groundTruth,
          ...(args.name !== undefined ? { name: args.name } : {}),
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.baseSha !== undefined ? { baseSha: args.baseSha } : {}),
          ...(args.files !== undefined ? { files: args.files } : {}),
        },
        fixtureId,
        Date.now(),
      );
    } catch (error) {
      if (error instanceof FixtureValidationError) invalid(`Fixture: ${error.message}.`);
      throw error;
    }
    return storeFixture(ctx, bundle);
  },
});

export const correctionSource = internalQuery({
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) => {
    const review = ctx.db.get(reviewId);
    if (!review?.correctionPending || !review.correction || !review.r2DiffKey) return null;
    const repo = ctx.db.get(review.repoId);
    if (!repo?.enabled) return null;
    return { repoFullName: repo.fullName, prNumber: review.prNumber, headSha: review.headSha,
      baseSha: review.baseSha, title: review.prTitle, key: review.r2DiffKey };
  },
});

export const archiveCorrection = action({
  shard: { org: fromAuth("org") },
  args: { reviewId: v.id("reviews"), groundTruth: v.array(vGroundTruthInput) },
  handler: async (ctx, { reviewId, groundTruth }) => {
    const source = await ctx.runQuery(internal.quality.correctionSource, { reviewId });
    if (!source || !groundTruth.length) invalid("Select a pending correction and label a confirmed issue.");
    const object = await bucketOf(ctx).get(source.key);
    if (!object) invalid("The original diff is unavailable.");
    const bundle = sanitizeFixture({ ...source, diff: await object.text(), groundTruth }, "fx_" + randomHex(8), Date.now());
    const files = parseUnifiedDiff(bundle.diff);
    if (bundle.notes.length || bundle.groundTruth.length !== groundTruth.length || bundle.groundTruth.some(label =>
      !files.some(file => diffFilePath(file) === label.path && file.hunks.some(h =>
        h.lines.some(l => l.kind === "add" && l.newLine === label.line))))) {
      invalid("Every label must point to a line added in the archived PR.");
    }
    return storeFixture(ctx, bundle, reviewId);
  },
});

async function storeFixture(ctx: ActionCtx, bundle: BacktestFixtureBundle, correctionReviewId?: Id<"reviews">) {
  const { fixtureId } = bundle;
  const org = orgKeyOfShard(ctx.shard);
  const key = fixtureKey(org, fixtureId);
  const body = JSON.stringify(bundle);
  // Already redacted by `sanitizeFixture`; written verbatim so the replay input is exactly what was archived.
  await putJson(bucketOf(ctx), key, bundle, false);
  const sizeBytes = new TextEncoder().encode(body).length;
  const id = await ctx.runMutation(internal.quality.recordFixture, {
    ...(correctionReviewId ? { correctionReviewId } : {}),
    fixtureId,
    name: bundle.name,
    repoFullName: bundle.repoFullName,
    prNumber: bundle.prNumber,
    title: bundle.title,
    headSha: bundle.headSha,
    r2FixtureKey: key,
    sizeBytes,
    groundTruthCount: bundle.groundTruth.length,
    filesCount: parseUnifiedDiff(bundle.diff).length,
  });
  // Only an explicit rejection proves this attempt lost the race. An ambiguous transport failure may have committed.
  if (id === null) {
    await bucketOf(ctx).delete(key);
    invalid("Correction already handled.");
  }
  return { id, fixtureId, r2Key: key, sizeBytes, notes: bundle.notes };
}

function fixtureView(f: Doc<"backtestFixtures">) {
  return {
    id: f._id,
    name: f.name,
    repoFullName: f.repoFullName,
    prNumber: f.prNumber,
    title: f.title,
    headSha: f.headSha,
    r2Key: f.r2FixtureKey,
    sizeBytes: f.sizeBytes,
    groundTruth: f.groundTruthCount,
    filesCount: f.filesCount,
    createdAt: f.createdAt,
  };
}

/** The org's archived fixtures, newest first. */
export const listFixtures = query({
  shard: { org: fromAuth("org") },
  args: {},
  handler: (ctx) => ctx.db.query("backtestFixtures").withIndex("by_created").order("desc").take(500).map(fixtureView),
});

function cleanConfig(config: BacktestArmConfig, arm: "A" | "B"): BacktestArmConfig {
  const label = config.label.trim();
  const model = config.model.trim();
  const promptRevision = config.promptRevision.trim() || "current";
  if (label === "") invalid(`Arm ${arm} needs a label.`);
  if (model === "") invalid(`Arm ${arm} needs a model.`);
  return { label: label.slice(0, 60), model: model.slice(0, 120), reasoning: config.reasoning, promptRevision: promptRevision.slice(0, 80), ...(config.pipeline ? { pipeline: config.pipeline } : {}) };
}

/**
 * Starts a paired backtest: both arms replay every selected fixture (`fixtureKeys`: R2 keys or fixture ids; empty
 * means every archived fixture, newest first, up to `MAX_FIXTURES_PER_RUN`). Returns the run id.
 */
export const startBacktest = mutation({
  shard: { org: fromAuth("org") },
  args: { configA: vBacktestConfig, configB: vBacktestConfig, fixtureKeys: v.array(v.string()), name: v.optional(v.string()) },
  handler: (ctx, args): Id<"backtestRuns"> => {
    const configA = cleanConfig(args.configA, "A");
    const configB = cleanConfig(args.configB, "B");
    if (sameArmConfig(configA, configB)) invalid("Arms A and B are identical: change the pipeline, model, reasoning effort or prompt revision of one of them.");

    const all = ctx.db.query("backtestFixtures").withIndex("by_created").order("desc").take(1_000);
    let selected: Doc<"backtestFixtures">[];
    if (args.fixtureKeys.length === 0) {
      selected = all.slice(0, MAX_FIXTURES_PER_RUN);
    } else {
      selected = [];
      for (const key of args.fixtureKeys) {
        const fixture = all.find((f) => f.r2FixtureKey === key || f._id === key || f.fixtureId === key);
        if (!fixture) invalid(`Unknown fixture: ${key.slice(0, 200)}.`);
        if (!selected.some((f) => f._id === fixture._id)) selected.push(fixture);
      }
    }
    if (selected.length === 0) invalid("Select at least one fixture (none is archived yet).");
    if (selected.length > MAX_FIXTURES_PER_RUN) invalid(`Select at most ${MAX_FIXTURES_PER_RUN} fixtures per run.`);

    const endpoint = endpointFor(ctx, null);
    if (!endpoint) invalid("Configure an enabled LLM endpoint before running a backtest.");
    if (endpoint.provider === "routerplus" && [configA, configB].some((arm) => arm.model !== ROUTERPLUS_MODEL)) {
      invalid(`RouterPlus Pass only serves ${ROUTERPLUS_MODEL}. Select it for both arms.`);
    }

    const count = ctx.db.query("backtestRuns").collect().length;
    const name = args.name?.trim().slice(0, 60) || `bt-${String(count + 1).padStart(4, "0")}`;
    const runId = ctx.db.insert("backtestRuns", {
      name,
      status: "queued",
      configA,
      configB,
      fixtureIds: selected.map((f) => f._id),
      completedFixtures: 0,
      fixtureResults: selected.map((f) => ({ fixtureId: f._id })),
      endpointId: endpoint._id,
      createdAt: ctx.now,
    });
    const workflowId = workflow.start(ctx, "quality:runBacktest", { runId });
    ctx.db.patch(runId, { workflowId });
    auditLog.log(ctx, { action: "quality.backtest_started", target: runId, data: { name, configA, configB, fixtures: selected.length } });
    return runId;
  },
});

type BeginResult = { kind: "started"; fixtureIds: Id<"backtestFixtures">[]; armTimeoutMs: number } | { kind: "skipped"; reason: string };

/** Workflow step 1: marks the run running and enqueues every arm item on the background lane. */
export const beginBacktest = internalMutation({
  args: { runId: v.id("backtestRuns") },
  handler: (ctx, { runId }): BeginResult => {
    const run = ctx.db.get(runId);
    if (!run || run.status !== "queued") return { kind: "skipped", reason: run ? `status ${run.status}` : "run removed" };
    const endpoint = run.endpointId !== undefined ? ctx.db.get(run.endpointId) : null;
    if (!endpoint || !endpoint.enabled) {
      ctx.db.patch(runId, { status: "failed", error: "the run's LLM endpoint is gone or disabled", completedAt: ctx.now });
      return { kind: "skipped", reason: "no endpoint" };
    }
    for (const fixtureId of run.fixtureIds) {
      for (const arm of ["a", "b"] as const) {
        enqueueLaneAction(ctx, {
          endpointId: endpoint._id,
          stage: "backtest",
          lane: "background",
          fn: internal.quality.runBacktestArm,
          args: { runId, fixtureRowId: fixtureId, arm },
          onComplete: internal.quality.armSettled,
          context: { runId, fixtureRowId: fixtureId, arm },
        });
      }
    }
    ctx.db.patch(runId, { status: "running", startedAt: ctx.now });
    return { kind: "started", fixtureIds: run.fixtureIds, armTimeoutMs: getQualityRuntime().armTimeoutMs ?? DEFAULT_ARM_TIMEOUT_MS };
  },
});

export const armContext = internalQuery({
  args: { runId: v.id("backtestRuns"), fixtureRowId: v.id("backtestFixtures") },
  handler: (ctx, { runId, fixtureRowId }) => {
    const run = ctx.db.get(runId);
    const fixture = ctx.db.get(fixtureRowId);
    const endpoint = run?.endpointId !== undefined ? ctx.db.get(run.endpointId) : null;
    if (!run || !fixture) return null;
    return { status: run.status, configA: run.configA, configB: run.configB, fixture, endpoint };
  },
});

/** One arm on one fixture (an `llmPool` background-lane item): replays it and archives the result to R2. */
export const runBacktestArm = internalAction({
  args: { runId: v.id("backtestRuns"), fixtureRowId: v.id("backtestFixtures"), arm: v.union(v.literal("a"), v.literal("b")) },
  handler: async (ctx, { runId, fixtureRowId, arm }): Promise<ArmSummary> => {
    const context = await ctx.runQuery(internal.quality.armContext, { runId, fixtureRowId });
    if (!context) throw new Error("backtest run or fixture not found");
    if (context.status !== "running") throw new Error(`backtest run is ${context.status}`);
    const endpoint = context.endpoint;
    if (!endpoint) throw new Error("the run's LLM endpoint is gone");
    const config = arm === "a" ? context.configA : context.configB;
    const bucket = bucketOf(ctx);
    const fixture = await getJson<BacktestFixtureBundle>(bucket, context.fixture.r2FixtureKey);
    if (!fixture) throw new Error(`fixture ${context.fixture.r2FixtureKey} is missing from R2`);

    const reviewRuntime = getReviewRuntime();
    const options = {
      endpoint: endpointConfig(endpoint, resolveApiKey(ctx.env, endpoint.secretRef)),
      ...(reviewRuntime.llmFetch ? { fetch: reviewRuntime.llmFetch } : {}),
    };
    let usd = 0;
    let planCredits = 0;
    let calls = 0;
    let exhausted = false;
    const coordinate = coordinatePrefixes();
    const complete = async (request: LlmRequest) => {
      if (config.pipeline === "staged" && (calls >= 12 || usd >= 1)) {
        exhausted = true;
        throw new Error("Replay budget exhausted");
      }
      calls++;
      // A hedged request would start a second transport attempt outside the per-fixture counter.
      const bounded = { ...request };
      if (config.pipeline === "staged") delete bounded.hedgeAfterMs;
      const callStarted = Date.now();
      const result = await coordinate(options, bounded, (opts, req) => governedStream(ctx, endpoint._id, opts, req)).catch(async (error: unknown) => {
        const cut = await recordCutCall(ctx, endpoint, error, { stage: "backtest", model: request.model, startedAt: callStarted });
        usd += cut?.estimatedUsd ?? 0;
        planCredits += cut?.estimatedPlanCredits ?? 0;
        throw error;
      });
      const model = result.model ?? request.model;
      const cost = estimateCallCost(endpoint, model, result.usage);
      usd += cost.estimatedUsd;
      planCredits += cost.estimatedPlanCredits;
      try {
        await ctx.runMutation(internal.usage.record, {
          endpointId: endpoint._id,
          stage: "backtest",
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
        console.error(`prunae: backtest usage record failed: ${describe(error)}`);
      }
      return result;
    };

    const runner = getQualityRuntime().runArm ?? (config.pipeline === "staged" ? stagedArmRunner : defaultArmRunner);
    const progressNotes: string[] = [];
    const resultKey = armResultKey(orgKeyOfShard(ctx.shard), runId, fixtureRowId, arm);
    const started = Date.now();
    let output;
    try {
      output = await runner({ arm, config, fixture, complete, progressNotes });
      if (exhausted) throw new Error("Replay budget exhausted");
    } catch (error) {
      const summary = { found: 0, matched: 0, latencyMs: Date.now() - started, usd, planCredits,
        error: exhausted ? "Replay budget exhausted" : describe(error).slice(0, 500) || "Replay failed" };
      if (progressNotes.length) {
        const record: ArmResultRecord = {
          ...summary, arm, fixtureId: fixture.fixtureId, fixtureRowId, config, findings: [],
          notes: [...progressNotes, `interrupted after ${calls} calls`], completedAt: Date.now(),
        };
        // Losing optional diagnostics must never discard the spend already incurred.
        await putJson(bucket, resultKey, record).catch(() => console.warn("prunae: failed to archive interrupted replay notes"));
      }
      return summary;
    }
    const latencyMs = Math.max(0, Math.round(output.latencyMs ?? Date.now() - started));
    const totalUsd = usd + (output.usd ?? 0);
    const totalCredits = planCredits + (output.planCredits ?? 0);
    const matched = matchFindings(output.findings, fixture.groundTruth).matched.length;

    const record: ArmResultRecord = {
      arm,
      fixtureId: fixture.fixtureId,
      fixtureRowId,
      config,
      findings: output.findings,
      notes: output.notes ?? [],
      found: output.findings.length,
      matched,
      latencyMs,
      usd: totalUsd,
      planCredits: totalCredits,
      completedAt: Date.now(),
    };
    await putJson(bucket, resultKey, record);
    return { found: record.found, matched, latencyMs, usd: totalUsd, planCredits: totalCredits };
  },
});

type ArmEvent = { ok: true; summary: ArmSummary } | { ok: false; error: string };

function isArmSummary(value: unknown): value is ArmSummary {
  const o = value as Partial<ArmSummary> | null;
  return !!o && (o.error === undefined || typeof o.error === "string") && typeof o.found === "number" && typeof o.matched === "number" && typeof o.latencyMs === "number" && typeof o.usd === "number" && typeof o.planCredits === "number";
}

/** `onComplete` of an arm item: writes its outcome on the run (live progress) and wakes the workflow. */
export const armSettled = internalMutation({
  args: vOnCompleteArgs,
  handler: (ctx, { context: raw, result }) => {
    const context = raw as { runId?: Id<"backtestRuns">; fixtureRowId?: Id<"backtestFixtures">; arm?: "a" | "b" } | null;
    if (!context?.runId || !context.fixtureRowId || !context.arm) return null;
    const { runId, fixtureRowId, arm } = context;
    const run = ctx.db.get(runId);
    if (!run || run.status !== "running") return null;
    const value: ArmSummary = result.kind === "success" && isArmSummary(result.returnValue)
      ? result.returnValue
      : { found: 0, matched: 0, latencyMs: 0, usd: 0, planCredits: 0,
          error: result.kind === "failed" ? result.error.slice(0, 500) : result.kind === "canceled" ? "canceled" : "the arm returned no result" };
    const event: ArmEvent = value.error === undefined ? { ok: true, summary: value } : { ok: false, error: value.error };
    const fixtureResults = run.fixtureResults.map((r) => (r.fixtureId === fixtureRowId ? { ...r, [arm]: value } : r));
    ctx.db.patch(runId, {
      fixtureResults,
      completedFixtures: fixtureResults.filter((r) => r.a !== undefined && r.b !== undefined).length,
    });
    if (run.workflowId) workflow.sendEvent(ctx, run.workflowId, armEventName(fixtureRowId, arm), event);
    return null;
  },
});

export const finalizeContext = internalQuery({
  args: { runId: v.id("backtestRuns") },
  handler: (ctx, { runId }) => {
    const run = ctx.db.get(runId);
    if (!run) return null;
    const fixtures = run.fixtureIds.map((id) => ctx.db.get(id)).filter((f): f is Doc<"backtestFixtures"> => f !== null);
    return { run, fixtures };
  },
});

const vArmScore = v.object({
  precision: v.number(),
  recall: v.number(),
  f1: v.number(),
  truePositives: v.number(),
  falsePositives: v.number(),
  falseNegatives: v.number(),
  latencyP50Ms: v.number(),
  latencyP90Ms: v.number(),
  usd: v.number(),
  planCredits: v.number(),
});

export const completeBacktest = internalMutation({
  args: {
    runId: v.id("backtestRuns"),
    scoreA: vArmScore,
    scoreB: vArmScore,
    summary: v.any(),
    r2ReportKey: v.string(),
    error: v.optional(v.string()),
  },
  handler: (ctx, { runId, scoreA, scoreB, summary, r2ReportKey, error }) => {
    const run = ctx.db.get(runId);
    if (!run) return null;
    ctx.db.patch(runId, {
      status: error === undefined ? "completed" : "failed",
      scoreA,
      scoreB,
      summary,
      r2ReportKey,
      completedAt: ctx.now,
      ...(error !== undefined ? { error } : {}),
    });
    return null;
  },
});

export const failBacktest = internalMutation({
  args: { runId: v.id("backtestRuns"), error: v.string() },
  handler: (ctx, { runId, error }) => {
    const run = ctx.db.get(runId);
    if (!run || run.status === "completed" || run.status === "failed") return null;
    ctx.db.patch(runId, { status: "failed", error: error.slice(0, 1_000), completedAt: ctx.now });
    return null;
  },
});

export interface FinalizeResult {
  status: "completed" | "failed";
  verdict: string;
  r2ReportKey: string;
  fixturesPaired: number;
}

/** Workflow last step: the paired scorecard of every fixture both arms replayed, archived to R2 and the row. */
export const finalizeBacktest = internalAction({
  args: { runId: v.id("backtestRuns") },
  handler: async (ctx, { runId }): Promise<FinalizeResult> => {
    const data = await ctx.runQuery(internal.quality.finalizeContext, { runId });
    if (!data) throw new Error("backtest run not found");
    const { run, fixtures } = data;
    const org = orgKeyOfShard(ctx.shard);
    const bucket = bucketOf(ctx);
    const armA: BacktestArmFixtureRun[] = [];
    const armB: BacktestArmFixtureRun[] = [];
    const groundTruth: Record<string, QualityFinding[]> = {};
    const findings: Record<string, { a?: unknown[]; b?: unknown[] }> = {};
    const notes: Record<string, { a?: string[]; b?: string[] }> = {};

    for (const fixture of fixtures) {
      const bundle = await getJson<BacktestFixtureBundle>(bucket, fixture.r2FixtureKey);
      groundTruth[fixture._id] = bundle?.groundTruth ?? [];
      const settled = run.fixtureResults.find((r) => r.fixtureId === fixture._id);
      for (const arm of ["a", "b"] as const) {
        const target = arm === "a" ? armA : armB;
        const outcome = settled?.[arm];
        if (!outcome) {
          target.push({ fixtureId: fixture._id, findings: [], latencyMs: 0, usd: 0, planCredits: 0, error: "no result (timed out)" });
          continue;
        }
        const key = armResultKey(org, runId, fixture._id, arm);
        if (outcome.error !== undefined) {
          const partial = await getJson<ArmResultRecord>(bucket, key).catch(() => null);
          if (partial?.error === outcome.error) notes[fixture._id] = { ...notes[fixture._id], [arm]: partial.notes };
          target.push({ fixtureId: fixture._id, findings: [], latencyMs: outcome.latencyMs, usd: outcome.usd, planCredits: outcome.planCredits, error: outcome.error });
          continue;
        }
        const record = await getJson<ArmResultRecord>(bucket, key);
        if (!record || record.error !== undefined) {
          // The findings are lost, but the settled outcome still carries the spend this attempt incurred.
          target.push({ fixtureId: fixture._id, findings: [], latencyMs: outcome.latencyMs, usd: outcome.usd, planCredits: outcome.planCredits, error: "arm result missing from R2" });
          continue;
        }
        target.push({ fixtureId: fixture._id, findings: record.findings, latencyMs: record.latencyMs, usd: record.usd, planCredits: record.planCredits });
        notes[fixture._id] = { ...notes[fixture._id], [arm]: record.notes };
        findings[fixture._id] = { ...findings[fixture._id], [arm]: record.findings };
      }
    }

    const card = computePairedBacktestScorecard(
      { label: run.configA.label, fixtures: armA },
      { label: run.configB.label, fixtures: armB },
      groundTruth,
      { labelA: run.configA.label, labelB: run.configB.label },
    );
    const completedAt = Date.now();
    const reportKey = backtestReportKey(org, runId);
    await putJson(bucket, reportKey, {
      version: 1,
      runId,
      name: run.name,
      configA: run.configA,
      configB: run.configB,
      createdAt: run.createdAt,
      completedAt,
      fixtures: fixtures.map((f) => ({ id: f._id, fixtureId: f.fixtureId, name: f.name, r2Key: f.r2FixtureKey, repoFullName: f.repoFullName, prNumber: f.prNumber })),
      scorecard: card,
      notes,
      attempts: run.fixtureResults,
      findings,
    });

    const failures = card.fixtures.filter((f) => f.skipped !== undefined).map((f) => `${f.fixtureId}: ${f.skipped}`);
    const error = card.fixturesPaired === 0 ? `no fixture was replayed by both arms (${failures.slice(0, 3).join("; ")})`.slice(0, 1_000) : undefined;
    await ctx.runMutation(internal.quality.completeBacktest, {
      runId,
      scoreA: card.a,
      scoreB: card.b,
      summary: {
        verdict: card.verdict,
        deltas: card.deltas,
        fixturesPaired: card.fixturesPaired,
        fixturesSkipped: card.fixturesSkipped,
        diff: card.diff.slice(0, DIFF_ROWS_ON_ROW),
        diffTotal: card.diff.length,
        ...(failures.length > 0 ? { failures: failures.slice(0, 20) } : {}),
      },
      r2ReportKey: reportKey,
      ...(error !== undefined ? { error } : {}),
    });
    return { status: error === undefined ? "completed" : "failed", verdict: card.verdict, r2ReportKey: reportKey, fixturesPaired: card.fixturesPaired };
  },
});

export type BacktestWorkflowResult = FinalizeResult | { status: "skipped"; reason: string };

/** The durable paired replay: enqueue both arms of every fixture, wait for all of them, score. */
export const runBacktest = workflow.define({
  args: { runId: v.id("backtestRuns") },
  handler: async (step, { runId }): Promise<BacktestWorkflowResult> => {
    const begun = await step.runMutation(internal.quality.beginBacktest, { runId });
    if (begun.kind === "skipped") return { status: "skipped", reason: begun.reason };
    await Promise.all(
      begun.fixtureIds.flatMap((fixtureId) =>
        (["a", "b"] as const).map((arm) =>
          step
            .waitForEvent<ArmEvent>(armEventName(fixtureId, arm), { timeoutMs: begun.armTimeoutMs, name: `${arm}:${fixtureId}` })
            .catch((error: unknown): ArmEvent => ({ ok: false, error: describe(error) })),
        ),
      ),
    );
    try {
      return await step.runAction(internal.quality.finalizeBacktest, { runId }, { name: "finalize", retry: { maxAttempts: 2 } });
    } catch (error) {
      const message = describe(error);
      await step.runMutation(internal.quality.failBacktest, { runId, error: `finalize_failed: ${message}` });
      return { status: "failed", verdict: "", r2ReportKey: "", fixturesPaired: 0 };
    }
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Dashboard reads
// ---------------------------------------------------------------------------------------------------------------

type ArmResult = NonNullable<Doc<"backtestRuns">["fixtureResults"][number]["a"]>;

/** Accuracy and latency use complete pairs. Spend counts all attempts, including failed arms. */
function liveScore(run: Doc<"backtestRuns">, groundTruthOf: (id: Id<"backtestFixtures">) => number, arm: "a" | "b") {
  const paired = run.fixtureResults.filter((r) => r.a && r.b && r.a.error === undefined && r.b.error === undefined);
  if (paired.length === 0) return undefined;
  let tp = 0;
  let fp = 0;
  let fn = 0;
  const usd = run.fixtureResults.reduce((n, r) => n + (r[arm]?.usd ?? 0), 0);
  const planCredits = run.fixtureResults.reduce((n, r) => n + (r[arm]?.planCredits ?? 0), 0);
  const latencies: number[] = [];
  for (const r of paired) {
    const result = r[arm] as ArmResult;
    tp += result.matched;
    fp += Math.max(0, result.found - result.matched);
    fn += Math.max(0, groundTruthOf(r.fixtureId) - result.matched);
    latencies.push(result.latencyMs);
  }
  return {
    ...computePrecisionRecallF1(tp, fp, fn),
    truePositives: tp,
    falsePositives: fp,
    falseNegatives: fn,
    latencyP50Ms: percentileOf(latencies, 50),
    latencyP90Ms: percentileOf(latencies, 90),
    usd,
    planCredits,
  };
}

function armView(result: ArmResult | undefined) {
  if (!result || result.error !== undefined) return undefined;
  return { found: result.found, matched: result.matched, latencyMs: result.latencyMs, usd: result.usd };
}

/** Backtest runs of the org, newest first, in the dashboard's `LiveBacktestDoc` shape. */
export const listBacktests = query({
  shard: { org: fromAuth("org") },
  args: {},
  handler: (ctx) => {
    const runs = ctx.db.query("backtestRuns").withIndex("by_created").order("desc").take(50);
    const fixtureCache = new Map<string, Doc<"backtestFixtures"> | null>();
    const fixtureOf = (id: Id<"backtestFixtures">) => {
      if (!fixtureCache.has(id)) fixtureCache.set(id, ctx.db.get(id));
      return fixtureCache.get(id) ?? null;
    };
    return runs.map((run) => {
      const summary = (run.summary ?? null) as { verdict?: string; deltas?: unknown; diff?: unknown[]; fixturesPaired?: number; fixturesSkipped?: number } | null;
      const groundTruthOf = (id: Id<"backtestFixtures">) => fixtureOf(id)?.groundTruthCount ?? 0;
      const scoreA = run.scoreA ?? liveScore(run, groundTruthOf, "a");
      const scoreB = run.scoreB ?? liveScore(run, groundTruthOf, "b");
      const fixtures = run.fixtureIds.flatMap((id) => {
        const f = fixtureOf(id);
        if (!f) return [];
        const result = run.fixtureResults.find((r) => r.fixtureId === id);
        const a = armView(result?.a);
        const b = armView(result?.b);
        return [
          {
            id: f._id,
            repoFullName: f.repoFullName,
            prNumber: f.prNumber,
            title: f.title,
            r2Key: f.r2FixtureKey,
            sizeBytes: f.sizeBytes,
            groundTruth: f.groundTruthCount,
            ...(a ? { a } : {}),
            ...(b ? { b } : {}),
            ...(result?.a?.error !== undefined ? { errorA: result.a.error } : {}),
            ...(result?.b?.error !== undefined ? { errorB: result.b.error } : {}),
          },
        ];
      });
      return {
        _id: run._id,
        name: run.name,
        status: run.status,
        createdAt: run.createdAt,
        ...(run.startedAt !== undefined ? { startedAt: run.startedAt } : {}),
        ...(run.completedAt !== undefined ? { completedAt: run.completedAt } : {}),
        progress: { done: run.completedFixtures, total: run.fixtureIds.length },
        configA: run.configA,
        configB: run.configB,
        ...(scoreA ? { scoreA } : {}),
        ...(scoreB ? { scoreB } : {}),
        fixtures,
        diff: (summary?.diff ?? []) as unknown[],
        ...(summary?.verdict !== undefined ? { verdict: summary.verdict } : {}),
        ...(summary?.deltas !== undefined ? { deltas: summary.deltas } : {}),
        ...(summary?.fixturesPaired !== undefined ? { fixturesPaired: summary.fixturesPaired, fixturesSkipped: summary.fixturesSkipped ?? 0 } : {}),
        ...(run.r2ReportKey !== undefined ? { r2ReportKey: run.r2ReportKey } : {}),
        ...(run.workflowId !== undefined ? { workflowId: run.workflowId } : {}),
        ...(run.error !== undefined ? { error: run.error } : {}),
      };
    });
  },
});

/** One run with its R2 report key and workflow state (tests, tooling). */
export const getBacktest = query({
  shard: { org: fromAuth("org") },
  args: { runId: v.id("backtestRuns") },
  handler: (ctx, { runId }) => {
    const run = ctx.db.get(runId);
    if (!run) return null;
    return { run, workflow: run.workflowId ? workflow.status(ctx, run.workflowId) : null };
  },
});
