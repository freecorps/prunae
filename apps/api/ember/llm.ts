/**
 * LLM concurrency governor: every outbound LLM call runs as an action item of `components.llmPool`
 * (`@freecorps/ember-workpool`), in priority lanes.
 *
 * | Lane         | Priority | Stages                                             | Slots                          |
 * |--------------|----------|----------------------------------------------------|--------------------------------|
 * | `chat`       | 10       | `chat`, `thread_reply`                             | up to `maxConcurrency`         |
 * | `review`     | 5        | `review_part`, `system_pass`, `critique`, …        | `maxConcurrency - headroomSlots` |
 * | `background` | 1        | `walkthrough`, `indexing`, `backtest`, …           | `maxConcurrency - headroomSlots` |
 *
 * Each active endpoint contributes its own review slots and chat headroom to the shared pool.
 * Transport leases enforce the actual endpoint limits even when calls fail over or hedge.
 *
 * Refusals: a `concurrency_limit` `LlmError` (HTTP 429, OpenDesign `400 tier_limit_exceeded`, in-stream rate-limit
 * errors) ends the attempt *successfully* with `{ kind: "requeued" }`, which frees the slot at once, and schedules a
 * fresh enqueue after the provider's `retryAfterMs` (or a jittered exponential backoff). It is never counted as a
 * failure. Timeouts and transient errors are requeued the same way with a smaller budget; everything else (auth,
 * bad request, parse errors) fails the item without a retry.
 */
import { createFunctionHandle, EmberError, v, type FunctionHandle, type FunctionReference, type Infer } from "@freecorps/ember-server";
import { vOnCompleteArgs, Workpool, type OnCompleteArgs, type OnCompleteRef, type WorkResult } from "@freecorps/ember-workpool";
import { estimateUsage, type ModelPricing } from "@freecorps/prunae-core";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { components, fromAuth, internalAction, internalMutation, query, type ActionCtx, type MutationCtx } from "./_generated/server";
import { laneCapacity, maskSecretRef, MAX_CONCURRENCY_LIMIT } from "./endpoints";
import { streamLlm, type LlmClientOptions, type LlmResult, type LlmRequest } from "../src/llm/client.ts";
import { isLlmError, LlmError, type LlmErrorCategory } from "../src/llm/errors.ts";
import { endpointForAttempt, exhaustedUntil } from "../src/llm/failover.ts";
import { REFERENCE_PRICING, creditMultiplier, endpointModel, modelPricing, type LlmEndpointConfig } from "../src/llm/presets.ts";
import { SlotLine } from "../src/llm/slotLine.ts";
import type { LlmFinishReason, LlmToolCall, ReasoningLevel, TokenUsage } from "../src/llm/types.ts";
import { getReviewRuntime } from "../src/review/runtime.ts";

// ---------------------------------------------------------------------------------------------------------------
// Lanes
// ---------------------------------------------------------------------------------------------------------------

export const LLM_PRIORITY = { CHAT: 10, REVIEW: 5, BACKGROUND: 1 } as const;

export type LlmLane = "chat" | "review" | "background";

export const LANE_PRIORITY: Readonly<Record<LlmLane, number>> = {
  chat: LLM_PRIORITY.CHAT,
  review: LLM_PRIORITY.REVIEW,
  background: LLM_PRIORITY.BACKGROUND,
};

/** Default lane of each pipeline stage; unknown stages run in the background lane. */
export const STAGE_LANE: Readonly<Record<string, LlmLane>> = {
  chat: "chat",
  thread_reply: "chat",
  review_part: "review",
  system_pass: "review",
  critique: "review",
  local_review: "review",
  walkthrough: "background",
  file_summary: "background",
  indexing: "background",
  rule_extraction: "background",
  classification: "background",
  backtest: "background",
};

export function laneForStage(stage: string): LlmLane {
  return STAGE_LANE[stage] ?? "background";
}

export const vLane = v.union(v.literal("chat"), v.literal("review"), v.literal("background"));

// ---------------------------------------------------------------------------------------------------------------
// Pool cap (the headroom governor)
// ---------------------------------------------------------------------------------------------------------------

export interface LaneCaps {
  /** `maxConcurrency`: total slots, the chat lane's ceiling. */
  max: number;
  /** `maxConcurrency - headroomSlots`: the review/background ceiling, and the cap with no chat in flight. */
  base: number;
}

export function laneCaps(endpoint: Pick<Doc<"llmEndpoints">, "maxConcurrency" | "headroomSlots" | "pressure">, now?: number): LaneCaps {
  const lanes = laneCapacity(endpoint, now);
  return { max: lanes.chat, base: lanes.review };
}

