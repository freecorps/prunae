import { repoLayerFromRow, type ProfileLayer } from "@freecorps/prunae-core/profile";
import type { OrgProfile } from "@/lib/use-reviews-data";
import type {
  FindingRow,
  RepositoryRow,
  ReviewDetail,
  ReviewDiagnostics,
  ReviewPartRow,
  ReviewRow,
  TokenTotals,
} from "./types";

/**
 * Preview workspace data: what the dashboard shows without a backend. Kept apart from the live Ember adapter
 * (`@/lib/use-reviews-data`) so nothing here can leak into a live session.
 */
export interface PreviewState {
  repositories: RepositoryRow[];
  reviews: ReviewRow[];
  details: Record<string, ReviewDetail>;
}

const MIN = 60_000;
const HOUR = 60 * MIN;

const NO_DIAGNOSTICS: ReviewDiagnostics = { skipped: [], notices: [] };

/** The preview workspace's org review defaults (models mirror the preview Costs & Models roles). */
export const PREVIEW_ORG_PROFILE: OrgProfile = {
  values: {
    "models.review.model": "deepseek-v4.1-flash",
    "paths.ignore": ["**/__snapshots__/**"],
  },
  repoFileOverrides: "behavior",
};

/** Per-repository review-profile overrides of the preview workspace. */
const PREVIEW_REPO_PROFILES: Readonly<Record<string, ProfileLayer>> = {
  repo_prunae: { level: "thorough", instructions: "Every pipeline stage must stay within its time budget." },
  repo_opendesign: { "comments.nits": "off", "paths.ignore": ["generated/**"] },
  repo_infra: { level: "quiet", "passes.system": false },
};

/** A repository row with its review layer (legacy budget folded in, as the live adapter does). */
function repository(row: Omit<RepositoryRow, "reviewLayer">): RepositoryRow {
  const reviewProfile = PREVIEW_REPO_PROFILES[row.id];
  return {
    ...row,
    reviewLayer: repoLayerFromRow({
      timeBudgetSeconds: row.timeBudgetSeconds,
      ...(reviewProfile ? { reviewProfile } : {}),
    }).layer,
  };
}

function tokens(input: number, cached: number, output: number, reasoning: number): TokenTotals {
  return { input, cached, output, reasoning };
}

function part(
  reviewId: string,
  partIndex: number,
  files: string[],
  rest: Partial<Omit<ReviewPartRow, "id" | "partIndex" | "files">> = {},
): ReviewPartRow {
  return {
    id: `${reviewId}_p${partIndex}`,
    partIndex,
    files,
    status: "completed",
    hedged: false,
    degraded: false,
    lookupCalls: rest.lookups?.length ?? 0,
    findingsDrafted: 0,
    ...rest,
  };
}

