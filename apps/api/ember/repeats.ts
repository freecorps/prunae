/**
 * Functions a pull request adds that the repository already has (per-org shard, dashboard only).
 *
 * ```text
 * reviews → completed (triggers.ts) ─▶ queueRepeats: setting on, latest review
 *   scan: full PR diff → functions it adds (none: done, nothing downloaded) → source archive of the head, compared by words
 *     (`packages/core/src/repeats.ts`) → at most MAX_PAIRS pairs, positions only
 *   found: pairs judged in an earlier round of the pull request keep their answer; the rest take one background lane item
 *   judge: both functions of each pair, read at the head again → one model call → repeats or different
 * ```
 *
 * Without a pair there is no model call. It never touches the review: no finding, comment, verdict or check run comes from
 * here. The row holds names, positions and the model's sentence, no code.
 */
import { v } from "@freecorps/ember-server";
import { vOnCompleteArgs } from "@freecorps/ember-workpool";
import { parseUnifiedDiff, reviveReviewProfile, type FunctionSource } from "@freecorps/prunae-core";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type ActionCtx, type DatabaseReader, type MutationCtx } from "./_generated/server";
import { bucketOf, describeError, githubForRepo } from "./githubAccess";
import { analysisModel, latestReview } from "./intent";
import { enqueueLaneAction } from "./llm";
import { sha256Hex } from "./localReviews";
import { retryDelay } from "./packageAlerts";
import { orgProfileLayer, repoProfileLayer } from "./profiles";
import { completer } from "./reviewPipeline";
import { SnapshotCache } from "../src/context/snapshotCache.ts";
import { activeEndpoint } from "../src/llm/failover.ts";
import { intentDiff } from "../src/review/intent.ts";
import { addedFunctions, findRepeats, functionText, judgeRepeats, type RepeatVerdict } from "../src/review/repeats.ts";
import { getReviewRuntime } from "../src/review/runtime.ts";
import { orgKeyOfShard, prepareTraceKey } from "../src/review/trace.ts";

/** Pairs compared per review, the closest first. The rest are counted. */
const MAX_PAIRS = 5;
/** Every attempt to scan ends within this, or the check is given up on. */
const GIVE_UP_MS = 20 * 60_000;
const DIFF_LIMIT = 1_000_000;

function enabled(db: DatabaseReader, repo: Doc<"repositories">): boolean {
  return repo.enabled && (repoProfileLayer(repo).layer["repeats.enabled"]
    ?? orgProfileLayer(db.query("orgSettings").first() ?? null).layer["repeats.enabled"] ?? false);
}

/** The repository, while this review may still be checked. */
function eligible(db: DatabaseReader, review: Doc<"reviews"> | null) {
  const repo = review?.status === "completed" ? db.get(review.repoId) : null;
  return review && repo && enabled(db, repo) && latestReview(db, repo, review.prNumber)?._id === review._id ? repo : null;
}

function checkOf(db: DatabaseReader, reviewId: Doc<"reviews">["_id"]) {
  return db.query("repeatChecks").withIndex("by_review", q => q.eq("reviewId", reviewId)).first() ?? null;
}

export function queueRepeats(ctx: Pick<MutationCtx, "db" | "scheduler">, review: Doc<"reviews">) {
  if (!eligible(ctx.db, review) || checkOf(ctx.db, review._id)) return;
  const reviewId = review._id;
  ctx.db.insert("repeatChecks", { reviewId, repoId: review.repoId, prNumber: review.prNumber, status: "scanning", pairs: [], more: 0 });
  ctx.scheduler.runAfter(0, internal.repeats.scan, { reviewId, attempt: 0 });
  ctx.scheduler.runAfter(GIVE_UP_MS, internal.repeats.giveUp, { reviewId });
}

/** What the review page shows. `null` when nothing is repeated. */
export function repeatSummary(db: DatabaseReader, review: Doc<"reviews">) {
  const check = checkOf(db, review._id);
  const repo = check && db.get(review.repoId);
  if (!check || !repo || !enabled(db, repo)) return null;
  const { pairs, more } = check;
  const status = check.status === "scanning" || check.status === "judging" ? "pending" as const : check.status;
  const repeats = pairs.flatMap(({ same, added, existing, reason }) => same ? [{ added, existing, reason: reason ?? "" }] : []);
  const unsettled = status === "checked" ? more + pairs.filter(p => p.same === undefined).length : 0;
  return status === "checked" && !repeats.length && !unsettled ? null : { status, repeats, unsettled };
}

