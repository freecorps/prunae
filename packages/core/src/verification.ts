/**
 * What happens to a draft finding once the verifier has answered: posted inline, listed as pre-existing, listed for a
 * human, or dropped, and at which severity.
 *
 * ```text
 * verifier answer (or none, when every call failed)
 *   ├─ refuted ..................................................... drop          (grade dismissed)
 *   ├─ confirmed, !reachable or !actionable ......................... drop          (grade dismissed)
 *   ├─ confirmed, reachable, actionable, !introduced_by_pr ........... pre-existing  (grade proven, summary only)
 *   ├─ confirmed, reachable, actionable, introduced_by_pr ............ post          (grade proven)
 *   │     unanchored draft (no quote the gates could place) whose deciding lines miss the changed code
 *   │     ......................................................... as undetermined (grade likely)
 *   ├─ undetermined, all three booleans true ("likely"), anchored
 *   │     inline: confirmed_and_likely and confidence ≥ floor ....... post          (grade likely, ≤ medium)
 *   ├─ undetermined (or no answer) at high/critical, confidence ≥ 0.7  human look    (grade likely / unverified)
 *   └─ anything else ................................................ drop          (grade likely / unverified)
 * ```
 *
 * Severity is computed, never taken from the model: the draft's severity can only go down (a verifier's
 * `corrected_severity`, the category's ceiling, the cap on likely findings), and `critical` needs a confirmed verdict
 * in a category whose ceiling is critical (security, data loss).
 *
 * Every threshold and mapping is data ({@link DEFAULT_VERIFICATION_POLICY}). Pure: no I/O.
 */
import { normalizeCategory, severityRank } from "./grouping.ts";
import type { CritiqueGrade, Severity } from "./types.ts";

export const VERIFIER_VERDICTS = ["confirmed", "refuted", "undetermined"] as const;
export type VerifierVerdict = (typeof VERIFIER_VERDICTS)[number];

/** Which verifier outcomes may become inline comments (`verify.inline`). */
export const VERIFY_INLINE_MODES = ["confirmed_only", "confirmed_and_likely"] as const;
export type VerifyInlineMode = (typeof VERIFY_INLINE_MODES)[number];

/** The verifier's binary rubric, as parsed from `submit_verdict`. */
export interface VerifierRubric {
  verdict: VerifierVerdict;
  /** A realistic caller or input reaches the failing path. */
  reachable: boolean;
  /** The failing behaviour is added or newly exposed by this PR (false: it exists unchanged at the base). */
  introducedByPr: boolean;
  /** The author can fix it here with a concrete change. */
  actionable: boolean;
  /** A lower severity the verifier proposes. Never raises the draft's severity. */
  correctedSeverity?: Severity;
  /** At least one deciding line is an added or changed line of this diff (computed by the caller, not the model). */
  decidesInChange?: boolean;
}

export type VerificationDisposition = "post" | "pre_existing" | "human_look" | "drop";

/** Why a decision came out the way it did (diagnostics and traces). */
export type VerificationWhy =
  | "confirmed"
  | "pre_existing"
  | "refuted"
  | "not_reachable"
  | "not_actionable"
  | "likely"
  | "unanchored"
  | "undetermined"
  | "unverified"
  | "budget_capped";

export interface VerificationPolicy {
  /** `confirmed_only`: only confirmed findings are posted. `confirmed_and_likely`: likely ones too (capped). */
  inline: VerifyInlineMode;
  /** Reviewer confidence a likely finding needs to be posted under `confirmed_and_likely`. */
  likelyMinConfidence: number;
  /** Highest severity a likely finding is posted at. */
  likelySeverityCap: Severity;
  /** Undetermined (or unanswered) drafts at these computed severities go to "Needs a human look". */
  humanLookSeverities: readonly Severity[];
  /** …when the reviewer's confidence is at least this. */
  humanLookMinConfidence: number;
  /** Highest severity per normalized category. A ceiling of `critical` is what allows `critical` at all. */
  categoryCeilings: Readonly<Record<string, Severity>>;
  /** Ceiling of categories not listed in `categoryCeilings`. */
  defaultCeiling: Severity;
}

export const DEFAULT_VERIFICATION_POLICY: Readonly<VerificationPolicy> = {
  inline: "confirmed_only",
  likelyMinConfidence: 0.5,
  likelySeverityCap: "medium",
  humanLookSeverities: ["critical", "high"],
  humanLookMinConfidence: 0.7,
  categoryCeilings: {
    security: "critical",
    "data-loss": "critical",
    correctness: "high",
    concurrency: "high",
    reliability: "high",
    "api-contract": "high",
    performance: "high",
    maintainability: "medium",
  },
  defaultCeiling: "high",
};

