/**
 * LLM endpoint configuration (`llmEndpoints`, per-org shard).
 *
 * - Presets fill in the base URL and plan concurrency cap. RouterPlus allows lower caps only.
 * - `headroomSlots` are reserved for the chat lane (priority 10): review and background lanes never run on more than
 *   `maxConcurrency - headroomSlots` slots (see `ember/llm.ts`).
 * - `secretRef` names a Worker env secret (e.g. `OPENDESIGN_API_KEY`). It is never a raw key, never names a Prunae /
 *   Ember / GitHub internal secret, and is never returned by public queries: they expose a masked hint only.
 * - `fallbackEndpointId` names the endpoint to use while this one's plan quota is spent (`exhaustedUntil`, set by
 *   `markExhausted` when a call reports `quota_exhausted`). The links form a chain, never a cycle.
 */
import { ROUTERPLUS_MODEL, ROUTERPLUS_SECRET, ROUTERPLUS_URL } from "@freecorps/prunae-core";
import { EmberError, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, fromAuth, internalMutation, internalQuery, mutation, query, type MutationCtx } from "./_generated/server";
import { getPreset, planConcurrency, resolveBaseUrl, type ProviderId } from "../src/llm/presets.ts";
import { isLlmError } from "../src/llm/errors.ts";
import { createsCycle, endpointForAttempt } from "../src/llm/failover.ts";

export const vProvider = v.union(
  v.literal("opendesign"),
  v.literal("routerplus"),
  v.literal("openai"),
  v.literal("anthropic"),
  v.literal("cloudflare-gateway"),
  v.literal("workers-ai"),
  v.literal("openai-compatible"),
);

/** Concurrency cap for providers without a plan table when none is given. */
export const DEFAULT_MAX_CONCURRENCY = 8;
/** Hard upper bound for `maxConcurrency` (the workpool's own limit is 1000). */
export const MAX_CONCURRENCY_LIMIT = 1000;

/** Slots reserved for the chat lane by default: a quarter of the cap, at least 1 and at most 2 (0 on a cap of 1). */
export function defaultHeadroomSlots(maxConcurrency: number): number {
  if (maxConcurrency <= 1) return 0;
  return Math.min(2, Math.max(1, Math.floor(maxConcurrency / 4)));
}

/** Slots each lane may occupy on an endpoint. */
export function laneCapacity(endpoint: Pick<Doc<"llmEndpoints">, "maxConcurrency" | "headroomSlots" | "pressure">, now?: number) {
  const max = Math.max(1, Math.min(MAX_CONCURRENCY_LIMIT, Math.floor(endpoint.maxConcurrency)));
  const headroom = Math.max(0, Math.min(max - 1, Math.floor(endpoint.headroomSlots)));
  // Public configuration stays static. Admission recovers one slot per quiet 30s without polling or scheduled writes.
  const base = max - headroom;
  const state = endpoint.pressure;
  const recovered = state && now !== undefined ? state.slots + Math.floor(Math.max(0, now - state.at) / 30_000) : base;
  const review = Math.max(1, Math.min(base, recovered));
  return { chat: max, review, background: review };
}

// ---------------------------------------------------------------------------------------------------------------
// Secret references
// ---------------------------------------------------------------------------------------------------------------

/** Env names an endpoint may never point at: they hold Prunae's own credentials, not an LLM key. */
const RESERVED_SECRET_PREFIXES = ["GITHUB_", "EMBER_", "BETTER_AUTH", "AUTH_", "CLOUDFLARE_", "CF_ACCOUNT"];
const SECRET_REF_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const SECRET_REF_SUFFIX = /_(API_KEY|KEY|TOKEN)$/;

/**
 * Validates a secret reference: an env var name ending in `_API_KEY`, `_KEY` or `_TOKEN`, or `""` for keyless
 * endpoints (e.g. a private OpenAI-compatible gateway). Throws a `ValidationError` that never echoes the value.
 */
export function assertSecretRef(secretRef: string): void {
  if (secretRef === "") return;
  if (!SECRET_REF_PATTERN.test(secretRef) || !SECRET_REF_SUFFIX.test(secretRef)) {
    throw new EmberError(
      "ValidationError",
      "secretRef must be the name of a Worker env secret (e.g. OPENDESIGN_API_KEY), never a raw API key",
    );
  }
  if (RESERVED_SECRET_PREFIXES.some((prefix) => secretRef.startsWith(prefix))) {
    throw new EmberError("ValidationError", "secretRef may not reference Prunae's own credentials");
  }
}

