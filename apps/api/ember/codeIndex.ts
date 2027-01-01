/**
 * Package index of the repositories a member picked (cross-repository intelligence, per-org shard).
 *
 * ```text
 * setRoles / refresh / push to the default branch ─▶ request: new run ─▶ build (action):
 *   head of the default branch → its source archive from GitHub → names each package offers, packages each file uses
 *   → R2 code-index/<org>/<id>/<run>.json ─▶ finish: the row points at it, the one before is deleted
 * roles off, repository removed from the GitHub App, access lost ─▶ the index is deleted
 * ```
 *
 * Off until someone picks a repository. Only names, paths, line numbers and declared versions are kept, no code. No model
 * call, nothing on GitHub, and `list` answers with counts only: where a private repository uses a package is told by
 * `packageAlerts.ts`, behind a check that the reader can open that repository.
 */
import { EmberError, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { fromAuth, internalAction, internalMutation, mutation, query, type ActionCtx, type DatabaseReader, type MutationCtx } from "./_generated/server";
import { bucketOf, describeError, githubForRepo, type Bucket } from "./githubAccess";
import { auditLog } from "./rules";
import { indexArchive, type StoredIndex } from "../src/crossrepo/indexArchive.ts";
import { ArchiveError } from "../src/crossrepo/tar.ts";
import { GitHubAuthError } from "../src/github/auth.ts";
import { GitHubApiError, isTransientGitHubError } from "../src/github/client.ts";
import { orgKeyOfShard } from "../src/review/trace.ts";

/** Pushes often come in a row: a later one within this replaces the run before it starts. */
const PUSH_DELAY_MS = 10_000;
const RETRY_DELAYS_MS = [60_000, 5 * 60_000];
/** Every attempt of a run ends within this, or the run is given up on. */
const GIVE_UP_MS = 14 * 60_000;
const HOUR_MS = 3_600_000;

const objectKey = (org: string, id: string, run: number) => `code-index/${encodeURIComponent(org)}/${encodeURIComponent(id)}/${run}.json`;

const vCounts = v.object({ files: v.number(), packages: v.number(), names: v.number(), uses: v.number(), skipped: v.number() });

export function rowOf(ctx: { db: DatabaseReader }, repoId: Id<"repositories">): Doc<"codeIndexes"> | null {
  return ctx.db.query("codeIndexes").withIndex("by_repo", q => q.eq("repoId", repoId)).first() ?? null;
}

/** The stored index of a repository, or `null` when there is none (yet, or any more). */
export async function readIndex(bucket: Bucket, org: string, row: Doc<"codeIndexes">): Promise<StoredIndex | null> {
  const object = row.storedRun === undefined ? null : await bucket.get(objectKey(org, row._id, row.storedRun));
  return object ? await object.json() as StoredIndex : null;
}

function deleteObject(ctx: MutationCtx, id: Id<"codeIndexes">, run: number | undefined): void {
  if (run !== undefined) ctx.scheduler.runAfter(0, internal.codeIndex.purge, { id, run });
}

/** Starts a run; the one going, if any, is ignored when it ends. */
function request(ctx: MutationCtx, row: Doc<"codeIndexes">, delayMs: number, force: boolean): void {
  const run = row.run + 1;
  ctx.db.patch(row._id, { run, status: "queued", error: undefined, updatedAt: ctx.now });
  ctx.scheduler.runAfter(delayMs, internal.codeIndex.build, { id: row._id, run, force, attempt: 0 });
  ctx.scheduler.runAfter(delayMs + GIVE_UP_MS, internal.codeIndex.giveUp, { id: row._id, run });
}

/** Drops a repository's selection and index. */
export function forgetIndex(ctx: MutationCtx, repoId: Id<"repositories">): void {
  const row = rowOf(ctx, repoId);
  if (!row) return;
  deleteObject(ctx, row._id, row.storedRun);
  ctx.db.delete(row._id);
}

/** The repositories picked, with the state of their index. */
export const list = query({
  shard: { org: fromAuth("org") },
  args: {},
  handler: ctx => ctx.db.query("codeIndexes").collect().flatMap(row => {
    const repo = ctx.db.get(row.repoId);
    return repo ? [{
      repoId: row.repoId, fullName: repo.fullName, exports: row.exports, imports: row.imports, status: row.status,
      ...(row.error !== undefined ? { error: row.error } : {}),
      ...(row.sha !== undefined ? { sha: row.sha } : {}), ...(row.indexedAt !== undefined ? { indexedAt: row.indexedAt } : {}),
      ...(row.counts !== undefined ? { counts: row.counts } : {}),
    }] : [];
  }).sort((a, b) => (a.fullName < b.fullName ? -1 : 1)),
});

/** Picks what a repository is indexed for: the packages it publishes, the packages it uses, both, or nothing. */
export const setRoles = mutation({
  shard: { org: fromAuth("org") },
  args: { repoId: v.id("repositories"), exports: v.boolean(), imports: v.boolean() },
  handler: (ctx, { repoId, exports, imports }) => {
    ctx.auth.require();
    if (!ctx.db.get(repoId)?.enabled) throw new EmberError("NotFound", "Repository is not installed");
    const row = rowOf(ctx, repoId);
    if ((row?.exports ?? false) === exports && (row?.imports ?? false) === imports) return null;
    auditLog.log(ctx, { action: "code_index.roles_updated", target: repoId, data: { exports, imports } });
    if (!exports && !imports) {
      forgetIndex(ctx, repoId);
      return null;
    }
    const id = row?._id ?? ctx.db.insert("codeIndexes", { repoId, exports, imports, status: "queued", run: 0, updatedAt: ctx.now });
    if (row) {
      // The stored index answers other questions than the ones now asked.
      deleteObject(ctx, id, row.storedRun);
      ctx.db.patch(id, { exports, imports, sha: undefined, storedRun: undefined, counts: undefined, indexedAt: undefined });
    }
    const current = ctx.db.get(id);
    if (current) request(ctx, current, 0, true);
    return null;
  },
});

/** Reads the repository again, even when its head did not move. */
export const refresh = mutation({
  shard: { org: fromAuth("org") },
  args: { repoId: v.id("repositories") },
  handler: (ctx, { repoId }) => {
    ctx.auth.require();
    const row = rowOf(ctx, repoId);
    if (!row) throw new EmberError("NotFound", "This repository is not indexed");
    if (row.status === "ready" || row.status === "failed") request(ctx, row, 0, true);
    return null;
  },
});

/** A push to the default branch. Whether the repository is indexed. */
export const pushed = internalMutation({
  args: { githubRepoId: v.number() },
  handler: (ctx, { githubRepoId }) => {
    const repo = ctx.db.query("repositories").withIndex("by_github_repo_id", q => q.eq("githubRepoId", githubRepoId)).first();
    const row = repo?.enabled ? rowOf(ctx, repo._id) : null;
    if (!row) return false;
    request(ctx, row, PUSH_DELAY_MS, false);
    return true;
  },
});

const vRun = { id: v.id("codeIndexes"), run: v.number() };

export const begin = internalMutation({
  args: vRun,
  handler: (ctx, { id, run }) => {
    const row = ctx.db.get(id);
    if (!row || row.run !== run || (row.status !== "queued" && row.status !== "indexing")) return null;
    const repo = ctx.db.get(row.repoId);
    if (!repo?.enabled) return null;
    ctx.db.patch(id, { status: "indexing", updatedAt: ctx.now });
    return { row, repo };
  },
});

/** Settles a run. One replaced meanwhile changes nothing, and what it stored is deleted. */
export const finish = internalMutation({
  args: {
    ...vRun,
    outcome: v.union(
      v.object({ kind: v.literal("stored"), sha: v.string(), counts: vCounts }),
      v.object({ kind: v.literal("unchanged") }),
      /** `lost`: the repository can no longer be read, so neither can what was read from it. */
      v.object({ kind: v.literal("failed"), error: v.string(), lost: v.boolean() }),
    ),
  },
  handler: (ctx, { id, run, outcome }) => {
    const row = ctx.db.get(id);
    if (!row || row.run !== run || (row.status !== "queued" && row.status !== "indexing")) {
      // The same run told twice must not lose its own index.
      if (outcome.kind === "stored" && row?.storedRun !== run) deleteObject(ctx, id, run);
      return null;
    }
    if (outcome.kind === "stored") {
      deleteObject(ctx, id, row.storedRun);
      ctx.db.patch(id, { status: "ready", sha: outcome.sha, counts: outcome.counts, storedRun: run, indexedAt: ctx.now, updatedAt: ctx.now });
    } else if (outcome.kind === "unchanged") {
      ctx.db.patch(id, { status: "ready", indexedAt: ctx.now, updatedAt: ctx.now });
    } else {
      if (outcome.lost) deleteObject(ctx, id, row.storedRun);
      ctx.db.patch(id, {
        status: "failed", error: outcome.error, updatedAt: ctx.now,
        ...(outcome.lost ? { sha: undefined, storedRun: undefined, counts: undefined, indexedAt: undefined } : {}),
      });
    }
    return null;
  },
});

/** A run that died without telling. */
export const giveUp = internalMutation({
  args: vRun,
  handler: (ctx, { id, run }) => {
    const row = ctx.db.get(id);
    if (row?.storedRun === run) return null;
    deleteObject(ctx, id, run);
    if (row?.run === run && (row.status === "queued" || row.status === "indexing")) {
      ctx.db.patch(id, { status: "failed", error: "timed_out", updatedAt: ctx.now });
    }
    return null;
  },
});

/** Deletes a stored index. Tried again every hour until R2 accepts it. */
export const purge = internalAction({
  args: vRun,
  handler: async (ctx, { id, run }) => {
    try {
      const bucket = bucketOf(ctx);
      if (!bucket) throw new Error("storage unavailable");
      await bucket.delete(objectKey(orgKeyOfShard(ctx.shard), id, run));
    } catch (error) {
      console.error(`prunae: code index ${id} not purged yet: ${describeError(error)}`);
      await ctx.scheduler.runAfter(HOUR_MS, internal.codeIndex.purge, { id, run });
    }
    return null;
  },
});

type Outcome = { kind: "stored"; sha: string; counts: { files: number; packages: number; names: number; uses: number; skipped: number } }
  | { kind: "unchanged" } | { kind: "failed"; error: string; lost: boolean };

const failed = (error: string, lost = false): Outcome => ({ kind: "failed", error, lost });

async function index(ctx: ActionCtx, row: Doc<"codeIndexes">, repo: Doc<"repositories">, force: boolean): Promise<Outcome> {
  const bucket = bucketOf(ctx);
  if (!bucket) return failed("storage_unavailable");
  const route = await ctx.onShard("global:main").runQuery(internal.installations.resolveRepository, { fullName: repo.fullName });
  const github = route && !route.suspended ? await githubForRepo(ctx, repo) : null;
  if (!github?.headCommit || !github.sourceArchive) return failed("no_access", true);
  // The head now, not the one a webhook told: deliveries can arrive late or out of order.
  const sha = await github.headCommit(repo.owner, repo.name);
  if (sha === null) return failed("empty_repository");
  if (!force && sha === row.sha && row.storedRun !== undefined) return { kind: "unchanged" };
  const { index: built, counts } = await indexArchive(await github.sourceArchive(repo.owner, repo.name, sha), { sha, exports: row.exports, imports: row.imports });
  await bucket.put(objectKey(orgKeyOfShard(ctx.shard), row._id, row.run), JSON.stringify(built), { httpMetadata: { contentType: "application/json" } });
  return { kind: "stored", sha, counts };
}

export const build = internalAction({
  args: { ...vRun, force: v.boolean(), attempt: v.number() },
  handler: async (ctx, { id, run, force, attempt }): Promise<null> => {
    const data = await ctx.runMutation(internal.codeIndex.begin, { id, run });
    if (!data) return null;
    let outcome: Outcome;
    try {
      outcome = await index(ctx, data.row, data.repo, force);
    } catch (error) {
      console.warn(`prunae: code index of ${data.repo.fullName} failed: ${describeError(error)}`);
      const delay = RETRY_DELAYS_MS[attempt];
      const status = error instanceof GitHubApiError || error instanceof GitHubAuthError ? error.status : undefined;
      const denied = !isTransientGitHubError(error) && (status === 401 || status === 403 || status === 404);
      // Anything but a refusal or a repository over the limits can go better next time, a cut download included.
      if (!denied && !(error instanceof ArchiveError && error.code === "too_large") && delay !== undefined) {
        await ctx.scheduler.runAfter(delay, internal.codeIndex.build, { id, run, force, attempt: attempt + 1 });
        return null;
      }
      outcome = denied ? failed("no_access", true)
        : error instanceof ArchiveError ? failed(error.code === "too_large" ? "too_large" : "unreadable")
        : failed(status !== undefined ? "github_unavailable" : "internal_error");
    }
    await ctx.runMutation(internal.codeIndex.finish, { id, run, outcome });
    return null;
  },
});
