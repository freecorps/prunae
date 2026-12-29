import { useMutation, useQueryState } from "@freecorps/ember-react";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { useSession } from "@/lib/session";
import { useReviewsData } from "@/lib/use-reviews-data";
import { RULES_REFS, RulesDataContext, toRuleRow, type RuleOutcome, type RulesDataValue } from "@/lib/use-rules-data";
import { applyRuleInput, createPreviewRules } from "./preview-rules";
import type { RuleRow } from "@/lib/use-rules-data";

/**
 * Picks the data source for the Rules view: live Ember subscriptions on the active org's shard when a live session
 * has a client, the preview workspace's fixtures otherwise.
 */
export function RulesDataProvider({ children }: { children: ReactNode }) {
  const { session, client, activeOrg } = useSession();
  if (session?.mode === "live") {
    if (client && activeOrg && !activeOrg.id.startsWith("personal_")) {
      return (
        <LiveRulesData key={activeOrg.shard} shard={activeOrg.shard}>
          {children}
        </LiveRulesData>
      );
    }
    return <UnavailableRulesData>{children}</UnavailableRulesData>;
  }
  return <PreviewRulesData key={activeOrg?.id ?? "preview"}>{children}</PreviewRulesData>;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return fallback;
}

/* -------------------------------------------------------------------------------------------------------------------
 * Live
 * ----------------------------------------------------------------------------------------------------------------- */

function LiveRulesData({ shard, children }: { shard: string; children: ReactNode }) {
  const listState = useQueryState(RULES_REFS.list, {}, { shard });
  const createRule = useMutation(RULES_REFS.create, { shard });
  const updateRule = useMutation(RULES_REFS.update, { shard });
  const approveRule = useMutation(RULES_REFS.approve, { shard });
  const rejectRule = useMutation(RULES_REFS.reject, { shard });
  const { repositories } = useReviewsData();

  const repoNames = useMemo(() => new Map(repositories.map((r) => [r.id, r.fullName])), [repositories]);
  const rules = useMemo(
    () => (listState.status === "success" ? listState.data.map((doc) => toRuleRow(doc, repoNames)) : []),
    [listState, repoNames],
  );

  const outcome = useCallback(
    async (run: Promise<{ ok: true } | { ok: false; error: unknown }>, fallback: string): Promise<RuleOutcome> => {
      const result = await run;
      return result.ok ? { ok: true } : { ok: false, error: errorMessage(result.error, fallback) };
    },
    [],
  );

  const value = useMemo<RulesDataValue>(
    () => ({
      mode: "live",
      loading: listState.status === "loading",
      error: listState.status === "error" ? errorMessage(listState.error, "Could not load learned rules.") : null,
      rules,
      approve: (ruleId, edits) =>
        outcome(
          approveRule.safe({
            ruleId,
            ...(edits
              ? {
                  rule: edits.rule.trim(),
                  rationale: edits.rationale?.trim() || null,
                  pathGlob: edits.pathGlob?.trim() || null,
                }
              : {}),
          }),
          "The API did not approve the rule.",
        ),
      reject: (ruleId) => outcome(rejectRule.safe({ ruleId }), "The API did not reject the rule."),
      create: (input) =>
        outcome(
          createRule.safe({
            rule: input.rule.trim(),
            ...(input.rationale?.trim() ? { rationale: input.rationale.trim() } : {}),
            ...(input.pathGlob?.trim() ? { pathGlob: input.pathGlob.trim() } : {}),
            ...(input.repoId ? { repoId: input.repoId } : {}),
            source: "manual",
            active: true,
          }),
          "The API did not create the rule.",
        ),
      update: (ruleId, input) =>
        outcome(
          updateRule.safe({
            ruleId,
            rule: input.rule.trim(),
            rationale: input.rationale?.trim() || null,
            pathGlob: input.pathGlob?.trim() || null,
          }),
          "The API did not save the rule.",
        ),
      setActive: (ruleId, active) => outcome(updateRule.safe({ ruleId, active }), "The API did not accept the change."),
    }),
    [listState, rules, outcome, createRule, updateRule, approveRule, rejectRule],
  );

  return <RulesDataContext.Provider value={value}>{children}</RulesDataContext.Provider>;
}

function UnavailableRulesData({ children }: { children: ReactNode }) {
  const value = useMemo<RulesDataValue>(() => {
    const unavailable = async (): Promise<RuleOutcome> => ({ ok: false, error: "The Prunae API is not connected." });
    return {
      mode: "live",
      loading: false,
      error: null,
      rules: [],
      approve: unavailable,
      reject: unavailable,
      create: unavailable,
      update: unavailable,
      setActive: unavailable,
    };
  }, []);
  return <RulesDataContext.Provider value={value}>{children}</RulesDataContext.Provider>;
}

/* -------------------------------------------------------------------------------------------------------------------
 * Preview
 * ----------------------------------------------------------------------------------------------------------------- */

function PreviewRulesData({ children }: { children: ReactNode }) {
  const { repositories } = useReviewsData();
  const [rules, setRules] = useState<RuleRow[]>(() => createPreviewRules(Date.now()));

  const value = useMemo<RulesDataValue>(() => {
    const patch = (ruleId: string, fn: (rule: RuleRow) => RuleRow) =>
      setRules((prev) => prev.map((r) => (r.id === ruleId ? fn(r) : r)));
    return {
      mode: "preview",
      loading: false,
      error: null,
      rules,
      approve: async (ruleId, edits) => {
        patch(ruleId, (r) => ({ ...(edits ? applyRuleInput(r, edits) : r), status: "active", updatedAt: Date.now() }));
        return { ok: true };
      },
      reject: async (ruleId) => {
        setRules((prev) => prev.filter((r) => r.id !== ruleId));
        return { ok: true };
      },
      create: async (input) => {
        const now = Date.now();
        const repo = repositories.find((r) => r.id === input.repoId);
        const rule = applyRuleInput(
          {
            id: `rule_${now.toString(36)}`,
            ...(repo ? { repoId: repo.id, repoFullName: repo.fullName } : {}),
            rule: "",
            source: "manual",
            status: "active",
            hitCount: 0,
            dismissCount: 0,
            createdAt: now,
            updatedAt: now,
          },
          input,
        );
        setRules((prev) => [rule, ...prev]);
        return { ok: true };
      },
      update: async (ruleId, input) => {
        patch(ruleId, (r) => ({ ...applyRuleInput(r, input), updatedAt: Date.now() }));
        return { ok: true };
      },
      setActive: async (ruleId, active) => {
        patch(ruleId, (r) => ({ ...r, status: active ? "active" : "disabled", updatedAt: Date.now() }));
        return { ok: true };
      },
    };
  }, [repositories, rules]);

  return <RulesDataContext.Provider value={value}>{children}</RulesDataContext.Provider>;
}
