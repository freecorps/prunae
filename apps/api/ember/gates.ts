/**
 * Evidence gates: the deterministic stage between "drafts collected" and self-critique (no LLM).
 *
 * ```text
 * finalize-reviewing ─► gates:run ─► critique
 *                         1. thread sync: review threads a maintainer resolved on GitHub close their findings
 *                         2. head files (R2 snapshot cache, GitHub on a miss) + the reviewed diff + rejected memory
 *                         3. runEvidenceGates (@freecorps/prunae-core): quote → change → hedging → memory → absence
 *                         4. per-draft outcome on the finding row (dropped drafts → `dismissed`), re-anchored lines,
 *                            counts in the trace's diagnostics, every outcome in traces/<org>/<reviewId>/gates.json
 * ```
 *
 * The step never fails a review: on any error the drafts go on to critique untouched and the error is noted.
 *
 * `pull_request_review_thread` webhooks (`findings:syncThreadResolution`) close findings between rounds;
 * `gates:refreshCheck` then gives the latest review's check run a new conclusion once nothing is left open.
 *
 * `gates:approveWhenReady` approves a clean review once the required checks it could not wait for pass.
 */
import { refreshPulse } from "./overview";
import { v } from "@freecorps/ember-server";
import {
  checkConclusionFor,
  parseUnifiedDiff,
  runEvidenceGates,
  summarizeGates,
  type AbsenceClaim,
  type DiffFile,
  type GateDraft,
  type GateResult,
  type GateSettings,
  type GateSummary,
  type RejectedFingerprint,
} from "@freecorps/prunae-core";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type ActionCtx } from "./_generated/server";
import { applyThreadResolution } from "./findings";
import {
  bucketOf,
  describe,
  githubFor,
  loadContext,
  loadPrepareRecord,
  nowFn,
  profileOf,
  toSnapshotSource,
  unavailableSource,
  withTimeout,
} from "./reviewPipeline";
import { APPROVAL_RETRY_MS } from "./reviews";
import { SnapshotCache, type SnapshotSource } from "../src/context/snapshotCache.ts";
import { missingPaths } from "../src/review/focus.ts";
import { carriesForward } from "../src/review/publish.ts";
import type { ReviewGitHub } from "../src/review/runtime.ts";
import { getJson, orgKeyOfShard, putJson, traceBase } from "../src/review/trace.ts";

/** Rejections read per review (newest first). */
const REJECTED_MEMORY_LIMIT = 500;
/** Wall-clock bound of the whole gate step; past it, the remaining drafts are kept untouched. */
const GATE_STEP_MS = 30_000;
/** Bound of one head-file read. */
const FILE_READ_MS = 5_000;

const vGateOutcome = v.union(
  v.literal("passed"),
  v.literal("reanchored"),
  v.literal("unanchored"),
  v.literal("quote_not_found"),
  v.literal("unchanged_code"),
  v.literal("hedging"),
  v.literal("previously_rejected"),
  v.literal("absence_refuted"),
);

export interface GateStepSummary extends GateSummary {
  /** Findings closed because their review thread was resolved on GitHub. */
  threadsResolved: number;
  notices: string[];
}

function emptySummary(notices: string[] = [], threadsResolved = 0): GateStepSummary {
  return { checked: 0, kept: 0, dropped: {}, reanchored: 0, unanchored: 0, threadsResolved, notices };
}

/** What the gate step reads from the shard: the drafts to gate, the repository's rejections, open threads. */
export const inputs = internalQuery({
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) => {
    const review = ctx.db.get(reviewId);
    if (!review) return null;
    const prFindings = ctx.db
      .query("findings")
      .withIndex("by_repo_pr", (q) => q.eq("repoId", review.repoId).eq("prNumber", review.prNumber))
      .collect();
    // Deterministic drafts (secret scanner) arrive graded `proven`: the gates leave them alone.
    const drafts = prFindings.filter((f) => f.reviewId === reviewId && f.status === "draft" && f.critiqueGrade === undefined && f.gateOutcome === undefined);
    const rejected = ctx.db
      .query("rejectedFindings")
      .withIndex("by_repo", (q) => q.eq("repoId", review.repoId))
      .order("desc")
      .take(REJECTED_MEMORY_LIMIT);
    const threaded = prFindings.filter((f) => f.githubCommentId !== undefined && (f.status === "posted" || f.resolvedVia === "github_thread")).length;
    return { prNumber: review.prNumber, drafts, rejected, threaded };
  },
});

