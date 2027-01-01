import { decision, issueSnapshot } from "../src/github/intent.ts";
import { ciDiagnosis } from "../src/github/ciDiagnosis.ts";
import { vBacktestConfig } from "../src/quality/config.ts";
import { vFindingVerifier } from "../src/review/verifierRow.ts";
import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";

const vSeverity = v.union(
  v.literal("critical"),
  v.literal("high"),
  v.literal("medium"),
  v.literal("low"),
  v.literal("info"),
);

const vVerdict = v.union(
  v.literal("approve"),
  v.literal("comment"),
  v.literal("request_changes"),
  v.literal("partial"),
);

const vReviewStatus = v.union(
  v.literal("queued"),
  v.literal("preparing"),
  v.literal("reviewing"),
  v.literal("critiquing"),
  v.literal("publishing"),
  v.literal("completed"),
  v.literal("failed"),
  v.literal("canceled"),
);

const vCritiqueGrade = v.union(
  v.literal("proven"),
  v.literal("likely"),
  v.literal("unverified"),
  v.literal("dismissed"),
);

const vFindingStatus = v.union(
  v.literal("draft"),
  v.literal("posted"),
  v.literal("resolved"),
  v.literal("dismissed"),
);

const vFindingFeedback = v.union(v.literal("helpful"), v.literal("dismiss"));

/** Evidence-gate outcome of a draft finding (`@freecorps/prunae-core` `GATE_OUTCOMES`). */
const vGateOutcome = v.union(
  v.literal("passed"),
  v.literal("reanchored"),
  v.literal("unanchored"),
  v.literal("quote_not_found"),
  v.literal("unchanged_code"),
  v.literal("hedging"),
  v.literal("previously_rejected"),
  v.literal("absence_refuted"),
);

/** Outcome of a whole-fix thread verification (`src/threads/evidence.ts`). */
const vFixVerdict = v.union(v.literal("fixed"), v.literal("still_open"), v.literal("unverifiable"));

/**
 * Governance state of a learned rule. `active` stays the index the pipeline reads; `status` says why a rule is
 * inactive: a `pending` proposal, a `disabled` rule, or a `rejected` proposal kept for de-duplication and audit.
 */
const vRuleStatus = v.union(v.literal("pending"), v.literal("active"), v.literal("disabled"), v.literal("rejected"));

/** One arm's replay of one fixture, as its settle reports it (`error` when it failed). */
/** The commit that corrected a merged pull request, and the head of the push that brought it. */
const correctionFields = { sha: v.string(), kind: v.union(v.literal("revert"), v.literal("fix")), push: v.optional(v.string()) };

const vBacktestArmResult = v.object({
  found: v.number(),
  matched: v.number(),
  latencyMs: v.number(),
  usd: v.number(),
  planCredits: v.number(),
  error: v.optional(v.string()),
});

/** One arm's aggregate over every paired fixture of a run. */
const vBacktestArmScore = v.object({
  precision: v.number(),
  recall: v.number(),
  f1: v.number(),
  truePositives: v.number(),
  falsePositives: v.number(),
  falseNegatives: v.number(),
  latencyP50Ms: v.number(),
  latencyP90Ms: v.number(),
  usd: v.number(),
  planCredits: v.number(),
});

const vPeerSourceKind = v.union(v.literal("bot"), v.literal("human"), v.literal("bugfix"));

const vVisualStatus = v.union(
  v.literal("queued"),
  v.literal("running"),
  v.literal("completed"),
  v.literal("failed"),
  v.literal("skipped_unconfigured"),
);

/** A console message or uncaught page error captured on one route in one viewport. */
const vVisualIssue = v.object({ viewport: v.string(), route: v.string(), message: v.string() });

const vGateDecision = v.union(v.literal("pass"), v.literal("warn"), v.literal("block"));

const vAdvisorySeverity = v.union(
  v.literal("critical"),
  v.literal("high"),
  v.literal("medium"),
  v.literal("low"),
  v.literal("unknown"),
);

const vChatCitation = v.object({
  id: v.string(),
  tool: v.string(),
  label: v.string(),
  detail: v.optional(v.string()),
  href: v.optional(v.string()),
});

/**
 * Prunae schema:
 * - Global routing tables (`installations`, `repoDirectory`, `webhookDeliveries`) live on `global:main`
 *   so unauthenticated GitHub webhooks can resolve `installationId` / `owner/name` -> `org:<key>` deterministically.
 * - All tenant review data (`repositories`, `llmEndpoints`, `reviews`, `reviewParts`, `findings`,
 *   `learnedRules`, `usageLedger` and its rollups) lives in the organization's isolated SQLite Durable Object shard (`org:<key>`).
 * - Large blobs (raw diffs, file snapshots, full LLM traces) live in R2 via Ember files; DO rows store keys only.
 */
