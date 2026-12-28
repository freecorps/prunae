import type { Severity } from "./types.ts";

/** Lifecycle of a review of local changes. */
export const LOCAL_REVIEW_STATUSES = ["receiving", "queued", "running", "completed", "failed", "canceled"] as const;
export type LocalReviewStatus = (typeof LOCAL_REVIEW_STATUSES)[number];

export interface LocalReviewFinding {
  path: string;
  /** Line in the changed file. */
  line: number;
  endLine?: number;
  severity: Severity;
  category: string;
  title: string;
  body: string;
  suggestion?: string;
}

/** What a completed review of local changes answers. */
export interface LocalReviewResult {
  version: 1;
  /** `partial`: something was not read or not settled, so an empty list of findings is not a clean bill. */
  coverage: "complete" | "partial";
  baseSha: string;
  /** SHA-256 of the reviewed diff. */
  diffHash: string;
  findings: LocalReviewFinding[];
  /** Serious suspicions nobody could confirm or refute. */
  needsHumanLook: LocalReviewFinding[];
  /** Confirmed defects these changes did not introduce. */
  preExisting: LocalReviewFinding[];
  filesChanged: number;
  filesReviewed: number;
  /** Left out on purpose. */
  skipped: { path: string; reason: string }[];
  /** Should have been reviewed and were not. */
  notReviewed: string[];
  limitations: string[];
}
