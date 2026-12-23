/**
 * Part runner and side-pass runners for the reviewing stage.
 *
 * A part runs several narrow generation passes in parallel (docs/ARCHITECTURE.md, "Generation passes"):
 *
 * ```text
 * planPartPasses: concern passes (logic, state, contracts, edges, ui, claims; auto-picked per part) × samples
 *                 + intent pass (PR description present) + fix-regression pass (incremental round, earlier findings)
 * each pass (non-thinking by default, hedged):
 *   turn k: diff + Context Pack + checklist + lookup tools + submit_review     (k ≤ lookup rounds)
 *     ├─ submit_review read (tool call, DSML/native markup, JSON in the text) ......... pass done
 *     ├─ lookups requested → executeLookups (parallel, deterministic) → turn k+1
 *     │    (the last turn offers submit_review only)
 *     ├─ answer present but not a readable call → ONE repair call (non-thinking, converts the answer)
 *     └─ timeout / error / length / nothing usable → pass failed (the part is then `degraded`)
 * drafts of all passes merged (one defect at one place kept once)
 * every pass failed → degraded (reasoningMode "none", submit_review only), exactly once:
 *   ├─ read ........................................................... done (degraded)
 *   └─ fails ........................................................... part failed, its files unread
 * ```
 *
 * A failed turn is never re-run. `length` (the model spent its output cap) is never read as "nothing to report".
 * The only repeat is a provider *refusal* (`concurrency_limit`: nothing ran), retried after the provider's reset
 * while the turn's own deadline allows.
 *
 * Side passes: one call (plus a repair), then one fast non-thinking pass, and only if that fails too is the stage
 * left out.
 */
import { IN_CALL_REFUSAL_RETRIES, isLlmError, redactSecrets, refusalBackoffMs } from "../llm/errors.ts";
import type { LlmRequest, LlmResult } from "../llm/client.ts";
import type { LlmMessage, LlmToolCall, LlmToolDefinition, ReasoningLevel, ReasoningMode } from "../llm/types.ts";
import type { BudgetTracker } from "./budget.ts";
import type { LookupEvidence, LookupResult, LookupRound } from "./lookups.ts";
import { isDuplicateFinding, severityRank } from "@freecorps/prunae-core";
import { DEFAULT_GENERATION_SETTINGS, planPartPasses, reorderDiff, type GenerationPassKind, type GenerationSettings, type PartPassPlan } from "./focus.ts";
import {
  DEGRADED_SYSTEM_PROMPT,
  PART_SYSTEM_PROMPT,
  SECURITY_PASS_PROMPT,
  SYSTEM_PASS_PROMPT,
  buildDegradedUserMessage,
  passMessage,
  buildSecurityPassUserMessage,
  buildSystemPassUserMessage,
  LOOKUP_REFUSED,
  SUBMIT_NOW_INSTRUCTION,
  lookupFollowUp,
  renderGatheredEvidence,
  type PartPromptInput,
} from "./prompts.ts";
import { REPAIR_MAX_OUTPUT_TOKENS, runStructured, type AttemptResult, type RecoverySource, type StructuredOutcome } from "../llm/structured.ts";
import { LOOKUP_TOOLS, SUBMIT_REVIEW, SUBMIT_REVIEW_TOOL, parseSubmissionPayloads, type ParsedSubmission } from "./tools.ts";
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
  /** Refusal retries per call (`concurrency_limit`). Default `IN_CALL_REFUSAL_RETRIES`. */
  maxRefusalRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface PartRunDeps extends RunnerDeps {
  lookups: LookupFn;
  /** Generation passes, lookup rounds and samples (default: the balanced profile). */
  generation?: GenerationSettings;
}

export interface PartRunInput extends PartPromptInput {
  /** Paths a finding may anchor to (every reviewed file of the PR). */
  allowedPaths: ReadonlySet<string>;
  /** Earlier rounds' findings and their replies, rendered (incremental rounds): enables the fix-regression pass. */
  priorFindings?: string;
}