/** Coalesce simultaneous refusals. Slow hedged streams are a weaker signal and only count under load. */
export const reportPressure = internalMutation({
  args: { endpointId: v.id("llmEndpoints"), slow: v.boolean() },
  handler: (ctx, { endpointId, slow }) => {
    const endpoint = ctx.db.get(endpointId);
    if (!endpoint || (endpoint.pressure && ctx.now - endpoint.pressure.at < 10_000)) return null;
    const stats = llmPool.stats(ctx);
    const { base } = laneCaps(endpoint, ctx.now);
    if (slow && (stats.running < 2 || (stats.pending === 0 && stats.running < base))) return null;
    const slots = Math.max(1, slow ? base - 1 : Math.floor(base * 0.75));
    if (slots === base && !endpoint.pressure) return null;
    ctx.db.patch(endpointId, { pressure: { slots, at: ctx.now } });
    const demand = ctx.db.query("llmPoolDemand").collect();
    if (demand.length) setPoolCap(ctx, stats.maxParallelism, demandCap(ctx, demand));
    return null;
  },
});

const INACTIVE_ENDPOINT = "Inactive LLM endpoint";

/** A pool item can run multiple model calls. Admit each transport on the actual endpoint's shard. */
export const acquireLease = internalMutation({
  args: { endpointId: v.id("llmEndpoints"), chat: v.boolean(), ttl: v.number(), reviewId: v.optional(v.id("reviews")), localReviewId: v.optional(v.id("localReviews")) },
  handler: (ctx, { endpointId, chat, ttl, reviewId, localReviewId }): Id<"llmLeases"> | "canceled" | null => {
    // Canceling a review's workflow does not stop a stage that is already running: refuse its next call here.
    if (reviewId && ctx.db.get(reviewId)?.status === "canceled") return "canceled";
    if (localReviewId && ctx.db.get(localReviewId)?.status !== "running") return "canceled";
    const endpoint = ctx.db.get(endpointId);
    if (!endpoint?.enabled) throw new EmberError("ValidationError", INACTIVE_ENDPOINT);
    const caps = laneCaps(endpoint, ctx.now);
    let total = 0;
    let low = 0;
    for (const lease of ctx.db.query("llmLeases").withIndex("by_endpoint", q => q.eq("endpointId", endpointId)).collect()) {
      if (lease.expiresAt <= ctx.now) ctx.db.delete(lease._id);
      else {
        total++;
        if (!lease.chat) low++;
      }
    }
    if (total >= caps.max || (!chat && low >= caps.base)) return null;
    return ctx.db.insert("llmLeases", { endpointId, chat, expiresAt: ctx.now + ttl });
  },
});

export const releaseLease = internalMutation({
  args: { id: v.id("llmLeases") },
  handler: (ctx, { id }) => {
    if (ctx.db.get(id)) ctx.db.delete(id);
    return null;
  },
});

function admissionEndpoint(ctx: MutationCtx, endpoint: Doc<"llmEndpoints">, tried?: Id<"llmEndpoints">[]) {
  if (!endpoint.fallbackEndpointId && !tried?.length) return endpoint;
  const admitted = endpointForAttempt(endpoint, ctx.db.query("llmEndpoints").collect(), ctx.now, tried);
  if (!admitted) throw new Error("[quota_exhausted] No untried LLM endpoint available");
  return admitted;
}

const slotLine = new SlotLine();
/** The head of the line asks the shard again after 25 ms, then twice as long each time, up to this. */
const MAX_ASK_MS = 1_000;
/** How long asking for a slot may keep failing (a shard restarting in a deploy) before the call fails with it. */
const ASK_FAULT_MS = 60_000;

