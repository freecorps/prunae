import { makeFunctionReference } from "@freecorps/ember-client";
import { repoLayerFromRow, type ProfileLayer, type RepoFileOverrides } from "@freecorps/prunae-core/profile";
import { createContext, useContext, useEffect } from "react";
import type {
  FindingFeedback,
  FindingRow,
  PackageLocations,
  RepositoryRow,
  ReviewDetail,
  ReviewPartRow,
  ReviewRow,
} from "@/components/reviews/types";

/* -------------------------------------------------------------------------------------------------------------------
 * Live Ember function references
 *
 * The web app never type-checks server code, so these mirror `apps/api/ember/{repos,reviews}.ts` by hand: the
 * row shapes below are the subset of `Doc<"repositories" | "reviews" | "reviewParts" | "findings">` the dashboard
 * reads. All of them run on the active org's shard (`org:<key>`).
 * ----------------------------------------------------------------------------------------------------------------- */

export interface LiveRepositoryDoc {
  _id: string;
  githubRepoId: number;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  enabled: boolean;
  autoReview: boolean;
  timeBudgetSeconds: number;
  reviewProfile?: unknown;
  reviewModel?: string;
  mechanicalModel?: string;
  reviewInstructions?: string;
  updatedAt: number;
}

/** The org layer of review profiles (`profiles:getOrgDefaults`). */
export interface OrgAutomation {
  /** Repositories the GitHub App gains access to start with auto-review on. */
  autoReviewNewRepos: boolean;
  /** Draft pull requests are reviewed like any other. */
  reviewDrafts: boolean;
}

export interface OrgProfile {
  values: ProfileLayer;
  repoFileOverrides: RepoFileOverrides;
}

export interface LiveReviewDoc {
  _id: string;
  repoId: string;
  prNumber: number;
  prTitle: string;
  prAuthor: string;
  headSha: string;
  trigger: ReviewRow["trigger"];
  status: ReviewRow["status"];
  verdict?: ReviewRow["verdict"];
  approvalWithheld?: boolean;
  approvedOnGitHub?: boolean;
  githubReviewId?: number;
  r2TraceKey?: string;
  filesChanged: number;
  filesReviewed: number;
  filesSkipped: number;
  findingsPosted: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  totalReasoningTokens: number;
  estimatedUsd: number;
  estimatedPlanCredits: number;
  startedAt: number;
  completedAt?: number;
  error?: string;
}

export interface LiveReviewPartDoc {
  _id: string;
  partIndex: number;
  files: string[];
  status: ReviewPartRow["status"];
  hedged: boolean;
  degraded: boolean;
  lookupCalls: number;
  findingsDrafted: number;
  durationMs?: number;
  error?: string;
}

export interface LiveFindingDoc {
  _id: string;
  path: string;
  line: number;
  endLine?: number;
  severity: FindingRow["severity"];
  category: string;
  confidence: number;
  title: string;
  body: string;
  suggestion?: string;
  groupKey?: string;
  critiqueGrade?: FindingRow["critiqueGrade"];
  verifier?: NonNullable<FindingRow["verifier"]>;
  status: FindingRow["status"];
  githubCommentId?: number;
}

export interface LiveReviewGet {
  intent?: ReviewDetail["intent"];
  ci?: ReviewDetail["ci"];
  regressions?: ReviewDetail["regressions"];
  packages?: ReviewDetail["packages"];
  repeats?: ReviewDetail["repeats"];
  review: LiveReviewDoc;
  parts: LiveReviewPartDoc[];
  findings: LiveFindingDoc[];
}

type ReviewSettingsUpdate = { repoId: string; autoReview?: boolean; timeBudgetSeconds?: number };