/** One generation pass of a part, as the trace records it. */
export interface PartPassSummary {
  pass: GenerationPassKind;
  sample: number;
  ok: boolean;
  /** Lookup rounds used. */
  rounds: number;
  drafts: number;
  /** Why the pass failed (`length`, `no_tool_call`, `timeout`, `budget`, …). */
  code?: string;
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
  /** Each generation pass the part ran (absent for reused and failed-before-start parts). */
  passes?: PartPassSummary[];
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
  const maxRefusals = deps.maxRefusalRetries ?? IN_CALL_REFUSAL_RETRIES;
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
      const wait = refusalBackoffMs(refusals + 1, info.retryAfterMs);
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

/** What one generation pass of a part produced. */
interface PassResult {
  plan: PartPassPlan;
  ok: boolean;
  submission?: ParsedSubmission;
  /** Lookup rounds the pass used. */
  rounds: number;
  lookupCalls: number;
  recoveredBy?: RecoverySource;
  truncated?: boolean;
  /** Short reason code when the pass failed. */
  code?: string;
  reason?: string;
}

/** `submit_review` as the part passes see it: the same schema, described for hypotheses rather than proof. */
export const SUBMIT_HYPOTHESES_TOOL: LlmToolDefinition = {
  ...SUBMIT_REVIEW_TOOL,
  description:
    "Report the defect hypotheses of this pass. Call it exactly once. Use an empty `findings` array only when nothing on your checklist applies to this code.",
};

function passLabel(partIndex: number, plan: PartPassPlan): string {
  return `part-${partIndex}/${plan.kind}${plan.sample > 0 ? `#${plan.sample}` : ""}`;
}

/** Drafts of several passes, strongest first, with repeats of one defect at one place folded together. */
export function mergePassDrafts(findings: readonly DraftFinding[]): DraftFinding[] {
  const kept: DraftFinding[] = [];
  const ranked = findings
    .map((f, i) => ({ f, i }))
    .sort((a, b) => severityRank(b.f.severity) - severityRank(a.f.severity) || b.f.confidence - a.f.confidence || a.i - b.i);
  for (const { f } of ranked) {
    const asGroupable = (d: DraftFinding) => ({ ...d, id: "" });
    if (!kept.some((k) => isDuplicateFinding(asGroupable(k), asGroupable(f)))) kept.push(f);
  }
  return kept;
}

/**
 * One generation pass: up to `lookupRounds` rounds of lookups, then `submit_review`. Every call runs on the part's
 * clock (the parts deadline minus the degraded reserve). Never throws; a failed pass reports why.
 */
async function runPass(
  input: PartRunInput,
  deps: PartRunDeps,
  plan: PartPassPlan,
  settings: GenerationSettings,
  shared: { calls: LlmCallTrace[]; evidence: LookupEvidence[]; gathered: LookupResult[] },
): Promise<PassResult> {
  const label = passLabel(input.partIndex, plan);
  const parseOptions = { source: "review_part" as FindingSource, partIndex: input.partIndex, allowedPaths: input.allowedPaths };
  const ctx: SubmitContext = { deps, calls: shared.calls, parse: (payloads) => parseSubmissionPayloads(payloads, parseOptions), repairUsed: false };
  const reasoningMode: ReasoningMode = deps.reasoningEffort === "none" ? "none" : "thinking";
  const messages: LlmMessage[] = [
    { role: "system", content: PART_SYSTEM_PROMPT },
    passMessage(input, plan.kind, { diff: reorderDiff(input.diff, plan.sample), lookupRounds: settings.lookupRounds }),
  ];
  let lookupCalls = 0;
  const failed = (round: number, code: string, reason: string): PassResult => ({ plan, ok: false, rounds: round, lookupCalls, code, reason });

  // The last turn keeps the lookup tools and asks for `tool_choice: "required"`: tools sit at the head of the prompt,
  // and both a narrower list and a named tool_choice rewrite that head, which misses the provider's prefix cache for
  // the whole conversation. A model that still asks for a lookup there (two passes in three did, on production reviews)
  // is told in the same conversation that it was refused, which keeps the cache; only if it asks once more is the
  // last turn sent again with submit_review alone.
  let submitOnly = settings.lookupRounds === 0;
  let refused: LlmMessage[] | undefined;
  for (let round = 0; ; round++) {
    const canLookup = round < settings.lookupRounds;
    const deadlineMs = deps.budget.thinkingTurnMs();
    if (deadlineMs === null) return failed(round, "budget", `budget: no time for ${round === 0 ? "the pass" : `lookup round ${round + 1}`}`);
    // The last turn may only report; without thinking it is forced to, which DeepSeek-style models need.
    const spec: CallSpec = {
      label: `${label}/turn${round + 1}${settings.lookupRounds === 0 ? "" : submitOnly ? "/submit-only" : refused ? "/submit" : ""}`,
      stage: "review_part",
      model: deps.models.review,
      reasoningMode,
      ...(deps.reasoningEffort !== undefined ? { reasoningEffort: deps.reasoningEffort } : {}),
      maxOutputTokens: round === 0 ? DEFAULT_TURN1_MAX_OUTPUT_TOKENS : DEFAULT_TURN2_MAX_OUTPUT_TOKENS,
      messages: [...messages, ...(submitOnly ? [] : (refused ?? []))],
      tools: submitOnly ? [SUBMIT_HYPOTHESES_TOOL] : [...LOOKUP_TOOLS, SUBMIT_HYPOTHESES_TOOL],
      toolChoice: canLookup ? "auto" : !submitOnly ? "required" : reasoningMode === "none" ? { name: SUBMIT_REVIEW } : "auto",
      deadlineMs,
      hedgeAfterMs: deps.budget.plan.hedgeAfterMs,
    };
    const holder: { result?: LlmResult } = {};
    const outcome = await runStructured<ParsedSubmission>({
      tool: SUBMIT_HYPOTHESES_TOOL,
      key: "findings",
      parse: ctx.parse,
      primary: async () => {
        const result = await call(deps, spec);
        shared.calls.push(result.trace);
        if (result.ok) holder.result = result.result;
        return attempt(result);
      },
      // A turn that asked for lookups is not a failed submission: only repair an answer with no tool call at all.
      repair: (repairMessages, tool) =>
        holder.result?.toolCalls.some((c) => c.name !== SUBMIT_REVIEW) ? Promise.resolve(null) : repairCall(ctx, spec, true, repairMessages, tool),
    });
    if (outcome.ok) {
      const result: PassResult = { plan, ok: true, submission: outcome.value, rounds: round, lookupCalls };
      if (outcome.source !== "tool_call") result.recoveredBy = outcome.source;
      if (outcome.truncated) result.truncated = true;
      return result;
    }
    // Reason format: `<pass>/turn<k>_<code>: <detail>`, e.g. `state/turn2_timeout: …`.
    const tag = `${spec.label.replace(/^part-\d+\//, "")}_${outcome.code}`;
    const turn = holder.result;
    if (turn === undefined) return failed(round, outcome.code, `${tag}: ${outcome.error}`);
    const requests = turn.toolCalls.filter((c) => c.name !== SUBMIT_REVIEW);
    const submittedBadly = turn.toolCalls.some((c) => c.name === SUBMIT_REVIEW);
    if (!canLookup && !submitOnly && requests.length > 0 && !submittedBadly) {
      if (refused) submitOnly = true;
      else {
        refused = [
          assistantTurn(turn, requests),
          ...requests.map((r): LlmMessage => ({ role: "tool", toolCallId: r.id, content: LOOKUP_REFUSED, isError: true })),
          { role: "user", content: SUBMIT_NOW_INSTRUCTION },
        ];
      }
      round -= 1;
      continue;
    }
    if (!canLookup || requests.length === 0 || submittedBadly) {
      const why = outcome.code === "length" ? "the output cap was reached before a usable call" : outcome.error;
      return failed(round, outcome.code, `${tag}: ${why}`);
    }
    lookupCalls += requests.length;
    const lookups = await deps.lookups(requests);
    shared.evidence.push(...lookups.results.map((r) => r.evidence));
    shared.gathered.push(...lookups.results);
    messages.push(
      assistantTurn(turn, requests),
      ...lookups.results.map((r): LlmMessage => {
        const message: LlmMessage = { role: "tool", toolCallId: r.toolCallId, content: r.content };
        if (r.isError) message.isError = true;
        return message;
      }),
      { role: "user", content: lookupFollowUp(settings.lookupRounds - round - 1) },
    );
  }
}

/**
 * Runs one review part to a final outcome. Never throws for model or lookup failures.
 *
 * The part's generation passes (`planPartPasses`: narrow concern passes, optional reordered samples, the intent pass
 * and the fix-regression pass) run in parallel on the part's clock. Their drafts are merged; a duplicate of one
 * defect at one place is kept once. Only when every pass fails does the part fall back to its single degraded call.
 */
export async function runReviewPart(input: PartRunInput, deps: PartRunDeps): Promise<PartOutcome> {
  const started = deps.budget.now();
  const calls: LlmCallTrace[] = [];
  const shared = { calls, evidence: [] as LookupEvidence[], gathered: [] as LookupResult[] };
  const settings = deps.generation ?? DEFAULT_GENERATION_SETTINGS;
  const parseOptions = { source: "review_part" as FindingSource, partIndex: input.partIndex, allowedPaths: input.allowedPaths };
  const ctx: SubmitContext = { deps, calls, parse: (payloads) => parseSubmissionPayloads(payloads, parseOptions), repairUsed: false };
  const plans = planPartPasses(
    { files: input.files, diff: input.diff, description: input.pr.description, hasPriorFindings: (input.priorFindings ?? "").trim() !== "", totalParts: input.totalParts },
    settings,
  );
  let lookupCalls = 0;

  const outcomeOf = (
    path: PartPath,
    status: PartOutcome["status"],
    findings: DraftFinding[],
    extra: { summary?: string; warnings?: string[]; fallbackReason?: string; fallbackCode?: string; failureCode?: string; error?: string; recoveredBy?: RecoverySource; passes?: PartPassSummary[] },
  ): PartOutcome => {
    const outcome: PartOutcome = {
      partIndex: input.partIndex,
      status,
      path,
      hedged: calls.some((c) => c.hedged),
      degraded: status === "degraded" || (status === "failed" && calls.some((c) => c.stage === "review_part_degraded")),
      lookupCalls,
      findings,
      durationMs: deps.budget.now() - started,
      warnings: extra.warnings ?? [],
      calls,
      lookups: shared.evidence,
    };
    if (extra.summary !== undefined) outcome.summary = extra.summary;
    if (extra.fallbackReason !== undefined) outcome.fallbackReason = extra.fallbackReason;
    if (extra.fallbackCode !== undefined) outcome.fallbackCode = extra.fallbackCode;
    if (extra.failureCode !== undefined) outcome.failureCode = extra.failureCode;
    if (extra.recoveredBy !== undefined && extra.recoveredBy !== "tool_call") outcome.recoveredBy = extra.recoveredBy;
    if (extra.error !== undefined) outcome.error = extra.error;
    if (extra.passes !== undefined) outcome.passes = extra.passes;
    return outcome;
  };

  const degrade = async (code: string, reason: string, passes: PartPassSummary[]): Promise<PartOutcome> => {
    const deadlineMs = deps.budget.degradedCallMs();
    if (deadlineMs === null) {
      return outcomeOf("failed", "failed", [], { fallbackReason: reason, fallbackCode: code, failureCode: "budget", error: `${reason}; no time left for the degraded call`, passes });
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
          { role: "user", content: buildDegradedUserMessage(input, renderGatheredEvidence(shared.gathered)) },
        ],
        tools: [SUBMIT_REVIEW_TOOL],
        toolChoice: { name: SUBMIT_REVIEW },
        deadlineMs,
      },
      false,
    );
    if (!outcome.ok) {
      const failed = calls.at(-1)?.ok === false && calls.at(-1)?.label.endsWith("/degraded");
      const error = failed ? `${reason}; degraded call failed: ${outcome.error}` : `${reason}; degraded call unparseable: ${outcome.error}`;
      return outcomeOf("failed", "failed", [], { fallbackReason: reason, fallbackCode: code, failureCode: codeOf(outcome), error, passes });
    }
    const cut = outcome.truncated ? "; the degraded call was cut off by the output cap and its incomplete last finding was dropped" : "";
    return outcomeOf("degraded", "degraded", outcome.value.findings, {
      ...(outcome.value.summary !== undefined ? { summary: outcome.value.summary } : {}),
      warnings: outcome.value.warnings,
      fallbackReason: `${reason}${cut}`,
      fallbackCode: code,
      recoveredBy: outcome.source,
      passes,
    });
  };

  const results = await Promise.all(plans.map((plan) => runPass(input, deps, plan, settings, shared)));
  lookupCalls = results.reduce((n, r) => n + r.lookupCalls, 0);
  const passes: PartPassSummary[] = results.map((r) => ({
    pass: r.plan.kind,
    sample: r.plan.sample,
    ok: r.ok,
    rounds: r.rounds,
    drafts: r.submission?.findings.length ?? 0,
    ...(r.code !== undefined ? { code: r.code } : {}),
  }));
  const succeeded = results.filter((r) => r.ok && r.submission);
  const failedPasses = results.filter((r) => !r.ok);
  if (succeeded.length === 0) {
    const first = failedPasses[0];
    const reason = failedPasses.map((r) => r.reason ?? r.code ?? "failed").join("; ") || "no generation pass planned";
    return degrade(first?.code ?? "no_pass", reason, passes);
  }

  const warnings: string[] = [];
  const drafts: DraftFinding[] = [];
  for (const r of succeeded) {
    const tag = passLabel(input.partIndex, r.plan).replace(/^part-\d+\//, "");
    for (const w of r.submission!.warnings) warnings.push(`${tag}: ${w}`);
    for (const f of r.submission!.findings) drafts.push({ ...f, pass: tag });
  }
  for (const r of failedPasses) warnings.push(`${passLabel(input.partIndex, r.plan).replace(/^part-\d+\//, "")} pass failed: ${r.reason ?? r.code}`);
  const truncated = succeeded.filter((r) => r.truncated);
  // A failed or cut-off pass leaves its concern unreviewed: the part completed, but not fully.
  const incomplete = failedPasses.length > 0 || truncated.length > 0;
  const reasons = [
    ...failedPasses.map((r) => `${r.plan.kind} pass failed (${r.code ?? "error"})`),
    ...truncated.map((r) => `${r.plan.kind} pass cut off by the output cap; its incomplete last finding was dropped`),
  ];
  const summary = succeeded.find((r) => r.submission!.summary !== undefined)?.submission!.summary;
  const recovered = succeeded.find((r) => r.recoveredBy !== undefined)?.recoveredBy;
  return outcomeOf(lookupCalls > 0 ? "two_turn" : "one_turn", incomplete ? "degraded" : "completed", mergePassDrafts(drafts), {
    ...(summary !== undefined ? { summary } : {}),
    warnings,
    ...(incomplete ? { fallbackReason: reasons.join("; "), fallbackCode: failedPasses[0]?.code ?? "length" } : {}),
    ...(recovered !== undefined ? { recoveredBy: recovered } : {}),
    passes,
  });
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