/** Per-draft outcomes: re-anchored range and symbol on every row, dropped drafts dismissed. */
export const record = internalMutation({
  args: {
    reviewId: v.id("reviews"),
    results: v.array(
      v.object({
        findingId: v.id("findings"),
        outcome: vGateOutcome,
        dropped: v.boolean(),
        line: v.number(),
        endLine: v.optional(v.number()),
        symbol: v.string(),
        detail: v.optional(v.string()),
      }),
    ),
  },
  handler: (ctx, { reviewId, results }) => {
    let dropped = 0;
    for (const r of results) {
      const finding = ctx.db.get(r.findingId);
      if (!finding || finding.reviewId !== reviewId || finding.status !== "draft") continue;
      ctx.db.patch(r.findingId, {
        gateOutcome: r.outcome,
        ...(r.detail !== undefined ? { gateDetail: r.detail.slice(0, 500) } : {}),
        ...(r.symbol !== "" ? { symbol: r.symbol } : {}),
        line: r.line,
        endLine: r.endLine,
        ...(r.dropped ? { status: "dismissed" as const } : {}),
      });
      if (r.dropped) dropped += 1;
    }
    if (dropped) refreshPulse(ctx, reviewId);
    return { dropped };
  },
});

/** Review threads listed at the start of a round: resolved ones close their findings, reopened ones reopen them. */
export const syncThreads = internalMutation({
  args: { reviewId: v.id("reviews"), resolved: v.array(v.number()), unresolved: v.array(v.number()) },
  handler: (ctx, { reviewId, resolved, unresolved }) => {
    const review = ctx.db.get(reviewId);
    if (!review) return { resolved: 0, reopened: 0 };
    return {
      resolved: applyThreadResolution(ctx, review.repoId, review.prNumber, resolved, true).length,
      reopened: applyThreadResolution(ctx, review.repoId, review.prNumber, unresolved, false).length,
    };
  },
});

function gateSettings(values: { "gates.quote": GateSettings["quote"]; "gates.hedging": boolean; "gates.rejected_memory": GateSettings["rejectedMemory"] }): GateSettings {
  return { quote: values["gates.quote"], hedging: values["gates.hedging"], rejectedMemory: values["gates.rejected_memory"] };
}

async function readDiff(bucket: ReturnType<typeof bucketOf>, key: string | undefined): Promise<DiffFile[]> {
  if (key === undefined) return [];
  const object = await bucket.get(key);
  return object ? parseUnifiedDiff(await object.text()) : [];
}

/** Root comment ids of the PR's review threads, split by resolution state. */
async function threadStates(github: ReviewGitHub, owner: string, repo: string, prNumber: number) {
  const threads = await github.listReviewThreads!(owner, repo, prNumber);
  const resolved: number[] = [];
  const unresolved: number[] = [];
  for (const t of threads) {
    const root = t.comments[0]?.databaseId;
    if (root === null || root === undefined) continue;
    (t.isResolved ? resolved : unresolved).push(root);
  }
  return { resolved, unresolved };
}