export interface VerificationDraft {
  severity: Severity;
  category: string;
  /** The reviewer's own confidence, 0..1. */
  confidence: number;
  /**
   * The evidence gates could not place the draft on a quoted line (`gateOutcome: "unanchored"`). Its location is the
   * model's word only, so it is posted only when confirmed with a deciding line in the changed code.
   */
  unanchored?: boolean;
}

export interface VerificationDecision {
  disposition: VerificationDisposition;
  /** The `findings.critiqueGrade` stored for the draft. */
  grade: CritiqueGrade;
  /** The severity the finding is recorded and published at. */
  severity: Severity;
  why: VerificationWhy;
}

function lower(a: Severity, b: Severity): Severity {
  return severityRank(a) <= severityRank(b) ? a : b;
}

/** The category's ceiling under `policy`. */
export function severityCeiling(category: string, policy: Pick<VerificationPolicy, "categoryCeilings" | "defaultCeiling"> = DEFAULT_VERIFICATION_POLICY): Severity {
  return policy.categoryCeilings[normalizeCategory(category)] ?? policy.defaultCeiling;
}

/**
 * The severity a verified draft is recorded at: the draft's own severity, lowered by the verifier's correction, the
 * category's ceiling and (for likely findings) the likely cap. `critical` survives only a confirmed verdict.
 */
export function verifiedSeverity(
  draft: Pick<VerificationDraft, "severity" | "category">,
  rubric: Pick<VerifierRubric, "verdict" | "correctedSeverity"> | null,
  policy: VerificationPolicy = DEFAULT_VERIFICATION_POLICY,
  likely = false,
): Severity {
  let severity = draft.severity;
  if (rubric?.correctedSeverity !== undefined) severity = lower(severity, rubric.correctedSeverity);
  severity = lower(severity, severityCeiling(draft.category, policy));
  if (severity === "critical" && rubric?.verdict !== "confirmed") severity = "high";
  if (likely) severity = lower(severity, policy.likelySeverityCap);
  return severity;
}

/** True when an undetermined verdict still answered yes to every rubric question. */
export function isLikely(rubric: VerifierRubric | null): boolean {
  return rubric !== null && rubric.verdict === "undetermined" && rubric.reachable && rubric.introducedByPr && rubric.actionable;
}

/**
 * Decides a draft's fate from the verifier's answer. `rubric` is `null` when verification produced no answer at all
 * (every call failed or ran out of time): the draft is treated as undetermined, and never posted.
 */
export function decideVerification(
  draft: VerificationDraft,
  rubric: VerifierRubric | null,
  policy: VerificationPolicy = DEFAULT_VERIFICATION_POLICY,
): VerificationDecision {
  if (rubric?.verdict === "refuted") return { disposition: "drop", grade: "dismissed", severity: verifiedSeverity(draft, rubric, policy), why: "refuted" };
  if (rubric?.verdict === "confirmed") {
    const severity = verifiedSeverity(draft, rubric, policy);
    if (!rubric.reachable) return { disposition: "drop", grade: "dismissed", severity, why: "not_reachable" };
    if (!rubric.actionable) return { disposition: "drop", grade: "dismissed", severity, why: "not_actionable" };
    if (!rubric.introducedByPr) return { disposition: "pre_existing", grade: "proven", severity, why: "pre_existing" };
    if (!draft.unanchored || rubric.decidesInChange === true) return { disposition: "post", grade: "proven", severity, why: "confirmed" };
    return heldBack(draft, rubric, policy, "likely", "unanchored");
  }
  const likely = isLikely(rubric) && !draft.unanchored;
  if (likely && policy.inline === "confirmed_and_likely" && draft.confidence >= policy.likelyMinConfidence) {
    return { disposition: "post", grade: "likely", severity: verifiedSeverity(draft, rubric, policy, true), why: "likely" };
  }
  const why: VerificationWhy = rubric === null ? "unverified" : likely ? "likely" : "undetermined";
  return heldBack(draft, rubric, policy, likely ? "likely" : "unverified", why);
}

/** A draft that is not posted: listed for a human when serious and confident enough, else dropped. */
function heldBack(
  draft: VerificationDraft,
  rubric: VerifierRubric | null,
  policy: VerificationPolicy,
  grade: CritiqueGrade,
  why: VerificationWhy,
): VerificationDecision {
  // Only a confirmed verdict may keep `critical`; a held-back one is ranked as if undetermined.
  const severity = verifiedSeverity(draft, rubric && rubric.verdict === "confirmed" ? { ...rubric, verdict: "undetermined" } : rubric, policy);
  const serious = policy.humanLookSeverities.includes(severity) && draft.confidence >= policy.humanLookMinConfidence;
  return { disposition: serious ? "human_look" : "drop", grade, severity, why };
}
