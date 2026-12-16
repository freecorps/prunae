/**
 * Durable finding feedback (freecorps/prunae#21).
 *
 * Signals: the dashboard (`findings:feedback`), GitHub reactions on a finding's comment (`+1` / `-1`,
 * `findings:feedbackFromReaction`) and replies in its thread (`false positive`, `intentional`, `@prunae ignore`,
 * classified in `ember/chat.ts`). Every signal lands on the finding row; a dismissal also:
 *
 * - moves the finding to `dismissed`,
 * - counts a dismissal on the active learned rules whose scope covers the finding (their keep rate drops),
 * - proposes a `pending` learned rule (deterministic draft at once, rewritten by a non-thinking `rule_extraction` call
 *   when the repository has a model), audited and waiting for a human in the dashboard.
 */
import { EmberError, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { fromAuth, internalMutation, mutation, type MutationCtx } from "./_generated/server";
import { scheduleCompletion } from "./llm";
import { auditLog } from "./rules";
import { ruleCoversPath } from "../src/context/rulesRetrieval.ts";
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

/** Records feedback on a finding inside the caller's mutation (shared by the dashboard, reactions and chat). */
export function applyFindingFeedback(
  ctx: MutationCtx,
  finding: Doc<"findings">,
  feedback: FindingFeedback,
  options: FeedbackOptions,
): FeedbackResult {
  const reason = options.reason?.trim().slice(0, 2_000);
  const wasDismissed = finding.status === "dismissed" && finding.feedback === "dismiss";
  let status = finding.status;
  if (feedback === "dismiss" && (finding.status === "posted" || finding.status === "draft")) status = "dismissed";
  // Undoing a dashboard dismissal: the finding is open again.
  if (feedback === "helpful" && wasDismissed) status = finding.githubCommentId !== undefined ? "posted" : "draft";
  ctx.db.patch(finding._id, {
    feedback,
    feedbackAt: ctx.now,
    ...(reason ? { feedbackReason: reason } : { feedbackReason: undefined }),
    ...(status !== finding.status ? { status } : {}),
  });

  const result: FeedbackResult = { status, rulesCounted: 0 };
  if (feedback !== "dismiss" || wasDismissed) return result;

  // Active rules that covered this finding's file did not prevent the noise: their keep rate drops.
  const covering = ctx.db
    .query("learnedRules")
    .withIndex("by_active", (q) => q.eq("active", true))
    .collect()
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
