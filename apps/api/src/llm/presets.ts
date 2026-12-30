/**
 * Provider presets: where an endpoint lives, which wire protocol it speaks, which reasoning levels each model
 * honors, and (for OpenDesign Cloud) plan concurrency caps and per-model credit multipliers.
 *
 * Model rules are matched in order with `*` globs. Each field of a model profile comes from the first matching rule
 * that defines it, so a narrow rule (a multiplier for one model) can sit above a broad rule (levels for a family).
 */
import { ROUTERPLUS_MODEL, ROUTERPLUS_PLANS, ROUTERPLUS_URL, type ModelPricing } from "@freecorps/prunae-core";
import { LlmError } from "./errors.ts";
import { REASONING_LEVEL_ORDER, type LlmProtocol, type ReasoningLevel, type ReasoningMode } from "./types.ts";

export type ProviderId =
  | "opendesign"
  | "routerplus"
  | "openai"
  | "anthropic"
  | "cloudflare-gateway"
  | "workers-ai"
  | "openai-compatible";

/**
 * How an Anthropic model is kept from thinking, and how it is asked to think.
 *
 * - `disabled`: `thinking: { type: "disabled" }`.
 * - `between_tools`: `thinking: { type: "between_tools" }` (models that reject `disabled`).
 * - `lowest_effort`: thinking cannot be turned off on these models; omit `thinking` and send `effort: "low"`, the
 *   cheapest setting the API accepts.
 * - `adaptive`: `thinking: { type: "adaptive" }` plus `output_config.effort`.
 * - `budget`: legacy `thinking: { type: "enabled", budget_tokens }`.
 */
export interface AnthropicThinkingProfile {
  disable: "disabled" | "between_tools" | "lowest_effort";
  enable: "adaptive" | "budget";
}

export interface ModelProfile {
  /** Plan credit multiplier (OpenDesign Cloud); 1 when unset. */
  creditMultiplier?: number;
  /** USD per 1M input / cached / output tokens; falls back to `REFERENCE_PRICING` when unset. */
  pricing?: ModelPricing;
  /** Prices of a call whose whole prompt, cache reads and writes included, is over `overInputTokens`. */
  longPromptPricing?: { overInputTokens: number; pricing: ModelPricing };
  /** Reasoning levels the model honors. Empty means the model takes no reasoning parameter at all. */
  reasoningLevels?: readonly ReasoningLevel[];
  anthropicThinking?: AnthropicThinkingProfile;
  /**
   * Output tokens a thinking call needs on top of the answer, for models whose reasoning counts against the output
   * cap (`max_tokens`). A thinking request's cap is raised by this much, so reasoning cannot crowd out the tool call.
   */
  thinkingReserveTokens?: number;
  /** Largest output cap the model accepts; caps above it are clamped. Falls back to the preset's default. */
  maxOutputTokens?: number;
  /**
   * `false` for models that, thinking on an open-ended review prompt (a part, the system or security pass), reason
   * until the output cap and never answer. Those turns then run without thinking unless the operator opts in.
   * Closed questions (per-finding verification, checks) keep their configured reasoning.
   */
  openEndedThinking?: boolean;
  /**
   * The provider caches prompt prefixes by itself, but only once a call that sent them has ended: parallel calls that
   * share a long prefix are worth staggering (`coordinatePrefixes`).
   */
  automaticPrefixCache?: boolean;
}

export interface ModelRule extends ModelProfile {
  /** Model id glob, matched case-insensitively; `*` matches any run of characters. */
  match: string;
}

export interface PlanInfo {
  label: string;
  /** Maximum concurrent in-flight requests allowed by the plan. */
  concurrency: number;
}

export interface ProviderPreset {
  id: ProviderId;
  label: string;
  protocol: LlmProtocol;
  /** Base URL; may contain `{accountId}` / `{gatewayId}` placeholders. Empty when the endpoint must supply one. */
  baseUrl: string;
  defaultHeaders: Readonly<Record<string, string>>;
  /** Field carrying the output-token cap on OpenAI-style bodies. */
  maxTokensField: "max_tokens" | "max_completion_tokens";
  /** Whether assistant tool-call turns echo `reasoning_content` back (DeepSeek-style thinking with tools). */
  echoReasoningContent: boolean;
  /** Levels assumed for models no rule describes. */
  defaultReasoningLevels: readonly ReasoningLevel[];
  defaultMaxOutputTokens: number;
  models: readonly ModelRule[];
  plans?: Readonly<Record<string, PlanInfo>>;
}