export async function governedStream(
  ctx: ActionCtx, endpointId: Id<"llmEndpoints">, options: LlmClientOptions, request: LlmRequest, chat = false, reviewId?: Id<"reviews">,
  localReviewId?: Id<"localReviews">,
): Promise<LlmResult> {
  const queuedAt = Date.now();
  const runMs = request.deadlineMs ?? 600_000;
  // `admissionMs` gives the wait for a slot its own time: a busy endpoint then delays a call instead of failing it.
  const until = queuedAt + Math.max(runMs, request.admissionMs ?? 0);
  const acquire = () => ctx.runMutation(internal.llm.acquireLease, {
    endpointId, chat, ttl: Math.max(1, Math.min(runMs, until - Date.now())) + 5_000, ...(reviewId ? { reviewId } : {}),
    ...(localReviewId ? { localReviewId } : {}),
  });
  const leases: Id<"llmLeases">[] = [];
  let admittedAt: number | undefined;
  let hedge: Promise<boolean> | undefined;
  const tryHedge = () => hedge = acquire().then(id => {
    if (!id || id === "canceled") return false;
    leases.push(id);
    return true;
  }).catch(() => false);
  const line = `${endpointId}:${chat}`;
  let faultSince: number | undefined;
  /** One question to the shard: whether this call has its slot now. */
  const ask = async (): Promise<boolean> => {
    let id: Awaited<ReturnType<typeof acquire>>;
    try {
      id = await acquire();
    } catch (error) {
      faultSince ??= Date.now();
      if (String(error).includes(INACTIVE_ENDPOINT) || Date.now() - faultSince >= ASK_FAULT_MS) throw error;
      return false;
    }
    faultSince = undefined;
    if (id === "canceled") throw new LlmError("bad_request", "Review canceled", { code: "review_canceled" });
    if (id) leases.push(id);
    return id !== null;
  };
  const checkWait = (): number => {
    if (request.signal?.aborted) throw request.signal.reason;
    const left = until - Date.now();
    if (left <= 0) throw new LlmError("timeout", "Endpoint capacity wait exceeded the call deadline");
    return left;
  };
  /** Asks at once when nobody waits; otherwise takes a place in the isolate's line, whose head asks for a slot. */
  const waitForSlot = async (): Promise<void> => {
    checkWait();
    if (!slotLine.busy(line, Date.now()) && await ask()) return;
    const ticket = slotLine.join(line, Date.now());
    try {
      let backoff = 25;
      let askAt = Date.now();
      let freed = slotLine.freed(line);
      for (;;) {
        const left = checkWait();
        const now = Date.now();
        const place = slotLine.place(ticket, now);
        if (place === 0 && (now >= askAt || slotLine.freed(line) !== freed)) {
          freed = slotLine.freed(line);
          if (await ask()) return;
          askAt = Date.now() + (faultSince === undefined ? backoff : MAX_ASK_MS);
          backoff = Math.min(backoff * 2, MAX_ASK_MS);
        }
        const sleepMs = place === 0 ? Math.min(SlotLine.tickMs(0), Math.max(1, askAt - Date.now())) : SlotLine.tickMs(place);
        await new Promise(resolve => setTimeout(resolve, Math.min(left, sleepMs)));
      }
    } finally {
      slotLine.leave(ticket);
    }
  };
  const report = (slow: boolean) => ctx.runMutation(internal.llm.reportPressure, { endpointId, slow }).catch(() => null);
  try {
    await waitForSlot();
    admittedAt = Date.now();
    const queuedMs = admittedAt - queuedAt;
    const deadlineMs = Math.min(runMs, until - Date.now());
    if (deadlineMs <= 0) throw new LlmError("timeout", "No time left after endpoint admission");
    const result: LlmResult = { ...await streamLlm({ ...options, tryHedge }, { ...request, deadlineMs }), queuedMs };
    if (result.hedged && result.firstEventMs >= 15_000) await report(true);
    return result;
  } catch (error) {
    if (isLlmError(error)) {
      error.queuedMs = (admittedAt ?? Date.now()) - queuedAt;
      if (error.category === "concurrency_limit") await report(false);
    }
    throw error;
  } finally {
    if (hedge) await hedge;
    await Promise.all(leases.map(id => ctx.runMutation(internal.llm.releaseLease, { id }).catch(() => null)));
    if (leases.length) slotLine.free(line);
  }
}

/** Update demand atomically with enqueue/settlement. Only active endpoints have rows. */
function updatePoolDemand(ctx: MutationCtx, endpointId: Id<"llmEndpoints">, lane: LlmLane, delta: 1 | -1): number {
  const rows = ctx.db.query("llmPoolDemand").collect();
  const row = rows.find(item => item.endpointId === endpointId);
  const low = Math.max(0, (row?.low ?? 0) + (lane === "chat" ? 0 : delta));
  const chat = Math.max(0, (row?.chat ?? 0) + (lane === "chat" ? delta : 0));
  if (low + chat === 0) {
    if (row) ctx.db.delete(row._id);
  } else if (row) ctx.db.patch(row._id, { low, chat });
  else ctx.db.insert("llmPoolDemand", { endpointId, low, chat });

  const active: Pick<Doc<"llmPoolDemand">, "endpointId" | "low" | "chat">[] = rows.filter(item => item.endpointId !== endpointId);
  if (low + chat > 0) active.push({ endpointId, low, chat });
  if (active.length) return demandCap(ctx, active);
  const endpoint = ctx.db.get(endpointId);
  return endpoint ? laneCaps(endpoint, ctx.now).base : 1;
}

function demandCap(ctx: MutationCtx, active: Pick<Doc<"llmPoolDemand">, "endpointId" | "low" | "chat">[]): number {
  let total = 0;
  for (const item of active) {
    const endpoint = ctx.db.get(item.endpointId);
    if (!endpoint) continue;
    const { base, max } = laneCaps(endpoint, ctx.now);
    // With multiple endpoints, unused review slots could let another endpoint overfill the pool.
    const low = active.length === 1 ? base : Math.min(item.low, base);
    total += Math.min(max, low + item.chat);
  }
  return Math.max(1, Math.min(MAX_CONCURRENCY_LIMIT, total));
}

/** The pool without settings: reads, cancels, and enqueues that must not change the cap. */
const llmPool = new Workpool(components.llmPool);

