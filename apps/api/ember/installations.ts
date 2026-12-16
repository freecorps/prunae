import { v } from "@freecorps/ember-server";
import { internalMutation, internalQuery, type MutationCtx } from "./_generated/server";

/**
 * Global directory (`global:main`): maps GitHub App installations & repositories to org shards.
 *
 * Only routing metadata lives here. Tenant rows (`repositories`, `reviews`, …) are written on `org:<orgShardKey>` by
 * the webhook dispatcher (`ember/http.ts`) after these mutations return the shard to target.
 */

const vAccountType = v.union(v.literal("Organization"), v.literal("User"));
const vRepoRef = v.object({ githubRepoId: v.number(), fullName: v.string() });

/** The org shard key of a GitHub account: its login, lowercased (`org:<orgShardKey>`). */
export function orgShardKeyForLogin(login: string): string {
  return login.toLowerCase();
}

function putInstallation(
  ctx: MutationCtx,
  args: {
    githubInstallationId: number;
    accountLogin: string;
    accountType: "Organization" | "User";
    orgShardKey: string;
    suspended: boolean;
  },
) {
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
}

function putRepoRoute(
  ctx: MutationCtx,
  args: { fullName: string; githubRepoId: number; githubInstallationId: number; orgShardKey: string },
) {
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
}

export const upsertInstallation = internalMutation({
  args: {
    githubInstallationId: v.number(),
    accountLogin: v.string(),
    accountType: vAccountType,
    orgShardKey: v.string(),
    suspended: v.boolean(),
  },
  handler: (ctx, args) => putInstallation(ctx, args),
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
  handler: (ctx, args) => putRepoRoute(ctx, args),
});

export const resolveRepoRoute = internalQuery({
  args: { fullName: v.string() },
  handler: (ctx, { fullName }) =>
    ctx.db
      .query("repoDirectory")
      .withIndex("by_full_name", (q) => q.eq("fullName", fullName.toLowerCase()))
      .first(),
});

/**
 * `installation.created` / `unsuspend` / `suspend` (and `new_permissions_accepted`): upserts the installation and
 * routes every listed repository to its org shard. Returns the shard key the caller must sync `repositories` on.
 */
export const syncInstallation = internalMutation({
  args: {
    githubInstallationId: v.number(),
    accountLogin: v.string(),
    accountType: vAccountType,
    suspended: v.boolean(),
    repositories: v.array(vRepoRef),
  },
  handler: (ctx, { repositories, ...installation }) => {
    const orgShardKey = orgShardKeyForLogin(installation.accountLogin);
    putInstallation(ctx, { ...installation, orgShardKey });
    for (const repo of repositories) {
      putRepoRoute(ctx, { ...repo, githubInstallationId: installation.githubInstallationId, orgShardKey });
    }
    return { orgShardKey, routed: repositories.length };
  },
});

/**
 * `installation.deleted`: drops the installation and all its repository routes. Returns the shard and the GitHub
 * repository ids that the caller must disable there (`null` when the installation was never known).
 */
export const removeInstallation = internalMutation({
  args: { githubInstallationId: v.number(), accountLogin: v.string() },
  handler: (ctx, { githubInstallationId, accountLogin }) => {
    const existing = ctx.db
      .query("installations")
      .withIndex("by_installation_id", (q) => q.eq("githubInstallationId", githubInstallationId))
      .first();
    const routes = ctx.db
      .query("repoDirectory")
      .withIndex("by_installation_id", (q) => q.eq("githubInstallationId", githubInstallationId))
      .collect();
    for (const route of routes) ctx.db.delete(route._id);
    if (existing) ctx.db.delete(existing._id);
    return {
      orgShardKey: existing?.orgShardKey ?? orgShardKeyForLogin(accountLogin),
      githubRepoIds: routes.map((r) => r.githubRepoId),
    };
  },
});

/**
 * `installation_repositories.added` / `removed`: routes added repositories and drops removed ones. The installation
 * row is upserted from the payload's account so the directory heals if `installation.created` was missed.
 */
export const syncInstallationRepos = internalMutation({
  args: {
    githubInstallationId: v.number(),
    accountLogin: v.string(),
    accountType: vAccountType,
    added: v.array(vRepoRef),
    removed: v.array(vRepoRef),
  },
  handler: (ctx, { added, removed, ...installation }) => {
    const existing = ctx.db
      .query("installations")
      .withIndex("by_installation_id", (q) => q.eq("githubInstallationId", installation.githubInstallationId))
      .first();
    const orgShardKey = existing?.orgShardKey ?? orgShardKeyForLogin(installation.accountLogin);
    putInstallation(ctx, { ...installation, orgShardKey, suspended: existing?.suspended ?? false });

    for (const repo of added) {
      putRepoRoute(ctx, { ...repo, githubInstallationId: installation.githubInstallationId, orgShardKey });
    }
    for (const repo of removed) {
      const route = ctx.db
        .query("repoDirectory")
        .withIndex("by_full_name", (q) => q.eq("fullName", repo.fullName.toLowerCase()))
        .first();
      if (route && route.githubInstallationId === installation.githubInstallationId) ctx.db.delete(route._id);
    }
    return { orgShardKey };
  },
});

/**
 * Resolves where a repository's events go: its `repoDirectory` route, else its installation (e.g. a repository created
 * after an "all repositories" install, which GitHub announces with no `installation_repositories` event). `suspended`
 * comes from the installation. `null`: neither is known, so the event belongs to no tenant.
 */
export const resolveRepository = internalQuery({
  args: { fullName: v.string(), githubInstallationId: v.optional(v.number()) },
  handler: (ctx, { fullName, githubInstallationId }) => {
    const route = ctx.db
      .query("repoDirectory")
      .withIndex("by_full_name", (q) => q.eq("fullName", fullName.toLowerCase()))
      .first();
    const installationId = route?.githubInstallationId ?? githubInstallationId;
    const installation =
      installationId === undefined
        ? null
        : ctx.db
            .query("installations")
            .withIndex("by_installation_id", (q) => q.eq("githubInstallationId", installationId))
            .first();

    if (route) {
      return {
        orgShardKey: route.orgShardKey,
        githubInstallationId: route.githubInstallationId,
        suspended: installation?.suspended ?? false,
        source: "repoDirectory" as const,
      };
    }
    if (!installation) return null;
    return {
      orgShardKey: installation.orgShardKey,
      githubInstallationId: installation.githubInstallationId,
      suspended: installation.suspended,
      source: "installation" as const,
    };
  },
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

/** Forgets a delivery whose dispatch failed, so GitHub's redelivery of it is processed instead of deduplicated. */
export const forgetWebhookDelivery = internalMutation({
  args: { deliveryId: v.string() },
  handler: (ctx, { deliveryId }) => {
    const existing = ctx.db
      .query("webhookDeliveries")
      .withIndex("by_delivery_id", (q) => q.eq("deliveryId", deliveryId))
      .first();
    if (existing) ctx.db.delete(existing._id);
    return null;
  },
});
