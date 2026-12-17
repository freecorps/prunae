import { describe, expect, it } from "vitest";
import {
  DEFAULT_VERIFICATION_POLICY,
  decideVerification,
  isLikely,
  severityCeiling,
  verifiedSeverity,
  type VerificationPolicy,
  type VerifierRubric,
} from "../src/index.ts";

const yes: VerifierRubric = { verdict: "confirmed", reachable: true, introducedByPr: true, actionable: true };
const draft = { severity: "high" as const, category: "correctness", confidence: 0.8 };
const likelyPolicy: VerificationPolicy = { ...DEFAULT_VERIFICATION_POLICY, inline: "confirmed_and_likely" };

describe("decideVerification", () => {
  it("posts only confirmed, reachable, actionable findings introduced by the PR", () => {
    expect(decideVerification(draft, yes)).toEqual({ disposition: "post", grade: "proven", severity: "high", why: "confirmed" });
  });

  it("drops refuted, unreachable and non-actionable findings as dismissed", () => {
    expect(decideVerification(draft, { ...yes, verdict: "refuted" })).toMatchObject({ disposition: "drop", grade: "dismissed", why: "refuted" });
    expect(decideVerification(draft, { ...yes, reachable: false })).toMatchObject({ disposition: "drop", grade: "dismissed", why: "not_reachable" });
    expect(decideVerification(draft, { ...yes, actionable: false })).toMatchObject({ disposition: "drop", grade: "dismissed", why: "not_actionable" });
  });

  it("lists confirmed pre-existing issues in the summary, never inline", () => {
    expect(decideVerification(draft, { ...yes, introducedByPr: false })).toEqual({
      disposition: "pre_existing",
      grade: "proven",
      severity: "high",
      why: "pre_existing",
    });
  });

  it("never posts undetermined findings by default; serious confident ones go to a human", () => {
    const undetermined: VerifierRubric = { ...yes, verdict: "undetermined", reachable: false };
    expect(decideVerification(draft, undetermined)).toEqual({ disposition: "human_look", grade: "unverified", severity: "high", why: "undetermined" });
    expect(decideVerification({ ...draft, confidence: 0.6 }, undetermined).disposition).toBe("drop");
    expect(decideVerification({ ...draft, severity: "medium" }, undetermined).disposition).toBe("drop");
    // All three rubric answers yes, but still not confirmed: likely, and still not inline under confirmed_only.
    expect(decideVerification(draft, { ...yes, verdict: "undetermined" })).toMatchObject({ disposition: "human_look", grade: "likely", why: "likely" });
  });

  it("treats a missing answer as unverified and never posts it", () => {
    expect(decideVerification(draft, null)).toEqual({ disposition: "human_look", grade: "unverified", severity: "high", why: "unverified" });
    expect(decideVerification({ ...draft, severity: "low" }, null, likelyPolicy).disposition).toBe("drop");
  });

  it("posts likely findings under confirmed_and_likely above the confidence floor, capped at medium", () => {
    const likely: VerifierRubric = { ...yes, verdict: "undetermined" };
    expect(decideVerification(draft, likely, likelyPolicy)).toEqual({ disposition: "post", grade: "likely", severity: "medium", why: "likely" });
    expect(decideVerification({ ...draft, confidence: 0.4 }, likely, likelyPolicy).disposition).toBe("drop");
    expect(decideVerification(draft, likely, { ...likelyPolicy, likelyMinConfidence: 0.9 }).disposition).toBe("human_look");
    expect(decideVerification(draft, { ...likely, introducedByPr: false }, likelyPolicy).disposition).toBe("human_look");
  });
});

describe("unanchored drafts", () => {
  const unanchored = { ...draft, unanchored: true };
  it("post only when confirmed with a deciding line in the changed code", () => {
    expect(decideVerification(unanchored, { ...yes, decidesInChange: true })).toMatchObject({ disposition: "post", grade: "proven" });
    expect(decideVerification(unanchored, { ...yes, decidesInChange: false })).toEqual({ disposition: "human_look", grade: "likely", severity: "high", why: "unanchored" });
    expect(decideVerification(unanchored, yes).disposition).toBe("human_look");
    expect(decideVerification({ ...unanchored, severity: "medium" }, yes).disposition).toBe("drop");
    // Anchored drafts do not need the check.
    expect(decideVerification(draft, { ...yes, decidesInChange: false }).disposition).toBe("post");
  });

  it("are never posted as likely, and a held-back critical is not critical", () => {
    expect(decideVerification(unanchored, { ...yes, verdict: "undetermined" }, likelyPolicy)).toMatchObject({ disposition: "human_look", grade: "unverified" });
    const critical = { ...unanchored, severity: "critical" as const, category: "security" };
    expect(decideVerification(critical, yes)).toMatchObject({ disposition: "human_look", severity: "high" });
    expect(decideVerification(critical, { ...yes, decidesInChange: true })).toMatchObject({ disposition: "post", severity: "critical" });
  });
});

describe("verifiedSeverity", () => {
  it("only ever lowers the draft's severity", () => {
    expect(verifiedSeverity(draft, { verdict: "confirmed", correctedSeverity: "low" })).toBe("low");
    expect(verifiedSeverity({ ...draft, severity: "medium" }, { verdict: "confirmed", correctedSeverity: "critical" })).toBe("medium");
  });

  it("allows critical only for confirmed security or data-loss findings", () => {
    const critical = { severity: "critical" as const, category: "security" };
    expect(verifiedSeverity(critical, { verdict: "confirmed" })).toBe("critical");
    expect(verifiedSeverity({ ...critical, category: "data loss" }, { verdict: "confirmed" })).toBe("critical");
    expect(verifiedSeverity(critical, { verdict: "undetermined" })).toBe("high");
    expect(verifiedSeverity(critical, null)).toBe("high");
    expect(verifiedSeverity({ ...critical, category: "correctness" }, { verdict: "confirmed" })).toBe("high");
  });

  it("caps by category ceiling, with a default for unknown categories", () => {
    expect(verifiedSeverity({ severity: "high", category: "maintainability" }, { verdict: "confirmed" })).toBe("medium");
    expect(severityCeiling("something-new")).toBe("high");
    expect(severityCeiling("x", { categoryCeilings: {}, defaultCeiling: "low" })).toBe("low");
  });

  it("reads thresholds from the policy", () => {
    const strict: VerificationPolicy = { ...DEFAULT_VERIFICATION_POLICY, likelySeverityCap: "low", humanLookSeverities: ["critical"] };
    expect(verifiedSeverity(draft, { verdict: "undetermined" }, strict, true)).toBe("low");
    expect(decideVerification(draft, null, strict).disposition).toBe("drop");
  });
});

describe("isLikely", () => {
  it("is an undetermined verdict with every rubric answer yes", () => {
    expect(isLikely({ ...yes, verdict: "undetermined" })).toBe(true);
    expect(isLikely(yes)).toBe(false);
    expect(isLikely({ ...yes, verdict: "undetermined", actionable: false })).toBe(false);
    expect(isLikely(null)).toBe(false);
  });
});