function poolWithCap(maxParallelism: number): Workpool {
  return new Workpool(components.llmPool, { maxParallelism });
}

function setPoolCap(ctx: MutationCtx, current: number, next: number): void {
  if (next !== current) ctx.runMutation(components.llmPool.lib.enqueue, { items: [], maxParallelism: next });
}

// ---------------------------------------------------------------------------------------------------------------
// Requests and outcomes
// ---------------------------------------------------------------------------------------------------------------

const vReasoningLevel = v.union(
  v.literal("none"),
  v.literal("minimal"),
  v.literal("low"),
  v.literal("medium"),
  v.literal("high"),
  v.literal("xhigh"),
  v.literal("max"),
);

const vToolCall = v.object({ id: v.string(), name: v.string(), arguments: v.string() });

const vMessage = v.union(
  v.object({ role: v.literal("system"), content: v.string() }),
  v.object({ role: v.literal("user"), content: v.string() }),
  v.object({
    role: v.literal("assistant"),
    content: v.string(),
    toolCalls: v.optional(v.array(vToolCall)),
    reasoning: v.optional(v.string()),
    reasoningSignature: v.optional(v.string()),
  }),
  v.object({ role: v.literal("tool"), toolCallId: v.string(), content: v.string(), isError: v.optional(v.boolean()) }),
);

export const vCompletionRequest = v.object({
  model: v.string(),
  messages: v.array(vMessage),
  reasoningMode: v.union(v.literal("none"), v.literal("thinking")),
  reasoningEffort: v.optional(vReasoningLevel),
  tools: v.optional(
    v.array(v.object({ name: v.string(), description: v.optional(v.string()), parameters: v.record(v.any()) })),
  ),
  toolChoice: v.optional(
    v.union(v.literal("auto"), v.literal("none"), v.literal("required"), v.object({ name: v.string() })),
  ),
  parallelToolCalls: v.optional(v.boolean()),
  maxOutputTokens: v.optional(v.number()),
  temperature: v.optional(v.number()),
  hedgeAfterMs: v.optional(v.number()),
  deadlineMs: v.optional(v.number()),
  extraBody: v.optional(v.record(v.any())),
});

export type CompletionRequest = Infer<typeof vCompletionRequest>;

export const vPricing = v.object({
  inputUsdPerMillion: v.number(),
  cachedInputUsdPerMillion: v.number(),
  outputUsdPerMillion: v.number(),
  planMultiplier: v.optional(v.number()),
});

/** Everything one attempt needs; a requeue carries it forward with the counters bumped. */
export const vExecuteArgs = {
  requestId: v.string(),
  endpointId: v.id("llmEndpoints"),
  stage: v.string(),
  lane: vLane,
  reviewId: v.optional(v.id("reviews")),
  request: vCompletionRequest,
  pricing: v.optional(vPricing),
  /** 1-based attempt number across requeues. */
  attempt: v.number(),
  /** Endpoints that already returned a quota error for this request. */
  tried: v.optional(v.array(v.id("llmEndpoints"))),
  /** Concurrency refusals so far (never counted as failures). */
  refusals: v.number(),
  /** Timeout / transient failures so far. */
  failures: v.number(),
  /** Function handle of the caller's `onComplete`, forwarded the final result. */
  notify: v.optional(v.string()),
  notifyContext: v.optional(v.any()),
};

const vExecuteArgsObject = v.object(vExecuteArgs);
type ExecuteArgs = Infer<typeof vExecuteArgsObject>;

export interface CompletedOutcome {
  kind: "completed";
  requestId: string;
  attempt: number;
  model: string;
  text: string;
  reasoning: string;
  reasoningSignature?: string;
  toolCalls: LlmToolCall[];
  finishReason: LlmFinishReason;
  usage: TokenUsage;
  estimatedUsd: number;
  estimatedPlanCredits: number;
  latencyMs: number;
  hedged: boolean;
  reasoningEffort?: ReasoningLevel;
}

export interface RequeuedOutcome {
  kind: "requeued";
  requestId: string;
  attempt: number;
  reason: LlmErrorCategory;
  retryAfterMs: number;
}

export type CompletionOutcome = CompletedOutcome | RequeuedOutcome;

function isRequeued(value: unknown): value is RequeuedOutcome {
  return typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "requeued";
}

// ---------------------------------------------------------------------------------------------------------------
// Retry policy
// ---------------------------------------------------------------------------------------------------------------

export const REFUSAL_POLICY = { maxRefusals: 12, initialBackoffMs: 1_000, maxBackoffMs: 60_000 } as const;
export const TRANSIENT_POLICY = { maxFailures: 3, initialBackoffMs: 2_000, maxBackoffMs: 30_000 } as const;

export type RetryDecision =
  | { retry: true; delayMs: number; refusals: number; failures: number }
  | { retry: false };

