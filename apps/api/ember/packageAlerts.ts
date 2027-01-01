/**
 * Warning about pull requests that take away something other repositories import (per-org shard, dashboard only).
 *
 * ```text
 * reviews → completed (triggers.ts) ─▶ queuePackageCheck: repository indexed as a publisher, another one as a user
 *   run: merge base…head touches a source or manifest → what the packages offer at both commits (source archives, or the
 *     stored index when it is at the merge base) → packageBreaks × the stored indexes of the other repositories
 *   finish: latest review checked again → one `packageAlerts` row, with the number of uses per repository
 *   giveUp: a run that died without an answer becomes `unavailable`
 * locations (action): which repositories and lines, read from their index only after GitHub confirms, with the reader's
 *   own token, that they can open each one
 * ```
 *
 * No model call. It never touches the review: no finding, comment, verdict or check run comes from here. Paths of the
 * other repositories are never copied into the row, so they go away with the index they came from.
 */
import { v } from "@freecorps/ember-server";
import { packageBreaks, usesOfBreaks, type BrokenUse, type PackageIndex, type PublicPackage } from "@freecorps/prunae-core";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, fromAuth, internalAction, internalMutation, internalQuery, type ActionCtx, type DatabaseReader, type MutationCtx } from "./_generated/server";
import { readIndex, rowOf } from "./codeIndex";
import { bucketOf, describeError, githubForRepo, type Bucket } from "./githubAccess";
import { latestReview } from "./intent";
import { indexArchive, isIndexed } from "../src/crossrepo/indexArchive.ts";
import { ArchiveError } from "../src/crossrepo/tar.ts";
import { GitHubAuthError } from "../src/github/auth.ts";
import { COMPARE_MAX_FILES, GitHubApiError, isTransientGitHubError } from "../src/github/client.ts";
import { canOpenRepository } from "../src/github/installationAccess.ts";
import { orgKeyOfShard } from "../src/review/trace.ts";

const RETRY_DELAYS_MS = [60_000, 5 * 60_000];
/** Every attempt ends within this, or the check is given up on. */
const GIVE_UP_MS = 20 * 60_000;
/** Breaks kept per review, the most used first. The rest are counted. */
const MAX_BREAKS = 50;
/** Lines listed per break and repository. */
const MAX_LINES = 20;

function consumersOf(db: DatabaseReader, producer: Id<"repositories">) {
  return db.query("codeIndexes").collect().filter(row => row.imports && row.repoId !== producer && db.get(row.repoId)?.enabled);
}

/** The repository and its index row, while this review may still be checked. */
function eligible(db: DatabaseReader, review: Doc<"reviews"> | null) {
  const repo = review?.status === "completed" ? db.get(review.repoId) : null;
  const row = repo?.enabled ? rowOf({ db }, repo._id) : null;
  return review && repo && row?.exports && latestReview(db, repo, review.prNumber)?._id === review._id ? { repo, row } : null;
}

function alertOf(db: DatabaseReader, reviewId: Id<"reviews">) {
  return db.query("packageAlerts").withIndex("by_review", q => q.eq("reviewId", reviewId)).first() ?? null;
}

export function queuePackageCheck(ctx: Pick<MutationCtx, "db" | "scheduler">, review: Doc<"reviews">) {
  const found = eligible(ctx.db, review);
  if (!found || alertOf(ctx.db, review._id) || !consumersOf(ctx.db, found.repo._id).length) return;
  ctx.db.insert("packageAlerts", { reviewId: review._id, status: "pending", breaks: [], more: 0, unread: 0 });
  ctx.scheduler.runAfter(0, internal.packageAlerts.run, { reviewId: review._id, attempt: 0 });
  ctx.scheduler.runAfter(GIVE_UP_MS, internal.packageAlerts.finish, { reviewId: review._id, result: null });
}

