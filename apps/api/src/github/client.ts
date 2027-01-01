/**
 * Typed GitHub REST + GraphQL client for Prunae, safe for Cloudflare `workerd` (`fetch`, `atob`, `TextDecoder`;
 * no `node:*` imports).
 *
 * - Authenticates as a GitHub App installation through {@link GitHubAppAuth.withInstallationToken} (a 401
 *   invalidates the cached token and retries once), or with a static token.
 * - Retries primary/secondary rate limits (403/429) honoring `Retry-After` and `x-ratelimit-reset`, transient 5xx
 *   and network errors on idempotent requests, all bounded by `maxRetries` and `maxRetryWaitMs`. Anything longer
 *   surfaces as a {@link GitHubApiError} with `retryAfterMs` so a durable Workflow can reschedule instead of sleeping.
 * - Every HTTP attempt can be wrapped by a `limiter` (e.g. a `githubPool` workpool slot); backoff sleeps happen
 *   outside the limiter so waiting never holds a slot.
 * - Error messages are redacted and never contain tokens.
 */

import { looksLikeCredential, redactBearer, redactPem } from "@freecorps/prunae-core";
import {
  GITHUB_API_BASE_URL,
  GITHUB_API_VERSION,
  GITHUB_USER_AGENT,
  GitHubAuthError,
  type Clock,
  type FetchLike,
  type InstallationId,
} from "./auth.ts";
import type {
  CheckRun,
  CheckRunAnnotation,
  CheckRunOutput,
  CommitComparison,
  CommitSummary,
  CompareStatus,
  CreateCheckRunInput,
  DiffSide,
  GitHubActor,
  IssueComment,
  PullRequest,
  PullRequestFile,
  PullRequestFileStatus,
  PullRequestRef,
  PullRequestReview,
  Reaction,
  ReactionContent,
  ReactionTarget,
  RepoFileContent,
  RepoTree,
  PullRequestComment,
  ReviewComment,
  ReviewThread,
  ReviewThreadComment,
  ReviewThreadState,
  SubmitReviewInput,
  TreeEntry,
  TreeEntryType,
  UpdateCheckRunInput,
} from "./types.ts";

export type * from "./types.ts";

export const PRUNAE_CHECK_RUN_NAME = "prunae/review";
export const DIFF_MEDIA_TYPE = "application/vnd.github.v3.diff";
/** GitHub lists at most this many files of a comparison. */
export const COMPARE_MAX_FILES = 300;
export const JSON_MEDIA_TYPE = "application/vnd.github+json";

/** GitHub accepts at most 50 annotations per check-run create/update request. */
export const CHECK_RUN_ANNOTATIONS_PER_REQUEST = 50;
/** GitHub rejects check-run `output.summary` / `output.text` longer than this many characters. */
export const CHECK_RUN_TEXT_LIMIT = 65_535;

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_MAX_RETRY_WAIT_MS = 60_000;
const DEFAULT_MAX_PAGES = 50;
const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
/** Added to `x-ratelimit-reset` waits to absorb clock skew. */
const RATE_LIMIT_RESET_SKEW_MS = 1_000;
/** GitHub asks clients to wait at least a minute after a secondary rate limit that carries no headers. */
const SECONDARY_RATE_LIMIT_BASE_WAIT_MS = 60_000;
const TRANSIENT_BASE_WAIT_MS = 1_000;
const PAGE_SIZE = 100;

// ---------------------------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------------------------

export type GitHubApiErrorCode =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "validation_failed"
  | "diff_too_large"
  | "rate_limited"
  | "secondary_rate_limited"
  | "server_error"
  | "network_error"
  | "graphql_error"
  | "invalid_response"
  | "invalid_request"
  | "http_error";

export interface GitHubApiErrorInit {
  message: string;
  /** HTTP status; `0` for network errors and requests rejected before sending. */
  status: number;
  code: GitHubApiErrorCode;
  retryAfterMs?: number | null;
  requestId?: string | null;
  method?: string | null;
  path?: string | null;
}

/** How much of a CI job log is kept, from its end. */
export const JOB_LOG_TAIL_BYTES = 512 * 1024;

export class GitHubApiError extends Error {
  readonly status: number;
  readonly code: GitHubApiErrorCode;
  /** How long GitHub asked us to wait before retrying, when known. */
  readonly retryAfterMs: number | null;
  /** `x-github-request-id`, for support tickets. */
  readonly requestId: string | null;
  readonly method: string | null;
  /** Request path relative to the API base (no host, no credentials). */
  readonly path: string | null;

  constructor(init: GitHubApiErrorInit) {
    super(redactSecrets(init.message));
    this.name = "GitHubApiError";
    this.status = init.status;
    this.code = init.code;
    this.retryAfterMs = init.retryAfterMs ?? null;
    this.requestId = init.requestId ?? null;
    this.method = init.method ?? null;
    this.path = init.path ?? null;
  }

  get isRateLimit(): boolean {
    return this.code === "rate_limited" || this.code === "secondary_rate_limited";
  }
}

/** GitHub was overloaded, rate limited or unreachable: the failure says nothing about our access. */
export function isTransientGitHubError(error: unknown): boolean {
  if (error instanceof GitHubAuthError) return error.status === 0 || error.status === 429 || (error.status ?? 0) >= 500;
  return error instanceof GitHubApiError && (error.isRateLimit || error.code === "server_error" || error.code === "network_error");
}

/** Removes anything resembling a credential from text that may end up in an error message or log. */
export function redactSecrets(text: string): string {
  return redactBearer(redactPem(text).text, "[REDACTED]")
    .replace(/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]+/g, "[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*/g, "[REDACTED]")
    .replace(/\b(token[ \t]+)([A-Za-z0-9._~+/=-]{8,})/gi, (match, name: string, value: string) => (looksLikeCredential(value) ? `${name}[REDACTED]` : match));
}

// ---------------------------------------------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------------------------------------------

/** The part of `GitHubAppAuth` the client needs (structural, so tests can stub it). */
export interface InstallationTokenProvider {
  withInstallationToken(
    installationId: InstallationId,
    request: (token: string) => Promise<Response>,
  ): Promise<Response>;
}

export type GitHubClientAuth =
  | { app: InstallationTokenProvider; installationId: InstallationId }
  | { token: string };

/** Check conclusions that satisfy a required check on GitHub: a job skipped by its own `if:` does not block a merge. */
const PASSING_CONCLUSIONS: ReadonlySet<unknown> = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);

/** Whether Prunae may approve a revision now: `pending` when only required checks still run, `blocked` for any other reason. */
export type ApprovalState = "ready" | "pending" | "blocked";

/** Wraps one HTTP attempt, e.g. to acquire a `githubPool` slot. */
export type RequestLimiter = <T>(task: () => Promise<T>) => Promise<T>;

export type Sleep = (ms: number) => Promise<void>;

export interface GitHubClientOptions {
  auth: GitHubClientAuth;
  fetch?: FetchLike;
  sleep?: Sleep;
  now?: Clock;
  /** Defaults to `https://api.github.com`. For GHES use `https://host/api/v3`. */
  apiBaseUrl?: string;
  /** Defaults to `{apiBaseUrl}/graphql` (or `https://host/api/graphql` for a GHES `/api/v3` base). */
  graphqlUrl?: string;
  /** Retries per request for rate limits, 5xx and network errors. Defaults to 3. */
  maxRetries?: number;
  /** A required wait longer than this throws `GitHubApiError` (with `retryAfterMs`) instead of sleeping. */
  maxRetryWaitMs?: number;
  /** Safety cap for auto-pagination. Defaults to 50 pages (5,000 items). */
  maxPages?: number;
  /** `getFileContent` returns `too_large` above this size. Defaults to 1 MiB. */
  maxFileBytes?: number;
  limiter?: RequestLimiter;
  userAgent?: string;
}

// ---------------------------------------------------------------------------------------------------------------
// JSON readers (validate GitHub responses without `any`)
// ---------------------------------------------------------------------------------------------------------------

export type JsonObject = { readonly [key: string]: unknown };

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(what: string): GitHubApiError {
  return new GitHubApiError({
    message: `GitHub returned an unexpected response (${what})`,
    status: 200,
    code: "invalid_response",
  });
}

function asObject(value: unknown, what: string): JsonObject {
  if (!isObject(value)) throw invalid(`${what} is not an object`);
  return value;
}

function asArray(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw invalid(`${what} is not an array`);
  return value;
}

function str(o: JsonObject, key: string): string {
  const value = o[key];
  if (typeof value !== "string") throw invalid(`field "${key}" is not a string`);
  return value;
}

function optStr(o: JsonObject, key: string): string | null {
  const value = o[key];
  return typeof value === "string" ? value : null;
}

