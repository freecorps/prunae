/**
 * Private reviews of local changes (per-org shard), behind `/local-reviews/<owner>/<repo>` (`http.ts`).
 *
 * ```text
 * POST diff ─▶ access (token, member, setting) ─▶ checkLocalDiff ─▶ create: limits, row, 24 h expiry
 *   → R2 local/<org>/<id>/diff.patch → submit: one review-lane item → run: base files from GitHub + the diff, in memory
 *   → R2 result.json → finish          cancel / revoke / expiry → purge
 * ```
 *
 * No `reviews`, `findings`, memory, webhook, comment or check run comes from here. Only the member who sent the diff can
 * read the answer. The base files come from the same snapshot cache pull requests use; text rebuilt from the diff is
 * never written.
 */
import { EmberError, v } from "@freecorps/ember-server";
import { vOnCompleteArgs } from "@freecorps/ember-workpool";
import { parseLocalDiff } from "@freecorps/prunae-core";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { fromAuth, internalAction, internalMutation, internalQuery, mutation, query, type ActionCtx, type DatabaseReader, type MutationCtx } from "./_generated/server";
import { bucketOf, describeError, githubForRepo, loadPrunaeConfig } from "./githubAccess";
import { cancelLaneItem, enqueueLaneAction } from "./llm";
import { orgProfileLayer, repoProfileLayer } from "./profiles";
import { completer, requireModels, resolveProfile } from "./reviewPipeline";
import { repoContext } from "./reviews";
import { auditLog } from "./rules";
import { SnapshotCache } from "../src/context/snapshotCache.ts";
import { isLlmError } from "../src/llm/errors.ts";
import { planReviewBudget, resolveBudgetSettings } from "../src/review/budget.ts";
import { LocalHead, NothingToReview, runLocalReview } from "../src/review/local.ts";
import { getReviewRuntime, ReviewSetupError } from "../src/review/runtime.ts";
import { orgKeyOfShard, putJson } from "../src/review/trace.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
export const LOCAL_ARTIFACT_TTL_MS = DAY_MS;
const TOKEN_TTL_MS = 90 * DAY_MS;
const TOKENS_PER_USER = 10;
/** Reviews one member may have going, and start per hour; and reviews the organization may have going. */
const ACTIVE_PER_USER = 2;
const HOURLY_PER_USER = 20;
const ACTIVE_PER_ORG = 5;
/** A review waits for a slot and runs within this, or is given up on. */
const GIVE_UP_MS = 30 * 60_000;
/** One invocation runs the whole review. Cloudflare ends a queue consumer after 15 minutes: give up before that. */
const RUN_LIMIT_MS = 14 * 60_000;
const MAX_BUDGET_SECONDS = 300;
const REJECTED_MEMORY_LIMIT = 500;

const isActive = (row: Doc<"localReviews">) => row.status === "receiving" || row.status === "queued" || row.status === "running";
const artifactBase = (org: string, id: string) => `local/${encodeURIComponent(org)}/${encodeURIComponent(id)}`;
export const localDiffKey = (org: string, id: string) => `${artifactBase(org, id)}/diff.patch`;
export const localResultKey = (org: string, id: string) => `${artifactBase(org, id)}/result.json`;

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function enabled(db: DatabaseReader, repo: Doc<"repositories">): boolean {
  return repo.enabled && (repoProfileLayer(repo).layer["local.enabled"]
    ?? orgProfileLayer(db.query("orgSettings").first() ?? null).layer["local.enabled"] ?? false);
}

export function isMember(db: DatabaseReader, userId: string): boolean {
  return db.query("auth:member").withIndex("by_userId", q => q.eq("userId", userId)).first() !== null;
}

// ---------------------------------------------------------------------------------------------------------------
// Tokens (dashboard)
// ---------------------------------------------------------------------------------------------------------------

/** The caller's own tokens, newest first. */
export const listTokens = query({
  shard: { org: fromAuth("org") },
  args: {},
  handler: ctx => {
    const { subject } = ctx.auth.require();
    return ctx.db.query("localTokens").withIndex("by_user", q => q.eq("userId", subject)).order("desc").collect()
      .map(({ _id, name, hint, createdAt, expiresAt, lastUsedAt }) => ({ id: _id, name, hint, createdAt, expiresAt, expired: expiresAt <= ctx.now, ...(lastUsedAt !== undefined ? { lastUsedAt } : {}) }));
  },
});

