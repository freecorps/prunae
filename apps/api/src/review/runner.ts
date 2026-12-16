/**
 * Part runner and side-pass runners for the reviewing stage.
 *
 * A part costs at most two thinking calls, or one degraded call after them:
 *
 * ```text
 * Turn 1 (thinking, hedged): diff + Context Pack + lookup tools + submit_review
 *   ├─ submit_review parsed ............................................ done (one_turn)
 *   ├─ lookups requested → executeLookups (parallel, deterministic)
 *   │    └─ Turn 2 (thinking, hedged): Turn 1 + tool results, submit_review only
 *   │         ├─ parsed ................................................ done (two_turn)
 *   │         └─ timeout / error / unparseable → degraded (with lookup results)
 *   └─ timeout / error / empty / unparseable → degraded
 * degraded (reasoningMode "none", submit_review only), exactly once:
 *   ├─ parsed ........................................................ done (degraded)
 *   └─ fails ......................................................... part failed, its files unread
 * ```
 *
 * A failed turn is never re-run: the degraded call carries forward everything already gathered. The only repeat is a
 * provider *refusal* (`concurrency_limit`: nothing ran), retried after the provider's reset while the turn's own
 * deadline allows.
 */
import { isLlmError, redactSecrets } from "../llm/errors.ts";
import type { LlmRequest, LlmResult } from "../llm/client.ts";
import type { LlmMessage, LlmToolCall, LlmToolDefinition, ReasoningLevel, ReasoningMode } from "../llm/types.ts";
import type { BudgetTracker } from "./budget.ts";
import type { LookupEvidence, LookupResult, LookupRound } from "./lookups.ts";
import {
  DEGRADED_SYSTEM_PROMPT,
  PART_SYSTEM_PROMPT,
  SECURITY_PASS_PROMPT,
  SYSTEM_PASS_PROMPT,
  TURN_TWO_INSTRUCTION,
  buildDegradedUserMessage,
  buildPartUserMessage,
  buildSecurityPassUserMessage,
  buildSystemPassUserMessage,
  renderGatheredEvidence,
  type PartPromptInput,
} from "./prompts.ts";
import { LOOKUP_TOOLS, SUBMIT_REVIEW, SUBMIT_REVIEW_TOOL, extractSubmission, isLookupTool, type SubmissionResult } from "./tools.ts";
import type { DraftFinding, FindingSource, LlmCallTrace, PullRequestFacts, ReviewLlmStage } from "./types.ts";

export interface LlmCallMeta {
  label: string;
  stage: ReviewLlmStage;
}

/** Sends one completion. The pipeline wires it to `streamLlm` + the usage ledger; tests can stub it. */
export type CompleteFn = (request: LlmRequest, meta: LlmCallMeta) => Promise<LlmResult>;

export type LookupFn = (calls: readonly LlmToolCall[]) => Promise<LookupRound>;

export interface RunnerModels {
  /** Thinking model for turns 1/2 and side passes. */
  review: string;
  /** Model for the degraded non-thinking call (the mechanical model, or the review model). */
  degraded: string;
}

export const DEFAULT_TURN1_MAX_OUTPUT_TOKENS = 8_192;
export const DEFAULT_TURN2_MAX_OUTPUT_TOKENS = 12_288;
export const DEFAULT_DEGRADED_MAX_OUTPUT_TOKENS = 6_144;
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 25_000;