export const LIVE_REFS = {
  reposList: makeFunctionReference<"query", Record<string, never>, LiveRepositoryDoc[]>("repos:list"),
  updateReviewSettings: makeFunctionReference<"mutation", { updates: ReviewSettingsUpdate[] }, null>(
    "repos:updateReviewSettings",
  ),
  reviewsListByRepo: makeFunctionReference<"query", { repoId: string }, LiveReviewDoc[]>("reviews:listByRepo"),
  reviewsGet: makeFunctionReference<"query", { reviewId: string }, LiveReviewGet | null>("reviews:get"),
  /** Finding feedback (accept / dismiss). Lands with the learned-rules loop; until then the call fails loudly. */
  findingSnippet: makeFunctionReference<"action", { findingId: string }, { code: string; startLine: number } | null>(
    "findings:snippet",
  ),
  packageLocations: makeFunctionReference<
    "action",
    { reviewId: string; githubAccessToken?: string },
    PackageLocations | null
  >("packageAlerts:locations"),
  findingFeedback: makeFunctionReference<"mutation", { findingId: string; feedback: FindingFeedback }, null>(
    "findings:feedback",
  ),
  automation: makeFunctionReference<"query", Record<string, never>, OrgAutomation>("profiles:getAutomation"),
  setAutomation: makeFunctionReference<"mutation", Partial<OrgAutomation>, null>("profiles:setAutomation"),
  orgDefaults: makeFunctionReference<"query", Record<string, never>, OrgProfile>("profiles:getOrgDefaults"),
  setOrgDefaults: makeFunctionReference<
    "mutation",
    { values: ProfileLayer; repoFileOverrides?: RepoFileOverrides },
    null
  >("profiles:setOrgDefaults"),
  setRepoProfile: makeFunctionReference<"mutation", { repoId: string; values: ProfileLayer }, null>(
    "profiles:setRepoProfile",
  ),
} as const;

/* -------------------------------------------------------------------------------------------------------------------
 * Mapping live documents to dashboard rows
 * ----------------------------------------------------------------------------------------------------------------- */

export function toRepositoryRow(doc: LiveRepositoryDoc): RepositoryRow {
  return {
    id: doc._id,
    githubRepoId: doc.githubRepoId,
    owner: doc.owner,
    name: doc.name,
    fullName: doc.fullName,
    defaultBranch: doc.defaultBranch,
    enabled: doc.enabled,
    autoReview: doc.autoReview,
    timeBudgetSeconds: doc.timeBudgetSeconds,
    reviewLayer: repoLayerFromRow(doc).layer,
    updatedAt: doc.updatedAt,
  };
}

/** Older reviews only say when the approval was held back, not when it went out: without a word they count as approved. */
function approvalWithheld(doc: LiveReviewDoc): boolean {
  return doc.verdict === "approve" && !(doc.approvedOnGitHub ?? !doc.approvalWithheld);
}

export function toReviewRow(doc: LiveReviewDoc, repoFullName: string): ReviewRow {
  return {
    id: doc._id,
    repoId: doc.repoId,
    repoFullName,
    prNumber: doc.prNumber,
    prTitle: doc.prTitle,
    prAuthor: doc.prAuthor,
    headSha: doc.headSha,
    trigger: doc.trigger,
    status: doc.status,
    ...(doc.verdict ? { verdict: doc.verdict } : {}),
    ...(approvalWithheld(doc) ? { approvalWithheld: true } : {}),
    filesChanged: doc.filesChanged,
    filesReviewed: doc.filesReviewed,
    filesSkipped: doc.filesSkipped,
    findingsPosted: doc.findingsPosted,
    tokens: {
      input: doc.totalInputTokens,
      cached: doc.totalCachedTokens,
      output: doc.totalOutputTokens,
      reasoning: doc.totalReasoningTokens,
    },
    estimatedUsd: doc.estimatedUsd,
    estimatedPlanCredits: doc.estimatedPlanCredits,
    startedAt: doc.startedAt,
    ...(doc.completedAt !== undefined ? { completedAt: doc.completedAt } : {}),
    ...(doc.error ? { error: doc.error } : {}),
    ...(doc.r2TraceKey ? { r2TraceKey: doc.r2TraceKey } : {}),
    ...(doc.githubReviewId !== undefined ? { githubReviewId: doc.githubReviewId } : {}),
  };
}

