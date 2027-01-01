import {
  ACTIVE_STATUSES,
  SEVERITIES,
  type CodeSnippet,
  type FindingRow,
  type ReviewDetail,
  type ReviewRow,
  type ReviewStatus,
  type ReviewTrigger,
  type Severity,
  type Verdict,
} from "./types";

/* -------------------------------------------------------------------------------------------------------------------
 * Labels
 * ----------------------------------------------------------------------------------------------------------------- */

export const VERDICT_LABEL: Record<Verdict, string> = {
  approve: "Approved",
  comment: "Commented",
  request_changes: "Changes requested",
  partial: "Partial",
};

export const STATUS_LABEL: Record<ReviewStatus, string> = {
  queued: "Queued",
  preparing: "Preparing",
  reviewing: "Reviewing",
  critiquing: "Critiquing",
  publishing: "Publishing",
  completed: "Completed",
  failed: "Failed",
  canceled: "Canceled",
};

export const TRIGGER_LABEL: Record<ReviewTrigger, string> = {
  opened: "opened",
  synchronize: "synchronize",
  manual: "manual",
  mention: "mention",
};

export const SEVERITY_LABEL: Record<Severity, string> = {
  critical: "Critical",
  high: "High",
  medium: "Medium",
  low: "Low",
  info: "Info",
};

export function isRunning(status: ReviewStatus): boolean {
  return ACTIVE_STATUSES.includes(status);
}

/* -------------------------------------------------------------------------------------------------------------------
 * Filters
 * ----------------------------------------------------------------------------------------------------------------- */

export const REVIEW_FILTERS = [
  { id: "all", label: "All" },
  { id: "running", label: "Running" },
  { id: "request_changes", label: "Changes requested" },
  { id: "partial", label: "Partial" },
  { id: "approve", label: "No issues" },
] as const;

export type ReviewFilter = (typeof REVIEW_FILTERS)[number]["id"];

export function matchesFilter(review: ReviewRow, filter: ReviewFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "running":
      return isRunning(review.status);
    default:
      return review.verdict === filter;
  }
}

/* -------------------------------------------------------------------------------------------------------------------
 * Numbers
 * ----------------------------------------------------------------------------------------------------------------- */

/** `48s`, `2m 14s`, `1h 03m`. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** `$0.04 · 0.011 cr` */
export function formatCost(usd: number, credits: number): string {
  return `$${usd.toFixed(2)} · ${credits.toFixed(3)} cr`;
}

const INTEGER = new Intl.NumberFormat("en-US");

export function formatInt(value: number): string {
  return INTEGER.format(value);
}

