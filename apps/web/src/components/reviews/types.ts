import type { ProfileLayer } from "@freecorps/prunae-core/profile";

/**
 * Web-side shapes of a review as the dashboard renders it. Mirrors the tenant tables in `apps/api/ember/schema.ts`
 * (`repositories`, `reviews`, `reviewParts`, `findings`) with ids as strings, plus a few read-only extras the trace
 * carries (lookups per part, code snippets, skip reasons) that live data may not have yet: every extra is optional.
 */

export const REVIEW_STATUSES = [
  "queued",
  "preparing",
  "reviewing",
  "critiquing",
  "publishing",
  "completed",
  "failed",
  "canceled",
] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export type Verdict = "approve" | "comment" | "request_changes" | "partial";
export type ReviewTrigger = "opened" | "synchronize" | "manual" | "mention";
export type Severity = "critical" | "high" | "medium" | "low" | "info";
export type CritiqueGrade = "proven" | "likely" | "unverified" | "dismissed";
export type FindingStatus = "draft" | "posted" | "resolved" | "dismissed";
export type PartStatus = "pending" | "running" | "completed" | "degraded" | "failed";
export type FindingFeedback = "helpful" | "dismiss";

export const SEVERITIES: readonly Severity[] = ["critical", "high", "medium", "low", "info"];

/** Reviews still in flight (the API's `ACTIVE_REVIEW_STATUSES`). */
export const ACTIVE_STATUSES: readonly ReviewStatus[] = [
  "queued",
  "preparing",
  "reviewing",
  "critiquing",
  "publishing",
];

export interface RepositoryRow {
  id: string;
  githubRepoId: number;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  enabled: boolean;
  autoReview: boolean;
  /** Legacy mirror of the repository layer's budget (300 when the repository inherits). */
  timeBudgetSeconds: number;
  /** Review-profile overrides of this repository (legacy columns folded in). */
  reviewLayer: ProfileLayer;
  updatedAt: number;
}

export interface TokenTotals {
  input: number;
  cached: number;
  output: number;
  reasoning: number;
}

export interface ReviewRow {
  id: string;
  repoId: string;
  repoFullName: string;
  prNumber: number;
  prTitle: string;
  prAuthor: string;
  headSha: string;
  trigger: ReviewTrigger;
  status: ReviewStatus;
  verdict?: Verdict;
  /** Clean (`approve`), but on GitHub it is only a comment: a draft, checks that did not pass, a refused review. */
  approvalWithheld?: boolean;
  filesChanged: number;
  filesReviewed: number;
  filesSkipped: number;
  findingsPosted: number;
  tokens: TokenTotals;
  estimatedUsd: number;
  estimatedPlanCredits: number;
  startedAt: number;
  completedAt?: number;
  error?: string;
  r2TraceKey?: string;
  githubReviewId?: number;
}

/** A deterministic lookup run between a part's two turns. */
export interface PartLookup {
  tool: "read_file" | "find_usages";
  target: string;
}

export interface ReviewPartRow {
  id: string;
  partIndex: number;
  files: string[];
  status: PartStatus;
  hedged: boolean;
  degraded: boolean;
  lookupCalls: number;
  findingsDrafted: number;
  durationMs?: number;
  error?: string;
  lookups?: PartLookup[];
}

export interface CodeSnippet {
  code: string;
  /** Absent: shown without highlighting. */
  language?: "typescript" | "tsx" | "javascript" | "go" | "json" | "diff";
  startLine: number;
}

/** The verifier's answer on a draft (the part of the row's `verifier` the dashboard explains). */
export interface FindingVerifier {
  verdict: "confirmed" | "refuted" | "undetermined";
  reachable: boolean;
  actionable: boolean;
  /** `path:line` locations that decided the verdict. */
  decidingLines: string[];
  reason?: string;
}

export interface FindingRow {
  id: string;
  path: string;
  line: number;
  endLine?: number;
  severity: Severity;
  category: string;
  confidence: number;
  title: string;
  body: string;
  suggestion?: string;
  snippet?: CodeSnippet;
  groupKey?: string;
  critiqueGrade?: CritiqueGrade;
  /** Absent on rows from before the per-finding verifier and on deterministic findings. */
  verifier?: FindingVerifier;
  status: FindingStatus;
  publication?: "inline" | "summary" | "unknown";
  feedback?: "helpful" | "dismiss";
  githubCommentId?: number;
}

export interface SkippedFile {
  path: string;
  reason: string;
}

/** A stage that ran out of budget or room and left work out (`stage_left_out`). */
export interface StageNotice {
  stage: "prepare" | "parts" | "critique" | "publish";
  message: string;
}

export interface ReviewDiagnostics {
  skipped: SkippedFile[];
  notices: StageNotice[];
}

/** Something other repositories import that the pull request takes away. */
export interface PackageBreakRow {
  index: number;
  kind: "package" | "entry" | "name";
  package: string;
  subpath?: string;
  name?: string;
  /** `false`: it may still be there, somewhere Prunae cannot read. */
  certain: boolean;
  /** Where it was, at `baseSha`. */
  path: string;
  line: number;
  repositories: number;
  uses: number;
}

/** Where it is used, in the repositories the reader can open on GitHub. */
export interface PackageLocations {
  /** Affected repositories left out. */
  hidden: number;
  repositories: {
    fullName: string;
    sha: string;
    breaks: { index: number; uses: { path: string; line: number; range: string }[]; more: number }[];
  }[];
}

/** A function at the review's head. */
export interface FunctionPlace {
  name: string;
  path: string;
  line: number;
  endLine: number;
}

export interface ReviewDetail {
  packages?: {
    status: "pending" | "checked" | "unavailable";
    breaks: PackageBreakRow[];
    more: number;
    /** Repositories without an index to compare with. */
    unread: number;
    baseSha?: string;
  };
  /** Functions the pull request adds that the repository already has. */
  repeats?: {
    status: "pending" | "checked" | "unavailable";
    repeats: { added: FunctionPlace; existing: FunctionPlace; reason: string }[];
    /** Similar pairs nobody settled. */
    unsettled: number;
  };
  intent?: {
    id: string;
    issue: number;
    line: number;
    text: string;
    status: "met" | "contradicted" | "inconclusive";
    path?: string;
    codeLine?: number;
  }[];
  regressions?: {
    /** The memories could not be compared with the pull request. */
    unavailable: boolean;
    /** The comparison has not finished yet. */
    pending?: boolean;
    checks: {
      id: string;
      status: "alert" | "inconclusive";
      path: string;
      line: number;
      reason?: string;
      condition: string;
      prNumber: number;
      fixSha: string;
      fixKind: "revert" | "fix";
    }[];
  };
  ci?: {
    runId: number;
    attempt: number;
    testFile?: string;
    jobId?: number;
    step?: number;
    state: "completed" | "partial" | "unavailable";
    kind: "compiler" | "test" | "infrastructure" | "job";
    location?: { path: string; line: number };
  }[];
  review: ReviewRow;
  parts: ReviewPartRow[];
  findings: FindingRow[];
  diagnostics: ReviewDiagnostics;
}