export function createPreviewState(now: number): PreviewState {
  const repositories: RepositoryRow[] = [
    repository({
      id: "repo_prunae",
      githubRepoId: 901_201,
      owner: "freecorps",
      name: "prunae",
      fullName: "freecorps/prunae",
      defaultBranch: "main",
      enabled: true,
      autoReview: true,
      timeBudgetSeconds: 300,
      updatedAt: now - 2 * HOUR,
    }),
    repository({
      id: "repo_ember",
      githubRepoId: 901_202,
      owner: "freecorps",
      name: "ember",
      fullName: "freecorps/ember",
      defaultBranch: "main",
      enabled: true,
      autoReview: true,
      timeBudgetSeconds: 300,
      updatedAt: now - 26 * HOUR,
    }),
    repository({
      id: "repo_opendesign",
      githubRepoId: 901_203,
      owner: "freecorps",
      name: "opendesign-sdk",
      fullName: "freecorps/opendesign-sdk",
      defaultBranch: "trunk",
      enabled: true,
      autoReview: true,
      timeBudgetSeconds: 240,
      updatedAt: now - 3 * 24 * HOUR,
    }),
    repository({
      id: "repo_infra",
      githubRepoId: 901_204,
      owner: "freecorps",
      name: "infra",
      fullName: "freecorps/infra",
      defaultBranch: "main",
      enabled: true,
      autoReview: false,
      timeBudgetSeconds: 180,
      updatedAt: now - 9 * 24 * HOUR,
    }),
    repository({
      id: "repo_site",
      githubRepoId: 901_205,
      owner: "freecorps",
      name: "legacy-site",
      fullName: "freecorps/legacy-site",
      defaultBranch: "master",
      enabled: false,
      autoReview: false,
      timeBudgetSeconds: 300,
      updatedAt: now - 40 * 24 * HOUR,
    }),
  ];

  /* ── 1. Live: freecorps/prunae #142, parts streaming in ──────────────────────────────────────────────────────── */
  const live: ReviewRow = {
    id: "rev_prunae_142",
    repoId: "repo_prunae",
    repoFullName: "freecorps/prunae",
    prNumber: 142,
    prTitle: "feat(review): stream part progress to the dashboard",
    prAuthor: "lin-park",
    headSha: "9c41e0b7d2a35f1e8c0b6a4d2e9f7a1c3b5d8e60",
    trigger: "synchronize",
    status: "reviewing",
    filesChanged: 14,
    filesReviewed: 7,
    filesSkipped: 2,
    findingsPosted: 0,
    tokens: tokens(48_210, 31_400, 5_920, 3_480),
    estimatedUsd: 0.03,
    estimatedPlanCredits: 0.008,
    startedAt: now - 72_000,
    r2TraceKey: "traces/org_freecorps/rev_prunae_142/9c41e0b.jsonl",
  };
  const liveParts: ReviewPartRow[] = [
    part(live.id, 0, ["apps/api/ember/reviewPipeline.ts", "apps/api/ember/reviews.ts"], {
      findingsDrafted: 2,
      durationMs: 18_400,
      lookups: [
        { tool: "read_file", target: "apps/api/ember/schema.ts" },
        { tool: "find_usages", target: "markStatus" },
        { tool: "find_usages", target: "ACTIVE_REVIEW_STATUSES" },
      ],
    }),
    part(live.id, 1, ["apps/web/src/lib/use-reviews-data.ts", "apps/web/src/views/reviews-view.tsx"], {
      hedged: true,
      findingsDrafted: 1,
      durationMs: 24_900,
      lookups: [
        { tool: "read_file", target: "apps/web/src/lib/ember.tsx" },
        { tool: "find_usages", target: "useQuery" },
      ],
    }),
    part(live.id, 2, ["packages/core/src/chunking.ts", "packages/core/src/verdict.ts"], {
      status: "running",
      lookups: [{ tool: "read_file", target: "packages/core/src/types.ts" }],
    }),
    part(live.id, 3, ["apps/web/src/components/reviews/pipeline-timeline.tsx"], { status: "pending" }),
  ];

  /* ── 2. freecorps/ember #318 — request changes, proven findings ─────────────────────────────────────────────── */
  const blocked: ReviewRow = {
    id: "rev_ember_318",
    repoId: "repo_ember",
    repoFullName: "freecorps/ember",
    prNumber: 318,
    prTitle: "fix(workflows): resume step after DO eviction loses journal cursor",
    prAuthor: "okafor",
    headSha: "e17aa30f9b2c4d6e8f0a1b3c5d7e9f1a2b4c6d8e",
    trigger: "opened",
    status: "completed",
    verdict: "request_changes",
    filesChanged: 9,
    filesReviewed: 9,
    filesSkipped: 1,
    findingsPosted: 4,
    tokens: tokens(91_340, 62_880, 11_204, 8_960),
    estimatedUsd: 0.04,
    estimatedPlanCredits: 0.011,
    startedAt: now - 47 * MIN,
    completedAt: now - 47 * MIN + 134_000,
    r2TraceKey: "traces/org_freecorps/rev_ember_318/e17aa30.jsonl",
    githubReviewId: 2_208_114_901,
  };
  const blockedFindings: FindingRow[] = [
    {
      id: "fnd_318_1",
      path: "packages/workflows/src/journal.ts",
      line: 212,
      endLine: 219,
      severity: "critical",
      category: "correctness",
      confidence: 0.94,
      title: "Journal cursor is read before the eviction fence",
      body: "`resumeStep` reads `cursor` from the in-memory journal before awaiting `fence()`. After an eviction the object is rebuilt with an empty journal, so the read returns 0 and the step replays from the start: side effects already acknowledged run twice.",
      snippet: {
        language: "typescript",
        startLine: 210,
        code: `export async function resumeStep(ctx: StepContext, id: StepId) {
  const journal = ctx.journal(id);
  const cursor = journal.cursor; // read before the fence
  await ctx.fence();
  return replayFrom(journal, cursor);
}`,
      },
      suggestion: `export async function resumeStep(ctx: StepContext, id: StepId) {
  await ctx.fence();
  const journal = await ctx.loadJournal(id);
  return replayFrom(journal, journal.cursor);
}`,
      groupKey: "cursor-before-fence",
      critiqueGrade: "proven",
      status: "posted",
      githubCommentId: 1_884_120_311,
    },
    {
      id: "fnd_318_1b",
      path: "packages/workflows/src/replay.ts",
      line: 88,
      severity: "critical",
      category: "correctness",
      confidence: 0.9,
      title: "Journal cursor is read before the eviction fence",
      body: "Same ordering in `replayPending`.",
      groupKey: "cursor-before-fence",
      critiqueGrade: "proven",
      status: "posted",
      githubCommentId: 1_884_120_312,
    },
    {
      id: "fnd_318_2",
      path: "packages/workflows/src/step.ts",
      line: 141,
      severity: "high",
      category: "correctness",
      confidence: 0.88,
      title: "Retry counter resets when a step is rehydrated",
      body: "`attempts` is initialised from the step options instead of the persisted row, so a step that failed twice before an eviction gets its full retry budget back. Load it from `stepRow.attempts`.",
      snippet: {
        language: "typescript",
        startLine: 139,
        code: `const state: StepState = {
  id,
  attempts: options.retries ?? 0,
  startedAt: ctx.now,
};`,
      },
      suggestion: `const state: StepState = {
  id,
  attempts: stepRow?.attempts ?? 0,
  startedAt: stepRow?.startedAt ?? ctx.now,
};`,
      critiqueGrade: "proven",
      status: "posted",
      githubCommentId: 1_884_120_350,
    },
    {
      id: "fnd_318_3",
      path: "packages/workflows/src/journal.ts",
      line: 240,
      severity: "medium",
      category: "performance",
      confidence: 0.71,
      title: "Resume scans the whole journal on every wake-up",
      body: "`loadJournal` walks every entry to find the cursor. Long-running workflows pay O(n) on each resume; the cursor is already stored on the step row.",
      snippet: {
        language: "typescript",
        startLine: 238,
        code: `for (const entry of ctx.storage.list({ prefix: journalKey(id) })) {
  if (entry.done) cursor = entry.seq;
}`,
      },
      critiqueGrade: "likely",
      status: "posted",
      githubCommentId: 1_884_120_402,
    },
    {
      id: "fnd_318_4",
      path: "packages/workflows/test/resume.test.ts",
      line: 12,
      severity: "low",
      category: "tests",
      confidence: 0.62,
      title: "No test evicts the object between two steps",
      body: "The new tests resume within one object lifetime. Add a case that calls `runtime.evict()` after the first step acknowledges.",
      critiqueGrade: "likely",
      status: "draft",
    },
    {
      id: "fnd_318_5",
      path: "packages/workflows/src/step.ts",
      line: 96,
      severity: "info",
      category: "naming",
      confidence: 0.4,
      title: "Speculative refactor of `runStep` naming",
      body: "`runStep` also records the step, so its name hides a write.",
      critiqueGrade: "dismissed",
      verifier: {
        verdict: "refuted",
        reachable: false,
        actionable: false,
        decidingLines: ["packages/workflows/src/step.ts:88"],
        reason: "The doc comment on `runStep` already says it journals the result.",
      },
      status: "dismissed",
    },
  ];

  /* ── 3. freecorps/ember #315 — partial, degraded fallback ───────────────────────────────────────────────────── */
  const partial: ReviewRow = {
    id: "rev_ember_315",
    repoId: "repo_ember",
    repoFullName: "freecorps/ember",
    prNumber: 315,
    prTitle: "perf(sync): batch subscription diffs per tick",
    prAuthor: "ada-l",
    headSha: "41b9d0c2e4f6a8b0c1d3e5f7a9b1c3d5e7f9a0b2",
    trigger: "mention",
    status: "completed",
    verdict: "partial",
    filesChanged: 31,
    filesReviewed: 22,
    filesSkipped: 6,
    findingsPosted: 2,
    tokens: tokens(164_020, 98_300, 18_744, 21_610),
    estimatedUsd: 0.09,
    estimatedPlanCredits: 0.026,
    startedAt: now - 3 * HOUR,
    completedAt: now - 3 * HOUR + 300_000,
    r2TraceKey: "traces/org_freecorps/rev_ember_315/41b9d0c.jsonl",
    githubReviewId: 2_207_993_420,
  };
  const partialParts: ReviewPartRow[] = [
    part(partial.id, 0, ["packages/sync/src/batcher.ts", "packages/sync/src/tick.ts"], {
      findingsDrafted: 2,
      durationMs: 41_200,
      lookups: [
        { tool: "find_usages", target: "flushDiffs" },
        { tool: "read_file", target: "packages/sync/src/subscription.ts" },
      ],
    }),
    part(
      partial.id,
      1,
      ["packages/sync/src/subscription.ts", "packages/sync/src/diff.ts", "packages/sync/src/wire.ts"],
      {
        status: "degraded",
        degraded: true,
        hedged: true,
        findingsDrafted: 1,
        durationMs: 96_800,
        error: "Thinking call timed out after 90s; answered by the non-thinking fallback.",
        lookups: [{ tool: "read_file", target: "packages/sync/src/wire.ts" }],
      },
    ),
    part(partial.id, 2, ["packages/sync/test/batcher.test.ts"], {
      findingsDrafted: 0,
      durationMs: 12_300,
    }),
    part(partial.id, 3, ["packages/client/src/socket.ts", "packages/client/src/queue.ts"], {
      status: "failed",
      error: "Time budget (300s) reached before this part started.",
    }),
  ];
  const partialFindings: FindingRow[] = [
    {
      id: "fnd_315_1",
      path: "packages/sync/src/batcher.ts",
      line: 58,
      severity: "high",
      category: "correctness",
      confidence: 0.83,
      title: "Diffs queued after `flush()` starts are dropped",
      body: "`pending` is swapped for a fresh array only after the await, so diffs pushed while the flush is in flight land in the array that is cleared on line 64.",
      snippet: {
        language: "typescript",
        startLine: 56,
        code: `async flush() {
  await this.transport.send(this.pending);
  this.pending = [];
}`,
      },
      suggestion: `async flush() {
  const batch = this.pending;
  this.pending = [];
  await this.transport.send(batch);
}`,
      critiqueGrade: "proven",
      status: "posted",
      githubCommentId: 1_883_771_005,
    },
    {
      id: "fnd_315_2",
      path: "packages/sync/src/diff.ts",
      line: 133,
      severity: "medium",
      category: "correctness",
      confidence: 0.64,
      title: "Hedged: equal-length diffs may merge out of order",
      body: "From the degraded fallback, so graded `likely`: `mergeDiffs` sorts by length only; two diffs of equal size keep insertion order, which is not guaranteed by the batcher.",
      critiqueGrade: "likely",
      status: "posted",
      githubCommentId: 1_883_771_042,
    },
  ];
  const partialDiagnostics: ReviewDiagnostics = {
    skipped: [
      { path: "packages/sync/src/__generated__/wire.ts", reason: "generated file" },
      { path: "pnpm-lock.yaml", reason: "lockfile" },
      { path: "packages/sync/fixtures/large-diff.json", reason: "over 2,000 changed lines" },
      { path: "docs/sync.md", reason: "docs-only path filter" },
      { path: "packages/sync/bench/results.csv", reason: "binary or data file" },
      { path: "packages/client/src/legacy/socket.js", reason: "excluded by .prunae.yml" },
    ],
    notices: [
      { stage: "parts", message: "Part 4 left out: the 300s time budget ran out before it started (2 files)." },
      {
        stage: "critique",
        message: "Critique graded 3 of 3 drafts; findings from the degraded part were capped at `likely`.",
      },
    ],
  };

  /* ── 4. freecorps/opendesign-sdk #44 — critiquing now ───────────────────────────────────────────────────────── */
  const critiquing: ReviewRow = {
    id: "rev_od_44",
    repoId: "repo_opendesign",
    repoFullName: "freecorps/opendesign-sdk",
    prNumber: 44,
    prTitle: "feat: per-stage plan credit multipliers",
    prAuthor: "ada-l",
    headSha: "7d2f5a8c1e3b6d9f0a2c4e6b8d0f1a3c5e7b9d1f",
    trigger: "mention",
    status: "critiquing",
    filesChanged: 6,
    filesReviewed: 6,
    filesSkipped: 0,
    findingsPosted: 0,
    tokens: tokens(38_100, 20_960, 4_310, 2_870),
    estimatedUsd: 0.02,
    estimatedPlanCredits: 0.005,
    startedAt: now - 118_000,
    r2TraceKey: "traces/org_freecorps/rev_od_44/7d2f5a8.jsonl",
  };
  const critiquingParts: ReviewPartRow[] = [
    part(critiquing.id, 0, ["credits/multiplier.go", "credits/multiplier_test.go"], {
      findingsDrafted: 2,
      durationMs: 21_700,
      lookups: [
        { tool: "find_usages", target: "StageMultiplier" },
        { tool: "read_file", target: "credits/plan.go" },
      ],
    }),
    part(critiquing.id, 1, ["client/usage.go", "client/usage_test.go", "README.md", "go.mod"], {
      findingsDrafted: 1,
      durationMs: 19_050,
      lookups: [{ tool: "read_file", target: "client/client.go" }],
    }),
  ];

  /* ── 5. freecorps/prunae #139 — approved ────────────────────────────────────────────────────────────────────── */
  const approved: ReviewRow = {
    id: "rev_prunae_139",
    repoId: "repo_prunae",
    repoFullName: "freecorps/prunae",
    prNumber: 139,
    prTitle: "docs: the review pipeline, its budget and the A/B against the agentic loop",
    prAuthor: "lin-park",
    headSha: "dd81e50a3c5e7b9d1f3a5c7e9b1d3f5a7c9e1b3d",
    trigger: "opened",
    status: "completed",
    verdict: "approve",
    filesChanged: 4,
    filesReviewed: 4,
    filesSkipped: 0,
    findingsPosted: 0,
    tokens: tokens(12_400, 8_100, 1_020, 640),
    estimatedUsd: 0.01,
    estimatedPlanCredits: 0.002,
    startedAt: now - 6 * HOUR,
    completedAt: now - 6 * HOUR + 38_000,
    r2TraceKey: "traces/org_freecorps/rev_prunae_139/dd81e50.jsonl",
    githubReviewId: 2_207_550_118,
  };

  /* ── 6. freecorps/prunae #137 — commented ───────────────────────────────────────────────────────────────────── */
  const commented: ReviewRow = {
    id: "rev_prunae_137",
    repoId: "repo_prunae",
    repoFullName: "freecorps/prunae",
    prNumber: 137,
    prTitle: "fix(llm): record the PR walkthrough under its stage",
    prAuthor: "okafor",
    headSha: "e45ca52b7d9f1a3c5e7b9d1f3a5c7e9b1d3f5a7c",
    trigger: "synchronize",
    status: "completed",
    verdict: "comment",
    filesChanged: 7,
    filesReviewed: 7,
    filesSkipped: 0,
    findingsPosted: 1,
    tokens: tokens(29_880, 17_200, 3_400, 2_150),
    estimatedUsd: 0.02,
    estimatedPlanCredits: 0.006,
    startedAt: now - 20 * HOUR,
    completedAt: now - 20 * HOUR + 81_000,
    r2TraceKey: "traces/org_freecorps/rev_prunae_137/e45ca52.jsonl",
    githubReviewId: 2_206_310_772,
  };

  /* ── 7. freecorps/ember #312 — failed ───────────────────────────────────────────────────────────────────────── */
  const failed: ReviewRow = {
    id: "rev_ember_312",
    repoId: "repo_ember",
    repoFullName: "freecorps/ember",
    prNumber: 312,
    prTitle: "chore: move fixtures to R2-backed snapshots",
    prAuthor: "ada-l",
    headSha: "0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c",
    trigger: "opened",
    status: "failed",
    filesChanged: 212,
    filesReviewed: 0,
    filesSkipped: 0,
    findingsPosted: 0,
    tokens: tokens(0, 0, 0, 0),
    estimatedUsd: 0,
    estimatedPlanCredits: 0,
    startedAt: now - 2 * 24 * HOUR,
    completedAt: now - 2 * 24 * HOUR + 6_000,
    error: "GitHub returned 406 for the diff: the pull request exceeds 300 files.",
  };

  const reviews = [live, critiquing, blocked, partial, approved, commented, failed];
  const details: Record<string, ReviewDetail> = {
    [live.id]: {
      review: live,
      parts: liveParts,
      findings: [],
      diagnostics: {
        skipped: [
          { path: "bun.lock", reason: "lockfile" },
          { path: "apps/web/public/og.png", reason: "binary or data file" },
        ],
        notices: [],
      },
    },
    [critiquing.id]: { review: critiquing, parts: critiquingParts, findings: [], diagnostics: NO_DIAGNOSTICS },
    [blocked.id]: {
      review: blocked,
      parts: [
        part(blocked.id, 0, ["packages/workflows/src/journal.ts", "packages/workflows/src/replay.ts"], {
          findingsDrafted: 3,
          durationMs: 38_900,
          lookups: [
            { tool: "read_file", target: "packages/workflows/src/fence.ts" },
            { tool: "find_usages", target: "resumeStep" },
            { tool: "find_usages", target: "replayFrom" },
            { tool: "read_file", target: "packages/workflows/src/storage.ts" },
          ],
        }),
        part(blocked.id, 1, ["packages/workflows/src/step.ts", "packages/workflows/src/types.ts"], {
          findingsDrafted: 2,
          durationMs: 29_400,
          lookups: [
            { tool: "find_usages", target: "StepState" },
            { tool: "read_file", target: "packages/workflows/src/schema.ts" },
          ],
        }),
        part(blocked.id, 2, ["packages/workflows/test/resume.test.ts", "packages/workflows/test/helpers.ts"], {
          hedged: true,
          findingsDrafted: 1,
          durationMs: 33_100,
          lookups: [{ tool: "find_usages", target: "runtime.evict" }],
        }),
      ],
      findings: blockedFindings,
      diagnostics: {
        skipped: [{ path: "packages/workflows/CHANGELOG.md", reason: "docs-only path filter" }],
        notices: [],
      },
    },
    [partial.id]: { review: partial, parts: partialParts, findings: partialFindings, diagnostics: partialDiagnostics },
    [approved.id]: {
      review: approved,
      parts: [
        part(approved.id, 0, ["docs/PIPELINE.md", "docs/BUDGET.md", "docs/AB.md", "AGENTS.md"], { durationMs: 21_800 }),
      ],
      findings: [],
      diagnostics: NO_DIAGNOSTICS,
    },
    [commented.id]: {
      review: commented,
      parts: [
        part(commented.id, 0, ["apps/api/src/llm/gateway.ts", "apps/api/src/llm/stages.ts"], {
          findingsDrafted: 1,
          durationMs: 27_300,
          lookups: [{ tool: "find_usages", target: "recordStage" }],
        }),
        part(commented.id, 1, ["apps/api/test/llm.test.ts"], { durationMs: 14_100 }),
      ],
      findings: [
        {
          id: "fnd_137_1",
          path: "apps/api/src/llm/stages.ts",
          line: 44,
          severity: "low",
          category: "maintainability",
          confidence: 0.58,
          title: "`walkthrough` stage name is a string literal in two places",
          body: 'The stage is recorded as `"walkthrough"` here and in the gateway; export it from `STAGES` so the ledger and the gateway cannot drift.',
          critiqueGrade: "likely",
          status: "posted",
          githubCommentId: 1_881_002_177,
        },
      ],
      diagnostics: NO_DIAGNOSTICS,
    },
    [failed.id]: {
      review: failed,
      parts: [],
      findings: [],
      diagnostics: {
        skipped: [],
        notices: [{ stage: "prepare", message: "Diff fetch refused by GitHub; no parts were planned." }],
      },
    },
  };

  return { repositories, reviews, details };
}