/** Ends a check. Superseded or switched off meanwhile: there is nothing left to report about this review. */
function settle(ctx: Pick<MutationCtx, "db">, check: Doc<"repeatChecks">, status: "checked" | "unavailable") {
  if (eligible(ctx.db, ctx.db.get(check.reviewId))) ctx.db.patch(check._id, { status });
  else ctx.db.delete(check._id);
}

const byReview = { reviewId: v.id("reviews") };

export const context = internalQuery({
  args: byReview,
  handler: (ctx, { reviewId }) => {
    const review = ctx.db.get(reviewId);
    const repo = eligible(ctx.db, review);
    const check = checkOf(ctx.db, reviewId);
    if (!review || !repo || !check) return null;
    return { review, repo, check, endpoint: analysisModel(ctx.db, repo).endpoint, endpoints: ctx.db.query("llmEndpoints").collect() };
  },
});

export const giveUp = internalMutation({
  args: byReview,
  handler: (ctx, { reviewId }) => {
    const check = checkOf(ctx.db, reviewId);
    if (check?.status === "scanning") settle(ctx, check, "unavailable");
    return null;
  },
});

/** The lane item is over. Only a run that died without reporting is still judging here. */
export const settled = internalMutation({
  args: vOnCompleteArgs,
  handler: (ctx, { context }) => {
    const id = ctx.db.normalizeId("reviews", String((context as { reviewId?: unknown } | undefined)?.reviewId ?? ""));
    const check = id && checkOf(ctx.db, id);
    if (check && check.status === "judging") settle(ctx, check, "unavailable");
  },
});

const vFunction = v.object({ name: v.string(), path: v.string(), line: v.number(), endLine: v.number() });

export const found = internalMutation({
  args: {
    ...byReview,
    /** `null`: the functions could not be compared. */
    result: v.union(v.null(), v.object({ pairs: v.array(v.object({ key: v.string(), added: vFunction, existing: vFunction })), more: v.number() })),
  },
  handler: (ctx, { reviewId, result }) => {
    const check = checkOf(ctx.db, reviewId);
    if (check?.status !== "scanning") return null;
    const repo = eligible(ctx.db, ctx.db.get(reviewId));
    if (!repo || !result) return void settle(ctx, check, "unavailable");
    const earlier = ctx.db.query("repeatChecks").withIndex("by_pr", q => q.eq("repoId", check.repoId).eq("prNumber", check.prNumber)).order("desc").take(20)
      .flatMap(row => row.pairs.filter(p => p.same !== undefined));
    const pairs = result.pairs.map(pair => {
      const known = earlier.find(p => p.key === pair.key);
      return { ...pair, ...(known?.same !== undefined ? { same: known.same } : {}), ...(known?.reason !== undefined ? { reason: known.reason } : {}) };
    });
    ctx.db.patch(check._id, { pairs, more: result.more });
    if (pairs.every(p => p.same !== undefined)) return void settle(ctx, check, "checked");
    const { endpoint, model } = analysisModel(ctx.db, repo);
    if (!endpoint || !model) return void settle(ctx, check, "unavailable");
    ctx.db.patch(check._id, { status: "judging" });
    enqueueLaneAction(ctx, {
      endpointId: endpoint._id, stage: "repeats", lane: "background", fn: internal.repeats.judge,
      args: { reviewId, endpointId: endpoint._id, model }, onComplete: internal.repeats.settled, context: { reviewId },
    });
    return null;
  },
});

export const judged = internalMutation({
  args: { ...byReview, verdicts: v.array(v.object({ id: v.string(), same: v.boolean(), reason: v.string() })) },
  handler: (ctx, { reviewId, verdicts }) => {
    const check = checkOf(ctx.db, reviewId);
    if (check?.status !== "judging") return null;
    const pairs = check.pairs.map(pair => {
      const verdict = verdicts.find(found => found.id === pair.key);
      return verdict ? { ...pair, same: verdict.same, reason: verdict.reason } : pair;
    });
    ctx.db.patch(check._id, { pairs });
    settle(ctx, check, verdicts.length ? "checked" : "unavailable");
    return null;
  },
});

/** GitHub and the head's files, or `null` when access is gone. */
async function open(ctx: ActionCtx, repo: Doc<"repositories">) {
  const route = await ctx.onShard("global:main").runQuery(internal.installations.resolveRepository, { fullName: repo.fullName });
  const github = route && !route.suspended ? await githubForRepo(ctx, repo) : null;
  const bucket = bucketOf(ctx);
  return github && bucket ? { github, bucket, cache: new SnapshotCache({ bucket, owner: repo.owner, repo: repo.name, github }) } : null;
}