/** `just now`, `4m ago`, `3h ago`, `2d ago`. */
export function formatAgo(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

export function reviewDurationMs(review: ReviewRow, now: number): number {
  return (review.completedAt ?? now) - review.startedAt;
}

export function coverageRatio(review: ReviewRow): number {
  if (review.filesChanged <= 0) return 0;
  return Math.min(1, review.filesReviewed / review.filesChanged);
}

/* -------------------------------------------------------------------------------------------------------------------
 * Pipeline stages
 * ----------------------------------------------------------------------------------------------------------------- */

export type StageId = "prepare" | "parts" | "critique" | "publish";
export type StageState = "pending" | "active" | "done" | "failed";

export const STAGES: readonly { id: StageId; label: string }[] = [
  { id: "prepare", label: "Prepare" },
  { id: "parts", label: "Parts" },
  { id: "critique", label: "Critique" },
  { id: "publish", label: "Publish" },
];

const STAGE_OF_STATUS: Partial<Record<ReviewStatus, number>> = {
  queued: -1,
  preparing: 0,
  reviewing: 1,
  critiquing: 2,
  publishing: 3,
  completed: 4,
};

/** Where the review stands in `prepare → parts → critique → publish`. */
export function stageStates(detail: Pick<ReviewDetail, "review" | "parts">): Record<StageId, StageState> {
  const { review, parts } = detail;
  let current = STAGE_OF_STATUS[review.status];
  let failedAt: number | null = null;
  if (current === undefined) {
    // failed / canceled: stop at the first stage that did not finish.
    const partsDone = parts.length > 0 && parts.every((p) => p.status === "completed" || p.status === "degraded");
    failedAt = parts.length === 0 ? 0 : partsDone ? 2 : 1;
    current = failedAt;
  }
  const result = {} as Record<StageId, StageState>;
  STAGES.forEach((stage, index) => {
    if (failedAt !== null && index === failedAt) result[stage.id] = "failed";
    else if (index < current) result[stage.id] = "done";
    else if (index === current && failedAt === null) result[stage.id] = "active";
    else result[stage.id] = "pending";
  });
  return result;
}

/* -------------------------------------------------------------------------------------------------------------------
 * Findings
 * ----------------------------------------------------------------------------------------------------------------- */

export interface FindingGroup {
  /** The finding shown; the rest of its `groupKey` are listed as "Also at". */
  primary: FindingRow;
  also: FindingRow[];
}

const strongestFirst = (a: FindingRow, b: FindingRow) =>
  SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || b.confidence - a.confidence;

/** Findings by severity (most severe first), duplicates of one issue folded under their strongest location. */
export function groupFindings(findings: readonly FindingRow[]): { severity: Severity; groups: FindingGroup[] }[] {
  // Drafts the critique dropped never reach the PR; findings a person dismissed stay listed, muted.
  const visible = findings.filter((f) => f.critiqueGrade !== "dismissed").sort(strongestFirst);
  const byKey = new Map<string, FindingGroup>();
  const groups: FindingGroup[] = [];
  for (const finding of visible) {
    const key = finding.groupKey;
    const existing = key ? byKey.get(key) : undefined;
    if (existing) {
      existing.also.push(finding);
      continue;
    }
    const group: FindingGroup = { primary: finding, also: [] };
    if (key) byKey.set(key, group);
    groups.push(group);
  }
  return SEVERITIES.map((severity) => ({
    severity,
    groups: groups
      .filter((g) => g.primary.severity === severity)
      .sort((a, b) => a.primary.path.localeCompare(b.primary.path) || a.primary.line - b.primary.line),
  })).filter((section) => section.groups.length > 0);
}

/* -------------------------------------------------------------------------------------------------------------------
 * Coverage: what a review may claim about the diff
 * ----------------------------------------------------------------------------------------------------------------- */

/** Why the review left work out, or `null` when every stage finished with every part. */
export function unfinishedReason({ review, parts }: Pick<ReviewDetail, "review" | "parts">): string | null {
  if (review.status === "failed") return "The review failed before every stage finished.";
  if (review.status === "canceled") return "The review was canceled before every stage finished.";
  const failed = parts.filter((p) => p.status === "failed").length;
  if (failed > 0) return `${failed} of ${parts.length} parts failed.`;
  return review.verdict === "partial" ? "The review is partial: it did not cover the whole diff." : null;
}

/** What an empty findings list means for this review. */
export function noFindingsLabel(detail: Pick<ReviewDetail, "review" | "parts">): string {
  const { review } = detail;
  if (isRunning(review.status)) return "Findings appear here once the critique grades the drafts.";
  const covered = `${formatInt(review.filesReviewed)} of ${formatInt(review.filesChanged)} files reviewed`;
  const unfinished = unfinishedReason(detail);
  if (unfinished) return `No findings to show. ${unfinished} ${covered}.`;
  if (review.filesReviewed < review.filesChanged) return `No findings in the ${covered}.`;
  return "No findings: nothing in this diff was worth a comment.";
}

export interface DropExplanation {
  label: string;
  reason?: string;
  /** The `path:line` locations behind the drop. */
  lines: string[];
}

/** Why a draft was dropped (`critiqueGrade: "dismissed"`), with the verifier's reason and lines when they argue for it. */
export function dropExplanation({ verifier }: Pick<FindingRow, "verifier">): DropExplanation {
  if (!verifier) return { label: "No reason recorded", lines: [] };
  const evidence = { lines: verifier.decidingLines, ...(verifier.reason ? { reason: verifier.reason } : {}) };
  if (verifier.verdict === "refuted") return { label: "Refuted", ...evidence };
  if (verifier.verdict === "confirmed" && !verifier.reachable) return { label: "Not reachable", ...evidence };
  if (verifier.verdict === "confirmed" && !verifier.actionable) return { label: "Not actionable", ...evidence };
  // Any other verdict keeps a draft from being graded `dismissed`, so the file check overruled it. The
  // verifier's reason and lines did not decide this drop (they may argue the opposite) and are left out.
  return { label: "The file it calls missing exists", lines: [] };
}

export function findingLocation(finding: Pick<FindingRow, "path" | "line" | "endLine">): string {
  return finding.endLine && finding.endLine !== finding.line
    ? `${finding.path}:${finding.line}–${finding.endLine}`
    : `${finding.path}:${finding.line}`;
}

export function githubPullUrl(review: Pick<ReviewRow, "repoFullName" | "prNumber">): string {
  return `https://github.com/${review.repoFullName}/pull/${review.prNumber}`;
}

export function githubCommentUrl(review: Pick<ReviewRow, "repoFullName" | "prNumber">, commentId: number): string {
  return `${githubPullUrl(review)}#discussion_r${commentId}`;
}

/* -------------------------------------------------------------------------------------------------------------------
 * Status glyph
 * ----------------------------------------------------------------------------------------------------------------- */

export type ReviewState = Pick<ReviewRow, "status" | "verdict" | "approvalWithheld">;

export type ReviewGlyphKind =
  | "running"
  | "approved"
  | "clean"
  | "changes"
  | "partial"
  | "commented"
  | "failed"
  | "canceled"
  | "queued";

/** Which glyph a review shows: the live state while running, the verdict once published, else its terminal state. */
export function reviewGlyphKind(review: ReviewState): ReviewGlyphKind {
  if (review.status === "queued") return "queued";
  if (isRunning(review.status)) return "running";
  if (review.status === "failed") return "failed";
  if (review.status === "canceled") return "canceled";
  switch (review.verdict) {
    case "approve":
      return review.approvalWithheld ? "clean" : "approved";
    case "request_changes":
      return "changes";
    case "partial":
      return "partial";
    default:
      return "commented";
  }
}

export function reviewStateLabel(review: ReviewState): string {
  if (isRunning(review.status) || !review.verdict) return STATUS_LABEL[review.status];
  if (review.verdict === "approve" && review.approvalWithheld) return "No issues found";
  return VERDICT_LABEL[review.verdict];
}

/* -------------------------------------------------------------------------------------------------------------------
 * Compact list formatting
 * ----------------------------------------------------------------------------------------------------------------- */

/** `now`, `5m`, `2h`, `3d`, `6w`: the age column of a dense list. */
export function formatAgeShort(at: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return days < 14 ? `${days}d` : `${Math.floor(days / 7)}w`;
}

/** USD only (`$0.04`); plan credits live in the tooltip and the detail. */
export function formatUsd(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

/** `freecorps/prunae` → `prunae`. */
export function repoShortName(fullName: string): string {
  return fullName.split("/").pop() ?? fullName;
}

/** The pipeline needs attention: a part fell back or was left out, or the review failed. */
export function pipelineNeedsAttention(detail: Pick<ReviewDetail, "review" | "parts">): boolean {
  return detail.review.status === "failed" || detail.parts.some((p) => p.degraded || p.status === "failed");
}

/* -------------------------------------------------------------------------------------------------------------------
 * Detail tabs
 * ----------------------------------------------------------------------------------------------------------------- */

export type DetailTab = "findings" | "pipeline" | "diagnostics";

/** The tab a review opens on when the person has not picked one: findings, unless there is nothing to read yet. */
export function defaultDetailTab(detail: ReviewDetail | null | undefined): DetailTab {
  if (!detail) return "findings";
  const visibleFindings = detail.findings.filter((f) => f.critiqueGrade !== "dismissed").length;
  return isRunning(detail.review.status) && visibleFindings === 0 ? "pipeline" : "findings";
}

const LANGUAGES: Readonly<Record<string, NonNullable<CodeSnippet["language"]>>> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  jsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  go: "go",
  json: "json",
};

/** Highlighter grammar of a path, when the dashboard ships one. */
export function languageOf(path: string): CodeSnippet["language"] {
  return LANGUAGES[path.slice(path.lastIndexOf(".") + 1).toLowerCase()];
}
