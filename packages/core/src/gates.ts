/**
 * Evidence gates: deterministic checks every draft finding passes before an LLM verifies it.
 *
 * ```text
 * draft ─► quote        the quoted code is in the head file → re-anchor to it; not anywhere → quote_not_found
 *       ─► change       the anchored range touches the PR's change (± a few lines) → else unchanged_code
 *                       (security findings are exempt: an unchanged sink can be reached through new code)
 *       ─► hedging      a request or speculation with no concrete failure statement → hedging (security exempt)
 *       ─► memory       repeats a finding the maintainer rejected → previously_rejected
 *       ─► absence      claims a symbol/export/import/module/file is missing that exists at head → absence_refuted
 *       ─► kept: passed | reanchored | unanchored (no usable quote: the verifier should be stricter)
 * ```
 *
 * Every gate only ever removes a finding on positive evidence. Missing inputs (no quote, an unreadable head file, no
 * diff for the path) keep the finding. Each draft gets exactly one outcome, the first gate that drops it.
 */
import { absenceClaims, formatAbsenceEvidence, refuteAbsence, type AbsenceClaim, type AbsenceSource } from "./absence.ts";
import { diffFilePath } from "./filter.ts";
import { classifyHedging } from "./hedging.ts";
import { changedHeadLines, locateQuote, touchesChange } from "./quote.ts";
import { enclosingSymbolName, findingFingerprint, matchRejected, type RejectedFingerprint, type RejectedMemoryMode } from "./rejections.ts";
import type { DiffFile, Severity } from "./types.ts";

export const GATE_DROP_REASONS = ["quote_not_found", "unchanged_code", "hedging", "previously_rejected", "absence_refuted"] as const;
export type GateDropReason = (typeof GATE_DROP_REASONS)[number];
export const GATE_KEEP_OUTCOMES = ["passed", "reanchored", "unanchored"] as const;
export type GateKeepOutcome = (typeof GATE_KEEP_OUTCOMES)[number];
export type GateOutcome = GateKeepOutcome | GateDropReason;
export const GATE_OUTCOMES: readonly GateOutcome[] = [...GATE_KEEP_OUTCOMES, ...GATE_DROP_REASONS];

export type QuoteGateMode = "required" | "prefer" | "off";

export interface GateSettings {
  /** `required`: a quote found nowhere drops the draft; `prefer`: it is kept unanchored; `off`: no quote checks. */
  quote: QuoteGateMode;
  hedging: boolean;
  rejectedMemory: RejectedMemoryMode;
}

export const DEFAULT_GATE_SETTINGS: Readonly<GateSettings> = { quote: "required", hedging: true, rejectedMemory: "repo" };

export interface GateDraft {
  id: string;
  path: string;
  line: number;
  endLine?: number;
  severity: Severity;
  category: string;
  title: string;
  body: string;
  quote?: string;
}

export interface GateInput {
  prNumber: number;
  drafts: readonly GateDraft[];
  /** Head file text per path (`null`: unreadable). Paths not in the map count as unreadable. */
  headFiles: ReadonlyMap<string, string | null>;
  /** The reviewed diff (head-side lines decide what "changed" means). */
  diffFiles: readonly DiffFile[];
  rejected: readonly RejectedFingerprint[];
  settings: GateSettings;
  /** Head tree and reader for absence claims. Without it the absence gate is skipped. */
  absence?: AbsenceSource;
  /** Path claims found by other extractors (e.g. `missingPaths`), merged with the built-in ones. */
  extraClaims?: (draft: GateDraft) => AbsenceClaim[];
}

export interface GateResult {
  id: string;
  outcome: GateOutcome;
  dropped: boolean;
  /** Anchor after the quote gate (unchanged unless re-anchored). */
  line: number;
  endLine?: number;
  /** Enclosing declaration at the anchor (`""` when unknown or at file level). */
  symbol: string;
  /** Why: the evidence for a drop, the re-anchoring, or why the draft is unanchored. */
  detail?: string;
}

export interface GateSummary {
  checked: number;
  kept: number;
  dropped: Partial<Record<GateDropReason, number>>;
  reanchored: number;
  unanchored: number;
}

function isSecurity(category: string): boolean {
  return /secur|vulnerab|auth|inject|xss|ssrf|secret|credential/i.test(category);
}

/** Applies the quote and change gates: a drop reason, or the (re-)anchored range. */
function anchor(
  draft: GateDraft,
  text: string | null,
  diff: DiffFile | undefined,
  mode: QuoteGateMode,
): { drop?: GateDropReason; line: number; endLine?: number; unanchored?: string; moved?: string } {
  const base = { line: draft.line, ...(draft.endLine !== undefined ? { endLine: draft.endLine } : {}) };
  if (mode === "off") return base;
  if (draft.quote === undefined || draft.quote.trim() === "") return { ...base, unanchored: "no quote" };
  if (text === null) return { ...base, unanchored: "head file unavailable" };
  const match = locateQuote(text, draft.quote, draft.line);
  if (match.status === "unusable") return { ...base, unanchored: "quote too short to locate" };
  if (match.status === "not_found") {
    return mode === "required" ? { ...base, drop: "quote_not_found" } : { ...base, unanchored: "quote not found in the head file" };
  }
  const { line, endLine } = match.location;
  const anchored = { line, ...(endLine > line ? { endLine } : {}) };
  const moved = line !== draft.line || (endLine > line ? endLine : undefined) !== (draft.endLine !== undefined && draft.endLine > draft.line ? draft.endLine : undefined)
    ? `re-anchored ${draft.line}${draft.endLine !== undefined && draft.endLine > draft.line ? `-${draft.endLine}` : ""} → ${line}${endLine > line ? `-${endLine}` : ""}`
    : undefined;
  if (diff && diff.status !== "deleted" && !isSecurity(draft.category) && !touchesChange(changedHeadLines(diff), line, endLine)) {
    return { ...anchored, drop: "unchanged_code", ...(moved ? { moved } : {}) };
  }
  return { ...anchored, ...(moved ? { moved } : {}) };
}

