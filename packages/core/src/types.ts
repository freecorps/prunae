export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const VERDICTS = ["approve", "comment", "request_changes", "partial"] as const;
export type Verdict = (typeof VERDICTS)[number];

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

export const CRITIQUE_GRADES = ["proven", "likely", "unverified", "dismissed"] as const;
export type CritiqueGrade = (typeof CRITIQUE_GRADES)[number];

export const FINDING_STATUSES = ["draft", "posted", "resolved", "dismissed"] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];

export interface DiffLine {
  kind: "context" | "add" | "del";
  content: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

export interface DiffFile {
  oldPath: string;
  newPath: string;
  status: "added" | "modified" | "deleted" | "renamed";
  isBinary: boolean;
  /** The base version is a symbolic link, so its text is the path it points to. */
  baseIsSymlink?: true;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
}

export interface TokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  /** Additional input-token equivalents for cache writes, used only for pricing. */
  cacheWritePremiumTokens?: number;
  outputTokens: number;
  reasoningTokens: number;
}

export interface ModelPricing {
  inputUsdPerMillion: number;
  cachedInputUsdPerMillion: number;
  outputUsdPerMillion: number;
  /** Optional plan credit multiplier (e.g. OpenDesign Cloud 0.27x / 0.5x / 1x). */
  planMultiplier?: number;
}

export interface UsageEstimate {
  usd: number;
  planCredits: number;
}