/**
 * What to do after a failed attempt. A `concurrency_limit` refusal waits for the provider's reported reset
 * (`retryAfterMs`, plus up to 10% jitter so a burst does not return in lockstep), else a jittered exponential backoff.
 */
export function retryDecision(
  error: LlmError,
  counters: { refusals: number; failures: number },
  random: () => number = Math.random,
): RetryDecision {
  const backoff = (n: number, policy: { initialBackoffMs: number; maxBackoffMs: number }) => {
    const raw = Math.min(policy.maxBackoffMs, policy.initialBackoffMs * 2 ** Math.max(0, n - 1));
    return Math.round(raw * (0.5 + 0.5 * random()));
  };
  if (error.category === "concurrency_limit") {
    const refusals = counters.refusals + 1;
    if (refusals > REFUSAL_POLICY.maxRefusals) return { retry: false };
    const delayMs =
      error.retryAfterMs !== undefined
        ? Math.min(REFUSAL_POLICY.maxBackoffMs, Math.round(error.retryAfterMs * (1 + 0.1 * random())))
        : backoff(refusals, REFUSAL_POLICY);
    return { retry: true, delayMs, refusals, failures: counters.failures };
  }
  if (error.category === "timeout" || error.category === "transient") {
    const failures = counters.failures + 1;
    if (failures >= TRANSIENT_POLICY.maxFailures) return { retry: false };
    const delayMs =
      error.retryAfterMs !== undefined
        ? Math.min(TRANSIENT_POLICY.maxBackoffMs, error.retryAfterMs)
        : backoff(failures, TRANSIENT_POLICY);
    return { retry: true, delayMs, refusals: counters.refusals, failures };
  }
  return { retry: false };
}

// ---------------------------------------------------------------------------------------------------------------
// Secrets and cost
// ---------------------------------------------------------------------------------------------------------------

/**
 * Resolves an endpoint's API key from the Worker env by its `secretRef`. Returns `undefined` for keyless endpoints
 * (`secretRef: ""`). The error never contains the key, and names the reference only in masked form.
 */
export function resolveApiKey(env: Readonly<Record<string, unknown>>, secretRef: string): string | undefined {
  if (secretRef === "") return undefined;
  let value: unknown;
  try {
    value = env[secretRef];
  } catch {
    value = undefined;
  }
  if (typeof value !== "string" || value.trim() === "") {
    throw new LlmError("auth_error", `LLM secret ${maskSecretRef(secretRef)} is not configured`, { code: "missing_secret" });
  }
  return value.trim();
}

export { REFERENCE_PRICING };

/** USD and plan-credit estimate of one call: `estimateUsage` with the model's credit multiplier, times `costScale`. */
export function estimateCallCost(
  endpoint: Pick<Doc<"llmEndpoints">, "provider" | "costScale">,
  model: string,
  usage: TokenUsage,
  pricing?: ModelPricing,
): { estimatedUsd: number; estimatedPlanCredits: number } {
  const base = pricing ?? modelPricing(endpoint.provider, model, usage.inputTokens) ?? REFERENCE_PRICING;
  const estimate = estimateUsage(usage, {
    ...base,
    planMultiplier: base.planMultiplier ?? creditMultiplier(endpoint.provider, model),
  });
  const scale = Number.isFinite(endpoint.costScale) && endpoint.costScale > 0 ? endpoint.costScale : 1;
  return { estimatedUsd: estimate.usd * scale, estimatedPlanCredits: estimate.planCredits * scale };
}

/**
 * Records a call that failed after its stream had started: the provider bills it although its usage report never came
 * (`LlmError.usage` is an estimate). Every caller of `governedStream` that keeps its own ledger rows calls this once per
 * failed attempt, before it retries or gives up. A ledger failure never replaces the call's own error.
 */
export async function recordCutCall(
  ctx: Pick<ActionCtx, "runMutation">,
  endpoint: Doc<"llmEndpoints">,
  error: unknown,
  call: { stage: string; model: string; startedAt: number; reviewId?: Id<"reviews">; rollupReview?: boolean },
  pricing?: ModelPricing,
): Promise<{ estimatedUsd: number; estimatedPlanCredits: number } | null> {
  if (!isLlmError(error) || !error.usage) return null;
  const { startedAt, ...row } = call;
  const { inputTokens, cachedInputTokens, outputTokens, reasoningTokens } = error.usage;
  const model = endpointModel(endpoint.provider, call.model);
  const cost = estimateCallCost(endpoint, model, error.usage, pricing);
  try {
    await ctx.runMutation(internal.usage.record, {
      ...row, model, endpointId: endpoint._id, inputTokens, cachedInputTokens, outputTokens, reasoningTokens, ...cost,
      durationMs: Date.now() - startedAt - (error.queuedMs ?? 0),
    });
  } catch (failure) {
    console.error(`prunae: usage record of a cut ${call.stage} call failed: ${failure instanceof Error ? failure.message : String(failure)}`);
  }
  return cost;
}