export default defineSchema({
  // `org:<key>`: one tenant per organization. The key is the GitHub account login (webhook routing) and, for signed-in
  // callers, the active organization claim (`shard: { org: fromAuth("org") }`).
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    // ── Global directory (global:main) ───────────────────────────────
    installations: defineTable({
      githubInstallationId: v.number(),
      accountLogin: v.string(),
      accountType: v.union(v.literal("Organization"), v.literal("User")),
      orgShardKey: v.string(),
      suspended: v.boolean(),
      updatedAt: v.number(),
    })
      .index("by_installation_id", ["githubInstallationId"])
      .index("by_account_login", ["accountLogin"]),

    repoDirectory: defineTable({
      fullName: v.string(), // e.g. "freecorps/ember" (lowercased)
      githubRepoId: v.number(),
      githubInstallationId: v.number(),
      orgShardKey: v.string(),
      updatedAt: v.number(),
    })
      .index("by_full_name", ["fullName"])
      .index("by_github_repo_id", ["githubRepoId"])
      .index("by_installation_id", ["githubInstallationId"]),

    webhookDeliveries: defineTable({
      deliveryId: v.string(),
      event: v.string(),
      action: v.optional(v.string()),
      receivedAt: v.number(),
    }).index("by_delivery_id", ["deliveryId"]),

    // ── Per-org shard tables (org:<key>) ─────────────────────────────
    repositories: defineTable({
      githubRepoId: v.number(),
      owner: v.string(),
      name: v.string(),
      fullName: v.string(),
      defaultBranch: v.string(),
      enabled: v.boolean(),
      autoReview: v.boolean(),
      reviewInstructions: v.optional(v.string()),
      endpointId: v.optional(v.id("llmEndpoints")),
      reviewModel: v.optional(v.string()),
      mechanicalModel: v.optional(v.string()),
      timeBudgetSeconds: v.number(),
      /**
       * Repository layer of the review profile (`@freecorps/prunae-core` `ProfileLayer`: flat setting keys → values),
       * validated against the settings descriptor on write and on read. `reviewModel`, `mechanicalModel`,
       * `reviewInstructions` and `timeBudgetSeconds` mirror it (rows without it read those columns as the layer).
       */
      reviewProfile: v.optional(v.any()),
      updatedAt: v.number(),
    })
      .index("by_full_name", ["fullName"])
      .index("by_github_repo_id", ["githubRepoId"]),

    llmPoolDemand: defineTable({
      endpointId: v.id("llmEndpoints"),
      low: v.number(),
      chat: v.number(),
    }),

    llmLeases: defineTable({
      endpointId: v.id("llmEndpoints"),
      chat: v.boolean(),
      expiresAt: v.number(),
    }).index("by_endpoint", ["endpointId"]),

    /** A review stage on the LLM lane, until it settles. Its watch restarts it when `aliveAt` stops moving. */
    stageRuns: defineTable({
      reviewId: v.id("reviews"),
      workflowId: v.string(),
      event: v.string(), // where the workflow waits for the result
      workId: v.string(), // the lane item of the current attempt
      attempt: v.number(),
      aliveAt: v.optional(v.number()),
    }),

    llmEndpoints: defineTable({
      name: v.string(),
      provider: v.union(
        v.literal("opendesign"),
        v.literal("routerplus"),
        v.literal("openai"),
        v.literal("anthropic"),
        v.literal("cloudflare-gateway"),
        v.literal("workers-ai"),
        v.literal("openai-compatible"),
      ),
      baseUrl: v.string(),
      secretRef: v.string(), // Worker env secret name or encrypted reference
      planId: v.optional(v.string()), // e.g. "go" | "plus" | "pro" | "max"
      planStartedAt: v.optional(v.number()),
      maxConcurrency: v.number(),
      headroomSlots: v.number(),
      pressure: v.optional(v.object({ slots: v.number(), at: v.number() })),
      costScale: v.number(),
      enabled: v.boolean(),
      // Fallback chain while quota is spent. A RouterPlus destination always uses the Pass model.
      fallbackEndpointId: v.optional(v.id("llmEndpoints")),
      // Set when the provider reported the plan's quota as spent; calls skip to the fallback until then.
      exhaustedUntil: v.optional(v.number()),
      updatedAt: v.number(),
    }).index("by_name", ["name"]),

    intentLinks: defineTable({
      repoId: v.id("repositories"),
      reviewId: v.id("reviews"),
      issueNumber: v.number(),
      prNumber: v.number(),
      snapshot: v.optional(issueSnapshot),
      decisions: v.optional(v.array(decision)),
    }).index("by_pr", ["repoId", "prNumber"]).index("by_review", ["reviewId"]).index("by_issue", ["repoId", "issueNumber"]),

    ciRuns: defineTable({
      repoId: v.id("repositories"),
      installationId: v.number(),
      prNumber: v.number(),
      headSha: v.string(),
      workflowId: v.number(),
      runId: v.number(),
      attempt: v.number(),
      conclusion: v.union(v.literal("failure"), v.literal("timed_out"), v.literal("startup_failure"), v.literal("success")),
      receivedAt: v.number(),
      diagnosis: v.optional(ciDiagnosis),
      finishedAt: v.optional(v.number()),
    }).index("by_workflow", ["repoId", "prNumber", "headSha", "workflowId"]),

    reviews: defineTable({
      /** Consultation of regression memory after the review. Absent: nothing to consult. */
      regressionStatus: v.optional(v.union(v.literal("pending"), v.literal("checked"), v.literal("unavailable"))),
      intentRevision: v.optional(v.number()),
      intentStatus: v.optional(v.union(v.literal("pending"), v.literal("ready"), v.literal("unavailable"), v.literal("ignored"))),
      repoId: v.id("repositories"),
      prNumber: v.number(),
      prTitle: v.string(),
      prAuthor: v.string(),
      baseSha: v.string(),
      headSha: v.string(),
      trigger: v.union(v.literal("opened"), v.literal("synchronize"), v.literal("manual"), v.literal("mention")),
      status: vReviewStatus,
      verdict: v.optional(vVerdict),
      workflowId: v.optional(v.string()),
      githubReviewId: v.optional(v.number()),
      /** Clean, but GitHub did not allow the approval yet (a draft, checks still running). `false` once it approved. */
      approvalWithheld: v.optional(v.boolean()),
      /** Whether the clean review is an approval on GitHub, now. Absent: not clean, or from before this was kept. */
      approvedOnGitHub: v.optional(v.boolean()),
      githubCheckRunId: v.optional(v.number()),
      r2DiffKey: v.optional(v.string()),
      mergeCommitSha: v.optional(v.string()),
      correction: v.optional(v.object(correctionFields)),
      correctionPending: v.optional(v.boolean()),
      /** Later corrections of the same pull request, for regression memory only: a fixture labels the whole diff once. */
      moreCorrections: v.optional(v.array(v.object({ ...correctionFields, dismissed: v.optional(v.boolean()) }))),
      correctionFixture: v.optional(v.id("backtestFixtures")),
      r2TraceKey: v.optional(v.string()),
      filesChanged: v.number(),
      filesReviewed: v.number(),
      filesSkipped: v.number(),
      findingsPosted: v.number(),
      quotaRetryAt: v.optional(v.number()),
      totalInputTokens: v.number(),
      totalCachedTokens: v.number(),
      totalOutputTokens: v.number(),
      totalReasoningTokens: v.number(),
      estimatedUsd: v.number(),
      estimatedPlanCredits: v.number(),
      pulseCounts: v.optional(v.object({
        version: v.optional(v.literal(2)), posted: v.number(), accepted: v.number(), rejected: v.number(), fixed: v.optional(v.number()),
      })),
      startedAt: v.number(),
      /** UTC day of `startedAt`, stamped by `triggers.ts`. Absent only on rows the rollup backfill has not reached. */
      startedDay: v.optional(v.number()),
      completedAt: v.optional(v.number()),
      error: v.optional(v.string()),
      /** Follow-up round (`synchronize`): the most recent completed review of the PR when this one was enqueued. */
      priorReviewId: v.optional(v.id("reviews")),
      /** Partial review of this same revision being resumed by review-rest. */
      resumeFrom: v.optional(v.id("reviews")),
      priorHeadSha: v.optional(v.string()),
      /** `incremental` when only `priorHeadSha...headSha` was reviewed; `full` otherwise (set by `prepare`). */
      diffMode: v.optional(v.union(v.literal("full"), v.literal("incremental"))),
      /** The review that superseded this one (a newer push canceled it). */
      supersededBy: v.optional(v.id("reviews")),
    })
      .index("by_repo_pr", ["repoId", "prNumber"])
      .index("by_repo_started", ["repoId", "startedAt"])
      .index("by_repo_sha", ["repoId", "headSha"])
      .index("by_merge", ["repoId", "mergeCommitSha"])
      .index("by_correction", ["correctionPending"])
      .index("by_status", ["status"])
      .index("by_started", ["startedAt"])
      // Changes only when a review starts or its cost does, so status and file-count updates do not reach its readers.
      .aggregate("cost_by_day", { by: ["startedDay", "repoId"], sum: ["estimatedUsd"] }),

    /** Usage of a review in flight, folded onto its `reviews` row (and deleted) when it ends. See `rollups.ts`. */
    reviewUsage: defineTable({
      reviewId: v.id("reviews"),
      totalInputTokens: v.number(),
      totalCachedTokens: v.number(),
      totalOutputTokens: v.number(),
      totalReasoningTokens: v.number(),
      estimatedUsd: v.number(),
      estimatedPlanCredits: v.number(),
    }).index("by_review", ["reviewId"]),

    reviewParts: defineTable({
      reviewId: v.id("reviews"),
      partIndex: v.number(),
      files: v.array(v.string()),
      status: v.union(
        v.literal("pending"),
        v.literal("running"),
        v.literal("completed"),
        v.literal("degraded"),
        v.literal("failed"),
      ),
      hedged: v.boolean(),
      degraded: v.boolean(),
      lookupCalls: v.number(),
      findingsDrafted: v.number(),
      durationMs: v.optional(v.number()),
      error: v.optional(v.string()),
    }).index("by_review", ["reviewId", "partIndex"]),

    findings: defineTable({
      ruleId: v.optional(v.id("learnedRules")),
      reviewId: v.id("reviews"),
      repoId: v.id("repositories"),
      prNumber: v.number(),
      path: v.string(),
      line: v.number(),
      endLine: v.optional(v.number()),
      severity: vSeverity,
      category: v.string(),
      confidence: v.number(),
      title: v.string(),
      body: v.string(),
      suggestion: v.optional(v.string()),
      groupKey: v.optional(v.string()),
      critiqueGrade: v.optional(vCritiqueGrade),
      /** The per-finding verifier's answer. Absent on rows from before it, and on deterministic findings. */
      verifier: v.optional(vFindingVerifier),
      status: vFindingStatus,
      publication: v.optional(v.union(v.literal("inline"), v.literal("summary"), v.literal("unknown"))),
      retracted: v.optional(v.boolean()),
      githubCommentId: v.optional(v.number()),
      r2EvidenceKey: v.optional(v.string()),
      createdAt: v.number(),
      /** Latest developer feedback (dashboard, reaction or reply classification). */
      feedback: v.optional(vFindingFeedback),
      feedbackReason: v.optional(v.string()),
      feedbackAt: v.optional(v.number()),
      /** Dismissed with this finding: another location of the same issue (`groupKey`). It carries no vote of its own. */
      dismissedWith: v.optional(v.id("findings")),
      /** Latest whole-fix verification of a reply in the finding's thread. */
      verification: v.optional(vFixVerdict),
      resolvedAt: v.optional(v.number()),
      /** `github_thread`: a maintainer resolved the review thread on GitHub (unresolving reopens the finding). */
      resolvedVia: v.optional(v.literal("github_thread")),
      /** Verbatim head-side code the reviewer quoted (`submit_review` `quote`), clipped. */
      quote: v.optional(v.string()),
      /** Enclosing declaration at the anchor (`Class.method`), from the evidence gates. */
      symbol: v.optional(v.string()),
      /** Evidence-gate outcome (`src/review/gates`): kept (`passed`, `reanchored`, `unanchored`) or the drop reason. */
      gateOutcome: v.optional(vGateOutcome),
      /** Why: the evidence behind a drop, the re-anchoring, or why the draft is unanchored. */
      gateDetail: v.optional(v.string()),
    })
      .index("by_review", ["reviewId"])
      .index("by_repo_pr", ["repoId", "prNumber"]),

    /**
     * Fingerprints of findings a maintainer rejected (dismissal, `-1`, `@prunae ignore`, a disputing reply). The
     * evidence gates drop drafts that repeat one (`@freecorps/prunae-core` `matchRejected`).
     */
    rejectedFindings: defineTable({
      repoId: v.id("repositories"),
      prNumber: v.number(),
      findingId: v.id("findings"),
      path: v.string(),
      symbol: v.string(),
      category: v.string(),
      tokens: v.array(v.string()),
      title: v.string(),
      source: v.union(v.literal("dismissal"), v.literal("dispute")),
      createdAt: v.number(),
    })
      .index("by_repo", ["repoId", "createdAt"])
      .index("by_finding", ["findingId"]),

    learnedRules: defineTable({
      repoId: v.optional(v.id("repositories")),
      pathGlob: v.optional(v.string()),
      rule: v.string(),
      rationale: v.optional(v.string()),
      source: v.union(v.literal("manual"), v.literal("feedback"), v.literal("peer-recall")),
      active: v.boolean(),
      /** Explicit governance state (rows written before it existed derive it from `active`). */
      status: v.optional(vRuleStatus),
      /** Where a proposal came from, e.g. `acme/app#12`. */
      origin: v.optional(v.string()),
      /**
       * Scope a peer-recall proposal was made for (a directory glob, `*` for the root), kept when `pathGlob` is
       * rewritten. Absent on rows from before it.
       */
      proposalScope: v.optional(v.string()),
      /** The finding whose feedback proposed this rule. */
      sourceFindingId: v.optional(v.id("findings")),
      hitCount: v.number(),
      dismissCount: v.number(),
      createdAt: v.number(),
      updatedAt: v.number(),
    })
      .index("by_repo_active", ["repoId", "active"])
      .index("by_active", ["active"])
      .index("by_source_finding", ["sourceFindingId"])
      // Meaning of the rule (Workers AI embedding in Vectorize, one namespace per org), searched per review part. Synced
      // by Ember's outbox when `rule` or `active` changes, never by hit counts.
      .vectorIndex("semantic", { embed: "rule", filterFields: ["active"] }),

    /** Per-PR switches set from GitHub (`@prunae ignore`). */
    pullRequestSettings: defineTable({
      repoId: v.id("repositories"),
      prNumber: v.number(),
      ignored: v.boolean(),
      ignoredBy: v.optional(v.string()),
      ignoredReason: v.optional(v.string()),
      updatedAt: v.number(),
    }).index("by_repo_pr", ["repoId", "prNumber"]),

    /**
     * `@prunae` conversations about one pull request: a PR conversation, one inline review thread, or a dashboard
     * thread. Messages live in `chatMessages`.
     */
    chatThreads: defineTable({
      repoId: v.id("repositories"),
      repoFullName: v.string(),
      prNumber: v.number(),
      prTitle: v.string(),
      reviewId: v.optional(v.id("reviews")),
      findingId: v.optional(v.id("findings")),
      origin: v.union(v.literal("github"), v.literal("dashboard")),
      githubSource: v.optional(v.union(v.literal("issue_comment"), v.literal("pull_request_review_comment"))),
      /** Root comment of an inline review thread (replies go under it). */
      githubRootCommentId: v.optional(v.number()),
      createdAt: v.number(),
      updatedAt: v.number(),
    })
      .index("by_repo_pr", ["repoId", "prNumber"])
      .index("by_updated", ["updatedAt"]),

    chatMessages: defineTable({
      threadId: v.id("chatThreads"),
      role: v.union(v.literal("user"), v.literal("assistant")),
      /** `chat`: an answer; `verification`: a whole-fix check; `notice`: a fixed acknowledgement (ignore, errors). */
      kind: v.union(v.literal("chat"), v.literal("verification"), v.literal("notice")),
      text: v.string(),
      status: v.union(v.literal("streaming"), v.literal("done"), v.literal("error")),
      author: v.optional(v.string()),
      /** The GitHub comment this message came from (user) or was posted as (assistant). */
      githubCommentId: v.optional(v.number()),
      /** The comment that triggered an assistant message (for 👀 / 🚀 reactions). */
      triggerCommentId: v.optional(v.number()),
      triggerMessageId: v.optional(v.id("chatMessages")),
      reasoning: v.optional(v.string()),
      reasoningMs: v.optional(v.number()),
      citations: v.optional(v.array(vChatCitation)),
      verdict: v.optional(vFixVerdict),
      /** `llmPool` work item running the answer. */
      workId: v.optional(v.string()),
      error: v.optional(v.string()),
      createdAt: v.number(),
      completedAt: v.optional(v.number()),
    })
      .index("by_thread", ["threadId", "createdAt"])
      .index("by_github_comment", ["githubCommentId"]),

    // ── Quality Lab (Epic 7) ─────────────────────────────────────────
    /**
     * Issues other reviewers raised on a PR Prunae also reviewed (peer bots, human reviewers, post-merge bugfixes),
     * and how Prunae fared on each: `matchedFindingId` when Prunae raised it too, `ruleProposalId` when a miss fed a
     * positive rule proposal.
     */
    peerRecallEntries: defineTable({
      repoId: v.id("repositories"),
      prNumber: v.number(),
      /** Source label: the bot login, `Human reviewers`, or `Post-merge bugfixes`. */
      sourceBot: v.string(),
      sourceKind: vPeerSourceKind,
      sourceCommentId: v.string(),
      author: v.optional(v.string()),
      path: v.string(),
      line: v.number(),
      summary: v.string(),
      severity: v.optional(vSeverity),
      category: v.optional(v.string()),
      ledToCodeChange: v.boolean(),
      matchedFindingId: v.optional(v.id("findings")),
      ruleProposalId: v.optional(v.id("learnedRules")),
      evaluatedAt: v.optional(v.number()),
      createdAt: v.number(),
    })
      .index("by_repo_pr", ["repoId", "prNumber"])
      .index("by_rule", ["ruleProposalId"])
      .index("by_evaluated", ["evaluatedAt"]),

    /** Recall scorecard of one merged PR (aggregated per repo and week by `quality:listPeerRecall`). */
    peerRecallEvaluations: defineTable({
      repoId: v.id("repositories"),
      prNumber: v.number(),
      /** Monday 00:00 UTC of the evaluation's week. */
      weekStart: v.number(),
      issues: v.number(),
      recalled: v.number(),
      misses: v.number(),
      prunaeFindings: v.number(),
      prunaeOnly: v.number(),
      sources: v.array(
        v.object({ source: v.string(), kind: vPeerSourceKind, issues: v.number(), recalled: v.number(), prunaeOnly: v.number() }),
      ),
      evaluatedAt: v.number(),
    })
      .index("by_repo_pr", ["repoId", "prNumber"])
      .index("by_evaluated", ["evaluatedAt"]),

    /** A sanitized PR fixture archived in R2 (`r2FixtureKey`: diff, file snapshot subset, ground truth). */
    backtestFixtures: defineTable({
      fixtureId: v.string(),
      name: v.string(),
      repoFullName: v.string(),
      prNumber: v.number(),
      title: v.string(),
      headSha: v.string(),
      r2FixtureKey: v.string(),
      sizeBytes: v.number(),
      groundTruthCount: v.number(),
      filesCount: v.number(),
      createdAt: v.number(),
    })
      .index("by_key", ["r2FixtureKey"])
      .index("by_created", ["createdAt"]),

    /**
     * Regression memory: a bug that reached the default branch and the change that corrected it, confirmed by a person.
     * Kept apart from `rejectedFindings`, which silences claims. One memory per corrected review.
     */
    regressionMemories: defineTable({
      repoId: v.id("repositories"),
      /** The review of the pull request that introduced the bug. */
      reviewId: v.id("reviews"),
      prNumber: v.number(),
      originalSha: v.string(),
      fixSha: v.string(),
      fixKind: v.union(v.literal("revert"), v.literal("fix")),
      path: v.string(),
      /** Enclosing declaration of the lines, `""` at file level or in an unsupported language. */
      symbol: v.string(),
      /** `added`: protection the correction introduced. `removed`: faulty code it took out. */
      change: v.union(v.literal("added"), v.literal("removed")),
      /** Lines at `fixSha` when added, at its parent when removed. */
      line: v.number(),
      endLine: v.number(),
      /** The corrected lines from GitHub, redacted. */
      code: v.string(),
      /** When the bug shows up, in the words of who confirmed it. */
      condition: v.string(),
      testPath: v.optional(v.string()),
      status: v.union(v.literal("active"), v.literal("archived")),
      createdAt: v.number(),
      updatedAt: v.number(),
    })
      .index("by_repo_status", ["repoId", "status"])
      .index("by_review", ["reviewId"]),

    /** What one review's consultation concluded about one memory whose lines the pull request undid. */
    regressionChecks: defineTable({
      memoryId: v.id("regressionMemories"),
      reviewId: v.id("reviews"),
      path: v.string(),
      line: v.number(),
      /** `alert`: the bug can happen again. `cleared`: it cannot. `inconclusive`: not settled, or no answer. */
      status: v.union(v.literal("alert"), v.literal("cleared"), v.literal("inconclusive")),
      /** The verifier's sentence, redacted. */
      reason: v.optional(v.string()),
      createdAt: v.number(),
    })
      .index("by_review", ["reviewId"])
      .index("by_memory", ["memoryId"]),

    /**
     * Repositories picked for the package index (`codeIndex.ts`): the packages they publish (`exports`) and / or use
     * (`imports`). The index itself is in R2, under `storedRun`. A repository without a row is not indexed.
     */
    codeIndexes: defineTable({
      repoId: v.id("repositories"),
      exports: v.boolean(),
      imports: v.boolean(),
      status: v.union(v.literal("queued"), v.literal("indexing"), v.literal("ready"), v.literal("failed")),
      /** Counts up with every request; only the latest run may settle the row. */
      run: v.number(),
      /** The run whose index is stored, and the commit it was read at. It outlives a later run that failed. */
      storedRun: v.optional(v.number()),
      sha: v.optional(v.string()),
      /** When the default branch was last found to be at `sha`. */
      indexedAt: v.optional(v.number()),
      counts: v.optional(v.object({ files: v.number(), packages: v.number(), names: v.number(), uses: v.number(), skipped: v.number() })),
      /** Reason code of the last failure. */
      error: v.optional(v.string()),
      updatedAt: v.number(),
    }).index("by_repo", ["repoId"]),

    /**
     * What a review's pull request takes away that other indexed repositories import (`packageAlerts.ts`). Of those it
     * holds only how many lines are affected. A review without a row had nothing to compare.
     */
    packageAlerts: defineTable({
      reviewId: v.id("reviews"),
      status: v.union(v.literal("pending"), v.literal("checked"), v.literal("unavailable")),
      breaks: v.array(v.object({
        kind: v.union(v.literal("package"), v.literal("entry"), v.literal("name")),
        package: v.string(),
        subpath: v.optional(v.string()),
        name: v.optional(v.string()),
        /** `false`: it may still be offered by something that could not be read. */
        certain: v.boolean(),
        /** Where it was, at `baseSha`. */
        path: v.string(),
        line: v.number(),
        consumers: v.array(v.object({ repoId: v.id("repositories"), uses: v.number() })),
      })),
      /** Breaks left out of `breaks`. */
      more: v.number(),
      /** Repositories without an index to compare with. */
      unread: v.number(),
      /** Merge base the head was compared with. */
      baseSha: v.optional(v.string()),
    }).index("by_review", ["reviewId"]),

    /**
     * Functions a review's pull request adds that the repository may already have (`repeats.ts`): positions at the review's
     * head and the model's answer, no code. A review without a row was not checked.
     */
    repeatChecks: defineTable({
      reviewId: v.id("reviews"),
      repoId: v.id("repositories"),
      prNumber: v.number(),
      status: v.union(v.literal("scanning"), v.literal("judging"), v.literal("checked"), v.literal("unavailable")),
      pairs: v.array(v.object({
        /** Hash of both functions, to keep the answer in later rounds. */
        key: v.string(),
        added: v.object({ name: v.string(), path: v.string(), line: v.number(), endLine: v.number() }),
        existing: v.object({ name: v.string(), path: v.string(), line: v.number(), endLine: v.number() }),
        /** Absent until the model answered. */
        same: v.optional(v.boolean()),
        reason: v.optional(v.string()),
      })),
      /** Pairs left out of `pairs`. */
      more: v.number(),
    })
      .index("by_review", ["reviewId"])
      .index("by_pr", ["repoId", "prNumber"]),

    /** A paired A/B replay of fixtures under two configurations; the full report lives in R2 (`r2ReportKey`). */
    backtestRuns: defineTable({
      name: v.string(),
      status: v.union(v.literal("queued"), v.literal("running"), v.literal("completed"), v.literal("failed")),
      configA: vBacktestConfig,
      configB: vBacktestConfig,
      fixtureIds: v.array(v.id("backtestFixtures")),
      completedFixtures: v.number(),
      /** Live per-fixture outcome of each arm, written as arms settle. */
      fixtureResults: v.array(
        v.object({ fixtureId: v.id("backtestFixtures"), a: v.optional(vBacktestArmResult), b: v.optional(vBacktestArmResult) }),
      ),
      endpointId: v.optional(v.id("llmEndpoints")),
      scoreA: v.optional(vBacktestArmScore),
      scoreB: v.optional(vBacktestArmScore),
      /** Paired deltas, verdict and the (capped) findings diff matrix of the final scorecard. */
      summary: v.optional(v.any()),
      r2ReportKey: v.optional(v.string()),
      workflowId: v.optional(v.string()),
      createdAt: v.number(),
      startedAt: v.optional(v.number()),
      completedAt: v.optional(v.number()),
      error: v.optional(v.string()),
    }).index("by_created", ["createdAt"]),

    // ── Cloudflare-native superpowers (Epic 8) ───────────────────────
    /**
     * A Browser Rendering pass over a PR preview deployment (`deployment_status` success): every configured route in a
     * desktop and a mobile viewport. Screenshots and the full report live in R2; the row keeps keys and capped
     * diagnostics.
     */
    visualChecks: defineTable({
      repoId: v.id("repositories"),
      prNumber: v.number(),
      reviewId: v.optional(v.id("reviews")),
      headSha: v.string(),
      previewUrl: v.string(),
      environment: v.optional(v.string()),
      githubDeploymentId: v.optional(v.number()),
      status: vVisualStatus,
      routes: v.array(v.string()),
      screenshots: v.array(
        v.object({ viewport: v.string(), route: v.string(), r2Key: v.string(), width: v.number(), height: v.number(), bytes: v.number() }),
      ),
      consoleErrors: v.array(vVisualIssue),
      pageErrors: v.array(vVisualIssue),
      networkFailures: v.array(
        v.object({ viewport: v.string(), route: v.string(), url: v.string(), status: v.number(), method: v.optional(v.string()) }),
      ),
      issueCount: v.number(),
      visionSummary: v.optional(v.string()),
      r2ReportKey: v.optional(v.string()),
      githubCommentId: v.optional(v.number()),
      error: v.optional(v.string()),
      createdAt: v.number(),
      startedAt: v.optional(v.number()),
      completedAt: v.optional(v.number()),
    })
      .index("by_review", ["reviewId"])
      .index("by_repo_pr", ["repoId", "prNumber"])
      .index("by_repo_sha", ["repoId", "headSha"]),

    /**
     * Pre-merge checks of a review: OSV advisories for the dependencies the PR changes, the `.prunae.yaml`
     * natural-language checks, and the Merge Gate decision reported as the `prunae/checks` check run. The full trace
     * (prompts, OSV responses) lives in R2 (`r2TraceKey`).
     */
    checkRuns: defineTable({
      reviewId: v.id("reviews"),
      repoId: v.id("repositories"),
      prNumber: v.number(),
      headSha: v.string(),
      status: v.union(v.literal("running"), v.literal("completed"), v.literal("failed")),
      decision: v.optional(vGateDecision),
      reasons: v.array(v.string()),
      dependencies: v.number(),
      advisories: v.array(
        v.object({
          id: v.string(),
          ecosystem: v.string(),
          package: v.string(),
          version: v.string(),
          severity: vAdvisorySeverity,
          summary: v.string(),
          fixedVersion: v.optional(v.string()),
          aliases: v.array(v.string()),
          path: v.string(),
          line: v.number(),
        }),
      ),
      checks: v.array(
        v.object({
          name: v.string(),
          severity: vSeverity,
          blocking: v.boolean(),
          outcome: v.union(v.literal("pass"), v.literal("fail"), v.literal("error"), v.literal("skipped")),
          reason: v.string(),
        }),
      ),
      githubCheckRunId: v.optional(v.number()),
      r2TraceKey: v.optional(v.string()),
      error: v.optional(v.string()),
      createdAt: v.number(),
      completedAt: v.optional(v.number()),
    })
      .index("by_review", ["reviewId"])
      .index("by_repo_pr", ["repoId", "prNumber"]),

    /** `@prunae fix` requests: the guarded patch (archived in R2) and how it was published. */
    autofixJobs: defineTable({
      repoId: v.id("repositories"),
      prNumber: v.number(),
      reviewId: v.optional(v.id("reviews")),
      findingId: v.optional(v.id("findings")),
      mode: v.union(v.literal("suggestion"), v.literal("branch")),
      status: v.union(
        v.literal("queued"),
        v.literal("running"),
        v.literal("completed"),
        v.literal("rejected"),
        v.literal("failed"),
      ),
      path: v.optional(v.string()),
      instruction: v.optional(v.string()),
      requestedBy: v.string(),
      triggerCommentId: v.optional(v.number()),
      triggerSource: v.optional(v.union(v.literal("issue_comment"), v.literal("pull_request_review_comment"))),
      /** Why a guard refused the fix (`vcs_metadata`, `workflow`, `secret_detected`, `no_fix` …). */
      rejection: v.optional(v.string()),
      headSha: v.optional(v.string()),
      branch: v.optional(v.string()),
      commitSha: v.optional(v.string()),
      githubCommentId: v.optional(v.number()),
      r2PatchKey: v.optional(v.string()),
      linesChanged: v.optional(v.number()),
      error: v.optional(v.string()),
      createdAt: v.number(),
      completedAt: v.optional(v.number()),
    })
      .index("by_review", ["reviewId"])
      .index("by_repo_pr", ["repoId", "prNumber"])
      .index("by_trigger_comment", ["triggerCommentId"]),

    /** Access tokens for reviews of local changes. Only the hash is stored. Good for nothing else in the API. */
    localTokens: defineTable({
      hash: v.string(),
      /** Better Auth user id. The token stops working when that user leaves the organization. */
      userId: v.string(),
      name: v.string(),
      /** Last characters, to tell tokens apart. */
      hint: v.string(),
      createdAt: v.number(),
      expiresAt: v.number(),
      lastUsedAt: v.optional(v.number()),
    })
      .index("by_hash", ["hash"])
      .index("by_user", ["userId"]),

    /**
     * Reviews of local changes (`localReviews.ts`), apart from `reviews` so nothing that publishes, counts or learns from
     * pull requests sees them. The diff and the result live in R2 until `expiresAt`; the row holds no path or code.
     */
    localReviews: defineTable({
      repoId: v.id("repositories"),
      tokenId: v.id("localTokens"),
      userId: v.string(),
      baseSha: v.string(),
      diffHash: v.string(),
      status: v.union(v.literal("receiving"), v.literal("queued"), v.literal("running"), v.literal("completed"), v.literal("failed"), v.literal("canceled")),
      phase: v.optional(v.union(v.literal("reviewing"), v.literal("verifying"))),
      coverage: v.optional(v.union(v.literal("complete"), v.literal("partial"))),
      findings: v.optional(v.number()),
      estimatedUsd: v.optional(v.number()),
      /** Reason code of a failure. */
      error: v.optional(v.string()),
      workId: v.optional(v.string()),
      createdAt: v.number(),
      startedAt: v.optional(v.number()),
      completedAt: v.optional(v.number()),
      expiresAt: v.number(),
    })
      .index("by_user", ["userId", "createdAt"])
      .index("by_token", ["tokenId", "createdAt"])
      .index("by_created", ["createdAt"]),

    usageLedger: defineTable({
      endpointId: v.optional(v.id("llmEndpoints")),
      reviewId: v.optional(v.id("reviews")),
      stage: v.string(),
      model: v.string(),
      inputTokens: v.number(),
      cachedInputTokens: v.number(),
      outputTokens: v.number(),
      reasoningTokens: v.number(),
      estimatedUsd: v.number(),
      estimatedPlanCredits: v.number(),
      durationMs: v.number(),
      createdAt: v.number(),
      /** Start of the UTC hour of `createdAt`. Absent only on rows the rollup backfill has not reached. */
      hour: v.optional(v.number()),
    })
      .index("by_endpoint_time", ["endpointId", "createdAt"])
      .index("by_review", ["reviewId"])
      .aggregate("by_hour", {
        by: ["hour", "endpointId"],
        sum: ["inputTokens", "cachedInputTokens", "outputTokens", "reasoningTokens", "estimatedUsd", "estimatedPlanCredits"],
      }),

    /** Spend of the hour in progress as of the last finished review (one row): what `overview:pulse` shows for it. */
    currentHourSpend: defineTable({
      hour: v.number(),
      endpoints: v.array(v.object({ endpointId: v.id("llmEndpoints"), estimatedUsd: v.number(), estimatedPlanCredits: v.number() })),
    }),

    /** Progress of `rollups:backfill` (one row while it runs, none otherwise). */
    pulseMigration: defineTable({ version: v.number() }),
    rollupBackfill: defineTable({
      pulseVersion: v.optional(v.number()),
      table: v.union(v.literal("reviews"), v.literal("usageLedger")),
      cursor: v.union(v.string(), v.null()),
      updatedAt: v.number(),
    }),

    /**
     * Per-org workspace configuration (one row per org shard): model roles & reasoning preferences, and the org layer
     * of review profiles (models and reasoning live in `modelRoles`, every other setting in `reviewDefaults`).
     */
    orgSettings: defineTable({
      modelRoles: v.array(
        v.object({
          role: v.union(v.literal("review"), v.literal("critique"), v.literal("chat"), v.literal("mechanical")),
          endpointId: v.optional(v.id("llmEndpoints")),
          model: v.string(),
          reasoning: v.union(v.literal("auto"), v.literal("high"), v.literal("medium"), v.literal("low"), v.literal("none")),
        }),
      ),
      /** Org review defaults (`ProfileLayer` without the model keys). */
      reviewDefaults: v.optional(v.any()),
      /** Which `.prunae.yaml` `review:` keys repositories may set (default `behavior`: no models, reasoning, budget). */
      repoFileOverrides: v.optional(v.union(v.literal("all"), v.literal("behavior"))),
      /** Whether repositories the GitHub App gains access to start with auto-review on (default true). */
      autoReviewNewRepos: v.optional(v.boolean()),
      /** Whether draft pull requests are reviewed automatically (default false: they wait for "ready for review"). */
      reviewDrafts: v.optional(v.boolean()),
      /** End of the last week whose digest was sent (`digestEmail.runWeekly`). */
      digestSentUntil: v.optional(v.number()),
      updatedAt: v.number(),
    }),

    /** Who gets the weekly digest by email (`digestEmail.ts`): one row per member who ever asked for it. */
    digestSubscriptions: defineTable({
      /** Better Auth user id. */
      userId: v.string(),
      /** Confirmed address. Absent: no emails. */
      address: v.optional(v.string()),
      /** Address waiting for its code. */
      pending: v.optional(v.object({ address: v.string(), code: v.string(), expiresAt: v.number(), attempts: v.number() })),
      /** Codes sent since `codesSince`: the daily limit outlives turning the emails off. */
      codes: v.number(),
      codesSince: v.number(),
    }).index("by_user", ["userId"]),
  },
});
