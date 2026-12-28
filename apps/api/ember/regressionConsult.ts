/**
 * Consulting regression memory once a review completes (per-org shard, dashboard only).
 *
 * ```text
 * reviews → completed (triggers.ts) ─▶ queueRegressions: setting on, latest review, active memories ─▶ background lane
 *   run: full PR diff from GitHub → regressionMatches (no model) → ≤ 3 per part → finding verifier, one claim each
 *   over that limit, or a file GitHub did not give: `inconclusive` with the reason, never silence
 *   settled: a run that died without an answer becomes `unavailable`
 *   save: setting, latest review and each memory checked again → regressionChecks rows
 * ```
 *
 * It never touches the review: no finding, comment, verdict or check run comes from here. Archiving a memory hides what
 * was derived from it.
 */
import { v } from "@freecorps/ember-server";
import { vOnCompleteArgs } from "@freecorps/ember-workpool";
import { enclosingSymbolName, locateQuote, parseUnifiedDiff, reviveReviewProfile } from "@freecorps/prunae-core";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type ActionCtx, type DatabaseReader, type MutationCtx } from "./_generated/server";
import { bucketOf, describeError, githubForRepo } from "./githubAccess";
import { analysisModel, latestReview } from "./intent";
import { enqueueLaneAction } from "./llm";
import { regressionsEnabled } from "./regressions";
import { completer } from "./reviewPipeline";
import { SnapshotCache } from "../src/context/snapshotCache.ts";
import { activeEndpoint } from "../src/llm/failover.ts";
import { limitMatches, regressionClaim, regressionMatches, regressionStatus, type RegressionMatch } from "../src/quality/regressions.ts";
import { BudgetTracker, planReviewBudget, resolveBudgetSettings } from "../src/review/budget.ts";
import {
  enclosingSymbolExcerpt, hunkExcerpt, runVerification, surroundingExcerpt, VERIFY_LOOKUP_LIMITS, type VerifyItem,
} from "../src/review/critique.ts";
import { intentDiff } from "../src/review/intent.ts";
import { executeLookups } from "../src/review/lookups.ts";
import { getReviewRuntime } from "../src/review/runtime.ts";
import { orgKeyOfShard, prepareTraceKey, redactText } from "../src/review/trace.ts";

/** Active memories of a repository read per review, newest first. */
const MAX_MEMORIES = 500;
const BUDGET_SECONDS = 300;
/** Only excerpts reach the model, so this bounds parsing, not tokens. */
const DIFF_LIMIT = 1_000_000;

/** The repository, while this review may still be checked. */
function eligible(db: DatabaseReader, review: Doc<"reviews"> | null) {
  const repo = review?.status === "completed" ? db.get(review.repoId) : null;
  return review && repo && regressionsEnabled(db, repo) && latestReview(db, repo, review.prNumber)?._id === review._id ? repo : null;
}

function activeMemories(db: DatabaseReader, repoId: Id<"repositories">) {
  return db.query("regressionMemories").withIndex("by_repo_status", q => q.eq("repoId", repoId).eq("status", "active")).order("desc");
}

export function queueRegressions(ctx: Pick<MutationCtx, "db" | "scheduler">, review: Doc<"reviews">) {
  const repo = eligible(ctx.db, review);
  if (!repo || !activeMemories(ctx.db, repo._id).first()) return;
  ctx.db.patch(review._id, { regressionStatus: "pending" });
  ctx.scheduler.runAfter(0, internal.regressionConsult.start, { reviewId: review._id });
}

export const start = internalMutation({
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) => {
    const review = ctx.db.get(reviewId);
    const repo = eligible(ctx.db, review);
    if (review?.regressionStatus !== "pending") return;
    const { endpoint, model } = repo ? analysisModel(ctx.db, repo) : {};
    if (!endpoint || !model) {
      ctx.db.patch(reviewId, { regressionStatus: repo ? "unavailable" : undefined });
      return;
    }
    enqueueLaneAction(ctx, {
      endpointId: endpoint._id, stage: "regression", lane: "background", fn: internal.regressionConsult.run,
      args: { reviewId, endpointId: endpoint._id, model }, onComplete: internal.regressionConsult.settled, context: { reviewId },
    });
  },
});

/** The lane item is over. Only a run that died without reporting is still pending here. */
export const settled = internalMutation({
  args: vOnCompleteArgs,
  handler: (ctx, { context }) => {
    const id = ctx.db.normalizeId("reviews", String((context as { reviewId?: unknown } | undefined)?.reviewId ?? ""));
    const review = id ? ctx.db.get(id) : null;
    if (review?.regressionStatus !== "pending") return;
    ctx.db.patch(review._id, { regressionStatus: eligible(ctx.db, review) ? "unavailable" : undefined });
  },
});

