/**
 * The endpoint under test, from environment variables only. The API key is read once, sent only in the request
 * header by `streamLlm`, and never written to results, caches or logs (`scrub`).
 */
import { estimateUsage } from "@freecorps/prunae-core";
import { redactSecrets } from "../../src/llm/errors.ts";
import { PROVIDER_PRESETS, REFERENCE_PRICING, endpointModel, creditMultiplier, modelPricing, planConcurrency, type LlmEndpointConfig, type ProviderId } from "../../src/llm/presets.ts";
import type { TokenUsage } from "../../src/llm/types.ts";
import type { BacktestReasoning } from "../../src/quality/backtest.ts";

export interface EvalEndpoint {
  config: LlmEndpointConfig;
  /** Review model (all pipeline stages). */
  model: string;
  /** Model of the same-defect judge (always called without thinking). */
  judgeModel: string;
  /** Model of the verification stage (`PRUNAE_EVAL_VERIFY_MODEL`, default: `model`). */
  verifyModel: string;
  /** Reasoning of the review turns and side passes. Default `none`: thinking review calls on DeepSeek Flash tend to
   * reason until the output cap without ever calling `submit_review`. */
  reviewReasoning: BacktestReasoning;
  /** Reasoning of the per-finding verifier. Default `high`. */
  verifyReasoning: BacktestReasoning;
  /** In-flight LLM requests across all fixtures. */
  maxInFlight: number;
}

export const DEFAULT_EVAL_MODEL = "deepseek-v4.1-flash";
const REASONINGS: readonly BacktestReasoning[] = ["none", "low", "medium", "high"];

export function endpointFromEnv(env: Readonly<Record<string, string | undefined>>, options: { allowMissingKey?: boolean } = {}): EvalEndpoint {
  const baseUrl = env.PRUNAE_EVAL_BASE_URL?.trim() || undefined;
  const provider = (env.PRUNAE_EVAL_PROVIDER?.trim() || (baseUrl ? "openai-compatible" : "opendesign")) as ProviderId;
  if (!(provider in PROVIDER_PRESETS)) throw new Error(`PRUNAE_EVAL_PROVIDER must be one of ${Object.keys(PROVIDER_PRESETS).join(", ")}`);
  if (!baseUrl && !PROVIDER_PRESETS[provider].baseUrl) throw new Error(`provider ${provider} needs PRUNAE_EVAL_BASE_URL`);
  const apiKey = env.PRUNAE_EVAL_API_KEY?.trim() || undefined;
  if (!apiKey && !options.allowMissingKey) throw new Error("PRUNAE_EVAL_API_KEY is not set (cached responses replay without it: pass --cache-only)");
  const reasoningVar = (name: string, fallback: BacktestReasoning): BacktestReasoning => {
    const value = (env[name]?.trim() || fallback) as BacktestReasoning;
    if (!REASONINGS.includes(value)) throw new Error(`${name} must be one of ${REASONINGS.join(", ")}`);
    return value;
  };
  const reviewReasoning = reasoningVar("PRUNAE_EVAL_REVIEW_REASONING", "none");
  const verifyReasoning = reasoningVar("PRUNAE_EVAL_VERIFY_REASONING", "high");
  const model = endpointModel(provider, env.PRUNAE_EVAL_MODEL?.trim() || DEFAULT_EVAL_MODEL);
  const plan = env.PRUNAE_EVAL_PLAN?.trim() || undefined;
  const config: LlmEndpointConfig = { provider, ...(apiKey ? { apiKey } : {}), ...(baseUrl ? { baseUrl } : {}), ...(plan ? { plan } : {}) };
  const explicit = Number(env.PRUNAE_EVAL_MAX_IN_FLIGHT);
  const maxInFlight = Number.isInteger(explicit) && explicit > 0 ? explicit : Math.max(1, Math.min(8, planConcurrency(config) ?? 8));
  const verifyModel = endpointModel(provider, env.PRUNAE_EVAL_VERIFY_MODEL?.trim() || model);
  return { config, model, judgeModel: endpointModel(provider, env.PRUNAE_EVAL_JUDGE_MODEL?.trim() || model), verifyModel, reviewReasoning, verifyReasoning, maxInFlight };
}

/** Parses a `--review-reasoning` / `--verify-reasoning` value. */
export function parseReasoning(name: string, value: string): BacktestReasoning {
  if (!REASONINGS.includes(value as BacktestReasoning)) throw new Error(`--${name} must be one of ${REASONINGS.join(", ")}`);
  return value as BacktestReasoning;
}

/** Safe to print and to store: no key, no custom headers. */
export function describeEndpoint(e: EvalEndpoint): string {
  let host = "preset";
  try {
    host = new URL(e.config.baseUrl ?? PROVIDER_PRESETS[e.config.provider].baseUrl).host;
  } catch {
    /* keep "preset" */
  }
  return `${e.config.provider} @ ${host} model=${e.model} review=${e.reviewReasoning} verify=${e.verifyReasoning}${e.verifyModel !== e.model ? ` verifyModel=${e.verifyModel}` : ""} judge=${e.judgeModel} inFlight=${e.maxInFlight}`;
}

/** Endpoint identity for cache keys and run metadata. */
export function endpointIdentity(e: EvalEndpoint): { provider: string; baseUrl: string } {
  return { provider: e.config.provider, baseUrl: (e.config.baseUrl ?? PROVIDER_PRESETS[e.config.provider].baseUrl).replace(/\/+$/, "") };
}

/** Removes the configured key and anything that looks like a credential from text bound for logs or results. */
export function scrub(text: string, endpoint?: EvalEndpoint | null): string {
  const key = endpoint?.config.apiKey;
  return redactSecrets(key && key.length >= 8 ? text.split(key).join("[redacted]") : text);
}

export interface CallCost {
  usd: number;
  planCredits: number;
}

/** The ledger's math (`estimateCallCost` without `costScale`): preset prices, else the reference rate card. */
export function callCost(provider: ProviderId, model: string, usage: TokenUsage): CallCost {
  const base = modelPricing(provider, model, usage.inputTokens) ?? REFERENCE_PRICING;
  const estimate = estimateUsage(usage, { ...base, planMultiplier: base.planMultiplier ?? creditMultiplier(provider, model) });
  return { usd: estimate.usd, planCredits: estimate.planCredits };
}