// ---------------------------------------------------------------------------------------------------------------
// Scheduling
// ---------------------------------------------------------------------------------------------------------------

interface SettleContext {
  requestId: string;
  endpointId: Id<"llmEndpoints">;
  lane: LlmLane;
  stage: string;
  notify?: string;
  notifyContext?: unknown;
}

export interface ScheduledCompletion {
  workId: string;
  requestId: string;
  lane: LlmLane;
  priority: number;
  /** The pool's `maxParallelism` after this enqueue. */
  poolCap: number;
}

function enqueueCompletion(ctx: MutationCtx, args: ExecuteArgs): ScheduledCompletion {
  const endpoint = ctx.db.get(args.endpointId);
  if (!endpoint) throw new EmberError("NotFound", "LLM endpoint not found");
  if (!endpoint.enabled) throw new EmberError("ValidationError", `LLM endpoint "${endpoint.name}" is disabled`);

  const admitted = admissionEndpoint(ctx, endpoint, args.tried);
  const poolCap = updatePoolDemand(ctx, admitted._id, args.lane, 1);
  const priority = LANE_PRIORITY[args.lane];
  const context: SettleContext = {
    requestId: args.requestId,
    endpointId: admitted._id,
    lane: args.lane,
    stage: args.stage,
    ...(args.notify !== undefined ? { notify: args.notify } : {}),
    ...(args.notifyContext !== undefined ? { notifyContext: args.notifyContext } : {}),
  };
  const workId = poolWithCap(poolCap).enqueueAction(ctx, internal.llm.executeCompletion, args, {
    priority,
    onComplete: internal.llm.completionSettled,
    context,
    // Retries are requeues (they free the slot); the pool itself never retries an LLM call.
    retry: false,
  });
  return { workId, requestId: args.requestId, lane: args.lane, priority, poolCap };
}

/** An internal action enqueued on `llmPool` as one lane item (it makes its own LLM calls). */
type LaneActionRef = FunctionReference<"action", "internal">;

export interface LaneActionInput<F extends LaneActionRef> {
  endpointId: Id<"llmEndpoints">;
  /** Usage-ledger stage of the calls the action makes (`chat`, `thread_reply`, …). */
  stage: string;
  /** Defaults to the stage's lane (`STAGE_LANE`). */
  lane?: LlmLane;
  fn: F;
  args: F["_args"];
  requestId?: string;
  /** Receives the action's final result (success or failure) once. */
  onComplete?: OnCompleteRef;
  context?: unknown;
}

/**
 * Enqueues an action that runs several LLM calls (a chat answer, a thread verification) as **one** item of a lane:
 * same priority, same headroom governor and settle bookkeeping as `scheduleCompletion`, so a chat agent holds exactly
 * one chat slot for its whole run. The action records its own usage rows.
 */
export function enqueueLaneAction<F extends LaneActionRef>(ctx: MutationCtx, input: LaneActionInput<F>): ScheduledCompletion {
  const endpoint = ctx.db.get(input.endpointId);
  if (!endpoint) throw new EmberError("NotFound", "LLM endpoint not found");
  if (!endpoint.enabled) throw new EmberError("ValidationError", `LLM endpoint "${endpoint.name}" is disabled`);
  const lane = input.lane ?? laneForStage(input.stage);
  const requestId =
    input.requestId ?? `lane_${ctx.now.toString(36)}_${Math.floor(ctx.random() * 2 ** 48).toString(36)}`;
  const admitted = admissionEndpoint(ctx, endpoint);
  const poolCap = updatePoolDemand(ctx, admitted._id, lane, 1);
  const priority = LANE_PRIORITY[lane];
  const context: SettleContext = {
    requestId,
    endpointId: admitted._id,
    lane,
    stage: input.stage,
    ...(input.onComplete !== undefined ? { notify: createFunctionHandle(input.onComplete) } : {}),
    ...(input.context !== undefined ? { notifyContext: input.context } : {}),
  };
  const workId = poolWithCap(poolCap).enqueueAction(ctx, input.fn, input.args, {
    priority,
    onComplete: internal.llm.completionSettled,
    context,
    retry: false,
  });
  return { workId, requestId, lane, priority, poolCap };
}

/** Cancels a lane item (`enqueueLaneAction().workId`); its `onComplete` gets `{ kind: "canceled" }`. False if finished. */
export function cancelLaneItem(ctx: MutationCtx, workId: string): boolean {
  return llmPool.cancel(ctx, workId);
}

/** Whether a lane item still waits for its slot, runs, or is over (finished or unknown). */
export function laneItemState(ctx: MutationCtx, workId: string): "pending" | "running" | "over" {
  const state = llmPool.status(ctx, workId)?.state;
  return state === "pending" || state === "running" ? state : "over";
}

