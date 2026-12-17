/**
 * Part runner and side-pass runners for the reviewing stage.
 *
 * A part costs at most two thinking calls, one repair call and one degraded call:
 *
 * ```text
 * Turn 1 (thinking, hedged): diff + Context Pack + lookup tools + submit_review
 *   ├─ submit_review read (tool call, DSML/native markup, JSON in the text) .... done (one_turn)
 *   ├─ lookups requested → executeLookups (parallel, deterministic)
 *   │    └─ Turn 2 (thinking, hedged): Turn 1 + tool results, submit_review only
 *   │         ├─ read ................................................... done (two_turn)
 *   │         └─ timeout / error / length / unreadable → degraded (with lookup results)
 *   ├─ answer present but not a readable call → ONE repair call (non-thinking, converts the answer)
 *   └─ timeout / error / length (output cap) / nothing usable → degraded
 * degraded (reasoningMode "none", submit_review only), exactly once:
 *   ├─ read ........................................................... done (degraded)
 *   └─ fails ........................................................... part failed, its files unread
 * ```
 *
 * A failed turn is never re-run: the degraded call carries forward everything already gathered. `length` (the model
 * spent its output cap, usually on reasoning) is never read as "nothing to report": the degraded call is the
 * non-thinking retry. The only repeat is a provider *refusal* (`concurrency_limit`: nothing ran), retried after the
 * provider's reset while the turn's own deadline allows.
 *
 * Side passes follow the same contract: one thinking call (plus a repair), then one fast non-thinking pass, and only
 * if that fails too is the stage left out.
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
import { REPAIR_MAX_OUTPUT_TOKENS, runStructured, type AttemptResult, type RecoverySource, type StructuredOutcome } from "../llm/structured.ts";
import { LOOKUP_TOOLS, SUBMIT_REVIEW, SUBMIT_REVIEW_TOOL, isLookupTool, parseSubmissionPayloads, type ParsedSubmission } from "./tools.ts";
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
/**
 * Idle limit for thinking calls. Some gateways forward no reasoning deltas, so a model thinking for a minute looks
 * like a stalled stream; the call's deadline and hedging still bound it.
 */
export const DEFAULT_THINKING_IDLE_TIMEOUT_MS = 90_000;

