/**
 * Endpoint presets offered by onboarding. Mirrors the provider catalog the API ships (`apps/api/src/llm/presets.ts`);
 * the web keeps only what the picker shows, so it never imports server code.
 */

import { ROUTERPLUS_MODEL, ROUTERPLUS_URL, ROUTERPLUS_SECRET, type RouterPlusPlan } from "@freecorps/prunae-core";
import { PASS_PLANS } from "@/lib/use-costs-data";

export type ProviderId = "routerplus" | "opendesign" | "openai" | "anthropic" | "cloudflare-gateway";
export type OpenDesignPlan = "go" | "plus" | "pro" | "max";

export interface ProviderOption {
  id: ProviderId;
  label: string;
  hint: string;
  baseUrl: string;
  defaultModel: string;
  defaultSecretRef: string;
  recommended?: boolean;
}

export const PROVIDERS: readonly ProviderOption[] = [
  {
    id: "opendesign",
    label: "OpenDesign Cloud",
    hint: "One-click preset, plan-aware concurrency",
    baseUrl: "https://amr-link.open-design.ai/v1",
    defaultModel: "deepseek-v4.1-flash-eco",
    defaultSecretRef: "OPENDESIGN_API_KEY",
    recommended: true,
  },
  {
    id: "routerplus",
    label: "RouterPlus",
    hint: "Pass · DeepSeek V4.1 Flash 1214",
    baseUrl: ROUTERPLUS_URL,
    defaultModel: ROUTERPLUS_MODEL,
    defaultSecretRef: ROUTERPLUS_SECRET,
  },
  {
    id: "openai",
    label: "OpenAI",
    hint: "GPT-5 family, Responses-compatible",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-5.2",
    defaultSecretRef: "OPENAI_API_KEY",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    hint: "Claude with adaptive thinking",
    baseUrl: "https://api.anthropic.com/v1",
    defaultModel: "claude-sonnet-5-5",
    defaultSecretRef: "ANTHROPIC_API_KEY",
  },
  {
    id: "cloudflare-gateway",
    label: "Cloudflare AI Gateway",
    hint: "Any provider through your gateway",
    baseUrl: "https://gateway.ai.cloudflare.com/v1/{accountId}/{gatewayId}/compat",
    defaultModel: "openai/gpt-5.2",
    defaultSecretRef: "AI_GATEWAY_TOKEN",
  },
];

export interface PlanOption {
  id: OpenDesignPlan | RouterPlusPlan;
  label: string;
  /** Concurrent LLM calls the workpool allows for this plan. */
  concurrency: number;
}

export const OPENDESIGN_PLANS: readonly PlanOption[] = [
  { id: "go", label: "Go", concurrency: 10 },
  { id: "plus", label: "Plus", concurrency: 20 },
  { id: "pro", label: "Pro", concurrency: 30 },
  { id: "max", label: "Max", concurrency: 50 },
];

export interface ModelOption {
  id: string;
  /** Credit multiplier against the plan allowance. */
  multiplier: number;
  note: string;
}

export const OPENDESIGN_MODELS: readonly ModelOption[] = [
  { id: "deepseek-v4.1-flash-eco", multiplier: 0.27, note: "Cheapest; ideal for mechanical stages" },
  { id: "deepseek-v4.1-flash", multiplier: 0.5, note: "Balanced bug judgement" },
];

export function providerById(id: ProviderId): ProviderOption {
  return PROVIDERS.find((p) => p.id === id) ?? (PROVIDERS[0] as ProviderOption);
}

export function planById(id: PlanOption["id"]): PlanOption {
  return (
    PASS_PLANS.find((p) => p.id === id) ??
    OPENDESIGN_PLANS.find((p) => p.id === id) ??
    (OPENDESIGN_PLANS[0] as PlanOption)
  );
}

export function formatMultiplier(value: number): string {
  return `${value.toFixed(2).replace(/0$/, "")}×`;
}