export interface ScheduleCompletionInput {
  endpointId: Id<"llmEndpoints">;
  stage: string;
  /** Defaults to the stage's lane (`STAGE_LANE`). */
  lane?: LlmLane;
  reviewId?: Id<"reviews">;
  request: CompletionRequest;
  /** Real model prices; `REFERENCE_PRICING` otherwise. */
  pricing?: ModelPricing;
  /** Stable id across requeues (generated when omitted). */
  requestId?: string;
  /** Receives the final result once (never the intermediate `requeued` attempts). */
  onComplete?: OnCompleteRef;
  /** Passed back to `onComplete` as `context`. */
  context?: unknown;
}

/** Enqueues one LLM call on `llmPool`, in the caller's mutation (atomic with it). */
export function scheduleCompletion(ctx: MutationCtx, input: ScheduleCompletionInput): ScheduledCompletion {
  const requestId =
    input.requestId ?? `llm_${ctx.now.toString(36)}_${Math.floor(ctx.random() * 2 ** 48).toString(36)}`;
  return enqueueCompletion(ctx, {
    requestId,
    endpointId: input.endpointId,
    stage: input.stage,
    lane: input.lane ?? laneForStage(input.stage),
    ...(input.reviewId !== undefined ? { reviewId: input.reviewId } : {}),
    request: input.request,
    ...(input.pricing !== undefined ? { pricing: input.pricing } : {}),
    attempt: 1,
    refusals: 0,
    failures: 0,
    ...(input.onComplete !== undefined ? { notify: createFunctionHandle(input.onComplete) } : {}),
    ...(input.context !== undefined ? { notifyContext: input.context } : {}),
  });
}

/** `llm:schedule`: `scheduleCompletion` for workflow steps and other server code. */
export const schedule = internalMutation({
  args: {
    endpointId: v.id("llmEndpoints"),
    stage: v.string(),
    lane: v.optional(vLane),
    reviewId: v.optional(v.id("reviews")),
    request: vCompletionRequest,
    pricing: v.optional(vPricing),
    requestId: v.optional(v.string()),
  },
  handler: (ctx, args) => scheduleCompletion(ctx, args),
});