/** What the review page shows: counts only. `null` when nothing that another repository uses went away. */
export function packageSummary(db: DatabaseReader, review: Doc<"reviews">) {
  const alert = alertOf(db, review._id);
  if (!alert || !rowOf({ db }, review.repoId)?.exports) return null;
  // A repository no longer picked takes what was derived from it along.
  const picked = new Set(consumersOf(db, review.repoId).map(row => row.repoId));
  const breaks = alert.breaks.flatMap(({ consumers, ...broken }, index) => {
    const left = consumers.filter(c => picked.has(c.repoId));
    return left.length ? [{ index, ...broken, repositories: left.length, uses: left.reduce((sum, c) => sum + c.uses, 0) }] : [];
  });
  const { status, more, unread, baseSha } = alert;
  if (status === "checked" && !breaks.length && !unread) return null;
  return { status, breaks, more: breaks.length ? more : 0, unread, ...(baseSha !== undefined ? { baseSha } : {}) };
}

export const context = internalQuery({
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) => {
    const review = ctx.db.get(reviewId);
    const found = eligible(ctx.db, review);
    if (!review || !found || alertOf(ctx.db, reviewId)?.status !== "pending") return null;
    return { ...found, review, consumers: consumersOf(ctx.db, found.repo._id) };
  },
});

const vKind = v.union(v.literal("package"), v.literal("entry"), v.literal("name"));
const vBreaks = v.array(v.object({
  kind: vKind, package: v.string(), subpath: v.optional(v.string()), name: v.optional(v.string()), certain: v.boolean(),
  path: v.string(), line: v.number(), consumers: v.array(v.object({ repoId: v.id("repositories"), uses: v.number() })),
}));

/** Settles the check once. `null`: it could not be done. */
export const finish = internalMutation({
  args: {
    reviewId: v.id("reviews"),
    result: v.union(v.null(), v.object({ breaks: vBreaks, more: v.number(), unread: v.number(), baseSha: v.optional(v.string()) })),
  },
  handler: (ctx, { reviewId, result }) => {
    const alert = alertOf(ctx.db, reviewId);
    if (alert?.status !== "pending") return null;
    // Superseded or no longer picked: there is nothing left to report about this review.
    if (!eligible(ctx.db, ctx.db.get(reviewId))) ctx.db.delete(alert._id);
    else ctx.db.patch(alert._id, result ? { status: "checked", ...result } : { status: "unavailable" });
    return null;
  },
});

/** When to try again after `error`. `undefined`: another attempt would not help, or there were enough. */
export function retryDelay(error: unknown, attempt: number): number | undefined {
  const refused = (error instanceof GitHubApiError || error instanceof GitHubAuthError) && !isTransientGitHubError(error);
  return refused || (error instanceof ArchiveError && error.code === "too_large") ? undefined : RETRY_DELAYS_MS[attempt];
}

type Context = { repo: Doc<"repositories">; row: Doc<"codeIndexes">; review: Doc<"reviews">; consumers: Doc<"codeIndexes">[] };
type Result = {
  breaks: (ReturnType<typeof packageBreaks>[number] & { consumers: { repoId: Id<"repositories">; uses: number }[] })[];
  more: number; unread: number; baseSha?: string;
};

/** `null` when something needed is missing for good. */
async function check(ctx: ActionCtx, { repo, row, review, consumers }: Context): Promise<Result | null> {
  const bucket: Bucket | null = bucketOf(ctx);
  const route = await ctx.onShard("global:main").runQuery(internal.installations.resolveRepository, { fullName: repo.fullName });
  const github = route && !route.suspended ? await githubForRepo(ctx, repo) : null;
  if (!bucket || !github?.compareCommits || !github.sourceArchive) return null;
  const { mergeBaseSha, files } = await github.compareCommits(repo.owner, repo.name, review.baseSha, review.headSha);
  const nothing: Result = { breaks: [], more: 0, unread: 0 };
  if (files.length < COMPARE_MAX_FILES && !files.some(f => isIndexed(f.filename) || (f.previousFilename !== null && isIndexed(f.previousFilename)))) return nothing;

  const at = async (sha: string): Promise<{ packages: readonly PublicPackage[]; skipped: readonly string[] }> => {
    // Against the merge base, not the default branch: what was added there meanwhile is not missing here.
    const stored = sha === row.sha ? await readIndex(bucket, orgKeyOfShard(ctx.shard), row) : null;
    if (stored?.packages) return { packages: stored.packages, skipped: stored.skipped };
    const { index } = await indexArchive(await github.sourceArchive!(repo.owner, repo.name, sha), { sha, exports: true, imports: false });
    return { packages: index.packages ?? [], skipped: index.skipped };
  };
  const before = await at(mergeBaseSha);
  const after = await at(review.headSha);
  const gone = packageBreaks(before.packages, after.packages, after.skipped);
  if (!gone.length) return nothing;

  const found = gone.map(broken => ({ ...broken, consumers: [] as { repoId: Id<"repositories">; uses: number }[] }));
  let unread = 0;
  for (const consumer of consumers) {
    const index: PackageIndex | null = await readIndex(bucket, orgKeyOfShard(ctx.shard), consumer);
    if (!index?.uses) {
      unread++;
      continue;
    }
    usesOfBreaks(gone, index).forEach((uses, i) => {
      if (uses.length) found[i]?.consumers.push({ repoId: consumer.repoId, uses: uses.length });
    });
  }
  const weight = (b: (typeof found)[number]) => b.consumers.reduce((sum, c) => sum + c.uses, 0);
  const breaks = found.filter(b => b.consumers.length).sort((a, b) => Number(b.certain) - Number(a.certain) || weight(b) - weight(a));
  return { breaks: breaks.slice(0, MAX_BREAKS), more: Math.max(0, breaks.length - MAX_BREAKS), unread, baseSha: mergeBaseSha };
}