export type OpenDesignPlan = "go" | "plus" | "pro" | "max";

export const OPENDESIGN_PLANS: Readonly<Record<OpenDesignPlan, PlanInfo>> = {
  go: { label: "Go", concurrency: 10 },
  plus: { label: "Plus", concurrency: 20 },
  pro: { label: "Pro", concurrency: 30 },
  max: { label: "Max", concurrency: 50 },
};

/**
 * Room for DeepSeek's chain of thought on top of a thinking call's answer budget. Measured on production reviews:
 * `verify/turn1` p99 is ~4 000 tokens and `verify/turn2` p99 is ~3 100, while larger caps let `verify/turn3` spin
 * into 12k-token rumination loops whenever a lookup was truncated. With `DEFAULT_VERIFY_MAX_OUTPUT_TOKENS` (1 024),
 * a verifier turn gets 4 096 output tokens before falling into the cached non-thinking retry.
 */
export const DEEPSEEK_THINKING_RESERVE_TOKENS = 3_072;
export const DEEPSEEK_MAX_OUTPUT_TOKENS = 65_536;

/**
 * DeepSeek's peak price for V4.1 Flash. OpenDesign values usage at it at every hour, for every variant of the model:
 * the per-call amounts of its usage page match these rates (checked 2026-12-23), not the off-peak ones, which are half.
 */
const DEEPSEEK_FLASH_PRICING: ModelPricing = { inputUsdPerMillion: 0.3, cachedInputUsdPerMillion: 0.006, outputUsdPerMillion: 1.2 };

const OPENAI_STYLE_LEVELS: readonly ReasoningLevel[] = ["none", "low", "medium", "high"];
const ADAPTIVE_LEVELS: readonly ReasoningLevel[] = ["none", "low", "medium", "high", "xhigh", "max"];

/**
 * Anthropic's first-party prices, from https://platform.claude.com/docs/en/about-claude/pricing (checked 2026-12-30).
 * Cache writes have no entry: they cost 1.25x (5 minutes) or 2x (1 hour) the input price on every model, which the
 * usage parser counts as premium input tokens (`anthropicUsage`). Cache reads are not a fixed share of the input price.
 */
const usd = (input: number, cachedInput: number, output: number): ModelPricing =>
  ({ inputUsdPerMillion: input, cachedInputUsdPerMillion: cachedInput, outputUsdPerMillion: output });

const ALWAYS_THINKS: AnthropicThinkingProfile = { disable: "lowest_effort", enable: "adaptive" };
const ADAPTIVE: AnthropicThinkingProfile = { disable: "disabled", enable: "adaptive" };