function num(o: JsonObject, key: string): number {
  const value = o[key];
  if (typeof value !== "number" || !Number.isFinite(value)) throw invalid(`field "${key}" is not a number`);
  return value;
}

function optNum(o: JsonObject, key: string): number | null {
  const value = o[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function bool(o: JsonObject, key: string): boolean {
  return o[key] === true;
}

function optObj(o: JsonObject, key: string): JsonObject | null {
  const value = o[key];
  return isObject(value) ? value : null;
}

function readActor(value: unknown): GitHubActor | null {
  if (!isObject(value) || typeof value.login !== "string") return null;
  return { login: value.login, type: typeof value.type === "string" ? value.type : "User" };
}

function readRef(value: unknown, what: string): PullRequestRef {
  const o = asObject(value, what);
  const repo = optObj(o, "repo");
  return { ref: str(o, "ref"), sha: str(o, "sha"), repoFullName: repo ? optStr(repo, "full_name") : null };
}

function readPullRequest(value: unknown): PullRequest {
  const o = asObject(value, "pull request");
  const state = str(o, "state");
  const labels = Array.isArray(o.labels)
    ? o.labels.flatMap((label) => (isObject(label) && typeof label.name === "string" ? [label.name] : []))
    : [];
  return {
    id: num(o, "id"),
    nodeId: str(o, "node_id"),
    number: num(o, "number"),
    title: str(o, "title"),
    body: optStr(o, "body"),
    state: state === "closed" ? "closed" : "open",
    draft: bool(o, "draft"),
    merged: bool(o, "merged") || optStr(o, "merged_at") !== null,
    htmlUrl: str(o, "html_url"),
    author: readActor(o.user),
    base: readRef(o.base, "base"),
    head: readRef(o.head, "head"),
    labels,
    additions: optNum(o, "additions") ?? 0,
    deletions: optNum(o, "deletions") ?? 0,
    changedFiles: optNum(o, "changed_files") ?? 0,
    commits: optNum(o, "commits") ?? 0,
    createdAt: str(o, "created_at"),
    updatedAt: str(o, "updated_at"),
  };
}

const FILE_STATUSES: ReadonlySet<string> = new Set([
  "added",
  "removed",
  "modified",
  "renamed",
  "copied",
  "changed",
  "unchanged",
]);

function readFile(value: unknown): PullRequestFile {
  const o = asObject(value, "file");
  const status = str(o, "status");
  return {
    filename: str(o, "filename"),
    previousFilename: optStr(o, "previous_filename"),
    status: (FILE_STATUSES.has(status) ? status : "modified") as PullRequestFileStatus,
    additions: optNum(o, "additions") ?? 0,
    deletions: optNum(o, "deletions") ?? 0,
    changes: optNum(o, "changes") ?? 0,
    sha: optStr(o, "sha"),
    patch: optStr(o, "patch"),
  };
}

function readCommit(value: unknown): CommitSummary {
  const o = asObject(value, "commit");
  const commit = asObject(o.commit, "commit.commit");
  const author = optObj(commit, "author");
  const parents = Array.isArray(o.parents)
    ? o.parents.flatMap((parent) => (isObject(parent) && typeof parent.sha === "string" ? [parent.sha] : []))
    : [];
  return {
    sha: str(o, "sha"),
    message: str(commit, "message"),
    authorName: author ? optStr(author, "name") : null,
    authorLogin: readActor(o.author)?.login ?? null,
    authoredAt: author ? optStr(author, "date") : null,
    parents,
  };
}

function readIssueComment(value: unknown): IssueComment {
  const o = asObject(value, "issue comment");
  return {
    id: num(o, "id"),
    nodeId: str(o, "node_id"),
    body: optStr(o, "body") ?? "",
    author: readActor(o.user),
    htmlUrl: str(o, "html_url"),
    createdAt: str(o, "created_at"),
    updatedAt: str(o, "updated_at"),
  };
}

function readReviewComment(value: unknown): ReviewComment {
  const o = asObject(value, "review comment");
  return {
    id: num(o, "id"),
    nodeId: str(o, "node_id"),
    body: optStr(o, "body") ?? "",
    path: str(o, "path"),
    inReplyToId: optNum(o, "in_reply_to_id"),
    author: readActor(o.user),
    htmlUrl: str(o, "html_url"),
    createdAt: str(o, "created_at"),
  };
}

function readPullRequestComment(value: unknown): PullRequestComment {
  const o = asObject(value, "pull request comment");
  return {
    ...readReviewComment(o),
    line: optNum(o, "line"),
    originalLine: optNum(o, "original_line"),
    commitId: optStr(o, "commit_id"),
    originalCommitId: optStr(o, "original_commit_id"),
  };
}

function readReview(value: unknown): PullRequestReview {
  const o = asObject(value, "review");
  return {
    id: num(o, "id"),
    nodeId: str(o, "node_id"),
    state: str(o, "state"),
    body: optStr(o, "body"),
    commitId: optStr(o, "commit_id"),
    htmlUrl: str(o, "html_url"),
    submittedAt: optStr(o, "submitted_at"),
  };
}

function readCheckRun(value: unknown): CheckRun {
  const o = asObject(value, "check run");
  return {
    id: num(o, "id"),
    name: str(o, "name"),
    headSha: str(o, "head_sha"),
    status: str(o, "status"),
    conclusion: optStr(o, "conclusion"),
    htmlUrl: optStr(o, "html_url"),
    detailsUrl: optStr(o, "details_url"),
  };
}

const TREE_TYPES: ReadonlySet<string> = new Set(["blob", "tree", "commit"]);

function readTreeEntry(value: unknown): TreeEntry {
  const o = asObject(value, "tree entry");
  const type = str(o, "type");
  if (!TREE_TYPES.has(type)) throw invalid(`unknown tree entry type "${type}"`);
  return {
    path: str(o, "path"),
    mode: str(o, "mode"),
    type: type as TreeEntryType,
    sha: str(o, "sha"),
    size: optNum(o, "size"),
  };
}

function readDiffSide(value: unknown): DiffSide {
  return value === "LEFT" ? "LEFT" : "RIGHT";
}

function readThreadComment(value: unknown): ReviewThreadComment {
  const o = asObject(value, "review thread comment");
  const author = optObj(o, "author");
  const replyTo = optObj(o, "replyTo");
  return {
    id: str(o, "id"),
    databaseId: optNum(o, "databaseId"),
    body: optStr(o, "body") ?? "",
    authorLogin: author ? optStr(author, "login") : null,
    authorType: author ? optStr(author, "__typename") : null,
    createdAt: str(o, "createdAt"),
    url: optStr(o, "url") ?? "",
    replyToDatabaseId: replyTo ? optNum(replyTo, "databaseId") : null,
  };
}

interface Connection {
  nodes: unknown[];
  hasNextPage: boolean;
  endCursor: string | null;
}

function readConnection(value: unknown, what: string): Connection {
  const o = asObject(value, what);
  const pageInfo = asObject(o.pageInfo, `${what}.pageInfo`);
  return {
    nodes: asArray(o.nodes, `${what}.nodes`),
    hasNextPage: bool(pageInfo, "hasNextPage"),
    endCursor: optStr(pageInfo, "endCursor"),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------

/** Returns the `rel="next"` URL of a `Link` header, or `null`. */
export function parseNextLink(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(",")) {
    const match = /^\s*<([^>]+)>\s*;(.*)$/.exec(part);
    if (!match) continue;
    const rel = /\brel\s*=\s*"?([^";]+)"?/i.exec(match[2] ?? "");
    if (rel?.[1]?.trim().split(/\s+/).includes("next")) return match[1] ?? null;
  }
  return null;
}

/** Decodes standard (newline-wrapped) base64 into bytes. */
export function decodeBase64(base64: string): Uint8Array {
  const binary = atob(base64.replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Decodes UTF-8 text, or returns `null` for binary content (NUL bytes or invalid UTF-8). */
export function decodeUtf8Text(bytes: Uint8Array): string | null {
  const probe = Math.min(bytes.length, 8_000);
  for (let i = 0; i < probe; i += 1) {
    if (bytes[i] === 0) return null;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Wraps replacement code in a GitHub committable ```` ```suggestion ```` block, using a fence longer than any
 * backtick run inside the code.
 */
export function formatSuggestion(replacement: string): string {
  const longestRun = Math.max(0, ...Array.from(replacement.matchAll(/`+/g), (m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  const body = replacement.endsWith("\n") ? replacement : `${replacement}\n`;
  return `${fence}suggestion\n${body}${fence}`;
}

function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const marker = "\n\n… (truncated)";
  return text.slice(0, limit - marker.length) + marker;
}

function seg(value: string | number): string {
  return encodeURIComponent(String(value));
}

/** Encodes a repository file path, keeping `/` separators. */
function encodePath(path: string): string {
  return path.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");
}

/** Encodes a git ref for the compare `base...head` segment, keeping `/` in branch names. */
function encodeRef(ref: string): string {
  return encodeURIComponent(ref).replace(/%2F/gi, "/");
}

function repoPath(owner: string, repo: string): string {
  return `/repos/${seg(owner)}/${seg(repo)}`;
}

function parseRetryAfter(header: string | null, now: number): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.ceil(Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

function parseRateLimitReset(response: Response, now: number): number | null {
  const reset = response.headers.get("x-ratelimit-reset");
  if (reset === null || !/^\d+$/.test(reset.trim())) return null;
  return Math.max(0, Number(reset.trim()) * 1000 - now + RATE_LIMIT_RESET_SKEW_MS);
}

function extractMessage(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    if (isObject(parsed)) {
      const message = typeof parsed.message === "string" ? parsed.message : "";
      const details = Array.isArray(parsed.errors)
        ? parsed.errors
            .map((e) => (isObject(e) && typeof e.message === "string" ? e.message : typeof e === "string" ? e : ""))
            .filter(Boolean)
        : [];
      return [message, ...details].filter(Boolean).join("; ");
    }
  } catch {
    // Not JSON.
  }
  return text.trim().slice(0, 300);
}

type RetryKind = "primary" | "secondary" | "transient";

interface RetrySignal {
  kind: RetryKind;
  /** Server-provided wait, or `null` to use the default backoff. */
  waitMs: number | null;
  status: number;
  message: string;
  requestId: string | null;
}

function detectRateLimit(response: Response, message: string, now: number): RetrySignal | null {
  if (response.status !== 403 && response.status !== 429) return null;
  const requestId = response.headers.get("x-github-request-id");
  const retryAfter = parseRetryAfter(response.headers.get("retry-after"), now);
  if (retryAfter !== null) {
    return { kind: "secondary", waitMs: retryAfter, status: response.status, message, requestId };
  }
  if (response.headers.get("x-ratelimit-remaining")?.trim() === "0") {
    return {
      kind: "primary",
      waitMs: parseRateLimitReset(response, now),
      status: response.status,
      message,
      requestId,
    };
  }
  if (response.status === 429 || /secondary rate limit|abuse detection/i.test(message)) {
    return { kind: "secondary", waitMs: null, status: response.status, message, requestId };
  }
  if (/rate limit/i.test(message)) {
    return { kind: "primary", waitMs: parseRateLimitReset(response, now), status: response.status, message, requestId };
  }
  return null;
}

function errorCodeFor(status: number, message: string): GitHubApiErrorCode {
  if (status === 406 || ((status === 422 || status === 403) && /diff.*(too large|exceeded)/i.test(message))) {
    return "diff_too_large";
  }
  switch (status) {
    case 401:
      return "unauthorized";
    case 403:
      return "forbidden";
    case 404:
    case 410:
      return "not_found";
    case 409:
      return "conflict";
    case 422:
      return "validation_failed";
    default:
      return status >= 500 ? "server_error" : "http_error";
  }
}

async function readText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

const defaultSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------------------------------------------
// GraphQL documents
// ---------------------------------------------------------------------------------------------------------------

const THREAD_COMMENT_FIELDS = `
  id databaseId body createdAt url
  author { login __typename }
  replyTo { databaseId }`;

const REVIEW_THREADS_QUERY = `
query PrunaeReviewThreads($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 50, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id path line startLine originalLine originalStartLine diffSide isResolved isOutdated
          resolvedBy { login }
          comments(first: 100) {
            pageInfo { hasNextPage endCursor }
            nodes { ${THREAD_COMMENT_FIELDS} }
          }
        }
      }
    }
  }
}`;

const THREAD_COMMENTS_QUERY = `
query PrunaeReviewThreadComments($id: ID!, $after: String) {
  node(id: $id) {
    ... on PullRequestReviewThread {
      comments(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { ${THREAD_COMMENT_FIELDS} }
      }
    }
  }
}`;

const RESOLVE_THREAD_MUTATION = `
mutation PrunaeResolveThread($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } }
}`;

const UNRESOLVE_THREAD_MUTATION = `
mutation PrunaeUnresolveThread($threadId: ID!) {
  unresolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } }
}`;

// ---------------------------------------------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------------------------------------------

type HttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
type QueryValue = string | number | boolean | undefined;

interface RequestSpec {
  manualRedirect?: boolean;
  method: HttpMethod;
  /** Absolute URL. */
  url: string;
  accept?: string;
  body?: unknown;
  /** Safe to resend after a 5xx or a network error. */
  idempotent: boolean;
}

type Outcome<T> = { value: T } | { retry: RetrySignal };

export class GitHubClient {
  readonly apiBaseUrl: string;
  readonly graphqlUrl: string;
  readonly #auth: GitHubClientAuth;
  readonly #fetch: FetchLike;
  readonly #sleep: Sleep;
  readonly #now: Clock;
  readonly #maxRetries: number;
  readonly #maxRetryWaitMs: number;
  readonly #maxPages: number;
  readonly #maxFileBytes: number;
  readonly #limiter: RequestLimiter | undefined;
  readonly #userAgent: string;
  readonly #apiOrigin: string;
  readonly #apiPathPrefix: string;

  constructor(options: GitHubClientOptions) {
    if ("token" in options.auth && options.auth.token.trim().length === 0) {
      throw new GitHubApiError({ message: "GitHub token is empty", status: 0, code: "invalid_request" });
    }
    this.#auth = options.auth;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#sleep = options.sleep ?? defaultSleep;
    this.#now = options.now ?? Date.now;
    this.#maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.#maxRetryWaitMs = Math.max(0, options.maxRetryWaitMs ?? DEFAULT_MAX_RETRY_WAIT_MS);
    this.#maxPages = Math.max(1, options.maxPages ?? DEFAULT_MAX_PAGES);
    this.#maxFileBytes = Math.max(0, options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
    this.#limiter = options.limiter;
    this.#userAgent = options.userAgent ?? GITHUB_USER_AGENT;
    this.apiBaseUrl = (options.apiBaseUrl ?? GITHUB_API_BASE_URL).replace(/\/+$/, "");
    const base = new URL(this.apiBaseUrl);
    this.#apiOrigin = base.origin;
    this.#apiPathPrefix = base.pathname.replace(/\/+$/, "");
    this.graphqlUrl =
      options.graphqlUrl ??
      (/\/api\/v3$/.test(this.apiBaseUrl)
        ? this.apiBaseUrl.replace(/\/api\/v3$/, "/api/graphql")
        : `${this.apiBaseUrl}/graphql`);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Transport
  // -------------------------------------------------------------------------------------------------------------

  #url(path: string, query?: Record<string, QueryValue>): string {
    const url = new URL(`${this.apiBaseUrl}${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  /** Path (plus query) relative to the API base, for error messages. */
  #describe(url: string): string {
    try {
      const parsed = new URL(url);
      const path = parsed.pathname.startsWith(this.#apiPathPrefix)
        ? parsed.pathname.slice(this.#apiPathPrefix.length)
        : parsed.pathname;
      return `${path || "/"}${parsed.search}`;
    } catch {
      return "(invalid url)";
    }
  }

  #headers(spec: RequestSpec, token: string): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: spec.accept ?? JSON_MEDIA_TYPE,
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
      "User-Agent": this.#userAgent,
    };
    if (spec.body !== undefined) headers["Content-Type"] = "application/json";
    return headers;
  }

  async #attempt(spec: RequestSpec): Promise<Response> {
    const body = spec.body === undefined ? undefined : JSON.stringify(spec.body);
    const request = async (token: string): Promise<Response> => {
      const init: RequestInit = { method: spec.method, headers: this.#headers(spec, token) };
      if (spec.manualRedirect) init.redirect = "manual";
      if (body !== undefined) init.body = body;
      try {
        return await this.#fetch(spec.url, init);
      } catch {
        throw new GitHubApiError({
          message: `Network error calling GitHub ${spec.method} ${this.#describe(spec.url)}`,
          status: 0,
          code: "network_error",
          method: spec.method,
          path: this.#describe(spec.url),
        });
      }
    };
    const auth = this.#auth;
    const run = (): Promise<Response> =>
      "token" in auth ? request(auth.token) : auth.app.withInstallationToken(auth.installationId, request);
    return this.#limiter ? this.#limiter(run) : run();
  }

  #defaultWait(kind: RetryKind, attempt: number): number {
    const base = kind === "transient" ? TRANSIENT_BASE_WAIT_MS : SECONDARY_RATE_LIMIT_BASE_WAIT_MS;
    return base * 2 ** attempt;
  }

  /**
   * Sends `spec`, retrying rate limits (and, for idempotent requests, 5xx/network errors) within the configured
   * bounds. Non-2xx responses become {@link GitHubApiError}; 2xx responses go to `handle`, which may itself ask
   * for a rate-limit retry (GraphQL reports `RATE_LIMITED` inside a 200 body).
   */
  async #execute<T>(spec: RequestSpec, handle: (response: Response) => Promise<Outcome<T>>): Promise<T> {
    const path = this.#describe(spec.url);
    for (let attempt = 0; ; attempt += 1) {
      let signal: RetrySignal;
      let response: Response;
      try {
        response = await this.#attempt(spec);
      } catch (error) {
        if (!(error instanceof GitHubApiError) || error.code !== "network_error" || !spec.idempotent) throw error;
        if (attempt >= this.#maxRetries) throw error;
        await this.#sleep(this.#defaultWait("transient", attempt));
        continue;
      }

      if (response.ok) {
        const outcome = await handle(response);
        if ("value" in outcome) return outcome.value;
        signal = outcome.retry;
      } else {
        const message = extractMessage(await readText(response));
        const requestId = response.headers.get("x-github-request-id");
        const rateLimit = detectRateLimit(response, message, this.#now());
        if (rateLimit) {
          signal = rateLimit;
        } else if (response.status >= 500 && spec.idempotent) {
          signal = { kind: "transient", waitMs: null, status: response.status, message, requestId };
        } else {
          throw new GitHubApiError({
            message: `GitHub ${spec.method} ${path} failed (HTTP ${response.status})${message ? `: ${message}` : ""}`,
            status: response.status,
            code: errorCodeFor(response.status, message),
            requestId,
            method: spec.method,
            path,
          });
        }
      }

      const waitMs = signal.waitMs ?? this.#defaultWait(signal.kind, attempt);
      if (attempt >= this.#maxRetries || waitMs > this.#maxRetryWaitMs) {
        const code: GitHubApiErrorCode =
          signal.kind === "primary"
            ? "rate_limited"
            : signal.kind === "secondary"
              ? "secondary_rate_limited"
              : "server_error";
        const label = signal.kind === "transient" ? "failed" : "was rate limited";
        throw new GitHubApiError({
          message: `GitHub ${spec.method} ${path} ${label} (HTTP ${signal.status}) after ${attempt + 1} attempt(s)${
            signal.message ? `: ${signal.message}` : ""
          }`,
          status: signal.status,
          code,
          retryAfterMs: signal.kind === "transient" ? null : waitMs,
          requestId: signal.requestId,
          method: spec.method,
          path,
        });
      }
      await this.#sleep(waitMs);
    }
  }

  async #json(spec: RequestSpec): Promise<{ data: unknown; response: Response }> {
    return this.#execute(spec, async (response) => {
      const text = await readText(response);
      if (text.trim().length === 0) return { value: { data: null, response } };
      try {
        return { value: { data: JSON.parse(text) as unknown, response } };
      } catch {
        throw invalid(`non-JSON body for ${spec.method} ${this.#describe(spec.url)}`);
      }
    });
  }

  async #get(path: string, query?: Record<string, QueryValue>): Promise<unknown> {
    return (await this.#json({ method: "GET", url: this.#url(path, query), idempotent: true })).data;
  }

  async #send(method: HttpMethod, path: string, body: unknown): Promise<{ data: unknown; status: number }> {
    const { data, response } = await this.#json({ method, url: this.#url(path), body, idempotent: false });
    return { data, status: response.status };
  }

  async #text(path: string, accept: string): Promise<string> {
    return this.#execute({ method: "GET", url: this.#url(path), accept, idempotent: true }, async (response) => ({
      value: await response.text(),
    }));
  }

  #checkNextLink(next: string): string {
    let parsed: URL;
    try {
      parsed = new URL(next);
    } catch {
      throw invalid("malformed pagination link");
    }
    // Never send the installation token to a host other than the configured API.
    if (parsed.origin !== this.#apiOrigin || !parsed.pathname.startsWith(`${this.#apiPathPrefix}/`)) {
      throw invalid("pagination link points outside the GitHub API base URL");
    }
    return parsed.toString();
  }

  /** Follows `Link: rel="next"` pages, collecting array items (or `items[key]` for wrapped list endpoints). */
  async #paginate<T>(
    path: string,
    query: Record<string, QueryValue>,
    map: (item: unknown) => T,
    key?: string,
  ): Promise<T[]> {
    const results: T[] = [];
    let url: string | null = this.#url(path, { per_page: PAGE_SIZE, ...query });
    for (let page = 0; url !== null; page += 1) {
      if (page >= this.#maxPages) {
        throw new GitHubApiError({
          message: `GitHub GET ${this.#describe(url)} exceeded the ${this.#maxPages}-page pagination limit`,
          status: 0,
          code: "invalid_response",
          method: "GET",
          path: this.#describe(url),
        });
      }
      const { data, response } = await this.#json({ method: "GET", url, idempotent: true });
      const items = key === undefined ? asArray(data, "page") : asArray(asObject(data, "page")[key], key);
      for (const item of items) results.push(map(item));
      const next = parseNextLink(response.headers.get("link"));
      url = next === null ? null : this.#checkNextLink(next);
    }
    return results;
  }

  // -------------------------------------------------------------------------------------------------------------
  // GraphQL
  // -------------------------------------------------------------------------------------------------------------

  /**
   * Runs a GraphQL document and returns its `data` object. GraphQL `RATE_LIMITED` errors are retried like REST
   * rate limits; any other error (including partial data) throws `GitHubApiError` (`not_found` for `NOT_FOUND`).
   */
  async graphql(query: string, variables: Record<string, unknown> = {}): Promise<JsonObject> {
    const spec: RequestSpec = { method: "POST", url: this.graphqlUrl, body: { query, variables }, idempotent: true };
    return this.#execute<JsonObject>(spec, async (response) => {
      const text = await readText(response);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw invalid("non-JSON GraphQL body");
      }
      const body = asObject(parsed, "GraphQL body");
      const errors = Array.isArray(body.errors) ? body.errors.filter(isObject) : [];
      const requestId = response.headers.get("x-github-request-id");
      if (errors.length > 0) {
        const message = errors
          .map((e) => (typeof e.message === "string" ? e.message : "unknown error"))
          .join("; ")
          .slice(0, 500);
        if (errors.some((e) => e.type === "RATE_LIMITED")) {
          const now = this.#now();
          const waitMs = parseRetryAfter(response.headers.get("retry-after"), now) ?? parseRateLimitReset(response, now);
          return { retry: { kind: "primary", waitMs, status: response.status, message, requestId } };
        }
        const notFound = errors.some((e) => e.type === "NOT_FOUND");
        throw new GitHubApiError({
          message: `GitHub GraphQL request failed: ${message}`,
          status: response.status,
          code: notFound ? "not_found" : "graphql_error",
          requestId,
          method: "POST",
          path: this.#describe(this.graphqlUrl),
        });
      }
      return { value: asObject(body.data, "GraphQL data") };
    });
  }

  // -------------------------------------------------------------------------------------------------------------
  // Pull requests
  // -------------------------------------------------------------------------------------------------------------

  async canWrite(owner: string, repo: string, login: string): Promise<boolean> {
    const user = asObject(await this.#get(`${repoPath(owner, repo)}/collaborators/${seg(login)}/permission`), "collaborator");
    return user.permission === "admin" || user.permission === "write" || user.permission === "maintain";
  }

  async approvalState(owner: string, repo: string, number: number, base: string, head: string, checkId?: number): Promise<ApprovalState> {
    const data = await this.graphql(`query Approval($owner:String!, $repo:String!, $number:Int!) {
      repository(owner:$owner,name:$repo) { pullRequest(number:$number) {
        headRefOid baseRefOid isDraft state
        latestOpinionatedReviews(first:100) { pageInfo {hasNextPage} nodes {state viewerDidAuthor} }
        commits(last:1) { nodes { commit { oid statusCheckRollup { contexts(first:100) {
          pageInfo {hasNextPage}
          nodes {
            ... on CheckRun { databaseId status conclusion isRequired(pullRequestNumber:$number) }
            ... on StatusContext { state isRequired(pullRequestNumber:$number) }
          }
        } } } } }
      } }
    }`, { owner, repo, number });
    const pr = asObject(asObject(data.repository, "repository").pullRequest, "pullRequest");
    if (pr.state !== "OPEN" || pr.isDraft !== false || pr.baseRefOid !== base || pr.headRefOid !== head) return "blocked";
    const reviews = asObject(pr.latestOpinionatedReviews, "reviews");
    if (asObject(reviews.pageInfo, "page").hasNextPage !== false || asArray(reviews.nodes, "reviews").some((r) => {
      const { state, viewerDidAuthor } = asObject(r, "review");
      // Prunae's own request for changes is what the approval replaces; only other reviewers' requests count.
      return viewerDidAuthor !== true && state !== "APPROVED" && state !== "DISMISSED";
    })) return "blocked";
    const last = asArray(asObject(pr.commits, "commits").nodes, "commits")[0];
    const commit = asObject(asObject(last, "node").commit, "commit");
    if (commit.oid !== head || !commit.statusCheckRollup) return "blocked";
    const checks = asObject(asObject(commit.statusCheckRollup, "rollup").contexts, "contexts");
    if (asObject(checks.pageInfo, "page").hasNextPage !== false) return "blocked";
    let result: ApprovalState = "ready";
    for (const node of asArray(checks.nodes, "checks")) {
      const c = asObject(node, "check");
      // Optional CI is advisory. Only this review's own running check can be ignored among required checks.
      if (c.isRequired === false || (checkId !== undefined && c.databaseId === checkId && c.status === "IN_PROGRESS")
        || c.state === "SUCCESS" || (c.status === "COMPLETED" && PASSING_CONCLUSIONS.has(c.conclusion))) continue;
      // A check run has a `status`, a commit status only a `state`.
      const running = typeof c.status === "string" ? c.status !== "COMPLETED" : c.state === "PENDING" || c.state === "EXPECTED";
      if (!running) return "blocked";
      result = "pending";
    }
    return result;
  }

  /** `null` when the PR moved past `head`; `"closed"` when it was closed or merged at `head`. */
  async linkedIssues(owner: string, repo: string, number: number, head: string) {
    const data = await this.graphql(`query Intent($owner:String!, $repo:String!, $number:Int!) {
      repository(owner:$owner,name:$repo) { pullRequest(number:$number) {
        headRefOid state closingIssuesReferences(first:6) { nodes { number repository { nameWithOwner } } }
      } }
    }`, { owner, repo, number });
    const pr = asObject(asObject(data.repository, "repository").pullRequest, "pullRequest");
    if (pr.headRefOid !== head) return null;
    if (pr.state !== "OPEN") return "closed" as const;
    const refs = asArray(asObject(pr.closingIssuesReferences, "links").nodes, "issues");
    if (refs.length > 5) throw invalid("too many linked issues");
    const issues = [];
    for (const ref of refs) {
      const issue = asObject(ref, "issue");
      if (str(asObject(issue.repository, "repository"), "nameWithOwner").toLowerCase() !== `${owner}/${repo}`.toLowerCase()) continue;
      const id = num(issue, "number");
      const item = asObject(await this.#get(`${repoPath(owner, repo)}/issues/${seg(id)}`), "issue");
      if (item.pull_request || num(item, "number") !== id || str(item, "repository_url").toLowerCase() !==
        this.#url(repoPath(owner, repo)).toLowerCase()) throw invalid("unexpected issue");
      issues.push({ number: id, version: str(item, "updated_at"), body: optStr(item, "body") ?? "" });
    }
    return issues;
  }

  async failedWorkflowJob(owner: string, repo: string, runId: number, attempt: number) {
    const path = `${repoPath(owner, repo)}/actions/runs/${runId}/attempts/${attempt}/jobs`;
    const page = asObject(await this.#get(path, { per_page: 100 }), "workflow jobs");
    for (const raw of asArray(page.jobs, "jobs")) {
      const job = asObject(raw, "job");
      if (!["failure", "timed_out"].includes(optStr(job, "conclusion") ?? "")) continue;
      const steps = Array.isArray(job.steps) ? job.steps.map(s => asObject(s, "step")) : [];
      const failed = steps.find(s => s.conclusion === "failure" || s.conclusion === "timed_out");
      return { id: num(job, "id"), step: failed ? num(failed, "number") : null };
    }
    return null;
  }

  /**
   * The last `JOB_LOG_TAIL_BYTES` of a job log, where failures are reported. The log is streamed and only that tail
   * stays in memory.
   * GitHub returns a short-lived URL. Never forward the installation token to storage.
   */
  async jobLog(owner: string, repo: string, jobId: number): Promise<string> {
    const url = this.#url(`${repoPath(owner, repo)}/actions/jobs/${jobId}/logs`);
    const response = await this.#attempt({ method: "GET", url, idempotent: true, manualRedirect: true });
    if (response.status !== 302) throw invalid("job log unavailable");
    const target = new URL(response.headers.get("location") ?? "");
    if (target.protocol !== "https:" || target.username || target.password || target.port ||
        !/\.(?:blob\.core\.windows\.net|actions\.githubusercontent\.com)$/.test(target.hostname)) {
      throw invalid("unexpected job log location");
    }
    // Workers reject `redirect: "error"`. With "manual" a second redirect is a 3xx, refused below.
    const log = await this.#fetch(target.href, { redirect: "manual", signal: AbortSignal.timeout(30_000) });
    if (!log.ok || !log.body) throw invalid("job log unavailable");
    const reader = log.body.getReader();
    const tail = new Uint8Array(JOB_LOG_TAIL_BYTES);
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        // A ring: byte n of the log lives at n modulo the tail size.
        const kept = value.subarray(-tail.length);
        const at = (total + value.length - kept.length) % tail.length;
        tail.set(kept.subarray(0, tail.length - at), at);
        tail.set(kept.subarray(tail.length - at), 0);
        total += value.length;
      }
    } finally {
      await reader.cancel();
    }
    if (total <= tail.length) return new TextDecoder().decode(tail.subarray(0, total));
    const split = total % tail.length;
    const decoder = new TextDecoder();
    const text = decoder.decode(tail.subarray(split), { stream: true }) + decoder.decode(tail.subarray(0, split));
    // The first line was cut: a partial path or credential must not reach redaction or the parser.
    return text.slice(text.indexOf("\n") + 1);
  }

  /** The latest commit of the default branch, or `null` in an empty repository. */
  async headCommit(owner: string, repo: string): Promise<string | null> {
    try {
      const [head] = asArray(await this.#get(`${repoPath(owner, repo)}/commits`, { per_page: 1 }), "commits");
      return head === undefined ? null : str(asObject(head, "commit"), "sha");
    } catch (error) {
      if (error instanceof GitHubApiError && error.code === "conflict") return null;
      throw error;
    }
  }

  /**
   * The files of a commit as a `.tar.gz` stream. GitHub answers with a short-lived URL on its download host, which
   * carries its own access: the installation token is never sent there, and the URL never reaches an error.
   */
  async sourceArchive(owner: string, repo: string, sha: string): Promise<ReadableStream<Uint8Array>> {
    const path = `${repoPath(owner, repo)}/tarball/${seg(sha)}`;
    const response = await this.#attempt({ method: "GET", url: this.#url(path), idempotent: true, manualRedirect: true });
    const message = response.status === 302 ? "" : extractMessage(await readText(response));
    const failure = (status: number) => new GitHubApiError({
      message: `GitHub source archive failed (HTTP ${status})`, status, method: "GET", path,
      code: detectRateLimit(response, message, this.#now()) ? "rate_limited" : status === 0 ? "network_error" : status >= 500 ? "server_error" : errorCodeFor(status, ""),
    });
    if (response.status !== 302) throw failure(response.status);
    const target = new URL(response.headers.get("location") ?? "", this.apiBaseUrl);
    if (target.protocol !== "https:" || target.username || target.password || target.port || target.hostname !== "codeload.github.com") {
      throw invalid("unexpected source archive location");
    }
    const archive = await this.#fetch(target.href, { redirect: "manual", signal: AbortSignal.timeout(5 * 60_000) }).catch(() => null);
    if (!archive?.ok || !archive.body) {
      await archive?.body?.cancel();
      // A refusal here is of the link just issued, not of our access to the repository.
      throw failure(archive && archive.status >= 500 ? archive.status : 0);
    }
    return archive.body;
  }

  async getPullRequest(owner: string, repo: string, pullNumber: number): Promise<PullRequest> {
    return readPullRequest(await this.#get(`${repoPath(owner, repo)}/pulls/${seg(pullNumber)}`));
  }

  /** Full unified diff. Throws `GitHubApiError` with code `diff_too_large` when GitHub refuses to render it. */
  async getPullRequestDiff(owner: string, repo: string, pullNumber: number): Promise<string> {
    return this.#text(`${repoPath(owner, repo)}/pulls/${seg(pullNumber)}`, DIFF_MEDIA_TYPE);
  }

  /** Changed files (GitHub caps this endpoint at 3,000 files). */
  async listPullRequestFiles(owner: string, repo: string, pullNumber: number): Promise<PullRequestFile[]> {
    return this.#paginate(`${repoPath(owner, repo)}/pulls/${seg(pullNumber)}/files`, {}, readFile);
  }

  async listPullRequestCommits(owner: string, repo: string, pullNumber: number): Promise<CommitSummary[]> {
    return this.#paginate(`${repoPath(owner, repo)}/pulls/${seg(pullNumber)}/commits`, {}, readCommit);
  }

  /** `base...head` comparison metadata, used for incremental follow-up reviews. */
  async compareCommits(owner: string, repo: string, base: string, head: string): Promise<CommitComparison> {
    const o = asObject(
      await this.#get(`${repoPath(owner, repo)}/compare/${encodeRef(base)}...${encodeRef(head)}`, {
        per_page: PAGE_SIZE,
      }),
      "comparison",
    );
    const status = str(o, "status");
    const mergeBase = asObject(o.merge_base_commit, "merge_base_commit");
    return {
      status: (["ahead", "behind", "identical", "diverged"].includes(status) ? status : "diverged") as CompareStatus,
      aheadBy: optNum(o, "ahead_by") ?? 0,
      behindBy: optNum(o, "behind_by") ?? 0,
      totalCommits: optNum(o, "total_commits") ?? 0,
      mergeBaseSha: str(mergeBase, "sha"),
      commits: Array.isArray(o.commits) ? o.commits.map(readCommit) : [],
      files: Array.isArray(o.files) ? o.files.map(readFile) : [],
    };
  }

  /** Unified diff for `base...head`. */
  async compareCommitsDiff(owner: string, repo: string, base: string, head: string): Promise<string> {
    return this.#text(`${repoPath(owner, repo)}/compare/${encodeRef(base)}...${encodeRef(head)}`, DIFF_MEDIA_TYPE);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Repository contents
  // -------------------------------------------------------------------------------------------------------------

  /**
   * Reads a file at `ref`. Returns `null` when the path (or ref) does not exist, `too_large` above
   * `maxFileBytes`, `binary` for non-UTF-8 content and `not_file` for directories/symlinks/submodules.
   */
  async getFileContent(owner: string, repo: string, path: string, ref: string): Promise<RepoFileContent | null> {
    let data: unknown;
    try {
      data = await this.#get(`${repoPath(owner, repo)}/contents/${encodePath(path)}`, { ref });
    } catch (error) {
      if (error instanceof GitHubApiError && error.code === "not_found") return null;
      throw error;
    }
    if (Array.isArray(data)) return { kind: "not_file", path, type: "dir" };
    const o = asObject(data, "contents");
    const type = str(o, "type");
    if (type !== "file") {
      return {
        kind: "not_file",
        path: optStr(o, "path") ?? path,
        type: type === "dir" || type === "symlink" || type === "submodule" ? type : "unknown",
      };
    }
    const meta = { path: optStr(o, "path") ?? path, sha: str(o, "sha"), size: optNum(o, "size") ?? 0 };
    if (meta.size > this.#maxFileBytes) return { kind: "too_large", ...meta };

    let base64: string;
    if (optStr(o, "encoding") === "base64") {
      base64 = optStr(o, "content") ?? "";
    } else {
      // Files over 1 MB come back with `encoding: "none"`; the blob API serves them up to 100 MB.
      const blob = asObject(await this.#get(`${repoPath(owner, repo)}/git/blobs/${seg(meta.sha)}`), "blob");
      if (optStr(blob, "encoding") !== "base64") return { kind: "too_large", ...meta };
      base64 = str(blob, "content");
    }
    let bytes: Uint8Array;
    try {
      bytes = decodeBase64(base64);
    } catch {
      throw invalid("file content is not valid base64");
    }
    const text = decodeUtf8Text(bytes);
    if (text === null) return { kind: "binary", ...meta, bytes };
    const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    return { kind: "text", ...meta, text, ...(bom ? { bom } : {}) };
  }

  /** Convenience wrapper: UTF-8 text of a regular file, or `null` when missing, binary, oversized or not a file. */
  async getFileText(owner: string, repo: string, path: string, ref: string): Promise<string | null> {
    const content = await this.getFileContent(owner, repo, path, ref);
    return content?.kind === "text" ? content.text : null;
  }

  /** Git tree for a commit/tree SHA (or ref); `recursive` lists every nested entry. */
  async getRepoTree(owner: string, repo: string, sha: string, recursive = true): Promise<RepoTree> {
    const o = asObject(
      await this.#get(`${repoPath(owner, repo)}/git/trees/${seg(sha)}`, recursive ? { recursive: 1 } : {}),
      "tree",
    );
    return { sha: str(o, "sha"), truncated: bool(o, "truncated"), entries: asArray(o.tree, "tree").map(readTreeEntry) };
  }

  // -------------------------------------------------------------------------------------------------------------
  // Conversation & review threads
  // -------------------------------------------------------------------------------------------------------------

  async listIssueComments(owner: string, repo: string, issueNumber: number): Promise<IssueComment[]> {
    return this.#paginate(`${repoPath(owner, repo)}/issues/${seg(issueNumber)}/comments`, {}, readIssueComment);
  }

  async createIssueComment(owner: string, repo: string, issueNumber: number, body: string): Promise<IssueComment> {
    const { data } = await this.#send("POST", `${repoPath(owner, repo)}/issues/${seg(issueNumber)}/comments`, {
      body,
    });
    return readIssueComment(data);
  }

  /** Edits a PR conversation comment in place (e.g. a sticky summary). */
  async updateIssueComment(owner: string, repo: string, commentId: number, body: string): Promise<IssueComment> {
    const { data } = await this.#send("PATCH", `${repoPath(owner, repo)}/issues/comments/${seg(commentId)}`, {
      body,
    });
    return readIssueComment(data);
  }

  /** Replies inside an inline review thread. `commentId` must be the REST id of a top-level review comment. */
  async replyToReviewComment(
    owner: string,
    repo: string,
    pullNumber: number,
    commentId: number,
    body: string,
  ): Promise<ReviewComment> {
    const { data } = await this.#send(
      "POST",
      `${repoPath(owner, repo)}/pulls/${seg(pullNumber)}/comments/${seg(commentId)}/replies`,
      { body },
    );
    return readReviewComment(data);
  }

  /** All review threads of a PR, with every comment (GraphQL, fully paginated). */
  async listReviewThreads(owner: string, repo: string, pullNumber: number): Promise<ReviewThread[]> {
    const threads: ReviewThread[] = [];
    let after: string | null = null;
    for (let page = 0; ; page += 1) {
      if (page >= this.#maxPages) throw invalid("review thread pagination exceeded the page limit");
      const data = await this.graphql(REVIEW_THREADS_QUERY, { owner, repo, number: pullNumber, after });
      const repository = asObject(data.repository, "repository");
      if (!isObject(repository.pullRequest)) {
        throw new GitHubApiError({
          message: `Pull request ${owner}/${repo}#${pullNumber} was not found`,
          status: 200,
          code: "not_found",
          method: "POST",
          path: this.#describe(this.graphqlUrl),
        });
      }
      const connection = readConnection(repository.pullRequest.reviewThreads, "reviewThreads");
      for (const node of connection.nodes) threads.push(await this.#readThread(node));
      if (!connection.hasNextPage || connection.endCursor === null) return threads;
      after = connection.endCursor;
    }
  }

  async #readThread(value: unknown): Promise<ReviewThread> {
    const o = asObject(value, "review thread");
    const id = str(o, "id");
    const resolvedBy = optObj(o, "resolvedBy");
    let comments = readConnection(o.comments, "comments");
    const items = comments.nodes.map(readThreadComment);
    for (let page = 0; comments.hasNextPage && comments.endCursor !== null; page += 1) {
      if (page >= this.#maxPages) throw invalid("review thread comment pagination exceeded the page limit");
      const data = await this.graphql(THREAD_COMMENTS_QUERY, { id, after: comments.endCursor });
      comments = readConnection(asObject(data.node, "node").comments, "comments");
      items.push(...comments.nodes.map(readThreadComment));
    }
    return {
      id,
      path: str(o, "path"),
      line: optNum(o, "line"),
      startLine: optNum(o, "startLine"),
      originalLine: optNum(o, "originalLine"),
      originalStartLine: optNum(o, "originalStartLine"),
      diffSide: readDiffSide(o.diffSide),
      isResolved: bool(o, "isResolved"),
      isOutdated: bool(o, "isOutdated"),
      resolvedByLogin: resolvedBy ? optStr(resolvedBy, "login") : null,
      comments: items,
    };
  }

  async #setThreadResolved(threadId: string, resolved: boolean): Promise<ReviewThreadState> {
    const field = resolved ? "resolveReviewThread" : "unresolveReviewThread";
    const data = await this.graphql(resolved ? RESOLVE_THREAD_MUTATION : UNRESOLVE_THREAD_MUTATION, { threadId });
    const thread = asObject(asObject(data[field], field).thread, `${field}.thread`);
    return { id: str(thread, "id"), isResolved: bool(thread, "isResolved") };
  }

  resolveReviewThread(threadId: string): Promise<ReviewThreadState> {
    return this.#setThreadResolved(threadId, true);
  }

  unresolveReviewThread(threadId: string): Promise<ReviewThreadState> {
    return this.#setThreadResolved(threadId, false);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Reviews
  // -------------------------------------------------------------------------------------------------------------

  /** Submits a review (with inline comments) in a single request, so the PR gets one notification. */
  async submitPullRequestReview(
    owner: string,
    repo: string,
    pullNumber: number,
    input: SubmitReviewInput,
  ): Promise<PullRequestReview> {
    const comments = (input.comments ?? []).map((comment, index) => {
      if (!Number.isInteger(comment.line) || comment.line < 1) {
        throw new GitHubApiError({
          message: `Review comment ${index} on ${comment.path} has an invalid line ${comment.line}`,
          status: 0,
          code: "invalid_request",
        });
      }
      const side = comment.side ?? "RIGHT";
      const payload: Record<string, string | number> = { path: comment.path, body: comment.body, line: comment.line, side };
      if (comment.startLine !== undefined && comment.startLine !== comment.line) {
        if (!Number.isInteger(comment.startLine) || comment.startLine < 1 || comment.startLine > comment.line) {
          throw new GitHubApiError({
            message: `Review comment ${index} on ${comment.path} has start line ${comment.startLine} after line ${comment.line}`,
            status: 0,
            code: "invalid_request",
          });
        }
        payload.start_line = comment.startLine;
        payload.start_side = comment.startSide ?? side;
      }
      return payload;
    });
    const body: Record<string, unknown> = { event: input.event };
    if (input.body !== undefined) body.body = input.body;
    if (input.commitId !== undefined) body.commit_id = input.commitId;
    if (comments.length > 0) body.comments = comments;
    const { data } = await this.#send("POST", `${repoPath(owner, repo)}/pulls/${seg(pullNumber)}/reviews`, body);
    return readReview(data);
  }

  /**
   * Dismisses this app's own requests for changes on an open PR still at `head`; other reviewers' are never touched.
   * All of them, not just the latest, so an older one cannot stay in force. Returns how many it dismissed.
   */
  async withdrawChangeRequests(owner: string, repo: string, pullNumber: number, head: string, message: string): Promise<number> {
    const own: number[] = [];
    for (let after: string | null = null; ;) {
      const data = await this.graphql(`query ChangeRequests($owner:String!, $repo:String!, $number:Int!, $after:String) {
        repository(owner:$owner,name:$repo) { pullRequest(number:$number) {
          headRefOid state reviews(first:100, after:$after, states:[CHANGES_REQUESTED]) {
            pageInfo { hasNextPage endCursor } nodes { databaseId viewerDidAuthor }
          }
        } }
      }`, { owner, repo, number: pullNumber, after });
      const pr = asObject(asObject(data.repository, "repository").pullRequest, "pullRequest");
      if (pr.state !== "OPEN" || pr.headRefOid !== head) return 0;
      const reviews = asObject(pr.reviews, "reviews");
      for (const node of asArray(reviews.nodes, "reviews")) {
        const review = asObject(node, "review");
        if (review.viewerDidAuthor === true) own.push(num(review, "databaseId"));
      }
      const page = asObject(reviews.pageInfo, "page");
      if (page.hasNextPage !== true) break;
      after = str(page, "endCursor");
    }
    for (const id of own) {
      await this.#send("PUT", `${repoPath(owner, repo)}/pulls/${seg(pullNumber)}/reviews/${seg(id)}/dismissals`, { message, event: "DISMISS" });
    }
    return own.length;
  }

  /**
   * The inline comments of one submitted review, oldest first (GitHub's order: the order they were submitted in).
   * `POST .../reviews` does not return comment ids, so the publisher reads them back from here.
   */
  /** Every inline review comment of a PR, from every reviewer (oldest first). */
  async listPullRequestComments(owner: string, repo: string, pullNumber: number): Promise<PullRequestComment[]> {
    return this.#paginate(`${repoPath(owner, repo)}/pulls/${seg(pullNumber)}/comments`, {}, readPullRequestComment);
  }

  async listPullRequestReviewComments(owner: string, repo: string, pullNumber: number, reviewId: number): Promise<ReviewComment[]> {
    return this.#paginate(
      `${repoPath(owner, repo)}/pulls/${seg(pullNumber)}/reviews/${seg(reviewId)}/comments`,
      {},
      readReviewComment,
    );
  }

  // -------------------------------------------------------------------------------------------------------------
  // Check runs
  // -------------------------------------------------------------------------------------------------------------

  /** Creates a check run (default name `prunae/review`); annotations beyond 50 are appended with follow-up PATCHes. */
  async createCheckRun(owner: string, repo: string, input: CreateCheckRunInput): Promise<CheckRun> {
    const [first, ...rest] = this.#annotationBatches(input.output);
    const body = this.#checkRunBody(input, first);
    body.name = input.name ?? PRUNAE_CHECK_RUN_NAME;
    body.head_sha = input.headSha;
    const { data } = await this.#send("POST", `${repoPath(owner, repo)}/check-runs`, body);
    const run = readCheckRun(data);
    return rest.length > 0 && input.output ? this.#appendAnnotations(owner, repo, run, input.output, rest) : run;
  }

  async updateCheckRun(
    owner: string,
    repo: string,
    checkRunId: number,
    input: UpdateCheckRunInput,
  ): Promise<CheckRun> {
    const [first, ...rest] = this.#annotationBatches(input.output);
    const body = this.#checkRunBody(input, first);
    if (input.name !== undefined) body.name = input.name;
    const { data } = await this.#send("PATCH", `${repoPath(owner, repo)}/check-runs/${seg(checkRunId)}`, body);
    const run = readCheckRun(data);
    return rest.length > 0 && input.output ? this.#appendAnnotations(owner, repo, run, input.output, rest) : run;
  }

  #annotationBatches(output: CheckRunOutput | undefined): CheckRunAnnotation[][] {
    const annotations = output?.annotations ?? [];
    const batches: CheckRunAnnotation[][] = [];
    for (let i = 0; i < annotations.length; i += CHECK_RUN_ANNOTATIONS_PER_REQUEST) {
      batches.push(annotations.slice(i, i + CHECK_RUN_ANNOTATIONS_PER_REQUEST));
    }
    return batches.length > 0 ? batches : [[]];
  }

  #checkRunBody(input: UpdateCheckRunInput, annotations: CheckRunAnnotation[] | undefined): Record<string, unknown> {
    const body: Record<string, unknown> = {};
    if (input.status !== undefined) body.status = input.status;
    if (input.conclusion !== undefined) body.conclusion = input.conclusion;
    if (input.detailsUrl !== undefined) body.details_url = input.detailsUrl;
    if (input.externalId !== undefined) body.external_id = input.externalId;
    if (input.startedAt !== undefined) body.started_at = input.startedAt;
    if (input.completedAt !== undefined) body.completed_at = input.completedAt;
    if (input.actions !== undefined) body.actions = input.actions;
    if (input.output !== undefined) body.output = this.#checkRunOutput(input.output, annotations ?? []);
    return body;
  }

  #checkRunOutput(output: CheckRunOutput, annotations: CheckRunAnnotation[]): Record<string, unknown> {
    const body: Record<string, unknown> = {
      title: truncate(output.title, 1_000),
      summary: truncate(output.summary, CHECK_RUN_TEXT_LIMIT),
    };
    if (output.text !== undefined) body.text = truncate(output.text, CHECK_RUN_TEXT_LIMIT);
    if (annotations.length > 0) {
      body.annotations = annotations.map((a) => {
        const annotation: Record<string, string | number> = {
          path: a.path,
          start_line: a.startLine,
          end_line: Math.max(a.startLine, a.endLine),
          annotation_level: a.annotationLevel,
          message: truncate(a.message, CHECK_RUN_TEXT_LIMIT),
        };
        if (a.startLine === a.endLine) {
          if (a.startColumn !== undefined) annotation.start_column = a.startColumn;
          if (a.endColumn !== undefined) annotation.end_column = a.endColumn;
        }
        if (a.title !== undefined) annotation.title = truncate(a.title, 255);
        if (a.rawDetails !== undefined) annotation.raw_details = truncate(a.rawDetails, CHECK_RUN_TEXT_LIMIT);
        return annotation;
      });
    }
    return body;
  }

  async #appendAnnotations(
    owner: string,
    repo: string,
    run: CheckRun,
    output: CheckRunOutput,
    batches: CheckRunAnnotation[][],
  ): Promise<CheckRun> {
    let latest = run;
    for (const batch of batches) {
      const { data } = await this.#send("PATCH", `${repoPath(owner, repo)}/check-runs/${seg(run.id)}`, {
        output: this.#checkRunOutput(output, batch),
      });
      latest = readCheckRun(data);
    }
    return latest;
  }

  // -------------------------------------------------------------------------------------------------------------
  // Inline review comments (autofix suggestions)
  // -------------------------------------------------------------------------------------------------------------

  /** One inline review comment on `path` at `line` (`startLine` for a range) of `commitId`, outside any review. */
  async createReviewComment(owner: string, repo: string, pullNumber: number, input: CreateReviewCommentInput): Promise<ReviewComment> {
    if (!Number.isInteger(input.line) || input.line < 1) {
      throw new GitHubApiError({ message: `Review comment on ${input.path} has an invalid line ${input.line}`, status: 0, code: "invalid_request" });
    }
    const side = input.side ?? "RIGHT";
    const body: Record<string, string | number> = { body: input.body, commit_id: input.commitId, path: input.path, line: input.line, side };
    if (input.startLine !== undefined && input.startLine !== input.line) {
      if (!Number.isInteger(input.startLine) || input.startLine < 1 || input.startLine > input.line) {
        throw new GitHubApiError({ message: `Review comment on ${input.path} starts after line ${input.line}`, status: 0, code: "invalid_request" });
      }
      body.start_line = input.startLine;
      body.start_side = side;
    }
    const { data } = await this.#send("POST", `${repoPath(owner, repo)}/pulls/${seg(pullNumber)}/comments`, body);
    return readReviewComment(data);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Git Data API (autofix commits without a local git: blob → tree → commit → ref)
  // -------------------------------------------------------------------------------------------------------------

  /** A ref such as `heads/main` (no `refs/` prefix), or `null` when it does not exist. */
  async getRef(owner: string, repo: string, ref: string): Promise<GitRef | null> {
    try {
      return readGitRef(await this.#get(`${repoPath(owner, repo)}/git/ref/${encodeRef(stripRefsPrefix(ref))}`));
    } catch (error) {
      if (error instanceof GitHubApiError && error.code === "not_found") return null;
      throw error;
    }
  }

  /** Creates `refs/heads/<branch>` (pass the full `refs/...` name or a `heads/...` short one) at `sha`. */
  async createRef(owner: string, repo: string, ref: string, sha: string): Promise<GitRef> {
    const { data } = await this.#send("POST", `${repoPath(owner, repo)}/git/refs`, { ref: `refs/${stripRefsPrefix(ref)}`, sha });
    return readGitRef(data);
  }

  /** Moves an existing ref to `sha` (`force` allows a non-fast-forward move). */
  async updateRef(owner: string, repo: string, ref: string, sha: string, force = false): Promise<GitRef> {
    const { data } = await this.#send("PATCH", `${repoPath(owner, repo)}/git/refs/${encodeRef(stripRefsPrefix(ref))}`, { sha, force });
    return readGitRef(data);
  }

  /** A commit object of the Git Data API (its tree and parents). */
  async getGitCommit(owner: string, repo: string, sha: string): Promise<GitCommit> {
    return readGitCommit(await this.#get(`${repoPath(owner, repo)}/git/commits/${seg(sha)}`));
  }

  /** Stores `content` as a blob (UTF-8 text by default, or already base64-encoded bytes). */
  async createBlob(owner: string, repo: string, content: string, encoding: "utf-8" | "base64" = "utf-8"): Promise<GitObjectRef> {
    const { data } = await this.#send("POST", `${repoPath(owner, repo)}/git/blobs`, { content, encoding });
    const o = asObject(data, "blob");
    return { sha: str(o, "sha"), url: optStr(o, "url") ?? "" };
  }

  /** A tree on top of `baseTree`: each entry sets a path to a blob (`sha`), inline `content`, or deletes it (`sha: null`). */
  async createTree(owner: string, repo: string, baseTree: string | null, entries: readonly CreateTreeEntry[]): Promise<GitObjectRef> {
    const tree = entries.map((e) => {
      const entry: Record<string, string | null> = { path: e.path, mode: e.mode ?? "100644", type: e.type ?? "blob" };
      if (e.content !== undefined) entry.content = e.content;
      else entry.sha = e.sha ?? null;
      return entry;
    });
    const body: Record<string, unknown> = { tree };
    if (baseTree !== null) body.base_tree = baseTree;
    const { data } = await this.#send("POST", `${repoPath(owner, repo)}/git/trees`, body);
    const o = asObject(data, "tree");
    return { sha: str(o, "sha"), url: optStr(o, "url") ?? "" };
  }

  /** A commit of `tree` on top of `parents` (author / committer default to the App's bot identity). */
  async createCommit(owner: string, repo: string, input: CreateCommitInput): Promise<GitCommit> {
    const body: Record<string, unknown> = { message: input.message, tree: input.tree, parents: [...input.parents] };
    if (input.author !== undefined) body.author = input.author;
    if (input.committer !== undefined) body.committer = input.committer;
    const { data } = await this.#send("POST", `${repoPath(owner, repo)}/git/commits`, body);
    return readGitCommit(data);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Reactions
  // -------------------------------------------------------------------------------------------------------------

  async addReaction(owner: string, repo: string, target: ReactionTarget, content: ReactionContent): Promise<Reaction> {
    const base = repoPath(owner, repo);
    const path =
      target.kind === "issue_comment"
        ? `${base}/issues/comments/${seg(target.id)}/reactions`
        : target.kind === "review_comment"
          ? `${base}/pulls/comments/${seg(target.id)}/reactions`
          : `${base}/issues/${seg(target.id)}/reactions`;
    const { data, status } = await this.#send("POST", path, { content });
    const o = asObject(data, "reaction");
    return { id: num(o, "id"), content: str(o, "content") as ReactionContent, created: status === 201 };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Git Data API types
// ---------------------------------------------------------------------------------------------------------------

export interface GitRef {
  /** Full name, e.g. `refs/heads/prunae/fix-pr-7-0a1b2c3d`. */
  ref: string;
  sha: string;
}

export interface GitObjectRef {
  sha: string;
  url: string;
}

export interface GitCommit {
  sha: string;
  treeSha: string;
  parents: string[];
  message: string;
  htmlUrl: string | null;
}

export interface CreateTreeEntry {
  path: string;
  /** `100644` file (default), `100755` executable, `120000` symlink. */
  mode?: "100644" | "100755" | "120000";
  type?: "blob";
  /** Blob SHA; `null` deletes the path. */
  sha?: string | null;
  /** Inline UTF-8 content instead of a blob SHA. */
  content?: string;
}

export interface GitIdentity {
  name: string;
  email: string;
  date?: string;
}

export interface CreateCommitInput {
  message: string;
  tree: string;
  parents: readonly string[];
  author?: GitIdentity;
  committer?: GitIdentity;
}

export interface CreateReviewCommentInput {
  body: string;
  commitId: string;
  path: string;
  line: number;
  startLine?: number;
  side?: DiffSide;
}

function stripRefsPrefix(ref: string): string {
  return ref.replace(/^\/+/, "").replace(/^refs\//, "");
}

function readGitRef(value: unknown): GitRef {
  const o = asObject(value, "git ref");
  return { ref: str(o, "ref"), sha: str(asObject(o.object, "git ref object"), "sha") };
}

function readGitCommit(value: unknown): GitCommit {
  const o = asObject(value, "git commit");
  const parents = Array.isArray(o.parents) ? o.parents.filter(isObject).map((p) => str(p, "sha")) : [];
  return {
    sha: str(o, "sha"),
    treeSha: str(asObject(o.tree, "git commit tree"), "sha"),
    parents,
    message: optStr(o, "message") ?? "",
    htmlUrl: optStr(o, "html_url"),
  };
}

/** Client authenticated as a GitHub App installation (401 → token invalidated and retried once). */
export function createInstallationClient(
  app: InstallationTokenProvider,
  installationId: InstallationId,
  options: Omit<GitHubClientOptions, "auth"> = {},
): GitHubClient {
  return new GitHubClient({ ...options, auth: { app, installationId } });
}
