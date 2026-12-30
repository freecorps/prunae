/**
 * Typed models for the GitHub REST/GraphQL client (`./client.ts`).
 *
 * GitHub's snake_case JSON is mapped to these camelCase shapes at the client boundary, so callers never touch
 * unvalidated response bodies. Nullable GitHub fields are typed `T | null` rather than optional.
 */

// ---------------------------------------------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------------------------------------------

export interface GitHubActor {
  login: string;
  /** `User`, `Bot`, `Organization`, `Mannequin`, … */
  type: string;
}

export type PullRequestState = "open" | "closed";

export interface PullRequestRef {
  ref: string;
  sha: string;
  /** `owner/repo`, or `null` when the fork was deleted. */
  repoFullName: string | null;
}

export interface PullRequest {
  id: number;
  nodeId: string;
  number: number;
  title: string;
  body: string | null;
  state: PullRequestState;
  draft: boolean;
  merged: boolean;
  htmlUrl: string;
  author: GitHubActor | null;
  base: PullRequestRef;
  head: PullRequestRef;
  labels: string[];
  additions: number;
  deletions: number;
  changedFiles: number;
  commits: number;
  createdAt: string;
  updatedAt: string;
}

export type PullRequestFileStatus =
  | "added"
  | "removed"
  | "modified"
  | "renamed"
  | "copied"
  | "changed"
  | "unchanged";

export interface PullRequestFile {
  filename: string;
  /** Set for renames/copies. */
  previousFilename: string | null;
  status: PullRequestFileStatus;
  additions: number;
  deletions: number;
  changes: number;
  /** Blob SHA of the file at head; `null` for some removals/submodules. */
  sha: string | null;
  /** Unified diff hunk text; `null` for binary or oversized files. */
  patch: string | null;
}

export interface CommitSummary {
  sha: string;
  message: string;
  authorName: string | null;
  authorLogin: string | null;
  authoredAt: string | null;
  parents: string[];
}

export type CompareStatus = "ahead" | "behind" | "identical" | "diverged";

export interface CommitComparison {
  status: CompareStatus;
  aheadBy: number;
  behindBy: number;
  totalCommits: number;
  mergeBaseSha: string;
  commits: CommitSummary[];
  files: PullRequestFile[];
}

// ---------------------------------------------------------------------------------------------------------------
// Repository contents
// ---------------------------------------------------------------------------------------------------------------

interface RepoFileBase {
  path: string;
  /** Blob SHA. */
  sha: string;
  /** Size in bytes as reported by GitHub. */
  size: number;
}

export interface RepoTextFile extends RepoFileBase {
  kind: "text";
  text: string;
  /** The file starts with a UTF-8 byte order mark, which `text` leaves out. */
  bom?: true;
}

export interface RepoBinaryFile extends RepoFileBase {
  kind: "binary";
  bytes: Uint8Array;
}

/** The file exists but is larger than the configured limit; its content was not downloaded. */
export interface RepoOversizedFile extends RepoFileBase {
  kind: "too_large";
}

/** The path resolved to a directory, symlink or submodule instead of a regular file. */
export interface RepoNonFile {
  kind: "not_file";
  path: string;
  type: "dir" | "symlink" | "submodule" | "unknown";
}

export type RepoFileContent = RepoTextFile | RepoBinaryFile | RepoOversizedFile | RepoNonFile;

export type TreeEntryType = "blob" | "tree" | "commit";

export interface TreeEntry {
  path: string;
  mode: string;
  type: TreeEntryType;
  sha: string;
  /** Present for blobs only. */
  size: number | null;
}

export interface RepoTree {
  sha: string;
  /** `true` when GitHub cut the recursive listing short (> 100k entries / 7 MB). */
  truncated: boolean;
  entries: TreeEntry[];
}

// ---------------------------------------------------------------------------------------------------------------
// Comments, reviews, threads
// ---------------------------------------------------------------------------------------------------------------