/* -------------------------------------------------------------------------------------------------------------------
 * Simulation: the live preview review advances one step per tick, as a running Workflow would.
 * ----------------------------------------------------------------------------------------------------------------- */

const LIVE_LOOKUPS: Record<number, ReviewPartRow["lookups"]> = {
  2: [
    { tool: "read_file", target: "packages/core/src/types.ts" },
    { tool: "find_usages", target: "chunkFiles" },
  ],
  3: [{ tool: "find_usages", target: "StageStrip" }],
};

function withReview(state: PreviewState, review: ReviewRow, detail: Partial<ReviewDetail>): PreviewState {
  const current = state.details[review.id];
  return {
    ...state,
    reviews: state.reviews.map((r) => (r.id === review.id ? review : r)),
    details: current ? { ...state.details, [review.id]: { ...current, ...detail, review } } : state.details,
  };
}

/** One step of every running preview review; returns the same state when nothing is left to advance. */
export function advancePreview(state: PreviewState, now: number): PreviewState {
  let next = state;
  for (const review of state.reviews) {
    const detail = state.details[review.id];
    if (!detail) continue;
    if (review.status === "reviewing") {
      const running = detail.parts.find((p) => p.status === "running");
      const files = running?.files.length ?? 0;
      const parts = detail.parts.map((p) => {
        if (p === running) {
          return {
            ...p,
            status: "completed" as const,
            durationMs: 16_000 + p.partIndex * 3_100,
            findingsDrafted: p.partIndex % 2,
            lookups: LIVE_LOOKUPS[p.partIndex] ?? p.lookups ?? [],
            lookupCalls: (LIVE_LOOKUPS[p.partIndex] ?? p.lookups ?? []).length,
          };
        }
        return p;
      });
      const pending = parts.find((p) => p.status === "pending");
      const advanced = pending ? parts.map((p) => (p === pending ? { ...p, status: "running" as const } : p)) : parts;
      const updated: ReviewRow = {
        ...review,
        status: pending ? "reviewing" : "critiquing",
        filesReviewed: Math.min(review.filesChanged - review.filesSkipped, review.filesReviewed + files),
        tokens: { ...review.tokens, input: review.tokens.input + 9_400, output: review.tokens.output + 1_210 },
        estimatedUsd: review.estimatedUsd + 0.004,
        estimatedPlanCredits: review.estimatedPlanCredits + 0.001,
      };
      next = withReview(next, updated, { parts: advanced });
    } else if (review.status === "critiquing") {
      next = withReview(next, { ...review, status: "publishing" }, {});
    } else if (review.status === "publishing") {
      const posted = detail.findings.filter((f) => f.status === "posted").length;
      next = withReview(
        next,
        {
          ...review,
          status: "completed",
          verdict: posted > 0 ? "comment" : "approve",
          findingsPosted: posted,
          completedAt: now,
        },
        {},
      );
    }
  }
  return next;
}
