/**
 * Regression memory (`regressionMemories`, per-org shard): bugs that reached the default branch and what corrected them.
 *
 * ```text
 * push / merged PR ("Fixes: <sha>", "This reverts commit <sha>") ─▶ quality:recordCorrections (a lead on the review)
 *   inspect (action): the correction's diff from GitHub → the blocks of code it changed
 *   record (action): a person picks the block and says when the bug shows up → re-read from GitHub → row + audit
 *   archive / restore / remove: audited
 * ```
 *
 * Nothing here calls a model, posts to GitHub or changes a review; `regressionConsult.ts` compares later pull requests
 * with these memories. Recording needs `regression.enabled`, which only the dashboard sets; existing memories stay visible and can be archived with it off.
 */
import { EmberError, v } from "@freecorps/ember-server";
import { enclosingSymbolName, parseUnifiedDiff } from "@freecorps/prunae-core";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, fromAuth, internalMutation, internalQuery, mutation, query, type ActionCtx, type DatabaseReader, type MutationCtx } from "./_generated/server";
import { describeError, githubForRepo } from "./githubAccess";
import { orgProfileLayer, repoProfileLayer } from "./profiles";
import { auditLog } from "./rules";
import { correctionChanges, correctionTests, type CorrectionChange } from "../src/quality/corrections.ts";
import { intentDiff, INTENT_DIFF_LIMIT } from "../src/review/intent.ts";
import { redactText } from "../src/review/trace.ts";

const MAX_CHANGES = 100;
const CONDITION_MIN = 10;
const CONDITION_MAX = 500;
const HISTORY_LIMIT = 100;
/** Pages of 500 audit entries looked through for it. */
const HISTORY_PAGES = 10;

function invalid(message: string): never {
  throw new EmberError("ValidationError", message);
}

export function regressionsEnabled(db: DatabaseReader, repo: Doc<"repositories">): boolean {
  return repo.enabled && (repoProfileLayer(repo).layer["regression.enabled"]
    ?? orgProfileLayer(db.query("orgSettings").first() ?? null).layer["regression.enabled"] ?? false);
}

/** The corrections of a review that can still become memories: one memory each. */
function openCorrections(db: DatabaseReader, review: Doc<"reviews"> | null) {
  const originalSha = review?.mergeCommitSha;
  const repo = review?.correction && originalSha ? db.get(review.repoId) : null;
  if (!review?.correction || !originalSha || !repo || !regressionsEnabled(db, repo)) return [];
  const recorded = new Set(db.query("regressionMemories").withIndex("by_review", q => q.eq("reviewId", review._id)).collect().map(m => m.fixSha));
  return [
    // The first one settled without a fixture means someone dismissed it as unrelated.
    ...(review.correctionPending || review.correctionFixture ? [{ ...review.correction, dismissible: review.correctionPending === true }] : []),
    ...(review.moreCorrections ?? []).filter(c => !c.dismissed).map(c => ({ ...c, dismissible: true })),
  ].filter(c => !recorded.has(c.sha)).map(correction => ({ repo, review, correction, originalSha }));
}

/** One of them; without `fixSha`, the review's first correction. */
function openCorrection(db: DatabaseReader, review: Doc<"reviews"> | null, fixSha = review?.correction?.sha) {
  return openCorrections(db, review).find(open => open.correction.sha === fixSha) ?? null;
}

/** Corrections waiting for a person, and every memory of the org, newest first. */
export const list = query({
  shard: { org: fromAuth("org") },
  args: {},
  handler: ctx => {
    const reviews = [true, false].flatMap(pending =>
      ctx.db.query("reviews").withIndex("by_correction", q => q.eq("correctionPending", pending)).order("desc").take(100));
    const corrections = reviews.flatMap(row => openCorrections(ctx.db, row).map(({ repo, correction }) => ({
      reviewId: row._id, repoFullName: repo.fullName, prNumber: row.prNumber, prTitle: row.prTitle,
      fixSha: correction.sha, fixKind: correction.kind, dismissible: correction.dismissible,
    })));
    const memories = ctx.db.query("regressionMemories").order("desc").take(200).flatMap(memory => {
      const repo = ctx.db.get(memory.repoId);
      if (!repo) return [];
      const checks = ctx.db.query("regressionChecks").withIndex("by_memory", q => q.eq("memoryId", memory._id)).collect();
      return [{ checks: checks.length, alerts: checks.filter(c => c.status === "alert").length, id: memory._id, repoFullName: repo.fullName, prNumber: memory.prNumber, fixSha: memory.fixSha, fixKind: memory.fixKind,
        path: memory.path, symbol: memory.symbol, change: memory.change, line: memory.line, endLine: memory.endLine, code: memory.code,
        condition: memory.condition, ...(memory.testPath !== undefined ? { testPath: memory.testPath } : {}),
        status: memory.status, createdAt: memory.createdAt }];
    });
    return { enabled: ctx.db.query("repositories").collect().some(repo => regressionsEnabled(ctx.db, repo)), corrections, memories };
  },
});