export interface RunnerDeps {
  complete: CompleteFn;
  budget: BudgetTracker;
  models: RunnerModels;
  /** Desired reasoning effort for review turns (`"none"` disables thinking). */
  reasoningEffort?: ReasoningLevel;
  maxOutputTokens?: number;
  /** Abort a stream that stops emitting SSE chunks for this long. Default 25 000 ms (90 000 ms for thinking calls). */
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
  /** Short reason code of the first fallback (`length`, `no_tool_call`, `parse_error`, `timeout`, …) for diagnostics. */
  fallbackCode?: string;
  /** Short reason code of the final failure (`failed` parts only). */
  failureCode?: string;
  /** How the final submission was read when it was not a proper tool call (`markup`, `text_json`, `repair`, …). */
  recoveredBy?: RecoverySource;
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
  /** The thinking pass failed and the fast non-thinking pass produced the result. */
  degraded?: boolean;
  /** Why the thinking pass failed (set when `degraded` or left out). */
  fallbackReason?: string;
  /** Short reason code of that failure (`length`, `no_tool_call`, `timeout`, …). */
  fallbackCode?: string;
  /** How the submission was read when it was not a proper tool call. */
  recoveredBy?: RecoverySource;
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
      idleTimeoutMs:
        deps.idleTimeoutMs ?? (spec.reasoningMode === "thinking" ? DEFAULT_THINKING_IDLE_TIMEOUT_MS : DEFAULT_STREAM_IDLE_TIMEOUT_MS),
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

function attempt(outcome: CallResult): AttemptResult {
  return outcome.ok ? { ok: true, result: outcome.result } : { ok: false, category: outcome.category, error: outcome.error };
}

/** Short reason code for diagnostics: a structured miss or an error category. */
function codeOf(outcome: Extract<StructuredOutcome<unknown>, { ok: false }>): string {
  return outcome.code;
}

interface SubmitContext {
  deps: RunnerDeps;
  calls: LlmCallTrace[];
  parse: (payloads: Parameters<typeof parseSubmissionPayloads>[0]) => ReturnType<typeof parseSubmissionPayloads>;
  /** One repair call per part or pass. */
  repairUsed: boolean;
}

/** Sends one `submit_review` call through the structured-output reader, with at most one repair call. */
async function submitCall(ctx: SubmitContext, spec: CallSpec, keepReserve: boolean): Promise<StructuredOutcome<ParsedSubmission>> {
  return runStructured<ParsedSubmission>({
    tool: SUBMIT_REVIEW_TOOL,
    key: "findings",
    parse: ctx.parse,
    primary: async () => {
      const outcome = await call(ctx.deps, spec);
      ctx.calls.push(outcome.trace);
      return attempt(outcome);
    },
    repair: (messages, tool) => repairCall(ctx, spec, keepReserve, messages, tool),
  });
}

async function repairCall(
  ctx: SubmitContext,
  spec: Pick<CallSpec, "label" | "stage">,
  keepReserve: boolean,
  messages: LlmMessage[],
  tool: LlmToolDefinition,
): Promise<AttemptResult | null> {
  if (ctx.repairUsed) return null;
  const deadlineMs = ctx.deps.budget.repairCallMs(keepReserve);
  if (deadlineMs === null) return null;
  ctx.repairUsed = true;
  const outcome = await call(ctx.deps, {
    label: `${spec.label}/repair`,
    stage: spec.stage,
    model: ctx.deps.models.degraded,
    reasoningMode: "none",
    maxOutputTokens: REPAIR_MAX_OUTPUT_TOKENS,
    messages,
    tools: [tool],
    toolChoice: { name: tool.name },
    deadlineMs,
  });
  ctx.calls.push(outcome.trace);
  return attempt(outcome);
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
  const ctx: SubmitContext = { deps, calls, parse: (payloads) => parseSubmissionPayloads(payloads, parseOptions), repairUsed: false };

  const finish = (
    path: PartPath,
    submission: ParsedSubmission | null,
    extra: {
      fallbackReason?: string;
      fallbackCode?: string;
      failureCode?: string;
      error?: string;
      recoveredBy?: RecoverySource;
      /** The submission was cut off by the output cap and lost its last finding: the part counts as degraded. */
      truncated?: boolean;
    } = {},
  ): PartOutcome => {
    if (extra.truncated && path !== "degraded" && path !== "failed") {
      extra.fallbackReason ??= "submission cut off by the output cap; its incomplete last finding was dropped";
      extra.fallbackCode ??= "length";
    }
    const outcome: PartOutcome = {
      partIndex: input.partIndex,
      status: path === "failed" ? "failed" : path === "degraded" || extra.truncated ? "degraded" : "completed",
      path,
      hedged: calls.some((c) => c.hedged),
      degraded: path === "degraded" || extra.truncated === true || (path === "failed" && calls.some((c) => c.stage === "review_part_degraded")),
      lookupCalls,
      findings: submission?.findings ?? [],
      durationMs: deps.budget.now() - started,
      warnings: [...warnings, ...(submission?.warnings ?? [])],
      calls,
      lookups: lookupEvidence,
    };
    if (submission?.summary !== undefined) outcome.summary = submission.summary;
    if (extra.fallbackReason !== undefined) outcome.fallbackReason = extra.fallbackReason;
    if (extra.fallbackCode !== undefined) outcome.fallbackCode = extra.fallbackCode;
    if (extra.failureCode !== undefined) outcome.failureCode = extra.failureCode;
    if (extra.recoveredBy !== undefined && extra.recoveredBy !== "tool_call") outcome.recoveredBy = extra.recoveredBy;
    if (extra.error !== undefined) outcome.error = extra.error;
    return outcome;
  };

  const degrade = async (code: string, reason: string): Promise<PartOutcome> => {
    const deadlineMs = deps.budget.degradedCallMs();
    if (deadlineMs === null) {
      return finish("failed", null, {
        fallbackReason: reason,
        fallbackCode: code,
        failureCode: "budget",
        error: `${reason}; no time left for the degraded call`,
      });
    }
    const outcome = await submitCall(
      ctx,
      {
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
      },
      false,
    );
    if (!outcome.ok) {
      const failed = calls.at(-1)?.ok === false && calls.at(-1)?.label.endsWith("/degraded");
      const error = failed
        ? `${reason}; degraded call failed: ${outcome.error}`
        : `${reason}; degraded call unparseable: ${outcome.error}`;
      return finish("failed", null, { fallbackReason: reason, fallbackCode: code, failureCode: codeOf(outcome), error });
    }
    return finish("degraded", outcome.value, { fallbackReason: reason, fallbackCode: code, recoveredBy: outcome.source, truncated: outcome.truncated ?? false });
  };

  // Turn 1 ------------------------------------------------------------------------------------------------------
  const turn1Ms = deps.budget.thinkingTurnMs();
  if (turn1Ms === null) return degrade("budget", "budget: no time for a thinking turn");

  const messages: LlmMessage[] = [
    { role: "system", content: PART_SYSTEM_PROMPT },
    { role: "user", content: buildPartUserMessage(input) },
  ];
  const reviewReasoningMode: ReasoningMode = deps.reasoningEffort === "none" ? "none" : "thinking";
  const turn1Spec: CallSpec = {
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
  };
  const turn1Holder: { result?: LlmResult } = {};
  const first = await runStructured<ParsedSubmission>({
    tool: SUBMIT_REVIEW_TOOL,
    key: "findings",
    parse: ctx.parse,
    primary: async () => {
      const outcome = await call(deps, turn1Spec);
      calls.push(outcome.trace);
      if (outcome.ok) turn1Holder.result = outcome.result;
      return attempt(outcome);
    },
    // A turn that asked for lookups is not a failed submission: only repair an answer with no tool call at all.
    repair: (repairMessages, tool) =>
      turn1Holder.result?.toolCalls.some((c) => c.name !== SUBMIT_REVIEW)
        ? Promise.resolve(null)
        : repairCall(ctx, turn1Spec, true, repairMessages, tool),
  });
  if (first.ok) {
    const lookupsAsked = turn1Holder.result?.toolCalls.some((c) => isLookupTool(c.name)) ?? false;
    if (lookupsAsked && first.source !== "repair") warnings.push("turn 1 submitted and requested lookups; lookups ignored");
    return finish("one_turn", first.value, { recoveredBy: first.source, truncated: first.truncated ?? false });
  }
  const turn1 = turn1Holder.result;
  if (turn1 === undefined) return degrade(first.code, `turn1_${first.code}`);
  const submittedBadly = turn1.toolCalls.some((c) => c.name === SUBMIT_REVIEW);
  const lookupRequests = turn1.toolCalls.filter((c) => c.name !== SUBMIT_REVIEW);
  if (lookupRequests.length === 0 || submittedBadly) {
    if (first.code === "length") return degrade("length", "turn1_length: the output cap was reached before a tool call");
    if (first.code === "no_tool_call") return degrade("no_tool_call", `turn1_empty: no tool call (${first.error})`);
    return degrade(first.code, `turn1_${first.code}: ${first.error}`);
  }

  // Lookups ------------------------------------------------------------------------------------------------------
  lookupCalls = lookupRequests.length;
  const round = await deps.lookups(lookupRequests);
  lookupEvidence = round.results.map((r) => r.evidence);
  gathered = round.results;

  // Turn 2 ------------------------------------------------------------------------------------------------------
  const turn2Ms = deps.budget.thinkingTurnMs();
  if (turn2Ms === null) return degrade("budget", "budget: no time for turn 2");
  const turn2Messages: LlmMessage[] = [
    ...messages,
    assistantTurn(turn1, lookupRequests),
    ...round.results.map((r): LlmMessage => {
      const message: LlmMessage = { role: "tool", toolCallId: r.toolCallId, content: r.content };
      if (r.isError) message.isError = true;
      return message;
    }),
    { role: "user", content: TURN_TWO_INSTRUCTION },
  ];
  const final = await submitCall(
    ctx,
    {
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
    },
    true,
  );
  if (final.ok) return finish("two_turn", final.value, { recoveredBy: final.source, truncated: final.truncated ?? false });
  if (final.code === "no_tool_call") return degrade("no_tool_call", `turn2_empty: no submit_review call (${final.error})`);
  return degrade(final.code, final.code === "length" ? `turn2_length: ${final.error}` : `turn2_${final.code}: ${final.error}`);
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

/**
 * One thinking call, `submit_review` only (plus at most one repair call). When it fails — timeout, error, output cap,
 * no usable call — one fast non-thinking pass over the same material runs instead. Only when that fails too is the
 * stage left out (non-fatal).
 */
export async function runSidePass(input: SidePassInput, deps: RunnerDeps): Promise<SidePassOutcome> {
  const started = deps.budget.now();
  const calls: LlmCallTrace[] = [];
  const ctx: SubmitContext = {
    deps,
    calls,
    parse: (payloads) => parseSubmissionPayloads(payloads, { source: input.kind, allowedPaths: input.allowedPaths }),
    repairUsed: false,
  };
  const hedged = () => calls.some((c) => c.hedged);
  const leftOut = (reason: string, fallback?: { reason: string; code: string }): SidePassOutcome => ({
    kind: input.kind,
    status: "left_out",
    reason,
    hedged: hedged(),
    findings: [],
    durationMs: deps.budget.now() - started,
    warnings: [],
    calls,
    ...(fallback ? { fallbackReason: fallback.reason, fallbackCode: fallback.code } : {}),
  });
  const completed = (
    submission: ParsedSubmission,
    source: RecoverySource,
    fallback?: { reason: string; code: string },
  ): SidePassOutcome => {
    const result: SidePassOutcome = {
      kind: input.kind,
      status: "completed",
      hedged: hedged(),
      findings: submission.findings,
      durationMs: deps.budget.now() - started,
      warnings: submission.warnings,
      calls,
    };
    if (fallback) {
      result.degraded = true;
      result.fallbackReason = fallback.reason;
      result.fallbackCode = fallback.code;
    }
    if (source !== "tool_call") result.recoveredBy = source;
    if (submission.summary !== undefined) result.summary = submission.summary;
    return result;
  };

  const system = input.kind === "system_pass" ? SYSTEM_PASS_PROMPT : SECURITY_PASS_PROMPT;
  const user =
    input.kind === "system_pass"
      ? buildSystemPassUserMessage(input.pr, input.material)
      : buildSecurityPassUserMessage(input.pr, input.material);
  const messages: LlmMessage[] = [
    { role: "system", content: system },
    { role: "user", content: user },
  ];

  let fallback: { reason: string; code: string };
  const deadlineMs = deps.budget.sidePassMs();
  if (deadlineMs === null) {
    fallback = { reason: "budget: no time left for a thinking pass before the parts deadline", code: "budget" };
  } else {
    const outcome = await submitCall(
      ctx,
      {
        label: input.kind,
        stage: input.kind,
        model: deps.models.review,
        reasoningMode: deps.reasoningEffort === "none" ? "none" : "thinking",
        ...(deps.reasoningEffort !== undefined ? { reasoningEffort: deps.reasoningEffort } : {}),
        maxOutputTokens: DEFAULT_TURN1_MAX_OUTPUT_TOKENS,
        messages,
        tools: [SUBMIT_REVIEW_TOOL],
        toolChoice: "auto",
        deadlineMs,
        hedgeAfterMs: deps.budget.plan.hedgeAfterMs,
      },
      true,
    );
    if (outcome.ok) {
      return completed(
        outcome.value,
        outcome.source,
        outcome.truncated ? { reason: "submission cut off by the output cap; its incomplete last finding was dropped", code: "length" } : undefined,
      );
    }
    fallback = { reason: outcome.error, code: codeOf(outcome) };
  }

  // Fast pass: the same material without thinking, submit_review forced.
  const fastMs = deps.budget.degradedCallMs();
  if (fastMs === null) return leftOut(`${fallback.reason}; no time left for a fast pass`, fallback);
  const fast = await submitCall(
    ctx,
    {
      label: `${input.kind}/fast`,
      stage: input.kind,
      model: deps.models.degraded,
      reasoningMode: "none",
      maxOutputTokens: DEFAULT_DEGRADED_MAX_OUTPUT_TOKENS,
      messages,
      tools: [SUBMIT_REVIEW_TOOL],
      toolChoice: { name: SUBMIT_REVIEW },
      deadlineMs: fastMs,
    },
    false,
  );
  if (fast.ok) {
    const cut = fast.truncated ? "; the fast pass was cut off by the output cap and its incomplete last finding was dropped" : "";
    return completed(fast.value, fast.source, { reason: `${fallback.reason}${cut}`, code: fallback.code });
  }
  return leftOut(`${fallback.reason}; fast pass failed: ${fast.error}`, fallback);
}