export const run = internalAction({
  args: { reviewId: v.id("reviews"), attempt: v.number() },
  handler: async (ctx, { reviewId, attempt }): Promise<null> => {
    const data = await ctx.runQuery(internal.packageAlerts.context, { reviewId });
    let result: Result | null = null;
    if (data) {
      try {
        result = await check(ctx, data);
      } catch (error) {
        console.warn(`prunae: package check of ${data.repo.fullName}#${data.review.prNumber} failed: ${describeError(error)}`);
        const delay = retryDelay(error, attempt);
        if (delay !== undefined) {
          await ctx.scheduler.runAfter(delay, internal.packageAlerts.run, { reviewId, attempt: attempt + 1 });
          return null;
        }
      }
    }
    await ctx.runMutation(internal.packageAlerts.finish, { reviewId, result });
    return null;
  },
});

export const located = internalQuery({
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) => {
    const review = ctx.db.get(reviewId);
    const alert = review && alertOf(ctx.db, reviewId);
    if (!alert || !rowOf(ctx, review.repoId)?.exports) return null;
    const affected = new Set(alert.breaks.flatMap(b => b.consumers.map(c => c.repoId)));
    return {
      breaks: alert.breaks,
      consumers: consumersOf(ctx.db, review.repoId).flatMap(row => {
        const repo = affected.has(row.repoId) ? ctx.db.get(row.repoId) : null;
        return repo ? [{ row, repo }] : [];
      }),
    };
  },
});

interface Locations {
  /** Affected repositories GitHub did not confirm the reader can open. */
  hidden: number;
  repositories: { fullName: string; sha: string; breaks: { index: number; uses: BrokenUse[]; more: number }[] }[];
}

/**
 * Where the other repositories use what went away, as their latest index has it: a repository that stopped using it
 * since the review comes back with no line. The caller's GitHub token is only sent to GitHub, never logged or stored.
 */
export const locations = action({
  shard: { org: fromAuth("org") },
  args: { reviewId: v.id("reviews"), githubAccessToken: v.optional(v.string()) },
  handler: async (ctx, { reviewId, githubAccessToken }): Promise<Locations | null> => {
    const data = await ctx.runQuery(internal.packageAlerts.located, { reviewId });
    const bucket = bucketOf(ctx);
    if (!data || !bucket) return null;
    const token = githubAccessToken?.trim();
    const out: Locations = { hidden: 0, repositories: [] };
    for (const { row, repo } of data.consumers) {
      if (!token || !(await canOpenRepository(token, repo))) {
        out.hidden++;
        continue;
      }
      const index = await readIndex(bucket, orgKeyOfShard(ctx.shard), row);
      if (!index) continue;
      out.repositories.push({
        fullName: repo.fullName, sha: index.sha,
        breaks: usesOfBreaks(data.breaks, index).flatMap((uses, i) =>
          uses.length ? [{ index: i, uses: uses.slice(0, MAX_LINES), more: Math.max(0, uses.length - MAX_LINES) }] : []),
      });
    }
    return out;
  },
});
