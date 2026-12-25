/**
 * Keeps the review body coherent with what is posted.
 *
 * A part's `summary` is free text from the model and is published even when the verifier drops the findings it
 * talks about. Only neutral sentences survive into the walkthrough: what the change does and where its risk lies.
 * A sentence that asserts a defect is dropped, because every defect Prunae stands behind is posted as a finding
 * (inline or in the summary list) and nothing else may describe one.
 */
import { VERDICTS } from "@freecorps/prunae-core";
import type { PartOutcome, SidePassOutcome } from "./runner.ts";
import type { StageFallbacks } from "./trace.ts";

/** Words that assert a defect (or a finding) rather than describe the change. */
const DEFECT =
  /\b(?:bugs?|buggy|defects?|flaw(?:s|ed)?|vulnerab\w*|exploit\w*|regress\w*|incorrect\w*|wrong\w*|broken|breaks?|crash\w*|leak\w*|race conditions?|deadlock\w*|injection|unsafe|insecure|risky|mistakes?|error-prone|fails?|failing|failure|missing|lacks?|forgets?|forgot|overflows?|truncat\w*|mismatch\w*|inconsisten\w*|problems?|problematic|issues?|concerns?|should(?:n't| not)?|must(?:n't| not)?|needs? to|ought|unfortunately|finding\w*|found|noticed|flagged|spotted|suspicious|dangerous|undefined behaviou?r|off-by-one|null pointer|panics?)\b/i;

