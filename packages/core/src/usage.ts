import type { ModelPricing, TokenUsage, UsageEstimate } from "./types.ts";

/**
 * Estimates raw USD spend and optional plan-credit consumption (e.g. OpenDesign Cloud coding plans).
 */
export function estimateUsage(usage: TokenUsage, pricing: ModelPricing): UsageEstimate {
  const uncachedInput = Math.max(0, usage.inputTokens - usage.cachedInputTokens);
  const billableInput = uncachedInput + Math.max(0, usage.cacheWritePremiumTokens ?? 0);
  const inputUsd =
    (billableInput * pricing.inputUsdPerMillion + usage.cachedInputTokens * pricing.cachedInputUsdPerMillion) / 1_000_000;
  const outputUsd = (usage.outputTokens * pricing.outputUsdPerMillion) / 1_000_000;
  const usd = inputUsd + outputUsd;
  const multiplier = pricing.planMultiplier ?? 1;
  return {
    usd,
    planCredits: usd * multiplier,
  };
}
