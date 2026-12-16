import { defineSchema, defineTable, v } from "@freecorps/ember-server";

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

/**
 * Prunae schema:
 * - Global routing tables (`installations`, `repoDirectory`, `webhookDeliveries`) live on `global:main`
 *   so unauthenticated GitHub webhooks can resolve `installationId` / `owner/name` -> `org:<key>` deterministically.
 * - All tenant review data (`repositories`, `llmEndpoints`, `reviews`, `reviewParts`, `findings`,
 *   `learnedRules`, `usageLedger`) lives in the organization's isolated SQLite Durable Object shard (`org:<key>`).
 * - Large blobs (raw diffs, file snapshots, full LLM traces) live in R2 via Ember files; DO rows store keys only.
 */
export default defineSchema({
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
      updatedAt: v.number(),
    })
      .index("by_full_name", ["fullName"])
      .index("by_github_repo_id", ["githubRepoId"]),

    llmEndpoints: defineTable({
      name: v.string(),
      provider: v.union(
        v.literal("opendesign"),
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
      costScale: v.number(),
      enabled: v.boolean(),
      updatedAt: v.number(),
    }).index("by_name", ["name"]),

    reviews: defineTable({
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
      githubCheckRunId: v.optional(v.number()),
      r2DiffKey: v.optional(v.string()),
      r2TraceKey: v.optional(v.string()),
      filesChanged: v.number(),
      filesReviewed: v.number(),
      filesSkipped: v.number(),
      findingsPosted: v.number(),
      totalInputTokens: v.number(),
      totalCachedTokens: v.number(),
      totalOutputTokens: v.number(),
      totalReasoningTokens: v.number(),
      estimatedUsd: v.number(),
      estimatedPlanCredits: v.number(),
      startedAt: v.number(),
      completedAt: v.optional(v.number()),
      error: v.optional(v.string()),
      /** Follow-up round (`synchronize`): the most recent completed review of the PR when this one was enqueued. */
      priorReviewId: v.optional(v.id("reviews")),
      priorHeadSha: v.optional(v.string()),
      /** `incremental` when only `priorHeadSha...headSha` was reviewed; `full` otherwise (set by `prepare`). */
      diffMode: v.optional(v.union(v.literal("full"), v.literal("incremental"))),
      /** The review that superseded this one (a newer push canceled it). */
      supersededBy: v.optional(v.id("reviews")),
    })
      .index("by_repo_pr", ["repoId", "prNumber"])
      .index("by_repo_sha", ["repoId", "headSha"])
      .index("by_status", ["status"]),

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
      status: vFindingStatus,
      githubCommentId: v.optional(v.number()),
      r2EvidenceKey: v.optional(v.string()),
      createdAt: v.number(),
    })
      .index("by_review", ["reviewId"])
      .index("by_repo_pr", ["repoId", "prNumber"]),

    learnedRules: defineTable({
      repoId: v.optional(v.id("repositories")),
      pathGlob: v.optional(v.string()),
      rule: v.string(),
      rationale: v.optional(v.string()),
      source: v.union(v.literal("manual"), v.literal("feedback"), v.literal("peer-recall")),
      active: v.boolean(),
      hitCount: v.number(),
      dismissCount: v.number(),
      createdAt: v.number(),
      updatedAt: v.number(),
    })
      .index("by_repo_active", ["repoId", "active"])
      .index("by_active", ["active"]),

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
    })
      .index("by_endpoint_time", ["endpointId", "createdAt"])
      .index("by_review", ["reviewId"]),
  },
});