/** Governance history of the org's memories (or of one), newest first. */
export const history = query({
  shard: { org: fromAuth("org") },
  args: { memoryId: v.optional(v.id("regressionMemories")) },
  handler: (ctx, { memoryId }) => {
    // The log also holds everything else the organization does, so one page may have none of these.
    const entries: { action: string; memoryId: string; actor: string | null; at: number; data: unknown }[] = [];
    let cursor: string | null = null;
    for (let pages = 0; pages < HISTORY_PAGES && entries.length < HISTORY_LIMIT; pages++) {
      const page: Awaited<ReturnType<typeof auditLog.list>> = auditLog.list(ctx, { op: "log", ...(memoryId !== undefined ? { docId: memoryId } : {}), paginationOpts: { numItems: 500, cursor } });
      for (const { action, docId, actor, at, data } of page.page) {
        if (action?.startsWith("regression.")) entries.push({ action, memoryId: docId, actor, at, data: data ?? null });
      }
      if (page.isDone) break;
      cursor = page.continueCursor;
    }
    return entries.slice(0, HISTORY_LIMIT);
  },
});

export const source = internalQuery({
  args: { reviewId: v.id("reviews"), fixSha: v.optional(v.string()) },
  handler: (ctx, { reviewId, fixSha }) => {
    const open = openCorrection(ctx.db, ctx.db.get(reviewId), fixSha);
    return open ? { repo: open.repo, fixSha: open.correction.sha } : null;
  },
});

/** The correction as GitHub has it now. Credential files, documentation and files holding secrets are left out. */
async function readCorrection(ctx: ActionCtx, reviewId: Id<"reviews">, of: string | undefined) {
  const found = await ctx.runQuery(internal.regressions.source, { reviewId, ...(of !== undefined ? { fixSha: of } : {}) });
  if (!found) invalid("This correction is not open for recording.");
  const { repo, fixSha } = found;
  const route = await ctx.onShard("global:main").runQuery(internal.installations.resolveRepository, { fullName: repo.fullName });
  const github = route && !route.suspended ? await githubForRepo(ctx, repo) : null;
  if (!github?.getGitCommit || !github.compareCommitsDiff) invalid("GitHub is not available for this repository.");
  let parent: string | undefined;
  let diff: string;
  try {
    parent = (await github.getGitCommit(repo.owner, repo.name, fixSha)).parents[0];
    diff = parent ? await github.compareCommitsDiff(repo.owner, repo.name, parent, fixSha) : "";
  } catch (error) {
    console.warn(`prunae: correction not read: ${describeError(error)}`);
    invalid("The correction could not be read from GitHub.");
  }
  if (!parent) invalid("The correction has no parent commit to compare with.");
  if (diff.length > INTENT_DIFF_LIMIT) invalid("The correction is too large to record.");
  const files = parseUnifiedDiff(intentDiff(diff, []));
  return { repo, github, parent, fixSha, files, changes: correctionChanges(files), tests: correctionTests(files) };
}

/** The blocks of code a correction changed, for a person to pick the one that fixed the bug. */
export const inspect = action({
  shard: { org: fromAuth("org") },
  args: { reviewId: v.id("reviews"), fixSha: v.optional(v.string()) },
  handler: async (ctx, { reviewId, fixSha }): Promise<{ changes: CorrectionChange[]; total: number; tests: string[] }> => {
    const { changes, tests } = await readCorrection(ctx, reviewId, fixSha);
    return { changes: changes.slice(0, MAX_CHANGES).map(c => ({ ...c, code: redactText(c.code) })), total: changes.length, tests: tests.slice(0, MAX_CHANGES) };
  },
});

const vChange = v.union(v.literal("added"), v.literal("removed"));

