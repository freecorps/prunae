import {
  ROUTERPLUS_MODEL,
  ROUTERPLUS_SECRET,
  ROUTERPLUS_URL,
  ROUTERPLUS_PLANS,
  routerPlusPlan,
  type RouterPlusPlan,
} from "@freecorps/prunae-core";
import { makeFunctionReference } from "@freecorps/ember-client";
import { createContext, useContext, useEffect } from "react";

/* -------------------------------------------------------------------------------------------------------------------
 * Providers & plans
 *
 * Mirrors `apps/api/src/llm/presets.ts` and `apps/api/ember/endpoints.ts` by hand (the web never imports server
 * code): provider ids, preset base URLs, OpenDesign Cloud plan caps and the default chat headroom.
 * ----------------------------------------------------------------------------------------------------------------- */

export type ProviderId =
  | "opendesign"
  | "routerplus"
  | "openai"
  | "anthropic"
  | "cloudflare-gateway"
  | "workers-ai"
  | "openai-compatible";
export type PlanId = RouterPlusPlan | "go" | "plus" | "pro" | "max";

export interface ProviderPreset {
  id: ProviderId;
  label: string;
  hint: string;
  /** Preset base URL. `{placeholders}` must be filled in; empty means the endpoint supplies its own. */
  baseUrl: string;
  /** Suggested env secret holding the key. */
  secretRef: string;
  defaultModel: string;
  /** Concurrency cap when the provider has no plan table. */
  defaultConcurrency: number;
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "opendesign",
    label: "OpenDesign Cloud",
    hint: "Plan-aware concurrency & allowance",
    baseUrl: "https://amr-link.open-design.ai/v1",
    secretRef: "OPENDESIGN_API_KEY",
    defaultModel: "deepseek-v4.1-flash-eco",
    defaultConcurrency: 10,
  },
  {
    id: "routerplus",
    label: "RouterPlus",
    hint: "Pass · DeepSeek V4.1 Flash 1214",
    baseUrl: ROUTERPLUS_URL,
    secretRef: ROUTERPLUS_SECRET,
    defaultModel: ROUTERPLUS_MODEL,
    defaultConcurrency: ROUTERPLUS_PLANS.pass.concurrency,
  },
  {
    id: "openai",
    label: "OpenAI",
    hint: "GPT-5 family",
    baseUrl: "https://api.openai.com/v1",
    secretRef: "OPENAI_API_KEY",
    defaultModel: "gpt-5.2",
    defaultConcurrency: 8,
  },
  {
    id: "anthropic",
    label: "Anthropic",
    hint: "Claude with adaptive thinking",
    baseUrl: "https://api.anthropic.com/v1",
    secretRef: "ANTHROPIC_API_KEY",
    defaultModel: "claude-sonnet-5-5",
    defaultConcurrency: 8,
  },
  {
    id: "cloudflare-gateway",
    label: "Cloudflare AI Gateway",
    hint: "Any provider through your gateway",
    baseUrl: "https://gateway.ai.cloudflare.com/v1/{accountId}/{gatewayId}/compat",
    secretRef: "AI_GATEWAY_TOKEN",
    defaultModel: "openai/gpt-5.2",
    defaultConcurrency: 8,
  },
  {
    id: "workers-ai",
    label: "Workers AI",
    hint: "Models on Cloudflare's network",
    baseUrl: "https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/v1",
    secretRef: "WORKERS_AI_TOKEN",
    defaultModel: "@cf/openai/gpt-oss-120b",
    defaultConcurrency: 8,
  },
  {
    id: "openai-compatible",
    label: "OpenAI-compatible",
    hint: "Any /chat/completions endpoint",
    baseUrl: "",
    secretRef: "LLM_API_KEY",
    defaultModel: "deepseek-chat",
    defaultConcurrency: 8,
  },
];

