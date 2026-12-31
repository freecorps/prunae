/**
 * Durable finding feedback (freecorps/prunae#21).
 *
 * Signals: the dashboard (`findings:feedback`), GitHub reactions on a finding's comment (`+1` / `-1`,
 * `findings:feedbackFromReaction`) and replies in its thread (`false positive`, `intentional`, `@prunae ignore`,
 * classified in `ember/chat.ts`). Every signal lands on the finding row; a dismissal also:
 *
 * - moves the finding, and the other published locations of the same issue in its review, to `dismissed`,
 * - counts a dismissal on the active learned rules whose scope covers the finding (their keep rate drops),
 * - proposes a `pending` learned rule (deterministic draft at once, rewritten by a non-thinking `rule_extraction` call
 *   when the repository has a model), audited and waiting for a human in the dashboard.
 */
import { wasPublished } from "../src/overview/pulse.ts";
import { refreshPulse } from "./overview";
import { EmberError, v } from "@freecorps/ember-server";
import { diffFilePath, findingFingerprint, parseUnifiedDiff } from "@freecorps/prunae-core";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, fromAuth, internalMutation, internalQuery, mutation, type MutationCtx } from "./_generated/server";
import { bucketOf } from "./githubAccess";
import { scheduleCompletion } from "./llm";
import { auditLog } from "./rules";
import { ruleCoversPath } from "../src/context/rulesRetrieval.ts";
import { findingSnippet, type FindingSnippet } from "../src/review/snippet.ts";
import { deterministicRuleDraft, ruleDraftMessages } from "../src/rules/draft.ts";

export type FindingFeedback = "helpful" | "dismiss";

export const vFindingFeedback = v.union(v.literal("helpful"), v.literal("dismiss"));

export interface FeedbackOptions {
  reason?: string;
  source: "dashboard" | "github";
  /** Who gave it (audit actor). Defaults to the caller's identity. */
  actor?: string;
  /** Draft a learned-rule proposal from a dismissal (default true). */
  proposeRule?: boolean;
}

export interface FeedbackResult {
  status: Doc<"findings">["status"];
  rulesCounted: number;
  proposedRuleId?: Id<"learnedRules">;
}

/**
 * Remembers a finding the maintainer rejected, so the evidence gates drop drafts that repeat it (same PR, and
 * near-identical ones in later PRs of the repository). One fingerprint per finding.
 */
export function rememberRejection(ctx: MutationCtx, finding: Doc<"findings">, source: "dismissal" | "dispute"): void {
  const existing = ctx.db.query("rejectedFindings").withIndex("by_finding", (q) => q.eq("findingId", finding._id)).first();
  if (existing) return;
  const fingerprint = findingFingerprint({ path: finding.path, category: finding.category, title: finding.title, ...(finding.symbol !== undefined ? { symbol: finding.symbol } : {}) });
  ctx.db.insert("rejectedFindings", {
    repoId: finding.repoId,
    prNumber: finding.prNumber,
    findingId: finding._id,
    path: fingerprint.path,
    symbol: fingerprint.symbol,
    category: fingerprint.category,
    tokens: fingerprint.tokens,
    title: finding.title.slice(0, 200),
    source,
    createdAt: ctx.now,
  });
}

/** Undoing a rejection (marked helpful again) also clears its fingerprint. */
export function forgetRejection(ctx: MutationCtx, findingId: Id<"findings">): void {
  for (const row of ctx.db.query("rejectedFindings").withIndex("by_finding", (q) => q.eq("findingId", findingId)).collect()) {
    ctx.db.delete(row._id);
  }
}

/** The other published locations of the same issue in the finding's review: one comment on GitHub, one dashboard row. */
function otherLocations(ctx: MutationCtx, finding: Doc<"findings">): Doc<"findings">[] {
  if (!finding.groupKey || !wasPublished(finding)) return [];
  return ctx.db
    .query("findings")
    .withIndex("by_review", (q) => q.eq("reviewId", finding.reviewId))
    .collect()
    .filter((f) => f._id !== finding._id && f.groupKey === finding.groupKey && wasPublished(f));
}

