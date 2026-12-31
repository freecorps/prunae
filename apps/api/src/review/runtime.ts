/**
 * Runtime dependencies of the staged review that differ between production and tests.
 *
 * Production: the GitHub App installation client (credentials from the Worker env, installation from the global
 * directory), the global `fetch` for LLM calls, `Date.now`, and the default budget/lookup limits.
 *
 * Tests (and future service-binding transports) install overrides with `setReviewRuntime`. The override lives on
 * `globalThis` under a registry symbol, so it is shared by every module instance in the isolate (the test runner and
 * the Worker's Durable Objects run in the same isolate under `@cloudflare/vitest-plugin`).
 */
import type { ChunkOptions, FilterOptions, VerificationPolicy } from "@freecorps/prunae-core";
import type { SnapshotSource } from "../context/snapshotCache.ts";
import type { GitHubClient } from "../github/client.ts";
import type { FetchLike } from "../llm/client.ts";
import type { BudgetSettings } from "./budget.ts";
import type { GenerationSettings } from "./focus.ts";
import type { LookupLimits } from "./lookups.ts";

/**
 * The GitHub surface the pipeline uses. Check-run and review methods are optional: an adapter without them skips the
 * check run, or publishing the review (findings are still graded, grouped and given a verdict).
 */
export type ReviewGitHub = SnapshotSource &
  Pick<GitHubClient, "getPullRequest" | "getPullRequestDiff"> &
  Partial<
    Pick<
      GitHubClient,
      | "linkedIssues"
      | "failedWorkflowJob"
      | "jobLog"
      // Package index (cross-repository intelligence): the head of the default branch and its files, in one request.
      | "headCommit"
      | "sourceArchive"
      | "listPullRequestFiles"
      | "canWrite"
      | "approvalState"
      | "compareCommits"
      | "compareCommitsDiff"
      | "createCheckRun"
      | "updateCheckRun"
      | "submitPullRequestReview"
      | "withdrawChangeRequests"
      | "listPullRequestReviewComments"
      // Peer recall (Epic 7): every reviewer's inline comments on a merged PR.
      | "listPullRequestComments"
      // `@prunae` chat and thread verification (Epic 5): replies, reactions, thread resolution.
      | "createIssueComment"
      | "replyToReviewComment"
      | "addReaction"
      | "listReviewThreads"
      | "resolveReviewThread"
      // `@prunae fix` (Epic 8): suggestions and fix-branch commits through the Git Data API.
      | "getFileText"
      | "createReviewComment"
      | "getRef"
      | "createRef"
      | "updateRef"
      | "getGitCommit"
      | "createBlob"
      | "createTree"
      | "createCommit"
    >
  >;

export interface ReviewGitHubRequest {
  owner: string;
  repo: string;
  /** From the global directory; `null` when the repository has no known installation. */
  installationId: number | null;
  env: Readonly<Record<string, unknown>>;
}

export interface ReviewRuntime {
  /** Builds the GitHub adapter for one repository. */
  github?: (request: ReviewGitHubRequest) => ReviewGitHub | Promise<ReviewGitHub>;
  /** Transport for LLM calls (defaults to the global `fetch`). */
  llmFetch?: FetchLike;
  now?: () => number;
  /** Overrides on top of the repository's `timeBudgetSeconds`. */
  budget?: Partial<BudgetSettings>;
  /** How often a running stage reports that it is alive, and how long its silence may last. */
  stageWatch?: { beatMs: number; silentMs: number };
  lookupLimits?: Partial<LookupLimits>;
  chunk?: ChunkOptions;
  filter?: FilterOptions;
  /** Context Pack token budget per part (default 16 000). */
  contextPackTokens?: number;
  /** Output cap per LLM call. */
  maxOutputTokens?: number;
  /** Sleep used between refusal retries. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Opt in to thinking on open-ended review turns for models whose profile turns it off there
   * (`openEndedThinking: false`, e.g. DeepSeek).
   */
  openEndedThinking?: boolean;
  /** Overrides of the verification policy (thresholds and severity ceilings; the profile sets `inline` and the likely floor). */
  verificationPolicy?: Partial<VerificationPolicy>;
  /** Inline comments per review before the rest move to the summary (default 15). */
  maxInlineComments?: number;
  /** Distinct drafts verified per review before lower-priority ones are skipped (default 25). */
  maxVerifiedDrafts?: number;
  /** Overrides the review profile's generation knobs (tests and the offline eval). */
  generation?: Partial<GenerationSettings>;
  /** Learned rules ranked into each part's Context Pack (default 8). */
  learnedRulesPerPart?: number;
  /** Transport for OSV advisory queries (defaults to the global `fetch`). */
  osvFetch?: FetchLike;
  /** Transport for Cloudflare Browser Rendering / Workers AI and preview probes (defaults to the global `fetch`). */
  cloudflareFetch?: FetchLike;
  /**
   * Browser Rendering credentials overriding `CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN`; `null` forces the
   * unconfigured path.
   */
  browserRendering?: { accountId: string; apiToken: string } | null;
}

const REGISTRY = Symbol.for("prunae.review.runtime");

type Registry = { [REGISTRY]?: ReviewRuntime };

/** Installs (or with `null`, clears) runtime overrides for this isolate. */
export function setReviewRuntime(runtime: ReviewRuntime | null): void {
  const g = globalThis as Registry;
  if (runtime === null) delete g[REGISTRY];
  else g[REGISTRY] = runtime;
}

export function getReviewRuntime(): ReviewRuntime {
  return (globalThis as Registry)[REGISTRY] ?? {};
}

/** A setup problem that makes the review impossible (reported on the review, never retried). */
export class ReviewSetupError extends Error {
  override name = "ReviewSetupError";
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