type Pair = { key: string; added: FunctionSource; existing: FunctionSource };

/** `null` when something needed is missing for good. */
async function search(ctx: ActionCtx, review: Doc<"reviews">, repo: Doc<"repositories">): Promise<{ pairs: Pair[]; more: number } | null> {
  const access = await open(ctx, repo);
  if (!access?.github.sourceArchive) return null;
  const { github, bucket, cache } = access;
  const prepared = await bucket.get(prepareTraceKey(orgKeyOfShard(ctx.shard), review._id));
  const profile = prepared ? reviveReviewProfile((await prepared.json() as { profile?: unknown }).profile) : null;
  if (!profile && review.r2DiffKey) return null;
  const exclude = profile?.values["paths.ignore"] ?? [];
  // The review's own diff may hold only its incremental round.
  const raw = await github.getPullRequestDiff(repo.owner, repo.name, review.prNumber);
  if (raw.length > DIFF_LIMIT) return null;
  const read = (path: string) => cache.getText(review.headSha, path);
  const added = await addedFunctions(parseUnifiedDiff(intentDiff(raw, exclude, DIFF_LIMIT)), exclude, read);
  if (!added.length) return { pairs: [], more: 0 };
  const candidates = await findRepeats(await github.sourceArchive!(repo.owner, repo.name, review.headSha), added, exclude);
  const pairs: Pair[] = [];
  for (const { added: { name, path, line, endLine }, existing } of candidates.slice(0, MAX_PAIRS)) {
    const pair = { added: { name, path, line, endLine }, existing };
    const code = await readPair(read, pair);
    // Of the code itself: a later round that touches neither function asks nothing again.
    if (code) pairs.push({ key: await sha256Hex(JSON.stringify([path, code.added, existing.path, code.existing])), ...pair });
  }
  return { pairs, more: candidates.length - pairs.length };
}

async function readPair(read: (path: string) => Promise<string | null>, { added, existing }: Omit<Pair, "key">) {
  const [a, b] = await Promise.all([read(added.path), read(existing.path)]);
  return a !== null && b !== null ? { added: functionText(a, added), existing: functionText(b, existing) } : null;
}

export const scan = internalAction({
  args: { ...byReview, attempt: v.number() },
  handler: async (ctx, { reviewId, attempt }): Promise<null> => {
    const data = await ctx.runQuery(internal.repeats.context, { reviewId });
    let result: Awaited<ReturnType<typeof search>> = null;
    if (data?.check.status === "scanning") {
      try {
        result = await search(ctx, data.review, data.repo);
      } catch (error) {
        console.warn(`prunae: repeated functions of ${data.repo.fullName}#${data.review.prNumber} not compared: ${describeError(error)}`);
        const delay = retryDelay(error, attempt);
        if (delay !== undefined) {
          await ctx.scheduler.runAfter(delay, internal.repeats.scan, { reviewId, attempt: attempt + 1 });
          return null;
        }
      }
    }
    await ctx.runMutation(internal.repeats.found, { reviewId, result });
    return null;
  },
});

export const judge = internalAction({
  args: { ...byReview, endpointId: v.id("llmEndpoints"), model: v.string() },
  handler: async (ctx, { reviewId, endpointId, model }): Promise<null> => {
    let verdicts: RepeatVerdict[] = [];
    try {
      const data = await ctx.runQuery(internal.repeats.context, { reviewId });
      const access = data && await open(ctx, data.repo);
      if (data?.endpoint?._id === endpointId && access) {
        const { review, check, endpoint, endpoints } = data;
        const questions = (await Promise.all(check.pairs.filter(p => p.same === undefined).map(async pair => {
          const code = await readPair(path => access.cache.getText(review.headSha, path), pair);
          const side = (f: FunctionSource, text: string) => ({ name: f.name, path: f.path, code: text });
          return code ? [{ id: pair.key, added: side(pair.added, code.added), existing: side(pair.existing, code.existing) }] : [];
        }))).flat();
        const now = getReviewRuntime().now ?? Date.now;
        const complete = completer(ctx, activeEndpoint(endpoint, endpoints, now()), reviewId, endpoints, "repeats");
        if (questions.length) verdicts = await judgeRepeats(request => complete(request, { label: "repeats", stage: "critique" }), model, questions);
      }
    } catch (error) {
      console.warn(`prunae: repeated functions not judged: ${describeError(error)}`);
    }
    await ctx.runMutation(internal.repeats.judged, { reviewId, verdicts });
    return null;
  },
});