/** The browser makes the token and sends its hash, so the token itself never reaches the API before it is used. */
export const createToken = mutation({
  shard: { org: fromAuth("org") },
  args: { name: v.string(), hash: v.string(), hint: v.string() },
  handler: (ctx, { name, hash, hint }) => {
    const { subject } = ctx.auth.require();
    if (!isMember(ctx.db, subject)) throw new EmberError("Forbidden", "Only members of the organization can create tokens.");
    const label = name.trim();
    if (label.length < 1 || label.length > 60) throw new EmberError("ValidationError", "Name the token in up to 60 characters.");
    if (!/^[0-9a-f]{64}$/.test(hash) || !/^[A-Za-z0-9_-]{4}$/.test(hint)) throw new EmberError("ValidationError", "Invalid token.");
    if (ctx.db.query("localTokens").withIndex("by_hash", q => q.eq("hash", hash)).first()) throw new EmberError("ValidationError", "Invalid token.");
    const own = ctx.db.query("localTokens").withIndex("by_user", q => q.eq("userId", subject)).collect();
    if (own.length >= TOKENS_PER_USER) throw new EmberError("ValidationError", `Revoke a token first: ${TOKENS_PER_USER} is the limit.`);
    const id = ctx.db.insert("localTokens", { hash, hint, name: label, userId: subject, createdAt: ctx.now, expiresAt: ctx.now + TOKEN_TTL_MS });
    auditLog.log(ctx, { action: "local_token.create", target: id, data: { name: label } });
    return { id, expiresAt: ctx.now + TOKEN_TTL_MS };
  },
});