async function runGates(ctx: ActionCtx, reviewId: Id<"reviews">): Promise<GateStepSummary> {
  const now = nowFn();
  const started = now();
  const context = await loadContext(ctx, reviewId);
  if (!context) throw new Error("review not found");
  if (context.review.status === "canceled") return emptySummary(["review canceled"]);
  const data = await ctx.runQuery(internal.gates.inputs, { reviewId });
  if (!data) throw new Error("review not found");
  const notices: string[] = [];

  let github: ReviewGitHub | null = null;
  let source: SnapshotSource;
  try {
    github = await githubFor(ctx, context.repo);
    source = toSnapshotSource(github);
  } catch (error) {
    source = unavailableSource(describe(error));
  }

  // 1. Thread state: a maintainer may have resolved threads on GitHub since the last round.
  let threadsResolved = 0;
  if (data.threaded > 0 && github?.listReviewThreads) {
    try {
      const states = await withTimeout(threadStates(github, context.repo.owner, context.repo.name, context.review.prNumber), 10_000);
      if (states.ok) {
        const synced = await ctx.runMutation(internal.gates.syncThreads, { reviewId, ...states.value });
        threadsResolved = synced.resolved;
        if (synced.resolved > 0) notices.push(`${synced.resolved} finding(s) closed: their review threads were resolved on GitHub`);
      } else {
        notices.push(`review threads not synced: ${states.error}`);
      }
    } catch (error) {
      notices.push(`review threads not synced: ${describe(error)}`);
    }
  }
  const bucket = bucketOf(ctx);
  const org = orgKeyOfShard(ctx.shard);
  if (data.drafts.length === 0) {
    const empty = emptySummary(notices, threadsResolved);
    await archiveDiagnostics(bucket, context.review.r2TraceKey, empty);
    return empty;
  }

  // 2. Inputs: profile, reviewed diff, head files, head tree.
  const record = await loadPrepareRecord(ctx, bucket, reviewId);
  const profile = profileOf(context, record);
  const settings = gateSettings(profile.values);
  const diffFiles = await readDiff(bucket, context.review.r2DiffKey);
  const cache = new SnapshotCache({ bucket, github: source, owner: context.repo.owner, repo: context.repo.name });
  const headSha = record.pr.headSha;
  const readText = async (path: string): Promise<string | null> => {
    const read = await withTimeout(cache.getText(headSha, path), FILE_READ_MS);
    return read.ok ? read.value : null;
  };
  const headFiles = new Map<string, string | null>();
  await Promise.all([...new Set(data.drafts.map((d) => d.path))].map(async (path) => headFiles.set(path, await readText(path))));

  const drafts: GateDraft[] = data.drafts.map((d) => ({
    id: d._id,
    path: d.path,
    line: d.line,
    ...(d.endLine !== undefined ? { endLine: d.endLine } : {}),
    severity: d.severity,
    category: d.category,
    title: d.title,
    body: d.body,
    ...(d.quote !== undefined ? { quote: d.quote } : {}),
  }));
  const rejected: RejectedFingerprint[] = data.rejected
    // A finding rejected in this very review cannot be a repeat of itself.
    .filter((r) => !data.drafts.some((d) => d._id === r.findingId))
    .map((r) => ({ path: r.path, symbol: r.symbol, category: r.category, tokens: r.tokens, prNumber: r.prNumber, findingId: r.findingId, title: r.title }));

  // The head tree only when a draft makes an absence claim; reads share the snapshot cache with the parts.
  const remaining = () => Math.max(1_000, GATE_STEP_MS - (now() - started));
  const tree = await withTimeout(cache.getTree(headSha), Math.min(10_000, remaining()));
  const absence = tree.ok
    ? { tree: tree.value.files.map((f) => f.path), read: readText, priorityPaths: record.reviewedPaths }
    : undefined;
  if (!tree.ok) notices.push(`absence claims not checked: head tree unavailable (${tree.error})`);
  const extraClaims = (d: GateDraft): AbsenceClaim[] => missingPaths(`${d.title}\n${d.body}`).map((name) => ({ kind: "path", name }));

  const gated = await withTimeout(
    runEvidenceGates({
      prNumber: data.prNumber,
      drafts,
      headFiles,
      diffFiles,
      rejected,
      settings,
      ...(absence ? { absence, extraClaims } : {}),
    }),
    remaining(),
  );
  if (!gated.ok) {
    const skipped = emptySummary([...notices, `evidence gates skipped: ${gated.error}`], threadsResolved);
    await archiveDiagnostics(bucket, context.review.r2TraceKey, skipped);
    return skipped;
  }
  const { results } = gated.value;

  // 3. Outcomes on the rows and in the trace.
  await ctx.runMutation(internal.gates.record, {
    reviewId,
    results: results.map((r: GateResult) => ({
      findingId: r.id as Id<"findings">,
      outcome: r.outcome,
      dropped: r.dropped,
      line: r.line,
      ...(r.endLine !== undefined ? { endLine: r.endLine } : {}),
      symbol: r.symbol,
      ...(r.detail !== undefined ? { detail: r.detail } : {}),
    })),
  });
  const summary = summarizeGates(results);
  try {
    await putJson(bucket, `${traceBase(org, reviewId)}/gates.json`, {
      version: 1,
      reviewId,
      settings,
      summary,
      results: results.map((r) => ({ ...r, title: data.drafts.find((d) => d._id === r.id)?.title, from: data.drafts.find((d) => d._id === r.id)?.line })),
      notices,
    });
  } catch (error) {
    notices.push(`gate trace not archived: ${describe(error)}`);
  }
  const step: GateStepSummary = { ...summary, threadsResolved, notices };
  await archiveDiagnostics(bucket, context.review.r2TraceKey, step);
  const dropped = Object.values(summary.dropped).reduce((n, c) => n + (c ?? 0), 0);
  console.log(`prunae: evidence gates ${reviewId}: ${summary.checked} checked, ${dropped} dropped ${JSON.stringify(summary.dropped)}`);
  return step;
}