export interface PlanPreset {
  id: PlanId;
  label: string;
  /** Concurrent in-flight calls the plan allows. */
  concurrency: number;
  /**
   * Coding Plan credits per 7-day cycle and, on the plan that has one, per rolling 5-hour window
   * (open-design.ai/model-credits, 2026-12). What Prunae used of them is still an estimate.
   */
  allowance: { fiveHour?: number; sevenDay: number };
}

export const OPENDESIGN_PLANS: readonly PlanPreset[] = [
  { id: "go", label: "Go", concurrency: 10, allowance: { fiveHour: 18, sevenDay: 55 } },
  { id: "plus", label: "Plus", concurrency: 20, allowance: { sevenDay: 74 } },
  { id: "pro", label: "Pro", concurrency: 30, allowance: { sevenDay: 107 } },
  { id: "max", label: "Max", concurrency: 50, allowance: { sevenDay: 178 } },
];

/** OpenDesign Cloud credit multipliers by model (the API's `creditMultiplier`). */
export const OPENDESIGN_MULTIPLIERS: Readonly<Record<string, number>> = {
  "deepseek-v4.1-flash-eco": 0.27,
  "deepseek-v4.1-flash": 0.5,
  "deepseek-v4.1-flash-eco-1214": 1,
  "deepseek-v4.1-flash-1214": 0.42,
};

export function providerPreset(id: ProviderId): ProviderPreset {
  return PROVIDER_PRESETS.find((p) => p.id === id) ?? (PROVIDER_PRESETS[0] as ProviderPreset);
}

export const PASS_PLANS = (Object.keys(ROUTERPLUS_PLANS) as RouterPlusPlan[]).map((id) => ({
  id,
  ...ROUTERPLUS_PLANS[id],
}));

export function providerPlans(provider: ProviderId) {
  if (provider === "routerplus") return PASS_PLANS;
  return provider === "opendesign" ? OPENDESIGN_PLANS : [];
}

export function planPreset(id: string | undefined): PlanPreset | undefined {
  return OPENDESIGN_PLANS.find((p) => p.id === id);
}

/** Slots reserved for the chat lane by default: a quarter of the cap, at least 1 and at most 2 (0 on a cap of 1). */
export function defaultHeadroomSlots(maxConcurrency: number): number {
  if (maxConcurrency <= 1) return 0;
  return Math.min(2, Math.max(1, Math.floor(maxConcurrency / 4)));
}

/* -------------------------------------------------------------------------------------------------------------------
 * Validation (the same rules the API enforces, checked before any mutation runs)
 * ----------------------------------------------------------------------------------------------------------------- */

const RESERVED_SECRET_PREFIXES = ["GITHUB_", "EMBER_", "BETTER_AUTH", "AUTH_", "CLOUDFLARE_", "CF_ACCOUNT"];
const SECRET_REF_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const SECRET_REF_SUFFIX = /_(API_KEY|KEY|TOKEN)$/;
/** Shapes real keys take: vendor prefixes, JWTs, or long opaque runs with lowercase letters or digits mixed in. */
const RAW_KEY_PATTERN = /^(sk-|sk_|od-|pk-|rk-|xox|ghp_|gho_|github_pat_|eyJ)|[a-z0-9]{24,}|[-.]/;

/**
 * An env secret name (`OPENDESIGN_API_KEY`), never a key itself. `""` is allowed only for keyless endpoints when
 * `allowEmpty` is set. Returns a message, or null when valid. Messages never echo the value.
 */
export function validateSecretRef(value: string, { allowEmpty = false }: { allowEmpty?: boolean } = {}): string | null {
  const ref = value.trim();
  if (ref === "") return allowEmpty ? null : "Name the Worker secret that holds the key, e.g. OPENDESIGN_API_KEY.";
  if (RAW_KEY_PATTERN.test(ref) && !SECRET_REF_PATTERN.test(ref)) {
    return "This looks like a raw API key. Store it as a Worker secret and enter the secret's name instead.";
  }
  if (!SECRET_REF_PATTERN.test(ref)) return "Use an env var name: UPPER_SNAKE_CASE, starting with a letter.";
  if (!SECRET_REF_SUFFIX.test(ref)) return "The secret name must end in _API_KEY, _KEY or _TOKEN.";
  if (RESERVED_SECRET_PREFIXES.some((prefix) => ref.startsWith(prefix))) {
    return "That name is reserved for Prunae's own credentials.";
  }
  return null;
}