const isDismissed = (f: Doc<"findings">) => f.status === "dismissed" && f.feedback === "dismiss";

/**
 * Records feedback on a finding inside the caller's mutation (shared by the dashboard, reactions and chat). An issue
 * found at several locations is dismissed and restored as a whole. Its vote stays on one finding, so the metrics, the
 * rules' dismissal counts and the rule proposals see a single dismissal.
 */
export function applyFindingFeedback(
  ctx: MutationCtx,
  target: Doc<"findings">,
  feedback: FindingFeedback,
  options: FeedbackOptions,
): FeedbackResult {
  const reason = options.reason?.trim().slice(0, 2_000);
  const locations = [target, ...otherLocations(ctx, target)];
  // A dismissed issue keeps its vote where it was given, whichever location the new feedback names.
  const finding = locations.find(isDismissed) ?? target;
  const wasDismissed = isDismissed(finding);
  let status = finding.status;
  if (feedback === "dismiss" && (finding.status === "posted" || finding.status === "draft")) status = "dismissed";
  // Undoing a dashboard dismissal: the finding is open again.
  if (feedback === "helpful" && wasDismissed) status = wasPublished(finding) ? "posted" : "draft";
  ctx.db.patch(finding._id, {
    feedback,
    feedbackAt: ctx.now,
    // The old "fixed" verdict referred to the retraction, not a code change.
    ...(feedback === "helpful" && wasDismissed && (finding.retracted || finding.verification === "fixed")
      ? { retracted: undefined, verification: undefined } : {}),
    ...(finding.status === "posted" && !finding.publication ? { publication: "unknown" as const } : {}),
    ...(reason ? { feedbackReason: reason } : { feedbackReason: undefined }),
    ...(status !== finding.status ? { status } : {}),
  });
  for (const other of locations) {
    if (other._id === finding._id) continue;
    if (feedback === "dismiss" && other.status === "posted") {
      ctx.db.patch(other._id, {
        status: "dismissed",
        dismissedWith: finding._id,
        feedback: undefined,
        feedbackReason: undefined,
        ...(other.publication ? {} : { publication: "unknown" as const }),
      });
      rememberRejection(ctx, other, "dismissal");
    } else if (feedback === "helpful" && other.dismissedWith === finding._id) {
      ctx.db.patch(other._id, { status: "posted", dismissedWith: undefined });
      forgetRejection(ctx, other._id);
    }
  }

  refreshPulse(ctx, finding.reviewId);
  const result: FeedbackResult = { status, rulesCounted: 0 };
  if (feedback === "helpful") forgetRejection(ctx, finding._id);
  if (feedback !== "dismiss" || wasDismissed) return result;
  rememberRejection(ctx, finding, "dismissal");

  // A path match alone says nothing about which rule informed the finding.
  const attributed = finding.ruleId ? ctx.db.get(finding.ruleId) : null;
  const covering = (attributed?.active ? [attributed] : [])
    .filter((r) =>
      ruleCoversPath(
        { rule: r.rule, active: r.active, ...(r.repoId !== undefined ? { repoId: r.repoId } : {}), ...(r.pathGlob !== undefined ? { pathGlob: r.pathGlob } : {}) },
        finding.repoId,
        finding.path,
      ),
    );
  for (const rule of covering) ctx.db.patch(rule._id, { dismissCount: rule.dismissCount + 1 });
  result.rulesCounted = covering.length;

  if (options.proposeRule === false) return result;
  const existing = ctx.db
    .query("learnedRules")
    .withIndex("by_source_finding", (q) => q.eq("sourceFindingId", finding._id))
    .first();
  if (existing) return result;

  const repo = ctx.db.get(finding.repoId);
  const draft = deterministicRuleDraft(finding, reason);
  const ruleId = ctx.db.insert("learnedRules", {
    repoId: finding.repoId,
    ...(draft.pathGlob !== undefined ? { pathGlob: draft.pathGlob } : {}),
    rule: draft.rule,
    ...(draft.rationale !== undefined ? { rationale: draft.rationale } : {}),
    source: "feedback",
    active: false,
    status: "pending",
    origin: repo ? `${repo.fullName}#${finding.prNumber}` : `#${finding.prNumber}`,
    sourceFindingId: finding._id,
    hitCount: 0,
    dismissCount: 0,
    createdAt: ctx.now,
    updatedAt: ctx.now,
  });
  auditLog.log(ctx, {
    action: "rule.proposed",
    target: ruleId,
    data: { findingId: finding._id, source: options.source, rule: draft.rule, ...(draft.pathGlob ? { pathGlob: draft.pathGlob } : {}) },
    ...(options.actor !== undefined ? { actor: options.actor } : {}),
  });
  result.proposedRuleId = ruleId;

  // A mechanical rewrite of the draft (background lane, `reasoningMode: "none"`), when the repository has a model.
  const model = (repo?.mechanicalModel ?? repo?.reviewModel)?.trim();
  const linked = repo?.endpointId !== undefined ? ctx.db.get(repo.endpointId) : null;
  const endpoint = linked && linked.enabled ? linked : ctx.db.query("llmEndpoints").collect().find((e) => e.enabled);
  if (model && endpoint) {
    try {
      scheduleCompletion(ctx, {
        endpointId: endpoint._id,
        stage: "rule_extraction",
        request: { model, messages: ruleDraftMessages(finding, reason), reasoningMode: "none", maxOutputTokens: 400, temperature: 0 },
        onComplete: internal.rules.proposalDrafted,
        context: { ruleId },
      });
    } catch (error) {
      console.warn(`prunae: rule draft for ${ruleId} not scheduled: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return result;
}

/** Dashboard feedback on a finding (accept / dismiss). */
export const feedback = mutation({
  shard: { org: fromAuth("org") },
  args: {
    findingId: v.id("findings"),
    feedback: vFindingFeedback,
    reason: v.optional(v.string()),
    proposeRule: v.optional(v.boolean()),
  },
  handler: (ctx, { findingId, feedback: kind, reason, proposeRule }) => {
    const finding = ctx.db.get(findingId);
    if (!finding) throw new EmberError("NotFound", "Finding not found.");
    applyFindingFeedback(ctx, finding, kind, {
      source: "dashboard",
      ...(reason !== undefined ? { reason } : {}),
      ...(proposeRule !== undefined ? { proposeRule } : {}),
    });
    return null;
  },
});

/** Where a finding points, and the archived diff of its review. */
export const anchor = internalQuery({
  args: { findingId: v.id("findings") },
  handler: (ctx, { findingId }) => {
    const finding = ctx.db.get(findingId);
    const key = finding && ctx.db.get(finding.reviewId)?.r2DiffKey;
    if (!finding || !key) return null;
    return { key, path: finding.path, line: finding.line, ...(finding.endLine !== undefined ? { endLine: finding.endLine } : {}) };
  },
});

/** The code around a finding, read from R2 when its card opens. `null` when the review's diff does not show it. */
export const snippet = action({
  shard: { org: fromAuth("org") },
  args: { findingId: v.id("findings") },
  handler: async (ctx, { findingId }): Promise<FindingSnippet | null> => {
    const at = await ctx.runQuery(internal.findings.anchor, { findingId });
    const bucket = bucketOf(ctx);
    const diff = at && bucket ? await bucket.get(at.key) : null;
    if (!at || !diff) return null;
    const file = parseUnifiedDiff(await diff.text()).find((f) => diffFilePath(f) === at.path);
    return findingSnippet(file, at.line, at.endLine);
  },
});

/** A `+1` / `-1` reaction on a finding's GitHub comment, synced from GitHub. */
export const feedbackFromReaction = internalMutation({
  args: {
    githubRepoId: v.number(),
    prNumber: v.number(),
    githubCommentId: v.number(),
    content: v.union(v.literal("+1"), v.literal("-1")),
    user: v.optional(v.string()),
  },
  handler: (ctx, { githubRepoId, prNumber, githubCommentId, content, user }) => {
    const repo = ctx.db
      .query("repositories")
      .withIndex("by_github_repo_id", (q) => q.eq("githubRepoId", githubRepoId))
      .first();
    if (!repo) return null;
    const finding = ctx.db
      .query("findings")
      .withIndex("by_repo_pr", (q) => q.eq("repoId", repo._id).eq("prNumber", prNumber))
      .collect()
      .find((f) => f.githubCommentId === githubCommentId);
    if (!finding) return null;
    const result = applyFindingFeedback(ctx, finding, content === "+1" ? "helpful" : "dismiss", {
      source: "github",
      reason: `${content} reaction${user ? ` by ${user}` : ""}`,
      ...(user !== undefined ? { actor: `github:${user}` } : {}),
    });
    return { findingId: finding._id, status: result.status, ...(result.proposedRuleId ? { proposedRuleId: result.proposedRuleId } : {}) };
  },
});

/**
 * A review thread was resolved or unresolved on GitHub (`pull_request_review_thread` webhook, or seen when a later
 * round lists the PR's threads). A resolved thread closes its `posted` findings, so they stop counting as "still open
 * from earlier rounds" and in the check conclusion; unresolving reopens only findings this sync closed. Resolution is
 * not a rejection: nothing is learned from it.
 */
export function applyThreadResolution(
  ctx: MutationCtx,
  repoId: Id<"repositories">,
  prNumber: number,
  commentIds: readonly number[],
  resolved: boolean,
): Id<"findings">[] {
  const ids = new Set(commentIds);
  const changed: Id<"findings">[] = [];
  const affected = new Set<Id<"reviews">>();
  const findings = ctx.db
    .query("findings")
    .withIndex("by_repo_pr", (q) => q.eq("repoId", repoId).eq("prNumber", prNumber))
    .collect()
    .filter((f) => f.githubCommentId !== undefined && ids.has(f.githubCommentId));
  for (const f of findings) {
    if (resolved && f.status === "posted") {
      ctx.db.patch(f._id, { status: "resolved", resolvedAt: ctx.now, resolvedVia: "github_thread" });
      affected.add(f.reviewId);
      changed.push(f._id);
    } else if (!resolved && f.status === "resolved" && f.resolvedVia === "github_thread") {
      ctx.db.patch(f._id, { status: "posted", resolvedAt: undefined, resolvedVia: undefined });
      affected.add(f.reviewId);
      changed.push(f._id);
    }
  }
  for (const reviewId of affected) refreshPulse(ctx, reviewId);
  return changed;
}

export interface ThreadSyncResult {
  changed: number;
  /** Findings of the PR still `posted` after the sync. */
  stillOpen: number;
  /** The latest review of the PR whose check run may need a new conclusion. */
  reviewId?: Id<"reviews">;
}

/** `pull_request_review_thread` resolved / unresolved, routed to the org shard by the webhook. */
export const syncThreadResolution = internalMutation({
  args: { githubRepoId: v.number(), prNumber: v.number(), commentIds: v.array(v.number()), resolved: v.boolean() },
  handler: (ctx, { githubRepoId, prNumber, commentIds, resolved }): ThreadSyncResult => {
    const repo = ctx.db
      .query("repositories")
      .withIndex("by_github_repo_id", (q) => q.eq("githubRepoId", githubRepoId))
      .first();
    if (!repo) return { changed: 0, stillOpen: 0 };
    const changed = applyThreadResolution(ctx, repo._id, prNumber, commentIds, resolved);
    const all = ctx.db.query("findings").withIndex("by_repo_pr", (q) => q.eq("repoId", repo._id).eq("prNumber", prNumber)).collect();
    const stillOpen = all.filter((f) => f.status === "posted").length;
    const latest = ctx.db
      .query("reviews")
      .withIndex("by_repo_pr", (q) => q.eq("repoId", repo._id).eq("prNumber", prNumber))
      .collect()
      .sort((a, b) => b.startedAt - a.startedAt)[0];
    const result: ThreadSyncResult = { changed: changed.length, stillOpen };
    if (latest && latest.status === "completed" && latest.githubCheckRunId !== undefined && changed.length > 0) {
      result.reviewId = latest._id;
      ctx.scheduler.runAfter(0, internal.gates.refreshCheck, { reviewId: latest._id, reopened: !resolved });
    }
    return result;
  },
});