/** A hint safe to show in the dashboard: `OPENDESIGN_API_KEY` → `OPEN…_KEY`. */
export function maskSecretRef(secretRef: string): string {
  if (secretRef === "") return "";
  if (secretRef.length <= 8) return "••••";
  return `${secretRef.slice(0, 4)}…${secretRef.slice(-4)}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Public view
// ---------------------------------------------------------------------------------------------------------------

export interface PublicLlmEndpoint {
  _id: Id<"llmEndpoints">;
  _creationTime: number;
  name: string;
  provider: ProviderId;
  providerLabel: string;
  baseUrl: string;
  /** Masked env secret name; the reference itself (and any key) is never returned. */
  secretRefHint: string;
  hasSecretRef: boolean;
  planId?: string;
  planLabel?: string;
  planStartedAt?: number;
  maxConcurrency: number;
  headroomSlots: number;
  costScale: number;
  enabled: boolean;
  /** Endpoint used while this one's quota is spent. */
  fallbackEndpointId?: Id<"llmEndpoints">;
  /** The provider reported the plan's quota as spent; calls go to the fallback until this time. */
  exhaustedUntil?: number;
  updatedAt: number;
  /** Slots each priority lane may occupy. */
  lanes: { chat: number; review: number; background: number };
}

export function toPublicEndpoint(doc: Doc<"llmEndpoints">): PublicLlmEndpoint {
  const preset = getPreset(doc.provider);
  const planLabel = doc.planId === undefined ? undefined : preset.plans?.[doc.planId]?.label;
  return {
    _id: doc._id,
    _creationTime: doc._creationTime,
    name: doc.name,
    provider: doc.provider,
    providerLabel: preset.label,
    baseUrl: doc.baseUrl,
    secretRefHint: maskSecretRef(doc.secretRef),
    hasSecretRef: doc.secretRef !== "",
    ...(doc.planId !== undefined ? { planId: doc.planId } : {}),
    ...(planLabel !== undefined ? { planLabel } : {}),
    ...(doc.planStartedAt !== undefined ? { planStartedAt: doc.planStartedAt } : {}),
    maxConcurrency: doc.maxConcurrency,
    headroomSlots: doc.headroomSlots,
    costScale: doc.costScale,
    enabled: doc.enabled,
    ...(doc.fallbackEndpointId !== undefined ? { fallbackEndpointId: doc.fallbackEndpointId } : {}),
    ...(doc.exhaustedUntil !== undefined ? { exhaustedUntil: doc.exhaustedUntil } : {}),
    updatedAt: doc.updatedAt,
    lanes: laneCapacity(doc),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------------------------------------------

function invalid(message: string): never {
  throw new EmberError("ValidationError", message);
}

function normalizePlan(provider: ProviderId, planId: string | undefined): string | undefined {
  if (planId === undefined) return undefined;
  const plans = getPreset(provider).plans;
  const id = planId.trim().toLowerCase();
  if (!plans) invalid(`Provider "${provider}" has no plans`);
  if (!Object.hasOwn(plans, id)) invalid(`Unknown ${provider} plan "${planId}" (expected one of: ${Object.keys(plans).join(", ")})`);
  return id;
}

function normalizeBaseUrl(provider: ProviderId, baseUrl: string | undefined): string {
  let url: string;
  try {
    url = resolveBaseUrl({ provider, ...(baseUrl !== undefined && baseUrl.trim() !== "" ? { baseUrl: baseUrl.trim() } : {}) });
  } catch (error) {
    if (isLlmError(error)) invalid(error.message);
    throw error;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    invalid("baseUrl must be an absolute URL");
  }
  if (parsed.protocol !== "https:") invalid("baseUrl must use https");
  if (parsed.username || parsed.password) invalid("baseUrl may not embed credentials");
  return url.replace(/\/+$/, "");
}

function checkPass(provider: ProviderId, planId: string | undefined, cap: number, secretRef: string, baseUrl: string) {
  if (secretRef === ROUTERPLUS_SECRET && baseUrl !== ROUTERPLUS_URL) invalid("The RouterPlus secret requires the official API URL");
  if (provider !== "routerplus") return;
  const limit = planId && planConcurrency({ provider, plan: planId });
  if (!limit) invalid("Choose a RouterPlus Pass plan");
  if (cap > limit) invalid(`This RouterPlus plan allows at most ${limit} concurrent calls`);
  if (!secretRef) invalid("RouterPlus needs a Worker secret name");
  if (baseUrl !== ROUTERPLUS_URL) invalid("RouterPlus Pass requires the official API URL");
}

function checkConcurrency(maxConcurrency: number): number {
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > MAX_CONCURRENCY_LIMIT) {
    invalid(`maxConcurrency must be an integer between 1 and ${MAX_CONCURRENCY_LIMIT}`);
  }
  return maxConcurrency;
}

function checkHeadroom(headroomSlots: number, maxConcurrency: number): number {
  if (!Number.isInteger(headroomSlots) || headroomSlots < 0 || headroomSlots >= maxConcurrency) {
    invalid("headroomSlots must be an integer between 0 and maxConcurrency - 1");
  }
  return headroomSlots;
}

function checkCostScale(costScale: number): number {
  if (!Number.isFinite(costScale) || costScale <= 0) invalid("costScale must be a positive number");
  return costScale;
}

/** A fallback must exist, differ from the endpoint, and not lead back to it. */
function checkFallback(ctx: MutationCtx, self: Id<"llmEndpoints"> | undefined, fallbackId: Id<"llmEndpoints">): Id<"llmEndpoints"> {
  if (!ctx.db.get(fallbackId)) invalid("fallbackEndpointId must name an existing endpoint");
  if (self !== undefined && createsCycle(self, fallbackId, ctx.db.query("llmEndpoints").collect())) {
    invalid("fallbackEndpointId may not point at the endpoint itself or at one that falls back to it");
  }
  return fallbackId;
}

function checkName(ctx: MutationCtx, name: string, self?: Id<"llmEndpoints">): string {
  const trimmed = name.trim();
  if (trimmed === "" || trimmed.length > 80) invalid("name must be 1-80 characters");
  const clash = ctx.db
    .query("llmEndpoints")
    .withIndex("by_name", (q) => q.eq("name", trimmed))
    .first();
  if (clash && clash._id !== self) invalid(`An endpoint named "${trimmed}" already exists`);
  return trimmed;
}

// ---------------------------------------------------------------------------------------------------------------
// Functions
// ---------------------------------------------------------------------------------------------------------------

export const list = query({
  shard: { org: fromAuth("org") },
  args: {},
  handler: (ctx) => ctx.db.query("llmEndpoints").collect().map(toPublicEndpoint),
});

export const get = query({
  shard: { org: fromAuth("org") },
  args: { endpointId: v.id("llmEndpoints") },
  handler: (ctx, { endpointId }) => {
    const doc = ctx.db.get(endpointId);
    return doc ? toPublicEndpoint(doc) : null;
  },
});

/** Full row, secret reference included: backend actions only (never exposed to clients). */
export const getInternal = internalQuery({
  args: { endpointId: v.id("llmEndpoints") },
  handler: (ctx, { endpointId }) => ctx.db.get(endpointId),
});

/**
 * The endpoint a call configured for `endpointId` should use at `now`: it, or while its plan quota is spent the first
 * usable endpoint of its fallback chain. Retries skip attempted endpoints even if their quota has
 * already reset, and return null when there are no untried usable endpoints.
 */
export const activeFor = internalQuery({
  args: { endpointId: v.id("llmEndpoints"), now: v.number(), tried: v.optional(v.array(v.id("llmEndpoints"))) },
  handler: (ctx, { endpointId, now, tried }) => {
    const start = ctx.db.get(endpointId);
    if (!start) return null;
    return endpointForAttempt(start, ctx.db.query("llmEndpoints").collect(), now, tried);
  },
});

export const create = mutation({
  shard: { org: fromAuth("org") },
  args: {
    name: v.string(),
    provider: vProvider,
    secretRef: v.string(),
    useForReviews: v.optional(v.boolean()),
    /** Onboarding can be retried after the endpoint was saved but repository setup failed. */
    reusePass: v.optional(v.boolean()),
    baseUrl: v.optional(v.string()),
    planId: v.optional(v.string()),
    planStartedAt: v.optional(v.number()),
    maxConcurrency: v.optional(v.number()),
    headroomSlots: v.optional(v.number()),
    costScale: v.optional(v.number()),
    enabled: v.optional(v.boolean()),
    fallbackEndpointId: v.optional(v.id("llmEndpoints")),
  },
  handler: (ctx, args) => {
    ctx.auth.require();
    const fallbackEndpointId = args.fallbackEndpointId !== undefined ? checkFallback(ctx, undefined, args.fallbackEndpointId) : undefined;
    assertSecretRef(args.secretRef);
    const planId = normalizePlan(args.provider, args.planId);
    const maxConcurrency = checkConcurrency(
      args.maxConcurrency ??
        planConcurrency({ provider: args.provider, ...(planId !== undefined ? { plan: planId } : {}) }) ??
        DEFAULT_MAX_CONCURRENCY,
    );
    const headroomSlots = checkHeadroom(args.headroomSlots ?? defaultHeadroomSlots(maxConcurrency), maxConcurrency);
    const baseUrl = normalizeBaseUrl(args.provider, args.baseUrl);
    checkPass(args.provider, planId, maxConcurrency, args.secretRef, baseUrl);
    const existing = args.reusePass && args.provider === "routerplus"
      ? ctx.db.query("llmEndpoints").collect().find((e) => e.provider === "routerplus" && e.secretRef === args.secretRef)
      : undefined;
    if (existing && (!existing.enabled || existing.planId !== planId)) {
      invalid("This RouterPlus key already has an endpoint. Check its plan and enable it in Costs & Models.");
    }
    const endpointId = existing?._id ?? ctx.db.insert("llmEndpoints", {
      name: checkName(ctx, args.name),
      provider: args.provider,
      baseUrl,
      secretRef: args.secretRef,
      ...(planId !== undefined ? { planId } : {}),
      ...(args.planStartedAt !== undefined ? { planStartedAt: args.planStartedAt } : {}),
      maxConcurrency,
      headroomSlots,
      costScale: checkCostScale(args.costScale ?? 1),
      enabled: args.enabled ?? true,
      ...(fallbackEndpointId !== undefined ? { fallbackEndpointId } : {}),
      updatedAt: ctx.now,
    });
    if (args.useForReviews) {
      if (args.provider !== "routerplus" || args.enabled === false) invalid("Select an enabled RouterPlus Pass");
      const org = ctx.db.query("orgSettings").first();
      const roles = org?.modelRoles ?? [];
      const modelRoles = [
        ...roles.filter((r) => r.role !== "review" && r.role !== "critique"),
        ...(["review", "critique"] as const).map((role) => ({
          role,
          endpointId,
          model: ROUTERPLUS_MODEL,
          reasoning: roles.find((r) => r.role === role)?.reasoning ?? ("auto" as const),
        })),
      ];
      if (org) ctx.db.patch(org._id, { modelRoles, updatedAt: ctx.now });
      else ctx.db.insert("orgSettings", { modelRoles, updatedAt: ctx.now });
    }
    return endpointId;
  },
});

/**
 * Partial update. `planId` / `planStartedAt` accept `null` to clear them. When the provider or plan changes and no
 * explicit `maxConcurrency` is given, the cap follows the new plan; when the cap changes and no explicit
 * `headroomSlots` is given, headroom is re-derived from the new cap.
 */
export const update = mutation({
  shard: { org: fromAuth("org") },
  args: {
    endpointId: v.id("llmEndpoints"),
    name: v.optional(v.string()),
    provider: v.optional(vProvider),
    secretRef: v.optional(v.string()),
    baseUrl: v.optional(v.string()),
    planId: v.optional(v.nullable(v.string())),
    planStartedAt: v.optional(v.nullable(v.number())),
    maxConcurrency: v.optional(v.number()),
    headroomSlots: v.optional(v.number()),
    costScale: v.optional(v.number()),
    enabled: v.optional(v.boolean()),
    /** `null` clears it. */
    fallbackEndpointId: v.optional(v.nullable(v.id("llmEndpoints"))),
  },
  handler: (ctx, args) => {
    ctx.auth.require();
    const doc = ctx.db.get(args.endpointId);
    if (!doc) throw new EmberError("NotFound", "LLM endpoint not found");

    const provider = args.provider ?? doc.provider;
    const providerChanged = provider !== doc.provider;
    if (args.secretRef !== undefined) assertSecretRef(args.secretRef);
    // The ledger belongs to an endpoint ID. Never mix a Pass cycle with another provider’s usage.
    if (providerChanged && (provider === "routerplus" || doc.provider === "routerplus")) {
      invalid("Add a separate endpoint when switching to or from RouterPlus to keep usage history separate");
    }

    const planId =
      args.planId === null
        ? undefined
        : args.planId !== undefined
          ? normalizePlan(provider, args.planId)
          : providerChanged
            ? undefined
            : doc.planId;
    const planChanged = planId !== doc.planId || providerChanged;
    const planCap = planConcurrency({ provider, ...(planId !== undefined ? { plan: planId } : {}) });
    const maxConcurrency = checkConcurrency(
      args.maxConcurrency ?? (planChanged && planCap !== undefined ? planCap : doc.maxConcurrency),
    );
    const headroomSlots = checkHeadroom(
      args.headroomSlots ??
        (maxConcurrency !== doc.maxConcurrency ? defaultHeadroomSlots(maxConcurrency) : doc.headroomSlots),
      maxConcurrency,
    );
    const baseUrl =
      args.baseUrl !== undefined || providerChanged
        ? normalizeBaseUrl(provider, args.baseUrl ?? (providerChanged ? undefined : doc.baseUrl))
        : doc.baseUrl;
    checkPass(provider, planId, maxConcurrency, args.secretRef ?? doc.secretRef, baseUrl);
    const planStartedAt =
      args.planStartedAt === null ? undefined : (args.planStartedAt ?? doc.planStartedAt);
    const fallbackEndpointId =
      args.fallbackEndpointId === null
        ? undefined
        : args.fallbackEndpointId !== undefined
          ? checkFallback(ctx, doc._id, args.fallbackEndpointId)
          : doc.fallbackEndpointId;

    ctx.db.patch(doc._id, {
      name: args.name !== undefined ? checkName(ctx, args.name, doc._id) : doc.name,
      provider,
      baseUrl,
      ...(args.secretRef !== undefined ? { secretRef: args.secretRef } : {}),
      // A field set to `undefined` is removed by `patch`.
      planId,
      planStartedAt,
      maxConcurrency,
      headroomSlots,
      ...(maxConcurrency !== doc.maxConcurrency || headroomSlots !== doc.headroomSlots || provider !== doc.provider ||
        baseUrl !== doc.baseUrl || args.secretRef !== undefined ? { pressure: undefined } : {}),
      ...(provider === "routerplus" && planChanged ? { exhaustedUntil: undefined } : {}),
      costScale: args.costScale !== undefined ? checkCostScale(args.costScale) : doc.costScale,
      ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
      fallbackEndpointId,
      updatedAt: ctx.now,
    });
    return null;
  },
});

/** Deletes an endpoint and unlinks it from repositories (ledger rows keep their historical `endpointId`). */
export const remove = mutation({
  shard: { org: fromAuth("org") },
  args: { endpointId: v.id("llmEndpoints") },
  handler: (ctx, { endpointId }) => {
    ctx.auth.require();
    if (!ctx.db.get(endpointId)) return { removed: false, unlinkedRepositories: 0 };
    let unlinkedRepositories = 0;
    for (const repo of ctx.db.query("repositories").collect()) {
      if (repo.endpointId === endpointId) {
        ctx.db.patch(repo._id, { endpointId: undefined, updatedAt: ctx.now });
        unlinkedRepositories++;
      }
    }
    for (const other of ctx.db.query("llmEndpoints").collect()) {
      if (other.fallbackEndpointId === endpointId) ctx.db.patch(other._id, { fallbackEndpointId: undefined, updatedAt: ctx.now });
    }
    ctx.db.delete(endpointId);
    return { removed: true, unlinkedRepositories };
  },
});

/** Marks an endpoint's plan quota as spent until `until` (never shortens a later mark). */
export const markExhausted = internalMutation({
  args: { endpointId: v.id("llmEndpoints"), until: v.number() },
  handler: (ctx, { endpointId, until }) => {
    const doc = ctx.db.get(endpointId);
    if (!doc) return null;
    if (doc.exhaustedUntil !== undefined && doc.exhaustedUntil >= until) return null;
    ctx.db.patch(endpointId, { exhaustedUntil: until, updatedAt: ctx.now });
    return null;
  },
});

/** Clears an endpoint's spent-quota mark (the plan was topped up or reset early). */
export const clearExhausted = mutation({
  shard: { org: fromAuth("org") },
  args: { endpointId: v.id("llmEndpoints") },
  handler: (ctx, { endpointId }) => {
    ctx.auth.require();
    const doc = ctx.db.get(endpointId);
    if (!doc) throw new EmberError("NotFound", "LLM endpoint not found");
    if (doc.exhaustedUntil !== undefined) ctx.db.patch(endpointId, { exhaustedUntil: undefined, updatedAt: ctx.now });
    return null;
  },
});

function parseModelsPayload(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const root = payload as Record<string, unknown>;
  const list = Array.isArray(root.data) ? root.data : Array.isArray(root.models) ? root.models : [];
  const ids = new Set<string>();
  for (const entry of list) {
    if (typeof entry === "string" && entry.trim()) {
      ids.add(entry.trim());
    } else if (entry && typeof entry === "object") {
      const id = (entry as Record<string, unknown>).id;
      if (typeof id === "string" && id.trim()) ids.add(id.trim());
    }
  }
  return [...ids].sort((a, b) => a.localeCompare(b));
}

const vModelRoleAssignment = v.object({
  role: v.union(v.literal("review"), v.literal("critique"), v.literal("chat"), v.literal("mechanical")),
  endpointId: v.optional(v.id("llmEndpoints")),
  model: v.string(),
  reasoning: v.union(v.literal("auto"), v.literal("high"), v.literal("medium"), v.literal("low"), v.literal("none")),
});

/** Organization-wide model role assignments (review / critique / chat / mechanical), or `null` when unset. */
export const getModelRoles = query({
  shard: { org: fromAuth("org") },
  args: {},
  handler: (ctx) => ctx.db.query("orgSettings").first()?.modelRoles ?? null,
});

/** Persists organization-wide model role assignments on the org shard so reviews and chat honor them. */
export const setModelRoles = mutation({
  shard: { org: fromAuth("org") },
  args: { roles: v.array(vModelRoleAssignment) },
  handler: (ctx, { roles }) => {
    ctx.auth.require();
    const cleaned = roles.map((r) => ({
      role: r.role,
      ...(r.endpointId !== undefined ? { endpointId: r.endpointId } : {}),
      model: r.model.trim(),
      reasoning: r.reasoning,
    }));
    const existing = ctx.db.query("orgSettings").first();
    if (existing) {
      ctx.db.patch(existing._id, { modelRoles: cleaned, updatedAt: ctx.now });
      return existing._id;
    }
    return ctx.db.insert("orgSettings", { modelRoles: cleaned, updatedAt: ctx.now });
  },
});

/**
 * Fetches available model IDs from an endpoint's `/models` API using its Worker secret reference (never exposing
 * credentials to the browser). Returns `{ models, source: "remote" | "fallback", error? }`.
 */
export const listModels = action({
  shard: { org: fromAuth("org") },
  args: { endpointId: v.id("llmEndpoints") },
  handler: async (ctx, { endpointId }) => {
    await ctx.auth.require();
    const doc = await ctx.runQuery(internal.endpoints.getInternal, { endpointId });
    if (!doc) throw new EmberError("NotFound", "LLM endpoint not found");

    const apiKey =
      doc.secretRef === ""
        ? undefined
        : typeof ctx.env[doc.secretRef] === "string" && (ctx.env[doc.secretRef] as string).trim() !== ""
          ? (ctx.env[doc.secretRef] as string).trim()
          : undefined;
    if (doc.secretRef !== "" && !apiKey) {
      return {
        models: [] as string[],
        source: "fallback" as const,
        error: `Worker secret ${maskSecretRef(doc.secretRef)} is not configured`,
      };
    }

    const url = `${doc.baseUrl.replace(/\/+$/, "")}/models`;
    const headers: Record<string, string> = { accept: "application/json" };
    if (apiKey) {
      if (doc.provider === "anthropic") {
        headers["x-api-key"] = apiKey;
        headers["anthropic-version"] = "2023-06-01";
      } else {
        headers.authorization = `Bearer ${apiKey}`;
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6_000);
    try {
      const res = await fetch(url, { method: "GET", headers, signal: controller.signal });
      if (!res.ok) {
        return {
          models: [] as string[],
          source: "fallback" as const,
          error: `Endpoint returned HTTP ${res.status} for /models`,
        };
      }
      const json: unknown = await res.json();
      const models = parseModelsPayload(json).filter((id) => doc.provider !== "routerplus" || id === ROUTERPLUS_MODEL);
      return { models, source: "remote" as const };
    } catch (error) {
      return {
        models: [] as string[],
        source: "fallback" as const,
        error: error instanceof Error && error.name === "AbortError" ? "Timed out listing models" : "Could not reach /models",
      };
    } finally {
      clearTimeout(timer);
    }
  },
});