/** An absolute `https://` URL with no embedded credentials and no unfilled `{placeholders}`. */
export function validateBaseUrl(value: string): string | null {
  const url = value.trim();
  if (url === "") return "Enter the endpoint's base URL.";
  if (/[{}]/.test(url)) return "Replace the {placeholders} with your account and gateway ids.";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "Enter an absolute URL, e.g. https://llm.example.com/v1.";
  }
  if (parsed.protocol !== "https:") return "The base URL must use https://.";
  if (parsed.username || parsed.password) return "The base URL may not embed credentials.";
  return null;
}

/* -------------------------------------------------------------------------------------------------------------------
 * Rows the dashboard renders
 * ----------------------------------------------------------------------------------------------------------------- */

export interface LaneCapacity {
  chat: number;
  review: number;
  background: number;
}

export interface EndpointRow {
  id: string;
  name: string;
  provider: ProviderId;
  providerLabel: string;
  baseUrl: string;
  /** Masked secret name (`OPEN…_KEY`); the reference itself never reaches the browser. */
  secretRefHint: string;
  hasSecretRef: boolean;
  planId?: string;
  planLabel?: string;
  planStartedAt?: number;
  maxConcurrency: number;
  headroomSlots: number;
  costScale: number;
  enabled: boolean;
  /** Endpoint calls move to while this one's plan quota is spent. */
  fallbackEndpointId?: string;
  /** The provider reported the plan's quota as spent; calls use the fallback until then. */
  exhaustedUntil?: number;
  updatedAt: number;
  lanes: LaneCapacity;
}

export interface UsageTotals {
  calls: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  estimatedUsd: number;
  estimatedPlanCredits: number;
}

export interface UsageWindow extends UsageTotals {
  start: number;
  end: number;
}

export interface EndpointUsage {
  endpointId: string;
  now: number;
  fiveHour: UsageWindow;
  sevenDay: UsageWindow & { aligned: boolean };
  monthly?: UsageWindow & { aligned: boolean };
  /** The server is still totalling older calls, so both windows can read low. */
  partial?: true;
}

/** Spend of one (stage, model) pair over the breakdown's scope. */
export interface SpendSlice {
  stage: string;
  model: string;
  calls: number;
  tokens: number;
  usd: number;
  credits: number;
}

export interface EndpointInput {
  name: string;
  provider: ProviderId;
  useForReviews?: boolean;
  reusePass?: boolean;
  /** Env secret name. On edit, `undefined` keeps the stored one. */
  secretRef?: string;
  baseUrl: string;
  planId?: PlanId;
  planStartedAt?: number;
  maxConcurrency: number;
  headroomSlots: number;
  enabled: boolean;
  /** Absent: no fallback. */
  fallbackEndpointId?: string;
}

export const MODEL_ROLES = ["review", "critique", "chat", "mechanical"] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];
/** `auto` uses the model preset's recommendation for the role (DeepSeek: review none, critique high). */
export type ReasoningEffort = "auto" | "high" | "medium" | "low" | "none";

export interface RoleAssignment {
  role: ModelRole;
  endpointId: string | null;
  model: string;
  reasoning: ReasoningEffort;
}

export const ROLE_META: Record<ModelRole, { label: string; description: string; reasoning: ReasoningEffort }> = {
  review: { label: "Review", description: "Per-part judgement with lookups", reasoning: "auto" },
  critique: { label: "Critique", description: "Verifies each drafted finding", reasoning: "auto" },
  chat: { label: "Chat", description: "@prunae threads and replies", reasoning: "low" },
  mechanical: { label: "Mechanical", description: "Walkthrough, grouping, summaries", reasoning: "none" },
};