/** Splits prose into sentences (keeps abbreviations like `e.g.` and paths like `a.ts` intact). */
export function sentences(text: string): string[] {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .split(/(?<=[.!?])\s+(?=[A-Z`*_(["'])/)
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

/** Whether a sentence asserts a defect instead of describing the change. */
export function assertsDefect(sentence: string): boolean {
  return DEFECT.test(sentence);
}

/** `text` with every defect-asserting sentence removed; `""` when nothing neutral is left. */
export function neutralSummary(text: string): string {
  return sentences(text).filter((s) => !assertsDefect(s)).join(" ");
}

// ---------------------------------------------------------------------------------------------------------------
// Previous round
// ---------------------------------------------------------------------------------------------------------------

interface PriorBatch {
  status?: string;
  findingIds?: string[];
  retryOf?: number;
  ungradedIds?: string[];
}

/** What the archived traces of a previous round say about its completeness. */
export interface PriorRoundRecord {
  /** `trace.json` (null when missing). */
  trace: { diagnostics?: { findingsDrafted?: number; parts?: { total?: number; degraded?: number; failed?: number } } } | null;
  /**
   * `critique.json` (null when the round had nothing to grade). Version 1 (batch critique) records `batches`; version 2
   * (per-finding verifier) records only `ungradedIds`: the drafts no verifier call answered.
   */
  critique: {
    version?: number;
    decisions?: { deferred?: boolean }[];
    outcome?: { batches?: PriorBatch[]; ungradedIds?: string[] };
  } | null;
  /** `publish.json` (null when missing). */
  publish: { verdict?: { verdict?: string } } | null;
}

/** A v1 batch could be marked graded even when only some drafts received grades. */
function legacyUngradedIds(record: PriorRoundRecord): string[] | null {
  const { critique } = record;
  const batches = critique?.outcome?.batches;
  if (!critique || (critique.version !== undefined && critique.version !== 1) || !Array.isArray(batches) || !batches.length) return null;
  // A deferred decision could override a grade after batching.
  if (critique.decisions !== undefined && (!Array.isArray(critique.decisions) || critique.decisions.some((d) => !d || d.deferred))) return null;
  const drafts = new Set<string>();
  const graded = new Set<string>();
  for (const batch of batches) {
    if (!Array.isArray(batch?.findingIds) || !batch.findingIds.length) return null;
    const missing = batch.ungradedIds;
    if (batch.status === "graded" && (!Array.isArray(missing) || missing.some((id) => !batch.findingIds?.includes(id)))) return null;
    for (const id of batch.findingIds) {
      if (typeof id !== "string" || !id) return null;
      if (batch.retryOf === undefined) drafts.add(id);
      if (batch.status === "graded" && !missing?.includes(id)) graded.add(id);
    }
  }
  const expected = record.trace?.diagnostics?.findingsDrafted;
  if (!drafts.size || (expected !== undefined && drafts.size !== expected)) return null;
  return [...drafts].filter((id) => !graded.has(id));
}

/**
 * Why the previous round cannot be the baseline of an incremental review: its verdict was partial, parts degraded or
 * failed, critique batches (version 1) failed without a later grade, or drafts were withheld without a verifier answer.
 * Empty when it was complete.
 */
export function priorRoundGaps(record: PriorRoundRecord): string[] {
  const gaps: string[] = [];
  if (!record.trace || !record.publish) return ["its trace is unavailable"];
  const verdict = record.publish.verdict?.verdict;
  if (!VERDICTS.some((value) => value === verdict)) gaps.push("its verdict is unavailable");
  else if (verdict === "partial") gaps.push("partial verdict");
  const parts = record.trace.diagnostics?.parts;
  if (!parts || ![parts.degraded, parts.failed].every((n) => n !== undefined && Number.isSafeInteger(n) && n >= 0)) {
    gaps.push("its part diagnostics are unavailable");
  } else {
    // A single degraded part on a large PR still reviewed its files (via surviving passes or its degraded fallback):
    // don't discard the whole PR's baseline and force a full re-review unless failed parts exist or >25% degraded.
    const minorDegradation =
      parts.failed === 0 &&
      parts.total !== undefined &&
      Number.isSafeInteger(parts.total) &&
      parts.total >= 4 &&
      (parts.degraded ?? 0) * 4 <= parts.total;
    if (parts.degraded && !minorDegradation) gaps.push(`${parts.degraded} degraded part(s)`);
    if (parts.failed) gaps.push(`${parts.failed} failed part(s)`);
  }
  const outcome = record.critique?.outcome;
  const ids = outcome?.ungradedIds === undefined ? legacyUngradedIds(record) : outcome.ungradedIds;
  if (outcome && Array.isArray(ids)) {
    const ungraded = new Set(ids);
    // A batch whose drafts were all graded by single-finding retries left nothing unverified.
    const failed = (outcome.batches ?? []).filter(
      (b) => b.retryOf === undefined && b.status !== "graded" && (b.findingIds ?? []).some((id) => ungraded.has(id)),
    ).length;
    if (failed > 0) gaps.push(`${failed} critique batch(es) without grades`);
    if (ungraded.size > 0) gaps.push(`${ungraded.size} draft(s) withheld without a grade`);
  } else if (record.critique || record.trace.diagnostics?.findingsDrafted !== 0) {
    // Only a round with explicitly zero drafts can omit the critique record.
    gaps.push("its critique record is unavailable");
  }
  return gaps;
}

// ---------------------------------------------------------------------------------------------------------------
// Fallback diagnostics
// ---------------------------------------------------------------------------------------------------------------

type PartFallbackView = Pick<PartOutcome, "status" | "fallbackCode" | "failureCode" | "recoveredBy">;
type PassFallbackView = Pick<SidePassOutcome, "kind" | "status" | "degraded" | "fallbackCode" | "fallbackReason" | "recoveredBy">;

function bump(counts: Record<string, number>, code: string): void {
  counts[code] = (counts[code] ?? 0) + 1;
}

/**
 * Why parts and side passes fell back, counted per stage (`{ partsDegraded: { length: 3, no_tool_call: 2 } }`), and
 * how many submissions had to be recovered. `undefined` when every stage answered with a proper tool call.
 */
export function stageFallbacks(
  parts: readonly (PartFallbackView | null)[],
  passes: readonly (PassFallbackView | null)[],
): StageFallbacks | undefined {
  const out: StageFallbacks = { partsDegraded: {}, partsFailed: {}, sidePassesDegraded: [], recovered: {} };
  for (const part of parts) {
    if (!part) continue;
    if (part.status === "degraded") bump(out.partsDegraded, part.fallbackCode ?? "unknown");
    if (part.status === "failed") bump(out.partsFailed, part.failureCode ?? part.fallbackCode ?? "error");
    if (part.recoveredBy) bump(out.recovered, part.recoveredBy);
  }
  for (const pass of passes) {
    if (!pass) continue;
    if (pass.status === "completed" && pass.degraded) {
      out.sidePassesDegraded.push({ stage: pass.kind, code: pass.fallbackCode ?? "unknown", reason: (pass.fallbackReason ?? "").slice(0, 300) });
    }
    if (pass.recoveredBy) bump(out.recovered, pass.recoveredBy);
  }
  const empty =
    Object.keys(out.partsDegraded).length === 0 &&
    Object.keys(out.partsFailed).length === 0 &&
    out.sidePassesDegraded.length === 0 &&
    Object.keys(out.recovered).length === 0;
  return empty ? undefined : out;
}