/** The first match wins, so a minor version (`claude-opus-5-5*`) sits above its generation (`claude-opus-5*`). */
const ANTHROPIC_MODELS: readonly ModelRule[] = [
  // Thinking is always on: "none" falls back to the lowest effort the API accepts.
  { match: "claude-fable-5-2*", pricing: usd(8, 0.2, 40) },
  { match: "claude-fable-5-1*", pricing: usd(10, 0.25, 50) },
  { match: "claude-fable-*", pricing: usd(10, 1, 50), reasoningLevels: ADAPTIVE_LEVELS, anthropicThinking: ALWAYS_THINKS },
  { match: "claude-mythos-5-2*", pricing: usd(8, 0.2, 40) },
  { match: "claude-mythos-5-1*", pricing: usd(10, 0.25, 50) },
  { match: "claude-mythos-*", pricing: usd(10, 1, 50), reasoningLevels: ADAPTIVE_LEVELS, anthropicThinking: ALWAYS_THINKS },
  { match: "claude-opus-5-6*", pricing: usd(4, 0.2, 20), reasoningLevels: ADAPTIVE_LEVELS, anthropicThinking: ALWAYS_THINKS },
  { match: "claude-opus-5-5*", pricing: usd(4, 0.2, 20), reasoningLevels: ADAPTIVE_LEVELS, anthropicThinking: ALWAYS_THINKS },
  // Rejects `between_tools` as well as `disabled`.
  { match: "claude-sonnet-5-6*", pricing: usd(2, 0.1, 10), reasoningLevels: ADAPTIVE_LEVELS, anthropicThinking: ALWAYS_THINKS },
  // Rejects `disabled`; `between_tools` is its thinking-off switch.
  {
    match: "claude-sonnet-5-5*",
    pricing: usd(2, 0.1, 10),
    reasoningLevels: ADAPTIVE_LEVELS,
    anthropicThinking: { disable: "between_tools", enable: "adaptive" },
  },
  { match: "claude-opus-5*", pricing: usd(5, 0.5, 25), reasoningLevels: ADAPTIVE_LEVELS, anthropicThinking: ADAPTIVE },
  { match: "claude-sonnet-5*", pricing: usd(2, 0.2, 10), reasoningLevels: ADAPTIVE_LEVELS, anthropicThinking: ADAPTIVE },
  // Haiku 5.5: a prompt over 100,000 tokens pays five times as much for all of its tokens.
  {
    match: "claude-haiku-5*",
    pricing: usd(0.1, 0.01, 0.5),
    longPromptPricing: { overInputTokens: 100_000, pricing: usd(0.5, 0.05, 2.5) },
    reasoningLevels: ADAPTIVE_LEVELS,
    anthropicThinking: ADAPTIVE,
  },
  { match: "claude-opus-4-8*", pricing: usd(5, 0.5, 25), reasoningLevels: ADAPTIVE_LEVELS, anthropicThinking: ADAPTIVE },
  { match: "claude-opus-4-7*", pricing: usd(5, 0.5, 25), reasoningLevels: ADAPTIVE_LEVELS, anthropicThinking: ADAPTIVE },
  {
    match: "claude-opus-4-6*",
    pricing: usd(5, 0.5, 25),
    reasoningLevels: ["none", "low", "medium", "high", "max"],
    anthropicThinking: ADAPTIVE,
  },
  {
    match: "claude-sonnet-4-6*",
    pricing: usd(3, 0.3, 15),
    reasoningLevels: ["none", "low", "medium", "high", "max"],
    anthropicThinking: ADAPTIVE,
  },
  { match: "claude-opus-4-5*", pricing: usd(5, 0.5, 25) },
  // Opus 4.1 and 4.
  { match: "claude-opus-4*", pricing: usd(15, 1.5, 75) },
  // Haiku 4.5.
  { match: "claude-haiku-*", pricing: usd(1, 0.1, 5) },
  // Older models (Sonnet 4.5, …) only know fixed thinking budgets.
  {
    match: "claude-*",
    pricing: usd(3, 0.3, 15),
    reasoningLevels: ["none", "low", "medium", "high"],
    anthropicThinking: { disable: "disabled", enable: "budget" },
  },
];