export type MutationOutcome = { ok: true } | { ok: false; error: string };
export type CreateEndpointOutcome = { ok: true; endpointId: string } | { ok: false; error: string };

/** Whether a value is known: until it is `ready`, zeros and defaults are not facts. */
export type DataStatus = "loading" | "ready" | "unavailable";

/* -------------------------------------------------------------------------------------------------------------------
 * Live Ember function references (`apps/api/ember/{endpoints,usage}.ts`, on the org shard)
 * ----------------------------------------------------------------------------------------------------------------- */

export interface LiveEndpointDoc extends Omit<EndpointRow, "id"> {
  _id: string;
  _creationTime: number;
}

export type LiveUsageSummary = EndpointUsage;

export interface LiveStageUsage extends UsageTotals {
  stage: string;
  models: string[];
}

export interface LiveReviewUsage {
  reviewId: string;
  stages: LiveStageUsage[];
}

export interface EndpointCreateArgs {
  useForReviews?: boolean;
  reusePass?: boolean;
  name: string;
  provider: ProviderId;
  secretRef: string;
  baseUrl?: string;
  planId?: string;
  planStartedAt?: number;
  maxConcurrency?: number;
  headroomSlots?: number;
  enabled?: boolean;
  fallbackEndpointId?: string;
}

export interface EndpointUpdateArgs {
  endpointId: string;
  name?: string;
  provider?: ProviderId;
  secretRef?: string;
  baseUrl?: string;
  planId?: string | null;
  planStartedAt?: number | null;
  maxConcurrency?: number;
  headroomSlots?: number;
  enabled?: boolean;
  fallbackEndpointId?: string | null;
}

export interface LiveModelRoleDoc {
  role: ModelRole;
  endpointId?: string;
  model: string;
  reasoning: ReasoningEffort;
}

export const COSTS_REFS = {
  endpointsList: makeFunctionReference<"query", Record<string, never>, LiveEndpointDoc[]>("endpoints:list"),
  endpointsCreate: makeFunctionReference<"mutation", EndpointCreateArgs, string>("endpoints:create"),
  endpointsUpdate: makeFunctionReference<"mutation", EndpointUpdateArgs, null>("endpoints:update"),
  endpointsRemove: makeFunctionReference<
    "mutation",
    { endpointId: string },
    { removed: boolean; unlinkedRepositories: number }
  >("endpoints:remove"),
  endpointsClearExhausted: makeFunctionReference<"mutation", { endpointId: string }, null>("endpoints:clearExhausted"),
  endpointsGetModelRoles: makeFunctionReference<"query", Record<string, never>, LiveModelRoleDoc[] | null>(
    "endpoints:getModelRoles",
  ),
  endpointsSetModelRoles: makeFunctionReference<"mutation", { roles: LiveModelRoleDoc[] }, string>(
    "endpoints:setModelRoles",
  ),
  usageSummary: makeFunctionReference<"query", { endpointId?: string; now?: number }, LiveUsageSummary[]>(
    "usage:summaryByEndpoint",
  ),
  usageByReviews: makeFunctionReference<"query", { reviewIds: string[] }, LiveReviewUsage[]>("usage:byReviews"),
} as const;

export function toEndpointRow({ _id, _creationTime: _created, ...doc }: LiveEndpointDoc): EndpointRow {
  return { id: _id, ...doc };
}

/** Create args from the form: the API derives anything left out (plan cap, headroom). */
export function toCreateArgs(input: EndpointInput): EndpointCreateArgs {
  return {
    name: input.name.trim(),
    provider: input.provider,
    ...(input.useForReviews ? { useForReviews: true } : {}),
    ...(input.reusePass ? { reusePass: true } : {}),
    secretRef: (input.secretRef ?? "").trim(),
    ...(input.baseUrl.trim() !== "" ? { baseUrl: input.baseUrl.trim() } : {}),
    ...(input.planId !== undefined ? { planId: input.planId } : {}),
    ...(input.planStartedAt !== undefined ? { planStartedAt: input.planStartedAt } : {}),
    maxConcurrency: input.maxConcurrency,
    headroomSlots: input.headroomSlots,
    enabled: input.enabled,
    ...(input.fallbackEndpointId !== undefined ? { fallbackEndpointId: input.fallbackEndpointId } : {}),
  };
}

