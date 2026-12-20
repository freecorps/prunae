import {
  defaultHeadroomSlots,
  planPreset,
  providerPreset,
  SEVEN_DAYS_MS,
  type EndpointInput,
  type EndpointRow,
  type EndpointUsage,
  type SpendSlice,
  type UsageWindow,
} from "@/lib/use-costs-data";

/**
 * Preview workspace for Costs & Models: two working endpoints and a disabled gateway, a week of ledger totals and a
 * stage × model spend breakdown. Numbers are fixed (relative to `now`) so tests can assert on them.
 */

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

export function maskSecretRef(secretRef: string): string {
  if (secretRef === "") return "";
  if (secretRef.length <= 8) return "••••";
  return `${secretRef.slice(0, 4)}…${secretRef.slice(-4)}`;
}

export function laneCapacity(maxConcurrency: number, headroomSlots: number) {
  const max = Math.max(1, Math.floor(maxConcurrency));
  const headroom = Math.max(0, Math.min(max - 1, Math.floor(headroomSlots)));
  return { chat: max, review: max - headroom, background: max - headroom };
}

/** An endpoint row as the API would return it after `endpoints:create` / `endpoints:update`. */
export function endpointFromInput(id: string, input: EndpointInput, now: number, previous?: EndpointRow): EndpointRow {
  const preset = providerPreset(input.provider);
  const plan = input.provider === "opendesign" ? planPreset(input.planId) : undefined;
  const secretRef = input.secretRef?.trim();
  return {
    id,
    name: input.name.trim(),
    provider: input.provider,
    providerLabel: preset.label,
    baseUrl: (input.baseUrl.trim() || preset.baseUrl).replace(/\/+$/, ""),
    secretRefHint: secretRef ? maskSecretRef(secretRef) : (previous?.secretRefHint ?? ""),
    hasSecretRef: secretRef ? true : (previous?.hasSecretRef ?? false),
    ...(plan ? { planId: plan.id, planLabel: plan.label } : {}),
    ...(plan && input.planStartedAt !== undefined ? { planStartedAt: input.planStartedAt } : {}),
    maxConcurrency: input.maxConcurrency,
    headroomSlots: input.headroomSlots,
    costScale: previous?.costScale ?? 1,
    enabled: input.enabled,
    ...(input.fallbackEndpointId !== undefined ? { fallbackEndpointId: input.fallbackEndpointId } : {}),
    ...(previous?.exhaustedUntil !== undefined ? { exhaustedUntil: previous.exhaustedUntil } : {}),
    updatedAt: now,
    lanes: laneCapacity(input.maxConcurrency, input.headroomSlots),
  };
}

function window(start: number, end: number, totals: Partial<UsageWindow>): UsageWindow {
  return {
    start,
    end,
    calls: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    estimatedUsd: 0,
    estimatedPlanCredits: 0,
    ...totals,
  };
}

export interface PreviewCosts {
  endpoints: EndpointRow[];
  usage: Record<string, EndpointUsage>;
  spend: SpendSlice[];
}