export const PROVIDER_PRESETS: Readonly<Record<ProviderId, ProviderPreset>> = {
  routerplus: {
    id: "routerplus",
    label: "RouterPlus",
    protocol: "openai-chat",
    baseUrl: ROUTERPLUS_URL,
    defaultHeaders: {},
    maxTokensField: "max_tokens",
    echoReasoningContent: true,
    defaultReasoningLevels: ["none", "high"],
    defaultMaxOutputTokens: 393_216,
    models: [{
      match: ROUTERPLUS_MODEL,
      maxOutputTokens: 393_216,
      pricing: DEEPSEEK_FLASH_PRICING,
      thinkingReserveTokens: DEEPSEEK_THINKING_RESERVE_TOKENS,
      openEndedThinking: false,
      automaticPrefixCache: true,
    }],
    plans: ROUTERPLUS_PLANS,
  },
  opendesign: {
    id: "opendesign",
    label: "OpenDesign Cloud",
    protocol: "openai-chat",
    baseUrl: "https://amr-link.open-design.ai/v1",
    defaultHeaders: {},
    maxTokensField: "max_tokens",
    echoReasoningContent: true,
    defaultReasoningLevels: OPENAI_STYLE_LEVELS,
    defaultMaxOutputTokens: 32_000,
    models: [
      // Multipliers: open-design.ai/model-credits (2026-12). They are promotional and change. The page does not list
      // `-eco-1214`, and a plan's balance fell by about its full price, without Eco's discount: it counts as 1.
      // The 1214 snapshot also caps output at 32k tokens.
      { match: "deepseek-v4.1-flash-1214", creditMultiplier: 0.42, maxOutputTokens: 32_000 },
      { match: "deepseek-v4.1-flash-eco-1214", creditMultiplier: 1 },
      { match: "deepseek-v4.1-flash-eco*", creditMultiplier: 0.27 },
      { match: "deepseek-v4.1-flash*", creditMultiplier: 0.5 },
      // DeepSeek is either thinking or not: any thinking request maps to "high". Its reasoning tokens count against
      // `max_tokens`, so a thinking call gets room for the chain of thought on top of the answer. On open-ended review
      // prompts it reasons until any cap and never answers, so those turns run without thinking.
      {
        match: "deepseek-*",
        reasoningLevels: ["none", "high"],
        pricing: DEEPSEEK_FLASH_PRICING,
        thinkingReserveTokens: DEEPSEEK_THINKING_RESERVE_TOKENS,
        maxOutputTokens: DEEPSEEK_MAX_OUTPUT_TOKENS,
        openEndedThinking: false,
        automaticPrefixCache: true,
      },
    ],
    plans: OPENDESIGN_PLANS,
  },
  openai: {
    id: "openai",
    label: "OpenAI",
    protocol: "openai-chat",
    baseUrl: "https://api.openai.com/v1",
    defaultHeaders: {},
    maxTokensField: "max_completion_tokens",
    echoReasoningContent: false,
    defaultReasoningLevels: ["none", "low", "medium", "high", "xhigh"],
    defaultMaxOutputTokens: 32_000,
    models: [
      { match: "gpt-5-mini*", pricing: { inputUsdPerMillion: 0.25, cachedInputUsdPerMillion: 0.025, outputUsdPerMillion: 2 }, reasoningLevels: ["minimal", "low", "medium", "high"] },
      { match: "gpt-5.*-mini*", pricing: { inputUsdPerMillion: 0.25, cachedInputUsdPerMillion: 0.025, outputUsdPerMillion: 2 }, reasoningLevels: ["none", "low", "medium", "high"] },
      { match: "gpt-5", pricing: { inputUsdPerMillion: 1.25, cachedInputUsdPerMillion: 0.125, outputUsdPerMillion: 10 }, reasoningLevels: ["minimal", "low", "medium", "high"] },
      { match: "gpt-5-*", pricing: { inputUsdPerMillion: 1.25, cachedInputUsdPerMillion: 0.125, outputUsdPerMillion: 10 }, reasoningLevels: ["minimal", "low", "medium", "high"] },
      { match: "gpt-5.*", pricing: { inputUsdPerMillion: 1.25, cachedInputUsdPerMillion: 0.125, outputUsdPerMillion: 10 }, reasoningLevels: ["none", "low", "medium", "high", "xhigh"] },
      { match: "o1*", reasoningLevels: ["low", "medium", "high"] },
      { match: "o3*", reasoningLevels: ["low", "medium", "high"] },
      { match: "o4-mini*", pricing: { inputUsdPerMillion: 1.1, cachedInputUsdPerMillion: 0.275, outputUsdPerMillion: 4.4 }, reasoningLevels: ["low", "medium", "high"] },
      { match: "o4*", reasoningLevels: ["low", "medium", "high"] },
      { match: "gpt-4o-mini*", pricing: { inputUsdPerMillion: 0.15, cachedInputUsdPerMillion: 0.075, outputUsdPerMillion: 0.6 }, reasoningLevels: [] },
      { match: "gpt-4*", pricing: { inputUsdPerMillion: 2.5, cachedInputUsdPerMillion: 1.25, outputUsdPerMillion: 10 }, reasoningLevels: [] },
    ],
  },
  anthropic: {
    id: "anthropic",
    label: "Anthropic",
    protocol: "anthropic-messages",
    baseUrl: "https://api.anthropic.com/v1",
    defaultHeaders: { "anthropic-version": "2023-06-01" },
    maxTokensField: "max_tokens",
    echoReasoningContent: false,
    defaultReasoningLevels: ["none", "low", "medium", "high"],
    defaultMaxOutputTokens: 32_000,
    models: ANTHROPIC_MODELS,
  },
  "cloudflare-gateway": {
    id: "cloudflare-gateway",
    label: "Cloudflare AI Gateway",
    protocol: "openai-chat",
    // Unified OpenAI-compatible endpoint; models are addressed as `<provider>/<model>`.
    baseUrl: "https://gateway.ai.cloudflare.com/v1/{accountId}/{gatewayId}/compat",
    defaultHeaders: {},
    maxTokensField: "max_tokens",
    echoReasoningContent: false,
    defaultReasoningLevels: OPENAI_STYLE_LEVELS,
    defaultMaxOutputTokens: 32_000,
    models: [
      { match: "workers-ai/*", reasoningLevels: [] },
      { match: "openai/gpt-4*", reasoningLevels: [] },
    ],
  },
  "workers-ai": {
    id: "workers-ai",
    label: "Workers AI",
    protocol: "openai-chat",
    baseUrl: "https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/v1",
    defaultHeaders: {},
    maxTokensField: "max_tokens",
    echoReasoningContent: false,
    // Most Workers AI models validate inputs strictly, so only send reasoning params to models known to take them.
    defaultReasoningLevels: [],
    defaultMaxOutputTokens: 8_192,
    models: [{ match: "@cf/openai/gpt-oss-*", reasoningLevels: ["low", "medium", "high"] }],
  },
  "openai-compatible": {
    id: "openai-compatible",
    label: "OpenAI-compatible",
    protocol: "openai-chat",
    baseUrl: "",
    defaultHeaders: {},
    maxTokensField: "max_tokens",
    echoReasoningContent: true,
    defaultReasoningLevels: OPENAI_STYLE_LEVELS,
    defaultMaxOutputTokens: 32_000,
    models: [
      {
        match: "deepseek-*",
        reasoningLevels: ["none", "high"],
        thinkingReserveTokens: DEEPSEEK_THINKING_RESERVE_TOKENS,
        maxOutputTokens: DEEPSEEK_MAX_OUTPUT_TOKENS,
        openEndedThinking: false,
        automaticPrefixCache: true,
      },
    ],
  },
};