export interface RunnerDeps {
  complete: CompleteFn;
  budget: BudgetTracker;
  models: RunnerModels;
  /** Desired reasoning effort for review turns (`"none"` disables thinking). */
  reasoningEffort?: ReasoningLevel;
  maxOutputTokens?: number;
  /** Abort a stream that stops emitting SSE chunks for this long. Default 25 000 ms. */
  idleTimeoutMs?: number;
  /** Refusal retries per call (`concurrency_limit`). Default 2. */
  maxRefusalRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface PartRunDeps extends RunnerDeps {
  lookups: LookupFn;
}

export interface PartRunInput extends PartPromptInput {
  /** Paths a finding may anchor to (every reviewed file of the PR). */
  allowedPaths: ReadonlySet<string>;
}

export type PartPath = "reused" | "one_turn" | "two_turn" | "degraded" | "failed";

export interface PartOutcome {
  partIndex: number;
  status: "completed" | "degraded" | "failed";
  path: PartPath;
  hedged: boolean;
  degraded: boolean;
  /** Lookup tool calls executed (Turn 1 requests). */
  lookupCalls: number;
  findings: DraftFinding[];
  summary?: string;
  durationMs: number;
  /** Why the part degraded (or failed). */
  fallbackReason?: string;
  error?: string;
  warnings: string[];
  calls: LlmCallTrace[];
  lookups: LookupEvidence[];
}

export type SidePassKind = "system_pass" | "security_pass";

export interface SidePassOutcome {
  kind: SidePassKind;
  status: "completed" | "left_out";
  /** `stage_left_out` reason when not completed. */
  reason?: string;
  hedged: boolean;
  findings: DraftFinding[];
  summary?: string;
  durationMs: number;
  warnings: string[];
  calls: LlmCallTrace[];
}

// ---------------------------------------------------------------------------------------------------------------
// One call
// ---------------------------------------------------------------------------------------------------------------

interface CallSpec {
  label: string;
  stage: ReviewLlmStage;
  model: string;
  reasoningMode: ReasoningMode;
  reasoningEffort?: ReasoningLevel;
  maxOutputTokens?: number;
  messages: LlmMessage[];
  tools: readonly LlmToolDefinition[];
  toolChoice: LlmRequest["toolChoice"];
  deadlineMs: number;
  hedgeAfterMs?: number;
}

type CallResult = { ok: true; result: LlmResult; trace: LlmCallTrace } | { ok: false; category: string; error: string; trace: LlmCallTrace };

function errorInfo(error: unknown): { category: string; message: string; retryAfterMs?: number } {
  if (isLlmError(error)) {
    const out: { category: string; message: string; retryAfterMs?: number } = { category: error.category, message: redactSecrets(error.message) };
    if (error.retryAfterMs !== undefined) out.retryAfterMs = error.retryAfterMs;
    return out;
  }
  return { category: "transient", message: redactSecrets(error instanceof Error ? error.message : String(error)) };
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function call(deps: RunnerDeps, spec: CallSpec): Promise<CallResult> {
  const started = deps.budget.now();
  const deadlineAt = started + spec.deadlineMs;
  const sleep = deps.sleep ?? defaultSleep;
  const maxRefusals = deps.maxRefusalRetries ?? 2;
  const trace: LlmCallTrace = {
    label: spec.label,
    stage: spec.stage,
    model: spec.model,
    reasoningMode: spec.reasoningMode,
    toolNames: spec.tools.map((t) => t.name),
    deadlineMs: spec.deadlineMs,
    ok: false,
    hedged: false,
    attempts: 0,
    latencyMs: 0,
    messages: spec.messages,
  };
  if (spec.hedgeAfterMs !== undefined) trace.hedgeAfterMs = spec.hedgeAfterMs;

  for (let refusals = 0; ; refusals++) {
    const remaining = deadlineAt - deps.budget.now();
    const request: LlmRequest = {
      model: spec.model,
      messages: spec.messages,
      reasoningMode: spec.reasoningMode,
      tools: spec.tools,
      deadlineMs: Math.max(1, remaining),
      idleTimeoutMs: deps.idleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    };
    if (spec.reasoningEffort !== undefined) request.reasoningEffort = spec.reasoningEffort;
    if (spec.toolChoice !== undefined) request.toolChoice = spec.toolChoice;
    if (spec.hedgeAfterMs !== undefined && spec.hedgeAfterMs < remaining) request.hedgeAfterMs = spec.hedgeAfterMs;
    const outputCap = deps.maxOutputTokens ?? spec.maxOutputTokens;
    if (outputCap !== undefined) request.maxOutputTokens = outputCap;
    try {
      const result = await deps.complete(request, { label: spec.label, stage: spec.stage });
      trace.ok = true;
      trace.hedged = trace.hedged || result.hedged;
      trace.attempts += result.attempts;
      trace.latencyMs = deps.budget.now() - started;
      trace.finishReason = result.finishReason;
      trace.usage = result.usage;
      trace.toolCalls = result.toolCalls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments }));
      trace.text = result.text;
      if (result.reasoning) trace.reasoning = result.reasoning;
      return { ok: true, result, trace };
    } catch (error) {
      const info = errorInfo(error);
      trace.attempts += 1;
      trace.latencyMs = deps.budget.now() - started;
      const wait = info.retryAfterMs ?? 1_000;
      if (info.category === "concurrency_limit" && refusals < maxRefusals && deps.budget.now() + wait + 1_000 < deadlineAt) {
        await sleep(wait);
        continue;
      }
      trace.errorCategory = info.category;
      trace.error = info.message;
      return { ok: false, category: info.category, error: info.message, trace };
    }
  }
}

function assistantTurn(result: LlmResult, calls: readonly LlmToolCall[]): LlmMessage {
  const message: LlmMessage = { role: "assistant", content: result.text, toolCalls: calls };
  if (result.reasoning) message.reasoning = result.reasoning;
  if (result.reasoningSignature) message.reasoningSignature = result.reasoningSignature;
  return message;
}

// ---------------------------------------------------------------------------------------------------------------
// Part
// ---------------------------------------------------------------------------------------------------------------