export function toUpdateArgs(endpointId: string, input: EndpointInput): EndpointUpdateArgs {
  return {
    endpointId,
    name: input.name.trim(),
    provider: input.provider,
    ...(input.secretRef !== undefined && input.secretRef.trim() !== "" ? { secretRef: input.secretRef.trim() } : {}),
    baseUrl: input.baseUrl.trim(),
    planId: input.planId ?? null,
    planStartedAt: input.planStartedAt ?? null,
    maxConcurrency: input.maxConcurrency,
    headroomSlots: input.headroomSlots,
    enabled: input.enabled,
    fallbackEndpointId: input.fallbackEndpointId ?? null,
  };
}

/** Flattens per-review stage usage into (stage, model) slices. Stages that ran several models split evenly. */
export function spendFromReviews(reviews: readonly LiveReviewUsage[]): SpendSlice[] {
  const slices = new Map<string, SpendSlice>();
  for (const review of reviews) {
    for (const stage of review.stages) {
      const models = stage.models.length > 0 ? stage.models : ["unknown"];
      const share = 1 / models.length;
      for (const model of models) {
        const key = `${stage.stage}\u0000${model}`;
        const slice = slices.get(key) ?? { stage: stage.stage, model, calls: 0, tokens: 0, usd: 0, credits: 0 };
        slice.calls += stage.calls * share;
        // Reasoning is a subset of the output tokens.
        slice.tokens += (stage.inputTokens + stage.outputTokens) * share;
        slice.usd += stage.estimatedUsd * share;
        slice.credits += stage.estimatedPlanCredits * share;
        slices.set(key, slice);
      }
    }
  }
  return [...slices.values()];
}

/* -------------------------------------------------------------------------------------------------------------------
 * Allowance & formatting
 * ----------------------------------------------------------------------------------------------------------------- */

export const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export interface AllowanceGauge {
  id: "fiveHour" | "sevenDay" | "monthly";
  label: string;
  windowLabel: string;
  usedCredits: number;
  limitCredits: number;
  usd: number;
  calls: number;
  /** 0–1, clamped. */
  ratio: number;
  /** When the plan-aligned 7-day cycle resets. Rolling windows have no reset: calls simply age out. */
  resetsAt?: number;
}

export function allowanceGauges(endpoint: EndpointRow, usage: EndpointUsage | undefined): AllowanceGauge[] {
  const gauge = (
    id: AllowanceGauge["id"],
    label: string,
    windowLabel: string,
    window: UsageWindow | undefined,
    limit: number,
  ): AllowanceGauge => {
    const used = window?.estimatedPlanCredits ?? 0;
    return {
      id,
      label,
      windowLabel,
      usedCredits: used,
      limitCredits: limit,
      usd: window?.estimatedUsd ?? 0,
      calls: window?.calls ?? 0,
      ratio: limit > 0 ? Math.min(1, Math.max(0, used / limit)) : 0,
    };
  };
  if (endpoint.provider === "routerplus") {
    const pass = routerPlusPlan(endpoint.planId);
    if (!pass) return [];
    const month = usage?.monthly;
    const meter = gauge(
      "monthly",
      month?.aligned ? "Monthly cycle" : "Last 30 days",
      "Monthly allowance",
      month,
      pass.monthlyUsd,
    );
    return [month?.aligned ? { ...meter, resetsAt: month.end } : meter];
  }
  const plan = planPreset(endpoint.planId);
  if (!plan) return [];
  const seven = usage?.sevenDay;
  const sevenGauge = gauge(
    "sevenDay",
    "7-day cycle",
    seven?.aligned ? "Aligned to plan start" : "Rolling 7 days",
    seven,
    plan.allowance.sevenDay,
  );
  return [
    ...(plan.allowance.fiveHour !== undefined
      ? [gauge("fiveHour", "5-hour window", "Rolling 5 hours", usage?.fiveHour, plan.allowance.fiveHour)]
      : []),
    seven?.aligned ? { ...sevenGauge, resetsAt: seven.end } : sevenGauge,
  ];
}

