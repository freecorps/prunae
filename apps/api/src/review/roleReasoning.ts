import type { ReasoningEffortSetting } from "@freecorps/prunae-core";
import { matchModel } from "../llm/presets.ts";
import type { ReasoningLevel } from "../llm/types.ts";

/** Pipeline roles that take a reasoning level from the review profile. */
export type ReasoningRole = "review" | "verify";

interface RoleReasoningRule {
  /** Model id glob (same syntax as the provider presets' `match`). */
  match: string;
  review?: ReasoningLevel;
  verify?: ReasoningLevel;
}

/**
 * Per-role reasoning recommendations, resolved when a profile says `reasoning: auto` (the default).
 *
 * Seam: this is model knowledge and belongs with the model presets (`src/llm/presets.ts`). It lives here only until
 * the presets' `ModelProfile` grows a per-role recommendation; then `recommendedRoleReasoning` should read from there
 * and this table goes away. The profile never hard-codes reasoning: it either pins a level or defers to this lookup.
 *
 * DeepSeek: open-ended review turns with thinking do not converge, while closed per-finding verification does.
 */
const ROLE_REASONING: readonly RoleReasoningRule[] = [{ match: "deepseek-*", review: "none", verify: "high" }];

/** The recommended reasoning level for `model` in `role`, or `undefined` to leave the request without one. */
export function recommendedRoleReasoning(model: string, role: ReasoningRole): ReasoningLevel | undefined {
  // Gateway model ids are often `<provider>/<model>`; match the bare id too.
  const bare = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
  for (const rule of ROLE_REASONING) {
    if (!matchModel(rule.match, model) && !matchModel(rule.match, bare)) continue;
    const level = rule[role];
    if (level !== undefined) return level;
  }
  return undefined;
}

/** Resolves a profile reasoning setting: a pinned level wins; `auto` (or unset) asks the model recommendation. */
export function resolveRoleReasoning(
  setting: ReasoningEffortSetting | undefined,
  model: string,
  role: ReasoningRole,
): ReasoningLevel | undefined {
  if (setting !== undefined && setting !== "auto") return setting;
  return recommendedRoleReasoning(model, role);
}