/** Runs every gate over the drafts. Never throws for a single draft: a failing absence lookup keeps the draft. */
export async function runEvidenceGates(input: GateInput): Promise<{ results: GateResult[]; summary: GateSummary }> {
  const diffs = new Map(input.diffFiles.map((f) => [diffFilePath(f), f] as const));
  const results: GateResult[] = [];
  for (const draft of input.drafts) {
    const text = input.headFiles.get(draft.path) ?? null;
    const placed = anchor(draft, text, diffs.get(draft.path), input.settings.quote);
    const range = { line: placed.line, ...(placed.endLine !== undefined ? { endLine: placed.endLine } : {}) };
    let symbol = "";
    if (text !== null) {
      try {
        symbol = enclosingSymbolName(text, draft.path, placed.line, placed.endLine ?? placed.line);
      } catch {
        symbol = "";
      }
    }
    const drop = (outcome: GateDropReason, detail?: string): GateResult => ({ id: draft.id, outcome, dropped: true, ...range, symbol, ...(detail ? { detail } : {}) });

    if (placed.drop === "quote_not_found") {
      results.push(drop("quote_not_found", `quote not in ${draft.path} at head: ${JSON.stringify(draft.quote?.trim().slice(0, 160) ?? "")}`));
      continue;
    }
    if (placed.drop === "unchanged_code") {
      const where = `${placed.line}${placed.endLine !== undefined ? `-${placed.endLine}` : ""}`;
      results.push(drop("unchanged_code", `${draft.path}:${where} is outside the change${placed.moved ? ` (${placed.moved})` : ""}`));
      continue;
    }
    // Security findings are exempt: "an attacker could…" is how a real vulnerability is usually phrased.
    if (input.settings.hedging && !isSecurity(draft.category)) {
      const hedging = classifyHedging(draft.title, draft.body);
      if (hedging.hedged) {
        results.push(drop("hedging", `request or speculation without a concrete failure (${hedging.phrases.join(", ")})`));
        continue;
      }
    }
    const rejection = matchRejected(findingFingerprint({ path: draft.path, symbol, category: draft.category, title: draft.title }), input.rejected, input.prNumber, input.settings.rejectedMemory);
    if (rejection) {
      const r = rejection.rejected;
      results.push(drop("previously_rejected", `${rejection.scope === "same_pr" ? "rejected earlier in this PR" : `rejected in #${r.prNumber}`}` +
        `${r.title ? `: ${JSON.stringify(r.title.slice(0, 120))}` : ""} (similarity ${rejection.similarity.toFixed(2)})`));
      continue;
    }
    if (input.absence) {
      const claims = [...absenceClaims(`${draft.title}\n${draft.body}`), ...(input.extraClaims?.(draft) ?? [])];
      if (claims.length > 0) {
        try {
          const refuted = await refuteAbsence(claims, draft.path, input.absence);
          if (refuted) {
            results.push(drop("absence_refuted", `${refuted.claim.kind} ${refuted.claim.name} exists: ${formatAbsenceEvidence(refuted.evidence)}`));
            continue;
          }
        } catch {
          // An unreadable head file proves nothing: the draft goes on to verification.
        }
      }
    }
    const outcome: GateKeepOutcome = placed.unanchored !== undefined ? "unanchored" : placed.moved !== undefined ? "reanchored" : "passed";
    const detail = placed.unanchored ?? placed.moved;
    results.push({ id: draft.id, outcome, dropped: false, ...range, symbol, ...(detail !== undefined ? { detail } : {}) });
  }
  return { results, summary: summarizeGates(results) };
}

export function summarizeGates(results: readonly Pick<GateResult, "outcome" | "dropped">[]): GateSummary {
  const dropped: Partial<Record<GateDropReason, number>> = {};
  for (const r of results) if (r.dropped) dropped[r.outcome as GateDropReason] = (dropped[r.outcome as GateDropReason] ?? 0) + 1;
  return {
    checked: results.length,
    kept: results.filter((r) => !r.dropped).length,
    dropped,
    reanchored: results.filter((r) => r.outcome === "reanchored").length,
    unanchored: results.filter((r) => r.outcome === "unanchored").length,
  };
}

/** One diagnostics line, e.g. `evidence gates: 7 checked, 3 dropped (2 quote not found, 1 hedging), 1 re-anchored`. */
export function formatGateSummary(summary: GateSummary): string {
  const drops = GATE_DROP_REASONS.filter((r) => (summary.dropped[r] ?? 0) > 0).map((r) => `${summary.dropped[r]} ${r.replace(/_/g, " ")}`);
  const total = drops.length > 0 ? Object.values(summary.dropped).reduce((n, v) => n + (v ?? 0), 0) : 0;
  return (
    `evidence gates: ${summary.checked} checked, ${total} dropped${drops.length > 0 ? ` (${drops.join(", ")})` : ""}` +
    (summary.reanchored > 0 ? `, ${summary.reanchored} re-anchored` : "") +
    (summary.unanchored > 0 ? `, ${summary.unanchored} unanchored` : "")
  );
}