export const revokeToken = mutation({
  shard: { org: fromAuth("org") },
  args: { tokenId: v.id("localTokens") },
  handler: (ctx, { tokenId }) => {
    const { subject } = ctx.auth.require();
    const token = ctx.db.get(tokenId);
    if (!token || token.userId !== subject) throw new EmberError("NotFound", "Token not found.");
    for (const row of ctx.db.query("localReviews").withIndex("by_token", q => q.eq("tokenId", tokenId).gte("createdAt", ctx.now - LOCAL_ARTIFACT_TTL_MS)).collect()) {
      if (isActive(row)) end(ctx, row, "canceled", "token_revoked");
    }
    ctx.db.delete(tokenId);
    auditLog.log(ctx, { action: "local_token.revoke", target: tokenId, data: { name: token.name } });
    return null;
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Requests (`http.ts`)
// ---------------------------------------------------------------------------------------------------------------

const vCaller = v.object({ tokenId: v.id("localTokens"), userId: v.string(), repoId: v.id("repositories") });

/** Who holds this token and the repository it asks about, or `null`. Which of the two failed is not told apart. */
export const access = internalMutation({
  args: { hash: v.string(), fullName: v.string() },
  handler: (ctx, { hash, fullName }) => {
    const token = ctx.db.query("localTokens").withIndex("by_hash", q => q.eq("hash", hash)).first();
    if (!token || token.expiresAt <= ctx.now || !isMember(ctx.db, token.userId)) return null;
    const repo = ctx.db.query("repositories").withIndex("by_full_name", q => q.eq("fullName", fullName.toLowerCase())).first();
    if (!repo) return null;
    if (ctx.now - (token.lastUsedAt ?? 0) > HOUR_MS) ctx.db.patch(token._id, { lastUsedAt: ctx.now });
    return { caller: { tokenId: token._id, userId: token.userId, repoId: repo._id }, enabled: enabled(ctx.db, repo) };
  },
});

export type CreateResult =
  | { ok: true; id: Id<"localReviews">; expiresAt: number; receiving: boolean }
  | { ok: false; code: "too_many_active" | "hourly_limit" | "organization_busy" | "no_model"; retryAfterSeconds: number };

export const create = internalMutation({
  args: { caller: vCaller, baseSha: v.string(), diffHash: v.string() },
  handler: (ctx, { caller, baseSha, diffHash }): CreateResult => {
    const { repoId, userId, tokenId } = caller;
    const recent = ctx.db.query("localReviews").withIndex("by_user", q => q.eq("userId", userId).gte("createdAt", ctx.now - HOUR_MS)).order("desc").collect();
    // A retried request must not pay for the same review twice.
    const same = recent.find(r => isActive(r) && r.repoId === repoId && r.baseSha === baseSha && r.diffHash === diffHash);
    if (same) return { ok: true, id: same._id, expiresAt: same.expiresAt, receiving: same.status === "receiving" };
    if (recent.filter(isActive).length >= ACTIVE_PER_USER) return { ok: false, code: "too_many_active", retryAfterSeconds: 60 };
    if (recent.length >= HOURLY_PER_USER) {
      const oldest = recent[recent.length - 1]!;
      return { ok: false, code: "hourly_limit", retryAfterSeconds: Math.max(1, Math.ceil((oldest.createdAt + HOUR_MS - ctx.now) / 1000)) };
    }
    const going = ctx.db.query("localReviews").withIndex("by_created", q => q.gte("createdAt", ctx.now - HOUR_MS)).collect().filter(isActive);
    if (going.length >= ACTIVE_PER_ORG) return { ok: false, code: "organization_busy", retryAfterSeconds: 60 };
    const repo = ctx.db.get(repoId)!;
    if (!repoContext(ctx, repo).endpoint) return { ok: false, code: "no_model", retryAfterSeconds: 0 };
    const expiresAt = ctx.now + LOCAL_ARTIFACT_TTL_MS;
    const id = ctx.db.insert("localReviews", { repoId, tokenId, userId, baseSha, diffHash, status: "receiving", createdAt: ctx.now, expiresAt });
    // Both are scheduled before the diff is stored: whatever happens next, it is deleted.
    ctx.scheduler.runAfter(LOCAL_ARTIFACT_TTL_MS, internal.localReviews.purge, { id });
    ctx.scheduler.runAfter(GIVE_UP_MS, internal.localReviews.giveUp, { id });
    return { ok: true, id, expiresAt, receiving: true };
  },
});

/** The diff is in R2 (`stored`) or could not be written. True when the review goes on, whichever of its requests queued it. */
export const submit = internalMutation({
  args: { id: v.id("localReviews"), stored: v.boolean() },
  handler: (ctx, { id, stored }): boolean => {
    const row = ctx.db.get(id);
    const repo = row ? ctx.db.get(row.repoId) : null;
    if (row && (row.status === "queued" || row.status === "running" || row.status === "completed")) return true;
    if (!row || row.status !== "receiving" || !repo) {
      // Ended while the diff was being stored: the purge that ran then did not see it.
      ctx.scheduler.runAfter(0, internal.localReviews.purge, { id });
      return false;
    }
    const endpoint = stored && enabled(ctx.db, repo) ? repoContext(ctx, repo).endpoint : null;
    if (!endpoint) {
      end(ctx, row, "failed", stored ? "disabled" : "storage_unavailable");
      return false;
    }
    const { workId } = enqueueLaneAction(ctx, {
      endpointId: endpoint._id, stage: "local_review", fn: internal.localReviews.run, args: { id }, onComplete: internal.localReviews.settled, context: { id },
    });
    ctx.db.patch(id, { status: "queued", workId });
    return true;
  },
});

/** Ends a review without a result: its queued work is dropped, its next model call refused and its diff deleted now. */
function end(ctx: MutationCtx, row: Doc<"localReviews">, status: "canceled" | "failed", error: string) {
  ctx.db.patch(row._id, { status, error, completedAt: ctx.now });
  if (row.workId) cancelLaneItem(ctx, row.workId);
  ctx.scheduler.runAfter(0, internal.localReviews.purge, { id: row._id });
}

function ownReview(db: DatabaseReader, caller: { userId: string; repoId: Id<"repositories"> }, id: string) {
  const rowId = db.normalizeId("localReviews", id);
  const row = rowId ? db.get(rowId) : null;
  return row && row.userId === caller.userId && row.repoId === caller.repoId ? row : null;
}

export const status = internalQuery({
  args: { caller: vCaller, id: v.string() },
  handler: (ctx, { caller, id }) => {
    const row = ownReview(ctx.db, caller, id);
    if (!row) return null;
    return {
      id: row._id, status: row.status, baseSha: row.baseSha, diffHash: row.diffHash, createdAt: row.createdAt, expiresAt: row.expiresAt,
      expired: row.expiresAt <= ctx.now,
      ...(row.phase && row.status === "running" ? { phase: row.phase } : {}), ...(row.coverage ? { coverage: row.coverage } : {}), ...(row.error ? { error: row.error } : {}),
      ...(row.completedAt !== undefined ? { completedAt: row.completedAt } : {}),
    };
  },
});

export const cancel = internalMutation({
  args: { caller: vCaller, id: v.string() },
  handler: (ctx, { caller, id }) => {
    const row = ownReview(ctx.db, caller, id);
    if (!row) return null;
    if (!isActive(row)) return { status: row.status };
    end(ctx, row, "canceled", "canceled");
    return { status: "canceled" as const };
  },
});

// ---------------------------------------------------------------------------------------------------------------
// The review
// ---------------------------------------------------------------------------------------------------------------

/** Starts a queued review, once: a job the queue delivers again finds it running. */
export const begin = internalMutation({
  args: { id: v.id("localReviews") },
  handler: (ctx, { id }) => {
    const row = ctx.db.get(id);
    const repo = row?.status === "queued" ? ctx.db.get(row.repoId) : null;
    if (!row || !repo) return null;
    if (!enabled(ctx.db, repo)) {
      end(ctx, row, "failed", "disabled");
      return null;
    }
    ctx.db.patch(id, { status: "running", phase: "reviewing", startedAt: ctx.now });
    ctx.scheduler.runAfter(RUN_LIMIT_MS, internal.localReviews.giveUp, { id });
    const rejected = ctx.db.query("rejectedFindings").withIndex("by_repo", q => q.eq("repoId", repo._id)).order("desc").take(REJECTED_MEMORY_LIMIT)
      .map(({ path, symbol, category, tokens, prNumber, findingId, title }) => ({ path, symbol, category, tokens, prNumber, findingId, title }));
    const author = ctx.db.query("auth:user").withIndex("by_source_id", q => q.eq("id", row.userId)).first()?.name ?? "a member";
    return { row, author, rejected, ...repoContext(ctx, repo) };
  },
});

export const verifying = internalMutation({
  args: { id: v.id("localReviews") },
  handler: (ctx, { id }) => {
    if (ctx.db.get(id)?.status === "running") ctx.db.patch(id, { phase: "verifying" });
    return null;
  },
});

/** A review canceled or given up on meanwhile keeps that status, and the result just written is deleted. */
export const finish = internalMutation({
  args: {
    id: v.id("localReviews"), estimatedUsd: v.number(),
    outcome: v.union(v.object({ coverage: v.union(v.literal("complete"), v.literal("partial")), findings: v.number() }), v.object({ error: v.string() })),
  },
  handler: (ctx, { id, estimatedUsd, outcome }) => {
    const row = ctx.db.get(id);
    if (!row) return null;
    ctx.db.patch(id, { estimatedUsd });
    if (row.status !== "running") ctx.scheduler.runAfter(0, internal.localReviews.purge, { id });
    else if ("error" in outcome) end(ctx, row, "failed", outcome.error);
    else ctx.db.patch(id, { status: "completed", completedAt: ctx.now, ...outcome });
    return null;
  },
});

/** The lane item is over. Only a run that died without reporting still has something to settle. */
export const settled = internalMutation({
  args: vOnCompleteArgs,
  handler: (ctx, { context }) => {
    const id = ctx.db.normalizeId("localReviews", String((context as { id?: unknown } | undefined)?.id ?? ""));
    const row = id ? ctx.db.get(id) : null;
    if (row && isActive(row)) end(ctx, row, "failed", "interrupted");
    return null;
  },
});

export const giveUp = internalMutation({
  args: { id: v.id("localReviews") },
  handler: (ctx, { id }) => {
    const row = ctx.db.get(id);
    if (row && isActive(row)) end(ctx, row, "failed", "timed_out");
    return null;
  },
});

/** Deletes the diff and the result. Tried again every hour until R2 accepts it. */
export const purge = internalAction({
  args: { id: v.id("localReviews") },
  handler: async (ctx, { id }) => {
    const org = orgKeyOfShard(ctx.shard);
    try {
      const bucket = bucketOf(ctx);
      if (!bucket) throw new Error("storage unavailable");
      await Promise.all([bucket.delete(localDiffKey(org, id)), bucket.delete(localResultKey(org, id))]);
    } catch (error) {
      console.error(`prunae: local review ${id} not purged yet: ${describeError(error)}`);
      await ctx.scheduler.runAfter(HOUR_MS, internal.localReviews.purge, { id });
    }
    return null;
  },
});

async function review(ctx: ActionCtx, id: Id<"localReviews">, onCost: (usd: number) => void) {
  const data = await ctx.runMutation(internal.localReviews.begin, { id });
  if (!data) return null;
  const { row, repo } = data;
  const bucket = bucketOf(ctx);
  const org = orgKeyOfShard(ctx.shard);
  const stored = bucket ? await bucket.get(localDiffKey(org, id)) : null;
  if (!bucket || !stored) throw new ReviewSetupError("storage_unavailable", "the diff could not be read");
  const files = parseLocalDiff(await stored.text());

  const route = await ctx.onShard("global:main").runQuery(internal.installations.resolveRepository, { fullName: repo.fullName });
  const github = route && !route.suspended ? await githubForRepo(ctx, repo) : null;
  if (!github) throw new ReviewSetupError("github_unavailable", "the repository cannot be read on GitHub");
  const base = new SnapshotCache({ bucket, github, owner: repo.owner, repo: repo.name });
  const gaps: string[] = [];
  const hasBase = await base.getTree(row.baseSha).then(() => true, () => false);
  if (!hasBase) gaps.push("The base commit could not be read on GitHub, so only the diff was reviewed. Push it, or compare with a pushed branch.");
  const policy = await loadPrunaeConfig(bucket, github, repo, hasBase ? row.baseSha : repo.defaultBranch);
  if (policy.error) gaps.push("The repository's .prunae.yaml could not be read, so its settings were not applied.");
  const profile = resolveProfile(data, hasBase ? policy.review : undefined);
  const models = requireModels(data, profile);

  const runtime = getReviewRuntime();
  const now = runtime.now ?? Date.now;
  const subject = { localReviewId: id, onCost };
  const result = await runLocalReview({
    owner: repo.owner, repo: repo.name, author: data.author, files, profile, repoId: repo._id, gaps, rejected: data.rejected,
    head: new LocalHead(row.diffHash, row.baseSha, files, base),
    // Ranked by text only: a private diff goes to the configured model endpoint and nowhere else (docs/CONFIG.md).
    learnedRules: data.learnedRules.map(({ _id, createdAt: _c, updatedAt: _u, status: _s, ...rule }) => ({ ...rule, id: _id })),
    plan: planReviewBudget(now(), resolveBudgetSettings({ timeBudgetSeconds: Math.min(MAX_BUDGET_SECONDS, profile.values["budget.time_seconds"]) }, runtime.budget)),
    now,
    review: {
      complete: completer(ctx, models.endpoint, subject, data.allEndpoints), model: models.review, degraded: models.degraded,
      ...(models.reviewReasoning !== undefined ? { reasoning: models.reviewReasoning } : {}),
    },
    verify: {
      complete: completer(ctx, models.critiqueEndpoint, subject, data.allEndpoints), model: models.critique,
      ...(models.critiqueReasoning !== undefined ? { reasoning: models.critiqueReasoning } : {}),
    },
    onVerifying: async () => void await ctx.runMutation(internal.localReviews.verifying, { id }),
  });
  if (result.filesReviewed === 0) throw new ReviewSetupError("model_unavailable", "no file could be reviewed");
  await putJson(bucket, localResultKey(org, id), result);
  return result;
}

export const run = internalAction({
  args: { id: v.id("localReviews") },
  handler: async (ctx, { id }) => {
    let usd = 0;
    let outcome: { coverage: "complete" | "partial"; findings: number } | { error: string };
    try {
      const result = await review(ctx, id, cost => { usd += cost; });
      if (!result) return null;
      outcome = { coverage: result.coverage, findings: result.findings.length };
    } catch (error) {
      console.warn(`prunae: local review ${id} failed: ${describeError(error)}`);
      outcome = { error: error instanceof NothingToReview ? "nothing_to_review" : error instanceof ReviewSetupError ? error.code : isLlmError(error) ? "model_unavailable" : "internal_error" };
    }
    await ctx.runMutation(internal.localReviews.finish, { id, estimatedUsd: usd, outcome });
    return null;
  },
});