function forward(ctx: MutationCtx, context: SettleContext, workId: string, result: WorkResult): void {
  if (context.notify === undefined) return;
  const handle = context.notify as FunctionHandle<"mutation", OnCompleteArgs>;
  try {
    ctx.runMutation(handle, { workId, context: context.notifyContext ?? null, result });
  } catch (error) {
    // The caller's callback is undone on its own; the lane bookkeeping above it must stand.
    console.error(`llm: onComplete of ${context.requestId} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** A requeued attempt: enqueue it again, or report the failure if its endpoint is gone. */
export const requeue = internalMutation({
  args: vExecuteArgs,
  handler: (ctx, args) => {
    try {
      return enqueueCompletion(ctx, args);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const context: SettleContext = {
        requestId: args.requestId,
        endpointId: args.endpointId,
        lane: args.lane,
        stage: args.stage,
        ...(args.notify !== undefined ? { notify: args.notify } : {}),
        ...(args.notifyContext !== undefined ? { notifyContext: args.notifyContext } : {}),
      };
      forward(ctx, context, "", { kind: "failed", error: `[requeue] ${message}` });
      return null;
    }
  },
});

/** `onComplete` of every LLM item: gives back a chat slot's headroom, then forwards final results. */
export const completionSettled = internalMutation({
  args: vOnCompleteArgs,
  handler: (ctx, { workId, context: raw, result }) => {
    const context = raw as SettleContext;
    const stats = llmPool.stats(ctx);
    const cap = updatePoolDemand(ctx, context.endpointId, context.lane, -1);
    setPoolCap(ctx, stats.maxParallelism, cap);
    if (result.kind === "success" && isRequeued(result.returnValue)) return null;
    forward(ctx, context, workId, result);
    return null;
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------------------------------------------

function endpointConfig(endpoint: Doc<"llmEndpoints">, apiKey: string | undefined): LlmEndpointConfig {
  return {
    provider: endpoint.provider,
    baseUrl: endpoint.baseUrl,
    concurrency: endpoint.maxConcurrency,
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(endpoint.planId !== undefined ? { plan: endpoint.planId } : {}),
  };
}

function toLlmRequest(request: CompletionRequest): LlmRequest {
  return request;
}

/**
 * One attempt of one LLM call (run by `llmPool`). Records usage for every completed call, and
 * for every attempt cut off mid-stream.
 *
 * Failover: the attempt runs on the endpoint's first usable fallback while its plan quota is spent. A
 * `quota_exhausted` answer marks the endpoint used and, when its chain still has a usable endpoint, requeues the call
 * at once so the next attempt lands there; otherwise it fails like any other non-retryable error.
 */
export const executeCompletion = internalAction({
  args: vExecuteArgs,
  handler: async (ctx, args): Promise<CompletionOutcome> => {
    const configured = await ctx.runQuery(internal.endpoints.getInternal, { endpointId: args.endpointId });
    if (!configured) throw new Error("[bad_request] LLM endpoint not found");
    if (!configured.enabled) throw new Error(`[bad_request] LLM endpoint "${configured.name}" is disabled`);
    const clock = getReviewRuntime().now ?? Date.now;
    const endpoint = await ctx.runQuery(internal.endpoints.activeFor, {
      endpointId: configured._id, now: clock(), ...(args.tried ? { tried: args.tried } : {}),
    });
    if (!endpoint) throw new Error("[quota_exhausted] No untried LLM endpoint available");

    let completed;
    const started = Date.now();
    try {
      const apiKey = resolveApiKey(ctx.env, endpoint.secretRef);
      // Tests (and future service-binding transports) inject the transport through the review runtime.
      const transport = getReviewRuntime().llmFetch;
      completed = await governedStream(ctx, endpoint._id,
        { endpoint: endpointConfig(endpoint, apiKey), ...(transport ? { fetch: transport } : {}) },
        toLlmRequest(args.request),
        args.lane === "chat",
      );
    } catch (error) {
      if (!isLlmError(error)) throw error;
      await recordCutCall(ctx, endpoint, error, {
        stage: args.stage, model: args.request.model, startedAt: started,
        ...(args.reviewId !== undefined ? { reviewId: args.reviewId } : {}),
      }, args.pricing);
      if (error.category === "quota_exhausted") {
        await ctx.runMutation(internal.endpoints.markExhausted, { endpointId: endpoint._id, until: exhaustedUntil(clock(), error.retryAfterMs) });
        const tried = [...(args.tried ?? []), endpoint._id];
        const next = await ctx.runQuery(internal.endpoints.activeFor, { endpointId: configured._id, now: clock(), tried });
        if (!next) throw new Error(`[${error.category}] ${error.message}`);
        console.warn(`prunae: endpoint ${endpoint.name} quota spent; ${args.stage} call moves to ${next.name}`);
        await ctx.scheduler.runAfter(0, internal.llm.requeue, { ...args, tried, attempt: args.attempt + 1 });
        return { kind: "requeued", requestId: args.requestId, attempt: args.attempt, reason: error.category, retryAfterMs: 0 };
      }
      const decision = retryDecision(error, args);
      if (!decision.retry) throw new Error(`[${error.category}] ${error.message}`);
      await ctx.scheduler.runAfter(decision.delayMs, internal.llm.requeue, {
        ...args,
        attempt: args.attempt + 1,
        refusals: decision.refusals,
        failures: decision.failures,
      });
      return {
        kind: "requeued",
        requestId: args.requestId,
        attempt: args.attempt,
        reason: error.category,
        retryAfterMs: decision.delayMs,
      };
    }

    const model = completed.model ?? args.request.model;
    const cost = estimateCallCost(endpoint, model, completed.usage, args.pricing);
    await ctx.runMutation(internal.usage.record, {
      endpointId: endpoint._id,
      ...(args.reviewId !== undefined ? { reviewId: args.reviewId } : {}),
      stage: args.stage,
      model,
      inputTokens: completed.usage.inputTokens,
      cachedInputTokens: completed.usage.cachedInputTokens,
      outputTokens: completed.usage.outputTokens,
      reasoningTokens: completed.usage.reasoningTokens,
      estimatedUsd: cost.estimatedUsd,
      estimatedPlanCredits: cost.estimatedPlanCredits,
      durationMs: completed.latencyMs,
    });

    return {
      kind: "completed",
      requestId: args.requestId,
      attempt: args.attempt,
      model,
      text: completed.text,
      reasoning: completed.reasoning,
      ...(completed.reasoningSignature !== undefined ? { reasoningSignature: completed.reasoningSignature } : {}),
      toolCalls: completed.toolCalls,
      finishReason: completed.finishReason,
      usage: completed.usage,
      ...cost,
      latencyMs: completed.latencyMs,
      hedged: completed.hedged,
      ...(completed.reasoningEffort !== undefined ? { reasoningEffort: completed.reasoningEffort } : {}),
    };
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Observability
// ---------------------------------------------------------------------------------------------------------------

/** Pool counters, plus the lane ceilings of one endpoint when given. */
export const poolStatus = query({
  shard: { org: fromAuth("org") },
  args: { endpointId: v.optional(v.id("llmEndpoints")) },
  handler: (ctx, { endpointId }) => {
    const stats = llmPool.stats(ctx);
    const endpoint = endpointId !== undefined ? ctx.db.get(endpointId) : null;
    return {
      stats,
      priorities: LLM_PRIORITY,
      ...(endpoint ? { lanes: laneCapacity(endpoint, ctx.now) } : {}),
    };
  },
});

/** Reactive status of one attempt (`scheduleCompletion().workId`). */
export const workStatus = query({
  shard: { org: fromAuth("org") },
  args: { workId: v.string() },
  handler: (ctx, { workId }) => llmPool.status(ctx, workId),
});
