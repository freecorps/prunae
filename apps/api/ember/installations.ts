import { v } from "@freecorps/ember-server";
import { internalMutation, internalQuery } from "./_generated/server";

/**
 * Global directory (`global:main`): maps GitHub App installations & repositories to org shards.
 */
export const upsertInstallation = internalMutation({
  args: {
    githubInstallationId: v.number(),
    accountLogin: v.string(),
    accountType: v.union(v.literal("Organization"), v.literal("User")),
    orgShardKey: v.string(),
    suspended: v.boolean(),
  },
  handler: (ctx, args) => {
    const existing = ctx.db
      .query("installations")
      .withIndex("by_installation_id", (q) => q.eq("githubInstallationId", args.githubInstallationId))
      .first();

    const doc = {
      ...args,
      accountLogin: args.accountLogin.toLowerCase(),
      updatedAt: ctx.now,
    };

    if (existing) {
      ctx.db.patch(existing._id, doc);
      return existing._id;
    }
    return ctx.db.insert("installations", doc);
  },
});

export const resolveByInstallationId = internalQuery({
  args: { githubInstallationId: v.number() },
  handler: (ctx, { githubInstallationId }) =>
    ctx.db
      .query("installations")
      .withIndex("by_installation_id", (q) => q.eq("githubInstallationId", githubInstallationId))
      .first(),
});

export const upsertRepoRoute = internalMutation({
  args: {
    fullName: v.string(),
    githubRepoId: v.number(),
    githubInstallationId: v.number(),
    orgShardKey: v.string(),
  },
  handler: (ctx, args) => {
    const fullName = args.fullName.toLowerCase();
    const existing = ctx.db
      .query("repoDirectory")
      .withIndex("by_full_name", (q) => q.eq("fullName", fullName))
      .first();

    const doc = {
      fullName,
      githubRepoId: args.githubRepoId,
      githubInstallationId: args.githubInstallationId,
      orgShardKey: args.orgShardKey,
      updatedAt: ctx.now,
    };

    if (existing) {
      ctx.db.patch(existing._id, doc);
      return existing._id;
    }
    return ctx.db.insert("repoDirectory", doc);
  },
});

export const resolveRepoRoute = internalQuery({
  args: { fullName: v.string() },
  handler: (ctx, { fullName }) =>
    ctx.db
      .query("repoDirectory")
      .withIndex("by_full_name", (q) => q.eq("fullName", fullName.toLowerCase()))
      .first(),
});

export const recordWebhookDelivery = internalMutation({
  args: {
    deliveryId: v.string(),
    event: v.string(),
    action: v.optional(v.string()),
  },
  handler: (ctx, { deliveryId, event, action }) => {
    const existing = ctx.db
      .query("webhookDeliveries")
      .withIndex("by_delivery_id", (q) => q.eq("deliveryId", deliveryId))
      .first();
    if (existing) return { duplicate: true as const };

    ctx.db.insert("webhookDeliveries", {
      deliveryId,
      event,
      ...(action !== undefined ? { action } : {}),
      receivedAt: ctx.now,
    });
    return { duplicate: false as const };
  },
});
