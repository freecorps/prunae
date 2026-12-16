/**
 * LLM endpoint configuration (`llmEndpoints`, per-org shard).
 *
 * - Provider presets fill in the base URL, and OpenDesign Cloud plans fill in the concurrency cap
 *   (Go=10, Plus=20, Pro=30, Max=50) unless an explicit `maxConcurrency` is given.
 * - `headroomSlots` are reserved for the chat lane (priority 10): review and background lanes never run on more than
 *   `maxConcurrency - headroomSlots` slots (see `ember/llm.ts`).
 * - `secretRef` names a Worker env secret (e.g. `OPENDESIGN_API_KEY`). It is never a raw key, never names a Prunae /
 *   Ember / GitHub internal secret, and is never returned by public queries: they expose a masked hint only.
 */
import { EmberError, v } from "@freecorps/ember-server";
import type { Doc, Id } from "./_generated/dataModel";
import { fromAuth, internalQuery, mutation, query, type MutationCtx } from "./_generated/server";
import { getPreset, planConcurrency, resolveBaseUrl, type ProviderId } from "../src/llm/presets.ts";
import { isLlmError } from "../src/llm/errors.ts";

export const vProvider = v.union(
  v.literal("opendesign"),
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
export function laneCapacity(endpoint: Pick<Doc<"llmEndpoints">, "maxConcurrency" | "headroomSlots">) {
  const max = Math.max(1, Math.min(MAX_CONCURRENCY_LIMIT, Math.floor(endpoint.maxConcurrency)));
  const headroom = Math.max(0, Math.min(max - 1, Math.floor(endpoint.headroomSlots)));
  return { chat: max, review: max - headroom, background: max - headroom };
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
  if (!(id in plans)) invalid(`Unknown ${provider} plan "${planId}" (expected one of: ${Object.keys(plans).join(", ")})`);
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

export const create = mutation({
  shard: { org: fromAuth("org") },
  args: {
    name: v.string(),
    provider: vProvider,
    secretRef: v.string(),
    baseUrl: v.optional(v.string()),
    planId: v.optional(v.string()),
    planStartedAt: v.optional(v.number()),
    maxConcurrency: v.optional(v.number()),
    headroomSlots: v.optional(v.number()),
    costScale: v.optional(v.number()),
    enabled: v.optional(v.boolean()),
  },
  handler: (ctx, args) => {
    ctx.auth.require();
    const name = checkName(ctx, args.name);
    assertSecretRef(args.secretRef);
    const planId = normalizePlan(args.provider, args.planId);
    const maxConcurrency = checkConcurrency(
      args.maxConcurrency ??
        planConcurrency({ provider: args.provider, ...(planId !== undefined ? { plan: planId } : {}) }) ??
        DEFAULT_MAX_CONCURRENCY,
    );
    const headroomSlots = checkHeadroom(args.headroomSlots ?? defaultHeadroomSlots(maxConcurrency), maxConcurrency);
    return ctx.db.insert("llmEndpoints", {
      name,
      provider: args.provider,
      baseUrl: normalizeBaseUrl(args.provider, args.baseUrl),
      secretRef: args.secretRef,
      ...(planId !== undefined ? { planId } : {}),
      ...(args.planStartedAt !== undefined ? { planStartedAt: args.planStartedAt } : {}),
      maxConcurrency,
      headroomSlots,
      costScale: checkCostScale(args.costScale ?? 1),
      enabled: args.enabled ?? true,
      updatedAt: ctx.now,
    });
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
  },
  handler: (ctx, args) => {
    ctx.auth.require();
    const doc = ctx.db.get(args.endpointId);
    if (!doc) throw new EmberError("NotFound", "LLM endpoint not found");

    const provider = args.provider ?? doc.provider;
    const providerChanged = provider !== doc.provider;
    if (args.secretRef !== undefined) assertSecretRef(args.secretRef);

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
    const planStartedAt =
      args.planStartedAt === null ? undefined : (args.planStartedAt ?? doc.planStartedAt);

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
      costScale: args.costScale !== undefined ? checkCostScale(args.costScale) : doc.costScale,
      ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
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
    ctx.db.delete(endpointId);
    return { removed: true, unlinkedRepositories };
  },
});