/** Connection settings for one configured LLM endpoint (one row of `llmEndpoints`). */
export interface LlmEndpointConfig {
  provider: ProviderId;
  apiKey?: string;
  /** Overrides the preset base URL (required for `openai-compatible`). */
  baseUrl?: string;
  /** Overrides the preset protocol, e.g. an AI Gateway route to the native Anthropic API. */
  protocol?: LlmProtocol;
  /** Cloudflare account id for `cloudflare-gateway` / `workers-ai`. */
  accountId?: string;
  gatewayId?: string;
  /** Token for authenticated AI Gateways (`cf-aig-authorization`). */
  gatewayToken?: string;
  headers?: Readonly<Record<string, string>>;
  /** Overrides the honored reasoning levels for every model on this endpoint. */
  reasoningLevels?: readonly ReasoningLevel[];
  /** Plan id (e.g. OpenDesign `go` / `plus` / `pro` / `max`). */
  plan?: string;
  /** Explicit concurrency cap; wins over the plan. */
  concurrency?: number;
}

/** A Pass is a single-model endpoint, even for an inherited repo model or an in-flight fallback. */
export function endpointModel(provider: ProviderId, configured: string): string {
  if (provider === "routerplus") return ROUTERPLUS_MODEL;
  // The reverse fallback uses OpenDesign's unprefixed ID for the same 1214 release.
  if (provider === "opendesign" && configured === ROUTERPLUS_MODEL) return "deepseek-v4.1-flash-1214";
  return configured;
}

export function getPreset(id: ProviderId): ProviderPreset {
  const preset = PROVIDER_PRESETS[id];
  if (!preset) throw new LlmError("bad_request", `Unknown LLM provider preset "${String(id)}"`);
  return preset;
}

const globCache = new Map<string, RegExp>();

export function matchModel(pattern: string, model: string): boolean {
  let re = globCache.get(pattern);
  if (!re) {
    const source = pattern
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    re = new RegExp(`^${source}$`, "i");
    globCache.set(pattern, re);
  }
  return re.test(model);
}

export interface ResolvedModelProfile {
  creditMultiplier: number;
  pricing?: ModelPricing;
  longPromptPricing?: NonNullable<ModelProfile["longPromptPricing"]>;
  reasoningLevels: readonly ReasoningLevel[];
  anthropicThinking?: AnthropicThinkingProfile;
  thinkingReserveTokens?: number;
  maxOutputTokens?: number;
  openEndedThinking?: boolean;
  automaticPrefixCache?: boolean;
}