/** Runs one review part to a final outcome. Never throws for model or lookup failures. */
export async function runReviewPart(input: PartRunInput, deps: PartRunDeps): Promise<PartOutcome> {
  const started = deps.budget.now();
  const calls: LlmCallTrace[] = [];
  const warnings: string[] = [];
  let lookupEvidence: LookupEvidence[] = [];
  let gathered: LookupResult[] = [];
  let lookupCalls = 0;
  const parseOptions = { source: "review_part" as FindingSource, partIndex: input.partIndex, allowedPaths: input.allowedPaths };

  const finish = (
    path: PartPath,
    submission: Extract<SubmissionResult, { ok: true }> | null,
    extra: { fallbackReason?: string; error?: string } = {},
  ): PartOutcome => {
    const outcome: PartOutcome = {
      partIndex: input.partIndex,
      status: path === "failed" ? "failed" : path === "degraded" ? "degraded" : "completed",
      path,
      hedged: calls.some((c) => c.hedged),
      degraded: path === "degraded" || (path === "failed" && calls.some((c) => c.stage === "review_part_degraded")),
      lookupCalls,
      findings: submission?.findings ?? [],
      durationMs: deps.budget.now() - started,
      warnings: [...warnings, ...(submission?.warnings ?? [])],
      calls,
      lookups: lookupEvidence,
    };
    if (submission?.summary !== undefined) outcome.summary = submission.summary;
    if (extra.fallbackReason !== undefined) outcome.fallbackReason = extra.fallbackReason;
    if (extra.error !== undefined) outcome.error = extra.error;
    return outcome;
  };

  const degrade = async (reason: string): Promise<PartOutcome> => {
    const deadlineMs = deps.budget.degradedCallMs();
    if (deadlineMs === null) {
      return finish("failed", null, { fallbackReason: reason, error: `${reason}; no time left for the degraded call` });
    }
    const outcome = await call(deps, {
      label: `part-${input.partIndex}/degraded`,
      stage: "review_part_degraded",
      model: deps.models.degraded,
      reasoningMode: "none",
      maxOutputTokens: DEFAULT_DEGRADED_MAX_OUTPUT_TOKENS,
      messages: [
        { role: "system", content: DEGRADED_SYSTEM_PROMPT },
        { role: "user", content: buildDegradedUserMessage(input, renderGatheredEvidence(gathered)) },
      ],
      tools: [SUBMIT_REVIEW_TOOL],
      toolChoice: { name: SUBMIT_REVIEW },
      deadlineMs,
    });
    calls.push(outcome.trace);
    if (!outcome.ok) {
      return finish("failed", null, { fallbackReason: reason, error: `${reason}; degraded call failed: ${outcome.category}: ${outcome.error}` });
    }
    const submission = extractSubmission(outcome.result, parseOptions);
    if (!submission || !submission.ok) {
      const why = submission ? submission.error : "no submit_review call";
      return finish("failed", null, { fallbackReason: reason, error: `${reason}; degraded call unparseable: ${why}` });
    }
    return finish("degraded", submission, { fallbackReason: reason });
  };

  // Turn 1 ------------------------------------------------------------------------------------------------------
  const turn1Ms = deps.budget.thinkingTurnMs();
  if (turn1Ms === null) return degrade("budget: no time for a thinking turn");

  const messages: LlmMessage[] = [
    { role: "system", content: PART_SYSTEM_PROMPT },
    { role: "user", content: buildPartUserMessage(input) },
  ];
  const reviewReasoningMode: ReasoningMode = deps.reasoningEffort === "none" ? "none" : "thinking";
  const turn1 = await call(deps, {
    label: `part-${input.partIndex}/turn1`,
    stage: "review_part",
    model: deps.models.review,
    reasoningMode: reviewReasoningMode,
    ...(deps.reasoningEffort !== undefined ? { reasoningEffort: deps.reasoningEffort } : {}),
    maxOutputTokens: DEFAULT_TURN1_MAX_OUTPUT_TOKENS,
    messages,
    tools: [...LOOKUP_TOOLS, SUBMIT_REVIEW_TOOL],
    toolChoice: "auto",
    deadlineMs: turn1Ms,
    hedgeAfterMs: deps.budget.plan.hedgeAfterMs,
  });
  calls.push(turn1.trace);
  if (!turn1.ok) return degrade(`turn1_${turn1.category}`);

  const submitted = extractSubmission(turn1.result, parseOptions);
  if (submitted?.ok) {
    if (turn1.result.toolCalls.some((c) => isLookupTool(c.name))) warnings.push("turn 1 submitted and requested lookups; lookups ignored");
    return finish("one_turn", submitted);
  }
  if (submitted && !submitted.ok) return degrade(`turn1_parse_error: ${submitted.error}`);

  const lookupRequests = turn1.result.toolCalls.filter((c) => c.name !== SUBMIT_REVIEW);
  if (lookupRequests.length === 0) return degrade("turn1_empty: no tool call");

  // Lookups ------------------------------------------------------------------------------------------------------
  lookupCalls = lookupRequests.length;
  const round = await deps.lookups(lookupRequests);
  lookupEvidence = round.results.map((r) => r.evidence);
  gathered = round.results;

  // Turn 2 ------------------------------------------------------------------------------------------------------
  const turn2Ms = deps.budget.thinkingTurnMs();
  if (turn2Ms === null) return degrade("budget: no time for turn 2");
  const turn2Messages: LlmMessage[] = [
    ...messages,
    assistantTurn(turn1.result, lookupRequests),
    ...round.results.map((r): LlmMessage => {
      const message: LlmMessage = { role: "tool", toolCallId: r.toolCallId, content: r.content };
      if (r.isError) message.isError = true;
      return message;
    }),
    { role: "user", content: TURN_TWO_INSTRUCTION },
  ];
  const turn2 = await call(deps, {
    label: `part-${input.partIndex}/turn2`,
    stage: "review_part",
    model: deps.models.review,
    reasoningMode: reviewReasoningMode,
    ...(deps.reasoningEffort !== undefined ? { reasoningEffort: deps.reasoningEffort } : {}),
    maxOutputTokens: DEFAULT_TURN2_MAX_OUTPUT_TOKENS,
    messages: turn2Messages,
    tools: [SUBMIT_REVIEW_TOOL],
    toolChoice: "auto",
    deadlineMs: turn2Ms,
    hedgeAfterMs: deps.budget.plan.hedgeAfterMs,
  });
  calls.push(turn2.trace);
  if (!turn2.ok) return degrade(`turn2_${turn2.category}`);
  const final = extractSubmission(turn2.result, parseOptions);
  if (!final) return degrade("turn2_empty: no submit_review call");
  if (!final.ok) return degrade(`turn2_parse_error: ${final.error}`);
  return finish("two_turn", final);
}

