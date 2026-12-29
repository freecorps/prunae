import { makeFunctionReference } from "@freecorps/ember-client";
import { createContext, useContext } from "react";

/* -------------------------------------------------------------------------------------------------------------------
 * Learned rules (`learnedRules`, per-org shard)
 *
 * A rule is a short instruction the reviewer follows, optionally scoped to a repository and a path glob. Rules come
 * from three places: written by hand (`manual`), proposed from PR feedback on findings (`feedback`), or proposed by
 * the peer-recall evaluator (`peer-recall`). Proposals start inactive and wait for a human: approving activates
 * them, rejecting hides them for good and keeps the same feedback from proposing them again.
 * ----------------------------------------------------------------------------------------------------------------- */

export type RuleSource = "manual" | "feedback" | "peer-recall";
export type RuleStatus = "pending" | "active" | "disabled";

export const RULE_SOURCE_LABEL: Record<RuleSource, string> = {
  manual: "manual",
  feedback: "feedback",
  "peer-recall": "peer-recall",
};

export interface RuleRow {
  id: string;
  repoId?: string;
  /** `owner/name` of `repoId`, when known. */
  repoFullName?: string;
  /** Glob the rule applies to; absent means repo-wide. */
  pathGlob?: string;
  rule: string;
  rationale?: string;
  source: RuleSource;
  status: RuleStatus;
  hitCount: number;
  dismissCount: number;
  createdAt: number;
  updatedAt: number;
  /** Where a proposal came from (`freecorps/prunae#318`), when the API reports it. */
  origin?: string;
}

export interface RuleInput {
  rule: string;
  rationale?: string;
  pathGlob?: string;
  repoId?: string;
}

export type RuleOutcome = { ok: true } | { ok: false; error: string };

/* -------------------------------------------------------------------------------------------------------------------
 * Live Ember function references (`rules:*` on the org shard)
 * ----------------------------------------------------------------------------------------------------------------- */

export interface LiveRuleDoc {
  _id: string;
  repoId?: string;
  pathGlob?: string;
  rule: string;
  rationale?: string;
  source: RuleSource;
  active: boolean;
  hitCount: number;
  dismissCount: number;
  createdAt: number;
  updatedAt: number;
  /** Explicit governance state, when the API stores one. */
  status?: RuleStatus;
  origin?: string;
}

export interface RuleCreateArgs {
  rule: string;
  rationale?: string;
  pathGlob?: string;
  repoId?: string;
  source: RuleSource;
  active: boolean;
}

export interface RuleUpdateArgs {
  ruleId: string;
  rule?: string;
  rationale?: string | null;
  pathGlob?: string | null;
  active?: boolean;
}

export const RULES_REFS = {
  list: makeFunctionReference<"query", Record<string, never>, LiveRuleDoc[]>("rules:list"),
  create: makeFunctionReference<"mutation", RuleCreateArgs, string>("rules:create"),
  update: makeFunctionReference<"mutation", RuleUpdateArgs, null>("rules:update"),
  approve: makeFunctionReference<"mutation", Omit<RuleUpdateArgs, "active">, null>("rules:approve"),
  reject: makeFunctionReference<"mutation", { ruleId: string }, null>("rules:reject"),
} as const;

/**
 * Governance state of a stored rule. Rows that carry `status` use it; otherwise an inactive proposal nobody has
 * touched since it was proposed (`updatedAt === createdAt`) is pending, and any other inactive rule is disabled.
 */
export function deriveRuleStatus(doc: Pick<LiveRuleDoc, "status" | "active" | "source" | "createdAt" | "updatedAt">) {
  if (doc.status) return doc.status;
  if (doc.active) return "active" as const;
  if (doc.source !== "manual" && doc.updatedAt === doc.createdAt) return "pending" as const;
  return "disabled" as const;
}

export function toRuleRow(doc: LiveRuleDoc, repoNames: ReadonlyMap<string, string>): RuleRow {
  const repoFullName = doc.repoId ? repoNames.get(doc.repoId) : undefined;
  return {
    id: doc._id,
    ...(doc.repoId ? { repoId: doc.repoId } : {}),
    ...(repoFullName ? { repoFullName } : {}),
    ...(doc.pathGlob ? { pathGlob: doc.pathGlob } : {}),
    rule: doc.rule,
    ...(doc.rationale ? { rationale: doc.rationale } : {}),
    source: doc.source,
    status: deriveRuleStatus(doc),
    hitCount: doc.hitCount,
    dismissCount: doc.dismissCount,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    ...(doc.origin ? { origin: doc.origin } : {}),
  };
}

/* -------------------------------------------------------------------------------------------------------------------
 * Validation
 * ----------------------------------------------------------------------------------------------------------------- */

export const RULE_MIN_LENGTH = 12;
export const RULE_MAX_LENGTH = 500;

export interface RuleErrors {
  rule?: string | undefined;
  pathGlob?: string | undefined;
}

/** A repository-relative glob: no leading `/`, no whitespace, no `..` segments. Empty means repo-wide. */
export function validatePathGlob(value: string): string | null {
  const glob = value.trim();
  if (glob === "") return null;
  if (/\s/.test(glob)) return "Globs can't contain spaces.";
  if (glob.startsWith("/")) return "Use a repository-relative glob, e.g. src/api/**.";
  if (glob.split("/").includes("..")) return "Globs can't climb out of the repository (..).";
  if (glob.length > 200) return "Keep the glob under 200 characters.";
  return null;
}

export function validateRule(input: Pick<RuleInput, "rule" | "pathGlob">): RuleErrors {
  const errors: RuleErrors = {};
  const text = input.rule.trim();
  if (text.length < RULE_MIN_LENGTH) errors.rule = `Describe the rule in at least ${RULE_MIN_LENGTH} characters.`;
  else if (text.length > RULE_MAX_LENGTH) errors.rule = `Keep the rule under ${RULE_MAX_LENGTH} characters.`;
  const glob = validatePathGlob(input.pathGlob ?? "");
  if (glob) errors.pathGlob = glob;
  return errors;
}

/** Share of a rule's applications that reviewers kept (hits) rather than dismissed; null before any signal. */
export function ruleKeepRate(rule: Pick<RuleRow, "hitCount" | "dismissCount">): number | null {
  const total = rule.hitCount + rule.dismissCount;
  return total === 0 ? null : rule.hitCount / total;
}

/* -------------------------------------------------------------------------------------------------------------------
 * Context
 * ----------------------------------------------------------------------------------------------------------------- */

export interface RulesDataValue {
  mode: "live" | "preview";
  loading: boolean;
  /** Set when the live API has no rules functions yet, or refused the query. */
  error: string | null;
  rules: RuleRow[];
  /** Activates a proposal, optionally with edits. */
  approve: (ruleId: string, edits?: RuleInput) => Promise<RuleOutcome>;
  /** Rejects a proposal: it never applies and is not proposed again. */
  reject: (ruleId: string) => Promise<RuleOutcome>;
  create: (input: RuleInput) => Promise<RuleOutcome>;
  update: (ruleId: string, input: RuleInput) => Promise<RuleOutcome>;
  setActive: (ruleId: string, active: boolean) => Promise<RuleOutcome>;
}

export const RulesDataContext = createContext<RulesDataValue | null>(null);

/** Learned rules of the active org: live Ember subscriptions, or the preview workspace's data. */
export function useRulesData(): RulesDataValue {
  const ctx = useContext(RulesDataContext);
  if (!ctx) throw new Error("useRulesData must be used inside <RulesDataProvider>");
  return ctx;
}