export interface IssueComment {
  id: number;
  nodeId: string;
  body: string;
  author: GitHubActor | null;
  htmlUrl: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReviewComment {
  id: number;
  nodeId: string;
  body: string;
  path: string;
  inReplyToId: number | null;
  author: GitHubActor | null;
  htmlUrl: string;
  createdAt: string;
}

/**
 * An inline review comment from the PR-wide listing (`GET /pulls/{n}/comments`). `line` is `null` once the comment is
 * outdated: the code under it changed in a later push.
 */
export interface PullRequestComment extends ReviewComment {
  line: number | null;
  originalLine: number | null;
  commitId: string | null;
  originalCommitId: string | null;
}

export type ReviewEvent = "APPROVE" | "COMMENT" | "REQUEST_CHANGES";
export type DiffSide = "LEFT" | "RIGHT";

export interface ReviewInlineComment {
  path: string;
  body: string;
  /** Last line of the commented range, in the file at `side`. */
  line: number;
  /** Defaults to `"RIGHT"` (the PR head). */
  side?: DiffSide;
  /** First line of a multi-line range; must be lower than `line`. */
  startLine?: number;
  /** Defaults to `side`. Only sent together with `startLine`. */
  startSide?: DiffSide;
}

export interface SubmitReviewInput {
  event: ReviewEvent;
  body?: string;
  /** Head SHA the review applies to; strongly recommended so comments are not placed on a newer push. */
  commitId?: string;
  comments?: ReviewInlineComment[];
}

export interface PullRequestReview {
  id: number;
  nodeId: string;
  state: string;
  body: string | null;
  commitId: string | null;
  htmlUrl: string;
  submittedAt: string | null;
}

export interface ReviewThreadComment {
  /** GraphQL node ID. */
  id: string;
  /** REST ID, usable with `replyToReviewComment` and reactions. */
  databaseId: number | null;
  body: string;
  authorLogin: string | null;
  /** GraphQL `__typename` of the author (`User`, `Bot`, …). */
  authorType: string | null;
  createdAt: string;
  url: string;
  replyToDatabaseId: number | null;
}

export interface ReviewThread {
  /** GraphQL node ID, used by `resolveReviewThread` / `unresolveReviewThread`. */
  id: string;
  path: string;
  line: number | null;
  startLine: number | null;
  originalLine: number | null;
  originalStartLine: number | null;
  diffSide: DiffSide;
  isResolved: boolean;
  isOutdated: boolean;
  resolvedByLogin: string | null;
  /** First comment is the thread root; the rest are replies in order. */
  comments: ReviewThreadComment[];
}

export interface ReviewThreadState {
  id: string;
  isResolved: boolean;
}

// ---------------------------------------------------------------------------------------------------------------
// Check runs
// ---------------------------------------------------------------------------------------------------------------

export type CheckRunStatus = "queued" | "in_progress" | "completed";

export type CheckRunConclusion =
  | "success"
  | "failure"
  | "neutral"
  | "cancelled"
  | "skipped"
  | "timed_out"
  | "action_required";

export type CheckAnnotationLevel = "notice" | "warning" | "failure";

export interface CheckRunAnnotation {
  path: string;
  startLine: number;
  endLine: number;
  /** Only sent when `startLine === endLine` (GitHub rejects columns on multi-line annotations). */
  startColumn?: number;
  endColumn?: number;
  annotationLevel: CheckAnnotationLevel;
  message: string;
  title?: string;
  rawDetails?: string;
}

export interface CheckRunOutput {
  title: string;
  summary: string;
  text?: string;
  /** Any number; the client sends them in batches of 50 (GitHub's per-request limit). */
  annotations?: CheckRunAnnotation[];
}

export interface CheckRunAction {
  label: string;
  description: string;
  identifier: string;
}

export interface CreateCheckRunInput {
  /** Defaults to `prunae/review`. */
  name?: string;
  headSha: string;
  status?: CheckRunStatus;
  conclusion?: CheckRunConclusion;
  detailsUrl?: string;
  externalId?: string;
  /** ISO 8601 timestamps. */
  startedAt?: string;
  completedAt?: string;
  output?: CheckRunOutput;
  actions?: CheckRunAction[];
}

export type UpdateCheckRunInput = Partial<Omit<CreateCheckRunInput, "headSha">>;

export interface CheckRun {
  id: number;
  name: string;
  headSha: string;
  status: string;
  conclusion: string | null;
  htmlUrl: string | null;
  detailsUrl: string | null;
}

// ---------------------------------------------------------------------------------------------------------------
// Reactions
// ---------------------------------------------------------------------------------------------------------------

export type ReactionContent = "+1" | "-1" | "laugh" | "confused" | "heart" | "hooray" | "rocket" | "eyes";

export type ReactionTarget =
  | { kind: "issue_comment"; id: number }
  | { kind: "review_comment"; id: number }
  /** `id` is the issue / pull request number. */
  | { kind: "issue"; id: number };

export interface Reaction {
  id: number;
  content: ReactionContent;
  /** `false` when the same reaction already existed (GitHub answered 200 instead of 201). */
  created: boolean;
}
