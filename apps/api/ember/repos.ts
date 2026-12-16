import { v } from "@freecorps/ember-server";
import { mutation, query } from "./_generated/server";

export const list = query({
  args: {},
  handler: (ctx) => ctx.db.query("repositories").collect(),
});

export const upsert = mutation({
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
      timeBudgetSeconds: args.timeBudgetSeconds ?? 300,
      updatedAt: ctx.now,
    };

    if (existing) {
      ctx.db.patch(existing._id, doc);
      return existing._id;
    }
    return ctx.db.insert("repositories", doc);
  },
});