// ---------------------------------------------------------------------------------------------------------------
// Side passes
// ---------------------------------------------------------------------------------------------------------------

export interface SidePassInput {
  kind: SidePassKind;
  pr: PullRequestFacts;
  /** PR map (system pass) or security digest (security pass). */
  material: string;
  allowedPaths: ReadonlySet<string>;
}

/** One thinking call, `submit_review` only. Any failure leaves the stage out (non-fatal). */
export async function runSidePass(input: SidePassInput, deps: RunnerDeps): Promise<SidePassOutcome> {
  const started = deps.budget.now();
  const leftOut = (reason: string, calls: LlmCallTrace[] = [], hedged = false): SidePassOutcome => ({
    kind: input.kind,
    status: "left_out",
    reason,
    hedged,
    findings: [],
    durationMs: deps.budget.now() - started,
    warnings: [],
    calls,
  });
  const deadlineMs = deps.budget.sidePassMs();
  if (deadlineMs === null) return leftOut("budget: no time left before the parts deadline");

  const system = input.kind === "system_pass" ? SYSTEM_PASS_PROMPT : SECURITY_PASS_PROMPT;
  const user =
    input.kind === "system_pass"
      ? buildSystemPassUserMessage(input.pr, input.material)
      : buildSecurityPassUserMessage(input.pr, input.material);
  const outcome = await call(deps, {
    label: input.kind,
    stage: input.kind,
    model: deps.models.review,
    reasoningMode: deps.reasoningEffort === "none" ? "none" : "thinking",
    ...(deps.reasoningEffort !== undefined ? { reasoningEffort: deps.reasoningEffort } : {}),
    maxOutputTokens: DEFAULT_TURN1_MAX_OUTPUT_TOKENS,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    tools: [SUBMIT_REVIEW_TOOL],
    toolChoice: "auto",
    deadlineMs,
    hedgeAfterMs: deps.budget.plan.hedgeAfterMs,
  });
  if (!outcome.ok) return leftOut(`${outcome.category}: ${outcome.error}`, [outcome.trace], outcome.trace.hedged);
  const submission = extractSubmission(outcome.result, { source: input.kind, allowedPaths: input.allowedPaths });
  if (!submission) return leftOut("no submit_review call", [outcome.trace], outcome.trace.hedged);
  if (!submission.ok) return leftOut(`parse_error: ${submission.error}`, [outcome.trace], outcome.trace.hedged);
  const result: SidePassOutcome = {
    kind: input.kind,
    status: "completed",
    hedged: outcome.trace.hedged,
    findings: submission.findings,
    durationMs: deps.budget.now() - started,
    warnings: submission.warnings,
    calls: [outcome.trace],
  };
  if (submission.summary !== undefined) result.summary = submission.summary;
  return result;
}