export function effectiveProtocol(endpoint: Pick<LlmEndpointConfig, "provider" | "protocol">): LlmProtocol {
  return endpoint.protocol ?? getPreset(endpoint.provider).protocol;
}

/** Resolves the model profile for `model` on an endpoint (or bare preset). */
export function resolveModelProfile(
  endpoint: Pick<LlmEndpointConfig, "provider" | "protocol" | "reasoningLevels">,
  model: string,
): ResolvedModelProfile {
  const preset = getPreset(endpoint.provider);
  model = endpointModel(endpoint.provider, model);
  const protocol = effectiveProtocol(endpoint);
  const rules: ModelRule[] = [...preset.models];
  // An OpenAI-style preset routed to the native Anthropic API (e.g. via AI Gateway) still needs Claude's rules.
  if (protocol === "anthropic-messages" && preset.id !== "anthropic") rules.push(...ANTHROPIC_MODELS);
  // Gateway model ids are often `<provider>/<model>`; match the bare id too.
  const bare = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;

  let creditMultiplier: number | undefined;
  let pricing: ModelPricing | undefined;
  let longPromptPricing: ModelProfile["longPromptPricing"];
  let reasoningLevels: readonly ReasoningLevel[] | undefined;
  let anthropicThinking: AnthropicThinkingProfile | undefined;
  let thinkingReserveTokens: number | undefined;
  let maxOutputTokens: number | undefined;
  let openEndedThinking: boolean | undefined;
  let automaticPrefixCache: boolean | undefined;
  for (const rule of rules) {
    if (!matchModel(rule.match, model) && !matchModel(rule.match, bare)) continue;
    creditMultiplier ??= rule.creditMultiplier;
    pricing ??= rule.pricing;
    longPromptPricing ??= rule.longPromptPricing;
    reasoningLevels ??= rule.reasoningLevels;
    anthropicThinking ??= rule.anthropicThinking;
    thinkingReserveTokens ??= rule.thinkingReserveTokens;
    maxOutputTokens ??= rule.maxOutputTokens;
    openEndedThinking ??= rule.openEndedThinking;
    automaticPrefixCache ??= rule.automaticPrefixCache;
  }
  if (protocol === "anthropic-messages") anthropicThinking ??= { disable: "disabled", enable: "adaptive" };

  const profile: ResolvedModelProfile = {
    creditMultiplier: creditMultiplier ?? 1,
    reasoningLevels: endpoint.reasoningLevels ?? reasoningLevels ?? preset.defaultReasoningLevels,
  };
  if (pricing) profile.pricing = pricing;
  if (longPromptPricing) profile.longPromptPricing = longPromptPricing;
  if (anthropicThinking) profile.anthropicThinking = anthropicThinking;
  if (thinkingReserveTokens !== undefined) profile.thinkingReserveTokens = thinkingReserveTokens;
  if (maxOutputTokens !== undefined) profile.maxOutputTokens = maxOutputTokens;
  if (openEndedThinking !== undefined) profile.openEndedThinking = openEndedThinking;
  if (automaticPrefixCache !== undefined) profile.automaticPrefixCache = automaticPrefixCache;
  return profile;
}

/**
 * Reference rate card used when a call carries no `pricing`: a neutral baseline, not a provider quote. Calibrate per
 * endpoint with `costScale`, or pass the model's real prices with the call.
 */
export const REFERENCE_PRICING: ModelPricing = {
  inputUsdPerMillion: 1,
  cachedInputUsdPerMillion: 0.1,
  outputUsdPerMillion: 4,
};

/**
 * Reasoning level for open-ended review turns (parts, system and security passes): `"none"` on models whose profile
 * says thinking never converges there, unless the operator opted in; the configured level otherwise.
 */
export function openEndedReasoning(
  endpoint: Pick<LlmEndpointConfig, "provider" | "protocol" | "reasoningLevels">,
  model: string,
  configured: ReasoningLevel | undefined,
  optIn = false,
): ReasoningLevel | undefined {
  if (optIn) return configured;
  return resolveModelProfile(endpoint, model).openEndedThinking === false ? "none" : configured;
}

/**
 * The output cap to send for a call that asked for `requested` tokens of answer. A thinking call on a model whose
 * reasoning counts against the cap gets its reserve on top, but the reserve never pushes the cap past what the model
 * accepts. A model profile's `maxOutputTokens` is a hard limit: nothing is sent above it. Without one, an explicit
 * request above the preset default is sent as is (the provider decides).
 */