/** What the review page shows: failures that came back, checks nobody could settle, and a comparison still going. */
export function regressionSummary(db: DatabaseReader, review: Doc<"reviews">) {
  const repo = db.get(review.repoId);
  if (!review.regressionStatus || !repo || !regressionsEnabled(db, repo)) return null;
  const checks = db.query("regressionChecks").withIndex("by_review", q => q.eq("reviewId", review._id)).collect().flatMap(check => {
    const memory = db.get(check.memoryId);
    return check.status === "cleared" || memory?.status !== "active" ? [] : [{
      id: check._id, status: check.status, path: check.path, line: check.line, ...(check.reason ? { reason: check.reason } : {}),
      condition: memory.condition, prNumber: memory.prNumber, fixSha: memory.fixSha, fixKind: memory.fixKind,
    }];
  });
  const pending = review.regressionStatus === "pending";
  if (review.regressionStatus === "checked" && !checks.length) return null;
  return { unavailable: review.regressionStatus === "unavailable", ...(pending ? { pending } : {}), checks };
}

export const context = internalQuery({
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) => {
    const review = ctx.db.get(reviewId);
    const repo = eligible(ctx.db, review);
    if (!review || !repo || review.regressionStatus !== "pending") return null;
    const parts = ctx.db.query("reviewParts").withIndex("by_review", q => q.eq("reviewId", reviewId)).collect().map(({ files }) => ({ files }));
    return { repo, review, parts, memories: activeMemories(ctx.db, repo._id).take(MAX_MEMORIES), endpoint: analysisModel(ctx.db, repo).endpoint,
      endpoints: ctx.db.query("llmEndpoints").collect() };
  },
});

const vStatus = v.union(v.literal("alert"), v.literal("cleared"), v.literal("inconclusive"));

export const save = internalMutation({
  args: {
    reviewId: v.id("reviews"),
    /** `null`: the memories could not be compared with the pull request. */
    checks: v.union(v.null(), v.array(v.object({
      memoryId: v.id("regressionMemories"), path: v.string(), line: v.number(), status: vStatus, reason: v.optional(v.string()),
    }))),
  },
  handler: (ctx, { reviewId, checks }) => {
    const review = ctx.db.get(reviewId);
    if (review?.regressionStatus !== "pending") return;
    // Superseded or switched off meanwhile: there is nothing left to report about this review.
    const current = eligible(ctx.db, review) !== null;
    if (!checks || !current) {
      ctx.db.patch(reviewId, { regressionStatus: current ? "unavailable" : undefined });
      return;
    }
    for (const check of checks) {
      if (ctx.db.get(check.memoryId)?.status !== "active") continue;
      ctx.db.insert("regressionChecks", { ...check, reviewId, createdAt: ctx.now });
    }
    ctx.db.patch(reviewId, { regressionStatus: "checked" });
  },
});

type RunArgs = { reviewId: Id<"reviews">; endpointId: Id<"llmEndpoints">; model: string };

