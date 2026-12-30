/**
 * Governed learned rules (`learnedRules`, per-org shard; freecorps/prunae#21).
 *
 * A rule is a short instruction the reviewer follows, optionally scoped to a repository and a path glob. Rules are
 * written by hand (`manual`), proposed from finding feedback (`feedback`) or by the peer-recall evaluator
 * (`peer-recall`). Proposals start `pending` and inactive; a human approves (→ `active`) or rejects (→ `rejected`,
 * kept so the same finding never re-proposes it). Every governance change is written to `@freecorps/ember-audit` in the
 * mutation's transaction.
 *
 * `active` stays the indexed flag the review pipeline reads; `status` explains an inactive rule. The pipeline ranks
 * the active rules per review part with `selectRelevantRules` (`src/context/rulesRetrieval.ts`), fed by the table's
 * `semantic` vector index (`src/context/semanticRules.ts`), and counts a hit on every rule it applied (`recordHits`).
 */
import { Audit } from "@freecorps/ember-audit";
import { EmberError, v } from "@freecorps/ember-server";
import { vOnCompleteArgs } from "@freecorps/ember-workpool";
import type { Doc, Id } from "./_generated/dataModel";
import { components, fromAuth, internalMutation, internalQuery, mutation, query, type MutationCtx } from "./_generated/server";
import { parseRuleDraft, validatePathGlob, validateRuleText } from "../src/rules/draft.ts";

export const auditLog = new Audit(components.audit);

/** Pages of 500 audit entries looked through for the rules' history. */
const HISTORY_PAGES = 10;

const vRuleSource = v.union(v.literal("manual"), v.literal("feedback"), v.literal("peer-recall"));
export type RuleStatus = NonNullable<Doc<"learnedRules">["status"]>;

/** Governance state of a row (rows from before `status` existed derive it like the dashboard does). */
export function ruleStatus(rule: Pick<Doc<"learnedRules">, "status" | "active" | "source" | "createdAt" | "updatedAt">): RuleStatus {
  if (rule.status) return rule.status;
  if (rule.active) return "active";
  return rule.source !== "manual" && rule.updatedAt === rule.createdAt ? "pending" : "disabled";
}

function invalid(message: string): never {
  throw new EmberError("ValidationError", message);
}

function loadRule(ctx: Pick<MutationCtx, "db">, ruleId: Id<"learnedRules">): Doc<"learnedRules"> {
  const rule = ctx.db.get(ruleId);
  if (!rule) throw new EmberError("NotFound", "Learned rule not found.");
  return rule;
}

function cleanRule(text: string): string {
  const rule = text.trim();
  const error = validateRuleText(rule);
  if (error) invalid(`Rule: ${error}.`);
  return rule;
}

function cleanGlob(glob: string): string | undefined {
  const value = glob.trim();
  if (value === "") return undefined;
  const error = validatePathGlob(value);
  if (error) invalid(`Path glob: ${error}.`);
  return value;
}

function log(ctx: MutationCtx, action: string, ruleId: Id<"learnedRules">, data: Record<string, unknown>): void {
  auditLog.log(ctx, { action, target: ruleId, data });
}

// ---------------------------------------------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------------------------------------------

/** Rules of the org (rejected proposals only on request), newest first, each with its derived `status`. */
export const list = query({
  shard: { org: fromAuth("org") },
  args: { includeRejected: v.optional(v.boolean()), repoId: v.optional(v.id("repositories")) },
  handler: (ctx, { includeRejected, repoId }) =>
    ctx.db
      .query("learnedRules")
      .collect()
      .map((rule) => ({ ...rule, status: ruleStatus(rule) }))
      .filter((rule) => (includeRejected === true || rule.status !== "rejected") && (repoId === undefined || rule.repoId === repoId))
      .sort((a, b) => b.createdAt - a.createdAt || (a._id < b._id ? -1 : 1)),
});