export function effectiveOutputCap(
  endpoint: Pick<LlmEndpointConfig, "provider" | "protocol" | "reasoningLevels">,
  model: string,
  requested: number,
  thinking: boolean,
): number {
  const profile = resolveModelProfile(endpoint, model);
  const wanted = thinking && profile.thinkingReserveTokens !== undefined ? requested + profile.thinkingReserveTokens : requested;
  if (profile.maxOutputTokens !== undefined) return Math.max(1, Math.min(wanted, profile.maxOutputTokens));
  const ceiling = getPreset(endpoint.provider).defaultMaxOutputTokens;
  return Math.max(1, Math.min(wanted, Math.max(ceiling, requested)));
}

/**
 * Per-model pricing of a call with `inputTokens` of prompt when the preset knows it, else `undefined` (callers fall
 * back to `REFERENCE_PRICING`).
 */
export function modelPricing(provider: ProviderId, model: string, inputTokens = 0): ModelPricing | undefined {
  const { pricing, longPromptPricing: long } = resolveModelProfile({ provider }, model);
  return long && inputTokens > long.overInputTokens ? long.pricing : pricing;
}

/** Credit multiplier for a model (OpenDesign Cloud plans); 1 when the preset does not price per model. */
export function creditMultiplier(provider: ProviderId, model: string): number {
  return resolveModelProfile({ provider }, model).creditMultiplier;
}

/** Reasoning levels a model honors on a provider. */
export function honoredReasoningLevels(provider: ProviderId, model: string): readonly ReasoningLevel[] {
  return resolveModelProfile({ provider }, model).reasoningLevels;
}

/** Concurrency cap for an endpoint: explicit override, else its plan, else `undefined` (no known cap). */
export function planConcurrency(endpoint: Pick<LlmEndpointConfig, "provider" | "plan" | "concurrency">): number | undefined {
  if (endpoint.concurrency !== undefined) return endpoint.concurrency;
  if (endpoint.plan === undefined) return undefined;
  return getPreset(endpoint.provider).plans?.[endpoint.plan.toLowerCase()]?.concurrency;
}

const rank = (level: ReasoningLevel) => REASONING_LEVEL_ORDER.indexOf(level);

/**
 * Picks the reasoning level to send.
 *
 * - `none` mode sends `"none"` whenever the model honors it, otherwise the cheapest level it does honor.
 * - `thinking` mode sends the requested level (default `"high"`) when honored, otherwise the nearest honored level
 *   above it, otherwise the highest honored level.
 * - Returns `undefined` when the model takes no reasoning parameter (or cannot think, in `thinking` mode).
 */
export function resolveReasoningLevel(
  levels: readonly ReasoningLevel[],
  mode: ReasoningMode,
  requested?: ReasoningLevel,
): ReasoningLevel | undefined {
  if (levels.length === 0) return undefined;
  const sorted = [...levels].sort((a, b) => rank(a) - rank(b));
  if (mode === "none") return sorted.includes("none") ? "none" : sorted[0];
  const thinking = sorted.filter((level) => level !== "none");
  if (thinking.length === 0) return undefined;
  const target = requested && requested !== "none" ? requested : "high";
  if (thinking.includes(target)) return target;
  return thinking.find((level) => rank(level) >= rank(target)) ?? thinking[thinking.length - 1];
}

/** Resolves an endpoint's base URL, substituting Cloudflare placeholders. */
export function resolveBaseUrl(endpoint: LlmEndpointConfig): string {
  const preset = getPreset(endpoint.provider);
  const template = endpoint.baseUrl ?? preset.baseUrl;
  if (!template) {
    throw new LlmError("bad_request", `Provider "${preset.id}" needs an explicit baseUrl`, { code: "missing_base_url" });
  }
  const url = template
    .replace("{accountId}", endpoint.accountId ?? "{accountId}")
    .replace("{gatewayId}", endpoint.gatewayId ?? "{gatewayId}");
  const missing = /\{(accountId|gatewayId)\}/.exec(url);
  if (missing) {
    throw new LlmError("bad_request", `Provider "${preset.id}" needs "${missing[1]}" to build its URL`, {
      code: "missing_endpoint_field",
    });
  }
  return url.replace(/\/+$/, "");
}
