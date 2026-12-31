import { v } from "@freecorps/ember-server";
import { repoLayerFromRow } from "@freecorps/prunae-core";
import type { Doc } from "./_generated/dataModel";
import { fromAuth, internalMutation, mutation, query, type MutationCtx } from "./_generated/server";
import { orgAutomation } from "./profiles";

/** Defaults for a repository Prunae learns about from a webhook (overridable from the dashboard). */
export const REPO_DEFAULTS = { defaultBranch: "main", timeBudgetSeconds: 300 } as const;

export const list = query({
  shard: { org: fromAuth("org") },
  args: {},
  handler: (ctx) => ctx.db.query("repositories").collect(),
});

function validateBudget(seconds: number | undefined) {
  if (seconds !== undefined && (!Number.isInteger(seconds) || seconds < 1 || seconds > 900)) {
    throw new Error("Review budget must be between 1 and 900 seconds");
  }
}

/** Validate the whole selection before applying any preferences in this tenant's transaction. */
export const updateReviewSettings = mutation({
  shard: { org: fromAuth("org") },
  args: {
    updates: v.array(v.object({
      repoId: v.id("repositories"),
      timeBudgetSeconds: v.optional(v.number()),
      autoReview: v.optional(v.boolean()),
    })),
  },
  handler: (ctx, { updates }) => {
    for (const { repoId, timeBudgetSeconds, autoReview } of updates) {
      if (!ctx.db.get(repoId)?.enabled) throw new Error("Repository is not installed");
      if (timeBudgetSeconds === undefined && autoReview === undefined) throw new Error("Missing review setting");
      validateBudget(timeBudgetSeconds);
    }
    for (const { repoId, timeBudgetSeconds, autoReview } of updates) {
      const repo = ctx.db.get(repoId);
      // The budget is a review-profile setting: the repository layer records it as an explicit override.
      const reviewProfile = timeBudgetSeconds !== undefined && repo
        ? { ...repoLayerFromRow(repo).layer, "budget.time_seconds": timeBudgetSeconds }
        : undefined;
      ctx.db.patch(repoId, {
        ...(timeBudgetSeconds !== undefined ? { timeBudgetSeconds } : {}),
        ...(reviewProfile !== undefined ? { reviewProfile } : {}),
        ...(autoReview !== undefined ? { autoReview } : {}),
        updatedAt: ctx.now,
      });
    }
    return null;
  },
});

export const upsert = mutation({
  shard: { org: fromAuth("org") },
  args: {
    githubRepoId: v.number(),
    owner: v.string(),
    name: v.string(),
    defaultBranch: v.string(),
    enabled: v.boolean(),
    autoReview: v.boolean(),
    timeBudgetSeconds: v.optional(v.number()),
  },
  handler: (ctx, args) => {
    validateBudget(args.timeBudgetSeconds);
    const fullName = `${args.owner}/${args.name}`.toLowerCase();
    const existing = ctx.db
      .query("repositories")
      .withIndex("by_github_repo_id", (q) => q.eq("githubRepoId", args.githubRepoId))
      .first();

    const doc = {
      githubRepoId: args.githubRepoId,
      owner: args.owner,
      name: args.name,
      fullName,
      defaultBranch: args.defaultBranch,
      enabled: args.enabled,
      autoReview: args.autoReview,
      timeBudgetSeconds: args.timeBudgetSeconds ?? existing?.timeBudgetSeconds ?? REPO_DEFAULTS.timeBudgetSeconds,
      updatedAt: ctx.now,
    };

    if (existing) {
      ctx.db.patch(existing._id, doc);
      return existing._id;
    }
    return ctx.db.insert("repositories", doc);
  },
});

/** Follows a rename or transfer on GitHub: the row (matched by its GitHub id) and its chat threads take the new name. */
export function followRename(ctx: MutationCtx, repo: Doc<"repositories">, fullName: string): void {
  const lower = fullName.toLowerCase();
  if (repo.fullName === lower) return;
  const [owner = fullName, name = fullName] = fullName.split("/");
  ctx.db.patch(repo._id, { owner, name, fullName: lower, updatedAt: ctx.now });
  for (const thread of ctx.db.query("chatThreads").withIndex("by_repo_pr", (q) => q.eq("repoId", repo._id)).collect()) {
    ctx.db.patch(thread._id, { repoFullName: lower });
  }
}

/** `followRename` for the webhook dispatcher. Never creates a repository nor changes its settings. */
export const syncName = internalMutation({
  args: { githubRepoId: v.number(), fullName: v.string() },
  handler: (ctx, { githubRepoId, fullName }) => {
    const repo = ctx.db
      .query("repositories")
      .withIndex("by_github_repo_id", (q) => q.eq("githubRepoId", githubRepoId))
      .first();
    if (repo) followRename(ctx, repo, fullName);
    return null;
  },
});

/**
 * Makes sure an installed repository has an enabled row on this org shard. Existing rows keep their settings
 * (`autoReview`, instructions, models, budget); only identity fields, `enabled` and a known default branch change.
 */
export function ensureInstalledRepository(
  ctx: MutationCtx,
  repo: { githubRepoId: number; fullName: string; defaultBranch?: string },
) {
  const [owner = repo.fullName, name = repo.fullName] = repo.fullName.split("/");
  const existing = ctx.db
    .query("repositories")
    .withIndex("by_github_repo_id", (q) => q.eq("githubRepoId", repo.githubRepoId))
    .first();

  if (existing) {
    followRename(ctx, existing, repo.fullName);
    ctx.db.patch(existing._id, {
      owner,
      name,
      fullName: repo.fullName.toLowerCase(),
      enabled: true,
      ...(repo.defaultBranch !== undefined ? { defaultBranch: repo.defaultBranch } : {}),
      updatedAt: ctx.now,
    });
    return { repoId: existing._id, created: false };
  }

  const repoId = ctx.db.insert("repositories", {
    githubRepoId: repo.githubRepoId,
    owner,
    name,
    fullName: repo.fullName.toLowerCase(),
    defaultBranch: repo.defaultBranch ?? REPO_DEFAULTS.defaultBranch,
    enabled: true,
    autoReview: orgAutomation(ctx).autoReviewNewRepos,
    timeBudgetSeconds: REPO_DEFAULTS.timeBudgetSeconds,
    updatedAt: ctx.now,
  });
  return { repoId, created: true };
}

/** `installation(.created|_repositories.added)` on `org:<key>`: upserts the installed repositories (enabled). */
export const syncInstalled = internalMutation({
  args: { repositories: v.array(v.object({ githubRepoId: v.number(), fullName: v.string() })) },
  handler: (ctx, { repositories }) => {
    let created = 0;
    for (const repo of repositories) {
      if (ensureInstalledRepository(ctx, repo).created) created++;
    }
    return { upserted: repositories.length, created };
  },
});

/** `installation.deleted` / `installation_repositories.removed` on `org:<key>`: disables (never deletes) rows. */
export const disableByGithubIds = internalMutation({
  args: { githubRepoIds: v.array(v.number()) },
  handler: (ctx, { githubRepoIds }) => {
    let disabled = 0;
    for (const githubRepoId of githubRepoIds) {
      const existing = ctx.db
        .query("repositories")
        .withIndex("by_github_repo_id", (q) => q.eq("githubRepoId", githubRepoId))
        .first();
      if (existing?.enabled) {
        ctx.db.patch(existing._id, { enabled: false, updatedAt: ctx.now });
        disabled++;
      }
    }
    return { disabled };
  },
});