/** Adds the gate counts and notices to the archived trace's diagnostics, which the publish step renders. */
async function archiveDiagnostics(bucket: ReturnType<typeof bucketOf>, traceKey: string | undefined, step: GateStepSummary): Promise<void> {
  if (traceKey === undefined) return;
  try {
    const trace = await getJson<{ diagnostics?: Record<string, unknown> }>(bucket, traceKey);
    // The workflow runs this step alone, after the reviewing trace is written and before critique: no concurrent writer.
    if (trace) await putJson(bucket, traceKey, { ...trace, diagnostics: { ...(trace.diagnostics ?? {}), gates: step } });
  } catch (error) {
    console.warn(`prunae: gate diagnostics not archived: ${describe(error)}`);
  }
}

/** The gate step. Never throws: a failure keeps every draft for critique and says why. */
export const run = internalAction({
  args: { reviewId: v.id("reviews") },
  handler: async (ctx, { reviewId }): Promise<GateStepSummary> => {
    try {
      return await runGates(ctx, reviewId);
    } catch (error) {
      return emptySummary([`evidence gates did not run: ${describe(error)}`]);
    }
  },
});

/**
 * After threads were resolved on GitHub: when nothing of the PR is open any more, the latest review's failing check
 * run gets the conclusion a clean review would have had (`neutral` for a partial review, else `success`).
 */
export const refreshCheck = internalAction({
  args: { reviewId: v.id("reviews"), reopened: v.optional(v.boolean()) },
  handler: async (ctx, { reviewId, reopened }) => {
    const context = await loadContext(ctx, reviewId);
    if (!context || context.review.githubCheckRunId === undefined || context.review.status !== "completed") return { updated: false };
    const open = await ctx.runQuery(internal.gates.openFindings, { reviewId });
    // Still open after a resolution: the check already fails with the review's own summary; leave it.
    if (open === null || (open > 0 && reopened !== true)) return { updated: false };
    const verdict = context.review.verdict === "partial" ? "partial" : "approve";
    const conclusion = open > 0 ? "failure" : checkConclusionFor({ verdict, total: 0 });
    const title = open > 0
      ? `${open} finding${open === 1 ? "" : "s"} open · a review thread was reopened on GitHub`
      : verdict === "partial" ? "Partial review · every finding resolved on GitHub" : "Every finding resolved on GitHub";
    const summary = open > 0
      ? "A maintainer reopened a Prunae review thread, so its finding counts as open again."
      : "Every Prunae finding on this pull request was resolved in its review thread. Push a commit or comment `@prunae review` for a new review.";
    try {
      const github = await githubFor(ctx, context.repo);
      await github.updateCheckRun?.(context.repo.owner, context.repo.name, context.review.githubCheckRunId, {
        status: "completed",
        conclusion,
        completedAt: new Date(nowFn()()).toISOString(),
        output: { title, summary },
      });
      return { updated: true, conclusion };
    } catch (error) {
      console.warn(`prunae: check run of ${reviewId} not refreshed: ${describe(error)}`);
      return { updated: false };
    }
  },
});