/** Governance history of the org's rules (or of one rule), newest first. */
export const history = query({
  shard: { org: fromAuth("org") },
  args: { ruleId: v.optional(v.id("learnedRules")), limit: v.optional(v.number()) },
  handler: (ctx, { ruleId, limit }) => {
    const wanted = Math.max(1, Math.min(200, limit ?? 50));
    // The log also holds everything else the organization does, so one page may have none of these.
    const entries: { action: string; ruleId: string; actor: string | null; at: number; data: unknown }[] = [];
    let cursor: string | null = null;
    for (let pages = 0; pages < HISTORY_PAGES && entries.length < wanted; pages++) {
      const page: Awaited<ReturnType<typeof auditLog.list>> = auditLog.list(ctx, { op: "log", ...(ruleId !== undefined ? { docId: ruleId } : {}), paginationOpts: { numItems: 500, cursor } });
      for (const { action, docId, actor, at, data } of page.page) {
        if (action?.startsWith("rule.")) entries.push({ action, ruleId: docId, actor, at, data: data ?? null });
      }
      if (page.isDone) break;
      cursor = page.continueCursor;
    }
    return entries.slice(0, wanted);
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Writes (dashboard)
// ---------------------------------------------------------------------------------------------------------------

export const create = mutation({
  shard: { org: fromAuth("org") },
  args: {
    rule: v.string(),
    rationale: v.optional(v.string()),
    pathGlob: v.optional(v.string()),
    repoId: v.optional(v.id("repositories")),
    source: vRuleSource,
    active: v.boolean(),
  },
  handler: (ctx, args) => {
    const rule = cleanRule(args.rule);
    const pathGlob = args.pathGlob !== undefined ? cleanGlob(args.pathGlob) : undefined;
    const rationale = args.rationale?.trim() || undefined;
    if (args.repoId !== undefined && !ctx.db.get(args.repoId)) throw new EmberError("NotFound", "Repository not found.");
    const status: RuleStatus = args.active ? "active" : args.source === "manual" ? "disabled" : "pending";
    const ruleId = ctx.db.insert("learnedRules", {
      ...(args.repoId !== undefined ? { repoId: args.repoId } : {}),
      ...(pathGlob !== undefined ? { pathGlob } : {}),
      rule,
      ...(rationale !== undefined ? { rationale } : {}),
      source: args.source,
      active: args.active,
      status,
      hitCount: 0,
      dismissCount: 0,
      createdAt: ctx.now,
      updatedAt: ctx.now,
    });
    log(ctx, "rule.created", ruleId, { rule, status, source: args.source, ...(pathGlob ? { pathGlob } : {}) });
    return ruleId;
  },
});

/**
 * Edits a rule and/or toggles it. `null` clears `rationale` / `pathGlob`. Activating a pending proposal approves it;
 * deactivating an active rule disables it.
 */
export const update = mutation({
  shard: { org: fromAuth("org") },
  args: {
    ruleId: v.id("learnedRules"),
    rule: v.optional(v.string()),
    rationale: v.optional(v.union(v.string(), v.null())),
    pathGlob: v.optional(v.union(v.string(), v.null())),
    active: v.optional(v.boolean()),
  },
  handler: (ctx, args) => {
    const existing = loadRule(ctx, args.ruleId);
    const before = ruleStatus(existing);
    const changes: { rule?: string; rationale?: string | undefined; pathGlob?: string | undefined; active?: boolean; status?: RuleStatus } = {};
    const changed: string[] = [];
    if (args.rule !== undefined) {
      const rule = cleanRule(args.rule);
      if (rule !== existing.rule) {
        changes.rule = rule;
        changed.push("rule");
      }
    }
    if (args.rationale !== undefined) {
      const rationale = args.rationale?.trim() || undefined;
      if (rationale !== existing.rationale) {
        changes.rationale = rationale;
        changed.push("rationale");
      }
    }
    if (args.pathGlob !== undefined) {
      const pathGlob = args.pathGlob === null ? undefined : cleanGlob(args.pathGlob);
      if (pathGlob !== existing.pathGlob) {
        changes.pathGlob = pathGlob;
        changed.push("pathGlob");
      }
    }
    let after = before;
    if (args.active !== undefined && args.active !== existing.active) {
      after = args.active ? "active" : "disabled";
      changes.active = args.active;
    }
    if (after !== before || existing.status === undefined) changes.status = after;
    if (Object.keys(changes).length === 0) return null;
    ctx.db.patch(args.ruleId, { ...changes, updatedAt: ctx.now });

    if (after !== before) {
      const action = after === "active" ? (before === "pending" ? "rule.approved" : "rule.enabled") : "rule.disabled";
      log(ctx, action, args.ruleId, { from: before, to: after, ...(changed.length > 0 ? { edited: changed } : {}) });
    } else if (changed.length > 0) {
      log(ctx, "rule.updated", args.ruleId, { edited: changed });
    }
    return null;
  },
});

/** Approves a proposal (optionally with edits): active from the next review on. */
export const approve = mutation({
  shard: { org: fromAuth("org") },
  args: {
    ruleId: v.id("learnedRules"),
    rule: v.optional(v.string()),
    rationale: v.optional(v.union(v.string(), v.null())),
    pathGlob: v.optional(v.union(v.string(), v.null())),
  },
  handler: (ctx, args) => {
    const existing = loadRule(ctx, args.ruleId);
    const before = ruleStatus(existing);
    const rule = args.rule !== undefined ? cleanRule(args.rule) : existing.rule;
    const rationale = args.rationale === undefined ? existing.rationale : args.rationale?.trim() || undefined;
    const pathGlob = args.pathGlob === undefined ? existing.pathGlob : args.pathGlob === null ? undefined : cleanGlob(args.pathGlob);
    ctx.db.patch(args.ruleId, { rule, rationale, pathGlob, active: true, status: "active", updatedAt: ctx.now });
    log(ctx, "rule.approved", args.ruleId, {
      from: before,
      to: "active",
      rule,
      ...(pathGlob ? { pathGlob } : {}),
      edited: rule !== existing.rule || rationale !== existing.rationale || pathGlob !== existing.pathGlob,
    });
    return null;
  },
});

/** Rejects a proposal: inactive, kept as `rejected` so the same feedback never proposes it again. */
export const reject = mutation({
  shard: { org: fromAuth("org") },
  args: { ruleId: v.id("learnedRules"), reason: v.optional(v.string()) },
  handler: (ctx, { ruleId, reason }) => {
    const existing = loadRule(ctx, ruleId);
    const before = ruleStatus(existing);
    ctx.db.patch(ruleId, { active: false, status: "rejected", updatedAt: ctx.now });
    log(ctx, "rule.rejected", ruleId, { from: before, to: "rejected", ...(reason?.trim() ? { reason: reason.trim().slice(0, 500) } : {}) });
    return null;
  },
});

export const remove = mutation({
  shard: { org: fromAuth("org") },
  args: { ruleId: v.id("learnedRules") },
  handler: (ctx, { ruleId }) => {
    const existing = loadRule(ctx, ruleId);
    ctx.db.delete(ruleId);
    log(ctx, "rule.removed", ruleId, { status: ruleStatus(existing), rule: existing.rule, source: existing.source });
    return null;
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Pipeline hooks
// ---------------------------------------------------------------------------------------------------------------

/** Rules the review pipeline applied to a review's Context Packs: one hit each. */
export const recordHits = internalMutation({
  args: { ruleIds: v.array(v.id("learnedRules")) },
  handler: (ctx, { ruleIds }) => {
    let counted = 0;
    for (const ruleId of new Set(ruleIds)) {
      const rule = ctx.db.get(ruleId);
      if (!rule) continue;
      ctx.db.patch(ruleId, { hitCount: rule.hitCount + 1 });
      counted += 1;
    }
    return counted;
  },
});

/** Active rules of a repository (and org-wide ones), for retrieval outside the pipeline (tests, tooling). */
export const activeFor = internalQuery({
  args: { repoId: v.id("repositories") },
  handler: (ctx, { repoId }) =>
    ctx.db
      .query("learnedRules")
      .withIndex("by_active", (q) => q.eq("active", true))
      .collect()
      .filter((r) => r.repoId === undefined || r.repoId === repoId),
});

/**
 * `onComplete` of the non-thinking `rule_extraction` call a dismissal schedules: rewrites the deterministic draft of a
 * still-pending, still-untouched proposal. Anything unusable leaves the draft as it is.
 */
export const proposalDrafted = internalMutation({
  args: vOnCompleteArgs,
  handler: (ctx, { context, result }) => {
    const ruleId = (context as { ruleId?: Id<"learnedRules"> } | null)?.ruleId;
    if (ruleId === undefined || result.kind !== "success") return null;
    const value = result.returnValue as { kind?: unknown; text?: unknown } | null;
    if (!value || value.kind !== "completed" || typeof value.text !== "string") return null;
    const rule = ctx.db.get(ruleId);
    if (!rule || ruleStatus(rule) !== "pending" || rule.updatedAt !== rule.createdAt) return null;
    const draft = parseRuleDraft(value.text);
    if (!draft) return null;
    ctx.db.patch(ruleId, {
      rule: draft.rule,
      pathGlob: draft.pathGlob ?? rule.pathGlob,
      ...(draft.rationale !== undefined ? { rationale: draft.rationale } : {}),
    });
    auditLog.log(ctx, { action: "rule.drafted", target: ruleId, data: { rule: draft.rule, ...(draft.pathGlob ? { pathGlob: draft.pathGlob } : {}) }, actor: "system" });
    return null;
  },
});