const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2 });
const COMPACT = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

/** `$3.81`; sub-cent amounts keep three decimals (`$0.004`). */
export function formatUsd(value: number): string {
  if (value > 0 && value < 0.01) return `$${value.toFixed(3)}`;
  return USD.format(value);
}

/** `6.84 cr` below ten credits, `71.2 cr` from ten up. */
export function formatCredits(value: number): string {
  return `${value < 10 ? value.toFixed(2) : value.toFixed(1)} cr`;
}

export function formatPercent(ratio: number): string {
  return `${Math.round(ratio * 100)}%`;
}

export function formatTokens(value: number): string {
  return COMPACT.format(value);
}

/** `resets in 2h 14m`, `resets in 3d 4h`, `resets in 12m`. */
export function formatResetIn(at: number, now: number): string {
  const minutes = Math.max(0, Math.round((at - now) / 60_000));
  if (minutes < 60) return `resets in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `resets in ${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
  return `resets in ${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export const STAGE_LABEL: Record<string, string> = {
  review_part: "Review parts",
  local_review: "Local reviews",
  critique: "Critique",
  system_pass: "System pass",
  security_pass: "Security pass",
  chat: "Chat",
  walkthrough: "Walkthrough",
};

export function stageLabel(stage: string): string {
  return STAGE_LABEL[stage] ?? stage.replaceAll("_", " ");
}

/* -------------------------------------------------------------------------------------------------------------------
 * Context
 * ----------------------------------------------------------------------------------------------------------------- */

export type CostsDataMode = "live" | "preview";

export interface CostsDataValue {
  mode: CostsDataMode;
  /** True until the first live snapshot of the endpoint list arrives. */
  loading: boolean;
  /** Independent of usage and spend errors, which do not affect setup. */
  endpointsUnavailable: boolean;
  /** Set when the live API refused a query. */
  error: string | null;
  endpoints: EndpointRow[];
  usage: Record<string, EndpointUsage>;
  usageStatus: DataStatus;
  /** Stage × model spend, and what it covers ("recent 20 reviews", "last 7 days"). */
  spend: SpendSlice[];
  spendScope: string;
  spendStatus: DataStatus;
  /** Defaults until `rolesStatus` is `ready`: a save before that is refused, it would overwrite the stored roles. */
  roles: RoleAssignment[];
  rolesStatus: DataStatus;
  createEndpoint: (input: EndpointInput) => Promise<CreateEndpointOutcome>;
  updateEndpoint: (endpointId: string, input: EndpointInput) => Promise<MutationOutcome>;
  /** Moves the endpoint to another plan of its provider. The concurrency cap and the chat headroom follow the plan. */
  setEndpointPlan: (endpointId: string, planId: PlanId, name?: string) => Promise<MutationOutcome>;
  setEndpointEnabled: (endpointId: string, enabled: boolean) => Promise<MutationOutcome>;
  removeEndpoint: (endpointId: string) => Promise<MutationOutcome>;
  /** Clears a spent-quota mark (the plan was topped up or reset early). */
  clearExhausted: (endpointId: string) => Promise<MutationOutcome>;
  setRole: (role: ModelRole, patch: Partial<Omit<RoleAssignment, "role">>) => Promise<MutationOutcome>;
  /** Runs every role on one endpoint and model. */
  setDefaultModel: (endpoint: Pick<EndpointRow, "id" | "provider">, model: string) => Promise<MutationOutcome>;
  /** Subscribes to the per-review spend breakdown (only the Costs view needs it). */
  watchSpend: (on: boolean) => void;
}

export const CostsDataContext = createContext<CostsDataValue | null>(null);

/** Endpoints, allowance and spend of the active org: live Ember subscriptions, or the preview workspace's data. */
export function useCostsData(): CostsDataValue {
  const ctx = useContext(CostsDataContext);
  if (!ctx) throw new Error("useCostsData must be used inside <CostsDataProvider>");
  return ctx;
}

/** Like `useCostsData`, and keeps the spend breakdown subscribed while the caller is mounted. */
export function useCostsDataWithSpend(): CostsDataValue {
  const data = useCostsData();
  const { watchSpend } = data;
  useEffect(() => {
    watchSpend(true);
    return () => watchSpend(false);
  }, [watchSpend]);
  return data;
}

/* -------------------------------------------------------------------------------------------------------------------
 * Role assignments (kept per org in this browser until the API stores them)
 * ----------------------------------------------------------------------------------------------------------------- */

const ROLES_STORAGE_PREFIX = "prunae-model-roles:";
/** Mechanical work on OpenDesign Cloud runs on the cheapest model. */
const OPENDESIGN_MECHANICAL_MODEL = "deepseek-v4.1-flash-eco";

export function defaultRoles(endpoints: readonly EndpointRow[]): RoleAssignment[] {
  const primary = endpoints.find((e) => e.enabled) ?? endpoints[0];
  const isOpenDesign = primary?.provider === "opendesign";
  const model = primary ? (isOpenDesign ? "deepseek-v4.1-flash" : providerPreset(primary.provider).defaultModel) : "";
  return MODEL_ROLES.map((role) => ({
    role,
    endpointId: primary?.id ?? null,
    model: role === "mechanical" && isOpenDesign ? OPENDESIGN_MECHANICAL_MODEL : model,
    reasoning: ROLE_META[role].reasoning,
  }));
}

/** Every role on one endpoint and model, keeping the reasoning already set per role. */
export function defaultModelRoles(
  roles: readonly RoleAssignment[],
  endpoint: Pick<EndpointRow, "id" | "provider">,
  model: string,
): RoleAssignment[] {
  return MODEL_ROLES.map((role) => ({
    role,
    endpointId: endpoint.id,
    model: role === "mechanical" && endpoint.provider === "opendesign" ? OPENDESIGN_MECHANICAL_MODEL : model,
    reasoning: roles.find((r) => r.role === role)?.reasoning ?? ROLE_META[role].reasoning,
  }));
}

export function readStoredRoles(orgKey: string): RoleAssignment[] | null {
  try {
    const raw = globalThis.localStorage?.getItem(ROLES_STORAGE_PREFIX + orgKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    const roles = parsed.filter(
      (r): r is RoleAssignment =>
        typeof r === "object" &&
        r !== null &&
        MODEL_ROLES.includes((r as RoleAssignment).role) &&
        typeof (r as RoleAssignment).model === "string",
    );
    return MODEL_ROLES.every((role) => roles.some((r) => r.role === role)) ? roles : null;
  } catch {
    return null;
  }
}

export function storeRoles(orgKey: string, roles: readonly RoleAssignment[]): void {
  try {
    globalThis.localStorage?.setItem(ROLES_STORAGE_PREFIX + orgKey, JSON.stringify(roles));
  } catch {
    // Storage can be unavailable (private mode): assignments still apply for this session.
  }
}

/** Applies a patch to one role; a mechanical role always runs with `reasoning_effort: "none"`. */
export function patchRole(
  roles: readonly RoleAssignment[],
  role: ModelRole,
  patch: Partial<Omit<RoleAssignment, "role">>,
): RoleAssignment[] {
  return roles.map((r) =>
    r.role === role ? { ...r, ...patch, ...(role === "mechanical" ? { reasoning: "none" as const } : {}) } : r,
  );
}