/**
 * Findings of the review's PR still open (`posted`), `null` when the review is gone. They count as they did for its
 * verdict: all of its own, and the earlier ones that carry forward.
 */
export const openFindings = internalQuery({
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) => {
    const review = ctx.db.get(reviewId);
    if (!review) return null;
    return ctx.db
      .query("findings")
      .withIndex("by_repo_pr", (q) => q.eq("repoId", review.repoId).eq("prNumber", review.prNumber))
      .collect()
      .filter((f) => f.status === "posted" && (f.reviewId === reviewId || carriesForward({ ...f, id: f._id, threaded: f.githubCommentId !== undefined }))).length;
  },
});

/**
 * Whether a clean review may still approve its PR: it is the latest one, and no finding opened since. A finding counts
 * as it does for a verdict (`carriesForward`).
 */
export const canStillApprove = internalQuery({
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) => {
    const review = ctx.db.get(reviewId);
    if (!review || review.verdict !== "approve" || review.status === "canceled" || review.status === "failed") return false;
    // Two looks can be planned at once (checks still running, then the PR leaves draft): only one approves.
    if (review.approvalWithheld === false) return false;
    if (!ctx.db.get(review.repoId)?.enabled) return false;
    const newer = ctx.db.query("reviews")
      .withIndex("by_repo_pr", (q) => q.eq("repoId", review.repoId).eq("prNumber", review.prNumber))
      .collect().some((r) => r._id !== reviewId && r.startedAt >= review.startedAt);
    if (newer) return false;
    return !ctx.db.query("findings")
      .withIndex("by_repo_pr", (q) => q.eq("repoId", review.repoId).eq("prNumber", review.prNumber))
      .collect().some((f) => f.status === "posted" && carriesForward({ ...f, id: f._id, threaded: f.githubCommentId !== undefined }));
  },
});

/**
 * Approves a clean review whose required checks were still running when it was published, or whose PR was a draft. Checks usually outlast the
 * review, and without this Prunae's earlier request for changes would keep blocking the PR. It polls, so it needs no
 * extra webhook subscription, and stops as soon as something other than a running check is in the way.
 */
export const approveWhenReady = internalAction({
  args: { reviewId: v.id("reviews"), attempt: v.number() },
  handler: async (ctx, { reviewId, attempt }): Promise<"approved" | "waiting" | "stopped"> => {
    const context = await loadContext(ctx, reviewId);
    if (!context || !(await ctx.runQuery(internal.gates.canStillApprove, { reviewId }))) return "stopped";
    const { review, repo } = context;
    try {
      const github = await githubFor(ctx, repo);
      const state = await github.approvalState?.(repo.owner, repo.name, review.prNumber, review.baseSha, review.headSha, review.githubCheckRunId);
      if (state === "ready" && github.submitPullRequestReview) {
        await github.submitPullRequestReview(repo.owner, repo.name, review.prNumber, {
          event: "APPROVE",
          body: `The required checks passed, and the review of ${review.headSha.slice(0, 7)} found no issues.`,
          commitId: review.headSha,
        });
        await ctx.runMutation(internal.reviews.recordApproval, { reviewId });
        return "approved";
      }
      if (state !== "pending") return "stopped";
    } catch (error) {
      console.warn(`prunae: approval of ${reviewId} not settled: ${describe(error)}`);
    }
    const wait = APPROVAL_RETRY_MS[attempt + 1];
    if (wait === undefined) return "stopped";
    await ctx.scheduler.runAfter(wait, internal.gates.approveWhenReady, { reviewId, attempt: attempt + 1 });
    return "waiting";
  },
});