/** The checks to save, or `null` when something needed was missing. An empty list means nothing was undone. */
async function consult(ctx: ActionCtx, { reviewId, endpointId, model }: RunArgs) {
  const data = await ctx.runQuery(internal.regressionConsult.context, { reviewId });
  if (!data) return [];
  const { repo, review, parts } = data;
  const route = await ctx.onShard("global:main").runQuery(internal.installations.resolveRepository, { fullName: repo.fullName });
  const github = route && !route.suspended ? await githubForRepo(ctx, repo) : null;
  const bucket = bucketOf(ctx);
  if (!github || !bucket) return null;
  const pr = await github.getPullRequest(repo.owner, repo.name, review.prNumber);
  // Merged or closed is no reason to stop: a bug that came back with a quick merge is the one that matters most.
  if (pr.head.sha !== review.headSha) return [];

  // The review's own diff may hold only its incremental round, and a correction can be undone in an earlier one.
  const raw = await github.getPullRequestDiff(repo.owner, repo.name, review.prNumber);
  const prepared = await bucket.get(prepareTraceKey(orgKeyOfShard(ctx.shard), reviewId));
  const profile = prepared ? reviveReviewProfile((await prepared.json() as { profile?: unknown }).profile) : null;
  if (!profile && review.r2DiffKey) return null;
  if (raw.length > DIFF_LIMIT) return null;
  const files = parseUnifiedDiff(redactText(intentDiff(raw, profile?.values["paths.ignore"] ?? [], DIFF_LIMIT)));

  const cache = new SnapshotCache({ bucket, owner: repo.owner, repo: repo.name, github });
  const text = (sha: string, path: string) => cache.getText(sha, path).catch(() => null);
  /** `null`: the file could not be read, so nobody knows. */
  const sameSymbol = async (match: RegressionMatch): Promise<boolean | null> => {
    if (match.samePath) return true;
    if (!match.memory.symbol) return false;
    const source = await cache.getText(match.memory.change === "added" ? pr.base.sha : pr.head.sha, match.sourcePath).catch(() => undefined);
    if (source === undefined) return null;
    const at = source ? locateQuote(source, match.lines[0] ?? "", match.line) : null;
    return source !== null && at?.status === "found" &&
      enclosingSymbolName(source, match.sourcePath, at.location.line, at.location.endLine) === match.memory.symbol;
  };
  const found = regressionMatches(data.memories.map(({ _id, ...memory }) => ({ ...memory, id: _id })), files);
  const same = await Promise.all(found.map(sameSymbol));
  const { kept: matches, skipped } = limitMatches(found.filter((_, i) => same[i]), parts);
  const settling = new Set([...matches, ...skipped].map(match => match.memory.id));
  const unread = found.filter((match, i) => same[i] === null && !settling.has(match.memory.id) && settling.add(match.memory.id));
  const unsettled = [
    ...skipped.map(match => ({ match, reason: "Not checked: this pull request touches more remembered corrections than one review checks." })),
    ...unread.map(match => ({ match, reason: "Not checked: a file could not be read from GitHub." })),
  ].map(({ match: { memory, path, line }, reason }) => ({ memoryId: memory.id, path, line, status: "inconclusive" as const, reason }));
  if (!matches.length) return unsettled;

  const items = await Promise.all(matches.map(async (match): Promise<VerifyItem> => {
    const head = await text(pr.head.sha, match.path);
    const symbol = enclosingSymbolExcerpt(head, match.path, match.line, undefined);
    return { draft: regressionClaim(match), material: {
      hunk: hunkExcerpt(files.find(f => f.newPath === match.path), match.line, undefined, 12),
      surrounding: redactText(surroundingExcerpt(head, match.line, undefined)),
      ...(symbol ? { symbol: redactText(symbol) } : {}),
    } };
  }));
  // Reading GitHub took a while: the setting or the endpoint may have changed.
  const fresh = await ctx.runQuery(internal.regressionConsult.context, { reviewId });
  if (!fresh) return [];
  if (fresh.endpoint?._id !== endpointId) return null;
  const runtime = getReviewRuntime();
  const now = runtime.now ?? Date.now;
  const { results } = await runVerification({
    owner: repo.owner, repo: repo.name, number: review.prNumber, title: pr.title, author: pr.author?.login ?? "",
    description: redactText(pr.body ?? ""), baseSha: pr.base.sha, headSha: pr.head.sha,
  }, items, {
    complete: completer(ctx, activeEndpoint(fresh.endpoint, fresh.endpoints, now()), reviewId, fresh.endpoints, "regression"),
    budget: new BudgetTracker(planReviewBudget(now(), resolveBudgetSettings({ timeBudgetSeconds: BUDGET_SECONDS })), now),
    model,
    // This action holds one background slot, so it makes one call at a time.
    concurrency: 1,
    ...(profile ? { rounds: profile.values["verify.rounds"] } : {}),
    lookups: calls => executeLookups(calls, {
      source: cache, headSha: pr.head.sha, baseSha: pr.base.sha, priorityPaths: files.map(f => f.newPath),
      limits: { ...VERIFY_LOOKUP_LIMITS, ...runtime.lookupLimits },
    }, now),
  });
  const current = await github.getPullRequest(repo.owner, repo.name, review.prNumber);
  if (current.head.sha !== review.headSha) return [];
  return [...matches.map(({ memory, path, line }, i) => {
    const verdict = results[i]?.verdict;
    return { memoryId: memory.id, path, line, status: regressionStatus(verdict, files), ...(verdict?.reason ? { reason: redactText(verdict.reason) } : {}) };
  }), ...unsettled];
}

export const run = internalAction({
  args: { reviewId: v.id("reviews"), endpointId: v.id("llmEndpoints"), model: v.string() },
  handler: async (ctx, args): Promise<void> => {
    const checks = await consult(ctx, args).catch((error: unknown) => {
      console.warn(`prunae: regression memory not consulted: ${describeError(error)}`);
      return null;
    });
    await ctx.runMutation(internal.regressionConsult.save, { reviewId: args.reviewId, checks });
  },
});