/** Records a memory. The caller names a block; its code always comes from GitHub. */
export const record = action({
  shard: { org: fromAuth("org") },
  args: { reviewId: v.id("reviews"), fixSha: v.optional(v.string()), path: v.string(), change: vChange, line: v.number(), condition: v.string(), testPath: v.optional(v.string()) },
  handler: async (ctx, args): Promise<Id<"regressionMemories">> => {
    const condition = redactText(args.condition.trim());
    if (condition.length < CONDITION_MIN || condition.length > CONDITION_MAX) {
      invalid(`Describe when the bug shows up in ${CONDITION_MIN} to ${CONDITION_MAX} characters.`);
    }
    const { repo, github, parent, fixSha, files, changes, tests } = await readCorrection(ctx, args.reviewId, args.fixSha);
    const picked = changes.find(c => c.path === args.path && c.change === args.change && c.line === args.line);
    if (!picked) invalid("Pick a block of code the correction changed.");
    if (args.testPath !== undefined && !tests.includes(args.testPath)) invalid("Pick a test the correction changed.");
    // A removed block lived in the parent commit, under the file's old name.
    const added = picked.change === "added";
    const file = files.find(f => (f.status === "deleted" ? f.oldPath : f.newPath) === picked.path);
    const text = await github.getFileContent(repo.owner, repo.name, added ? picked.path : file?.oldPath ?? picked.path, added ? fixSha : parent)
      .catch(() => null);
    const id = await ctx.runMutation(internal.regressions.save, {
      reviewId: args.reviewId, fixSha, condition, ...picked, code: redactText(picked.code),
      symbol: text?.kind === "text" ? enclosingSymbolName(text.text, picked.path, picked.line, picked.endLine) : "",
      ...(args.testPath !== undefined ? { testPath: args.testPath } : {}),
    });
    if (id === null) invalid("This correction is not open for recording.");
    return id;
  },
});

export const save = internalMutation({
  args: {
    reviewId: v.id("reviews"), fixSha: v.string(), path: v.string(), symbol: v.string(), change: vChange,
    line: v.number(), endLine: v.number(), code: v.string(), condition: v.string(), testPath: v.optional(v.string()),
  },
  handler: (ctx, args): Id<"regressionMemories"> | null => {
    // Someone else may have recorded, dismissed or switched it off while GitHub was read.
    const open = openCorrection(ctx.db, ctx.db.get(args.reviewId), args.fixSha);
    if (!open) return null;
    const id = ctx.db.insert("regressionMemories", {
      ...args, repoId: open.repo._id, prNumber: open.review.prNumber, originalSha: open.originalSha, fixKind: open.correction.kind,
      status: "active", createdAt: ctx.now, updatedAt: ctx.now,
    });
    auditLog.log(ctx, { action: "regression.recorded", target: id, data: {
      repoFullName: open.repo.fullName, prNumber: open.review.prNumber, fixSha: args.fixSha, path: args.path, symbol: args.symbol, condition: args.condition,
    } });
    return id;
  },
});

function load(ctx: Pick<MutationCtx, "db">, memoryId: Id<"regressionMemories">) {
  const memory = ctx.db.get(memoryId);
  if (!memory) throw new EmberError("NotFound", "Regression memory not found.");
  return memory;
}

/** Archives a memory, so nothing derives from it any more, or brings it back. */
export const setArchived = mutation({
  shard: { org: fromAuth("org") },
  args: { memoryId: v.id("regressionMemories"), archived: v.boolean() },
  handler: (ctx, { memoryId, archived }) => {
    const status = archived ? "archived" as const : "active" as const;
    if (load(ctx, memoryId).status === status) return null;
    ctx.db.patch(memoryId, { status, updatedAt: ctx.now });
    auditLog.log(ctx, { action: archived ? "regression.archived" : "regression.restored", target: memoryId });
    return null;
  },
});

/** Deletes an archived memory. Its correction can then be recorded again, with another block or description. */
export const remove = mutation({
  shard: { org: fromAuth("org") },
  args: { memoryId: v.id("regressionMemories") },
  handler: (ctx, { memoryId }) => {
    const memory = load(ctx, memoryId);
    if (memory.status !== "archived") invalid("Archive the memory before deleting it.");
    const checks = ctx.db.query("regressionChecks").withIndex("by_memory", q => q.eq("memoryId", memoryId)).collect();
    for (const check of checks) ctx.db.delete(check._id);
    ctx.db.delete(memoryId);
    auditLog.log(ctx, { action: "regression.removed", target: memoryId, data: { path: memory.path, fixSha: memory.fixSha, condition: memory.condition } });
    return null;
  },
});