export function createPreviewCosts(now: number): PreviewCosts {
  // The Pro plan started 17 days and 6 hours ago: the current 7-day cycle began 3 days 6 hours ago.
  const planStartedAt = now - 17 * DAY - 6 * HOUR;
  const cycleStart = planStartedAt + 2 * SEVEN_DAYS_MS;

  const opendesign: EndpointRow = {
    id: "ep_opendesign",
    name: "OpenDesign Cloud · Pro",
    provider: "opendesign",
    providerLabel: "OpenDesign Cloud",
    baseUrl: "https://amr-link.open-design.ai/v1",
    secretRefHint: maskSecretRef("OPENDESIGN_API_KEY"),
    hasSecretRef: true,
    planId: "pro",
    planLabel: "Pro",
    planStartedAt,
    maxConcurrency: 30,
    headroomSlots: defaultHeadroomSlots(30),
    costScale: 1,
    enabled: true,
    updatedAt: now - 3 * DAY,
    lanes: laneCapacity(30, 2),
  };
  const anthropic: EndpointRow = {
    id: "ep_anthropic",
    name: "Anthropic · Claude",
    provider: "anthropic",
    providerLabel: "Anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    secretRefHint: maskSecretRef("ANTHROPIC_API_KEY"),
    hasSecretRef: true,
    maxConcurrency: 8,
    headroomSlots: 2,
    costScale: 1,
    enabled: true,
    updatedAt: now - 9 * DAY,
    lanes: laneCapacity(8, 2),
  };
  const gateway: EndpointRow = {
    id: "ep_gateway",
    name: "AI Gateway (staging)",
    provider: "cloudflare-gateway",
    providerLabel: "Cloudflare AI Gateway",
    baseUrl: "https://gateway.ai.cloudflare.com/v1/4f2c9e/prunae-staging/compat",
    secretRefHint: maskSecretRef("AI_GATEWAY_TOKEN"),
    hasSecretRef: true,
    maxConcurrency: 8,
    headroomSlots: 2,
    costScale: 1,
    enabled: false,
    updatedAt: now - 21 * DAY,
    lanes: laneCapacity(8, 2),
  };

  const fiveStart = now - 5 * HOUR;
  const usage: Record<string, EndpointUsage> = {
    [opendesign.id]: {
      endpointId: opendesign.id,
      now,
      fiveHour: window(fiveStart, now, {
        calls: 214,
        inputTokens: 5_840_000,
        cachedInputTokens: 2_210_000,
        outputTokens: 412_000,
        reasoningTokens: 268_000,
        estimatedUsd: 13.68,
        estimatedPlanCredits: 6.84,
      }),
      sevenDay: {
        ...window(cycleStart, cycleStart + SEVEN_DAYS_MS, {
          calls: 2_310,
          inputTokens: 61_400_000,
          cachedInputTokens: 23_900_000,
          outputTokens: 4_380_000,
          reasoningTokens: 2_960_000,
          estimatedUsd: 142.4,
          estimatedPlanCredits: 71.2,
        }),
        aligned: true,
      },
    },
    [anthropic.id]: {
      endpointId: anthropic.id,
      now,
      fiveHour: window(fiveStart, now, { calls: 31, estimatedUsd: 1.92, estimatedPlanCredits: 1.92 }),
      sevenDay: {
        ...window(now - SEVEN_DAYS_MS, now, { calls: 205, estimatedUsd: 18.4, estimatedPlanCredits: 18.4 }),
        aligned: false,
      },
    },
    [gateway.id]: {
      endpointId: gateway.id,
      now,
      fiveHour: window(fiveStart, now, {}),
      sevenDay: { ...window(now - SEVEN_DAYS_MS, now, {}), aligned: false },
    },
  };

  const spend: SpendSlice[] = [
    { stage: "review_part", model: "deepseek-v4.1-flash", calls: 1_240, tokens: 38_200_000, usd: 82.4, credits: 41.2 },
    { stage: "review_part", model: "claude-sonnet-5-5", calls: 64, tokens: 2_100_000, usd: 9.6, credits: 9.6 },
    { stage: "critique", model: "deepseek-v4.1-flash", calls: 512, tokens: 14_900_000, usd: 31.7, credits: 15.85 },
    { stage: "system_pass", model: "deepseek-v4.1-flash", calls: 96, tokens: 8_400_000, usd: 18.2, credits: 9.1 },
    { stage: "chat", model: "claude-sonnet-5-5", calls: 141, tokens: 1_700_000, usd: 8.8, credits: 8.8 },
    { stage: "walkthrough", model: "deepseek-v4.1-flash-eco", calls: 298, tokens: 5_600_000, usd: 6.1, credits: 1.65 },
  ];

  return { endpoints: [opendesign, anthropic, gateway], usage, spend };
}