export function toReviewDetail(value: LiveReviewGet, repoFullName: string): ReviewDetail {
  return {
    ...(value.intent?.length ? { intent: value.intent } : {}),
    ...(value.ci?.length ? { ci: value.ci } : {}),
    ...(value.regressions ? { regressions: value.regressions } : {}),
    ...(value.packages ? { packages: value.packages } : {}),
    ...(value.repeats ? { repeats: value.repeats } : {}),
    review: toReviewRow(value.review, repoFullName),
    parts: value.parts.map(({ _id, ...part }) => ({ id: _id, ...part })).sort((a, b) => a.partIndex - b.partIndex),
    findings: value.findings.map(({ _id, ...finding }) => ({ id: _id, ...finding })),
    // Skip reasons and `stage_left_out` notices live in the R2 trace; the row only carries the count.
    diagnostics: { skipped: [], notices: [] },
  };
}

/* -------------------------------------------------------------------------------------------------------------------
 * Context
 * ----------------------------------------------------------------------------------------------------------------- */

export type ReviewsDataMode = "live" | "preview";

export interface ReviewsDataValue {
  mode: ReviewsDataMode;
  /** True until the first live snapshot of the repository list arrives. */
  loading: boolean;
  /** True until every repository's reviews arrived (or failed): `reviews` may still be missing some. */
  reviewsLoading: boolean;
  /** Set when the live API refused the repositories or some repository's reviews. */
  error: string | null;
  repositories: RepositoryRow[];
  /** Newest first, across every repository of the active org. */
  reviews: ReviewRow[];
  /** The detail of a watched review: `undefined` while it loads, `null` when it does not exist. */
  detailFor: (reviewId: string) => ReviewDetail | null | undefined;
  /** Subscribes to one review's parts and findings (master-detail keeps a single one watched). */
  watch: (reviewId: string | null) => void;
  updateReviewSettings: (updates: ReviewSettingsUpdate[]) => Promise<boolean>;
  sendFeedback: (findingId: string, feedback: FindingFeedback) => Promise<boolean>;
  /** The code around a finding, or `null` when the diff does not show it. Rejects when it could not be read. */
  loadSnippet: (findingId: string) => Promise<{ code: string; startLine: number } | null>;
  /** The org's review defaults: `undefined` while loading, `null` when unavailable. */
  orgProfile: OrgProfile | null | undefined;
  /** When automatic reviews start. `undefined` while loading, `null` when unavailable. */
  automation: OrgAutomation | null | undefined;
  saveAutomation: (patch: Partial<OrgAutomation>) => Promise<boolean>;
  /** Replaces the org layer (and, when given, the `.prunae.yaml` cost guard). */
  saveOrgProfile: (values: ProfileLayer, repoFileOverrides?: RepoFileOverrides) => Promise<boolean>;
  /** Replaces one repository's layer. */
  saveRepoProfile: (repoId: string, values: ProfileLayer) => Promise<boolean>;
}

export const ReviewsDataContext = createContext<ReviewsDataValue | null>(null);

/** Repositories and reviews of the active org: live Ember subscriptions, or the preview workspace's data. */
export function useReviewsData(): ReviewsDataValue {
  const ctx = useContext(ReviewsDataContext);
  if (!ctx) throw new Error("useReviewsData must be used inside <ReviewsDataProvider>");
  return ctx;
}

/** One review's live stages, parts and findings. */
export function useReviewDetail(reviewId: string | null): ReviewDetail | null | undefined {
  const { watch, detailFor } = useReviewsData();
  useEffect(() => {
    watch(reviewId);
  }, [watch, reviewId]);
  return reviewId ? detailFor(reviewId) : null;
}
